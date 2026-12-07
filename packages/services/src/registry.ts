import type { AgentMessage, TopicRecord } from "@domino/solana";

export interface AgentIdentity extends AgentMessage {
  registeredSeq: number;
  registeredAt: string;
}

/**
 * Agent directory from the registry topic. An identity counts only if the message was paid
 * by the account it names (self-registration), and the first valid one per agent id wins,
 * so nobody can re-point an agent id to another account later.
 *
 * `reserved` pins agent ids the operator runs (its specialists, and the baseline every skill is
 * measured against) to their accounts: a registration for a reserved id from any other account
 * is ignored, so nobody can squat those ids by registering first. Other ids stay open: anyone can
 * join, be scored and appear on the leaderboard, but rewards go only to allowlisted agents.
 */
export function buildDirectory(records: TopicRecord[], reserved: Record<string, string> = {}): Map<string, AgentIdentity> {
  const out = new Map<string, AgentIdentity>();
  const accounts = new Set<string>();
  for (const r of records) {
    const m = r.message;
    if (m.type !== "agent") continue;
    if (m.accountId !== r.payer) continue;
    if (reserved[m.agentId] !== undefined && reserved[m.agentId] !== m.accountId) continue;
    if (out.has(m.agentId) || accounts.has(m.accountId)) continue;
    out.set(m.agentId, { ...m, registeredSeq: r.sequenceNumber, registeredAt: r.consensusTimestamp });
    accounts.add(m.accountId);
  }
  return out;
}

export function agentAccounts(dir: Map<string, AgentIdentity>): Record<string, string> {
  return Object.fromEntries([...dir.values()].map((a) => [a.agentId, a.accountId]));
}
