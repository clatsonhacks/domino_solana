import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MarketListing } from "../marketops.js";
import type { NewsItem } from "./scenario.js";

/**
 * The agent's ears. After each news poll it reads the new headlines, keeps the ones that touch an
 * open market or a price the operator can settle (BTC, ETH, SOL, gold, USD/JPY, EUR/USD), and asks
 * the model what each one means: which event it makes more or less likely, and a conditional
 * suggestion the user can approve ("if X happens, I suggest buying Y"). Suggestions are only
 * proposals: nothing trades until the user says yes in the agent window, inside the account limits.
 */

export interface Insight {
  id: string;
  at: string;
  headline: string;
  source: string;
  url: string;
  /** One sentence: why this headline matters. */
  take: string;
  market?: string;
  marketTitle?: string;
  event?: string;
  eventLabel?: string;
  /** true: the headline makes the event more likely; false: less likely. */
  side?: boolean;
  action: "buy" | "sell" | "watch" | "draft";
  /** What the agent proposes, as something the user can approve. */
  suggestion: string;
  /** The topic, for headlines with no market yet (e.g. "gold"). */
  topic?: string;
}

interface State {
  lastSeen: string;
  insights: Insight[];
}

/** Prices the operator can settle a new market on (draft_chain feeds), with the words that point to them. */
export const FEED_TOPICS: { topic: string; words: string[] }[] = [
  { topic: "bitcoin", words: ["bitcoin", "btc"] },
  { topic: "ether", words: ["ether", "ethereum", "eth"] },
  { topic: "solana", words: ["solana", "sol"] },
  { topic: "gold", words: ["gold", "bullion", "xau"] },
  { topic: "USD/JPY", words: ["yen", "jpy", "bank of japan", "boj"] },
  { topic: "EUR/USD", words: ["euro", "ecb", "eur"] },
  { topic: "rates", words: ["federal reserve", "fed ", "interest rate", "rate cut", "rate hike", "inflation", "cpi", "powell"] },
  { topic: "crypto", words: ["crypto", "stablecoin", "etf"] },
];

const STOP = new Set(["UTC", "Dec", "Jan", "The", "Will", "Does", "Before", "After", "Trump", "Down", "Up", "USD"]);

/** Words that tie a headline to an open market: names in its event labels (Arsenal, BTC, Bournemouth...). */
export function marketWords(markets: MarketListing[]): string[] {
  const out = new Set<string>();
  for (const m of markets) {
    if (m.view.status !== "open" || !m.chain) continue;
    for (const n of m.chain.nodes) {
      for (const w of n.label.match(/\b[A-Z][A-Za-z]{2,}\b|\b[A-Z]{3}\b/g) ?? []) if (!STOP.has(w)) out.add(w.toLowerCase());
      if (/tariff/i.test(n.label)) out.add("tariff");
    }
  }
  for (const [k, v] of [["btc", "bitcoin"], ["eth", "ether"], ["sol", "solana"], ["united", "man united"]] as const) if (out.has(k)) out.add(v);
  return [...out];
}

const mentions = (text: string, word: string) => new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}`, "i").test(text);

export function relevant(item: NewsItem, words: string[]): boolean {
  const text = `${item.title} ${item.text.slice(0, 600)}`;
  return words.some((w) => mentions(text, w)) || FEED_TOPICS.some((t) => t.words.some((w) => mentions(text, w.trim())));
}

type Llm = (system: string, user: string) => Promise<string | undefined>;

/** One JSON call to Groq on a small model (its own token budget), skipped when rate limited. */
export function groqJson(opts: { apiKey?: string; model?: string; fetch?: typeof globalThis.fetch } = {}): Llm {
  return async (system, user) => {
    const apiKey = opts.apiKey ?? process.env.GROQ_API_KEY;
    if (!apiKey) return undefined;
    const res = await (opts.fetch ?? globalThis.fetch)("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: opts.model ?? process.env.WATCHER_MODEL ?? "openai/gpt-oss-20b",
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        temperature: 0.2,
        max_completion_tokens: 1800,
        reasoning_effort: "low",
        response_format: { type: "json_object" },
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return body.choices?.[0]?.message?.content ?? undefined;
  };
}

const SYSTEM = `You are the Domino agent, listening to breaking news for your user, who trades prediction markets on
Solana. Each market is a chain of linked events; a share of an event pays 1 if it happens. For each headline that
really matters to an open market or to a readable price (BTC, ETH, SOL, gold, USD/JPY, EUR/USD), write one insight.
Be honest: a headline rarely settles an event by itself, so prefer conditional, approvable suggestions
("If X is confirmed by a second source, I suggest buying 3 shares of 'Y'"). For a price with no market yet, use
action "draft" and suggest the market to open. Skip headlines that do not matter. Reply with JSON only:
{"insights":[{"i":<headline number>,"take":"<one sentence: why it matters>","market":"<market address or null>",
"event":"<event id or null>","side":<true if it makes the event more likely, false if less, null>,
"action":"buy"|"sell"|"watch"|"draft","suggestion":"<one sentence the user can approve>","topic":"<feed topic or null>"}]}`;

export interface Watcher {
  insights(): Promise<Insight[]>;
  /** Read headlines first seen after the last check (or in the last `hours`), and write insights. */
  listen(opts?: { hours?: number }): Promise<{ read: number; relevant: number; added: Insight[] }>;
}

export function createWatcher(deps: {
  dataDir: string;
  markets: () => Promise<MarketListing[]>;
  news: () => Promise<NewsItem[]>;
  llm?: Llm;
  now?: () => Date;
  log?: (m: string) => void;
}): Watcher {
  const file = join(deps.dataDir, "agent-insights.json");
  const llm = deps.llm ?? groqJson();
  const now = deps.now ?? (() => new Date());
  let busy: Promise<{ read: number; relevant: number; added: Insight[] }> | null = null;

  const load = async (): Promise<State> => {
    try {
      return JSON.parse(await readFile(file, "utf8")) as State;
    } catch {
      return { lastSeen: new Date(now().getTime() - 6 * 3600_000).toISOString(), insights: [] };
    }
  };
  const save = async (s: State) => {
    await mkdir(deps.dataDir, { recursive: true });
    await writeFile(file, JSON.stringify(s, null, 1));
  };

  async function run(hours?: number) {
    const state = await load();
    const since = hours ? new Date(now().getTime() - hours * 3600_000).toISOString() : state.lastSeen;
    const all = await deps.news();
    const fresh = all.filter((n) => n.firstSeenAt > since);
    const markets = (await deps.markets()).filter((m) => m.view.status === "open" && m.chain);
    const words = marketWords(markets);
    const seenTitles = new Set(state.insights.map((x) => x.headline));
    const picked = [
      ...new Map(
        fresh
          .filter((n) => relevant(n, words) && !seenTitles.has(n.title))
          .sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt))
          .map((n) => [n.title, n]),
      ).values(),
    ].slice(0, 6);
    const latest = all.reduce((m, n) => (n.firstSeenAt > m ? n.firstSeenAt : m), state.lastSeen);
    if (picked.length === 0) {
      await save({ ...state, lastSeen: latest });
      return { read: fresh.length, relevant: 0, added: [] };
    }
    const marketText = markets
      .map((m) => `- ${m.address} "${m.chain!.title}" (${m.currency ?? "USDC"}): ${m.chain!.nodes.map((n, i) => `${n.id} "${n.label}" ${(Number(m.view.nodePrices[i] ?? 0n) / 1e16).toFixed(0)}%`).join(" -> ")}`)
      .join("\n");
    const headlineText = picked.map((n, i) => `${i + 1}. [${n.sourceId}] ${n.title} — ${n.text.replace(/\s+/g, " ").slice(0, 280)}`).join("\n");
    const raw = await llm(SYSTEM, `Open markets:\n${marketText}\n\nHeadlines:\n${headlineText}`).catch(() => undefined);
    if (!raw) return { read: fresh.length, relevant: picked.length, added: [] }; // try again next time (lastSeen unchanged)
    let parsed: { insights?: unknown[] } = {};
    try {
      parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    } catch {
      /* nothing usable */
    }
    const added: Insight[] = [];
    for (const x of (parsed.insights ?? []) as Record<string, unknown>[]) {
      const n = picked[Number(x.i) - 1];
      const take = typeof x.take === "string" ? x.take.trim() : "";
      const suggestion = typeof x.suggestion === "string" ? x.suggestion.trim() : "";
      const action = ["buy", "sell", "watch", "draft"].includes(String(x.action)) ? (x.action as Insight["action"]) : "watch";
      if (!n || !take || !suggestion) continue;
      const m = typeof x.market === "string" ? markets.find((k) => k.address.toLowerCase() === (x.market as string).toLowerCase()) : undefined;
      const node = m && typeof x.event === "string" ? m.chain!.nodes.find((k) => k.id === x.event) : undefined;
      added.push({
        id: `${Date.parse(n.firstSeenAt).toString(36)}-${added.length}`,
        at: now().toISOString(),
        headline: n.title,
        source: n.sourceId,
        url: n.url,
        take: take.slice(0, 300),
        market: m?.address,
        marketTitle: m?.chain!.title,
        event: node?.id,
        eventLabel: node?.label,
        side: typeof x.side === "boolean" ? x.side : undefined,
        action: m || action === "draft" ? action : "watch",
        suggestion: suggestion.slice(0, 300),
        topic: typeof x.topic === "string" && x.topic !== "null" ? x.topic : undefined,
      });
    }
    await save({ lastSeen: latest, insights: [...added, ...state.insights].slice(0, 40) });
    if (added.length) deps.log?.(`agent listening: ${added.length} insight(s) from ${picked.length} relevant headline(s)`);
    return { read: fresh.length, relevant: picked.length, added };
  }

  return {
    async insights() {
      return (await load()).insights;
    },
    listen(opts = {}) {
      // one check at a time; a second caller shares the running one
      busy ??= run(opts.hours).finally(() => (busy = null));
      return busy;
    },
  };
}
