import { z } from "zod";

/**
 * A chain spec is pre-registered on Solana (domino_registry) before any forecast is made.
 * Nothing in it may change afterwards: data sources, thresholds and
 * windows are fixed so the resolver cannot pick outcomes after the fact.
 */

const isoTime = z.string().datetime({ offset: true });

/** Price move of a Pyth feed over a fixed window. */
export const PythMoveSource = z.object({
  kind: z.literal("pyth_move"),
  /** Pyth price feed id (hex, 0x-prefixed). */
  feedId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  /** Human-readable symbol, e.g. "FX.USDXY". Informational only. */
  symbol: z.string(),
  direction: z.enum(["up", "down"]),
  /**
   * Threshold for the move. "pct" = percent move; "abs" = change in price units
   * (e.g. 0.05 for a 5bp move in a yield quoted in %); "sigma" = multiple of the
   * realised volatility supplied at resolution.
   */
  threshold: z.discriminatedUnion("unit", [
    z.object({ unit: z.literal("pct"), value: z.number().positive() }),
    z.object({ unit: z.literal("abs"), value: z.number().positive() }),
    z.object({ unit: z.literal("sigma"), value: z.number().positive() }),
  ]),
  /** Reject price prints whose confidence interval exceeds this fraction of price. */
  maxConfidenceRatio: z.number().positive().default(0.005),
});

/** Change in a Kalshi market's implied probability over a fixed window. */
export const KalshiShiftSource = z.object({
  kind: z.literal("kalshi_shift"),
  marketTicker: z.string(),
  direction: z.enum(["up", "down"]),
  /** Minimum change in implied probability, in percentage points. */
  minChangePp: z.number().positive(),
});

/** A published statistic (e.g. BLS CPI) compared with a threshold. */
export const ReleaseValueSource = z.object({
  kind: z.literal("release_value"),
  /** Where the value is published, e.g. "BLS CUUR0000SA0 YoY". */
  series: z.string(),
  comparator: z.enum([">", ">=", "<", "<="]),
  value: z.number(),
});

/**
 * How a news event is settled by the multi-source oracle: which sources count, how many
 * independent publishers are needed, and what counts as YES. Fixed at registration.
 */
export const NewsPolicy = z.object({
  /** What counts as YES, in words. */
  yesIf: z.string().min(10),
  /** A quotation must name at least one of these. */
  mustMention: z.array(z.string().min(2)).min(1).max(12),
  /** Captured items must mention one of these to be read. */
  topics: z.array(z.string().min(2)).min(1).max(12),
  /** Registered tier-1 sources whose own word decides alone. */
  primary: z.array(z.string()).max(6).default([]),
  /** Independent news publishers needed without a primary source. */
  minIndependent: z.number().int().min(2).max(6).default(2),
  /** After the window, no report by any watched source counts as NO. */
  noByAbsence: z.boolean().default(true),
  /** Minutes a primary page must stand unchanged before it decides. */
  correctionWindowMin: z.number().int().min(0).max(1440).default(60),
  /** Hours after the window to keep trying before the event cannot be known (market voided). */
  giveUpHours: z.number().min(1).max(168).default(24),
});

/** A judgment call. Settles by independent resolvers: the news oracle's readers when a policy is given, else the held review path. */
export const JudgmentSource = z.object({
  kind: z.literal("judgment"),
  question: z.string(),
  /** Number of independent resolvers that must agree. */
  resolversRequired: z.number().int().min(2).default(2),
  /** Settle from registered news and official sources (see the oracle package). */
  news: NewsPolicy.optional(),
});

export const NodeSource = z.discriminatedUnion("kind", [
  PythMoveSource,
  KalshiShiftSource,
  ReleaseValueSource,
  JudgmentSource,
]);

export const ChainNode = z.object({
  id: z.string().regex(/^[a-z0-9_]+$/),
  label: z.string(),
  /** Parent node id; null for the root. Chains are trees: one parent per node. */
  parent: z.string().nullable(),
  /**
   * Further parents, for an event that depends on several earlier ones (a chain that branches and joins again, 1-2-1).
   * The link then reads "if every parent happened" vs "if not": the forecast keeps the same two numbers per link.
   */
  also: z.array(z.string()).optional(),
  /** Link type used for per-link-type report cards, e.g. "yield->dxy". */
  linkType: z.string(),
  source: NodeSource,
  window: z.object({ start: isoTime, end: isoTime }),
});

export const ChainSpec = z
  .object({
    id: z.string().regex(/^[a-z0-9_-]+$/),
    title: z.string(),
    /** Forecasts must be committed before this time. */
    commitDeadline: isoTime,
    /** At most 8 nodes, so a full reveal (with rationales) always stays small enough to hash and store off-chain cheaply. */
    nodes: z.array(ChainNode).min(1).max(8),
  })
  .superRefine((spec, ctx) => {
    const byId = new Map(spec.nodes.map((n) => [n.id, n]));
    if (byId.size !== spec.nodes.length) {
      ctx.addIssue({ code: "custom", message: "duplicate node id" });
    }
    const roots = spec.nodes.filter((n) => n.parent === null);
    if (roots.length !== 1) {
      ctx.addIssue({ code: "custom", message: `expected exactly one root, found ${roots.length}` });
    }
    for (const node of spec.nodes) {
      const start = Date.parse(node.window.start);
      const end = Date.parse(node.window.end);
      if (!(end > start)) {
        ctx.addIssue({ code: "custom", message: `node ${node.id}: window end must be after start` });
      }
      if (node.parent === null) {
        if (Date.parse(spec.commitDeadline) > start) {
          ctx.addIssue({ code: "custom", message: "commit deadline must be at or before the root window start" });
        }
        continue;
      }
      const parent = byId.get(node.parent);
      if (!parent) {
        ctx.addIssue({ code: "custom", message: `node ${node.id}: unknown parent ${node.parent}` });
        continue;
      }
      // A child's window must start after its parent's window closes,
      // so the parent's outcome is known before the child is measured.
      if (start < Date.parse(parent.window.end)) {
        ctx.addIssue({
          code: "custom",
          message: `node ${node.id}: window starts before parent ${parent.id} window ends`,
        });
      }
      for (const id of node.also ?? []) {
        const other = byId.get(id);
        if (!other || id === node.id || id === node.parent) {
          ctx.addIssue({ code: "custom", message: `node ${node.id}: bad extra parent ${id}` });
        } else if (start < Date.parse(other.window.end)) {
          ctx.addIssue({ code: "custom", message: `node ${node.id}: window starts before parent ${id} window ends` });
        }
      }
    }
    // Reject cycles.
    for (const node of spec.nodes) {
      const seen = new Set<string>();
      let cur: string | null = node.id;
      while (cur !== null) {
        if (seen.has(cur)) {
          ctx.addIssue({ code: "custom", message: `cycle through node ${node.id}` });
          break;
        }
        seen.add(cur);
        cur = byId.get(cur)?.parent ?? null;
      }
    }
    // Extra parents must not lead back to the node either.
    const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
      if (from === target) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      const n = byId.get(from);
      return !!n && parentsOf(n).some((p) => reaches(p, target, seen));
    };
    for (const node of spec.nodes) {
      if ((node.also ?? []).some((p) => reaches(p, node.id))) ctx.addIssue({ code: "custom", message: `cycle through node ${node.id}` });
    }
  });

/** Every parent of a node: its parent, then any extra parents (empty for the root). */
export function parentsOf(node: { parent: string | null; also?: string[] }): string[] {
  return node.parent === null ? [] : [node.parent, ...(node.also ?? [])];
}

/**
 * Whether a node's condition held: every parent happened. undefined while any parent is unknown.
 * For a one-parent node this is just the parent's outcome.
 */
export function parentsHappened(node: { parent: string | null; also?: string[] }, outcome: (id: string) => boolean | undefined): boolean | undefined {
  let all = true;
  for (const p of parentsOf(node)) {
    const o = outcome(p);
    if (o === undefined) return undefined;
    all &&= o;
  }
  return all;
}

export type NodeSource = z.infer<typeof NodeSource>;
export type NewsPolicy = z.infer<typeof NewsPolicy>;
export type ChainNode = z.infer<typeof ChainNode>;
export type ChainSpec = z.infer<typeof ChainSpec>;

export function parseChainSpec(input: unknown): ChainSpec {
  return ChainSpec.parse(input);
}

/** Nodes ordered so every parent comes before its children. */
export function topoOrder(spec: ChainSpec): ChainNode[] {
  const children = new Map<string | null, ChainNode[]>();
  for (const n of spec.nodes) {
    const list = children.get(n.parent) ?? [];
    list.push(n);
    children.set(n.parent, list);
  }
  // Breadth first from the root (for a tree this is the order markets have always used); a node with extra
  // parents waits until all of them are placed.
  const out: ChainNode[] = [];
  const placed = new Set<string>();
  const queue = [...(children.get(null) ?? [])];
  const waiting: ChainNode[] = [];
  const ready = (n: ChainNode) => (n.also ?? []).every((p) => placed.has(p));
  while (queue.length > 0) {
    const n = queue.shift()!;
    if (!ready(n)) {
      waiting.push(n);
      continue;
    }
    out.push(n);
    placed.add(n.id);
    queue.push(...(children.get(n.id) ?? []));
    for (let i = waiting.length - 1; i >= 0; i--) if (ready(waiting[i]!)) queue.push(...waiting.splice(i, 1));
  }
  return out;
}
