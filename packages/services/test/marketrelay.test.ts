import { describe, expect, it } from "vitest";
import { canonicalJson, parseChainSpec, sha256Hex } from "@domino/core";
import type { ChainLedger } from "@domino/solana";
import type { MarketView } from "@domino/markets";
import { relayMarkets, type MarketsPort } from "../src/index.js";

const feed = "0x" + "11".repeat(32);
const node = (id: string, parent: string | null, h: number) => ({
  id,
  label: id,
  parent,
  linkType: parent ? `${parent}->${id}` : `root:${id}`,
  source: { kind: "pyth_move", feedId: feed, symbol: "X", direction: "up", threshold: { unit: "pct", value: 1 } },
  window: { start: `2026-12-09T${19 + h}:00:00Z`, end: `2026-12-09T${20 + h}:00:00Z` },
});
const spec = parseChainSpec({ id: "c1", title: "t", commitDeadline: "2026-12-09T18:00:00Z", nodes: [node("a", null, 0), node("b", "a", 1), node("c", "b", 2)] });
const specHash = `0x${sha256Hex(canonicalJson(spec))}` as const;

const ledger = (outcomes: Record<string, boolean>, unresolved: { nodeId: string; reason: string }[] = []) =>
  ({ spec, registerSeq: 1, agents: [], outcomes, unresolved, rejected: [] }) as ChainLedger;

function fake(markets: Record<string, Partial<MarketView> & { hash?: `0x${string}`; boom?: boolean }>) {
  const sent: string[] = [];
  const port: MarketsPort = {
    list: async () => Object.keys(markets) as `0x${string}`[],
    view: async (a) => {
      if (markets[a]!.boom) throw new Error("rpc down");
      const rule = { kind: 0, feedId: new Uint8Array(32), windowStart: 0, windowEnd: 0 };
      return { address: a, status: "open", resolvedMask: 0, nodeCount: 3, nodes: [rule, rule, rule], startPrices: [0n, 0n, 0n], ...markets[a] } as unknown as MarketView;
    },
    specHashOf: async (a) => markets[a]!.hash ?? specHash,
    resolveNode: async (a, n, h) => (sent.push(`${a}:resolve:${n}:${h}`), "0x01" as const),
    recordStartPrice: async () => "s3",
    resolvePyth: async () => "s4",
    cancel: async (a) => (sent.push(`${a}:cancel`), "0x02" as const),
  };
  return { port, sent };
}

describe("relayMarkets", () => {
  it("reports each resolved node once, in order, skipping what the market already has", async () => {
    const { port, sent } = fake({ "0xaaa": { resolvedMask: 0b001 } });
    const chains = { chain: async () => ({ spec, ledger: ledger({ a: true, b: false }) }) };
    const r = await relayMarkets(port, chains);
    expect(sent).toEqual(["0xaaa:resolve:1:false"]); // node a already on the market; c not resolved yet
    expect(r).toMatchObject({ resolved: 1, cancelled: 0, errors: 0 });
  });

  it("is idempotent: a second pass with the market caught up sends nothing", async () => {
    const { port, sent } = fake({ "0xaaa": { resolvedMask: 0b011 } });
    const chains = { chain: async () => ({ spec, ledger: ledger({ a: true, b: false }) }) };
    await relayMarkets(port, chains);
    expect(sent).toEqual([]);
  });

  it("cancels the market when a node ended invalid", async () => {
    const { port, sent } = fake({ "0xaaa": {} });
    const chains = { chain: async () => ({ spec, ledger: ledger({ a: true }, [{ nodeId: "b", reason: "invalid: stale print" }]) }) };
    const r = await relayMarkets(port, chains);
    expect(sent).toEqual(["0xaaa:cancel"]);
    expect(r.cancelled).toBe(1);
  });

  it("does not treat needs_review as invalid", async () => {
    const { port, sent } = fake({ "0xaaa": {} });
    const chains = { chain: async () => ({ spec, ledger: ledger({}, [{ nodeId: "a", reason: "needs_review: judgment" }]) }) };
    await relayMarkets(port, chains);
    expect(sent).toEqual([]);
  });

  it("ignores markets that are not open, not ours, or for a different spec", async () => {
    const { port, sent } = fake({
      "0xdone": { status: "settled" },
      "0xother": { chainId: "other" },
      "0xforged": { hash: "0x" + "00".repeat(32) as `0x${string}` },
    });
    const chains = { chain: async (id: string) => (id === "c1" ? { spec, ledger: ledger({ a: true }) } : undefined) };
    const r = await relayMarkets(port, chains);
    expect(sent).toEqual([]);
    expect(r.skipped).toBe(3);
  });

  it("one failing market does not stop the others", async () => {
    const { port, sent } = fake({ "0xbad": { boom: true }, "0xgood": {} });
    const chains = { chain: async () => ({ spec, ledger: ledger({ a: true }) }) };
    const r = await relayMarkets(port, chains);
    expect(sent).toEqual(["0xgood:resolve:0:true"]);
    expect(r).toMatchObject({ resolved: 1, errors: 1 });
  });
});
