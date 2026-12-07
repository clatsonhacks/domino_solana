import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseChainSpec, verifyReveal, type ChainSpec, type PricePoint } from "@domino/core";
import {
  baselineForecast,
  buildEvidence,
  CommitStore,
  disagreement,
  draftToForecast,
  gridStep,
  ModelRefusalError,
  poolForecasts,
  replayChain,
  runRound,
  trackRecordWeights,
  type Critique,
  type ForecastDraft,
  type ForecastModel,
} from "../src/index.js";

const BTC = "0x" + "a".repeat(64);
const SOL = "0x" + "b".repeat(64);
const H = 3600;
// Chain in the "future" relative to the synthetic history (history ends at T0).
const T0 = 1_800_000_000 - (1_800_000_000 % H);

function spec(): ChainSpec {
  const iso = (s: number) => new Date(s * 1000).toISOString();
  return parseChainSpec({
    id: "test-chain",
    title: "BTC up then SOL up",
    commitDeadline: iso(T0 + 2 * H),
    nodes: [
      {
        id: "btc_up",
        label: "BTC up",
        parent: null,
        linkType: "root",
        source: { kind: "pyth_move", feedId: BTC, symbol: "BTC", direction: "up", threshold: { unit: "pct", value: 0.5 } },
        window: { start: iso(T0 + 2 * H), end: iso(T0 + 3 * H) },
      },
      {
        id: "sol_up",
        label: "SOL up",
        parent: "btc_up",
        linkType: "btc->sol",
        source: { kind: "pyth_move", feedId: SOL, symbol: "SOL", direction: "up", threshold: { unit: "pct", value: 0.5 } },
        window: { start: iso(T0 + 3 * H), end: iso(T0 + 4 * H) },
      },
    ],
  });
}

/**
 * Synthetic hourly history where BTC alternates +1% / -1% each hour and SOL copies
 * BTC's previous-hour move. So whenever BTC rose in one hour, SOL rises the next.
 */
function history(hours: number): Record<string, PricePoint[]> {
  const btc: PricePoint[] = [];
  const sol: PricePoint[] = [];
  let b = 100;
  let h = 1;
  let lastMove = 0;
  for (let i = hours; i >= 0; i--) {
    const t = T0 - i * H;
    btc.push({ price: b, conf: b * 0.0001, publishTime: t });
    sol.push({ price: h, conf: h * 0.0001, publishTime: t });
    const move = i % 2 === 0 ? 0.01 : -0.01;
    h *= 1 + lastMove;
    b *= 1 + move;
    lastMove = move;
  }
  return { [BTC]: btc, [SOL]: sol };
}

describe("evidence", () => {
  it("picks the coarsest grid the windows sit on", () => {
    expect(gridStep(spec())).toBe(H);
  });

  it("replays the chain's rules over history and finds the dependency", () => {
    const s = spec();
    const series = history(48);
    const replays = replayChain(s, series, H);
    expect(replays.length).toBeGreaterThan(30);
    const ev = buildEvidence(s, { series, stepSec: H });
    const root = ev.nodes.find((n) => n.nodeId === "btc_up")!;
    expect(root.baseRate!.p).toBeGreaterThan(0.3);
    expect(root.baseRate!.p).toBeLessThan(0.7);
    const link = ev.links[0]!;
    // SOL copies BTC's previous hour, so P(sol|btc) is near 1 and P(sol|¬btc) near 0.
    expect(link.pGivenParent!.p).toBeGreaterThan(0.9);
    expect(link.pGivenNotParent!.p).toBeLessThan(0.1);
    expect(root.windowVol).toBeGreaterThan(0.005);
  });

  it("builds a baseline that is a valid forecast and falls back to 0.5 without history", () => {
    const s = spec();
    const withHist = baselineForecast(s, buildEvidence(s, { series: history(48), stepSec: H }));
    expect(withHist.links.sol_up!.pGivenParent).toBeGreaterThan(0.9);
    const empty = baselineForecast(s, buildEvidence(s, { series: {}, stepSec: H }));
    expect(empty.root.p).toBe(0.5);
    expect(empty.links.sol_up).toEqual({ pGivenParent: 0.5, pGivenNotParent: 0.5 });
  });
});

const draft = (p: number, pgp: number, pgnp: number): ForecastDraft => ({
  root: { p, reasoning: "r" },
  links: [{ nodeId: "sol_up", pGivenParent: pgp, pGivenNotParent: pgnp, reasoning: "l" }],
  summary: "s",
  confidence: "medium",
});

describe("drafts and pooling", () => {
  it("clamps model output and fills skipped nodes from the baseline", () => {
    const s = spec();
    const base = baselineForecast(s, buildEvidence(s, { series: {}, stepSec: H }));
    const f = draftToForecast(s, "a", draft(1, 0, 0.3), base);
    expect(f.root.p).toBe(0.98);
    expect(f.links.sol_up!.pGivenParent).toBe(0.02);
    const skipped = draftToForecast(s, "a", { ...draft(0.6, 0.5, 0.5), links: [] }, base);
    expect(skipped.links.sol_up).toEqual(base.links.sol_up);
    expect(skipped.rationale!.sol_up).toMatch(/baseline/);
  });

  it("pools in log-odds space with weights and extremizing", () => {
    const s = spec();
    const base = baselineForecast(s, buildEvidence(s, { series: {}, stepSec: H }));
    const a = draftToForecast(s, "a", draft(0.8, 0.7, 0.3), base);
    const b = draftToForecast(s, "b", draft(0.2, 0.7, 0.3), base);
    expect(poolForecasts(s, [a, b]).root.p).toBeCloseTo(0.5, 9);
    expect(poolForecasts(s, [a, b], { weights: { a: 3, b: 1 } }).root.p).toBeGreaterThan(0.6);
    expect(poolForecasts(s, [a, a], { extremize: 1.5 }).root.p).toBeGreaterThan(0.8);
    expect(disagreement(s, [a, b]).btc_up).toBeCloseTo(0.3, 9);
    const w = trackRecordWeights({ good: 0.2, bad: -0.2 });
    expect(w.good!).toBeGreaterThan(w.bad!);
  });
});

class FakeModel implements ForecastModel {
  calls: string[] = [];
  constructor(private readonly refuse = new Set<string>()) {}
  async research(profile: { id: string }) {
    this.calls.push(`research:${profile.id}`);
    return { text: `notes for ${profile.id}`, sources: [{ url: "https://example.com" }] };
  }
  async draft(profile: { id: string }, _s: unknown, _e: unknown, _r: unknown, _n: Date, revision?: { critique: string }) {
    this.calls.push(`${revision ? "revise" : "draft"}:${profile.id}`);
    if (this.refuse.has(profile.id)) throw new ModelRefusalError(profile.id, "test");
    return revision ? draft(0.55, 0.6, 0.4) : draft(0.9, 0.95, 0.05);
  }
  async critique(_s: unknown, _e: unknown, drafts: { agentId: string }[]): Promise<Critique> {
    this.calls.push("critique");
    return {
      overall: "everyone is overconfident",
      reviews: drafts.map((d, i) => ({
        agentId: d.agentId,
        verdict: i === 0 ? ("sound" as const) : ("revise" as const),
        issues: i === 0 ? [] : [{ nodeId: "btc_up", severity: "major" as const, comment: "too confident" }],
      })),
    };
  }
}

describe("round", () => {
  it("runs research, drafts, critique and revision, with abstentions", async () => {
    const s = spec();
    const ev = buildEvidence(s, { series: history(48), stepSec: H });
    const model = new FakeModel(new Set(["fx-macro"]));
    const events: string[] = [];
    const r = await runRound(s, ev, model, { onEvent: (e) => events.push(`${e.agentId}:${e.stage}`) });

    const fx = r.agents.find((a) => a.agentId === "fx-macro")!;
    expect(fx.abstained).toMatch(/declined/);
    const done = r.agents.filter((a) => a.forecast && !a.abstained);
    expect(done).toHaveLength(3);
    // First reviewed agent was "sound" and keeps its draft; the others revised.
    const [first, ...rest] = done;
    expect(first!.forecast!.root.p).toBeCloseTo(0.9);
    expect(first!.revisions).toHaveLength(0);
    for (const a of rest) {
      expect(a.forecast!.root.p).toBeCloseTo(0.55);
      expect(a.revisions.some((x) => x.nodeId === "btc_up" && x.before === 0.9 && x.after === 0.55)).toBe(true);
    }
    expect(r.consensus).toBeDefined();
    expect(r.disagreement!.btc_up).toBeGreaterThan(0);
    expect(model.calls.filter((c) => c === "critique")).toHaveLength(1);
    expect(events).toContain("fx-macro:abstain");
  });

  it("skips research and debate when asked", async () => {
    const s = spec();
    const ev = buildEvidence(s, { series: {}, stepSec: H });
    const model = new FakeModel();
    const r = await runRound(s, ev, model, { skipResearch: true, skipDebate: true });
    expect(model.calls.some((c) => c.startsWith("research"))).toBe(false);
    expect(model.calls).not.toContain("critique");
    expect(r.agents.every((a) => a.final === a.initial)).toBe(true);
  });
});

describe("commit store", () => {
  it("seals once per agent and chain, and the reveal verifies", async () => {
    const dir = await mkdtemp(join(tmpdir(), "domino-"));
    const store = new CommitStore(dir);
    const s = spec();
    const f = baselineForecast(s, buildEvidence(s, { series: {}, stepSec: H }), "agent-1");
    const sealed = await store.seal(f);
    const again = await store.seal({ ...f, root: { p: 0.9 } });
    expect(again.salt).toBe(sealed.salt);
    expect(again.forecast.root.p).toBe(f.root.p);
    expect(verifyReveal(sealed.commit, store.reveal(sealed))).toBe(true);
    expect(await store.list(s.id)).toHaveLength(1);
  });
});
