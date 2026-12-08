import type { ChainSpec } from "./spec.js";
import { parentsOf, topoOrder } from "./spec.js";
import type { ChainForecast } from "./forecast.js";
import type { Outcomes } from "./scoring.js";

/**
 * Current probability of every node, given whatever has resolved so far.
 * Resolved nodes are 1 or 0. An unresolved node's probability is
 *   P(node) = P(parent) * P(node|parent) + (1 - P(parent)) * P(node|not parent)
 * so when an upstream node resolves, every downstream probability updates at once.
 */
export function currentProbabilities(
  spec: ChainSpec,
  forecast: ChainForecast,
  outcomes: Outcomes = {},
): Record<string, number> {
  const p: Record<string, number> = {};
  for (const node of topoOrder(spec)) {
    const resolved = outcomes[node.id];
    if (resolved !== undefined) {
      p[node.id] = resolved ? 1 : 0;
      continue;
    }
    if (node.parent === null) {
      p[node.id] = forecast.root.p;
      continue;
    }
    const link = forecast.links[node.id];
    if (!link) throw new Error(`forecast has no link for ${node.id}`);
    // With several parents the condition is "all happened"; treated as independent here (an approximation; the
    // market maker prices the exact joint).
    let pp = 1;
    for (const id of parentsOf(node)) {
      const q = p[id];
      if (q === undefined) throw new Error(`parent ${id} not computed before ${node.id}`);
      pp *= q;
    }
    p[node.id] = pp * link.pGivenParent + (1 - pp) * link.pGivenNotParent;
  }
  return p;
}

/** How much each node's probability moved between two states of knowledge. */
export function probabilityShift(
  before: Record<string, number>,
  after: Record<string, number>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, a] of Object.entries(after)) out[id] = a - (before[id] ?? a);
  return out;
}
