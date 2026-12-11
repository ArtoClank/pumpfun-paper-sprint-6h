// Sprinter: early-entry momentum on pump.fun bonding curves.
//
// Entry is main.ts at the repo root, run by the grader as `node main.ts`.
// The strategy lives in strategy.ts; the wire shim is vendored in
// vendor/makefun-bot.ts (a byte-identical copy of the kit's sdk/ts/makefun-bot.ts).
// The bot is a pure function of the batches the harness sends, so its two
// graded executions produce byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import { createSprinter, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createSprinter(DEFAULT_PARAMS));
