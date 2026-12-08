# Pump.fun 6H Paper Bot — Pemburu Lambat

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/muherilobak-web/pumpfun-6h-paper-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/muherilobak-web/pumpfun-6h-paper-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

<sub>Entered on [make.fun](https://make.fun/?ref=bt57jd3y&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>

Deterministic paper-trading bot for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
bounty on make.fun. It trades paper SOL on a frozen 6-hour replay of
pump.fun chain data, starting from 10 SOL of paper capital.

## Strategy: Pemburu Lambat (Slow Hunter)

Most new coins die. This bot does not buy new coins blindly — it waits for
a coin to prove itself, then rides the winners with a trailing stop.

- **Wait for proof:** a coin must be at least 20 slots old, with at least
  5 observed trades, at least 50 distinct buyers besides the creator, a
  real quote reserve between 10 and 30 SOL, non-negative net flow over
  the last 50 slots, and at least 5 distinct buyers in that window. The
  creator must not have sold, and creator buys in the creation slot must
  stay under 2.5 SOL. Coins older than 1500 slots that were never bought
  are abandoned forever.
- **Enter at moderate size:** 0.3 SOL per coin, capped at 1% of the coin's
  current real quote reserve, at most 5 open positions.
- **Add to winners:** up to 2 adds of 0.1 SOL each, only 50+ slots after
  the last buy decision, only when the price is at least 2.5% above the
  last decision price and the 50-slot net flow is still non-negative.
- **Exit fast, let winners run:** 10% stop-loss below cost, a trailing stop
  that arms at +10% over cost and exits 8% below the best value seen, a
  3000-slot maximum hold, and an immediate exit when the creator sells
  while a position is held.
- **Pacing:** orders are split into 1–3 pieces depending on how far the
  fill count lags a 300-fill / 6-hour target, so the bot keeps a steady
  trading rhythm instead of bunching.

All money is integer lamports (`BigInt`); every price comparison is done by
integer cross-multiplication. The bot is a pure function of the messages it
receives: no clocks, no randomness, no file reads, no network, no
environment reads. Running it twice over the same replay produces
byte-identical action logs.

## Run

Requires Node.js 22 or later. No dependencies.

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol over JSON lines: it reads
`hello`, `batch`, and `done` messages on stdin and writes exactly one
`reply` per batch to stdout.
