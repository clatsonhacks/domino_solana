import {
  type ChainForecast,
  type ChainNode,
  type ChainSpec,
  type PricePoint,
  parentsOf,
  realisedVol,
  resolvePythMove,
  topoOrder,
} from "@domino/core";

/**
 * Evidence every forecaster sees before it forecasts: current prices, volatility,
 * and empirical base rates obtained by replaying the chain's exact rules over recent
 * Pyth history. The statistical baseline forecast is built from the same numbers,
 * so an LLM agent earns skill only where it beats the history.
 */

export interface Rate {
  /** Laplace-smoothed probability (k+1)/(n+2). */
  p: number;
  k: number;
  n: number;
}

export interface NodeEvidence {
  nodeId: string;
  label: string;
  kind: ChainNode["source"]["kind"];
  /** One-line description of exactly what has to happen. */
  rule: string;
  window: { start: string; end: string };
  latest?: { price: number; conf: number; publishTime: number };
  /** Std dev of the window-length return, as a fraction (pyth nodes only). */
  windowVol?: number;
  /** How often the rule fired over the replayed history. */
  baseRate?: Rate;
  /** Market-implied probability (Kalshi nodes only), for context. */
  impliedProbability?: number;
  notes: string[];
}

export interface LinkEvidence {
  nodeId: string;
  parent: string;
  linkType: string;
  pGivenParent?: Rate;
  pGivenNotParent?: Rate;
}

export interface EvidencePack {
  chainId: string;
  builtAt: string;
  stepSec: number;
  /** Number of historical replays of the chain that had valid prints for every pyth node. */
  replays: number;
  historyFrom?: number;
  historyTo?: number;
  nodes: NodeEvidence[];
  links: LinkEvidence[];
}

export type Series = Record<string, PricePoint[]>;

const lower = (feedId: string) => feedId.toLowerCase();

export function describeRule(node: ChainNode): string {
  const s = node.source;
  switch (s.kind) {
    case "pyth_move": {
      const t = s.threshold;
      const amount = t.unit === "pct" ? `${t.value}%` : t.unit === "abs" ? `${t.value} (price units)` : `${t.value}σ`;
      return `${s.symbol} moves ${s.direction} by at least ${amount} between window start and end (Pyth prints)`;
    }
    case "kalshi_shift":
      return `Kalshi ${s.marketTicker} implied probability moves ${s.direction} by at least ${s.minChangePp}pp over the window`;
    case "release_value":
      return `${s.series} published value ${s.comparator} ${s.value}`;
    case "judgment":
      return s.news
        ? `News event: ${s.question} YES if ${s.news.yesIf} Settled by the news oracle: ${s.news.primary.length ? `the primary source (${s.news.primary.join(", ")}) or ` : ""}${s.news.minIndependent} independent publishers, two model readers agreeing on exact quotes${s.news.noByAbsence ? "; NO if no registered source reports it by the window end" : ""}.`
        : `Judgment: ${s.question} (needs ${s.resolversRequired} agreeing resolvers)`;
  }
}

/** Largest grid step (seconds) that every pyth window boundary sits on. */
export function gridStep(spec: ChainSpec): number {
  const bounds = spec.nodes
    .filter((n) => n.source.kind === "pyth_move")
    .flatMap((n) => [Date.parse(n.window.start) / 1000, Date.parse(n.window.end) / 1000]);
  for (const step of [3600, 1800, 900, 300, 60]) {
    if (bounds.every((b) => b % step === 0)) return step;
  }
  return 60;
}

function nearest(points: PricePoint[], t: number, maxGap: number): PricePoint | undefined {
  let best: PricePoint | undefined;
  let bestGap = Infinity;
  for (const p of points) {
    const gap = Math.abs(p.publishTime - t);
    if (gap < bestGap) {
      best = p;
      bestGap = gap;
    }
  }
  return bestGap <= maxGap ? best : undefined;
}

function rate(k: number, n: number): Rate {
  return { p: (k + 1) / (n + 2), k, n };
}

/** Std dev of window-length simple returns implied by a sampled series. */
export function windowVolatility(points: PricePoint[], stepSec: number, windowSec: number): number | undefined {
  if (points.length < 3) return undefined;
  const perStep = realisedVol(points.map((p) => p.price));
  if (!Number.isFinite(perStep) || perStep <= 0) return undefined;
  return perStep * Math.sqrt(windowSec / stepSec);
}

/**
 * Replay the chain at past times. Each replay shifts every window back by the same
 * multiple of the grid step and applies the registered resolution rule to the sampled
 * prints. Returns one outcome map per replay (only nodes that could be evaluated).
 */
export function replayChain(spec: ChainSpec, series: Series, stepSec: number): Record<string, boolean>[] {
  const pyth = spec.nodes.filter((n) => n.source.kind === "pyth_move");
  if (pyth.length === 0) return [];
  const all = Object.values(series).flat();
  if (all.length === 0) return [];
  const first = Math.min(...all.map((p) => p.publishTime));
  const last = Math.max(...all.map((p) => p.publishTime));
  const starts = pyth.map((n) => Date.parse(n.window.start) / 1000);
  const ends = pyth.map((n) => Date.parse(n.window.end) / 1000);
  const earliest = Math.min(...starts);
  const latest = Math.max(...ends);
  let shift = Math.ceil((latest - last) / stepSec) * stepSec;
  if (shift < 0) shift = 0;
  const maxGap = Math.max(60, Math.floor(stepSec / 2));
  const replays: Record<string, boolean>[] = [];
  for (; earliest - shift >= first; shift += stepSec) {
    const outcome: Record<string, boolean> = {};
    for (const node of pyth) {
      if (node.source.kind !== "pyth_move") continue;
      const pts = series[lower(node.source.feedId)] ?? [];
      const ws = Date.parse(node.window.start) / 1000 - shift;
      const we = Date.parse(node.window.end) / 1000 - shift;
      const start = nearest(pts, ws, maxGap);
      const end = nearest(pts, we, maxGap);
      if (!start || !end) continue;
      const sigma =
        node.source.threshold.unit === "sigma"
          ? windowVolatility(
              pts.filter((p) => p.publishTime <= ws),
              stepSec,
              we - ws,
            )
          : undefined;
      const r = resolvePythMove(node.source, {
        start,
        end,
        sigma,
        maxStalenessSec: maxGap,
        windowStartSec: ws,
        windowEndSec: we,
      });
      if (r.status === "resolved") outcome[node.id] = r.happened;
    }
    if (Object.keys(outcome).length > 0) replays.push(outcome);
  }
  return replays;
}

export interface EvidenceInputs {
  series: Series;
  stepSec: number;
  latest?: Record<string, PricePoint>;
  impliedProbabilities?: Record<string, number>;
  now?: Date;
}

export function buildEvidence(spec: ChainSpec, inp: EvidenceInputs): EvidencePack {
  const replays = replayChain(spec, inp.series, inp.stepSec);
  const all = Object.values(inp.series).flat();
  const nodes: NodeEvidence[] = topoOrder(spec).map((node) => {
    const ev: NodeEvidence = {
      nodeId: node.id,
      label: node.label,
      kind: node.source.kind,
      rule: describeRule(node),
      window: node.window,
      notes: [],
    };
    if (node.source.kind === "pyth_move") {
      const feed = lower(node.source.feedId);
      const pts = inp.series[feed] ?? [];
      const latest = inp.latest?.[feed] ?? pts[pts.length - 1];
      if (latest) ev.latest = { price: latest.price, conf: latest.conf, publishTime: latest.publishTime };
      const wsec = (Date.parse(node.window.end) - Date.parse(node.window.start)) / 1000;
      ev.windowVol = windowVolatility(pts, inp.stepSec, wsec);
      const seen = replays.filter((r) => node.id in r);
      if (seen.length > 0) ev.baseRate = rate(seen.filter((r) => r[node.id]).length, seen.length);
      if (ev.windowVol && node.source.threshold.unit === "pct") {
        ev.notes.push(`threshold is ${(node.source.threshold.value / 100 / ev.windowVol).toFixed(2)}σ of a typical window move`);
      }
      if (pts.length === 0) ev.notes.push("no price history available (market may be closed in the lookback)");
    } else if (node.source.kind === "kalshi_shift") {
      const p = inp.impliedProbabilities?.[node.id];
      if (p !== undefined) ev.impliedProbability = p;
      ev.notes.push("no historical replay for Kalshi shifts; reason from the market and news");
    } else if (node.source.kind === "release_value") {
      ev.notes.push("scheduled data release; compare consensus estimates with the threshold");
    } else {
      ev.notes.push(
        node.source.kind === "judgment" && node.source.news
          ? "news event: no price history; reason from base rates of such announcements and the current news flow. It settles from registered sources, so a rumour or a plan does not count"
          : "judgment node: settles only after independent resolvers agree",
      );
    }
    return ev;
  });

  const links: LinkEvidence[] = spec.nodes
    .filter((n): n is ChainNode & { parent: string } => n.parent !== null)
    .map((n) => {
      // the condition is "every parent happened" (one parent for most chains)
      const ps = parentsOf(n);
      const both = replays.filter((r) => n.id in r && ps.every((p) => p in r));
      const withParent = both.filter((r) => ps.every((p) => r[p]));
      const withoutParent = both.filter((r) => !ps.every((p) => r[p]));
      const link: LinkEvidence = { nodeId: n.id, parent: ps.join(" and "), linkType: n.linkType };
      if (withParent.length > 0) link.pGivenParent = rate(withParent.filter((r) => r[n.id]).length, withParent.length);
      if (withoutParent.length > 0) link.pGivenNotParent = rate(withoutParent.filter((r) => r[n.id]).length, withoutParent.length);
      return link;
    });

  return {
    chainId: spec.id,
    builtAt: (inp.now ?? new Date()).toISOString(),
    stepSec: inp.stepSec,
    replays: replays.length,
    historyFrom: all.length ? Math.min(...all.map((p) => p.publishTime)) : undefined,
    historyTo: all.length ? Math.max(...all.map((p) => p.publishTime)) : undefined,
    nodes,
    links,
  };
}

export const BASELINE_AGENT_ID = "baseline";

/**
 * The statistical baseline: empirical rates from the replay, falling back to the
 * node's unconditional rate, then the market-implied probability, then 0.5.
 * Skill is measured against this forecast, so copying it earns nothing.
 */
export function baselineForecast(spec: ChainSpec, ev: EvidencePack, agentId = BASELINE_AGENT_ID): ChainForecast {
  const byNode = new Map(ev.nodes.map((n) => [n.nodeId, n]));
  // A Kalshi-shift node asks whether the market's odds *move*; the odds level is not that
  // probability, so it is never used as the fallback (it would make beating the baseline free).
  const kind = (id: string) => spec.nodes.find((n) => n.id === id)?.source.kind;
  const uncond = (id: string) =>
    byNode.get(id)?.baseRate?.p ?? (kind(id) === "kalshi_shift" ? undefined : byNode.get(id)?.impliedProbability) ?? 0.5;
  const root = spec.nodes.find((n) => n.parent === null)!;
  const links: ChainForecast["links"] = {};
  for (const l of ev.links) {
    links[l.nodeId] = {
      pGivenParent: l.pGivenParent && l.pGivenParent.n >= 5 ? l.pGivenParent.p : uncond(l.nodeId),
      pGivenNotParent: l.pGivenNotParent && l.pGivenNotParent.n >= 5 ? l.pGivenNotParent.p : uncond(l.nodeId),
    };
  }
  return {
    chainId: spec.id,
    agentId,
    root: { p: uncond(root.id) },
    links,
    rationale: {
      [root.id]: `Empirical rates from ${ev.replays} replays of this chain's rules over Pyth history (step ${ev.stepSec}s).`,
    },
  };
}
