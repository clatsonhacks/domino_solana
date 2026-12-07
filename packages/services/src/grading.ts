import {
  scoreForecast,
  scoreUnrevealed,
  skillVsBaseline,
  type ChainForecast,
  type ChainScore,
  type ChainSpec,
  type Outcomes,
} from "@domino/core";
import type { ChainLedger, GradeMessage, TopicRecord } from "@domino/solana";

export interface AgentGrade {
  agentId: string;
  revealed: boolean;
  score: ChainScore;
  links: { nodeId: string; linkType: string; logScore: number; skill: number }[];
  totalSkill: number;
}

/** Uniform 0.5 forecast, used as the reference only if the baseline agent never revealed. */
export function uniformForecast(spec: ChainSpec, agentId = "uniform"): ChainForecast {
  const links: ChainForecast["links"] = {};
  for (const n of spec.nodes) if (n.parent !== null) links[n.id] = { pGivenParent: 0.5, pGivenNotParent: 0.5 };
  return { chainId: spec.id, agentId, root: { p: 0.5 }, links };
}

/**
 * Score every committed agent on the realised path so far (intermediate or final).
 * Revealed forecasts are scored per link; committed-but-unrevealed agents score worst-case.
 */
export function gradeLedger(ledger: ChainLedger, baselineAgentId: string, outcomes: Outcomes = ledger.outcomes): {
  baseline: ChainForecast;
  baselineIsUniform: boolean;
  grades: AgentGrade[];
} {
  const spec = ledger.spec;
  const baseEntry = ledger.agents.find((a) => a.agentId === baselineAgentId && a.forecast);
  const baseline = baseEntry?.forecast ?? uniformForecast(spec);
  const baseScore = scoreForecast(spec, baseline, outcomes);
  const grades = ledger.agents
    .filter((a) => a.agentId !== baselineAgentId)
    .map((a) => {
      const score = a.forecast ? scoreForecast(spec, a.forecast, outcomes) : scoreUnrevealed(spec, a.agentId, outcomes);
      const skills = skillVsBaseline(score, baseScore);
      const links = score.links.map((l, i) => ({
        nodeId: l.nodeId,
        linkType: l.linkType,
        logScore: l.logScore,
        skill: skills[i]!.skill,
      }));
      return { agentId: a.agentId, revealed: !!a.forecast, score, links, totalSkill: links.reduce((s, l) => s + l.skill, 0) };
    });
  return { baseline, baselineIsUniform: !baseEntry, grades };
}

/**
 * Split a reward pool among agents in proportion to positive total skill on one chain.
 * Kept for analysis; payouts use `rewardPlan`, which weights by track record instead.
 * Integer base units; any rounding remainder stays in the pool.
 */
export function splitRewards(grades: AgentGrade[], poolUnits: bigint): Map<string, bigint> {
  const pos = grades.map((g) => ({ id: g.agentId, w: g.revealed && g.totalSkill > 0 ? BigInt(Math.floor(g.totalSkill * 1e6)) : 0n }));
  const total = pos.reduce((s, x) => s + x.w, 0n);
  const out = new Map<string, bigint>();
  for (const x of pos) out.set(x.id, total > 0n ? (poolUnits * x.w) / total : 0n);
  return out;
}

/** Cumulative skill over graded links (negative chains are carried forward, never dropped). */
export interface TrackRecord {
  links: number;
  skill: number;
}

export interface RewardRules {
  /** Links an agent must have been graded on (including this chain) before it is paid at all. */
  minLinks: number;
  /** Shrinkage prior in links: weight = skill / (links + priorLinks), so short lucky streaks pay little. */
  priorLinks: number;
}

export const DEFAULT_REWARD_RULES: RewardRules = { minLinks: 8, priorLinks: 12 };

/** Shrunk mean skill per link; 0 below the minimum sample or when the record is not positive. */
export function trackWeight(t: TrackRecord, rules: RewardRules = DEFAULT_REWARD_RULES): number {
  if (t.links < rules.minLinks || t.links === 0) return 0;
  return Math.max(0, t.skill / (t.links + rules.priorLinks));
}

/**
 * Rewards for one chain, paid for proven skill rather than one chain's luck.
 *
 * Paying each chain's pool in proportion to that chain's positive skill is a convex payoff:
 * an agent that reports extremes (negative expected skill) or noise (zero expected skill) is
 * paid on its lucky chains and loses nothing on the others, while an honest forecaster whose
 * edge is small earns less. Instead each agent's weight is its shrunk cumulative skill per link
 * across every graded chain so far (this one included), with losses carried forward and a
 * minimum sample. Over many chains that tracks expected skill, which the log score makes
 * maximal for truthful forecasts. Only revealed, eligible agents are paid.
 */
export function rewardPlan(
  grades: AgentGrade[],
  poolUnits: bigint,
  opts: { prior?: Map<string, TrackRecord>; eligible?: (agentId: string) => boolean; rules?: RewardRules } = {},
): Map<string, { units: bigint; track: TrackRecord & { weight: number } }> {
  const rules = opts.rules ?? DEFAULT_REWARD_RULES;
  const rows = grades.map((g) => {
    const before = opts.prior?.get(g.agentId) ?? { links: 0, skill: 0 };
    const track = { links: before.links + g.links.length, skill: before.skill + g.totalSkill };
    const ok = g.revealed && (opts.eligible?.(g.agentId) ?? true);
    const weight = ok ? trackWeight(track, rules) : 0;
    return { id: g.agentId, track: { ...track, weight }, w: BigInt(Math.floor(weight * 1e9)) };
  });
  const total = rows.reduce((s, x) => s + x.w, 0n);
  return new Map(rows.map((x) => [x.id, { units: total > 0n ? (poolUnits * x.w) / total : 0n, track: x.track }]));
}

/** Every node has a final status: resolved, or invalid (needs_review is not final). */
export function isFinal(ledger: ChainLedger): boolean {
  const invalid = new Set(ledger.unresolved.filter((u) => u.reason.startsWith("invalid")).map((u) => u.nodeId));
  return ledger.spec.nodes.every((n) => n.id in ledger.outcomes || invalid.has(n.id));
}

export function gradeMessages(
  ledger: ChainLedger,
  grades: AgentGrade[],
  rewards: Map<string, bigint> | ReturnType<typeof rewardPlan>,
): GradeMessage[] {
  return grades.map((g) => {
    const r = rewards.get(g.agentId);
    const units = typeof r === "bigint" ? r : (r?.units ?? 0n);
    const track = typeof r === "object" && r !== null ? r.track : undefined;
    return {
      type: "grade",
      chainId: ledger.spec.id,
      agentId: g.agentId,
      total: g.score.total,
      links: g.links,
      rewardUnits: units.toString(),
      ...(track ? { trackRecord: { links: track.links, skill: round6(track.skill), weight: round6(track.weight) } } : {}),
    };
  });
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/**
 * Grades on the topic from the grader account: only the first per (chain, agent) counts, so a
 * duplicate posted after a crash or a lagging mirror read can never be relayed or paid twice.
 */
export function postedGrades(records: TopicRecord[], graderAccountId: string): { seq: number; grade: GradeMessage }[] {
  const seen = new Set<string>();
  const out: { seq: number; grade: GradeMessage }[] = [];
  for (const r of records) {
    if (r.message.type !== "grade" || r.payer !== graderAccountId) continue;
    const g = r.message as GradeMessage;
    const key = `${g.chainId}\u0000${g.agentId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ seq: r.sequenceNumber, grade: g });
  }
  return out;
}
