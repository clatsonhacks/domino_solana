import { ENTITLED_FEEDS, parseChainSpec, PYTH_FEEDS, type ChainSpec, type PythSymbol } from "@domino/core";
import type { PricePoint } from "@domino/core";
import type { PriceSource } from "@domino/oracle";
import { buildEvidence, type Series } from "./evidence.js";

/**
 * Chain builder: from the one event a user cares about, find the chain of earlier events that
 * drives it, using only feeds we can resolve, and say honestly how strong each link is.
 *
 * Method (deterministic, no LLM): for each candidate driver (every other readable feed, up or down,
 * with a threshold of about half a typical window move) build the two-event chain
 * driver -> next and replay it over recent price history with the same rules the agents' baseline
 * uses. A link counts when the driver clearly raises the chance of the next event: the gap
 * P(next | driver) - P(next | not driver) is at least minLift AND its z-score is at least minZ
 * (default 2.5, strict on purpose: up to 12 candidates are tried per link, so a looser bar would
 * report links that are only chance), with at least minSamples on each side.
 * The chain is grown backwards greedily: target <- best driver <- best driver of that driver.
 */

export interface TargetEvent {
  symbol: PythSymbol;
  direction: "up" | "down";
  thresholdPct: number;
  /** Window start (ISO). Aligned to the hour or half hour. */
  start: string;
  /** Window length in minutes (30, 60, 120, 240). */
  minutes: number;
}

export interface LinkSupport {
  from: string;
  to: string;
  fromLabel: string;
  toLabel: string;
  /** P(next | driver happened), Laplace-smoothed, and the sample count. */
  pGivenParent: number;
  nParent: number;
  pGivenNotParent: number;
  nNotParent: number;
  lift: number;
  /** Gap divided by its standard error. */
  z: number;
  supported: boolean;
}

export interface CandidateScore {
  symbol: PythSymbol;
  direction: "up" | "down";
  thresholdPct: number;
  for: string;
  lift: number;
  z: number;
  nParent: number;
  nNotParent: number;
}

export interface ChainDraft {
  spec: ChainSpec;
  links: LinkSupport[];
  /** Every driver tried for each link, best first. */
  candidates: CandidateScore[];
  notes: string[];
  stepSec: number;
  historyHours: number;
}

export interface BuilderOptions {
  /** Upstream events to add (0-3). Default 2, so up to 3 events in the chain. */
  maxDrivers?: number;
  minLift?: number;
  minZ?: number;
  minSamples?: number;
  /** Feeds allowed as drivers. Default: every feed the Pyth key can read. */
  feeds?: readonly PythSymbol[];
}

const SHORT: Partial<Record<PythSymbol, string>> = {
  "Crypto.BTC/USD": "BTC",
  "Crypto.ETH/USD": "ETH",
  "Crypto.SOL/USD": "SOL",
  "Metal.XAU/USD": "Gold",
  "FX.USD/JPY": "USD/JPY",
  "FX.EUR/USD": "EUR/USD",
  "FX.USDXY": "Dollar index",
  "InterestRate.US2Y": "US 2Y yield",
};

export const shortName = (s: PythSymbol) => SHORT[s] ?? s.split(".").pop()!;
const idOf = (s: PythSymbol, d: "up" | "down") => `${shortName(s).toLowerCase().replace(/[^a-z0-9]/g, "")}_${d}`;
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
const round2 = (x: number) => Math.round(x * 100) / 100;

interface DraftNode {
  id: string;
  symbol: PythSymbol;
  direction: "up" | "down";
  thresholdPct: number;
  startMs: number;
  endMs: number;
}

function label(n: DraftNode): string {
  return `${shortName(n.symbol)} ${n.direction} ≥ ${n.thresholdPct}% (${(n.endMs - n.startMs) / 60_000} min)`;
}

function toSpecNode(n: DraftNode, parent: string | null) {
  return {
    id: n.id,
    label: label(n),
    parent,
    linkType: parent ? `${parent}->${n.id}` : `root:${n.id}`,
    source: {
      kind: "pyth_move" as const,
      feedId: PYTH_FEEDS[n.symbol],
      symbol: n.symbol,
      direction: n.direction,
      threshold: { unit: "pct" as const, value: n.thresholdPct },
    },
    window: { start: iso(n.startMs), end: iso(n.endMs) },
  };
}

/**
 * Whether a feed trades for the whole window. Crypto trades 24/7. FX and metals close from
 * Friday 21:00 UTC to Sunday 22:00 UTC (approximate; holidays are not modelled), and a node whose
 * market is closed would resolve invalid.
 */
export function marketOpen(symbol: PythSymbol, startMs: number, endMs: number): boolean {
  if (symbol.startsWith("Crypto.")) return true;
  for (let t = startMs; t <= endMs; t += 15 * 60_000) {
    const d = new Date(t);
    const day = d.getUTCDay();
    const h = d.getUTCHours() + d.getUTCMinutes() / 60;
    if (day === 6) return false;
    if (day === 5 && h >= 21) return false;
    if (day === 0 && h < 22) return false;
  }
  return true;
}

/** Std dev (in %) of returns over windows of `windowSec`, from a sampled series. */
export function windowMovePct(points: PricePoint[], stepSec: number, windowSec: number): number | undefined {
  const k = Math.round(windowSec / stepSec);
  if (k < 1 || points.length <= k + 2) return undefined;
  const sorted = [...points].sort((a, b) => a.publishTime - b.publishTime);
  const rets: number[] = [];
  for (let i = k; i < sorted.length; i++) {
    const a = sorted[i - k]!;
    const b = sorted[i]!;
    if (Math.abs(b.publishTime - a.publishTime - windowSec) > stepSec) continue; // gap (market closed)
    rets.push((b.price / a.price - 1) * 100);
  }
  if (rets.length < 5) return undefined;
  const m = rets.reduce((s, x) => s + x, 0) / rets.length;
  return Math.sqrt(rets.reduce((s, x) => s + (x - m) ** 2, 0) / (rets.length - 1));
}

/** Two-proportion z-score of the gap (Laplace-smoothed rates). */
export function zScore(p1: number, n1: number, p0: number, n0: number): number {
  if (n1 === 0 || n0 === 0) return 0;
  const se = Math.sqrt((p1 * (1 - p1)) / n1 + (p0 * (1 - p0)) / n0);
  return se > 0 ? (p1 - p0) / se : 0;
}

/** Score the single link driver -> next by replaying the two-event chain over the series. */
function scoreLink(driver: DraftNode, next: DraftNode, series: Series, stepSec: number) {
  const spec = parseChainSpec({
    id: "candidate",
    title: "candidate",
    commitDeadline: iso(driver.startMs),
    nodes: [toSpecNode(driver, null), toSpecNode(next, driver.id)],
  });
  const ev = buildEvidence(spec, { series, stepSec });
  const link = ev.links[0];
  const p1 = link?.pGivenParent;
  const p0 = link?.pGivenNotParent;
  return {
    pGivenParent: p1?.p ?? NaN,
    nParent: p1?.n ?? 0,
    pGivenNotParent: p0?.p ?? NaN,
    nNotParent: p0?.n ?? 0,
    lift: p1 && p0 ? p1.p - p0.p : NaN,
    z: p1 && p0 ? zScore(p1.p, p1.n, p0.p, p0.n) : NaN,
  };
}

/**
 * Build a chain behind `target` from a price series (keys: lower-case Pyth feed ids with 0x).
 * Pure: give it history and it returns the draft; `draftChain` fetches history for you.
 */
export function buildChainDraft(target: TargetEvent, series: Series, stepSec: number, opts: BuilderOptions = {}): ChainDraft {
  const maxDrivers = Math.max(0, Math.min(3, opts.maxDrivers ?? 2));
  const minLift = opts.minLift ?? 0.05;
  const minSamples = opts.minSamples ?? 5;
  const minZ = opts.minZ ?? 2.5;
  const feeds = opts.feeds ?? ENTITLED_FEEDS;
  if (!feeds.includes(target.symbol)) throw new Error(`${target.symbol} is not a feed we can resolve (readable: ${feeds.join(", ")})`);
  if (![30, 60, 120, 240].includes(target.minutes)) throw new Error("window must be 30, 60, 120 or 240 minutes");
  const startMs = Date.parse(target.start);
  if (!Number.isFinite(startMs)) throw new Error("bad start time");
  if (!marketOpen(target.symbol, startMs, startMs + target.minutes * 60_000)) throw new Error(`${target.symbol} does not trade during that window (FX and metals close at weekends)`);
  const L = target.minutes * 60_000;

  const targetNode: DraftNode = {
    id: idOf(target.symbol, target.direction),
    symbol: target.symbol,
    direction: target.direction,
    thresholdPct: target.thresholdPct,
    startMs,
    endMs: startMs + L,
  };
  const chain: DraftNode[] = [targetNode];
  const links: LinkSupport[] = [];
  const candidates: CandidateScore[] = [];
  const notes: string[] = [];
  const used = new Set<PythSymbol>([target.symbol]);

  for (let depth = 0; depth < maxDrivers; depth++) {
    const next = chain[0]!;
    const dStart = next.startMs - L;
    const scored: (CandidateScore & { node: DraftNode; s: ReturnType<typeof scoreLink> })[] = [];
    const closed: string[] = [];
    for (const sym of feeds) {
      if (used.has(sym)) continue;
      if (!marketOpen(sym, dStart, next.startMs)) {
        closed.push(shortName(sym));
        continue;
      }
      const pts = series[PYTH_FEEDS[sym].toLowerCase()] ?? [];
      const vol = windowMovePct(pts, stepSec, L / 1000);
      if (vol === undefined) continue;
      const thresholdPct = Math.max(0.05, round2(vol * 0.5));
      for (const direction of ["up", "down"] as const) {
        const node: DraftNode = { id: idOf(sym, direction), symbol: sym, direction, thresholdPct, startMs: dStart, endMs: next.startMs };
        const s = scoreLink(node, next, series, stepSec);
        if (!Number.isFinite(s.lift)) continue;
        scored.push({ symbol: sym, direction, thresholdPct, for: next.id, lift: round2(s.lift), z: round2(s.z), nParent: s.nParent, nNotParent: s.nNotParent, node, s });
      }
    }
    if (closed.length > 0) notes.push(`Skipped as drivers of ${label(next)} because their market is closed then: ${closed.join(", ")}.`);
    scored.sort((a, b) => b.s.z - a.s.z);
    candidates.push(...scored.map(({ node: _n, s: _s, ...c }) => c));
    const enough = scored.find((c) => c.nParent >= minSamples && c.nNotParent >= minSamples);
    if (!enough && depth > 0) break; // the chain already has a link; do not add an unsupported one
    const best = enough ?? scored[0];
    if (!best) {
      notes.push(`No driver for ${label(next)} could be scored: no usable price history in the lookback.`);
      break;
    }
    if (!enough) notes.push(`No driver for ${label(next)} had at least ${minSamples} historical cases each way; the best available one is used and marked weak.`);
    const supported = !!enough && best.s.lift >= minLift && best.s.z >= minZ;
    // Only the first link may be weak (a market needs two events); weaker links further upstream
    // are left out rather than added as noise.
    if (!supported && depth > 0) {
      notes.push(
        `Stopped at ${label(next)}: its strongest driver, ${label(best.node)}, moved the odds by only ${(best.s.lift * 100).toFixed(1)} points (z = ${best.s.z.toFixed(1)}), which can be chance, so it was not added.`,
      );
      break;
    }
    links.unshift({
      from: best.node.id,
      to: next.id,
      fromLabel: label(best.node),
      toLabel: label(next),
      pGivenParent: best.s.pGivenParent,
      nParent: best.s.nParent,
      pGivenNotParent: best.s.pGivenNotParent,
      nNotParent: best.s.nNotParent,
      lift: best.s.lift,
      z: best.s.z,
      supported,
    });
    if (!supported) {
      notes.push(
        `The strongest driver of ${label(next)} was ${label(best.node)}: it moved the odds by ${(best.s.lift * 100).toFixed(1)} points (z = ${best.s.z.toFixed(1)}), short of the bar (${(minLift * 100).toFixed(0)} points and z ≥ ${minZ}); with this much history that can be chance. It is kept so the chain has a link, and marked weak.`,
      );
    }
    chain.unshift(best.node);
    used.add(best.symbol);
    if (!supported) break;
  }

  if (chain.length < 2) throw new Error(`could not build a chain behind ${label(targetNode)}: ${notes.join(" ") || "no drivers"}`);
  const nodes = chain.map((n, i) => toSpecNode(n, i === 0 ? null : chain[i - 1]!.id));
  const first = chain[0]!;
  const spec = parseChainSpec({
    id: `mkt-${shortName(target.symbol).toLowerCase().replace(/[^a-z0-9]/g, "")}-${target.direction}-${iso(startMs).slice(0, 16).replace(/[-T:]/g, "")}`,
    title: `${chain.map((n) => shortName(n.symbol)).join(" → ")}: ${label(targetNode)}`,
    commitDeadline: iso(first.startMs),
    nodes,
  });
  const historyHours = Math.round(
    (Math.max(...Object.values(series).flat().map((p) => p.publishTime)) - Math.min(...Object.values(series).flat().map((p) => p.publishTime))) / 3600,
  );
  if (chain.length === 1) notes.push("No upstream driver was found; this is a single-event market.");
  if (links.some((l) => l.nParent < 15)) notes.push("Some links rest on fewer than 15 historical cases; treat their strength as rough.");
  return { spec, links, candidates, notes, stepSec, historyHours };
}

/** Fetch recent history for every allowed feed in one pass and build the draft. */
export async function draftChain(
  target: TargetEvent,
  deps: { pyth: PriceSource; now?: Date },
  opts: BuilderOptions & { lookbackHours?: number } = {},
): Promise<ChainDraft> {
  const feeds = opts.feeds ?? ENTITLED_FEEDS;
  const stepSec = target.minutes >= 60 ? 3600 : 1800;
  const now = Math.floor((deps.now ?? new Date()).getTime() / 1000);
  const to = Math.floor(now / stepSec) * stepSec;
  const lookback = Math.min((opts.lookbackHours ?? 240) * 3600, 240 * stepSec);
  const hist = await deps.pyth.history(
    feeds.map((s) => PYTH_FEEDS[s]),
    to - lookback,
    to,
    stepSec,
  );
  const series: Series = {};
  for (const [feed, prints] of Object.entries(hist)) {
    series[feed.toLowerCase()] = prints.map((p) => ({ price: p.price, conf: p.conf, publishTime: p.publishTime }));
  }
  const draft = buildChainDraft(target, series, stepSec, { ...opts, feeds });
  const lead = Date.parse(draft.spec.commitDeadline) - Date.now();
  if (lead < 70 * 60_000) draft.notes.push("The first event starts in under 70 minutes: there may not be time for the agents to forecast before trading closes. Move the target later.");
  return draft;
}
