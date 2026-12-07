import type { NodeSource } from "./spec.js";

/**
 * Pure resolution rules. Oracle clients fetch the inputs; these functions decide
 * the outcome, so the same inputs always give the same answer and anyone can re-check.
 */

export interface PricePoint {
  price: number;
  /** Confidence interval half-width, same units as price. */
  conf: number;
  /** Unix seconds. */
  publishTime: number;
}

export type Resolution =
  | { status: "resolved"; happened: boolean; detail: string }
  | { status: "invalid"; reason: string }
  | { status: "needs_review"; reason: string };

export interface PythMoveInputs {
  start: PricePoint;
  end: PricePoint;
  /** Realised volatility of the window's return, as a fraction (needed for sigma thresholds). */
  sigma?: number;
  /** Maximum allowed gap, in seconds, between a print and its window boundary. */
  maxStalenessSec: number;
  windowStartSec: number;
  windowEndSec: number;
}

export function resolvePythMove(source: Extract<NodeSource, { kind: "pyth_move" }>, inp: PythMoveInputs): Resolution {
  for (const [name, pt, target] of [
    ["start", inp.start, inp.windowStartSec],
    ["end", inp.end, inp.windowEndSec],
  ] as const) {
    if (!(pt.price > 0)) return { status: "invalid", reason: `${name} price is not positive` };
    if (pt.conf / pt.price > source.maxConfidenceRatio) {
      return { status: "invalid", reason: `${name} print confidence too wide (${(pt.conf / pt.price).toFixed(5)})` };
    }
    if (Math.abs(pt.publishTime - target) > inp.maxStalenessSec) {
      return { status: "invalid", reason: `${name} print is stale or off-window` };
    }
  }
  if (source.threshold.unit === "abs") {
    const change = inp.end.price - inp.start.price;
    const t = source.threshold.value;
    const happened = source.direction === "up" ? change >= t : change <= -t;
    return { status: "resolved", happened, detail: `change ${change.toFixed(6)} vs ${source.direction} ${t}` };
  }
  const ret = inp.end.price / inp.start.price - 1;
  let thresholdFrac: number;
  if (source.threshold.unit === "pct") {
    thresholdFrac = source.threshold.value / 100;
  } else {
    if (inp.sigma === undefined || !(inp.sigma > 0)) return { status: "invalid", reason: "sigma threshold needs a positive sigma" };
    thresholdFrac = source.threshold.value * inp.sigma;
  }
  const happened = source.direction === "up" ? ret >= thresholdFrac : ret <= -thresholdFrac;
  return {
    status: "resolved",
    happened,
    detail: `return ${(ret * 100).toFixed(4)}% vs ${source.direction} ${(thresholdFrac * 100).toFixed(4)}%`,
  };
}

export function resolveKalshiShift(
  source: Extract<NodeSource, { kind: "kalshi_shift" }>,
  startProb: number,
  endProb: number,
): Resolution {
  if ([startProb, endProb].some((p) => !(p >= 0 && p <= 1))) return { status: "invalid", reason: "probability out of range" };
  const changePp = (endProb - startProb) * 100;
  const happened = source.direction === "up" ? changePp >= source.minChangePp : changePp <= -source.minChangePp;
  return { status: "resolved", happened, detail: `change ${changePp.toFixed(2)}pp vs ${source.direction} ${source.minChangePp}pp` };
}

export function resolveReleaseValue(source: Extract<NodeSource, { kind: "release_value" }>, value: number): Resolution {
  if (!Number.isFinite(value)) return { status: "invalid", reason: "value is not finite" };
  const v = source.value;
  const happened =
    source.comparator === ">" ? value > v : source.comparator === ">=" ? value >= v : source.comparator === "<" ? value < v : value <= v;
  return { status: "resolved", happened, detail: `${source.series} = ${value} ${source.comparator} ${v}` };
}

/** Judgment nodes never auto-resolve: they settle only through the held review path. */
export function resolveJudgment(
  source: Extract<NodeSource, { kind: "judgment" }>,
  votes: boolean[],
): Resolution {
  if (votes.length < source.resolversRequired) {
    return { status: "needs_review", reason: `${votes.length}/${source.resolversRequired} resolver votes` };
  }
  const allAgree = votes.every((v) => v === votes[0]);
  if (!allAgree) return { status: "needs_review", reason: "resolvers disagree" };
  return { status: "resolved", happened: votes[0]!, detail: `${votes.length} resolvers agree` };
}

/** Realised volatility (std dev of log returns) of a price series. */
export function realisedVol(prices: number[]): number {
  if (prices.length < 3) throw new Error("need at least 3 prices");
  const rets: number[] = [];
  for (let i = 1; i < prices.length; i++) rets.push(Math.log(prices[i]! / prices[i - 1]!));
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance);
}
