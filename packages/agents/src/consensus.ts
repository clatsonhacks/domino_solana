import type { ChainForecast, ChainSpec } from "@domino/core";

const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const clamp = (p: number, lo = 0.01, hi = 0.99) => Math.min(hi, Math.max(lo, p));

export interface PoolOptions {
  /** Per-agent weights (e.g. from track record). Missing agents get weight 1. */
  weights?: Record<string, number>;
  /**
   * Extremizing factor applied to the pooled log-odds (1 = none). Pooled forecasts from
   * agents with partly independent information are under-confident; values of 1.2–1.5
   * are typical in the forecasting literature.
   */
  extremize?: number;
}

/**
 * Weighted log-odds pooling, parameter by parameter. Pooling each conditional
 * separately keeps the result a valid chain forecast.
 */
export function poolForecasts(spec: ChainSpec, forecasts: ChainForecast[], opts: PoolOptions = {}, agentId = "consensus"): ChainForecast {
  if (forecasts.length === 0) throw new Error("nothing to pool");
  const ext = opts.extremize ?? 1;
  const w = forecasts.map((f) => Math.max(0, opts.weights?.[f.agentId] ?? 1));
  const total = w.reduce((a, b) => a + b, 0);
  if (!(total > 0)) throw new Error("all pooling weights are zero");
  const pool = (get: (f: ChainForecast) => number) =>
    sigmoid((ext * forecasts.reduce((acc, f, i) => acc + w[i]! * logit(clamp(get(f))), 0)) / total);
  const links: ChainForecast["links"] = {};
  for (const n of spec.nodes) {
    if (n.parent === null) continue;
    links[n.id] = {
      pGivenParent: pool((f) => f.links[n.id]!.pGivenParent),
      pGivenNotParent: pool((f) => f.links[n.id]!.pGivenNotParent),
    };
  }
  return { chainId: spec.id, agentId, root: { p: pool((f) => f.root.p) }, links };
}

/**
 * Weights from track record: softmax of mean per-link skill (nats). Agents with no
 * history get weight 1 (skill 0), so newcomers neither dominate nor vanish.
 */
export function trackRecordWeights(meanSkill: Record<string, number>, temperature = 0.5): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, s] of Object.entries(meanSkill)) out[id] = Math.exp(s / temperature);
  return out;
}

/** Spread of agent opinions per parameter (std dev of probabilities), for the UI and for abstain logic. */
export function disagreement(spec: ChainSpec, forecasts: ChainForecast[]): Record<string, number> {
  const sd = (xs: number[]) => {
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
  };
  const out: Record<string, number> = {};
  const root = spec.nodes.find((n) => n.parent === null)!;
  out[root.id] = sd(forecasts.map((f) => f.root.p));
  for (const n of spec.nodes) {
    if (n.parent === null) continue;
    out[n.id] = Math.max(
      sd(forecasts.map((f) => f.links[n.id]!.pGivenParent)),
      sd(forecasts.map((f) => f.links[n.id]!.pGivenNotParent)),
    );
  }
  return out;
}
