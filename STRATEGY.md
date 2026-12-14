# Strategy notes

Competition: `u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2`
(Pump.fun 6H Paper Sprint (Dec 14): Free Entry, Top 10 Paid). This is
the same momentum-breakout design the author ran in the earlier Dec 13
6h replay sprint, re-entered for this Dec 14 sprint with the
competition slug updated; the parameters below are the ones in
`main.ts`, unchanged in substance and deliberately not refitted to any
dev window.

## Market structure assumed

- Paper capital 10 SOL, max 5 open positions, max 16 orders per batch,
  no shorts, no leverage, fills land 2 slots after the order batch.
- Order size capped at 100 bps (1%) of the curve's real SOL reserve.
- Fees: ~95 bps protocol + ~30 bps creator fallback each way, plus a
  fixed base + priority fee per transaction. A round trip therefore
  needs a move comfortably above ~2.5% plus fixed fees to profit.
- Final window: 6 hours of live pump.fun bonding-curve events starting
  when entries close; the dev window is only a small sample, so
  parameters are kept round and structural rather than fitted to dev
  coins.

## Signal

Per mint the bot keeps sampled prices (every 25 slots, ~2,250 slots of
history), decayed buy/sell volume EMAs (200-slot half-life), trade
count, and a distinct-buyer set. A candidate must be young
(created within 22,000 slots), liquid but not nearly graduated
(about 1.15–2 SOL real reserve minimum depending on urgency, 35 SOL
maximum), recently traded, with dominant buy flow and positive
750-slot momentum that is not already dumping from its 1,500-slot peak.
Candidates are scored by momentum, buy share, flow size, and buyer
breadth, minus peak drawdown; ties break on mint string.

## Sizing and exits

Conviction size is 0.03–0.13 SOL scaled by score, capped by the
reserve cap and 30% of free cash, halved when equity is below 7 SOL.
Exits: +45% take-profit, trailing stop after a +25% peak (18% giveback),
-18% hard stop, momentum-flip exit when in profit, liquidity-drain
exit, and time stops at ~12/24/50 minutes for dead/slow/any position.
Everything flattens 1,500 slots before the window ends.

## Guardrail pacing

Paid places require >=0.01 SOL round trips on >=20 distinct coins and
max drawdown <=50%. Expected progress is ~28 round trips spread over
the window; falling behind raises an urgency factor that linearly
loosens reserve, momentum, buy-share, flow, and peak-drawdown filters.
After slot 40,000 with fewer than 20 coins banked, desperation mode
trades 0.015 SOL positions with fast exits (+/-12% or 400 slots) purely
to bank distinct round trips. Completed mints are not rebought until
24 distinct coins are banked. New conviction entries stop below
5.4 SOL equity to protect the drawdown line.

## What was deliberately not done

- No fitting to the dev window's specific coins; the final window is
  unseen live data, so robustness beats dev score.
- No randomness, wall clock, or network access: replay must be
  byte-identical across the grader's two executions.
- No averaging down, no martingale, no leverage-like sizing: one entry
  per mint at a time, exits are unconditional.
