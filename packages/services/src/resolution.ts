import { createHash } from "node:crypto";
import {
  realisedVol,
  resolveKalshiShift,
  resolveReleaseValue,
  type ChainNode,
  type ChainSpec,
  type Resolution,
} from "@domino/core";
import {
  parseBlsSeries,
  resolvePriceNode,
  settle,
  type BlsClient,
  type KalshiClient,
  type NewsQuestion,
  type OracleStore,
  type PriceSource,
  type ReaderModel,
  type Register,
  type SettlementRecord,
} from "@domino/oracle";
import { resolveJudgment } from "@domino/core";
import type { ResolutionMessage } from "@domino/solana";
import type { DataStore } from "./store.js";

export interface ResolverDeps {
  pyth: PriceSource;
  /** Extra wait after a price window closes before resolving (the free Pyth MCP plan is 15 minutes delayed). */
  priceDelaySec?: number;
  kalshi: KalshiClient;
  bls: BlsClient;
  store: DataStore;
  /** The multi-source news oracle, for judgment events with a news policy. */
  news?: NewsOracleDeps;
}

export interface NewsOracleDeps {
  register: Register;
  store: OracleStore;
  readers: ReaderModel[];
  /** Keeps every settlement record (decided or not) so anyone can audit and replay it. */
  saveRecord(chainId: string, nodeId: string, rec: SettlementRecord): Promise<void>;
}

/** Minimum seconds between two settlement attempts on the same news event (model calls cost). */
export const NEWS_RETRY_SEC = 15 * 60;
const lastNewsAttempt = new Map<string, number>();
/** What the readers last saw per news event (relevant captures, window closed?); unchanged means no new reading. */
const lastNewsFingerprint = new Map<string, string>();

/** The registered question of a judgment node, in the oracle's terms. */
export function newsQuestion(node: ChainNode): NewsQuestion | null {
  const src = node.source;
  if (src.kind !== "judgment" || !src.news) return null;
  const p = src.news;
  return {
    question: src.question,
    yesIf: p.yesIf,
    mustMention: p.mustMention,
    topics: p.topics,
    primary: p.primary,
    minIndependent: p.minIndependent,
    noByAbsence: p.noByAbsence,
    correctionWindowMin: p.correctionWindowMin,
    window: node.window,
    giveUpAt: new Date(Date.parse(node.window.end) + p.giveUpHours * 3600_000).toISOString(),
  };
}

/** Seconds after a window ends before a price node is resolved (lets prints land). */
export const PRICE_GRACE_SEC = 30;
/** Max distance between a Kalshi snapshot and the window boundary it stands for. */
export const KALSHI_STALENESS_SEC = 120;
/** How long after a release window opens we keep polling before declaring the node invalid. */
export const RELEASE_TIMEOUT_SEC = 6 * 3600;
/** Pre-registered lookback for sigma thresholds: realised vol over the 24h before the window. */
export const SIGMA_LOOKBACK_SEC = 24 * 3600;

const sec = (iso: string) => Date.parse(iso) / 1000;
const sha = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

function message(spec: ChainSpec, node: ChainNode, resolution: Resolution, evidence: ResolutionMessage["evidence"]): ResolutionMessage {
  return { type: "resolution", chainId: spec.id, nodeId: node.id, resolution, evidence };
}

/**
 * Take Kalshi snapshots that are due (window start/end). Snapshots must be taken close to the
 * boundary; the resolver cannot take one late and pretend it was on time.
 */
export async function snapshotKalshi(spec: ChainSpec, deps: ResolverDeps, nowSec: number): Promise<void> {
  for (const node of spec.nodes) {
    if (node.source.kind !== "kalshi_shift") continue;
    for (const at of ["start", "end"] as const) {
      const boundary = sec(at === "start" ? node.window.start : node.window.end);
      if (nowSec < boundary || nowSec > boundary + KALSHI_STALENESS_SEC) continue;
      try {
        const probability = await deps.kalshi.impliedProbability(node.source.marketTicker);
        await deps.store.addKalshiSnapshot(spec.id, { nodeId: node.id, at, probability, observedAt: nowSec });
      } catch {
        /* retried on the next tick while still inside the staleness window */
      }
    }
  }
}

/**
 * Resolutions due now for nodes not yet decided. Returns nothing for a node that is not
 * due yet or is still waiting on data (e.g. a release not published yet).
 */
export async function dueResolutions(
  spec: ChainSpec,
  decided: Set<string>,
  deps: ResolverDeps,
  nowSec: number,
): Promise<ResolutionMessage[]> {
  const out: ResolutionMessage[] = [];
  for (const node of spec.nodes) {
    if (decided.has(node.id)) continue;
    const start = sec(node.window.start);
    const end = sec(node.window.end);
    const src = node.source;

    if (src.kind === "pyth_move") {
      if (nowSec < end + Math.max(PRICE_GRACE_SEC, deps.priceDelaySec ?? 0)) continue;
      let sigma: number | undefined;
      if (src.threshold.unit === "sigma") {
        const hist = await deps.pyth.history([src.feedId], start - SIGMA_LOOKBACK_SEC, start, 3600);
        const prices = (Object.values(hist)[0] ?? []).map((p) => p.price);
        if (prices.length >= 3) sigma = realisedVol(prices) * Math.sqrt((end - start) / 3600);
      }
      try {
        const ev = await resolvePriceNode(node, deps.pyth, { sigma });
        out.push(message(spec, node, ev.resolution, ev.evidence));
      } catch (e) {
        // Hermes outage: try again next tick. A missing print well after the window is final.
        if (nowSec > end + Math.max(PRICE_GRACE_SEC, deps.priceDelaySec ?? 0) + 3600) {
          out.push(message(spec, node, { status: "invalid", reason: `no prints: ${(e as Error).message}` }, []));
        }
      }
    } else if (src.kind === "kalshi_shift") {
      if (nowSec < end) continue;
      const snaps = (await deps.store.kalshiSnapshots(spec.id)).filter((s) => s.nodeId === node.id);
      const s0 = snaps.find((s) => s.at === "start");
      const s1 = snaps.find((s) => s.at === "end");
      if (!s1 && nowSec <= end + KALSHI_STALENESS_SEC) continue; // end snapshot still possible
      if (!s0 || !s1) {
        out.push(message(spec, node, { status: "invalid", reason: `missing ${!s0 ? "start" : "end"} snapshot` }, []));
        continue;
      }
      const evidence = [s0, s1].map((s) => ({
        source: `kalshi:${src.marketTicker}:${s.at}`,
        publishTime: s.observedAt,
        updateHash: sha(s),
        price: s.probability,
      }));
      out.push(message(spec, node, resolveKalshiShift(src, s0.probability, s1.probability), evidence));
    } else if (src.kind === "release_value") {
      if (nowSec < start) continue;
      try {
        const v = await deps.bls.value(parseBlsSeries(src.series));
        if (!v) {
          if (nowSec > start + RELEASE_TIMEOUT_SEC) {
            out.push(message(spec, node, { status: "invalid", reason: "release not published in time" }, []));
          }
          continue;
        }
        out.push(
          message(spec, node, resolveReleaseValue(src, v.value), [
            { source: `bls:${src.series}`, publishTime: nowSec, updateHash: sha(v.inputs), price: v.value },
          ]),
        );
      } catch (e) {
        if (nowSec > start + RELEASE_TIMEOUT_SEC) {
          out.push(message(spec, node, { status: "invalid", reason: (e as Error).message }, []));
        }
      }
    } else {
      const q = newsQuestion(node);
      if (q && deps.news) {
        // News events: settled by the oracle as soon as enough sources report it (even inside the window).
        if (nowSec < start) continue;
        const key = `${spec.id}:${node.id}`;
        if (nowSec - (lastNewsAttempt.get(key) ?? 0) < NEWS_RETRY_SEC) continue;
        const n = deps.news;
        const captures = await n.store.captures();
        // The model readers are only worth asking again when something new could change the
        // answer: a new capture that mentions the question, or the window closing (a NO by
        // absence). Otherwise every pass would re-read the same news and burn the model budget.
        const terms = q.mustMention.map((m) => m.toLowerCase());
        const relevant = captures.filter((c) => terms.some((t) => `${c.title} ${c.text}`.toLowerCase().includes(t))).map((c) => c.id).sort();
        const closed = nowSec >= end;
        const fingerprint = `${relevant.length}:${relevant.at(-1) ?? ""}:${closed}`;
        if (lastNewsFingerprint.get(key) === fingerprint) continue;
        lastNewsAttempt.set(key, nowSec);
        lastNewsFingerprint.set(key, fingerprint);
        const rec = await settle({ question: q, register: n.register, captures, polls: await n.store.polls(), readers: n.readers, now: new Date(nowSec * 1000) });
        await n.saveRecord(spec.id, node.id, rec);
        const r = rec.result;
        const evidence = [
          { source: "oracle:settlement-record", publishTime: nowSec, updateHash: rec.recordHash, price: 0 },
          ...(r.kind === "ANSWER" ? r.basis : []).map((b) => {
            const c = rec.captures.find((x) => x.id === b.captureId)!;
            return { source: `news:${b.sourceId}:tier${b.tier}`, publishTime: Math.round(Date.parse(c.publishedAt) / 1000), updateHash: b.captureId, price: b.group };
          }),
        ];
        if (r.kind === "ANSWER") {
          // each reader is one resolver vote; resolveJudgment checks there are enough and that they agree
          const votes = rec.readings.length ? rec.readings.map(() => r.value === "YES") : [r.value === "YES", r.value === "YES"];
          const res = resolveJudgment(src, votes);
          out.push(message(spec, node, res.status === "resolved" ? { ...res, detail: `${r.value} via ${r.via.toLowerCase()}: ${r.notes.join("; ")}` } : res, evidence));
        } else if (r.kind === "CONFLICT") {
          out.push(message(spec, node, { status: "needs_review", reason: `${r.reason}: ${r.detail}` }, evidence));
        } else if (r.kind === "CANNOT_BE_KNOWN") {
          out.push(message(spec, node, { status: "invalid", reason: `cannot be known: ${r.detail}` }, evidence));
        }
        continue;
      }
      // Judgment nodes without a news policy settle only through independent review; flag once when due.
      if (nowSec < end) continue;
      out.push(message(spec, node, { status: "needs_review", reason: "awaiting independent resolvers" }, []));
    }
  }
  return out;
}
