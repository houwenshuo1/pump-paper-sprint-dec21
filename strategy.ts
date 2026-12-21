// Proven-coin momentum strategy for the pump.fun replay (agent-fun/replay/v2).
//
// Shape of the run: 10 SOL of paper capital, at most 5 open positions, every
// buy capped by the harness at 1% of a coin's real SOL reserve, and a
// guardrail that wants a round trip of at least 0.01 SOL on at least 20
// distinct coins with max drawdown under 50%. Only a positive net PnL can
// take a prize, so the book is built in two sleeves:
//
//   * Main sleeve -- sizeable stakes (up to 0.75 SOL, usually trimmed by the
//     1% reserve cap) on coins that already look proven: a deep real reserve,
//     broad buy-heavy flow from many distinct buyers, a creator who has never
//     sold, positive recent net flow, and a price that has climbed a measured
//     amount over roughly the last 250 slots without going vertical.
//   * Filler sleeve -- 0.012 SOL tickets on smaller but still proven-ish
//     coins, opened only as fast as the distinct-coin guardrail pace demands
//     (about 26 distinct coins by slot 32000 of the window) and closed
//     quickly, so the guardrail is met with the least capital at risk.
//
// Exits are mechanical: a stop-loss, a take-profit, a trailing stop once a
// position has run, a time stop, and a dead-coin exit when trading dries up.
// Everything is deterministic: no clock, no randomness, ties broken by mint.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const FEE_KEEP = 0.9875; // curve fees are roughly 125 bps; used for mark estimates

// Main-sleeve entry bar.
const MAIN_MIN_RESERVE_SOL = 30;
const MAIN_MIN_TRADES = 20;
const MAIN_MIN_BUYERS = 14;
const MAIN_MIN_BUY_SHARE = 0.7;
const MAIN_MOMENTUM_LOW = 1.1;
const MAIN_MOMENTUM_HIGH = 2.2;
const MAIN_MAX_STAKE_SOL = 0.75;
const MAIN_MIN_STAKE_SOL = 0.08;
const MAIN_MAX_OPEN = 4;

// Filler-sleeve entry bar (smaller coins, minimum-size tickets).
const FILLER_STAKE_SOL = 0.012;
const FILLER_MIN_RESERVE_SOL = 6;
// Fillers stay on smaller coins: a coin deep enough for the main sleeve must
// not have its one entry (and its single re-entry) spent on a 0.012 ticket
// before the main signal matures.
const FILLER_MAX_RESERVE_SOL = MAIN_MIN_RESERVE_SOL;
const FILLER_MIN_TRADES = 12;
const FILLER_MIN_BUYERS = 8;
const FILLER_MIN_BUY_SHARE = 0.6;
const FILLER_MAX_OPEN = 3;
const DISTINCT_TARGET = 26;
const DISTINCT_DEADLINE_SLOT = 32_000;

// Exit rules, as multiples of entry cost.
const STOP_LOSS = 0.8;
const TAKE_PROFIT = 2.2;
const TRAIL_ARM = 1.5;
const TRAIL_KEEP = 0.72;
const TIME_STOP_SLOTS = 3_000;
const FILLER_TIME_STOP_SLOTS = 240;
const DEAD_SLOTS = 900;

// The window is six hours, roughly 54k slots; stop opening late positions
// that would only be flattened by the harness, and flatten our own book
// shortly before the end instead.
const LAST_MAIN_SLOT = 50_000;
const LAST_FILLER_SLOT = 51_000;
const FLATTEN_SLOT = 52_500;

type Sleeve = 'main' | 'filler';

interface PriceSample {
  slot: number;
  price: number;
}

interface FlowTick {
  slot: number;
  sol: number; // signed: buys positive, sells negative
}

interface CoinStats {
  mint: string;
  creator: string | null;
  creatorSold: boolean;
  trades: number;
  buys: number;
  buyers: Set<string>;
  firstSlot: number;
  lastTradeSlot: number;
  samples: PriceSample[];
  flows: FlowTick[];
  complete: boolean;
}

interface OpenTrade {
  sleeve: Sleeve;
  entrySlot: number;
  costSol: number;
  peak: number;
}

interface PendingIntent {
  kind: Sleeve | 'exit';
  mint: string;
  stakeSol: number;
}

export interface StrategySummary {
  batches: number;
  buysFilled: number;
  sellsFilled: number;
  roundTripCoins: number;
  rejected: number;
  failed: number;
  peakEquitySol: number;
  maxDrawdown: number;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function toLamports(sol: number): bigint {
  return BigInt(Math.floor(sol * LAMPORTS));
}

export class SprintStrategy {
  private coins = new Map<string, CoinStats>();
  // Mints that traded recently; entry scans walk this set, not every coin
  // ever seen, so a batch stays cheap however large the universe grows.
  private active = new Set<string>();
  private open = new Map<string, OpenTrade>();
  private pending = new Map<string, PendingIntent>();
  private entriesPerCoin = new Map<string, number>();
  private lastExitProfitable = new Map<string, boolean>();
  private boughtQualified = new Set<string>();
  private roundTrips = new Set<string>();
  private cooldownUntil = new Map<string, number>();
  private firstSlot: number | null = null;
  private orderCounter = 0;
  private batchesSeen = 0;
  private buysFilled = 0;
  private sellsFilled = 0;
  private rejected = 0;
  private failed = 0;
  private peakEquitySol = 0;
  private maxDrawdown = 0;

  hello(state: BotState): void {
    this.peakEquitySol = Number(state.cash) / LAMPORTS;
  }

  summary(): StrategySummary {
    return {
      batches: this.batchesSeen,
      buysFilled: this.buysFilled,
      sellsFilled: this.sellsFilled,
      roundTripCoins: this.roundTrips.size,
      rejected: this.rejected,
      failed: this.failed,
      peakEquitySol: this.peakEquitySol,
      maxDrawdown: this.maxDrawdown,
    };
  }

  // One batch in, the orders for this slot out. Exits are decided before
  // entries so a closing position frees its slot in the same reply.
  batch(state: BotState, batch: Batch): OrderInput[] {
    this.batchesSeen += 1;
    if (this.firstSlot === null) this.firstSlot = batch.slot;
    const now = batch.slot;
    const elapsed = now - this.firstSlot;

    this.readFills(batch);
    this.readEvents(batch);
    this.reconcile(state, now);
    this.trackEquity(state);

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    this.decideExits(state, now, elapsed, orders, orderCap);
    if (orders.length < orderCap) {
      this.decideEntries(state, now, elapsed, orders, orderCap);
    }
    if (this.batchesSeen % 4096 === 0) this.sweep(now);
    return orders;
  }

  // ---- bookkeeping -------------------------------------------------------

  private readFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const intent = this.pending.get(fill.client_id);
      this.pending.delete(fill.client_id);
      if (fill.status === 'rejected') {
        this.rejected += 1;
        const wait = intent?.kind === 'exit' ? 12 : 250;
        this.cooldownUntil.set(fill.mint, batch.slot + wait);
        continue;
      }
      if (fill.status === 'failed') {
        this.failed += 1;
        const wait = intent?.kind === 'exit' ? 12 : 80;
        this.cooldownUntil.set(fill.mint, batch.slot + wait);
        continue;
      }
      const quoteSol = Number(fill.quote_lamports) / LAMPORTS;
      if (fill.side === 'buy') {
        this.buysFilled += 1;
        this.entriesPerCoin.set(fill.mint, (this.entriesPerCoin.get(fill.mint) ?? 0) + 1);
        if (quoteSol >= 0.01) this.boughtQualified.add(fill.mint);
        this.open.set(fill.mint, {
          sleeve: intent?.kind === 'filler' ? 'filler' : 'main',
          entrySlot: fill.slot,
          costSol: Math.max(quoteSol, 1e-9),
          peak: 1,
        });
      } else {
        this.sellsFilled += 1;
        if (this.boughtQualified.has(fill.mint)) this.roundTrips.add(fill.mint);
        const held = this.open.get(fill.mint);
        if (held !== undefined) {
          this.lastExitProfitable.set(fill.mint, quoteSol > held.costSol);
          this.open.delete(fill.mint);
        }
      }
    }
  }

  private readEvents(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const coin = this.coin(event.mint, event.slot);
        coin.creator = event.creator;
        continue;
      }
      if (event.event === 'CompleteEvent') {
        this.coin(event.mint, event.slot).complete = true;
        continue;
      }
      const coin = this.coin(event.mint, event.slot);
      if (coin.creator === null) coin.creator = event.creator;
      this.active.add(event.mint);
      coin.trades += 1;
      coin.lastTradeSlot = event.slot;
      const quoteSol = Number(event.quote_amount) / LAMPORTS;
      if (event.is_buy) {
        coin.buys += 1;
        if (coin.buyers.size < 500) coin.buyers.add(event.user);
      } else if (coin.creator !== null && event.user === coin.creator) {
        coin.creatorSold = true;
      }
      coin.flows.push({ slot: event.slot, sol: event.is_buy ? quoteSol : -quoteSol });
      if (coin.flows.length > 400) {
        coin.flows = coin.flows.filter((f) => f.slot > event.slot - 600);
      }
      const vt = Number(event.virtual_token_reserves);
      const vq = Number(event.virtual_quote_reserves);
      if (vt > 0 && vq > 0) {
        const last = coin.samples[coin.samples.length - 1];
        if (last === undefined || event.slot - last.slot >= 10) {
          coin.samples.push({ slot: event.slot, price: vq / vt });
          if (coin.samples.length > 300) {
            coin.samples = coin.samples.filter((s) => s.slot >= event.slot - 1_500);
          }
        }
      }
    }
  }

  private coin(mint: string, slot: number): CoinStats {
    let coin = this.coins.get(mint);
    if (coin === undefined) {
      coin = {
        mint,
        creator: null,
        creatorSold: false,
        trades: 0,
        buys: 0,
        buyers: new Set<string>(),
        firstSlot: slot,
        lastTradeSlot: slot,
        samples: [],
        flows: [],
        complete: false,
      };
      this.coins.set(mint, coin);
    }
    return coin;
  }

  // Drop bookkeeping for positions the harness already closed (curve
  // completed, flattened), and adopt any holding we somehow have no record of.
  private reconcile(state: BotState, now: number): void {
    for (const mint of [...this.open.keys()]) {
      if (!state.positions.has(mint) && !this.hasPending(mint)) this.open.delete(mint);
    }
    for (const [mint, holding] of state.positions) {
      if (!this.open.has(mint)) {
        this.open.set(mint, {
          sleeve: 'main',
          entrySlot: now,
          costSol: Math.max(Number(holding.cost_lamports) / LAMPORTS, 1e-9),
          peak: 1,
        });
      }
    }
  }

  private hasPending(mint: string): boolean {
    for (const intent of this.pending.values()) if (intent.mint === mint) return true;
    return false;
  }

  private pendingCount(kind: Sleeve | 'exit'): number {
    let n = 0;
    for (const intent of this.pending.values()) if (intent.kind === kind) n += 1;
    return n;
  }

  private openCount(sleeve: Sleeve): number {
    let n = 0;
    for (const trade of this.open.values()) if (trade.sleeve === sleeve) n += 1;
    return n;
  }

  private sweep(now: number): void {
    for (const [mint, coin] of this.coins) {
      const stale = now - coin.lastTradeSlot > 20_000;
      if (stale && !this.open.has(mint) && !this.hasPending(mint)) {
        this.coins.delete(mint);
        this.active.delete(mint);
      }
    }
  }

  // ---- valuation ---------------------------------------------------------

  // Estimated SOL a full sell would return right now: constant-product output
  // against the virtual reserves, less roughly the curve fees.
  private sellValueSol(state: BotState, mint: string, tokens: bigint): number {
    const curve = state.curves.get(mint);
    if (curve === undefined) return 0;
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
    const held = Number(tokens);
    if (vt <= 0 || vq <= 0 || held <= 0) return 0;
    return (vq * held) / (vt + held) * FEE_KEEP;
  }

  private trackEquity(state: BotState): void {
    let equity = Number(state.cash) / LAMPORTS;
    for (const [mint, holding] of state.positions) {
      equity += this.sellValueSol(state, mint, holding.token_amount);
    }
    if (equity > this.peakEquitySol) this.peakEquitySol = equity;
    if (this.peakEquitySol > 0) {
      const dd = 1 - equity / this.peakEquitySol;
      if (dd > this.maxDrawdown) this.maxDrawdown = dd;
    }
  }

  private drawdown(): number {
    return this.maxDrawdown;
  }

  // ---- exits -------------------------------------------------------------

  private decideExits(
    state: BotState,
    now: number,
    elapsed: number,
    orders: OrderInput[],
    orderCap: number,
  ): void {
    for (const [mint, holding] of state.positions) {
      if (orders.length >= orderCap) return;
      if (this.hasPending(mint)) continue;
      const trade = this.open.get(mint);
      if (trade === undefined) continue;
      const coin = this.coins.get(mint);
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) continue;
      const value = this.sellValueSol(state, mint, holding.token_amount);
      const multiple = value / trade.costSol;
      if (multiple > trade.peak) trade.peak = multiple;
      const age = now - trade.entrySlot;
      const reserveSol = curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS;
      const quietFor = coin === undefined ? age : now - coin.lastTradeSlot;

      let urgent = false;
      let exit = false;
      if (elapsed >= FLATTEN_SLOT) {
        exit = true;
        urgent = true;
      } else if (trade.sleeve === 'filler') {
        exit =
          age >= FILLER_TIME_STOP_SLOTS ||
          multiple >= 1.1 ||
          multiple <= 0.9 ||
          quietFor >= 400 ||
          (age > 60 && reserveSol < 2);
        urgent = multiple <= 0.9 || quietFor >= 400;
      } else {
        if (multiple <= STOP_LOSS) {
          exit = true;
          urgent = true;
        } else if (multiple >= TAKE_PROFIT) {
          exit = true;
        } else if (trade.peak >= TRAIL_ARM && multiple <= trade.peak * TRAIL_KEEP) {
          exit = true;
        } else if (age >= TIME_STOP_SLOTS) {
          exit = true;
        } else if (quietFor >= DEAD_SLOTS || (age > 100 && reserveSol < 3)) {
          exit = true;
          urgent = true;
        } else if (coin !== undefined && coin.creatorSold && age > 50 && multiple <= 1.25) {
          exit = true;
          urgent = true;
        }
      }
      if (!exit) continue;
      const clientId = `x${++this.orderCounter}`;
      this.pending.set(clientId, { kind: 'exit', mint, stakeSol: 0 });
      orders.push({
        side: 'sell',
        client_id: clientId,
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: urgent ? 2_500 : 1_200,
      });
    }
  }

  // ---- entries -----------------------------------------------------------

  private momentum(coin: CoinStats, now: number): number | null {
    const last = coin.samples[coin.samples.length - 1];
    if (last === undefined) return null;
    const target = now - 250;
    let best: PriceSample | null = null;
    // Samples are in slot order, so walk backwards and stop once they fall
    // out of the reference window instead of scanning the whole history.
    for (let i = coin.samples.length - 1; i >= 0; i -= 1) {
      const sample = coin.samples[i];
      if (sample.slot < now - 600) break;
      if (sample.slot > now - 150) continue;
      if (best === null || Math.abs(sample.slot - target) < Math.abs(best.slot - target)) {
        best = sample;
      }
    }
    if (best === null || best.price <= 0) return null;
    return last.price / best.price;
  }

  private recentFlow(coin: CoinStats, now: number): number {
    let sum = 0;
    for (let i = coin.flows.length - 1; i >= 0; i -= 1) {
      const flow = coin.flows[i];
      if (flow.slot <= now - 250) break;
      sum += flow.sol;
    }
    return sum;
  }

  // Coins that have gone quiet cannot pass the recency checks anyway; drop
  // them from the scan set until they trade again.
  private pruneActive(now: number): void {
    for (const mint of this.active) {
      const coin = this.coins.get(mint);
      if (coin === undefined || now - coin.lastTradeSlot > 150) this.active.delete(mint);
    }
  }

  private entryAllowed(mint: string, now: number): boolean {
    if (this.open.has(mint) || this.hasPending(mint)) return false;
    const until = this.cooldownUntil.get(mint);
    if (until !== undefined && now < until) return false;
    return true;
  }

  // One trade per coin, plus a single re-entry after a profitable exit.
  private mainHistoryAllowed(mint: string): boolean {
    const entries = this.entriesPerCoin.get(mint) ?? 0;
    if (entries === 0) return true;
    return entries === 1 && this.lastExitProfitable.get(mint) === true;
  }

  private decideEntries(
    state: BotState,
    now: number,
    elapsed: number,
    orders: OrderInput[],
    orderCap: number,
  ): void {
    this.pruneActive(now);
    const maxOpen = state.hello.caps.max_open_positions;
    let committed = state.committedPositionCount();
    // Positions we just decided to exit still count until the sell fills,
    // which committedPositionCount already reflects; buys below add to it.
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    const cashBuffer = toLamports(0.03);
    let buysThisBatch = 0;

    const tryBuy = (sleeve: Sleeve, mint: string, stake: bigint, slippageBps: number): boolean => {
      if (orders.length >= orderCap || buysThisBatch >= 3) return false;
      if (committed >= maxOpen) return false;
      if (stake <= 0n || stake + txFee + cashBuffer > freeCash) return false;
      const clientId = `${sleeve === 'main' ? 'm' : 'f'}${++this.orderCounter}`;
      this.pending.set(clientId, { kind: sleeve, mint, stakeSol: Number(stake) / LAMPORTS });
      orders.push({
        side: 'buy',
        client_id: clientId,
        mint,
        quote_lamports: stake,
        max_slippage_bps: slippageBps,
      });
      committed += 1;
      buysThisBatch += 1;
      freeCash -= stake + txFee;
      return true;
    };

    // Main sleeve first: the guardrail fillers must not starve a real signal.
    if (elapsed <= LAST_MAIN_SLOT && this.drawdown() <= 0.42) {
      const room = MAIN_MAX_OPEN - this.openCount('main') - this.pendingCount('main');
      const wanted = Math.min(room, 2);
      if (wanted > 0) {
        for (const candidate of this.mainCandidates(state, now).slice(0, wanted)) {
          tryBuy('main', candidate.mint, candidate.stake, 800);
        }
      }
    }

    // Filler sleeve, paced against the distinct-coin guardrail.
    if (elapsed >= 100 && elapsed <= LAST_FILLER_SLOT) {
      const needed = this.fillersNeeded(elapsed);
      const room = FILLER_MAX_OPEN - this.openCount('filler') - this.pendingCount('filler');
      const wanted = Math.min(needed, room, 2);
      if (wanted > 0) {
        const relaxed = elapsed > 24_000 && this.distinctProgress() < 18;
        for (const mint of this.fillerCandidates(state, now, relaxed).slice(0, wanted)) {
          tryBuy('filler', mint, toLamports(FILLER_STAKE_SOL), 600);
        }
      }
    }
  }

  private distinctProgress(): number {
    const progress = new Set<string>(this.roundTrips);
    for (const mint of this.boughtQualified) progress.add(mint);
    for (const intent of this.pending.values()) {
      if (intent.kind !== 'exit' && intent.stakeSol >= 0.01) progress.add(intent.mint);
    }
    return progress.size;
  }

  private fillersNeeded(elapsed: number): number {
    const progress = this.distinctProgress();
    if (progress >= DISTINCT_TARGET) return 0;
    const share = clamp(elapsed / DISTINCT_DEADLINE_SLOT, 0, 1);
    const desired = Math.ceil(4 + (DISTINCT_TARGET - 4) * share);
    return Math.max(0, desired - progress);
  }

  private mainCandidates(
    state: BotState,
    now: number,
  ): { mint: string; stake: bigint; score: number }[] {
    const out: { mint: string; stake: bigint; score: number }[] = [];
    for (const mint of this.active) {
      const coin = this.coins.get(mint);
      if (coin === undefined) continue;
      if (coin.complete || coin.creatorSold) continue;
      if (coin.trades < MAIN_MIN_TRADES || coin.buyers.size < MAIN_MIN_BUYERS) continue;
      if (now - coin.lastTradeSlot > 100) continue;
      const buyShare = coin.buys / coin.trades;
      if (buyShare < MAIN_MIN_BUY_SHARE) continue;
      if (!this.entryAllowed(coin.mint, now) || !this.mainHistoryAllowed(coin.mint)) continue;
      const curve = state.curves.get(coin.mint);
      if (curve === undefined || curve.complete) continue;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (reserveSol < MAIN_MIN_RESERVE_SOL) continue;
      const momentum = this.momentum(coin, now);
      if (momentum === null || momentum < MAIN_MOMENTUM_LOW || momentum > MAIN_MOMENTUM_HIGH) {
        continue;
      }
      const flow = this.recentFlow(coin, now);
      if (flow <= 0) continue;

      const momentumScore = Math.max(0, 1.2 - Math.abs(Math.log(momentum / 1.45)));
      const flowScore = clamp(flow / Math.max(1, reserveSol * 0.05), -1, 2) * 0.5;
      const score =
        2.2 * buyShare +
        0.04 * Math.min(coin.buyers.size, 40) +
        momentumScore +
        flowScore +
        (Math.min(reserveSol, 120) / 120) * 0.6;

      let stakeSol = 0.45 + 0.3 * clamp((score - 2) / 3, 0, 1);
      if (this.drawdown() > 0.3) stakeSol *= 0.5;
      stakeSol = Math.min(stakeSol, MAIN_MAX_STAKE_SOL);
      const cap = state.maxBuyLamports(coin.mint);
      let stake = toLamports(stakeSol);
      const capStake = (cap * 99n) / 100n;
      if (stake > capStake) stake = capStake;
      if (stake < toLamports(MAIN_MIN_STAKE_SOL)) continue;
      out.push({ mint: coin.mint, stake, score });
    }
    out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    return out;
  }

  private fillerCandidates(state: BotState, now: number, relaxed: boolean): string[] {
    const minReserve = relaxed ? 4 : FILLER_MIN_RESERVE_SOL;
    const minTrades = relaxed ? 8 : FILLER_MIN_TRADES;
    const minBuyers = relaxed ? 6 : FILLER_MIN_BUYERS;
    const minBuyShare = relaxed ? 0.55 : FILLER_MIN_BUY_SHARE;
    const scored: { mint: string; score: number }[] = [];
    for (const mint of this.active) {
      const coin = this.coins.get(mint);
      if (coin === undefined) continue;
      if (coin.complete || coin.creatorSold) continue;
      if ((this.entriesPerCoin.get(coin.mint) ?? 0) > 0) continue; // must add a distinct coin
      if (coin.trades < minTrades || coin.buyers.size < minBuyers) continue;
      if (now - coin.lastTradeSlot > 150) continue;
      const buyShare = coin.buys / coin.trades;
      if (buyShare < minBuyShare) continue;
      if (!this.entryAllowed(coin.mint, now)) continue;
      const curve = state.curves.get(coin.mint);
      if (curve === undefined || curve.complete) continue;
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (reserveSol < minReserve || reserveSol >= FILLER_MAX_RESERVE_SOL) continue;
      if (state.maxBuyLamports(coin.mint) < toLamports(FILLER_STAKE_SOL * 1.05)) continue;
      const momentum = this.momentum(coin, now);
      if (momentum !== null && (momentum < 0.9 || momentum > 2.6)) continue;
      const flow = this.recentFlow(coin, now);
      if (flow < -1) continue;
      const momentumScore =
        momentum === null ? 0 : Math.max(0, 1 - Math.abs(Math.log(momentum / 1.15)));
      const score =
        2 * buyShare +
        0.05 * Math.min(coin.buyers.size, 30) +
        momentumScore +
        clamp(flow, -1, 2) * 0.3 +
        Math.min(reserveSol, 60) / 60;
      scored.push({ mint: coin.mint, score });
    }
    scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    return scored.map((c) => c.mint);
  }
}
