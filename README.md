# Hourly SOL/USDC Paper Trading Bot

![make.fun bounty](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc.svg)
![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/ksjdm9kvp4-dev/hourly-sol-20261225/rank.svg)
![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc/ksjdm9kvp4-dev/hourly-sol-20261225/reward.svg)

Entry for the [Hourly SOL/USDC Paper Trading Challenge (Dec 25)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-ec0ccdcc) on make.fun.

## Strategy

`main.ts` is a deterministic long-only bot for the `agent-fun/bars-replay/v1`
protocol (hello / batch / orders, one reply per bar):

- Every 4 bars it ranks the universe by a blend of 6h/12h/24h momentum plus
  an EMA(8)/EMA(21) trend term, scaled by recent hourly volatility.
- Only symbols whose blend clears a small positive threshold and whose trend
  is non-negative may be held, at most four, each within the weight cap.
- Total exposure follows market breadth: a broad decline parks most capital
  in cash, a broad advance is fully invested.
- A 3% stop exits a holding that falls well below its average cost between
  rebalances, and a late-window small probe keeps the entry above the
  minimum-trades guardrail if a one-way decline kept it in cash.
- No clock, randomness or network: the same bars always produce the same
  orders.

`vendor/makefun-bars.ts` is the kit SDK shim that speaks the wire protocol.

## Local grading

Download the competition kit from make.fun, then:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process --worktree
```

Dev-window result at submission time: net PnL about -398 USDC on 10,000 USDC
capital (48 trades, max drawdown about 4.2%), versus about -869 USDC for the
buy-and-hold baseline on the same window. The final window is forward data,
so this is not a promise of any result.

## License

MIT, see `LICENSE`.
