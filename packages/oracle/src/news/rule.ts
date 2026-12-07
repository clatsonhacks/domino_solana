import type { Register } from "./register.js";
import { jaccard, normalizeForMatch, shingles, wireCredit } from "./text.js";
import type { Answer, Basis, Capture, LeadClaim, NewsQuestion, RuleResult, SourceEntry, ValidClaim } from "./types.js";

/**
 * THE SOURCE RULE, IN CODE.
 *  - tier 1 (the body that makes the fact) decides alone if the question names it as primary AND its
 *    page has stood unchanged for the correction window;
 *  - tier 2 (news) decides only together: at least max(2, minIndependent) INDEPENDENT groups;
 *  - tier 3 never decides;
 *  - credible sources backing two answers: CONFLICT. A wrong ANSWER is the one outcome that must not
 *    happen; NOT_YET and CONFLICT are good answers.
 * Independence is checked, not assumed: the same owner, near-identical text, the same wire credit,
 * or one source citing the other make ONE witness.
 */

interface Supporter {
  claim: ValidClaim;
  entry: SourceEntry;
  cap: Capture;
}

export function independenceGroups(sup: readonly { entry: SourceEntry; cap: Capture }[]): number[] {
  const n = sup.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => (parent[x] === x ? x : (parent[x] = find(parent[x]!)));
  const union = (a: number, b: number) => {
    parent[find(a)] = find(b);
  };
  const sh = sup.map((s) => shingles(`${s.cap.title} ${s.cap.text}`));
  const wire = sup.map((s) => wireCredit(s.cap.text));
  const text = sup.map((s) => normalizeForMatch(s.cap.text));
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      const a = sup[i]!;
      const b = sup[j]!;
      if (a.entry.ownerGroup.toLowerCase() === b.entry.ownerGroup.toLowerCase()) union(i, j);
      else if (jaccard(sh[i]!, sh[j]!) >= 0.5) union(i, j); // the same story, republished
      else if (wire[i] && wire[i] === wire[j]) union(i, j); // both credited to the same wire
      else if (text[i]!.includes(normalizeForMatch(b.entry.name)) || text[j]!.includes(normalizeForMatch(a.entry.name))) union(i, j); // one cites the other
    }
  const ids = new Map<number, number>();
  return sup.map((_, i) => {
    const r = find(i);
    if (!ids.has(r)) ids.set(r, ids.size);
    return ids.get(r)!;
  });
}

export function applySourceRule(q: NewsQuestion, register: Register, captures: ReadonlyMap<string, Capture>, claims: readonly ValidClaim[], leads: readonly LeadClaim[], now: Date): RuleResult {
  const giveUp = Date.parse(q.giveUpAt);
  const notYet = (reason: Extract<RuleResult, { kind: "NOT_YET" }>["reason"], detail: string): RuleResult =>
    now.getTime() >= giveUp ? { kind: "CANNOT_BE_KNOWN", detail: `${reason}: ${detail}` } : { kind: "NOT_YET", reason, detail };
  if (now.getTime() < Date.parse(q.window.start)) return { kind: "NOT_YET", reason: "NOT_ANSWERABLE_YET", detail: `the event window opens at ${q.window.start}` };

  const sup: Supporter[] = [];
  for (const claim of claims) {
    const cap = captures.get(claim.captureId);
    const entry = register.get(claim.sourceId);
    if (!cap || !entry || entry.tier === 3) continue;
    sup.push({ claim, entry, cap });
  }
  if (sup.length === 0) return leads.length ? notYet("ONLY_LEADS", `${leads.length} hedged statements, none counted`) : notYet("NO_EVIDENCE", "no accepted claim from a registered source");

  const groups = independenceGroups(sup.map((s) => ({ entry: s.entry, cap: s.cap })));
  const answers = [...new Set(sup.map((s) => s.claim.answer))];
  const windowMs = q.correctionWindowMin * 60_000;
  const stood = (c: Capture) => Date.parse(c.lastSeenAt) - Date.parse(c.firstSeenAt) >= windowMs;
  const need = Math.max(2, q.minIndependent);

  const verdict = (a: Answer) => {
    const mine = sup.map((s, i) => ({ s, g: groups[i]! })).filter((x) => x.s.claim.answer === a);
    const primary = mine.filter((x) => x.s.entry.tier === 1 && q.primary.includes(x.s.entry.sourceId));
    if (primary.some((x) => stood(x.s.cap))) return { ok: true, via: "PRIMARY" as const, waiting: false, groups: new Set(mine.map((x) => x.g)).size, why: "the primary source, unchanged for the correction window" };
    const gset = new Set(mine.map((x) => x.g));
    if (gset.size >= need) return { ok: true, via: "INDEPENDENT" as const, waiting: false, groups: gset.size, why: `${gset.size} independent sources` };
    const waiting = primary.length > 0;
    return { ok: false, via: null, waiting, groups: gset.size, why: waiting ? "the primary source has not stood for the correction window yet" : `${gset.size} of ${need} independent sources` };
  };
  const verdicts = new Map(answers.map((a) => [a, verdict(a)] as const));
  const decided = answers.filter((a) => verdicts.get(a)!.ok);
  if (decided.length >= 2) return { kind: "CONFLICT", reason: "SOURCES_DISAGREE", answers: decided, detail: "two different answers are each backed by enough sources" };
  if (decided.length === 1) {
    const x = decided[0]!;
    const other = answers.filter((a) => a !== x);
    if (other.length) return { kind: "CONFLICT", reason: "SOURCES_DISAGREE", answers: [x, ...other], detail: `${verdicts.get(x)!.why} say ${x}, but a registered source says ${other.join(", ")}: a person looks first` };
    const idx = sup.map((s, i) => ({ s, i })).filter((p) => p.s.claim.answer === x);
    const basis: Basis[] = idx.map(({ s, i }) => ({ sourceId: s.entry.sourceId, tier: s.entry.tier, captureId: s.claim.captureId, group: groups[i]! }));
    const independentGroups = new Set(idx.map(({ i }) => groups[i]!)).size;
    const oneSourceOnly = independentGroups < 2;
    return {
      kind: "ANSWER",
      value: x,
      via: verdicts.get(x)!.via!,
      independentGroups,
      oneSourceOnly,
      basis,
      notes: [verdicts.get(x)!.why, oneSourceOnly ? "ONE SOURCE ONLY: nobody independent of the deciding source confirms it" : `confirmed by ${independentGroups} independent sources`, ...(leads.length ? [`${leads.length} hedged statements ignored`] : [])],
    };
  }
  if (answers.length >= 2) return { kind: "CONFLICT", reason: "SOURCES_DISAGREE", answers, detail: "registered sources give different answers and none has enough backing yet" };
  const v = verdicts.get(answers[0]!)!;
  return notYet(v.waiting ? "PRIMARY_IN_CORRECTION_WINDOW" : "NOT_ENOUGH_INDEPENDENT_SOURCES", v.why);
}

/** Combines the readers: an ANSWER needs EVERY reader to find the same answer; anything else is weaker. */
export function combineReadings(rs: readonly RuleResult[], afterGiveUp: boolean): RuleResult {
  const answers = rs.filter((r): r is Extract<RuleResult, { kind: "ANSWER" }> => r.kind === "ANSWER");
  const conflict = rs.find((r) => r.kind === "CONFLICT");
  if (conflict) return conflict;
  if (rs.length > 0 && answers.length === rs.length) {
    const values = new Set(answers.map((a) => a.value));
    if (values.size === 1) {
      // the weakest reading speaks for the decision; the basis is every capture any reader cited, once
      const a = answers.reduce((m, x) => (x.independentGroups < m.independentGroups ? x : m));
      const seen = new Set<string>();
      const basis = answers.flatMap((x) => x.basis).filter((b) => !seen.has(b.captureId) && !!seen.add(b.captureId));
      return { ...a, oneSourceOnly: answers.some((x) => x.oneSourceOnly), basis, notes: [...a.notes, `${rs.length} readers agree`] };
    }
    return { kind: "CONFLICT", reason: "READERS_DISAGREE", answers: [...values], detail: "the readers found different answers" };
  }
  if (answers.length > 0)
    return afterGiveUp
      ? { kind: "CONFLICT", reason: "READERS_DISAGREE", answers: [...new Set(answers.map((a) => a.value))], detail: "one reader found an answer and another did not, and the time to give up has passed: a person decides" }
      : { kind: "NOT_YET", reason: "READERS_DISAGREE", detail: "one reader found an answer and another did not" };
  if (rs.length && rs.every((r) => r.kind === "CANNOT_BE_KNOWN")) return rs[0]!;
  return rs.find((r) => r.kind === "NOT_YET") ?? rs[0] ?? { kind: "NOT_YET", reason: "NO_EVIDENCE", detail: "no reading" };
}

export type { Register };
