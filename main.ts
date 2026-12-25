// Wave2 Rotation: a deterministic hourly paper-trading bot for the
// agent-fun/bars-replay/v1 protocol (Solana 1H bars, 72-bar final window).
//
// The window starts cold, so the first tradable bar seeds a liquid basket
// (SOL / WETH / JITOSOL) instead of sitting in cash while history builds.
// From hour 4 on, every twelfth bar re-ranks the whole universe by
// volatility-adjusted log momentum over 3/6/12/24-hour horizons and buys
// the dip: it rotates into the three most oversold names (score below
// -0.5), because on hourly memecoin bars strength-chasing whipsawed in
// local grading while deep dips bounced. Total exposure follows market
// breadth (the share of symbols rising over 12 hours): broad strength
// goes near-fully invested, a narrow tape keeps a cash buffer, which is
// also how the bot tries to stay ahead of buy-and-hold in a falling
// window. Positions leave early on a -8% stop versus cost or a 6% drop
// from their peak close since entry, locking in bounces. A 10%-of-equity
// deadband keeps small target gaps from churning the 15 bps round-trip
// cost, and no name ever targets more than 24% of equity (cap is 25%).
//
// No clock, no environment, no randomness: the same bars always produce
// the same orders, so the grader's two executions agree byte for byte.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SEED: ReadonlyArray<readonly [string, number]> = [
  ['SOL', 0.15],
  ['WETH', 0.12],
  ['JITOSOL', 0.12],
];
const HORIZONS: ReadonlyArray<readonly [number, number]> = [
  [3, 0.15],
  [6, 0.25],
  [12, 0.35],
  [24, 0.25],
];
const MAX_WEIGHT = 0.24;
const DEADBAND = 0.1;
const STOP_LOSS = -0.08;
const TRAILING_DROP = 0.94;
const MIN_NOTIONAL = 2_000_000n; // $2 in quote units; harness minimum is $1
const SLIP_BPS = 300;

const closes = new Map<string, number[]>();
const peaks = new Map<string, number>();

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function logReturn(hist: number[], hours: number): number | null {
  if (hist.length <= hours) return null;
  const now = hist[hist.length - 1];
  const then = hist[hist.length - 1 - hours];
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
    if (hist[i] > 0 && hist[i - 1] > 0) rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015);
}

function momentumScore(hist: number[]): number {
  const vol = hourlyVol(hist);
  let score = 0;
  let weightUsed = 0;
  for (const [hours, weight] of HORIZONS) {
    const ret = logReturn(hist, hours);
    if (ret === null) continue;
    score += (weight * ret) / (vol * Math.sqrt(hours) + 0.004);
    weightUsed += weight;
  }
  return weightUsed === 0 ? 0 : score / weightUsed;
}

function targetWeights(state: BarsState): Map<string, number> {
  const scored: Array<{ symbol: string; score: number }> = [];
  let rising = 0;
  let counted = 0;
  for (const symbol of state.symbols.keys()) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length < 4) continue;
    scored.push({ symbol, score: momentumScore(hist) });
    const ret = logReturn(hist, 12) ?? logReturn(hist, 6) ?? logReturn(hist, 3);
    if (ret !== null) {
      counted++;
      if (ret > 0) rising++;
    }
  }
  const breadth = counted === 0 ? 0.5 : rising / counted;
  const exposure = breadth >= 0.55 ? 0.95 : breadth >= 0.4 ? 0.7 : 0.4;
  const picks = scored
    .filter((s) => s.score < -0.5)
    .sort((a, b) => a.score - b.score)
    .slice(0, 3);
  const targets = new Map<string, number>();
  if (picks.length === 0) return targets;
  const exps = picks.map((p) => Math.exp(Math.min(-p.score, 3)));
  const total = exps.reduce((a, b) => a + b, 0);
  picks.forEach((pick, i) => {
    targets.set(pick.symbol, Math.min(MAX_WEIGHT, (exposure * exps[i]) / total));
  });
  return targets;
}

function sellAll(state: BarsState, symbol: string, orders: OrderInput[]): void {
  const pos = state.positions.get(symbol);
  if (pos && pos.qty > 0n) {
    orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIP_BPS });
    peaks.delete(symbol);
  }
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const px = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(px);
      closes.set(bar.symbol, hist);
      if (state.positions.has(bar.symbol)) {
        peaks.set(bar.symbol, Math.max(peaks.get(bar.symbol) ?? px, px));
      }
    }
    if (state.warmingUp) return [];
    const hour = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const orders: OrderInput[] = [];

    if (hour === 0) {
      for (const [symbol, weight] of SEED) {
        if (!state.symbols.has(symbol) || !state.latest.has(symbol)) continue;
        const notional = BigInt(Math.floor(equity * weight));
        const room = state.weightRoom(symbol);
        const spend = notional < room ? notional : room;
        if (spend >= MIN_NOTIONAL) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIP_BPS });
          const px = priceOf(state, symbol);
          if (px !== null) peaks.set(symbol, px);
        }
      }
      return orders;
    }

    // Protective exits run every bar, rotation only every third bar.
    const stopped = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      const px = priceOf(state, symbol);
      const peak = peaks.get(symbol);
      const stopHit = cost > 0 && value / cost - 1 <= STOP_LOSS;
      const trailHit = px !== null && peak !== undefined && value > cost && px <= peak * TRAILING_DROP;
      if (stopHit || trailHit) {
        sellAll(state, symbol, orders);
        stopped.add(symbol);
      }
    }
    if (hour < 4 || hour % 12 !== 1) return orders;

    const targets = targetWeights(state);
    // Trim or exit names that are above target by more than the deadband.
    for (const [symbol, pos] of state.positions) {
      if (stopped.has(symbol)) continue;
      const value = Number(state.value(symbol, pos.qty));
      const target = (targets.get(symbol) ?? 0) * equity;
      if (value - target > DEADBAND * equity) {
        if (target <= 0) {
          sellAll(state, symbol, orders);
        } else {
          const frac = (value - target) / value;
          const qty = BigInt(Math.floor(Number(pos.qty) * frac));
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS });
        }
      }
    }
    // Buys are sized from cash on hand only: sell proceeds from this same
    // reply do not fund them, so any shortfall waits for the next rotation.
    let cashLeft = Number(state.cash) * 0.98;
    const ranked = [...targets.entries()].sort((a, b) => b[1] - a[1]);
    for (const [symbol, weight] of ranked) {
      if (stopped.has(symbol)) continue;
      const pos = state.positions.get(symbol);
      const held = pos ? Number(state.value(symbol, pos.qty)) : 0;
      const gap = weight * equity - held;
      if (gap <= DEADBAND * equity || cashLeft <= 0) continue;
      const room = Number(state.weightRoom(symbol));
      const spend = Math.min(gap, cashLeft, room);
      if (spend < Number(MIN_NOTIONAL)) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: SLIP_BPS,
      });
      cashLeft -= spend;
      const px = priceOf(state, symbol);
      if (px !== null && !peaks.has(symbol)) peaks.set(symbol, px);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
