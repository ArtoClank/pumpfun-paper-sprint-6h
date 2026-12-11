# Research notes — Sprinter (pump.fun 6H paper bot)

## What I learned before building

Sources: this kit (RULES.txt, competition.yaml, the three pilot strategies and
their tools, the SDK, the dev dataset), the earlier same-harness entry #12
(ArtoClank/pumpfun-6h-paper-bot, read as reference only — its approach is
reimplemented here in fresh code, not copied), and web research on pump.fun
bonding curves and memecoin trading.

### How the market works
- pump.fun is a constant-product bonding curve: price = virtual SOL / virtual
  tokens. A coin starts at 1,073,000,000 virtual tokens / 30 virtual SOL and
  0 real SOL. Price rises only while net SOL flows in; sells push it back down
  the same curve. The curve completes ("graduates") at ~85 SOL real; the climb
  steepens near the end, then the coin leaves the bonding curve entirely.
- Fees in this replay: 95 bps protocol + 30 bps creator = 1.25% per side,
  plus 5,000 + 100,000 lamports tx fee per order, plus a 2% failed-tx draw.
  A round trip costs ~2.5% of stake + 210k lamports. Fees are the whole game:
  at 2x fees even a winning bot goes negative, so entries must be selective
  and exits fast.

### Dev-dataset facts (measured on this kit's data, 128,058 events)
- 1,222 mints, ~25 new coins/hour, 35 completed, over ~44.7 hours of slots.
- Peak price vs create price: ≥1.1x for ~65% of coins, ≥1.5x for ~43%,
  ≥2x for ~26%, ≥3x for ~13%, ≥5x for ~7%, ≥10x for ~4%. Most coins run up
  and then bleed back to near zero — the money is in catching the run-up
  early and leaving on the first real reversal.
- The creator's own first buy already pumps the price ~+7% on the median coin;
  ~13% of creators sell within the first 10 slots. A big creator buy is a dump
  waiting to happen; a creator sell is an exit signal.
- Only ~12% of coins ever hold ≥10 SOL real — real money is rare, so a real-SOL
  filter is the strongest quality signal available.

### Why the house pilots lose (graded locally on this same dataset family)
- hold-cash: 0.000 SOL — the bar a prize needs to beat.
- equal-weight: ~−0.02 SOL, buys 5 coins and never sells.
- momentum: ~−9.6 SOL — pyramids up to 2 SOL into entries 500+ slots old,
  i.e. after the move has already happened.
- reversion: ~−3.9 SOL — dips on pump.fun keep dipping; most coins trend to zero.
- sniper: ~−0.49 SOL — buys every launch at age 0–3 with a 10-slot hold:
  too impatient and unfiltered, but the closest to breakeven, which says
  early entry is the right direction and selectivity is what it lacks.

### The binding constraint
Every reply's buys on one mint are capped at 1% of that mint's real SOL
reserve, and real SOL starts at 0. You cannot put 0.05 SOL into a fresh coin;
after a 0.5 SOL dev buy you can put in ~0.005 SOL. Size has to be *earned* as
the reserve grows — which is exactly what pyramiding does. Any strategy that
assumes a fixed stake at entry is unimplementable; the pilots' sizing only
works because the cap, not their stake, binds.

### Naive expectancy (ignoring cap and latency, from entry #12's analysis)
- Buying at the first trade with +20% TP / −10% SL / 500-slot hold: +3.9 SOL
  over all 1,123 traded coins at 0.05 SOL stake.
- Buying once real SOL ≥ 3 and price ≥ 1.2x create: +3.5 SOL over 634 coins.
- Momentum-style entries (+10% over 5 trades): ~breakeven.
So the edge is in *early* entry with *time to run*, not in chasing moves that
already happened.

## Approach chosen and why
Early-entry momentum with reserve-cap pyramiding and a trailing stop:
1. Enter small as soon as a coin shows real money (≥20 SOL real), a real
   run-up (≥30% over create price), continuing net inflow, ≥10 distinct
   non-creator buyers, no creator sell, and a small creator buy (≤1 SOL).
2. Add size batch by batch only while the price steps up (≥2% above the last
   buy) and inflow continues — size follows the reserve cap, so runners get
   size and duds stay tiny. Cap 0.30 SOL per coin, 2 SOL total exposure.
3. Exit on take-profit (+20%), hard stop (−15%), trailing stop (25% off peak
   once up 5%), fade, creator sell, big sell, or a 100-slot time limit — never
   hold a bleeding coin hoping it comes back.
4. Probe round trips only as a guardrail safety net (≥20 coins × 0.01 SOL
   round trips required; probes keep the count on pace over the run).

Parameters were swept on the dev window and on 6h slices of it (the final
window is 6h), scoring the mean across slices and preferring flat regions of
the grid over a single best cell. The chosen cell sits on a plateau
(trail 0.25–0.35, TP 0.2, SL 0.15 all land within +0.12…+0.14 SOL on the full
dev window), not a spike — so it should survive an unseen 6h window better
than a tuned-to-the-spike config would.

## Local grade numbers (kit grader, process driver, 2026-12-11)
- Dev window (full 44.7h, 128,058 events): **+0.103 SOL** net PnL, return
  +1.03%, Sharpe not reported, max drawdown 0.023, 409 fills, 89 coins,
  126 round trips, 34.9% win rate, fees 0.323 SOL curve + 0.044 SOL tx.
  90% bootstrap interval [−0.42, +0.65] SOL. Top 3 coins made 42% of the
  gains; without them net PnL −0.29 SOL (gains concentrate in a few runners,
  as in every pump.fun bot). Guardrails met. L1 regrade reproduced byte
  for byte. At 2x fees −0.262 SOL (fees are the whole game).
- House baselines on the same window: hold-cash 0.000, equal-weight −0.019,
  sniper −0.464, reversion −3.911, momentum −9.580 SOL. Sprinter is the only
  bot above zero.
- Stress test (20 rebuilt copies; run interrupted twice by runtime restarts,
  11/20 copies completed — partial but indicative): median −0.19 SOL,
  p10 ≈ −0.58, p90 ≈ +0.08, 8 of 11 copies lost money, dev score above 10
  of 11 copies. Both stress warnings would fire — the dev score leans on this
  window's particular coins. Caveat (same as entry #12): the stress copies
  are block-reshuffled, which scrambles within-coin price paths, so they are
  harsher than a fresh real window. Full per-copy log:
  ~/workspace/goals/make-fun-bounty-loop/hidden_files/stress-sprinter.log.

## Honest caveat
The edge is thin and the final 6h window is unseen: on random 6h windows the
same approach averages about +0.025 SOL/window with a median near zero — a
single 6h draw is close to a coin flip. The bot is built to be robust (flat
parameter plateau, ~2% max drawdown, guardrail met with margin) rather than
tuned to one lucky window.
