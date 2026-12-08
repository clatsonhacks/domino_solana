import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const STYLE: Record<string, string> = {
  crypto: "abstract trading floor, glowing coin, candlestick chart",
  economy: "central bank, gold bars, currency banknotes, financial district",
  politics: "government capitol building, press briefing, flags",
  sports: "stadium under floodlights, players mid-match, crowd",
};

/** The image model's prompt for a market, built from its title and events. */
export function imagePrompt(title: string, labels: string[], category: string) {
  const subject = [title, ...labels]
    .join(", ")
    .replace(/\(hourly\)|[→>%≥≤·/]|->|\d+(\.\d+)?/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
  return `${subject}. ${STYLE[category] ?? STYLE.crypto}. Cinematic editorial photograph, dark moody light, orange accent, no text, no logos`;
}

/** Same market, same picture. */
export function imageSeed(id: string) {
  let seed = 0;
  for (const c of id) seed = (seed * 31 + c.charCodeAt(0)) >>> 0;
  return seed % 1_000_000;
}

const safe = (id: string) => /^[A-Za-z0-9_-]{3,80}$/.test(id);

/**
 * Generates one picture per market with an image model (Pollinations) and keeps it on disk.
 * Its free tier draws one image every 45 s per IP, so pictures are made one at a time in the
 * background; with POLLINATIONS_API_KEY (a secret sk_ key from enter.pollinations.ai) there is no wait. Until a picture exists the web
 * app shows the category's stock one.
 */
export class MarketImages {
  private queue = new Map<string, string>();
  private running = false;
  private have = new Set<string>();

  constructor(
    private dir: string,
    private log?: (m: string) => void,
    private key = process.env.POLLINATIONS_API_KEY,
  ) {}

  private file(id: string) {
    return join(this.dir, `${id}.jpg`);
  }

  /** The API path of a market's picture; queues it for drawing if it isn't made yet. */
  pathFor(id: string, title: string, labels: string[], category: string) {
    if (!safe(id)) return undefined;
    if (!this.have.has(id)) {
      if (existsSync(this.file(id))) this.have.add(id);
      else if (!this.queue.has(id)) {
        this.queue.set(id, imagePrompt(title, labels, category));
        void this.run();
      }
    }
    return `/api/images/${id}.jpg`;
  }

  async read(id: string): Promise<Buffer | undefined> {
    if (!safe(id)) return undefined;
    try {
      return await readFile(this.file(id));
    } catch {
      return undefined;
    }
  }

  private async run() {
    if (this.running) return;
    this.running = true;
    try {
      await mkdir(this.dir, { recursive: true });
      while (this.queue.size) {
        const [id, prompt] = this.queue.entries().next().value as [string, string];
        const wait = await this.draw(id, prompt);
        if (wait === 0) this.queue.delete(id);
        await new Promise((r) => setTimeout(r, wait || (this.key ? 1_000 : 46_000)));
      }
    } finally {
      this.running = false;
    }
  }

  /** 0 when the picture is saved (or can't be made); otherwise how long to wait before trying again. */
  private async draw(id: string, prompt: string): Promise<number> {
    // With a secret key (sk_…) the keyed endpoint has no rate limit; without one, the free endpoint allows one picture every 45 s.
    const base = this.key ? "https://gen.pollinations.ai/image/" : "https://image.pollinations.ai/prompt/";
    const url = `${base}${encodeURIComponent(prompt)}?width=960&height=540&seed=${imageSeed(id)}&nologo=true`;
    try {
      const r = await fetch(url, { headers: this.key ? { Authorization: `Bearer ${this.key}` } : {}, signal: AbortSignal.timeout(120_000) });
      if (r.status === 402 || r.status === 429) return 50_000;
      const type = r.headers.get("content-type") ?? "";
      if (!r.ok || !type.startsWith("image/")) {
        this.log?.(`image ${id}: ${r.status} ${type}`);
        return r.status >= 500 ? 60_000 : 0;
      }
      const tmp = `${this.file(id)}.tmp`;
      await writeFile(tmp, Buffer.from(await r.arrayBuffer()));
      await rename(tmp, this.file(id));
      this.have.add(id);
      return 0;
    } catch (e) {
      this.log?.(`image ${id}: ${(e as Error).message}`);
      return 60_000;
    }
  }
}
