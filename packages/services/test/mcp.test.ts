import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { MarketView } from "@domino/markets";
import { AccountStore, createMcpServer, type ToolContext, type TradingPort } from "../src/index.js";

const M = "Mkt11111111111111111111111111111111111aa" as const;
const WAD = 10n ** 18n;
const view = { status: "open", chainId: "c1", nodePrices: [WAD / 4n, WAD / 5n], statePrices: [], resolvedMask: 0, outcomeMask: 0, alive: 15n } as unknown as MarketView;

async function connect(withUser: boolean) {
  const accounts = new AccountStore(await mkdtemp(join(tmpdir(), "mcp-")));
  const { account } = await accounts.create("t");
  const port = {
    quoteBuy: async () => ({ cost: 1_000_000n, fee: 0n, total: 1_000_000n }),
    eventPrice: async () => WAD / 5n,
    buy: async () => ({ hash: `0x${"11".repeat(32)}`, quote: { total: 1_000_000n } }),
  } as unknown as TradingPort;
  const ctx: ToolContext = {
    ops: {
      list: async () => [{ network: "solana-devnet", address: M, url: "u", view, chain: { chainId: "c1", title: "BTC → ETH", topicId: "0.0.1", nodes: [{ id: "btc_down", label: "BTC down" }, { id: "eth_down", label: "ETH down" }] } }],
      draft: async () => { throw new Error("no"); },
      launch: async () => { throw new Error("no"); },
    },
    store: { round: async () => undefined } as never,
    accounts,
    user: withUser ? account : undefined,
    trading: () => port,
    reader: () => port,
    collateral: () => M,
  };
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(ctx).connect(a);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(b);
  return client;
}

describe("MCP server", () => {
  it("lists every tool with schemas, annotations and instructions", async () => {
    const c = await connect(false);
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(["list_markets", "buy", "set_rule", "draft_chain", "prepare_buy"]));
    const buy = tools.find((t) => t.name === "buy")!;
    expect(buy.annotations).toMatchObject({ readOnlyHint: false });
    expect(buy.inputSchema).toMatchObject({ type: "object" });
    expect(tools.find((t) => t.name === "list_markets")!.annotations).toMatchObject({ readOnlyHint: true });
    expect(c.getInstructions()).toMatch(/chain of linked events/);
  });

  it("read tools work without a key", async () => {
    const c = await connect(false);
    const r = await c.callTool({ name: "list_markets", arguments: {} });
    expect(r.isError).toBeFalsy();
    const data = JSON.parse((r.content as { text: string }[])[0]!.text);
    expect(data[0].events.map((e: { id: string; probability: number }) => [e.id, e.probability])).toEqual([["btc_down", 25], ["eth_down", 20]]);
  });

  it("write tools need a key, and work with one", async () => {
    const anon = await connect(false);
    const r1 = await anon.callTool({ name: "buy", arguments: { market: M, event: { eth_down: true }, shares: 1 } });
    expect(r1.isError).toBe(true);
    expect((r1.content as { text: string }[])[0]!.text).toMatch(/API key/);
    const signed = await connect(true);
    const r2 = await signed.callTool({ name: "buy", arguments: { market: M, event: { eth_down: true }, shares: 1 } });
    expect(r2.isError).toBeFalsy();
    expect((r2.content as { text: string }[])[0]!.text).toMatch(/bought 1 shares/);
  });
});
