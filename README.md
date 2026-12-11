# Seasoned Dip-Bounce — Pump.fun Paper Sprint

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Nghyuu/pumpfun-free-3-entry-1/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/Nghyuu/pumpfun-free-3-entry-1/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the pump.fun replay sprint. It buys mature bonding
curves after a sharp pullback from a recent high, once the price ticks back
up with buyers still in the majority of recent flow — and exits fast, because
most of these coins fade.

## Strategy

- **Seasoning:** a coin only qualifies once it holds at least 15 SOL of real
  reserves, 30 distinct buyers and 30 trades. Young, thin curves are never
  touched.
- **Dip:** the price must fall at least 20% below its trailing high (3600
  slots). A further 5% slide below the dip, or 3600 slots without a bounce,
  cancels the setup.
- **Confirmation:** the price must recover 3.5% off the dip, with at least 10
  trades in the last 600 slots and buys at least 60% of recent quote volume.
  One entry per coin, 0.10 SOL a trade, at most 5 open positions.
- **Exits:** +25% take-profit, −12% stop-loss, a 12% trailing stop armed at
  +15%, and a 3600-slot hold cap. A 5% equity drawdown halts new entries; a
  10% drawdown flattens everything.

Everything is decided from slot numbers and integer price ratios — no clock,
no randomness — so two runs over the same data produce identical orders.

## How to run

The grader runs `node main.ts` on Node 22 (the harness speaks
`agent-fun/replay/v2` over stdin/stdout: a hello, then one batch of market
events per slot, one reply of orders per batch). No dependencies, no network,
no output file.

```
node main.ts
```

## Files

- `main.ts` — entrypoint: hands the strategy to the protocol shim.
- `strategy.ts` — the dip-bounce strategy and its tuned parameters.
- `vendor/makefun-bot.ts` — the kit's protocol shim, vendored byte-for-byte.
- `LICENSE` — MIT.

## Dev backtest (kit dev window, 24h, 1222 coins)

- Net PnL: **+0.3906 SOL** (10 SOL start)
- Fills: 210 · round trips: 105 · distinct coins: 105 (guardrail: ≥20) · W/L: 51/54
- Max drawdown: 2.08% (guardrail: ≤50%)
- Stable across failed-tx seeds (+0.41 / +0.41 SOL) and with no failed txs (+0.44 SOL);
  at 2× fees it goes to −0.04 SOL, so the edge is thin and fee-sensitive.
