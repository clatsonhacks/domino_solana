import {
  type ChainForecast,
  type ChainSpec,
  type CommitMessage,
  type Outcomes,
  type RevealMessage,
  validateForecast,
  verifyReveal,
} from "@domino/core";
import { atOrBefore, type TopicRecord } from "./record.js";
import { specHash, type RegisterMessage, type ResolutionMessage } from "./messages.js";

export interface AgentEntry {
  agentId: string;
  commit: CommitMessage;
  commitSeq: number;
  /** Set when a valid reveal matching the commit was found. */
  forecast?: ChainForecast;
}

export interface ChainLedger {
  spec: ChainSpec;
  registerSeq: number;
  agents: AgentEntry[];
  outcomes: Outcomes;
  /** Resolutions that could not be applied (invalid prints, pending review). */
  unresolved: { nodeId: string; reason: string }[];
  /** Messages ignored and why: late commits, duplicate commits, bad reveals. */
  rejected: { sequenceNumber: number; reason: string }[];
}

/**
 * Rebuild the state of one chain from its on-chain topic, applying the rules:
 * - the first register message on the topic defines the spec (later ones are ignored);
 * - a commit counts only if its consensus time is at or before the commit deadline;
 * - one commit per agent (the first);
 * - a reveal counts only if it matches the agent's commit and is a complete forecast;
 * - resolutions are taken only from the resolver's account; the first resolved or invalid
 *   resolution per node is final (needs_review can be followed by a final resolution);
 * - commits and reveals must be paid by the agent's registered Solana address,
 *   so nobody can commit under another agent's name;
 * - reveals count only after the commit deadline (nobody publishes a forecast while others
 *   can still copy it);
 * - when the registrar's account (or the expected register sequence / spec hash) is given,
 *   only that register message defines the chain, so nobody can front-run the spec.
 * Every record is handled in isolation: a message that breaks a rule is listed in `rejected`
 * and never stops the rest of the ledger from being built.
 */
export function buildLedger(
  records: TopicRecord[],
  opts: {
    resolverAccountId: string;
    agentAccounts: Record<string, string>;
    /** Account that registered the chain; register messages from anyone else are ignored. */
    registrarAccountId?: string;
    /** Expected sequence number / hash of the register message (from the operator's own record). */
    registerSeq?: number;
    specHash?: string;
  },
): ChainLedger {
  const reg = records.find(
    (r) =>
      r.message.type === "register" &&
      (opts.registrarAccountId === undefined || r.payer === opts.registrarAccountId) &&
      (opts.registerSeq === undefined || r.sequenceNumber === opts.registerSeq),
  );
  if (!reg) throw new Error("topic has no register message from the registrar");
  const regMsg = reg.message as RegisterMessage;
  if (specHash(regMsg.spec) !== regMsg.specHash) throw new Error("register message spec hash mismatch");
  if (opts.specHash !== undefined && regMsg.specHash !== opts.specHash) throw new Error("register message is not the expected spec");
  const spec = regMsg.spec;
  const deadlineMs = Date.parse(spec.commitDeadline);

  const agents = new Map<string, AgentEntry>();
  const outcomes: Outcomes = {};
  const unresolved: ChainLedger["unresolved"] = [];
  const rejected: ChainLedger["rejected"] = [];
  /** Nodes with a final resolution (resolved or invalid). needs_review may be followed by a final one. */
  const decided = new Set<string>();

  for (const r of records) {
    if (r.sequenceNumber === reg.sequenceNumber) continue;
    try {
      apply(r);
    } catch (e) {
      rejected.push({ sequenceNumber: r.sequenceNumber, reason: `malformed ${r.message.type}: ${(e as Error).message}` });
    }
  }

  return { spec, registerSeq: reg.sequenceNumber, agents: [...agents.values()], outcomes, unresolved, rejected };

  function apply(r: TopicRecord): void {
    const m = r.message;
    if ((m.type === "commit" || m.type === "reveal") && opts.agentAccounts[m.agentId] !== r.payer) {
      rejected.push({ sequenceNumber: r.sequenceNumber, reason: `${m.type} for ${m.agentId} not paid by its registered account` });
      return;
    }
    switch (m.type) {
      case "register":
        rejected.push({ sequenceNumber: r.sequenceNumber, reason: "duplicate register" });
        break;
      case "commit": {
        if (m.chainId !== spec.id) {
          rejected.push({ sequenceNumber: r.sequenceNumber, reason: "commit for another chain" });
        } else if (!atOrBefore(r.consensusTimestamp, deadlineMs)) {
          rejected.push({ sequenceNumber: r.sequenceNumber, reason: `late commit from ${m.agentId}` });
        } else if (agents.has(m.agentId)) {
          rejected.push({ sequenceNumber: r.sequenceNumber, reason: `duplicate commit from ${m.agentId}` });
        } else {
          agents.set(m.agentId, { agentId: m.agentId, commit: m, commitSeq: r.sequenceNumber });
        }
        break;
      }
      case "reveal": {
        const entry = agents.get(m.agentId);
        if (atOrBefore(r.consensusTimestamp, deadlineMs)) {
          rejected.push({ sequenceNumber: r.sequenceNumber, reason: `reveal before the commit deadline from ${m.agentId}` });
        } else if (!entry) {
          rejected.push({ sequenceNumber: r.sequenceNumber, reason: `reveal without commit from ${m.agentId}` });
        } else if (entry.forecast) {
          rejected.push({ sequenceNumber: r.sequenceNumber, reason: `duplicate reveal from ${m.agentId}` });
        } else if (!verifyReveal(entry.commit, m as RevealMessage)) {
          rejected.push({ sequenceNumber: r.sequenceNumber, reason: `reveal does not match commit for ${m.agentId}` });
        } else {
          const errs = validateForecast(spec, m.forecast);
          if (errs.length > 0) {
            rejected.push({ sequenceNumber: r.sequenceNumber, reason: `incomplete forecast from ${m.agentId}: ${errs[0]}` });
          } else {
            entry.forecast = m.forecast;
          }
        }
        break;
      }
      case "resolution": {
        const res = m as ResolutionMessage;
        if (r.payer !== opts.resolverAccountId) {
          rejected.push({ sequenceNumber: r.sequenceNumber, reason: `resolution from non-resolver ${r.payer}` });
        } else if (!spec.nodes.some((n) => n.id === res.nodeId)) {
          rejected.push({ sequenceNumber: r.sequenceNumber, reason: `resolution for unknown node ${res.nodeId}` });
        } else if (decided.has(res.nodeId)) {
          rejected.push({ sequenceNumber: r.sequenceNumber, reason: `node ${res.nodeId} already decided` });
        } else if (res.resolution.status === "resolved") {
          decided.add(res.nodeId);
          outcomes[res.nodeId] = res.resolution.happened;
          const i = unresolved.findIndex((u) => u.nodeId === res.nodeId);
          if (i >= 0) unresolved.splice(i, 1);
        } else {
          // invalid is final (no retrying until a convenient print appears); needs_review is not.
          if (res.resolution.status === "invalid") decided.add(res.nodeId);
          const i = unresolved.findIndex((u) => u.nodeId === res.nodeId);
          if (i >= 0) unresolved.splice(i, 1);
          unresolved.push({ nodeId: res.nodeId, reason: `${res.resolution.status}: ${res.resolution.reason}` });
        }
        break;
      }
      case "grade":
      case "agent":
      case "trade":
      case "payout":
      case "action":
        break;
    }
  }
}
