import {
  type ChainNode,
  type Resolution,
  resolvePythMove,
} from "@domino/core";
import type { PriceSource } from "./pyth.js";

export interface NodeEvidence {
  nodeId: string;
  resolution: Resolution;
  /** Hashes of the signed oracle updates used, so anyone can re-check the outcome. */
  evidence: { source: string; publishTime: number; updateHash: string; price: number }[];
}

export interface ResolveOptions {
  /** Max seconds between a print and the window boundary it stands for. */
  maxStalenessSec?: number;
  /** Realised volatility for sigma thresholds (computed by the caller over a pre-registered lookback). */
  sigma?: number;
}

/**
 * Resolve a price node from Pyth prints at the node's pre-registered window boundaries.
 * The resolver cannot choose which prints count: it asks Hermes for the first print at or
 * after each boundary and rejects stale or low-confidence prints.
 */
export async function resolvePriceNode(
  node: ChainNode,
  pyth: PriceSource,
  opts: ResolveOptions = {},
): Promise<NodeEvidence> {
  if (node.source.kind !== "pyth_move") throw new Error(`node ${node.id} is not a Pyth price node`);
  const startSec = Date.parse(node.window.start) / 1000;
  const endSec = Date.parse(node.window.end) / 1000;
  const [start] = await pyth.at([node.source.feedId], startSec);
  const [end] = await pyth.at([node.source.feedId], endSec);
  if (!start || !end) throw new Error(`missing prints for ${node.id}`);
  const resolution = resolvePythMove(node.source, {
    start,
    end,
    sigma: opts.sigma,
    maxStalenessSec: opts.maxStalenessSec ?? 60,
    windowStartSec: startSec,
    windowEndSec: endSec,
  });
  return {
    nodeId: node.id,
    resolution,
    evidence: [start, end].map((p) => ({
      source: `pyth:${node.source.kind === "pyth_move" ? node.source.symbol : ""}`,
      publishTime: p.publishTime,
      updateHash: p.updateHash,
      price: p.price,
    })),
  };
}
