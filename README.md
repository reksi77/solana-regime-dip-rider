# solana-regime-dip-rider

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/reksi77/solana-regime-dip-rider/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/reksi77/solana-regime-dip-rider/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Entry for the make.fun bounty
[Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e):
an offline, deterministic hourly-bars trading bot for the
`agent-fun/bars-replay/v1` replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
WIF; $10,000 USDC; long only; 25% max weight per asset).

## Strategy

A 72-hour window is mostly one regime, and the two regimes want opposite
books:

- **Trend mode** — when the median asset's trailing 18-bar return is above
  +0.5%, hold the whole universe equal-weight. Riding fully invested is the
  only way to keep up with a buy-and-hold baseline in an uptrend.
- **Dip mode** — when that median return is below −0.5%, hold nothing except
  the deepest short-term dips: up to four assets trading at least 1.5% under
  their 12-bar average, 25% each, each sold back as it recovers to within
  0.3% of its average.
- Between the thresholds the previous mode persists (hysteresis), decisions
  happen every 6 bars, and a 2%-of-equity no-trade band keeps small drifts
  from paying the ~30bps round trip. A participation floor late in the
  window (from bar 54, if fewer than 8 fills so far) holds a slice of every
  asset so a quiet window still clears the minimum-trade guardrail.

Parameters were chosen for robustness across rolling 72-hour blocks of the
dev window and a mirrored (return-inverted) uptrend stress of it, not for
the best dev score: the dev window is a broad downtrend where simply
holding cash beats buy-and-hold, so a dev-maximal bot would be a cash bot
that loses badly if the final window rises. This bot is built to be
respectable in both regimes rather than brilliant in one; no result is
promised.

## Run

Node 22.18+ runs the TypeScript directly; the bot speaks one JSON line per
message on stdin/stdout:

```sh
node main.ts
```

It reads `hello` / `batch` / `done` lines and answers each batch with one
`reply` line of orders. It is a pure function of the input lines — no
clock, randomness, network, or environment — so repeated runs are
byte-identical.

## License

MIT, see [LICENSE](LICENSE).
