import { describe, expect, it } from "vitest";
import { bookOwners } from "../src/marketops.js";
import { chainSpecOf } from "../src/web.js";

const now = Date.parse("2026-12-08T06:00:00Z");
const ev = (label: string, day: number) => ({
  label,
  windowStart: `2026-12-${String(9 + day).padStart(2, "0")}T00:00:00Z`,
  windowEnd: `2026-12-${String(9 + day).padStart(2, "0")}T23:00:00Z`,
  settlement: { kind: "news" as const, rule: `Official sources confirm: ${label}` },
});
const OP = "Operator1111111111111111111111111111111111";
const ALICE = "A1ice11111111111111111111111111111111111111";
const BOB = "Bob1111111111111111111111111111111111111111";
const entry = (chainId: string, events: ReturnType<typeof ev>[], proposer?: string, at = "2026-12-08T07:00:00Z") => ({
  chainId,
  spec: { ...chainSpecOf({ title: chainId, events }, now), id: chainId },
  market: { network: "solana-devnet" as const, b: 10, feeBps: 100, requestedAt: at, proposer },
});

describe("earnings book owners", () => {
  it("gives a fresh chain wholly to its proposer", () => {
    const a = entry("a", [ev("BTC rallies", 0), ev("ETH rallies", 1)], ALICE);
    expect(bookOwners(a, [a], OP)).toEqual([{ owner: ALICE, bps: 10_000 }]);
  });

  it("pays the first creator of a reused event its part of the owners' share", () => {
    const first = entry("first", [ev("BTC rallies", 0)], BOB, "2026-12-08T06:30:00Z");
    const later = entry("later", [ev("BTC rallies", 0), ev("ETH rallies", 1)], ALICE);
    const rows = bookOwners(later, [first, later], OP);
    expect(rows).toEqual([
      { owner: ALICE, bps: 8_000 },
      { owner: BOB, bps: 2_000 },
    ]);
    expect(rows.reduce((s, r) => s + r.bps, 0)).toBe(10_000);
  });

  it("falls back to the operator when nobody proposed with a wallet", () => {
    const a = entry("a", [ev("BTC rallies", 0), ev("ETH rallies", 1), ev("SOL rallies", 2)]);
    expect(bookOwners(a, [a], OP)).toEqual([{ owner: OP, bps: 10_000 }]);
  });
});
