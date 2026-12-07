import type { FetchLike } from "./pyth.js";

/**
 * BLS public data API (v2). Series strings in chain specs look like
 * "BLS CUUR0000SA0 YoY 2026-11": series id, transform (YoY | MoM | level), optional period.
 * YoY/MoM are computed from index levels and rounded to one decimal, as BLS reports headlines.
 */
export interface BlsSeriesRef {
  seriesId: string;
  transform: "YoY" | "MoM" | "level";
  /** "YYYY-MM"; when omitted the latest published period is used. */
  period?: string;
}

export function parseBlsSeries(series: string): BlsSeriesRef {
  const m = /^BLS\s+([A-Z0-9]+)\s+(YoY|MoM|level)(?:\s+(\d{4}-\d{2}))?$/.exec(series.trim());
  if (!m) throw new Error(`not a BLS series reference: "${series}" (expected "BLS <id> <YoY|MoM|level> [YYYY-MM]")`);
  return { seriesId: m[1]!, transform: m[2] as BlsSeriesRef["transform"], period: m[3] };
}

interface BlsPoint {
  year: string;
  period: string; // "M01".."M12", "M13" = annual average
  value: string;
}

export interface BlsValue {
  value: number;
  period: string;
  /** Index levels used, for the evidence trail. */
  inputs: { period: string; level: number }[];
}

/**
 * Percent change rounded to one decimal, half away from zero, in exact integer arithmetic on
 * the published 3-decimal index levels (floating point mis-rounds exact .x5 ties, e.g. 2.95%).
 */
export function pctOneDecimal(level: number, prev: number): number {
  const L = BigInt(Math.round(level * 1000));
  const P = BigInt(Math.round(prev * 1000));
  const n = (L - P) * 1000n; // percent * 10 = n / P
  const abs = n < 0n ? -n : n;
  const r = (2n * abs + P) / (2n * P);
  return Number(n < 0n ? -r : r) / 10;
}

const key = (year: number, month: number) => `${year}-${String(month).padStart(2, "0")}`;

export class BlsClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly apiKey?: string;

  constructor(opts: { baseUrl?: string; fetch?: FetchLike; apiKey?: string } = {}) {
    this.baseUrl = (opts.baseUrl ?? "https://api.bls.gov/publicAPI/v2").replace(/\/$/, "");
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.apiKey = opts.apiKey;
  }

  /** Returns undefined when the requested period has not been published yet. */
  async value(ref: BlsSeriesRef): Promise<BlsValue | undefined> {
    const url = `${this.baseUrl}/timeseries/data/${ref.seriesId}${this.apiKey ? `?registrationkey=${this.apiKey}` : ""}`;
    const res = await this.fetchImpl(url);
    if (!res.ok) throw new Error(`BLS request failed: HTTP ${res.status}`);
    const body = (await res.json()) as { status?: string; Results?: { series?: { data?: BlsPoint[] }[] } };
    // BLS reports throttling (e.g. the daily request limit) in `status`, not the HTTP code.
    if (body.status !== undefined && body.status !== "REQUEST_SUCCEEDED") throw new Error(`BLS request not served: ${body.status}`);
    const data = body.Results?.series?.[0]?.data ?? [];
    const levels = new Map<string, number>();
    for (const d of data) {
      const m = /^M(\d{2})$/.exec(d.period);
      if (!m || m[1] === "13") continue;
      const v = Number(d.value);
      if (Number.isFinite(v)) levels.set(key(Number(d.year), Number(m[1])), v);
    }
    if (levels.size === 0) return undefined;
    const period = ref.period ?? [...levels.keys()].sort().at(-1)!;
    const level = levels.get(period);
    if (level === undefined) return undefined;
    const [y, mo] = period.split("-").map(Number) as [number, number];
    if (ref.transform === "level") return { value: level, period, inputs: [{ period, level }] };
    const prevKey = ref.transform === "YoY" ? key(y - 1, mo) : mo === 1 ? key(y - 1, 12) : key(y, mo - 1);
    const prev = levels.get(prevKey);
    if (prev === undefined) throw new Error(`BLS ${ref.seriesId}: missing ${prevKey} to compute ${ref.transform}`);
    const value = pctOneDecimal(level, prev);
    return { value, period, inputs: [{ period: prevKey, level: prev }, { period, level }] };
  }
}
