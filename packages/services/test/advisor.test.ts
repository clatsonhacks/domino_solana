import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MarketView } from "@domino/markets";
import { callTool, type MarketListing, type ToolContext, type TradingPort } from "../src/index.js";
import { createWatcher, relevant, marketWords } from "../src/agent/watcher.js";
import type { NewsItem } from "../src/agent/scenario.js";

const M = "Mkt11111111111111111111111111111111111bb" as const;
const WAD = 10n ** 18n;
// paths (bit 0 = BTC up, bit 1 = SOL up): neither 0.40, BTC only 0.20, SOL only 0.10, both 0.30
const states = [(WAD * 40n) / 100n, (WAD * 20n) / 100n, (WAD * 10n) / 100n, (WAD * 30n) / 100n];
const view = { status: "open", chainId: "c2", nodeCount: 2, nodePrices: [WAD / 2n, (WAD * 40n) / 100n], statePrices: states, resolvedMask: 0, outcomeMask: 0, alive: 15n, b: 10_000_000n, feeBps: 100, lossBound: 30_000_000n } as unknown as MarketView;
const listing: MarketListing = {
  network: "solana-devnet",
  address: M,
  url: "https://explorer.solana.com/address/y?cluster=devnet",
  view,
  chain: { chainId: "c2", title: "BTC → SOL", topicId: "0.0.2", nodes: [{ id: "btc_up", label: "BTC up ≥ 1%" }, { id: "sol_up", label: "SOL up ≥ 2%" }] },
};
const port = {
  eventPrice: async (_m: string, mask: bigint) => states.reduce((sum, p, s) => ((mask >> BigInt(s)) & 1n ? sum + p : sum), 0n),
  quoteBuy: async () => ({ cost: 1_500_000n, fee: 15_000n, total: 1_515_000n }),
} as unknown as TradingPort;
const news: NewsItem[] = [
  { sourceId: "bbc", title: "Solana network upgrade goes live", url: "https://bbc.example/sol", text: "The Solana upgrade...", firstSeenAt: new Date(Date.now() - 3600_000).toISOString() },
  { sourceId: "guardian", title: "Local council approves new library", url: "https://g.example/lib", text: "A library.", firstSeenAt: new Date(Date.now() - 3600_000).toISOString() },
];
const ctx: ToolContext = {
  ops: { list: async () => [listing], draft: async () => { throw new Error("no"); }, launch: async () => { throw new Error("no"); } },
  store: { round: async () => undefined, chain: async () => undefined } as never,
  accounts: {} as never,
  trading: () => port,
  reader: () => port,
  collateral: () => "Mkt11111111111111111111111111111111111cc",
  news: async () => news,
};

describe("advise", () => {
  it("turns 'SOL' into the chain that drives it, with conditional odds, cost and headlines", async () => {
    const r = (await callTool(ctx, "advise", { asset: "SOL" })) as { ok: true; result: any };
    expect(r.ok).toBe(true);
    const m = r.result.markets[0];
    expect(m.target.event).toBe("sol_up");
    expect(m.drivenBy.map((d: { event: string }) => d.event)).toEqual(["btc_up"]);
    expect(m.oddsNow).toBe(40);
    expect(m.link.dependsDirectlyOn).toBe("BTC up ≥ 1%");
    expect(m.link['oddsIf "BTC up ≥ 1%" happens']).toBe(60); // 0.30 / 0.50
    expect(m.link['oddsIf "BTC up ≥ 1%" does not happen']).toBe(20); // 0.10 / 0.50
    expect(m.aiForecast).toMatch(/baseline only/);
    expect(m.costOf3Shares).toBe("1.51 USDC");
    expect(r.result.headlines.map((h: { title: string }) => h.title)).toEqual(["Solana network upgrade goes live"]);
  });

  it("conditions on an event's real parent when the chain branches", async () => {
    // BTC (bit 0) drives both ETH (bit 1) and SOL (bit 2): SOL's parent is BTC, not ETH listed before it.
    const pct = [20, 10, 10, 10, 5, 20, 5, 20].map((x) => (WAD * BigInt(x)) / 100n);
    const B = "Mkt11111111111111111111111111111111111dd";
    const branch: MarketListing = {
      ...listing,
      address: B,
      view: { ...view, nodeCount: 3, nodePrices: [(WAD * 60n) / 100n, (WAD * 45n) / 100n, (WAD * 50n) / 100n], statePrices: pct } as unknown as MarketView,
      chain: { chainId: "c3", title: "BTC → ETH and SOL", topicId: "0.0.3", nodes: [{ id: "btc_1", label: "BTC up" }, { id: "eth_1", label: "ETH up", parent: "btc_1" }, { id: "sol_1", label: "SOL up", parent: "btc_1" }] } as never,
    };
    const bport = { ...port, eventPrice: async (_m: string, mask: bigint) => pct.reduce((sum, x, st) => ((mask >> BigInt(st)) & 1n ? sum + x : sum), 0n) } as unknown as TradingPort;
    const bctx: ToolContext = { ...ctx, ops: { ...ctx.ops, list: async () => [branch] }, reader: () => bport, trading: () => bport };
    const r = (await callTool(bctx, "advise", { asset: "SOL" })) as { ok: true; result: any };
    const m = r.result.markets[0];
    expect(m.target.event).toBe("sol_1");
    expect(m.drivenBy.map((d: { event: string }) => d.event)).toEqual(["btc_1"]);
    expect(m.link.dependsDirectlyOn).toBe("BTC up");
    expect(m.link['oddsIf "BTC up" happens']).toBe(66.7); // 0.40 / 0.60
    expect(m.link['oddsIf "BTC up" does not happen']).toBe(25); // 0.10 / 0.40
  });

  it("says when nothing covers the asset, and whether a market can be opened", async () => {
    const gold = (await callTool(ctx, "advise", { asset: "gold" })) as { ok: true; result: any };
    expect(gold.result.markets).toEqual([]);
    expect(gold.result.noMarket).toMatch(/drafted/);
    const club = (await callTool(ctx, "advise", { asset: "Chelsea" })) as { ok: true; result: any };
    expect(club.result.noMarket).toMatch(/not a price/);
  });
});

describe("the agent listening", () => {
  it("keeps headlines that touch a market or a readable price", () => {
    const words = marketWords([listing]);
    expect(relevant(news[0]!, words)).toBe(true);
    expect(relevant(news[1]!, words)).toBe(false);
  });

  it("writes approvable suggestions tied to real markets and events, once per headline", async () => {
    let prompt = "";
    const w = createWatcher({
      dataDir: await mkdtemp(join(tmpdir(), "watch-")),
      markets: async () => [listing],
      news: async () => news,
      llm: async (_s, u) => {
        prompt = u;
        return JSON.stringify({ insights: [{ i: 1, take: "An upgrade can lift SOL.", market: M, event: "sol_up", side: true, action: "buy", suggestion: "If BTC up settles yes, buy 3 shares of SOL up.", topic: null }, { i: 9, take: "x", suggestion: "y" }] });
      },
    });
    const r = await w.listen({ hours: 6 });
    expect(prompt).toContain("Solana network upgrade");
    expect(prompt).not.toContain("library");
    expect(r.added).toHaveLength(1);
    expect(r.added[0]).toMatchObject({ market: M, event: "sol_up", side: true, action: "buy", source: "bbc" });
    expect((await w.listen({ hours: 6 })).added).toHaveLength(0); // the same headline is not read twice
    expect(await w.insights()).toHaveLength(1);
  });
});
