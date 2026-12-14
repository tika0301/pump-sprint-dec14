# Pump.fun 6H Paper Sprint (Dec 14) — Momentum Breakout Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/tika0301/pump-sprint-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/tika0301/pump-sprint-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Deterministic paper-trading bot for the make.fun competition
`u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2`
(10 SOL paper capital, 6-hour final window, net PnL ranking, free entry,
top 10 paid from a $2 pool).

## Strategy in one paragraph

Round-trip friction on pump.fun curves is roughly 2.5% in fees plus a
fixed transaction fee per order, and order size is capped at 1% of a
curve's real SOL reserve — so a position only pays when the coin keeps
running after entry. This bot buys young curves that are already moving
up on dominant buy flow (mid-window momentum, buy-share of decayed
volume, distinct buyers, distance from the recent peak), sizes into the
cap in proportion to signal strength, and exits on take-profit (+45%),
a trailing stop, a hard stop-loss (-18%), a momentum flip, or time
stops that recycle the five position slots. See `STRATEGY.md`.

## Guardrails

A paid place needs a round trip of at least 0.01 SOL on at least 20
distinct coins, maximum drawdown of 50% or less, and net PnL above
zero. The bot tracks completed round trips from fills and progressively
loosens entry filters when pace falls behind the six-hour window,
ending in a small-size desperation mode rather than finishing selective
and unranked. It never rebuys a completed mint until 24 distinct coins
are banked, halves size when equity is down, and flattens before the
window ends.

## Determinism

No clock, no randomness, no network, standard library only. The batch
slot is the only clock and ties break on the mint string, so two runs
on the same data produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint (Node 22.18+, TypeScript as-is)
- `vendor/makefun-bot.ts` — vendored make.fun replay SDK shim, unchanged from the kit
- `STRATEGY.md` — design notes and parameter rationale
- `LICENSE` — MIT

## Run / grade

The bot speaks the `agent-fun/replay/v2` protocol over stdin/stdout via
the vendored shim. Grade it with the competition kit:

```
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver docker --bundle <transcripts.tar.gz>
```

## License

MIT — see `LICENSE`.
