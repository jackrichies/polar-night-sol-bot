# Polar Night SOL — Hourly Paper-Trading Bot

[![make.fun bounty](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/jackrichies/polar-night-sol-bot/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/jackrichies/polar-night-sol-bot/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

A deterministic, long-only paper-trading bot for make.fun's hourly Solana
bars replay (`agent-fun/bars-replay/v1`): seven symbols (FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH, WIF), hourly bars, orders decided on one bar fill
at the next bar's open. Nothing trades for real.

## Strategy

Three sleeves, all decided from hourly closes only:

1. **Washout dip-buy.** A symbol down 2–6% over 6 hours (or deeper) that
   prints a green, rising bar is bought, sized by breadth — how many of the
   seven symbols sit above their 12h average. Breadth of 1/7 or less, or a
   median 24h return below −6%, brakes the sleeve entirely. Mechanical
   exits: +3% take-profit, −2.8% stop, 10 bars held, price 2% above its
   12h average, or breadth collapsing while the trade is red.
2. **Capitulation rotation.** When the median symbol is down more than
   2.5% over 24h, the book rotates every 6 bars into the four weakest 24h
   performers at 23% each — buying the washed-out tail of a broad selloff.
   The sleeve empties when the median 24h return recovers.
3. **Regime commit.** Two breadth checks 6 bars apart at 5/7 or better
   with a positive median 12h return commit 24% each to the strongest
   symbols above their 12h average, held until breadth or the median
   trend breaks. This keeps beta in a rising tape instead of sitting in
   cash while buy-and-hold wins.

An activity floor opens two small probe positions from bar 24 if fewer
than 8 trades have filled, guarding the minimum-trades rule. No clock, no
randomness, ranking ties broken by symbol name — two executions produce
byte-identical action logs.

## Run

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

`vendor/makefun-bars.ts` is the kit's SDK shim, vendored byte-identical.

## License

MIT — see [LICENSE](LICENSE).
