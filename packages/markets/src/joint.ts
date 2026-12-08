import { parentsHappened, topoOrder, type ChainForecast, type ChainNode, type ChainSpec } from "@domino/core";

export const WAD = 10n ** 18n;
export const MAX_NODES = 6;

/** Node order used by the contract: bit i of a state is node i, parents before children. */
export function nodeOrder(spec: ChainSpec): ChainNode[] {
  const order = topoOrder(spec);
  if (order.length > MAX_NODES) throw new Error(`a market covers at most ${MAX_NODES} events, this chain has ${order.length}`);
  return order;
}

export interface JointOptions {
  /** Smallest opening probability of any state (the contract requires at least 0.1%). Default 0.4%. */
  floor?: number;
}

/**
 * Opening prices: the joint probability of every path through the chain implied by a forecast.
 * State s has bit i set when node i happened; P(s) = P(root outcome) times, for every other node,
 * P(node outcome | its parent's outcome in s). Probabilities are floored (so the maker's worst-case
 * loss stays bounded), renormalised, and returned as WAD integers that sum to exactly 1e18.
 */
export function jointProbabilities(spec: ChainSpec, forecast: ChainForecast, opts: JointOptions = {}): bigint[] {
  const order = nodeOrder(spec);
  const index = new Map(order.map((n, i) => [n.id, i]));
  const n = order.length;
  const floor = opts.floor ?? 0.004;
  if (floor * 2 ** n >= 1) throw new Error("floor too large for this many states");
  const probs: number[] = [];
  for (let s = 0; s < 2 ** n; s++) {
    let p = 1;
    for (let i = 0; i < n; i++) {
      const node = order[i]!;
      const happened = ((s >> i) & 1) === 1;
      let pYes: number;
      if (node.parent === null) {
        pYes = forecast.root.p;
      } else {
        const link = forecast.links[node.id];
        if (!link) throw new Error(`forecast has no link for node ${node.id}`);
        // every parent happened in this state (one parent for most chains; several where branches join)
        const parentHappened = parentsHappened(node, (id) => ((s >> index.get(id)!) & 1) === 1)!;
        pYes = parentHappened ? link.pGivenParent : link.pGivenNotParent;
      }
      p *= happened ? pYes : 1 - pYes;
    }
    probs.push(p);
  }
  // floor, then renormalise; repeat until stable so the floor holds after renormalising
  let out = probs;
  for (let iter = 0; iter < 20; iter++) {
    const clamped = out.map((p) => Math.max(p, floor));
    const sum = clamped.reduce((a, b) => a + b, 0);
    out = clamped.map((p) => p / sum);
    if (Math.min(...out) >= floor * 0.999) break;
  }
  const wad = out.map((p) => BigInt(Math.floor(p * 1e18)));
  const total = wad.reduce((a, b) => a + b, 0n);
  // put the rounding residue on the most likely state
  let big = 0;
  for (let i = 1; i < wad.length; i++) if (wad[i]! > wad[big]!) big = i;
  wad[big] = wad[big]! + (WAD - total);
  return wad;
}

/** Bitmap of the states in which every listed node outcome holds (AND of terms). */
export function eventMask(nodeCount: number, terms: { node: number; happened: boolean }[]): bigint {
  let mask = 0n;
  for (let s = 0; s < 2 ** nodeCount; s++) {
    if (terms.every((t) => (((s >> t.node) & 1) === 1) === t.happened)) mask |= 1n << BigInt(s);
  }
  return mask;
}

/** Marginal P(node happened) from state probabilities (WAD) and an alive bitmap. */
export function marginal(nodeCount: number, node: number, statePrices: bigint[]): bigint {
  let sum = 0n;
  for (let s = 0; s < 2 ** nodeCount; s++) if ((s >> node) & 1) sum += statePrices[s] ?? 0n;
  return sum;
}

/** Human description of a state, e.g. "BTC down ≥ 0.75% ✓, ETH down ≥ 1% ✗". */
export function describeState(order: ChainNode[], s: number): string {
  return order.map((n, i) => `${n.label} ${(s >> i) & 1 ? "✓" : "✗"}`).join(", ");
}
