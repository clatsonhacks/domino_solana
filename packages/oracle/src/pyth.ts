import { createHash } from "node:crypto";
import type { PricePoint } from "@domino/core";

export type FetchLike = (url: string, init?: { headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface PythClientOptions {
  baseUrl?: string;
  apiKey?: string;
  fetch?: FetchLike;
  /** Retries after HTTP 429 (default 4). */
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** A price print plus the signed update it came from, so anyone can re-check a resolution. */
export interface PythPrint extends PricePoint {
  feedId: string;
  /** sha256 of the signed update bytes returned by Hermes (stored as settlement evidence). */
  updateHash: string;
  /** The signed update payload (hex) for on-chain verification if needed. */
  updateData: string[];
}

interface HermesParsed {
  id: string;
  price: { price: string; conf: string; expo: number; publish_time: number };
}
interface HermesResponse {
  binary?: { encoding: string; data: string[] };
  parsed?: HermesParsed[];
}

/** Anything that serves Pyth prints: Hermes (`PythClient`) or the Pyth Pro MCP server (`PythMcpClient`). */
export interface PriceSource {
  latest(feedIds: string[]): Promise<PythPrint[]>;
  at(feedIds: string[], unixSec: number): Promise<PythPrint[]>;
  history(feedIds: string[], fromSec: number, toSec: number, stepSec: number): Promise<Record<string, PythPrint[]>>;
}

const strip0x = (id: string) => id.toLowerCase().replace(/^0x/, "");

/** Convert Pyth's fixed-point integer representation to a float. */
export function scalePrice(raw: string, expo: number): number {
  return Number(raw) * 10 ** expo;
}

export class PythClient implements PriceSource {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: FetchLike;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: PythClientOptions = {}) {
    this.maxRetries = opts.maxRetries ?? 4;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.baseUrl = (opts.baseUrl ?? "https://hermes.pyth.network").replace(/\/$/, "");
    // Hermes has required an API key since the Aug 26, 2026 Pyth Core upgrade, sent as a bearer token.
    this.headers = opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {};
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  }

  /** Latest prints for the given feeds. */
  async latest(feedIds: string[]): Promise<PythPrint[]> {
    return this.get(`/v2/updates/price/latest?${this.idsQuery(feedIds)}`, feedIds);
  }

  /** Prints at (the first publish time at or after) a unix timestamp in seconds. */
  async at(feedIds: string[], unixSec: number): Promise<PythPrint[]> {
    return this.get(`/v2/updates/price/${Math.floor(unixSec)}?${this.idsQuery(feedIds)}`, feedIds);
  }

  /**
   * Sampled history: one print per `stepSec` between `fromSec` and `toSec` for each feed.
   * Hermes has no candle endpoint, so this samples /v2/updates/price/{t}. Samples that fail
   * (e.g. market closed) are skipped rather than failing the whole series.
   */
  async history(
    feedIds: string[],
    fromSec: number,
    toSec: number,
    stepSec: number,
    concurrency = 2,
  ): Promise<Record<string, PythPrint[]>> {
    if (stepSec <= 0 || toSec <= fromSec) throw new Error("bad history range");
    const times: number[] = [];
    for (let t = fromSec; t <= toSec; t += stepSec) times.push(t);
    const out: Record<string, PythPrint[]> = Object.fromEntries(feedIds.map((id) => [`0x${strip0x(id)}`, []]));
    let next = 0;
    const worker = async () => {
      while (next < times.length) {
        const t = times[next++]!;
        try {
          for (const p of await this.at(feedIds, t)) out[p.feedId]!.push(p);
        } catch {
          // One closed market (e.g. FX or gold at the weekend) fails the whole batch: retry each
          // feed alone so only that feed loses the sample.
          if (feedIds.length > 1) {
            for (const id of feedIds) {
              try {
                for (const p of await this.at([id], t)) out[p.feedId]!.push(p);
              } catch {
                /* this feed has no print at t */
              }
            }
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, times.length) }, worker));
    for (const k of Object.keys(out)) {
      const seen = new Set<number>();
      out[k] = out[k]!.sort((a, b) => a.publishTime - b.publishTime).filter((p) => !seen.has(p.publishTime) && seen.add(p.publishTime));
    }
    return out;
  }

  private idsQuery(feedIds: string[]): string {
    if (feedIds.length === 0) throw new Error("no feed ids");
    return feedIds.map((id) => `ids[]=${strip0x(id)}`).join("&") + "&parsed=true&encoding=hex";
  }

  private async get(path: string, feedIds: string[]): Promise<PythPrint[]> {
    let res = await this.fetchImpl(this.baseUrl + path, { headers: this.headers });
    // Rate limited: wait as told (Retry-After, capped) and try again, instead of losing the sample.
    for (let attempt = 0; res.status === 429 && attempt < this.maxRetries; attempt++) {
      const ra = Number((res as { headers?: { get(n: string): string | null } }).headers?.get?.("retry-after"));
      const waitMs = Math.min(60_000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 2000 * 2 ** attempt);
      await this.sleep(waitMs + 200);
      res = await this.fetchImpl(this.baseUrl + path, { headers: this.headers });
    }
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? " (check PYTH_API_KEY)" : "";
      throw new Error(`Hermes request failed: HTTP ${res.status}${hint}`);
    }
    const body = (await res.json()) as HermesResponse;
    const updateData = body.binary?.data ?? [];
    const updateHash = createHash("sha256").update(updateData.join("")).digest("hex");
    const parsed = body.parsed ?? [];
    return feedIds.map((id) => {
      const p = parsed.find((x) => strip0x(x.id) === strip0x(id));
      if (!p) throw new Error(`Hermes returned no price for feed ${id}`);
      return {
        feedId: `0x${strip0x(id)}`,
        price: scalePrice(p.price.price, p.price.expo),
        conf: scalePrice(p.price.conf, p.price.expo),
        publishTime: p.price.publish_time,
        updateHash,
        updateData,
      };
    });
  }
}
