import type { Register } from "./register.js";
import { HEDGE, NEGATION, normalizeForMatch } from "./text.js";
import type { Capture, LeadClaim, NewsQuestion, Rejected, ValidClaim, Validation } from "./types.js";

/**
 * CLAIMS. A reader (a model) returns claims: "capture X says answer A, in these exact words".
 * It never returns "the answer". Everything below is code that accepts a claim or refuses it
 * with a reason; only accepted claims reach the source rule. Refusals are kept in the record.
 */
const MAX_CLAIMS = 40;

export function validateClaims(raw: unknown, q: NewsQuestion, captures: ReadonlyMap<string, Capture>, register: Register, now: Date): Validation {
  const out: Validation = { accepted: [], leads: [], rejected: [] };
  const list = raw && typeof raw === "object" && Array.isArray((raw as { claims?: unknown }).claims) ? ((raw as { claims: unknown[] }).claims) : null;
  if (!list) {
    out.rejected.push({ claim: raw, reason: "BAD_SHAPE" });
    return out;
  }
  const deadlinePassed = now.getTime() >= Date.parse(q.window.end);
  const mention = q.mustMention.map((m) => normalizeForMatch(m));
  for (const c of list.slice(0, MAX_CLAIMS)) {
    const reject = (reason: Rejected["reason"]) => out.rejected.push({ claim: c, reason });
    if (!c || typeof c !== "object") {
      reject("BAD_SHAPE");
      continue;
    }
    const { captureId, answer, quote } = c as Record<string, unknown>;
    if (typeof captureId !== "string" || (answer !== "YES" && answer !== "NO") || typeof quote !== "string") {
      reject("BAD_SHAPE");
      continue;
    }
    const cap = captures.get(captureId);
    if (!cap) {
      reject("UNKNOWN_CAPTURE");
      continue;
    }
    const src = register.get(cap.sourceId);
    if (!src || src.tier === 3) {
      reject("UNKNOWN_SOURCE");
      continue;
    }
    const nq = normalizeForMatch(quote);
    if (nq.length < 20) {
      reject("QUOTE_TOO_SHORT");
      continue;
    }
    if (nq.length > 600) {
      reject("QUOTE_TOO_LONG");
      continue;
    }
    if (/\.\.\.|…|\[\.\.\.\]/.test(quote)) {
      reject("QUOTE_ELLIPSIS");
      continue;
    }
    // The quotation must be in the captured text, word for word. A made-up quote dies here.
    if (!normalizeForMatch(`${cap.title}\n${cap.text}`).includes(nq)) {
      reject("QUOTE_NOT_FOUND");
      continue;
    }
    if (mention.length && !mention.some((m) => nq.includes(m))) {
      reject("NOT_ABOUT_THE_SUBJECT");
      continue;
    }
    const base = { captureId, answer, quote, sourceId: src.sourceId } as const;
    if (answer === "YES") {
      const pub = Date.parse(cap.publishedAt);
      // a report from before the window is about something else; one after the window closed can still report an event in it
      if (!(pub >= Date.parse(q.window.start)) || pub > Date.parse(q.giveUpAt)) {
        reject("EVENT_OUTSIDE_WINDOW");
        continue;
      }
      const hedge = nq.match(HEDGE);
      if (hedge) {
        out.leads.push({ ...base, why: `hedged: "${hedge[0]}"` } satisfies LeadClaim);
        continue;
      }
      out.accepted.push({ ...base, tier: src.tier } satisfies ValidClaim);
    } else {
      // "has not happened yet" is not NO while there is still time for it to happen
      if (!deadlinePassed) {
        reject("NO_BEFORE_DEADLINE");
        continue;
      }
      if (!NEGATION.test(nq)) {
        reject("NO_WITHOUT_NEGATION");
        continue;
      }
      out.accepted.push({ ...base, tier: src.tier });
    }
  }
  if (list.length > MAX_CLAIMS) out.rejected.push({ claim: `${list.length - MAX_CLAIMS} more`, reason: "BAD_SHAPE" });
  return out;
}
