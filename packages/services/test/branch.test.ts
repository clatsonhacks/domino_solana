import { describe, expect, it } from "vitest";
import { chainSpecOf } from "../src/web.js";

const now = Date.parse("2026-12-08T06:00:00Z");
const ev = (label: string, day: number, after?: number) => ({
  label,
  after,
  windowStart: `2026-12-${String(9 + day).padStart(2, "0")}T00:00:00Z`,
  windowEnd: `2026-12-${String(9 + day).padStart(2, "0")}T23:00:00Z`,
  settlement: { kind: "news" as const, rule: `Official sources confirm: ${label}` },
});

describe("branching chains", () => {
  it("keeps a straight chain when no event says what it follows", () => {
    const s = chainSpecOf({ title: "line", events: [ev("BTC rallies", 0), ev("ETH rallies", 1), ev("SOL rallies", 3)] }, now);
    expect(s.nodes.map((n) => n.parent)).toEqual([null, "btc_rallies", "eth_rallies"]);
  });

  it("lets one event drive several later ones", () => {
    const s = chainSpecOf({ title: "fan", events: [ev("BTC rallies", 0), ev("ETH rallies", 1, 0), ev("SOL rallies", 3, 0)] }, now);
    expect(s.nodes.map((n) => n.parent)).toEqual([null, "btc_rallies", "btc_rallies"]);
  });

  it("ignores a link to an event that is not earlier", () => {
    const s = chainSpecOf({ title: "bad", events: [ev("BTC rallies", 0), ev("ETH rallies", 1, 2), ev("SOL rallies", 3)] }, now);
    expect(s.nodes[1]!.parent).toBe("btc_rallies");
  });
});
