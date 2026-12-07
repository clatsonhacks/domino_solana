import type { FetchLike } from "./pyth.js";

export interface KalshiClientOptions {
  baseUrl?: string;
  fetch?: FetchLike;
}

interface KalshiMarket {
  ticker: string;
  yes_bid?: number;
  yes_ask?: number;
  last_price?: number;
}

/**
 * Reads implied probabilities from Kalshi's public market data (no key needed for reads).
 * Prices are in cents (0-100); we return a probability in [0, 1].
 */
export class KalshiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: KalshiClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "https://api.elections.kalshi.com/trade-api/v2").replace(/\/$/, "");
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  }

  /** Implied YES probability: bid/ask midpoint, falling back to last trade. */
  async impliedProbability(ticker: string): Promise<number> {
    const res = await this.fetchImpl(`${this.baseUrl}/markets/${encodeURIComponent(ticker)}`);
    if (!res.ok) throw new Error(`Kalshi request failed for ${ticker}: HTTP ${res.status}`);
    const body = (await res.json()) as { market?: KalshiMarket };
    const m = body.market;
    if (!m) throw new Error(`Kalshi returned no market for ${ticker}`);
    if (typeof m.yes_bid === "number" && typeof m.yes_ask === "number" && m.yes_ask > 0) {
      return (m.yes_bid + m.yes_ask) / 200;
    }
    if (typeof m.last_price === "number") return m.last_price / 100;
    throw new Error(`Kalshi market ${ticker} has no usable price`);
  }
}
