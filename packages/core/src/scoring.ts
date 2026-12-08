import type { ChainSpec } from "./spec.js";
import { parentsHappened, topoOrder } from "./spec.js";
import type { ChainForecast } from "./forecast.js";

/** Realised outcome per node id: true = happened, false = did not. */
export type Outcomes = Record<string, boolean>;

/** Probabilities are clamped so a confident miss is costly but finite. */
export const EPS = 1e-4;
export const WORST_LOG_SCORE = Math.log(EPS);

const clamp = (p: number) => Math.min(1 - EPS, Math.max(EPS, p));

export interface LinkScore {
  nodeId: string;
  linkType: string;
  /** Probability the forecast assigned to what actually happened at this node. */
  probabilityOfOutcome: number;
  /** log of that probability (higher is better, max 0). */
  logScore: number;
  /** For non-root nodes: |P(child|parent) - P(child|not parent)|. */
  informativeness: number | null;
}

export interface ChainScore {
  agentId: string;
  chainId: string;
  /** Joint log score of the realised path = sum of link log scores. */
  total: number;
  links: LinkScore[];
}

/** Probability the forecast gives to node `nodeId` happening, given the realised parent outcome. */
function conditionalP(spec: ChainSpec, forecast: ChainForecast, nodeId: string, outcomes: Outcomes): number {
  const node = spec.nodes.find((n) => n.id === nodeId);
  if (!node) throw new Error(`unknown node ${nodeId}`);
  if (node.parent === null) return forecast.root.p;
  const link = forecast.links[nodeId];
  if (!link) throw new Error(`forecast has no link for ${nodeId}`);
  const parentHappened = parentsHappened(node, (id) => outcomes[id]);
  if (parentHappened === undefined) throw new Error(`a parent of ${nodeId} is unresolved`);
  return parentHappened ? link.pGivenParent : link.pGivenNotParent;
}

/**
 * Score a forecast against resolved outcomes.
 * Chain rule: log P(path) = sum over nodes of log P(node outcome | parent outcome).
 * Each term is that link's own score, so a miss on link 1 does not erase credit on link 2.
 * Only nodes present in `outcomes` are scored; unresolved nodes are skipped.
 */
export function scoreForecast(spec: ChainSpec, forecast: ChainForecast, outcomes: Outcomes): ChainScore {
  const links: LinkScore[] = [];
  for (const node of topoOrder(spec)) {
    const happened = outcomes[node.id];
    if (happened === undefined) continue;
    if (node.parent !== null && parentsHappened(node, (id) => outcomes[id]) === undefined) continue;
    const p = clamp(conditionalP(spec, forecast, node.id, outcomes));
    const prob = happened ? p : 1 - p;
    const link = node.parent === null ? null : forecast.links[node.id];
    links.push({
      nodeId: node.id,
      linkType: node.linkType,
      probabilityOfOutcome: prob,
      logScore: Math.log(prob),
      informativeness: link ? Math.abs(link.pGivenParent - link.pGivenNotParent) : null,
    });
  }
  return {
    agentId: forecast.agentId,
    chainId: forecast.chainId,
    total: links.reduce((s, l) => s + l.logScore, 0),
    links,
  };
}

/** Score for an agent that committed but never revealed: worst possible on every resolved link. */
export function scoreUnrevealed(spec: ChainSpec, agentId: string, outcomes: Outcomes): ChainScore {
  const links: LinkScore[] = topoOrder(spec)
    .filter((n) => outcomes[n.id] !== undefined && (n.parent === null || parentsHappened(n, (id) => outcomes[id]) !== undefined))
    .map((n) => ({
      nodeId: n.id,
      linkType: n.linkType,
      probabilityOfOutcome: EPS,
      logScore: WORST_LOG_SCORE,
      informativeness: null,
    }));
  return { agentId, chainId: spec.id, total: links.reduce((s, l) => s + l.logScore, 0), links };
}

export interface LinkSkill {
  nodeId: string;
  linkType: string;
  /** Agent log score minus baseline log score. Positive = beat the baseline. */
  skill: number;
}

/**
 * Skill relative to a baseline forecast (market-implied odds or historical base rates).
 * Copying the baseline earns exactly zero.
 */
export function skillVsBaseline(agent: ChainScore, baseline: ChainScore): LinkSkill[] {
  const base = new Map(baseline.links.map((l) => [l.nodeId, l]));
  return agent.links.map((l) => {
    const b = base.get(l.nodeId);
    if (!b) throw new Error(`baseline has no score for ${l.nodeId}`);
    return { nodeId: l.nodeId, linkType: l.linkType, skill: l.logScore - b.logScore };
  });
}
