import { createHash } from "node:crypto";
import { PYTH_FEEDS } from "@domino/core";
import type { PriceSource, PythPrint } from "./pyth.js";

/**
 * Pyth prices through the hosted Pyth Pro MCP server (https://mcp.pyth.network/mcp) instead of
 * Hermes. The free Pyth plan gives MCP access with a personal access token: prices are delayed
 * 15 minutes and limited to about 5 lookups a minute and 30 an hour. Domino only needs past
 * prices (window boundaries and recent history), so a delay is fine: the resolver waits it out.
 *
 * To fit the limits, `at` asks for every feed in one call, `history` uses one candlestick call
 * per feed instead of sampling, results are cached, and a client-side limiter queues requests.
 * Evidence: the sha256 of the server's raw response is recorded as the print's update hash.
 */

export interface PythMcpOptions {
  accessToken: string;
  url?: string;
  /** Map from Hermes feed id (0x…) to an MCP symbol. Defaults from PYTH_FEEDS (e.g. "Crypto.BTC/USD"). */
  symbols?: Record<string, string>;
  perMinute?: number;
  perHour?: number;
  fetch?: typeof globalThis.fetch;
  /** Injected clock/sleep for tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const norm = (id: string) => `0x${id.toLowerCase().replace(/^0x/, "")}`;
const RESOLUTIONS: [number, string][] = [
  [60, "1"],
  [300, "5"],
  [900, "15"],
  [1800, "30"],
  [3600, "60"],
  [7200, "120"],
  [14400, "240"],
  [21600, "360"],
  [43200, "720"],
  [86400, "D"],
];

/** Sliding-window limiter: at most `perMinute` calls in any 60 s and `perHour` in any hour. */
export class RateLimiter {
  private readonly calls: number[] = [];
  private chain: Promise<void> = Promise.resolve();
  constructor(
    private readonly perMinute: number,
    private readonly perHour: number,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  /** Resolves when a call may be made, and records it. Calls are served in order. */
  acquire(): Promise<void> {
    const next = this.chain.then(async () => {
      for (;;) {
        const t = this.now();
        while (this.calls.length && t - this.calls[0]! >= 3_600_000) this.calls.shift();
        const lastMin = this.calls.filter((c) => t - c < 60_000);
        let waitMs = 0;
        if (lastMin.length >= this.perMinute) waitMs = Math.max(waitMs, lastMin[0]! + 60_000 - t);
        if (this.calls.length >= this.perHour) waitMs = Math.max(waitMs, this.calls[0]! + 3_600_000 - t);
        if (waitMs <= 0) {
          this.calls.push(t);
          return;
        }
        await this.sleep(waitMs + 50);
      }
    });
    this.chain = next.catch(() => {});
    return next;
  }
}

interface McpPrice {
  symbol?: string;
  price_feed_id?: number;
  price?: number | string;
  exponent?: number;
  confidence?: number | string;
  display_price?: number | string;
  display_confidence?: number | string;
  timestamp?: number | string;
  feedUpdateTimestamp?: number | string;
  publish_time?: number | string;
}

/** Microseconds, milliseconds or seconds (or an ISO string) to unix seconds. */
function toSec(v: unknown, fallback: number): number {
  if (typeof v === "string" && /[-T:]/.test(v) && !/^\d+$/.test(v)) {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : fallback;
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  if (n > 1e14) return Math.floor(n / 1e6);
  if (n > 1e11) return Math.floor(n / 1e3);
  return Math.floor(n);
}

function num(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** Find the per-feed price objects wherever the server nests them. */
function findPriceRows(body: unknown): McpPrice[] {
  const out: McpPrice[] = [];
  const walk = (x: unknown, depth: number) => {
    if (depth > 5 || x === null || typeof x !== "object") return;
    if (Array.isArray(x)) return x.forEach((y) => walk(y, depth + 1));
    const o = x as Record<string, unknown>;
    if ("display_price" in o || ("price" in o && ("exponent" in o || "symbol" in o || "price_feed_id" in o))) {
      out.push(o as McpPrice);
      return;
    }
    for (const v of Object.values(o)) walk(v, depth + 1);
  };
  walk(body, 0);
  return out;
}

function priceOf(r: McpPrice): number | undefined {
  const d = num(r.display_price);
  if (d !== undefined) return d;
  const p = num(r.price);
  const e = num(r.exponent);
  return p !== undefined ? (e !== undefined ? p * 10 ** e : p) : undefined;
}

function confOf(r: McpPrice): number {
  const d = num(r.display_confidence);
  if (d !== undefined) return d;
  const c = num(r.confidence);
  const e = num(r.exponent);
  return c !== undefined ? (e !== undefined ? c * 10 ** e : c) : 0;
}

/** Candles as arrays ({t,o,h,l,c}) or objects ({time|timestamp, close}). Returns [startSec, close]. */
function findCandles(body: unknown): [number, number][] {
  const o = (body ?? {}) as Record<string, unknown>;
  const src = (o.candles ?? o.data ?? o.bars ?? o) as Record<string, unknown> | unknown[];
  if (!Array.isArray(src) && Array.isArray((src as Record<string, unknown>).t) && Array.isArray((src as Record<string, unknown>).c)) {
    const s = src as { t: unknown[]; c: unknown[] };
    return s.t.map((t, i) => [toSec(t, 0), num(s.c[i]) ?? NaN] as [number, number]).filter(([t, c]) => t > 0 && Number.isFinite(c));
  }
  if (Array.isArray(src)) {
    return src
      .map((b) => {
        const r = b as Record<string, unknown>;
        return [toSec(r.time ?? r.timestamp ?? r.t ?? r.start, 0), num(r.close ?? r.c) ?? NaN] as [number, number];
      })
      .filter(([t, c]) => t > 0 && Number.isFinite(c));
  }
  return [];
}

export class PythMcpClient implements PriceSource {
  private readonly url: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly symbols: Record<string, string>;
  private readonly limiter: RateLimiter;
  private session?: string;
  private nextId = 1;
  private readonly cache = new Map<string, unknown>();

  constructor(private readonly opts: PythMcpOptions) {
    if (!opts.accessToken) throw new Error("Pyth MCP needs an access token (PYTH_PRO_ACCESS_TOKEN)");
    this.url = opts.url ?? "https://mcp.pyth.network/mcp";
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.symbols = Object.fromEntries(
      Object.entries({ ...Object.fromEntries(Object.entries(PYTH_FEEDS).map(([sym, id]) => [id, sym])), ...opts.symbols }).map(([id, s]) => [norm(id), s]),
    );
    this.limiter = new RateLimiter(opts.perMinute ?? 5, opts.perHour ?? 30, opts.now, opts.sleep);
  }

  private symbol(feedId: string): string {
    const s = this.symbols[norm(feedId)];
    if (!s) throw new Error(`no Pyth MCP symbol for feed ${feedId} (set PYTH_MCP_SYMBOLS)`);
    return s;
  }

  private async rpc(method: string, params: unknown, retried = false): Promise<{ result: unknown; raw: string }> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${this.opts.accessToken}`,
    };
    if (this.session) headers["mcp-session-id"] = this.session;
    const res = await this.fetchImpl(this.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: this.nextId++, method, params }) });
    if ((res.status === 404 || res.status === 400) && this.session && !retried) {
      this.session = undefined; // session expired
      await this.init();
      return this.rpc(method, params, true);
    }
    if (!res.ok) throw new Error(`Pyth MCP HTTP ${res.status}`);
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.session = sid;
    const text = await res.text();
    // Streamable HTTP may answer as SSE: take the last `data:` line.
    const json = text.trimStart().startsWith("{") ? text : (text.split(/\r?\n/).filter((l) => l.startsWith("data:")).at(-1)?.slice(5) ?? "");
    const msg = JSON.parse(json) as { result?: unknown; error?: { message?: string } };
    if (msg.error) throw new Error(`Pyth MCP: ${msg.error.message ?? "error"}`);
    return { result: msg.result, raw: json };
  }

  private async init(): Promise<void> {
    if (this.session) return;
    await this.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "domino", version: "0.1" } });
    try {
      await this.rpc("notifications/initialized", {});
    } catch {
      /* notification: no response body expected */
    }
  }

  /** Call a tool; returns its JSON payload and the sha256 of the raw response. Rate limited and cached. */
  private async tool(name: string, args: Record<string, unknown>): Promise<{ body: unknown; hash: string }> {
    const key = `${name}:${JSON.stringify(args)}`;
    const hit = this.cache.get(key) as { body: unknown; hash: string } | undefined;
    if (hit) return hit;
    await this.init();
    await this.limiter.acquire();
    const { result, raw } = await this.rpc("tools/call", { name, arguments: { ...args, context: "oracle lookups for a forecasting network" } });
    const r = result as { content?: { type: string; text?: string }[]; isError?: boolean; structuredContent?: unknown };
    const text = r.content?.find((c) => c.type === "text")?.text ?? "";
    if (r.isError) throw new Error(`Pyth MCP ${name}: ${text.slice(0, 300)}`);
    let body: unknown = r.structuredContent;
    if (body === undefined) {
      try {
        body = JSON.parse(text);
      } catch {
        throw new Error(`Pyth MCP ${name}: unexpected response ${text.slice(0, 200)}`);
      }
    }
    const out = { body, hash: createHash("sha256").update(raw).digest("hex") };
    if (name !== "get_latest_price") this.cache.set(key, out);
    return out;
  }

  private toPrints(feedIds: string[], body: unknown, hash: string, fallbackSec: number): PythPrint[] {
    const rows = findPriceRows(body);
    return feedIds.map((id) => {
      const sym = this.symbol(id);
      const bare = sym.split(".").slice(1).join(".") || sym;
      const row =
        rows.find((r) => r.symbol === sym || r.symbol === bare) ?? (rows.length === 1 && feedIds.length === 1 ? rows[0] : undefined);
      const price = row ? priceOf(row) : undefined;
      if (!row || price === undefined) throw new Error(`Pyth MCP returned no price for ${sym}`);
      return {
        feedId: norm(id),
        price,
        conf: confOf(row),
        publishTime: toSec(row.feedUpdateTimestamp ?? row.timestamp ?? row.publish_time, fallbackSec),
        updateHash: hash,
        updateData: [],
      };
    });
  }

  async latest(feedIds: string[]): Promise<PythPrint[]> {
    const { body, hash } = await this.tool("get_latest_price", { symbols: feedIds.map((id) => this.symbol(id)) });
    return this.toPrints(feedIds, body, hash, Math.floor((this.opts.now ?? Date.now)() / 1000));
  }

  async at(feedIds: string[], unixSec: number): Promise<PythPrint[]> {
    const t = Math.floor(unixSec);
    const { body, hash } = await this.tool("get_historical_price", { symbols: feedIds.map((id) => this.symbol(id)), timestamp: t });
    return this.toPrints(feedIds, body, hash, t);
  }

  /** One candlestick call per feed (close of each bar, stamped at the bar's end). */
  async history(feedIds: string[], fromSec: number, toSec: number, stepSec: number): Promise<Record<string, PythPrint[]>> {
    if (stepSec <= 0 || toSec <= fromSec) throw new Error("bad history range");
    const [resSec, resolution] = RESOLUTIONS.find(([s]) => s >= stepSec && (toSec - fromSec) / s <= 500) ?? RESOLUTIONS.at(-1)!;
    const out: Record<string, PythPrint[]> = {};
    for (const id of feedIds) {
      let res: { body: unknown; hash: string };
      try {
        res = await this.tool("get_candlestick_data", {
        symbol: this.symbol(id),
        resolution,
        from: Math.floor(fromSec),
        to: Math.floor(toSec),
        });
      } catch {
        out[norm(id)] = [];
        continue;
      }
      const { body, hash } = res;
      out[norm(id)] = findCandles(body)
        .map(([start, close]) => ({ feedId: norm(id), price: close, conf: 0, publishTime: start + resSec, updateHash: hash, updateData: [] }))
        .filter((p) => p.publishTime <= toSec)
        .sort((a, b) => a.publishTime - b.publishTime);
    }
    return out;
  }
}

/**
 * Hermes for point lookups (`latest`, `at`: real-time, signed updates, used to resolve events) and
 * the Pyth MCP server for `history` (one candlestick call per feed instead of hundreds of sampled
 * Hermes requests, which hit Hermes rate limits). Both use the same Pyth Pro key.
 */
export class HybridPriceSource implements PriceSource {
  constructor(
    private readonly points: PriceSource,
    private readonly candles: PriceSource,
  ) {}

  latest(feedIds: string[]) {
    return this.points.latest(feedIds);
  }

  at(feedIds: string[], unixSec: number) {
    return this.points.at(feedIds, unixSec);
  }

  async history(feedIds: string[], fromSec: number, toSec: number, stepSec: number) {
    try {
      return await this.candles.history(feedIds, fromSec, toSec, stepSec);
    } catch {
      return this.points.history(feedIds, fromSec, toSec, stepSec);
    }
  }
}
