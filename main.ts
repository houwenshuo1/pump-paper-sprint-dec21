// Pump.fun 6H paper sprint bot (Dec 21): proven-coin momentum, bigger
// stakes on full-signal coins, exits that let a runner run.
// The grader runs `node main.ts`; vendor/makefun-bot.ts is the kit SDK
// shim, vendored byte for byte, and strategy.ts holds the trading logic.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
