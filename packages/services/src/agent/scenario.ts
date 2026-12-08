/**
 * Scenario rules: "when these things have happened, buy / sell / alert". This is how the agent acts
 * on the chain idea: an earlier event settles (from the oracle), the market reprices the rest of the
 * chain, and the agent moves the user's position in a later event on their behalf.
 *
 * Conditions (all must hold):
 * - resolved: an event in the chain has settled a given way (from Pyth or the news oracle, via the topic log);
 * - odds: an event's probability has crossed a level (the market, opened at the AI forecasters');
 * - news: the news oracle has captured a new article, after the rule was set, that mentions one of
 *   the given words (breaking or adverse news, from its 12 registered sources).
 *
 * Checking is pure (no I/O): the runner passes in the market view, prices and captures.
 */

export type Condition =
  | { type: "resolved"; node: string; happened: boolean }
  | { type: "odds"; event: Record<string, boolean>; mask: string; above?: number; below?: number }
  | { type: "news"; words: string[] };

export interface ScenarioMarket {
  /** Node ids in market order (bit i of a state = node i happened). */
  nodes: { id: string; label: string }[];
  resolvedMask: number;
  outcomeMask: number;
}

export interface NewsItem {
  sourceId: string;
  title: string;
  url: string;
  text: string;
  firstSeenAt: string;
}

export interface Check {
  /** Every condition holds now. */
  met: boolean;
  /** A condition can never hold any more (an event settled the other way): retire the rule. */
  impossible: boolean;
  /** One line per condition, for the user and the topic log. */
  why: string[];
  /** The article that satisfied a news condition, if any. */
  news?: NewsItem;
}

const pct = (p: number) => `${(p * 100).toFixed(1)}%`;

/** True when `text` mentions `word` as a whole word (case-insensitive; multi-word phrases allowed). */
export function mentions(text: string, word: string): boolean {
  const w = word.trim().toLowerCase();
  if (!w) return false;
  const esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(^|[^a-z0-9])${esc}([^a-z0-9]|$)`, "i").test(text);
}

/**
 * True when `text` is about `word` (a topic word like "sol" or "crypto"). Short words (4 letters or fewer) must stand
 * alone, plurals allowed, so "sol" does not match "soldiers" nor "eur" "Europe"; longer ones also match as a prefix,
 * so "crypto" still matches "cryptocurrency".
 */
export function aboutTopic(text: string, word: string): boolean {
  const w = word.trim();
  if (!w) return false;
  const esc = w.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(w.length <= 4 ? `\\b${esc}(?:e?s)?\\b` : `\\b${esc}`, "i").test(text);
}

export function checkConditions(
  when: Condition[],
  market: ScenarioMarket,
  /** Probability (0..1) of an event mask, already read from the market. */
  priceOf: (mask: string) => number,
  /** News captured since the rule was set, newest first. */
  news: NewsItem[],
): Check {
  const why: string[] = [];
  let met = true;
  let impossible = false;
  let hit: NewsItem | undefined;
  for (const c of when) {
    if (c.type === "resolved") {
      const i = market.nodes.findIndex((n) => n.id === c.node);
      const label = market.nodes[i]?.label ?? c.node;
      const settled = i >= 0 && ((market.resolvedMask >> i) & 1) === 1;
      const outcome = settled && ((market.outcomeMask >> i) & 1) === 1;
      if (!settled) {
        met = false;
        why.push(`waiting: ${label} has not settled`);
      } else if (outcome !== c.happened) {
        met = false;
        impossible = true;
        why.push(`${label} settled ${outcome ? "YES" : "NO"}, so this scenario cannot happen`);
      } else why.push(`${label} settled ${outcome ? "YES" : "NO"}`);
    } else if (c.type === "odds") {
      const p = priceOf(c.mask);
      const names = Object.entries(c.event)
        .map(([id, h]) => `${market.nodes.find((n) => n.id === id)?.label ?? id}${h ? "" : " (no)"}`)
        .join(" and ");
      const ok = (c.above === undefined || p >= c.above) && (c.below === undefined || p <= c.below);
      if (!ok) met = false;
      const bound = [c.above !== undefined ? `≥ ${pct(c.above)}` : "", c.below !== undefined ? `≤ ${pct(c.below)}` : ""].filter(Boolean).join(" and ");
      why.push(`${ok ? "" : "waiting: "}${names} at ${pct(p)} (needs ${bound})`);
    } else {
      const item = news.find((n) => c.words.some((w) => mentions(`${n.title}\n${n.text}`, w)));
      if (!item) {
        met = false;
        why.push(`waiting: no new article mentions ${c.words.map((w) => `"${w}"`).join(" or ")}`);
      } else {
        hit = item;
        why.push(`news: "${item.title}" (${item.sourceId})`);
      }
    }
  }
  return { met: met && !impossible, impossible, why, news: hit };
}
