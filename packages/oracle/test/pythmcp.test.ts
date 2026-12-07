import { describe, expect, it } from "vitest";
import { PYTH_FEEDS } from "@domino/core";
import { PythMcpClient, RateLimiter } from "../src/index.js";

const BTC = PYTH_FEEDS["Crypto.BTC/USD"];
const SOL = PYTH_FEEDS["Crypto.SOL/USD"];

/** Fake MCP server: answers initialize, then tool calls from a handler. Records calls. */
function fakeServer(handler: (name: string, args: Record<string, unknown>) => unknown, sse = false) {
  const calls: { name: string; args: Record<string, unknown>; auth: string | null }[] = [];
  const fetch = (async (_url: string, init: { headers: Record<string, string>; body: string }) => {
    const req = JSON.parse(init.body) as { id: number; method: string; params: { name: string; arguments: Record<string, unknown> } };
    let result: unknown = {};
    if (req.method === "tools/call") {
      calls.push({ name: req.params.name, args: req.params.arguments, auth: init.headers.Authorization ?? null });
      result = { content: [{ type: "text", text: JSON.stringify(handler(req.params.name, req.params.arguments)) }] };
    }
    const json = JSON.stringify({ jsonrpc: "2.0", id: req.id, result });
    return new Response(sse ? `event: message\ndata: ${json}\n\n` : json, { status: 200, headers: { "mcp-session-id": "s1" } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

describe("PythMcpClient", () => {
  it("reads several feeds at one instant in a single call, with the token", async () => {
    const { fetch, calls } = fakeServer(() => ({
      prices: [
        { symbol: "Crypto.BTC/USD", price: "9600000000000", exponent: -8, confidence: "2000000000", feedUpdateTimestamp: 1_796_400_000_000_000 },
        { symbol: "Crypto.SOL/USD", display_price: "142.12", display_confidence: "0.02", timestamp: 1_796_400_000 },
      ],
    }), true);
    const c = new PythMcpClient({ accessToken: "tok", fetch });
    const [btc, sol] = await c.at([BTC, SOL], 1_796_400_000);
    expect(btc).toMatchObject({ price: 96000, conf: 20, publishTime: 1_796_400_000 });
    expect(sol).toMatchObject({ price: 142.12, publishTime: 1_796_400_000 });
    expect(btc!.updateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: "get_historical_price", args: { symbols: ["Crypto.BTC/USD", "Crypto.SOL/USD"], timestamp: 1_796_400_000 }, auth: "Bearer tok" });
    await c.at([BTC, SOL], 1_796_400_000); // cached
    expect(calls).toHaveLength(1);
  });

  it("builds history from one candlestick call per feed", async () => {
    const { fetch, calls } = fakeServer(() => ({ t: [1000, 1300, 1600], c: [10, 11, 12] }));
    const c = new PythMcpClient({ accessToken: "tok", fetch });
    const h = await c.history([BTC], 1000, 1900, 300);
    expect(calls[0]!.args).toMatchObject({ symbol: "Crypto.BTC/USD", resolution: "5", from: 1000, to: 1900 });
    expect(h[BTC]!.map((p) => [p.publishTime, p.price])).toEqual([[1300, 10], [1600, 11], [1900, 12]]);
  });

  it("surfaces tool errors", async () => {
    const fetch = (async (_u: string, init: { body: string }) => {
      const req = JSON.parse(init.body);
      const result = req.method === "tools/call" ? { isError: true, content: [{ type: "text", text: "This tool requires your Pyth Pro access token" }] } : {};
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    await expect(new PythMcpClient({ accessToken: "x", fetch }).latest([BTC])).rejects.toThrow(/access token/);
  });
});

describe("RateLimiter", () => {
  it("enforces per-minute and per-hour limits", async () => {
    let t = 0;
    const waits: number[] = [];
    const l = new RateLimiter(5, 30, () => t, async (ms) => {
      waits.push(ms);
      t += ms;
    });
    for (let i = 0; i < 30; i++) await l.acquire();
    expect(t).toBeGreaterThanOrEqual(5 * 60_000); // 30 calls at 5/min need 5 more minutes
    const before = t;
    await l.acquire(); // 31st call must wait for the hour window
    expect(t - before).toBeGreaterThan(0);
    expect(t).toBeGreaterThanOrEqual(3_600_000);
  });
});
