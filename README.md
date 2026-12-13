# pump-sharpest-makefun

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/shanlanc/pump-sharpest-makefun/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/shanlanc/pump-sharpest-makefun/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A paper-trading bot for the Pump.fun 6h Paper Sprint. It watches every
pump.fun bonding curve on the replay, buys only while a burst is provably under
way — the real SOL reserve jumped over a short window on broad buying with
positive net flow — and then lets the winner run under a trailing stop, cutting
everything else fast with a hard stop, a shock-sell exit and a hard time stop.
One fixed-size buy per entry, no adds, no launch sniping, no wallet history.

## Run it

```sh
node main.ts
```

Runs on Node 22.18+ with no dependencies: it speaks `agent-fun/replay/v2` on
stdin/stdout through the vendored SDK shim in `vendor/makefun-bot.ts`. The
strategy is in `strategy.ts` (`createStrategy(DEFAULT_PARAMS)`).
