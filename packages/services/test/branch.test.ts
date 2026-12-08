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

describe("branches that join again (1-2-1)", () => {
  const s = chainSpecOf(
    { title: "diamond", events: [ev("BTC rallies", 0), ev("ETH rallies", 1, 0), ev("SOL rallies", 2, 0), { ...ev("Crypto index up", 4, 1), alsoAfter: [2] }] },
    now,
  );

  it("gives the last event both branches as parents", () => {
    expect(s.nodes[3]!.parent).toBe("eth_rallies");
    expect(s.nodes[3]!.also).toEqual(["sol_rallies"]);
  });

  it("orders every parent before its child and prices the join on all parents", async () => {
    const { topoOrder } = await import("@domino/core");
    const { jointProbabilities } = await import("@domino/markets");
    expect(topoOrder(s).map((n) => n.id)).toEqual(["btc_rallies", "eth_rallies", "sol_rallies", "crypto_index_up"]);
    const f = {
      agentId: "t",
      chainId: s.id,
      root: { p: 0.5 },
      links: {
        eth_rallies: { pGivenParent: 0.5, pGivenNotParent: 0.5 },
        sol_rallies: { pGivenParent: 0.5, pGivenNotParent: 0.5 },
        crypto_index_up: { pGivenParent: 0.9, pGivenNotParent: 0.1 },
      },
    };
    const p = jointProbabilities(s, f as never).map((x) => Number(x) / 1e18);
    // P(index up | ETH and SOL both rallied) = 0.9; any other mix = 0.1
    const given = (eth: number, sol: number) => {
      let both = 0;
      let all = 0;
      p.forEach((q, st) => {
        if (((st >> 1) & 1) !== eth || ((st >> 2) & 1) !== sol) return;
        all += q;
        if ((st >> 3) & 1) both += q;
      });
      return both / all;
    };
    expect(given(1, 1)).toBeCloseTo(0.9, 1);
    expect(given(1, 0)).toBeCloseTo(0.1, 1);
    expect(given(0, 1)).toBeCloseTo(0.1, 1);
  });
});
