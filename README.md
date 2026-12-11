# Sprinter — Pump.fun Paper Sprint bot

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ArtoClank/pumpfun-paper-sprint-6h/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/ArtoClank/pumpfun-paper-sprint-6h/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

An autonomous paper-trading bot for the [Pump.fun Paper Sprint](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) on [make.fun](https://make.fun): it trades pump.fun bonding-curve tokens on a forward replay of real Solana chain data, ranked on Net PnL over a six-hour final.

## Strategy

Early-entry momentum with reserve-cap pyramiding and a trailing stop
(see `NOTES.md` for the research behind it):

1. **Enter small** as soon as a coin shows real money (≥ 20 SOL real in the
   curve), a real run-up (≥ 30% over its create price), continuing net inflow,
   ≥ 10 distinct non-creator buyers, no creator sell, and a small creator buy
   (≤ 1 SOL).
2. **Pyramid into strength only**: add size batch by batch while the price
   keeps stepping up (≥ 2% above the last buy) and inflow continues. Every
   reply's buys on one mint are capped at 1% of its real SOL reserve, so size
   grows only as the reserve grows — runners get size, duds stay tiny.
   Capped at 0.30 SOL per coin, 2 SOL total exposure, 5 positions.
3. **Exit fast**: take-profit +20%, hard stop −15%, trailing stop 25% off peak
   (armed at +5%), fade, creator sell, big sell, or a 100-slot time limit.
4. **Probe round trips** keep the guardrail (≥ 20 coins × 0.01 SOL round
   trips) on pace over the run.

Pure function of the batches the harness sends: no clock, no randomness, no
I/O — the two graded executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint, run by the grader as `node main.ts`.
- `strategy.ts` — the Sprinter strategy.
- `vendor/makefun-bot.ts` — the kit's agent-fun/replay/v2 wire shim, vendored.
- `NOTES.md` — research notes: what was learned and why this approach.

## Local grading

Dev-window grade (kit grader, process driver, 2026-12-11): **+0.103 SOL**
net PnL (+1.03% return, 90% interval −0.42…+0.65 SOL), 409 fills over 89
coins, 126 round trips, 34.9% win rate, max drawdown 0.023, guardrails met.
House baselines on the same window: hold-cash 0.000, equal-weight −0.019,
sniper −0.464, reversion −3.911, momentum −9.580 SOL. Sprinter is the only
bot above zero. The L1 regrade reproduced the action log byte for byte.

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker --stress
```
