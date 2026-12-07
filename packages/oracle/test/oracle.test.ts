import { describe, expect, it } from "vitest";
import { parseChainSpec } from "@domino/core";
import { KalshiClient, PythClient, resolvePriceNode, scalePrice, type FetchLike } from "../src/index.js";

const SOL = "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";

/** Fake Hermes that returns a price depending on the requested timestamp. */
function fakeHermes(pricesByTime: Record<number, number>, calls: string[] = []): FetchLike {
  return async (url, init) => {
    calls.push(url + " " + JSON.stringify(init?.headers ?? {}));
    const m = url.match(/\/v2\/updates\/price\/(\d+)\?/);
    const t = m ? Number(m[1]) : 0;
    const price = pricesByTime[t] ?? 0;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        binary: { encoding: "hex", data: [`deadbeef${t}`] },
        parsed: [{ id: SOL.slice(2), price: { price: String(Math.round(price * 1e8)), conf: "1000", expo: -8, publish_time: t } }],
      }),
    };
  };
}

describe("PythClient", () => {
  it("scales fixed-point prices", () => {
    expect(scalePrice("12345678", -8)).toBeCloseTo(0.12345678, 12);
  });

  it("requests by timestamp, sends the API key, and hashes the signed update", async () => {
    const calls: string[] = [];
    const pyth = new PythClient({ apiKey: "k", fetch: fakeHermes({ 1000: 0.2 }, calls) });
    const [p] = await pyth.at([SOL], 1000);
    expect(p!.price).toBeCloseTo(0.2, 8);
    expect(p!.publishTime).toBe(1000);
    expect(p!.updateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(calls[0]).toContain("/v2/updates/price/1000?ids[]=ef0d8b6f");
    expect(calls[0]).toContain('"Authorization":"Bearer k"');
  });

  it("explains an auth failure", async () => {
    const pyth = new PythClient({ fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
    await expect(pyth.latest([SOL])).rejects.toThrow(/PYTH_API_KEY/);
  });
});

describe("resolvePriceNode", () => {
  const spec = parseChainSpec({
    id: "t",
    title: "t",
    commitDeadline: "2026-12-10T00:00:00Z",
    nodes: [
      {
        id: "root", label: "r", parent: null, linkType: "root",
        source: { kind: "release_value", series: "x", comparator: ">=", value: 1 },
        window: { start: "2026-12-10T00:00:00Z", end: "2026-12-10T00:01:00Z" },
      },
      {
        id: "sol_down", label: "h", parent: "root", linkType: "x->sol",
        source: { kind: "pyth_move", feedId: SOL, symbol: "Crypto.SOL/USD", direction: "down", threshold: { unit: "pct", value: 1.5 } },
        window: { start: "2026-12-10T00:01:00Z", end: "2026-12-10T04:01:00Z" },
      },
    ],
  });
  const node = spec.nodes[1]!;
  const s = Date.parse(node.window.start) / 1000;
  const e = Date.parse(node.window.end) / 1000;

  it("resolves from prints at the pre-registered window boundaries", async () => {
    const pyth = new PythClient({ fetch: fakeHermes({ [s]: 0.2, [e]: 0.196 }) });
    const r = await resolvePriceNode(node, pyth);
    expect(r.resolution).toMatchObject({ status: "resolved", happened: true });
    expect(r.evidence.map((x) => x.publishTime)).toEqual([s, e]);
  });

  it("does not resolve a small move as happened", async () => {
    const pyth = new PythClient({ fetch: fakeHermes({ [s]: 0.2, [e]: 0.199 }) });
    const r = await resolvePriceNode(node, pyth);
    expect(r.resolution).toMatchObject({ status: "resolved", happened: false });
  });
});

describe("KalshiClient", () => {
  it("uses the bid/ask midpoint", async () => {
    const k = new KalshiClient({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ market: { ticker: "T", yes_bid: 40, yes_ask: 44 } }) }) });
    expect(await k.impliedProbability("T")).toBeCloseTo(0.42, 10);
  });
  it("falls back to last price", async () => {
    const k = new KalshiClient({ fetch: async () => ({ ok: true, status: 200, json: async () => ({ market: { ticker: "T", last_price: 37 } }) }) });
    expect(await k.impliedProbability("T")).toBeCloseTo(0.37, 10);
  });
});

describe("PythClient.history with a closed market", () => {
  it("keeps the open feeds' samples when one feed has no print", async () => {
    const { PythClient } = await import("../src/index.js");
    const open = "aa".repeat(32);
    const closed = "bb".repeat(32);
    const fetch = async (url: string) => {
      const ids = [...url.matchAll(/ids\[\]=([0-9a-f]+)/g)].map((m) => m[1]);
      if (ids.includes(closed)) return { ok: false, status: 404, json: async () => ({}) };
      const t = Number(url.match(/price\/(\d+)/)![1]);
      return { ok: true, status: 200, json: async () => ({ binary: { data: ["00"] }, parsed: ids.map((id) => ({ id, price: { price: "100", conf: "1", expo: 0, publish_time: t } })) }) };
    };
    const c = new PythClient({ fetch });
    const h = await c.history([`0x${open}`, `0x${closed}`], 1000, 4600, 1200);
    expect(h[`0x${open}`]).toHaveLength(4);
    expect(h[`0x${closed}`]).toHaveLength(0);
  });
});

describe("PythClient rate limits", () => {
  it("waits out a 429 and keeps the sample", async () => {
    const { PythClient } = await import("../src/index.js");
    let calls = 0;
    const waits: number[] = [];
    const id = "aa".repeat(32);
    const fetch = async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 429, headers: { get: () => "3" }, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ binary: { data: ["00"] }, parsed: [{ id, price: { price: "5", conf: "1", expo: 0, publish_time: 10 } }] }) };
    };
    const c = new PythClient({ fetch: fetch as never, sleep: async (ms) => void waits.push(ms) });
    const [p] = await c.at([`0x${id}`], 10);
    expect(p!.price).toBe(5);
    expect(waits[0]).toBeGreaterThanOrEqual(3000);
  });
});
