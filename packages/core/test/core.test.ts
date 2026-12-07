import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  type ChainForecast,
  type ChainSpec,
  commitHash,
  currentProbabilities,
  EPS,
  hourlyCryptoChain,
  makeCommit,
  makeReveal,
  newSalt,
  parseChainSpec,
  realisedVol,
  resolveJudgment,
  resolveKalshiShift,
  resolvePythMove,
  resolveReleaseValue,
  scoreForecast,
  scoreUnrevealed,
  skillVsBaseline,
  topoOrder,
  validateForecast,
  verifyReveal,
  WORST_LOG_SCORE,
} from "../src/index.js";

const specPath = (name: string) => fileURLToPath(new URL(`../../../specs/chains/${name}`, import.meta.url));
const loadSpec = (name: string): ChainSpec => parseChainSpec(JSON.parse(readFileSync(specPath(name), "utf8")));

const fomc = loadSpec("fomc-2026-12.json");

const agentForecast: ChainForecast = {
  chainId: "fomc-2026-12",
  agentId: "agent-rates",
  root: { p: 0.4 },
  links: {
    dxy_up: { pGivenParent: 0.7, pGivenNotParent: 0.2 },
    btc_down: { pGivenParent: 0.6, pGivenNotParent: 0.3 },
    sol_down: { pGivenParent: 0.8, pGivenNotParent: 0.25 },
  },
};

const baseline: ChainForecast = {
  chainId: "fomc-2026-12",
  agentId: "baseline",
  root: { p: 0.5 },
  links: {
    dxy_up: { pGivenParent: 0.5, pGivenNotParent: 0.5 },
    btc_down: { pGivenParent: 0.5, pGivenNotParent: 0.5 },
    sol_down: { pGivenParent: 0.5, pGivenNotParent: 0.5 },
  },
};

describe("chain spec", () => {
  it("parses the shipped specs", () => {
    expect(fomc.nodes).toHaveLength(4);
    expect(loadSpec("cpi-2026-12.json").nodes).toHaveLength(4);
    expect(topoOrder(fomc).map((n) => n.id)).toEqual(["us2y_up", "dxy_up", "btc_down", "sol_down"]);
  });

  it("rejects a child window that starts before its parent ends", () => {
    const bad = structuredClone(fomc) as ChainSpec;
    bad.nodes[1]!.window.start = "2026-12-09T19:30:00Z";
    expect(() => parseChainSpec(bad)).toThrow(/starts before parent/);
  });

  it("rejects two roots and unknown parents", () => {
    const twoRoots = structuredClone(fomc) as ChainSpec;
    twoRoots.nodes[2]!.parent = null;
    expect(() => parseChainSpec(twoRoots)).toThrow(/exactly one root/);
    const orphan = structuredClone(fomc) as ChainSpec;
    orphan.nodes[3]!.parent = "nope";
    expect(() => parseChainSpec(orphan)).toThrow(/unknown parent/);
  });

  it("rejects a commit deadline after the root window starts", () => {
    const late = structuredClone(fomc) as ChainSpec;
    late.commitDeadline = "2026-12-09T19:30:00Z";
    expect(() => parseChainSpec(late)).toThrow(/commit deadline/);
  });

  it("builds a valid hourly crypto chain", () => {
    const spec = hourlyCryptoChain(Date.parse("2026-12-05T10:00:00Z"));
    expect(spec.id).toBe("hourly-btc-sol-2026120510");
    expect(spec.nodes[1]!.parent).toBe("btc_up");
  });
});

describe("forecast validation", () => {
  it("accepts a complete forecast", () => {
    expect(validateForecast(fomc, agentForecast)).toEqual([]);
  });
  it("flags missing, unknown and root links", () => {
    const f = structuredClone(agentForecast);
    delete (f.links as Record<string, unknown>).btc_down;
    f.links.us2y_up = { pGivenParent: 0.5, pGivenNotParent: 0.5 };
    f.links.ghost = { pGivenParent: 0.5, pGivenNotParent: 0.5 };
    const errs = validateForecast(fomc, f);
    expect(errs).toContain("missing link forecast for node btc_down");
    expect(errs.some((e) => e.includes("root us2y_up"))).toBe(true);
    expect(errs).toContain("unknown node ghost");
  });
});

describe("scoring", () => {
  const outcomes = { us2y_up: false, dxy_up: true, btc_down: true, sol_down: true };

  it("splits the joint log score into one term per link", () => {
    const s = scoreForecast(fomc, agentForecast, outcomes);
    // root missed (p=0.4 for an event that did not happen -> 0.6)
    // dxy given parent NOT happened: pGivenNotParent=0.2, happened -> 0.2
    // btc given dxy happened: 0.6 ; sol given btc happened: 0.8
    const expected = [0.6, 0.2, 0.6, 0.8];
    expect(s.links.map((l) => l.probabilityOfOutcome)).toEqual(expected.map((x) => expect.closeTo(x, 10)));
    expect(s.total).toBeCloseTo(expected.reduce((a, p) => a + Math.log(p), 0), 10);
  });

  it("gives credit on a later link even when an earlier link was missed", () => {
    const s = scoreForecast(fomc, agentForecast, outcomes);
    const b = scoreForecast(fomc, baseline, outcomes);
    const skill = skillVsBaseline(s, b);
    const byNode = Object.fromEntries(skill.map((k) => [k.nodeId, k.skill]));
    expect(byNode.dxy_up!).toBeLessThan(0); // missed transmission
    expect(byNode.btc_down!).toBeGreaterThan(0); // called correctly
    expect(byNode.sol_down!).toBeGreaterThan(0);
  });

  it("gives zero skill for copying the baseline", () => {
    const s = scoreForecast(fomc, { ...baseline, agentId: "copycat" }, outcomes);
    const b = scoreForecast(fomc, baseline, outcomes);
    expect(skillVsBaseline(s, b).every((k) => k.skill === 0)).toBe(true);
  });

  it("only scores resolved links whose parent is also resolved", () => {
    const s = scoreForecast(fomc, agentForecast, { us2y_up: true, dxy_up: true });
    expect(s.links.map((l) => l.nodeId)).toEqual(["us2y_up", "dxy_up"]);
  });

  it("clamps certainty so a confident miss is costly but finite", () => {
    const f = structuredClone(agentForecast);
    f.root.p = 1;
    const s = scoreForecast(fomc, f, { us2y_up: false });
    expect(s.links[0]!.logScore).toBeCloseTo(Math.log(EPS), 10);
  });

  it("scores an unrevealed commit as worst on every resolved link", () => {
    const s = scoreUnrevealed(fomc, "ghost", outcomes);
    expect(s.links).toHaveLength(4);
    expect(s.total).toBeCloseTo(4 * WORST_LOG_SCORE, 10);
  });

  it("reports informativeness per link", () => {
    const s = scoreForecast(fomc, agentForecast, outcomes);
    expect(s.links.find((l) => l.nodeId === "sol_down")!.informativeness).toBeCloseTo(0.55, 10);
    expect(s.links.find((l) => l.nodeId === "us2y_up")!.informativeness).toBeNull();
  });
});

describe("propagation", () => {
  it("computes marginals down the chain", () => {
    const p = currentProbabilities(fomc, agentForecast);
    expect(p.us2y_up).toBeCloseTo(0.4, 10);
    expect(p.dxy_up).toBeCloseTo(0.4 * 0.7 + 0.6 * 0.2, 10);
  });

  it("updates every downstream node when an upstream node resolves", () => {
    const before = currentProbabilities(fomc, agentForecast);
    const after = currentProbabilities(fomc, agentForecast, { us2y_up: true });
    expect(after.us2y_up).toBe(1);
    expect(after.dxy_up).toBeCloseTo(0.7, 10);
    expect(after.sol_down!).toBeGreaterThan(before.sol_down!);
  });
});

describe("commit-reveal", () => {
  it("verifies a matching reveal and rejects tampering", () => {
    const salt = newSalt();
    const commit = makeCommit(agentForecast, salt);
    expect(verifyReveal(commit, makeReveal(agentForecast, salt))).toBe(true);

    const changed = structuredClone(agentForecast);
    changed.root.p = 0.41;
    expect(verifyReveal(commit, makeReveal(changed, salt))).toBe(false);
    expect(verifyReveal(commit, makeReveal(agentForecast, newSalt()))).toBe(false);
    expect(verifyReveal(commit, { ...makeReveal(agentForecast, salt), agentId: "someone-else" })).toBe(false);
  });

  it("hashes independently of key order", () => {
    const salt = "a".repeat(64);
    const reordered: ChainForecast = {
      links: agentForecast.links,
      root: agentForecast.root,
      agentId: agentForecast.agentId,
      chainId: agentForecast.chainId,
    };
    expect(commitHash(reordered, salt)).toBe(commitHash(agentForecast, salt));
  });

  it("rejects a malformed salt", () => {
    expect(() => commitHash(agentForecast, "short")).toThrow(/salt/);
  });
});

describe("resolution rules", () => {
  const dxyNode = fomc.nodes.find((n) => n.id === "dxy_up")!;
  const us2yNode = fomc.nodes.find((n) => n.id === "us2y_up")!;
  const ws = Date.parse(dxyNode.window.start) / 1000;
  const we = Date.parse(dxyNode.window.end) / 1000;
  const pt = (price: number, t: number, conf = price * 0.0001) => ({ price, conf, publishTime: t });

  it("resolves a percent move", () => {
    if (dxyNode.source.kind !== "pyth_move") throw new Error("bad fixture");
    const up = resolvePythMove(dxyNode.source, { start: pt(100, ws), end: pt(100.2, we), maxStalenessSec: 60, windowStartSec: ws, windowEndSec: we });
    expect(up).toMatchObject({ status: "resolved", happened: true });
    const flat = resolvePythMove(dxyNode.source, { start: pt(100, ws), end: pt(100.1, we), maxStalenessSec: 60, windowStartSec: ws, windowEndSec: we });
    expect(flat).toMatchObject({ status: "resolved", happened: false });
  });

  it("resolves an absolute move (yield in percent)", () => {
    if (us2yNode.source.kind !== "pyth_move") throw new Error("bad fixture");
    const r = resolvePythMove(us2yNode.source, { start: pt(3.5, ws), end: pt(3.56, we), maxStalenessSec: 60, windowStartSec: ws, windowEndSec: we });
    expect(r).toMatchObject({ status: "resolved", happened: true });
  });

  it("refuses stale or low-confidence prints instead of guessing", () => {
    if (dxyNode.source.kind !== "pyth_move") throw new Error("bad fixture");
    const stale = resolvePythMove(dxyNode.source, { start: pt(100, ws - 600), end: pt(100.2, we), maxStalenessSec: 60, windowStartSec: ws, windowEndSec: we });
    expect(stale.status).toBe("invalid");
    const wide = resolvePythMove(dxyNode.source, { start: pt(100, ws, 5), end: pt(100.2, we), maxStalenessSec: 60, windowStartSec: ws, windowEndSec: we });
    expect(wide.status).toBe("invalid");
  });

  it("resolves sigma thresholds and requires sigma", () => {
    const source = { kind: "pyth_move" as const, feedId: "0x" + "1".repeat(64), symbol: "X", direction: "down" as const, threshold: { unit: "sigma" as const, value: 2 }, maxConfidenceRatio: 0.005 };
    const base = { start: pt(100, ws), end: pt(97, we), maxStalenessSec: 60, windowStartSec: ws, windowEndSec: we };
    expect(resolvePythMove(source, { ...base, sigma: 0.01 })).toMatchObject({ status: "resolved", happened: true });
    expect(resolvePythMove(source, { ...base, sigma: 0.02 })).toMatchObject({ status: "resolved", happened: false });
    expect(resolvePythMove(source, base).status).toBe("invalid");
  });

  it("resolves Kalshi shifts, release values and judgment calls", () => {
    const k = { kind: "kalshi_shift" as const, marketTicker: "T", direction: "down" as const, minChangePp: 5 };
    expect(resolveKalshiShift(k, 0.6, 0.52)).toMatchObject({ happened: true });
    expect(resolveKalshiShift(k, 0.6, 0.58)).toMatchObject({ happened: false });
    expect(resolveReleaseValue({ kind: "release_value", series: "CPI", comparator: ">=", value: 3 }, 3.0)).toMatchObject({ happened: true });
    const j = { kind: "judgment" as const, question: "Pause signalled?", resolversRequired: 2 };
    expect(resolveJudgment(j, [true]).status).toBe("needs_review");
    expect(resolveJudgment(j, [true, false]).status).toBe("needs_review");
    expect(resolveJudgment(j, [true, true])).toMatchObject({ status: "resolved", happened: true });
  });

  it("computes realised volatility", () => {
    expect(realisedVol([100, 101, 100, 101, 100])).toBeGreaterThan(0);
    expect(() => realisedVol([1, 2])).toThrow();
  });
});
