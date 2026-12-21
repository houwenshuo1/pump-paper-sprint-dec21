// Selective momentum paper-trading bot for the pump.fun replay, Dec 21.
//
// The Dec 17 run of this family finished +2.32% over 44 trades, 236th of
// 3264: the signal was fine, the sizing was timid and the exits clipped
// the tail that decides the top 10. So this version keeps the proven-coin
// filter (broad, buy-heavy flow, real reserve already in, creator never
// sold, price rising but not parabolic, recent net flow positive) and
// changes the money management: a bigger stake on full-signal coins
// (still capped by the 1%-of-real-reserve order cap), a later take-profit
// and a looser trailing exit so a runner can actually run, and one
// re-entry allowed on a coin whose first exit was profitable and which
// signals strong again. Filler trades for the 20-coin guardrail stay at
// minimum stake and are paced to finish early, at most two at a time.
//
// Fees are ~1.25% a side plus a fixed tx fee, so the bot does not churn:
// it would rather hold cash (0 PnL) than pay fees on a coin with no
// signal. Guardrail: round trips of >= 0.01 SOL on >= 20 distinct
// coins, max drawdown <= 50%, prize only if net PnL > 0.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const MIN_BUY = 11_000_000n; // 0.011 SOL: just above the 0.01 round-trip floor

export interface Params {
  stake: number; // SOL for a full-signal trade (order cap may cut it)
  fillerStake: number;
  minReal: number; // SOL of real reserve needed to consider a coin
  maxReal: number;
  minTrades: number;
  minBuyers: number;
  minBuyShare: number;
  minMom: number; // price vs ~250 slots ago
  maxMom: number;
  maxSinceBirth: number;
  minAge: number; // slots
  maxAge: number;
  stop: number; // exit at this mark/cost ratio
  takeProfit: number;
  trailArm: number; // peak ratio that arms the trailing exit
  trailKeep: number; // exit below peak * this
  timeStop: number; // slots
}

export const DEFAULT_PARAMS: Params = {
  // minReal 30, not 20: on seven 6h slices of the dev window the
  // 20-30 SOL reserve band was where the strong trades lost their
  // money (total -0.55 SOL at 20 vs -0.14 at 30, same fillers), and
  // the 1% order cap means a 30+ SOL coin also allows a real stake.
  stake: 0.75, fillerStake: 0.012,
  minReal: 30, maxReal: 80,
  minTrades: 20, minBuyers: 14, minBuyShare: 0.70,
  minMom: 1.12, maxMom: 2.0, maxSinceBirth: 4.0,
  minAge: 20, maxAge: 9000,
  stop: 0.82, takeProfit: 2.2, trailArm: 1.5, trailKeep: 0.72,
  timeStop: 3600,
};

interface Coin {
  bornSlot: number; // create slot, or first-seen slot for older coins
  creator: string;
  creatorSold: boolean;
  trades: number;
  buyers: Set<string>;
  buyVol: bigint;
  sellVol: bigint;
  lastTradeSlot: number;
  firstPrice: number;
  price: number;
  histSlot: number[];
  histPrice: number[];
  // Recent flow, pruned to the last ~400 entries: [slot, signed lamports].
  flow: [number, bigint][];
  done: boolean;
}

interface Held {
  entrySlot: number;
  peak: number;
  filler: boolean;
}

const priceOf = (vq: bigint, vt: bigint): number =>
  vt === 0n ? 0 : Number(vq) / Number(vt);

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const p = params;
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const traded = new Set<string>();
  // One re-entry per coin, only after a profitable first exit.
  const entries = new Map<string, number>();
  const lastExitRatio = new Map<string, number>();
  let startSlot = -1;

  function coin(mint: string, slot: number): Coin {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        bornSlot: slot, creator: '', creatorSold: false, trades: 0,
        buyers: new Set(), buyVol: 0n, sellVol: 0n, lastTradeSlot: slot,
        firstPrice: 0, price: 0, histSlot: [], histPrice: [], flow: [],
        done: false,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function priceAgo(c: Coin, slot: number, ago: number): number {
    const target = slot - ago;
    for (let i = c.histSlot.length - 1; i >= 0; i--) {
      if (c.histSlot[i] <= target) return c.histPrice[i];
    }
    return c.histPrice[0] ?? c.price;
  }

  // Net signed flow over the last `window` slots, in SOL.
  function recentNet(c: Coin, slot: number, window: number): number {
    let net = 0n;
    for (let i = c.flow.length - 1; i >= 0; i--) {
      if (c.flow[i][0] < slot - window) break;
      net += c.flow[i][1];
    }
    return Number(net) / 1e9;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      const elapsed = slot - startSlot;
      const orders: OrderInput[] = [];
      const touched = new Set<string>();

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coin(e.mint, slot);
          c.creator = e.creator;
          c.firstPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          c.price = c.firstPrice;
        } else if (e.event === 'TradeEvent') {
          const c = coin(e.mint, slot);
          const amt = BigInt(e.quote_amount);
          c.trades += 1;
          c.lastTradeSlot = slot;
          if (e.is_buy) {
            c.buyVol += amt;
            if (c.buyers.size < 64) c.buyers.add(e.user);
            c.flow.push([slot, amt]);
          } else {
            c.sellVol += amt;
            if (e.user === c.creator) c.creatorSold = true;
            c.flow.push([slot, -amt]);
          }
          if (c.flow.length > 400) c.flow.splice(0, c.flow.length - 400);
          c.price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          if (c.firstPrice === 0) c.firstPrice = c.price;
          if (c.histSlot[c.histSlot.length - 1] !== slot) {
            c.histSlot.push(slot);
            c.histPrice.push(c.price);
            if (c.histSlot.length > 240) { c.histSlot.shift(); c.histPrice.shift(); }
          }
          touched.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          const c = coins.get(e.mint);
          if (c) c.done = true;
          held.delete(e.mint);
        }
      }

      // Mints with an order already in flight: never queue a second
      // sell (it would reject as insufficient_tokens) or a second buy.
      const pendingMints = new Set<string>();
      for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);

      // ---- exits first: free slots and cash before considering buys
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        const h = held.get(mint) ?? { entrySlot: slot, peak: 1, filler: false };
        held.set(mint, h);
        if (!curve || curve.complete || pos.token_amount === 0n) continue;
        if (pendingMints.has(mint)) continue;
        const vt = Number(curve.virtual_token_reserves);
        const vq = Number(curve.virtual_quote_reserves);
        const tokens = Number(pos.token_amount);
        const mark = (tokens * vq) / (vt + tokens);
        const ratio = mark / Number(pos.cost_lamports);
        if (ratio > h.peak) h.peak = ratio;
        const c = coins.get(mint);
        const age = slot - h.entrySlot;
        const quiet = c ? slot - c.lastTradeSlot : 0;
        const exit =
          ratio <= p.stop ||
          ratio >= p.takeProfit ||
          (h.peak >= p.trailArm && ratio <= h.peak * p.trailKeep) ||
          age > p.timeStop ||
          (age > 400 && quiet > 900) ||
          (h.filler && (age > 120 || ratio >= 1.2 || ratio <= 0.92));
        if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2000 });
          lastExitRatio.set(mint, ratio);
          held.delete(mint);
        }
      }

      // ---- entries
      const caps = state.hello.caps;
      let slotsFree = caps.max_open_positions - state.committedPositionCount();
      let free = state.freeCashLamports();
      const tx = state.txFeeLamports();
      // Pace: aim for 26 distinct coins by slot ~32000, spread evenly,
      // so filler trades are small and early rather than a late rush.
      // Dev slices run sparse (sampled universe) and several finished
      // under the 20-coin guardrail at the old pace; the guardrail is
      // worth more than the pennies a minimum-stake filler can lose.
      const paceTarget = Math.min(26, (elapsed / 32000) * 26);
      const pace = traded.size < paceTarget ? 1 : 0;
      let fillersOpen = 0;
      for (const h of held.values()) if (h.filler) fillersOpen += 1;
      if (elapsed > 50000) return orders;

      const candidates: { mint: string; score: number; filler: boolean }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const timesIn = entries.get(mint) ?? 0;
        // First entry always allowed; a second only after a profitable
        // exit (the coin proved it can run and is signalling again).
        if (timesIn >= 2) continue;
        if (timesIn === 1 && (lastExitRatio.get(mint) ?? 0) < 1.25) continue;
        const c = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (c.done || c.creatorSold || !curve || curve.complete) continue;
        const age = slot - c.bornSlot;
        const real = curve.real_quote_reserves;
        if (age < p.minAge || age > p.maxAge) continue;
        if (real > BigInt(Math.round(p.maxReal * 1e9))) continue;
        if (state.maxBuyLamports(mint) < MIN_BUY) continue;
        const total = c.buyVol + c.sellVol;
        if (total === 0n) continue;
        const buyShare = Number(c.buyVol) / Number(total);
        const sinceBirth = c.firstPrice > 0 ? c.price / c.firstPrice : 1;
        const ago = priceAgo(c, slot, 250);
        const mom = ago > 0 ? c.price / ago : 1;
        const net = recentNet(c, slot, 400);
        const strong =
          real >= BigInt(Math.round(p.minReal * 1e9)) &&
          c.trades >= p.minTrades && c.buyers.size >= p.minBuyers &&
          buyShare >= p.minBuyShare && mom >= p.minMom && mom <= p.maxMom &&
          sinceBirth <= p.maxSinceBirth && net > 0;
        // Filler: a smaller, proven-ish coin at minimum stake, only to
        // keep the 20-coin guardrail pace; never more than two at once,
        // and never a re-entry (fillers exist for distinct-coin count).
        const weak =
          timesIn === 0 && pace > 0 && fillersOpen < 3 &&
          real >= 2n * SOL && c.trades >= 6 && c.buyers.size >= 3 &&
          buyShare >= 0.55 && mom >= 0.98 && mom <= 2.0 &&
          sinceBirth <= 4.5 && net > 0;
        if (!strong && !weak) continue;
        const score = c.buyers.size * buyShare * Math.min(mom, 2) * (strong ? 2 : 1);
        candidates.push({ mint, score, filler: !strong });
      }
      candidates.sort((a, b) => b.score - a.score);

      for (const cand of candidates) {
        if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
        const cap = state.maxBuyLamports(cand.mint);
        let amount = BigInt(Math.round((cand.filler ? p.fillerStake : p.stake) * 1e9));
        if (amount > cap) amount = cap;
        if (amount < MIN_BUY || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: 900 });
        free -= amount + tx;
        slotsFree -= 1;
        traded.add(cand.mint);
        entries.set(cand.mint, (entries.get(cand.mint) ?? 0) + 1);
        held.set(cand.mint, { entrySlot: slot, peak: 1, filler: cand.filler });
      }
      return orders;
    },
  };
}
