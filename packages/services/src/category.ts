import type { ChainSpec } from "@domino/core";

/** What a chain is about, for browsing markets. Decided by the event that starts the chain. */
export type Category = "sports" | "politics" | "economy" | "crypto";

const SPORTS = /\b(match|matches|league|cup|club|player|coach|manager|goal|goals|win|wins|beat|beats|draw|derby|season|title|tournament|final|playoff|nba|nfl|nhl|mlb|fifa|uefa|premier league|champions league|la liga|serie a|bundesliga|grand prix|f1|formula 1|cricket|tennis|golf|olympic|retire|retires|injury|transfer|arsenal|chelsea|liverpool|madrid|barcelona|manchester|lakers|celtics|warriors)\b/i;
const POLITICS = /\b(election|elected|vote|votes|president|presidential|trump|congress|senate|house|parliament|minister|government|governor|tariff|tariffs|executive order|sanction|sanctions|treaty|ceasefire|white house|supreme court|bill|law)\b/i;
const ECONOMY = /\b(fed|federal reserve|fomc|rate|rates|inflation|cpi|jobs|payrolls|unemployment|gdp|recession|yield|treasury|dollar|usd|jpy|eur|gold|oil|xau|stocks|s&p)\b/i;

export function categoryOf(spec: Pick<ChainSpec, "title" | "nodes">): Category {
  const root = spec.nodes.find((n) => n.parent === null) ?? spec.nodes[0]!;
  const rootText = [root.label, root.source.kind === "judgment" ? root.source.question : ""].join(" ");
  if (root.source.kind === "pyth_move") return root.source.symbol.startsWith("Crypto.") ? "crypto" : "economy";
  if (SPORTS.test(rootText)) return "sports";
  if (POLITICS.test(rootText)) return "politics";
  if (ECONOMY.test(rootText)) return "economy";
  const all = [spec.title, ...spec.nodes.map((n) => n.label)].join(" ");
  if (SPORTS.test(all)) return "sports";
  if (POLITICS.test(all)) return "politics";
  return "economy";
}
