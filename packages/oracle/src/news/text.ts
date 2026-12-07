import { createHash } from "node:crypto";

/** Text helpers shared by capture, claim checks and the independence test. */

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** JSON with sorted keys, so a record hashes the same however it was built. */
export function stableJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
    .join(",")}}`;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", ndash: "–", mdash: "—", hellip: "…" };

export function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\/(p|div|li|h[1-6]|br)>|<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

/** For matching a quotation: one kind of quote mark, one kind of dash, single spaces, lower case. */
export function normalizeForMatch(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[‘’‚‛′`]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[‐‑‒–—―]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export const words = (s: string) => normalizeForMatch(s).replace(/[^a-z0-9' ]/g, " ").split(/\s+/).filter(Boolean);

/** 5-word shingles, for near-duplicate text (the same story republished). */
export function shingles(s: string, k = 5): Set<string> {
  const w = words(s);
  const out = new Set<string>();
  for (let i = 0; i + k <= w.length; i++) out.add(w.slice(i, i + k).join(" "));
  return out;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

const WIRES: [RegExp, string][] = [
  [/\(AP\)|\bAssociated Press\b/, "AP"],
  [/\bReuters\b/, "Reuters"],
  [/\(AFP\)|\bAgence France-Presse\b/, "AFP"],
  [/\bBloomberg News\b/, "Bloomberg"],
];

/** The wire service a story is credited to, if any. */
export function wireCredit(text: string): string | null {
  for (const [re, name] of WIRES) if (re.test(text)) return name;
  return null;
}

/** A statement about plans, threats or expectations, not an event that happened. */
export const HEDGE =
  /\b(may|might|could|would|plans? to|planning to|is expected to|are expected to|expected to|considering|considers|weighs|weighing|threaten(s|ed)? to|propos(es|ed|ing)|reportedly|is set to|are set to|poised to|intends? to|vows? to|will)\b/i;

/** Words that make a sentence say something did NOT happen. */
export const NEGATION = /\b(did not|didn't|has not|hasn't|have not|haven't|declined to|refused to|ruled out|no longer|scrapped|withdrew|called off|backed off)\b/i;
