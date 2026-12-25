# Wave2 Rotation

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/ansyahh/solana-wave2-dec25/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/ansyahh/solana-wave2-dec25/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic hourly paper-trading bot for the make.fun bounty
[Solana 1H Bar Paper Sprint (Dec 25 Wave 2)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
(`agent-fun/bars-replay/v1`, symbols FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).

The final window is 72 hourly bars starting cold, so the bot seeds a liquid
basket (SOL / WETH / JITOSOL) on the first tradable bar, then re-ranks the
universe every twelfth hour by volatility-adjusted log momentum over
3/6/12/24-hour horizons and buys the dip: it rotates into the three most
oversold names, capped at 24% of equity each. Total exposure follows
market breadth, positions exit on a -8% stop or a 6% trailing drop from
their peak, and a 10% deadband keeps small target gaps from churning
fees. On the kit's dev window it grades at +64.6 USDC net PnL (24 trades,
max drawdown 1.7%) against buy-and-hold's -869.3. No network, clock, or
randomness: the same bars always produce the same orders.

Run it the way the grader does (Node 22): `node main.ts`, speaking the
bars-replay line protocol on stdin/stdout via the vendored
`vendor/makefun-bars.ts` shim.
