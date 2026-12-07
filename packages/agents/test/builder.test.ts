import { describe, expect, it } from "vitest";
import { PYTH_FEEDS, type PricePoint } from "@domino/core";
import { buildChainDraft, type Series } from "../src/index.js";

const H = 3600;
const T0 = 1_796_000_000 - (1_796_000_000 % H);
const N = 240;

function rng(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) - 0.5;
}

/**
 * Hourly synthetic market: USD/JPY random; ETH's move in hour h+1 is -1.2x USD/JPY's move in hour h
 * plus noise (a planted, lagged, inverse link); BTC, SOL, gold, EUR/USD are independent noise.
 */
function market(linked = true): Series {
  const r = rng(42);
  const ret: Record<string, number[]> = {};
  const feeds = ["FX.USD/JPY", "Crypto.ETH/USD", "Crypto.BTC/USD", "Crypto.SOL/USD", "Metal.XAU/USD", "FX.EUR/USD"] as const;
  for (const f of feeds) ret[f] = Array.from({ length: N }, () => r() * 0.6);
  if (linked) for (let h = 1; h < N; h++) ret["Crypto.ETH/USD"]![h] = -1.2 * ret["FX.USD/JPY"]![h - 1]! + r() * 0.2;
  const series: Series = {};
  for (const f of feeds) {
    let price = 100;
    const pts: PricePoint[] = [{ price, conf: 0, publishTime: T0 }];
    for (let h = 0; h < N; h++) {
      price *= 1 + ret[f]![h]! / 100;
      pts.push({ price, conf: 0, publishTime: T0 + (h + 1) * H });
    }
    series[PYTH_FEEDS[f].toLowerCase()] = pts;
  }
  return series;
}

const target = { symbol: "Crypto.ETH/USD" as const, direction: "down" as const, thresholdPct: 0.15, start: new Date((T0 + (N + 5) * H) * 1000).toISOString(), minutes: 60 };

describe("chain builder", () => {
  it("finds the planted driver, with the right direction, and backs it with numbers", () => {
    const d = buildChainDraft(target, market(true), H, { maxDrivers: 1 });
    expect(d.spec.nodes.map((n) => n.id)).toEqual(["usdjpy_up", "eth_down"]);
    const l = d.links[0]!;
    expect(l.supported).toBe(true);
    expect(l.lift).toBeGreaterThan(0.3);
    expect(l.nParent).toBeGreaterThanOrEqual(5);
    // the driver's window ends exactly when the target's begins, and the deadline is the first window
    expect(d.spec.nodes[0]!.window.end).toBe(d.spec.nodes[1]!.window.start);
    expect(d.spec.commitDeadline).toBe(d.spec.nodes[0]!.window.start);
    expect(d.candidates[0]).toMatchObject({ symbol: "FX.USD/JPY", direction: "up" });
  });

  it("does not invent a strong link where there is none", () => {
    const d = buildChainDraft(target, market(false), H, { maxDrivers: 2 });
    expect(d.links.every((l) => l.lift < 0.25)).toBe(true);
    expect(d.links.some((l) => !l.supported) || d.links.length === 0 || d.notes.length > 0).toBe(true);
  });

  it("does not add weak links upstream of a real one", () => {
    const d = buildChainDraft(target, market(true), H, { maxDrivers: 3 });
    // usdjpy -> eth is real; nothing drives usdjpy, so the chain stops at two events
    expect(d.spec.nodes.map((n) => n.id)).toEqual(["usdjpy_up", "eth_down"]);
    expect(d.links.every((l) => l.supported)).toBe(true);
    expect(d.notes.join(" ")).toMatch(/Stopped at|could not|no driver/i);
  });

  it("refuses feeds we cannot resolve and odd windows", () => {
    expect(() => buildChainDraft({ ...target, symbol: "Crypto.DOGE/USD" }, market(), H)).toThrow(/not a feed we can resolve/);
    expect(() => buildChainDraft({ ...target, minutes: 45 }, market(), H)).toThrow(/30, 60, 120 or 240/);
  });
});

describe("market hours", () => {
  it("crypto is always open; FX and gold close at weekends", async () => {
    const { marketOpen } = await import("../src/index.js");
    const sat = Date.parse("2026-12-05T12:00:00Z");
    const wed = Date.parse("2026-12-09T19:00:00Z");
    expect(marketOpen("Crypto.BTC/USD", sat, sat + 3600_000)).toBe(true);
    expect(marketOpen("FX.USD/JPY", sat, sat + 3600_000)).toBe(false);
    expect(marketOpen("Metal.XAU/USD", wed, wed + 3600_000)).toBe(true);
    expect(marketOpen("FX.EUR/USD", Date.parse("2026-12-04T21:30:00Z"), Date.parse("2026-12-04T22:30:00Z"))).toBe(false); // Friday close
  });
});
