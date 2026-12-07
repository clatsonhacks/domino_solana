/**
 * The multi-source news oracle: settles a yes/no question about a real-world event
 * ("Trump signs a tariff order before Dec 9") from several publishers at once.
 *
 * Settlement procedure:
 *  - two independent readers (different model families) extract CLAIMS, each with an exact quotation;
 *  - code, not a model, checks every quotation against the captured text and refuses hedged or
 *    out-of-window statements;
 *  - code applies the SOURCE RULE: an official primary source may decide alone once its page has
 *    stood unchanged; news decides only with enough INDEPENDENT publishers (same owner, same wire
 *    story or near-identical text count once);
 *  - an answer needs every reader to agree; anything else is NOT_YET or CONFLICT, never a guess;
 *  - everything that decided it is kept in a hashed record that can be replayed without a model.
 */

/** 0 = signed machine data (Pyth), 1 = the body that makes the fact, 2 = news, 3 = never decides. */
export type Tier = 0 | 1 | 2 | 3;

export interface SourceEntry {
  sourceId: string;
  name: string;
  tier: Tier;
  /** Who owns it. Two outlets of one owner are one witness. */
  ownerGroup: string;
  /** Public feeds the oracle polls. */
  feeds: string[];
  /** Hosts whose pages belong to this source. */
  origins: string[];
}

/** The question, as registered on Solana inside the chain spec. */
export interface NewsQuestion {
  question: string;
  /** What counts as YES, in words. */
  yesIf: string;
  /** A quotation must name at least one of these to be about the subject. */
  mustMention: string[];
  /** A captured item must mention one of these to be read at all. */
  topics: string[];
  /** Sources whose own word decides alone (tier 1). */
  primary: string[];
  /** Independent news publishers needed without a primary source (at least 2). */
  minIndependent: number;
  /** After the deadline, no report found by any polled source counts as NO. */
  noByAbsence: boolean;
  /** How long a primary page must stand unchanged before it decides, minutes. */
  correctionWindowMin: number;
  /** The event must happen inside this window (the node's window). */
  window: { start: string; end: string };
  /** After this, an unanswered question cannot be known (the market is voided). */
  giveUpAt: string;
}

export interface Capture {
  /** sha256 of source + url + text: a different text is a different capture. */
  id: string;
  sourceId: string;
  url: string;
  title: string;
  publishedAt: string;
  /** When this exact text was first and last seen by a poll. */
  firstSeenAt: string;
  lastSeenAt: string;
  text: string;
}

export interface PollRecord {
  sourceId: string;
  at: string;
  ok: boolean;
  items: number;
  error?: string;
}

export type Answer = "YES" | "NO";

export interface RawClaim {
  captureId: string;
  answer: Answer;
  quote: string;
}

export type RejectReason =
  | "BAD_SHAPE"
  | "UNKNOWN_CAPTURE"
  | "UNKNOWN_SOURCE"
  | "QUOTE_TOO_SHORT"
  | "QUOTE_TOO_LONG"
  | "QUOTE_ELLIPSIS"
  | "QUOTE_NOT_FOUND"
  | "NOT_ABOUT_THE_SUBJECT"
  | "EVENT_OUTSIDE_WINDOW"
  | "NO_BEFORE_DEADLINE"
  | "NO_WITHOUT_NEGATION";

export interface ValidClaim extends RawClaim {
  sourceId: string;
  tier: Tier;
}
/** A hedged statement ("plans to", "could", "is expected to"): kept, never counted. */
export interface LeadClaim extends RawClaim {
  sourceId: string;
  why: string;
}
export interface Rejected {
  claim: unknown;
  reason: RejectReason;
}
export interface Validation {
  accepted: ValidClaim[];
  leads: LeadClaim[];
  rejected: Rejected[];
}

export interface Basis {
  sourceId: string;
  tier: Tier;
  captureId: string;
  group: number;
}

export interface AbsenceBasis {
  sources: string[];
  from: string;
  to: string;
  polls: number;
  maxGapMin: number;
}

export type RuleResult =
  | {
      kind: "ANSWER";
      value: Answer;
      via: "PRIMARY" | "INDEPENDENT" | "ABSENCE";
      independentGroups: number;
      oneSourceOnly: boolean;
      basis: Basis[];
      notes: string[];
      byAbsence?: AbsenceBasis;
    }
  | {
      kind: "NOT_YET";
      reason: "NOT_ANSWERABLE_YET" | "NO_EVIDENCE" | "ONLY_LEADS" | "PRIMARY_IN_CORRECTION_WINDOW" | "NOT_ENOUGH_INDEPENDENT_SOURCES" | "READERS_DISAGREE";
      detail: string;
    }
  | { kind: "CONFLICT"; reason: "SOURCES_DISAGREE" | "READERS_DISAGREE" | "ABSENCE_CHALLENGED"; answers: Answer[]; detail: string }
  | { kind: "CANNOT_BE_KNOWN"; detail: string };

export interface CaptureRef {
  id: string;
  sourceId: string;
  tier: Tier;
  url: string;
  title: string;
  publishedAt: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface ReadingRecord {
  readerId: string;
  model: string;
  /** Exactly what the model returned, as data. */
  raw: unknown;
  validation: Validation;
  rule: RuleResult;
  error: string | null;
}

export interface SettlementRecord {
  version: "domino-settlement/1";
  at: string;
  question: NewsQuestion;
  captures: CaptureRef[];
  readings: ReadingRecord[];
  result: RuleResult;
  recordHash: string;
}
