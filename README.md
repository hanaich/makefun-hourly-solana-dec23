# makefun-hourly-solana-dec23

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/hanaich/makefun-hourly-solana-dec23/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/hanaich/makefun-hourly-solana-dec23/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

Deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, hourly bars, ranked by net PnL over a forward
72-hour window). Paper money only; no real funds are traded.

## Strategy

Continuous-regime cross-sectional momentum, built for a blind 72-hour
window where a place requires beating equal-weight buy-and-hold:

- **Probe basket** — 3.5% of equity in every symbol on the first
  tradable bar, so an opening rally is not missed while signal history
  builds, yet an opening slide can only dent the book.
- **Momentum score** — `0.5·log-return(3h) + log-return(12h)` minus a
  realised-volatility penalty, recomputed every 12 bars from bar 12.
- **Continuous regime gate** — target exposure slides between 3% and
  92% with the median symbol score and the share of symbols scoring
  positive, instead of a binary switch that whipsaws around zero.
- **Allocation** — exposure spread evenly over the top 5 symbols with a
  24% per-symbol cap (under the harness limit) and a $200 no-trade band
  so fee churn cannot eat the edge.
- **Rotation mechanics** — exits sell first; buys go out the same bar
  from cash on hand, and only the unfunded remainder is deferred to the
  next bar to spend sell proceeds, avoiding pure fee churn. Orders
  carry bounded `max_slippage_bps` (250 buys / 600 sells).
- **Guardrail insurance** — a −12% catastrophe stop with cooldown
  (drawdown limit) and a late min-trades top-up (8-trade minimum).

## Run

`main.ts` speaks the bars-replay line protocol via the vendored SDK in
`vendor/makefun-bars.ts`; grade it with the kit's `grade-local`.
