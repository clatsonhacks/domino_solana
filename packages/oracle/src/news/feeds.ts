import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Register } from "./register.js";
import { decodeEntities, htmlToText, sha256Hex } from "./text.js";
import type { Capture, PollRecord, SourceEntry } from "./types.js";

/**
 * CAPTURE. The oracle polls every registered source's public feed and keeps each item it sees,
 * with the time this exact text was first and last seen. Feeds only show their latest items, so
 * polling must be continuous for the whole event window: the poll log is what lets a NO be earned
 * from the absence of a report (and refuses it when there were gaps).
 */
export const USER_AGENT = "DominoOracle/1.0 (+testnet prediction-market resolver; reads public RSS feeds)";

export interface FeedItem {
  url: string;
  title: string;
  publishedAt: string;
  text: string;
}

const tag = (xml: string, name: string) => {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, "i"));
  return m ? m[1]! : "";
};

export function parseFeed(xml: string): FeedItem[] {
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? [];
  const out: FeedItem[] = [];
  for (const it of items) {
    const title = htmlToText(tag(it, "title"));
    let url = decodeEntities(tag(it, "link").replace(/<!\[CDATA\[|\]\]>/g, "").trim());
    if (!url) url = it.match(/<link[^>]*href="([^"]+)"/i)?.[1] ?? "";
    const date = tag(it, "pubDate") || tag(it, "dc:date") || tag(it, "published") || tag(it, "updated");
    const t = Date.parse(htmlToText(date));
    const body = [tag(it, "description"), tag(it, "content:encoded"), tag(it, "summary"), tag(it, "content")].map(htmlToText).filter(Boolean);
    // keep the longer of description and full content, without repeating one inside the other
    const text = body.sort((a, b) => b.length - a.length).filter((x, i, all) => i === 0 || !all[0]!.includes(x)).join("\n");
    if (!title || !url || !Number.isFinite(t)) continue;
    out.push({ url, title, publishedAt: new Date(t).toISOString(), text: text.slice(0, 20_000) });
  }
  return out;
}

export interface StoreData {
  captures: Record<string, Capture>;
  polls: PollRecord[];
}

/** Captures and the poll log, kept in one JSON file. */
export class OracleStore {
  private data: StoreData | null = null;
  constructor(private readonly path: string) {}

  async load(): Promise<StoreData> {
    if (this.data) return this.data;
    try {
      this.data = JSON.parse(await readFile(this.path, "utf8")) as StoreData;
    } catch {
      this.data = { captures: {}, polls: [] };
    }
    return this.data;
  }
  async save(): Promise<void> {
    if (!this.data) return;
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify(this.data));
    await rename(tmp, this.path);
  }
  async captures(): Promise<Capture[]> {
    return Object.values((await this.load()).captures);
  }
  async polls(): Promise<PollRecord[]> {
    return (await this.load()).polls;
  }
}

export type Fetch = (url: string) => Promise<string>;

const curlFetch = (url: string) =>
  new Promise<string>((resolve, reject) => {
    execFile("curl", ["-sSL", "--max-time", "25", "--fail", "-A", USER_AGENT, url], { maxBuffer: 8 * 1024 * 1024 }, (err, out) => (err ? reject(new Error(`curl: ${err.message.split(/\r?\n/)[0]}`)) : resolve(out)));
  });

export const httpFetch: Fetch = async (url) => {
  try {
    const r = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/rss+xml, application/xml, text/xml" }, signal: AbortSignal.timeout(20_000), redirect: "follow" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.text();
  } catch (e) {
    // Some CDNs refuse Node's TLS client outright (connection reset); the system curl gets through.
    try {
      return await curlFetch(url);
    } catch {
      throw e;
    }
  }
};

/** Poll every feed of every source once; record what was seen. Returns the number of new captures. */
export async function pollSources(register: Register, store: OracleStore, opts: { fetch?: Fetch; now?: () => Date; sources?: SourceEntry[] } = {}): Promise<{ added: number; polled: number; failed: string[] }> {
  const get = opts.fetch ?? httpFetch;
  const now = (opts.now ?? (() => new Date()))().toISOString();
  const data = await store.load();
  let added = 0;
  const failed: string[] = [];
  for (const src of opts.sources ?? register.entries) {
    let items = 0;
    let error: string | undefined;
    for (const feed of src.feeds) {
      try {
        for (const it of parseFeed(await get(feed))) {
          items++;
          const id = sha256Hex(`${src.sourceId}\n${it.url}\n${it.title}\n${it.text}`);
          const prev = data.captures[id];
          if (prev) prev.lastSeenAt = now;
          else {
            data.captures[id] = { id, sourceId: src.sourceId, url: it.url, title: it.title, publishedAt: it.publishedAt, firstSeenAt: now, lastSeenAt: now, text: it.text };
            added++;
          }
        }
      } catch (e) {
        error = `${feed}: ${(e as Error).message}`;
      }
    }
    if (error && items === 0) failed.push(src.sourceId);
    data.polls.push({ sourceId: src.sourceId, at: now, ok: items > 0, items, ...(error ? { error } : {}) });
  }
  // keep the log bounded: two weeks of 10-minute polls per source
  const cutoff = Date.now() - 14 * 24 * 3600_000;
  data.polls = data.polls.filter((p) => Date.parse(p.at) >= cutoff);
  for (const [id, c] of Object.entries(data.captures)) if (Date.parse(c.lastSeenAt) < cutoff) delete data.captures[id];
  await store.save();
  return { added, polled: (opts.sources ?? register.entries).length, failed };
}

/** The largest gap between successful polls of a source inside [from, to], in minutes (Infinity if never polled). */
export function coverageGapMin(polls: readonly PollRecord[], sourceId: string, from: number, to: number): number {
  const ts = polls.filter((p) => p.sourceId === sourceId && p.ok).map((p) => Date.parse(p.at)).sort((a, b) => a - b);
  const before = ts.filter((t) => t <= from).pop();
  const inside = ts.filter((t) => t > from && t <= to);
  const after = ts.find((t) => t > to);
  const pts = [before ?? null, ...inside, after ?? null];
  if (pts[0] === null || pts[pts.length - 1] === null) return Infinity;
  let gap = 0;
  for (let i = 1; i < pts.length; i++) gap = Math.max(gap, (pts[i]! - pts[i - 1]!) / 60_000);
  return gap;
}
