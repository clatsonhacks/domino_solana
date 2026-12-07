import { validateClaims } from "./claims.js";
import { coverageGapMin } from "./feeds.js";
import { assertIndependentReaders, buildReaderPrompt, PROMPT_VERSION, type ReaderModel } from "./readers.js";
import type { Register } from "./register.js";
import { applySourceRule, combineReadings } from "./rule.js";
import { normalizeForMatch, sha256Hex, stableJson } from "./text.js";
import type { AbsenceBasis, Capture, CaptureRef, NewsQuestion, PollRecord, ReadingRecord, RuleResult, SettlementRecord } from "./types.js";

/**
 * THE SETTLEMENT PROCEDURE: pick the captures about the question, let two independent readers
 * extract quoted claims, check them in code, apply the source rule to each reading, combine.
 * The result is ANSWER, NOT_YET, CONFLICT or CANNOT_BE_KNOWN, kept in a hashed SettlementRecord.
 * `replaySettlement` re-derives the decision from the record and the captured texts without
 * calling any model, so every decision can be audited.
 */
export const MAX_CAPTURES = 18;
/** After the window closes, wait this long (late reports) before a NO by absence. */
export const ABSENCE_GRACE_MIN = 30;
/** A source whose polls have a bigger gap than this cannot vouch for an absence. */
export const MAX_POLL_GAP_MIN = 120;

export function relevantCaptures(q: NewsQuestion, all: readonly Capture[], register: Register): Capture[] {
  const topics = q.topics.map(normalizeForMatch);
  const from = Date.parse(q.window.start);
  const to = Date.parse(q.giveUpAt);
  return all
    .filter((c) => {
      const t = Date.parse(c.publishedAt);
      const src = register.get(c.sourceId);
      return src && src.tier <= 2 && t >= from && t <= to;
    })
    .map((c) => {
      const body = normalizeForMatch(`${c.title} ${c.text}`);
      return { c, score: topics.filter((t) => body.includes(t)).length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || Date.parse(b.c.publishedAt) - Date.parse(a.c.publishedAt))
    .slice(0, MAX_CAPTURES)
    .map((x) => x.c);
}

function absence(q: NewsQuestion, polls: readonly PollRecord[], register: Register, now: Date): AbsenceBasis | null {
  const from = Date.parse(q.window.start);
  const to = Date.parse(q.window.end) + ABSENCE_GRACE_MIN * 60_000;
  if (now.getTime() < to) return null;
  const covered = (id: string) => coverageGapMin(polls, id, from, to) <= MAX_POLL_GAP_MIN;
  // every primary source must have been watched the whole time, and enough independent news outlets
  if (!q.primary.every(covered)) return null;
  const news = register.entries.filter((e) => e.tier === 2 && covered(e.sourceId));
  if (new Set(news.map((e) => e.ownerGroup)).size < Math.max(2, q.minIndependent)) return null;
  const sources = [...q.primary, ...news.map((e) => e.sourceId)];
  const n = polls.filter((p) => sources.includes(p.sourceId) && Date.parse(p.at) >= from && Date.parse(p.at) <= to).length;
  const gap = Math.max(...sources.map((s) => coverageGapMin(polls, s, from, to)));
  return { sources, from: q.window.start, to: new Date(to).toISOString(), polls: n, maxGapMin: Math.round(gap) };
}

/** NO by absence: only when nobody reported the event at all and the sources were watched the whole time. */
function withAbsence(q: NewsQuestion, r: RuleResult, readings: readonly ReadingRecord[], polls: readonly PollRecord[], register: Register, now: Date): RuleResult {
  if (!q.noByAbsence) return r;
  const quiet = r.kind === "NOT_YET" ? r.reason === "NO_EVIDENCE" || r.reason === "ONLY_LEADS" : r.kind === "CANNOT_BE_KNOWN";
  const anyYes = readings.some((x) => x.validation.accepted.some((c) => c.answer === "YES"));
  if (!quiet) return r;
  if (anyYes) return now.getTime() >= Date.parse(q.window.end) + ABSENCE_GRACE_MIN * 60_000 ? { kind: "CONFLICT", reason: "ABSENCE_CHALLENGED", answers: ["YES", "NO"], detail: "a registered source reported the event, but not enough to decide it: a person looks" } : r;
  const basis = absence(q, polls, register, now);
  if (!basis) return r;
  return {
    kind: "ANSWER",
    value: "NO",
    via: "ABSENCE",
    independentGroups: new Set(basis.sources.map((s) => register.get(s)?.ownerGroup)).size,
    oneSourceOnly: false,
    basis: [],
    notes: [`no registered source reported it between ${basis.from} and ${basis.to}`, `${basis.sources.length} sources watched, ${basis.polls} polls, largest gap ${basis.maxGapMin} min`],
    byAbsence: basis,
  };
}

const refOf = (c: Capture, register: Register): CaptureRef => ({ id: c.id, sourceId: c.sourceId, tier: register.get(c.sourceId)?.tier ?? 3, url: c.url, title: c.title, publishedAt: c.publishedAt, firstSeenAt: c.firstSeenAt, lastSeenAt: c.lastSeenAt });

export interface SettleInput {
  question: NewsQuestion;
  register: Register;
  captures: readonly Capture[];
  polls: readonly PollRecord[];
  readers: readonly ReaderModel[];
  now?: Date;
}

export async function settle(inp: SettleInput): Promise<SettlementRecord> {
  const { question: q, register } = inp;
  const now = inp.now ?? new Date();
  assertIndependentReaders(inp.readers);
  const caps = relevantCaptures(q, inp.captures, register);
  const byId = new Map(caps.map((c) => [c.id, c]));
  const readings: ReadingRecord[] = [];
  if (caps.length > 0 && now.getTime() >= Date.parse(q.window.start)) {
    const prompt = buildReaderPrompt(q, caps, now);
    const results = await Promise.all(
      inp.readers.map(async (r): Promise<ReadingRecord> => {
        try {
          const raw = await r.read(prompt);
          const validation = validateClaims(raw, q, byId, register, now);
          return { readerId: r.id, model: `${r.model} · ${PROMPT_VERSION}`, raw, validation, rule: applySourceRule(q, register, byId, validation.accepted, validation.leads, now), error: null };
        } catch (e) {
          return { readerId: r.id, model: r.model, raw: null, validation: { accepted: [], leads: [], rejected: [] }, rule: { kind: "NOT_YET", reason: "NO_EVIDENCE", detail: "the reader failed" }, error: (e as Error).message.slice(0, 300) };
        }
      }),
    );
    readings.push(...results);
  }
  const failed = readings.some((r) => r.error);
  let result: RuleResult = readings.length
    ? failed
      ? { kind: "NOT_YET", reason: "READERS_DISAGREE", detail: "a reader failed; try again" }
      : combineReadings(readings.map((r) => r.rule), now.getTime() >= Date.parse(q.giveUpAt))
    : applySourceRule(q, register, byId, [], [], now);
  if (!failed) result = withAbsence(q, result, readings, inp.polls, register, now);
  const body: Omit<SettlementRecord, "recordHash"> = { version: "domino-settlement/1", at: now.toISOString(), question: q, captures: caps.map((c) => refOf(c, register)), readings, result };
  return { ...body, recordHash: sha256Hex(stableJson(body)) };
}

/**
 * Re-derive a settlement from its record and the captured texts, with no model call.
 * Returns the recomputed result and whether it matches the stored one (and the hash is intact).
 */
export function replaySettlement(rec: SettlementRecord, texts: ReadonlyMap<string, Capture>, register: Register): { ok: boolean; hashOk: boolean; result: RuleResult } {
  const { recordHash, ...body } = rec;
  const hashOk = sha256Hex(stableJson(body)) === recordHash;
  const now = new Date(rec.at);
  const byId = new Map(rec.captures.map((c) => [c.id, texts.get(c.id)!]).filter(([, c]) => !!c) as [string, Capture][]);
  const rules = rec.readings.map((r) => {
    if (r.error) return null;
    const v = validateClaims(r.raw, rec.question, byId, register, now);
    return applySourceRule(rec.question, register, byId, v.accepted, v.leads, now);
  });
  let result: RuleResult;
  if (rec.readings.length === 0) result = applySourceRule(rec.question, register, byId, [], [], now);
  else if (rules.some((r) => r === null)) result = { kind: "NOT_YET", reason: "READERS_DISAGREE", detail: "a reader failed; try again" };
  else result = combineReadings(rules as RuleResult[], now.getTime() >= Date.parse(rec.question.giveUpAt));
  // an absence NO rests on the poll log, which is recorded in the result itself
  if (rec.result.kind === "ANSWER" && rec.result.via === "ABSENCE" && (result.kind === "NOT_YET" || result.kind === "CANNOT_BE_KNOWN")) result = rec.result;
  const same = stableJson(result) === stableJson(rec.result);
  return { ok: same && hashOk, hashOk, result };
}
