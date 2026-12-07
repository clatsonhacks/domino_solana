import { describe, expect, it } from "vitest";
import { parseChainSpec, type ChainForecast } from "@domino/core";
import { eventMask, jointProbabilities, lossBoundOf, marginal, nodeOrder, WAD } from "../src/index.js";

const feed = "0x" + "11".repeat(32);
const node = (id: string, parent: string | null, h: number) => ({
  id,
  label: id,
  parent,
  linkType: parent ? `${parent}->${id}` : `root:${id}`,
  source: { kind: "pyth_move", feedId: feed, symbol: "X", direction: "up", threshold: { unit: "pct", value: 1 } },
  window: { start: `2026-12-09T${19 + h}:00:00Z`, end: `2026-12-09T${20 + h}:00:00Z` },
});
const spec = parseChainSpec({
  id: "t",
  title: "t",
  commitDeadline: "2026-12-09T18:00:00Z",
  nodes: [node("a", null, 0), node("b", "a", 1), node("c", "b", 2)],
});
const forecast: ChainForecast = {
  chainId: "t",
  agentId: "x",
  root: { p: 0.4 },
  links: { b: { pGivenParent: 0.7, pGivenNotParent: 0.2 }, c: { pGivenParent: 0.6, pGivenNotParent: 0.3 } },
};

describe("jointProbabilities", () => {
  it("sums to exactly 1 and matches the forecast marginals", () => {
    const p = jointProbabilities(spec, forecast);
    expect(p).toHaveLength(8);
    expect(p.reduce((a, b) => a + b, 0n)).toBe(WAD);
    const m = (i: number) => Number(marginal(3, i, p)) / 1e18;
    expect(m(0)).toBeCloseTo(0.4, 3);
    expect(m(1)).toBeCloseTo(0.4 * 0.7 + 0.6 * 0.2, 3);
    expect(m(2)).toBeCloseTo(0.4 * 0.6 + 0.6 * 0.3 * 0 + 0.42 - 0.24, 2); // 0.42
  });

  it("keeps the conditional the forecast states", () => {
    const p = jointProbabilities(spec, forecast);
    const pa = marginal(3, 0, p);
    // P(b | a) = P(a and b) / P(a)
    let ab = 0n;
    for (let s = 0; s < 8; s++) if ((s & 1) && (s & 2)) ab += p[s]!;
    expect(Number((ab * 10_000n) / pa) / 10_000).toBeCloseTo(0.7, 3);
  });

  it("floors tiny probabilities so the contract's 0.1% rule and loss bound hold", () => {
    const extreme: ChainForecast = { ...forecast, root: { p: 0.0001 }, links: { b: { pGivenParent: 0.9999, pGivenNotParent: 0.0001 }, c: { pGivenParent: 0.9999, pGivenNotParent: 0.0001 } } };
    const p = jointProbabilities(spec, extreme);
    const min = p.reduce((a, b) => (b < a ? b : a), p[0]!);
    expect(min * 1000n).toBeGreaterThanOrEqual(WAD);
    expect(p.reduce((a, b) => a + b, 0n)).toBe(WAD);
  });

  it("rejects chains with more than 6 events", () => {
    const nodes = Array.from({ length: 7 }, (_, i) => node(`n${i}`, i === 0 ? null : `n${i - 1}`, i));
    const big = { ...spec, nodes } as never;
    expect(() => nodeOrder(big)).toThrow(/at most 6/);
  });
});

describe("events and bounds", () => {
  it("builds bitmaps for compound events", () => {
    // states where node1 happened: 2,3,6,7
    expect(eventMask(3, [{ node: 1, happened: true }])).toBe(0b11001100n);
    // node1 happened AND node2 did not: states 2,3
    expect(eventMask(3, [{ node: 1, happened: true }, { node: 2, happened: false }])).toBe(0b00001100n);
  });

  it("loss bound is b*ln(1/p_min)", () => {
    const p = jointProbabilities(spec, forecast);
    const b = 100_000_000n;
    const bound = Number(lossBoundOf(p, b)) / 1e6;
    const pmin = Number(p.reduce((a, c) => (c < a ? c : a), p[0]!)) / 1e18;
    expect(bound).toBeCloseTo(100 * Math.log(1 / pmin), 1);
  });
});
