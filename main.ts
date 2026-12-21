// Entrypoint for the pump.fun paper-trading sprint.
//
// The harness speaks agent-fun/replay/v2 over stdin/stdout: a hello line, then
// one batch per slot, and this process answers each batch with its orders for
// that slot. All of the trading judgement lives in strategy.ts; this file only
// wires the vendored shim to that strategy and reports a short summary on
// stderr when the run is done (stdout belongs to the protocol replies).

import { runBot } from './vendor/makefun-bot.ts';
import { SprintStrategy } from './strategy.ts';

const strategy = new SprintStrategy();

await runBot({
  onHello(state) {
    strategy.hello(state);
    console.error(
      `hello: capital=${state.hello.capital.lamports} lamports ` +
        `max_open=${state.hello.caps.max_open_positions} ` +
        `order_cap_bps=${state.hello.caps.max_order_bps_of_real_reserve} ` +
        `max_orders_per_batch=${state.hello.caps.max_orders_per_batch} ` +
        `latency_slots=${state.hello.latency_slots}`,
    );
  },
  onBatch(state, batch) {
    return strategy.batch(state, batch);
  },
  onDone(state, done) {
    const s = strategy.summary();
    console.error(
      `done reason=${done.reason} final_cash=${state.cash} lamports ` +
        `batches=${s.batches} buys_filled=${s.buysFilled} sells_filled=${s.sellsFilled} ` +
        `round_trip_coins=${s.roundTripCoins} rejected=${s.rejected} failed=${s.failed} ` +
        `peak_equity_sol=${s.peakEquitySol.toFixed(4)} max_drawdown=${s.maxDrawdown.toFixed(4)}`,
    );
  },
});
