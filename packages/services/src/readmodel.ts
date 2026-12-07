import { currentProbabilities, topoOrder, type ChainForecast, type ChainSpec, type Outcomes } from "@domino/core";
import { BASELINE_AGENT_ID, poolForecasts, type RoundResult } from "@domino/agents";
import {
  consensusMs,
  type ChainLedger,
  type GradeMessage,
  type PayoutMessage,
  type ResolutionMessage,
  type TopicRecord,
  type TradeMessage,
} from "@domino/solana";
import { gradeLedger, isFinal, postedGrades } from "./grading.js";
import type { AgentIdentity } from "./registry.js";
import type { ChainEntry } from "./store.js";

/**
 * JSON views served to the dashboard. Everything here is derived from the public topic log,
 * except the operator's round transcript, which is withheld until the commit deadline so
 * nobody can copy the desk's forecast before committing.
 */

export interface TimelineItem {
  seq: number;
  ts: string;
  tsMs: number;
  payer: string;
  type: string;
  agentId?: string;
  nodeId?: string;
  summary: string;
}

export interface NodeView {
  id: string;
  label: string;
  parent: string | null;
  linkType: string;
  source: ChainSpec["nodes"][number]["source"];
  window: { start: string; end: string };
  status: "pending" | "open" | "awaiting" | "resolved" | "invalid" | "needs_review";
  outcome?: boolean;
  detail?: string;
  resolutionSeq?: number;
  evidence?: ResolutionMessage["evidence"];
}

export interface AgentChainView {
  agentId: string;
  name: string;
  role: string;
  commitSeq: number;
  commitHash: string;
  revealed: boolean;
  forecast?: ChainForecast;
  /** Per-link score on the realised path so far (intermediate results). */
  links: { nodeId: string; linkType: string; logScore: number; skill: number; probabilityOfOutcome: number }[];
  totalSkill: number;
  grade?: { seq: number; rewardUnits: string; trackRecord?: { links: number; skill: number; weight: number } };
  payouts: (PayoutMessage & { seq: number })[];
}

/** Probabilities after each resolution, for the topple animation and replay. */
export interface ProbabilityFrame {
  afterSeq: number | null;
  outcomes: Outcomes;
  probabilities: Record<string, number>;
}

export interface ChainView {
  chainId: string;
  title: string;
  topicId: string;
  specHash: string;
  commitDeadline: string;
  phase: "open" | "sealed" | "resolving" | "final" | "graded";
  spec: ChainSpec;
  nodes: NodeView[];
  agents: AgentChainView[];
  consensus?: { source: "desk" | "revealed"; forecast: ChainForecast; frames: ProbabilityFrame[] };
  round?: Pick<RoundResult, "agents" | "critique" | "evidence" | "disagreement" | "startedAt" | "finishedAt">;
  trades: (TradeMessage & { seq: number; ts: string })[];
  timeline: TimelineItem[];
  rejected: ChainLedger["rejected"];
}

function summarize(r: TopicRecord): TimelineItem {
  const m = r.message;
  const base = { seq: r.sequenceNumber, ts: r.consensusTimestamp, tsMs: consensusMs(r.consensusTimestamp), payer: r.payer, type: m.type };
  switch (m.type) {
    case "register":
      return { ...base, summary: `chain registered (spec ${m.specHash.slice(0, 10)}…)` };
    case "commit":
      return { ...base, agentId: m.agentId, summary: `${m.agentId} committed ${m.hash.slice(0, 12)}…` };
    case "reveal":
      return { ...base, agentId: m.agentId, summary: `${m.agentId} revealed` };
    case "resolution":
      return {
        ...base,
        nodeId: m.nodeId,
        summary:
          m.resolution.status === "resolved"
            ? `${m.nodeId} ${m.resolution.happened ? "HAPPENED" : "did not happen"}: ${m.resolution.detail}`
            : `${m.nodeId} ${m.resolution.status}: ${m.resolution.reason}`,
      };
    case "grade":
      return { ...base, agentId: m.agentId, summary: `${m.agentId} graded: reward ${m.rewardUnits}` };
    case "trade":
      return { ...base, nodeId: m.nodeId, summary: `trader ${m.action}${m.amountIn ? ` ${m.amountIn}` : ""}: ${m.reason}` };
    case "payout":
      return { ...base, agentId: m.agentId, summary: `payout for grade #${m.gradeSeq}: ${m.status}` };
    case "agent":
      return { ...base, agentId: m.agentId, summary: `agent ${m.agentId} registered` };
    case "action":
      return { ...base, summary: `agent action (${m.tool}) for user ${m.user.slice(0, 8)}: ${m.summary}` };
  }
}

export interface ViewInputs {
  entry: ChainEntry;
  records: TopicRecord[];
  ledger: ChainLedger;
  directory: Map<string, AgentIdentity>;
  round?: RoundResult;
  resolverAccountId: string;
  graderAccountId: string;
  now?: number;
}

export function chainView(v: ViewInputs): ChainView {
  const { entry, records, ledger } = v;
  const spec = entry.spec;
  const now = v.now ?? Date.now();
  const deadline = Date.parse(spec.commitDeadline);
  // Topics are open: only messages from known accounts are shown (anyone else's are noise or spoofing).
  const traders = new Set([...v.directory.values()].filter((a) => a.role === "trader").map((a) => a.accountId));
  const registrar = records.find((r) => r.sequenceNumber === ledger.registerSeq)?.payer;
  const known = new Set<string>([v.resolverAccountId, v.graderAccountId, ...[...v.directory.values()].map((a) => a.accountId)]);
  if (registrar) known.add(registrar);

  // Node statuses from the resolver's messages (first final one wins, as in the ledger).
  const resolutions = new Map<string, { seq: number; msg: ResolutionMessage }>();
  for (const r of records) {
    if (r.message.type !== "resolution" || r.payer !== v.resolverAccountId) continue;
    const prev = resolutions.get(r.message.nodeId);
    if (prev && prev.msg.resolution.status !== "needs_review") continue;
    resolutions.set(r.message.nodeId, { seq: r.sequenceNumber, msg: r.message });
  }
  const nodes: NodeView[] = topoOrder(spec).map((n) => {
    const res = resolutions.get(n.id);
    const base = { id: n.id, label: n.label, parent: n.parent, linkType: n.linkType, source: n.source, window: n.window };
    if (res) {
      const st = res.msg.resolution;
      return {
        ...base,
        status: st.status,
        outcome: st.status === "resolved" ? st.happened : undefined,
        detail: st.status === "resolved" ? st.detail : st.reason,
        resolutionSeq: res.seq,
        evidence: res.msg.evidence,
      };
    }
    const s = Date.parse(n.window.start);
    const e = Date.parse(n.window.end);
    return { ...base, status: now < s ? "pending" : now < e ? "open" : "awaiting" };
  });

  const grades = postedGrades(records, v.graderAccountId);
  const payouts = records
    .filter((r) => r.message.type === "payout" && r.payer === v.graderAccountId)
    .map((r) => ({ ...(r.message as PayoutMessage), seq: r.sequenceNumber }));
  const { grades: live } = gradeLedger(ledger, BASELINE_AGENT_ID);
  const agents: AgentChainView[] = ledger.agents.map((a) => {
    const id = v.directory.get(a.agentId);
    const g = live.find((x) => x.agentId === a.agentId);
    const posted = grades.find((x) => x.grade.agentId === a.agentId);
    return {
      agentId: a.agentId,
      name: id?.name ?? a.agentId,
      role: id?.role ?? (a.agentId === BASELINE_AGENT_ID ? "baseline" : "specialist"),
      commitSeq: a.commitSeq,
      commitHash: a.commit.hash,
      revealed: !!a.forecast,
      forecast: a.forecast,
      links: g
        ? g.links.map((l, i) => ({ ...l, probabilityOfOutcome: g.score.links[i]!.probabilityOfOutcome }))
        : [],
      totalSkill: g?.totalSkill ?? 0,
      grade: posted ? { seq: posted.seq, rewardUnits: posted.grade.rewardUnits, trackRecord: posted.grade.trackRecord } : undefined,
      payouts: payouts.filter((p) => p.agentId === a.agentId),
    };
  });

  // Consensus: pooled revealed forecasts if any; else the desk's working forecast after the deadline.
  const revealed = ledger.agents.filter((a) => a.forecast && a.agentId !== BASELINE_AGENT_ID).map((a) => a.forecast!);
  let consensus: ChainView["consensus"];
  const pooled = revealed.length ? poolForecasts(spec, revealed) : now >= deadline ? v.round?.consensus : undefined;
  if (pooled) {
    const frames: ProbabilityFrame[] = [{ afterSeq: null, outcomes: {}, probabilities: currentProbabilities(spec, pooled, {}) }];
    const outcomes: Outcomes = {};
    for (const [nodeId, r] of [...resolutions].sort((a, b) => a[1].seq - b[1].seq)) {
      if (r.msg.resolution.status !== "resolved") continue;
      outcomes[nodeId] = r.msg.resolution.happened;
      frames.push({ afterSeq: r.seq, outcomes: { ...outcomes }, probabilities: currentProbabilities(spec, pooled, outcomes) });
    }
    consensus = { source: revealed.length ? "revealed" : "desk", forecast: pooled, frames };
  }

  const phase: ChainView["phase"] =
    grades.length > 0 ? "graded" : isFinal(ledger) ? "final" : now >= deadline ? (Object.keys(ledger.outcomes).length ? "resolving" : "sealed") : "open";

  return {
    chainId: spec.id,
    title: spec.title,
    topicId: entry.topicId,
    specHash: entry.specHash,
    commitDeadline: spec.commitDeadline,
    phase,
    spec,
    nodes,
    agents,
    consensus,
    round:
      v.round && now >= deadline
        ? {
            agents: v.round.agents,
            critique: v.round.critique,
            evidence: v.round.evidence,
            disagreement: v.round.disagreement,
            startedAt: v.round.startedAt,
            finishedAt: v.round.finishedAt,
          }
        : undefined,
    trades: records
      .filter((r) => r.message.type === "trade" && traders.has(r.payer))
      .map((r) => ({ ...(r.message as TradeMessage), seq: r.sequenceNumber, ts: r.consensusTimestamp })),
    timeline: records.filter((r) => known.has(r.payer)).map(summarize),
    rejected: ledger.rejected,
  };
}

export interface AgentSummary {
  agentId: string;
  name: string;
  role: string;
  accountId: string;
  payee: string;
  model?: string;
  chains: number;
  revealed: number;
  scoredLinks: number;
  totalSkill: number;
  meanSkillPerLink: number;
  byLinkType: Record<string, { n: number; skill: number }>;
  /** Calibration: predicted probability of each scored node vs what happened, in 10 bins. */
  calibration: { bin: number; n: number; meanPredicted: number; observedRate: number }[];
  earnedUnits: string;
  history: { chainId: string; totalSkill: number; rewardUnits?: string }[];
}

/** Aggregate agents across chains for the leaderboard and agent pages. */
export function agentSummaries(views: ChainView[], directory: Map<string, AgentIdentity>): AgentSummary[] {
  const out = new Map<string, AgentSummary & { _cal: { p: number; y: number }[] }>();
  const get = (id: string) => {
    let s = out.get(id);
    if (!s) {
      const d = directory.get(id);
      s = {
        agentId: id,
        name: d?.name ?? id,
        role: d?.role ?? "specialist",
        accountId: d?.accountId ?? "",
        payee: d?.payee ?? "",
        model: d?.model,
        chains: 0,
        revealed: 0,
        scoredLinks: 0,
        totalSkill: 0,
        meanSkillPerLink: 0,
        byLinkType: {},
        calibration: [],
        earnedUnits: "0",
        history: [],
        _cal: [],
      };
      out.set(id, s);
    }
    return s;
  };
  for (const [id, a] of directory) if (a.role === "specialist" || a.role === "critic") get(id);
  for (const v of views) {
    for (const a of v.agents) {
      if (a.agentId === BASELINE_AGENT_ID) continue;
      const s = get(a.agentId);
      s.chains++;
      if (a.revealed) s.revealed++;
      s.totalSkill += a.totalSkill;
      s.scoredLinks += a.links.length;
      for (const l of a.links) {
        const t = (s.byLinkType[l.linkType] ??= { n: 0, skill: 0 });
        t.n++;
        t.skill += l.skill;
        const node = v.nodes.find((n) => n.id === l.nodeId);
        if (node?.outcome !== undefined && a.revealed) {
          // probabilityOfOutcome is P(what happened); convert to P(node happens).
          s._cal.push({ p: node.outcome ? l.probabilityOfOutcome : 1 - l.probabilityOfOutcome, y: node.outcome ? 1 : 0 });
        }
      }
      if (a.grade) s.earnedUnits = (BigInt(s.earnedUnits) + BigInt(a.grade.rewardUnits)).toString();
      s.history.push({ chainId: v.chainId, totalSkill: a.totalSkill, rewardUnits: a.grade?.rewardUnits });
    }
  }
  return [...out.values()]
    .filter((s) => s.agentId !== BASELINE_AGENT_ID)
    .map(({ _cal, ...s }) => {
      const bins = Array.from({ length: 10 }, (_, b) => _cal.filter((c) => Math.min(9, Math.floor(c.p * 10)) === b));
      return {
        ...s,
        meanSkillPerLink: s.scoredLinks ? s.totalSkill / s.scoredLinks : 0,
        calibration: bins
          .map((xs, bin) => ({
            bin,
            n: xs.length,
            meanPredicted: xs.length ? xs.reduce((a, c) => a + c.p, 0) / xs.length : 0,
            observedRate: xs.length ? xs.reduce((a, c) => a + c.y, 0) / xs.length : 0,
          }))
          .filter((b) => b.n > 0),
      };
    })
    .sort((a, b) => b.totalSkill - a.totalSkill);
}
