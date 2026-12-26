// Hourly Solana paper-trading bot for agent-fun/bars-replay/v1.
//
// Design (blind 72h final window, prize needs beating buy-and-hold):
//  - Probe basket: 3.5% of equity in every symbol on the first bar, so an
//    opening rally is not missed while signal history is still building.
//  - Every 12 bars from bar 12, score each symbol by short-horizon
//    momentum (0.5*logret3h + logret12h) minus a volatility penalty.
//  - Continuous regime gate: target exposure slides between 3% (broadly
//    falling tape) and 92% (broadly rising) with the median score and
//    the share of symbols scoring positive, instead of a binary switch
//    that whipsaws around zero.
//  - Exposure is spread evenly over the top 5 symbols (24% cap each,
//    under the harness 25% weight limit). A $200 no-trade band keeps
//    fee churn (10bps fee + 5bps slippage per side) from eating the edge.
//  - Exits are sold first; buys that need their proceeds are deferred to
//    the next bar, since same-reply sell proceeds cannot fund buys.
//  - A -12% catastrophe stop per position (12-bar cooldown) protects the
//    25% max-drawdown guardrail; a late top-up protects the 8-trade
//    minimum. Fully deterministic: no clock, env, or randomness.

import { runBars } from './vendor/makefun-bars.ts';

const PROBE = 0.035;
const FIRST_REBALANCE = 12;
const PERIOD = 12;
const TOP_K = 5;
const BEAR_EXPOSURE = 0.03;
const BULL_EXPOSURE = 0.92;
const GATE_SCALE = 0.003;
const CAP = 0.24;
const BAND_USD = 200;
const STOP = 0.12;
const COOLDOWN = 12;
const USD = 1_000_000;

const closes = new Map<string, number[]>();
const cooldownUntil = new Map<string, number>();
let filled = 0;
let deferred: Map<string, number> | null = null;

function logRet(hist: number[], bars: number): number {
  const now = hist[hist.length - 1];
  const then = hist[Math.max(0, hist.length - 1 - bars)];
  return Math.log(now / then);
}

function realisedVol(hist: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - 24); i < hist.length; i++) {
    rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rets.length === 0) return 0;
  const meanSq = rets.reduce((a, r) => a + r * r, 0) / rets.length;
  return Math.sqrt(meanSq);
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(BigInt(bar.c)));
      closes.set(bar.symbol, hist);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filled++;
    }
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()].sort();
    const equityUsd = Number(state.equity) / USD;
    const cashUsd = Number(state.cash) / USD;
    const valueUsd = (s: string) =>
      Number(state.value(s, state.positions.get(s)?.qty ?? 0n)) / USD;
    const orders: any[] = [];
    const stopped = new Set<string>();

    // Catastrophe stop, checked every bar.
    for (const s of symbols) {
      const pos = state.positions.get(s);
      if (!pos || pos.qty === 0n || pos.cost === 0n) continue;
      if (valueUsd(s) / (Number(pos.cost) / USD) - 1 < -STOP) {
        orders.push({ side: 'sell', symbol: s, qty: pos.qty, max_slippage_bps: 600 });
        stopped.add(s);
        cooldownUntil.set(s, state.seq + COOLDOWN);
      }
    }

    // Deferred buys from last bar's exits, now funded by their proceeds.
    if (deferred !== null && state.seq > 0) {
      let budget = cashUsd * 0.98;
      for (const s of symbols) {
        const diff = (deferred.get(s) ?? 0) - valueUsd(s);
        if (diff > BAND_USD && budget > BAND_USD && !stopped.has(s)) {
          const spend = Math.min(diff, budget);
          orders.push({
            side: 'buy', symbol: s,
            notional_quote_units: BigInt(Math.floor(spend * USD)),
            max_slippage_bps: 250,
          });
          budget -= spend;
        }
      }
      deferred = null;
    }

    if (state.seq === state.warmupBars) {
      // Probe basket on the first tradable bar.
      for (const s of symbols) {
        orders.push({
          side: 'buy', symbol: s,
          notional_quote_units: BigInt(Math.floor(PROBE * equityUsd * USD)),
          max_slippage_bps: 250,
        });
      }
      return orders.slice(0, 16);
    }

    const rel = state.seq - state.warmupBars;
    if (rel >= FIRST_REBALANCE && (rel - FIRST_REBALANCE) % PERIOD === 0) {
      const scores = new Map<string, number>();
      for (const s of symbols) {
        const hist = closes.get(s) ?? [];
        if (hist.length < 2) continue;
        scores.set(
          s,
          0.5 * logRet(hist, 3) + logRet(hist, 12) - 0.3 * realisedVol(hist) * Math.sqrt(12),
        );
      }
      const ranked = [...scores.keys()].sort(
        (a, b) => (scores.get(b)! - scores.get(a)!) || (a < b ? -1 : 1),
      );
      const sortedScores = [...scores.values()].sort((a, b) => a - b);
      const median = sortedScores[Math.floor(sortedScores.length / 2)] ?? 0;
      const breadth = sortedScores.filter((v) => v > 0).length / Math.max(1, sortedScores.length);
      const gate = 0.5 / (1 + Math.exp(-median / GATE_SCALE)) + 0.5 * breadth;
      const exposure = BEAR_EXPOSURE + (BULL_EXPOSURE - BEAR_EXPOSURE) * gate;

      const picks = ranked
        .filter((s) => state.seq > (cooldownUntil.get(s) ?? -1))
        .slice(0, TOP_K);
      const targets = new Map<string, number>();
      for (const s of symbols) targets.set(s, 0);
      for (const s of picks) {
        targets.set(s, Math.min(CAP * equityUsd, (exposure * equityUsd) / picks.length));
      }

      let soldAny = false;
      for (const s of symbols) {
        if (stopped.has(s)) continue;
        const pos = state.positions.get(s);
        const value = valueUsd(s);
        const excess = value - (targets.get(s) ?? 0);
        if (pos && pos.qty > 0n && excess > BAND_USD && value > 1) {
          const fracBps = Math.min(10000, Math.floor((excess / value) * 10000));
          const qty = (pos.qty * BigInt(fracBps)) / 10000n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol: s, qty, max_slippage_bps: 600 });
            soldAny = true;
          }
        }
      }
      let budget = cashUsd * 0.98;
      let unfunded = false;
      for (const s of picks) {
        const diff = (targets.get(s) ?? 0) - valueUsd(s);
        if (diff > BAND_USD && budget > BAND_USD) {
          const spend = Math.min(diff, budget);
          if (spend < diff - BAND_USD) unfunded = true;
          orders.push({
            side: 'buy', symbol: s,
            notional_quote_units: BigInt(Math.floor(spend * USD)),
            max_slippage_bps: 250,
          });
          budget -= spend;
        } else if (diff > BAND_USD) {
          unfunded = true;
        }
      }
      // Only defer when sell proceeds are actually needed to fund the
      // remaining buys; otherwise next-bar top-ups are pure fee churn.
      if (soldAny && unfunded) deferred = targets;
    }

    // Min-trades guardrail insurance.
    if (rel === 48 && filled < 10) {
      let best: string | null = null;
      let bestRet = -Infinity;
      for (const s of symbols) {
        const hist = closes.get(s) ?? [];
        if (hist.length > 6) {
          const r = logRet(hist, 6);
          if (r > bestRet) { bestRet = r; best = s; }
        }
      }
      if (best !== null && cashUsd > 100) {
        orders.push({
          side: 'buy', symbol: best,
          notional_quote_units: BigInt(75 * USD),
          max_slippage_bps: 250,
        });
      }
    }

    return orders.slice(0, 16);
  },
});
