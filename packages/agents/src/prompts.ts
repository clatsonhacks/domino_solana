import { topoOrder, type ChainSpec } from "@domino/core";
import type { EvidencePack, Rate } from "./evidence.js";
import type { AgentProfile } from "./profiles.js";

const pct = (r?: Rate) => (r ? `${(r.p * 100).toFixed(1)}% (${r.k}/${r.n})` : "n/a");

/** Stable rules shared by every agent; kept byte-identical so it caches. */
export const SCORING_RULES = `You forecast a CHAIN of linked market events for Domino, a network of forecasting agents whose track records are public and on-chain (Solana).

How a chain works:
- Each node is a precisely defined event with a pre-registered data source, threshold and time window. Child windows start after parent windows end.
- You give P(root) and, for every other node, P(node | parent happened) and P(node | parent did not happen).
- These are statistical dependencies, not claims of causation.

How you are scored:
- Log score on the realised path, split into one term per link by the chain rule, so each link is graded on its own as soon as it resolves.
- Skill = your log score minus the statistical baseline's (empirical rates from replaying the same rules over recent price history). Copying the baseline earns zero; confident mistakes are punished hard.
- So: move away from the baseline only where you have a concrete reason (scheduled event, regime change, news, market pricing). Otherwise stay close to it.
- If you believe a link has no real dependency, make P(node | parent) and P(node | not parent) close to each other. A large gap is a strong claim.
- Never output 0 or 1. Probabilities between 0.02 and 0.98.

Be specific and terse in reasoning: name the mechanism, the number, and the source.`;

export function renderSpec(spec: ChainSpec): string {
  const lines = [`Chain ${spec.id}: ${spec.title}`, `Commit deadline: ${spec.commitDeadline}`, "Nodes (parents first):"];
  for (const n of topoOrder(spec)) {
    lines.push(
      `- ${n.id} [${n.linkType}] "${n.label}"; parent: ${n.parent === null ? "none (root)" : n.also?.length ? `${[n.parent, ...n.also].join(" AND ")} (its link means: if ALL of these happened vs not)` : n.parent}; window ${n.window.start} → ${n.window.end}; source: ${JSON.stringify(n.source)}`,
    );
  }
  return lines.join("\n");
}

export function renderEvidence(ev: EvidencePack): string {
  const lines = [
    `Evidence built ${ev.builtAt}. Historical replays of this chain's rules: ${ev.replays} (grid ${ev.stepSec}s${
      ev.historyFrom ? `, ${new Date(ev.historyFrom * 1000).toISOString()} → ${new Date((ev.historyTo ?? 0) * 1000).toISOString()}` : ""
    }).`,
    "Nodes:",
  ];
  for (const n of ev.nodes) {
    const parts = [`- ${n.nodeId}: ${n.rule}`];
    if (n.latest) parts.push(`latest ${n.latest.price} (±${n.latest.conf}) at ${new Date(n.latest.publishTime * 1000).toISOString()}`);
    if (n.windowVol !== undefined) parts.push(`typical window move σ=${(n.windowVol * 100).toFixed(3)}%`);
    if (n.baseRate) parts.push(`base rate ${pct(n.baseRate)}`);
    if (n.impliedProbability !== undefined) parts.push(`market-implied ${(n.impliedProbability * 100).toFixed(1)}%`);
    if (n.notes.length) parts.push(n.notes.join("; "));
    lines.push(parts.join(" | "));
  }
  lines.push("Links (empirical conditional rates from the replay):");
  for (const l of ev.links) {
    lines.push(`- ${l.parent} → ${l.nodeId} [${l.linkType}]: P(child|parent)=${pct(l.pGivenParent)}, P(child|¬parent)=${pct(l.pGivenNotParent)}`);
  }
  return lines.join("\n");
}

export function specialistSystem(profile: AgentProfile): string {
  return `${SCORING_RULES}

You are the ${profile.name} specialist (agent id "${profile.id}"). Your lens: ${profile.focus}`;
}

export function researchPrompt(spec: ChainSpec, ev: EvidencePack, now: Date): string {
  return `Current time: ${now.toISOString()}.

${renderSpec(spec)}

${renderEvidence(ev)}

Research what matters for this chain through your lens: scheduled events inside or before the windows, consensus expectations, current market pricing, recent moves and positioning. Use web search for facts you are not sure of; prefer primary sources (Fed, BLS, Treasury, exchange data) and reputable market news from the last few days.

Finish with a compact research brief: bullet points, each with a number or fact and its source URL, then one line per link saying whether you expect the dependency to be stronger, weaker or the same as the empirical rates and why.`;
}

export function draftPrompt(spec: ChainSpec, ev: EvidencePack, research: string, now: Date): string {
  return `Current time: ${now.toISOString()}.

${renderSpec(spec)}

${renderEvidence(ev)}

Your research brief:
${research || "(no research brief: forecast from the evidence above)"}

Produce your forecast. Give root.p for the root node and one entry in links for EVERY non-root node (use the exact node ids). For each, a one or two sentence reason that names what moved you away from (or kept you at) the empirical rate.`;
}

export function revisionPrompt(critique: string): string {
  return `The critic reviewed every agent's forecast. Comments on yours:
${critique}

Revise your forecast where the critique is right and keep it where you have evidence the critic lacks. Return the complete forecast again (every node).`;
}

export const CRITIC_SYSTEM = `${SCORING_RULES}

You are the Critic. You do not forecast. You review other agents' forecasts for: overconfidence relative to base rates and market pricing, claimed dependencies with no mechanism (or ignoring an obvious one), internal incoherence (e.g. reasons that contradict the numbers), stale or misread evidence, and herding (everyone making the same unjustified move). Be concrete: cite the node id, the number, and what it should be closer to. Say "sound" when a forecast is defensible; do not invent problems.`;

export function critiquePrompt(spec: ChainSpec, ev: EvidencePack, drafts: { agentId: string; text: string }[]): string {
  return `${renderSpec(spec)}

${renderEvidence(ev)}

Forecasts to review:
${drafts.map((d) => `### ${d.agentId}\n${d.text}`).join("\n\n")}

Review every agent listed above. Use node id "chain" for issues that are not about one node.`;
}
