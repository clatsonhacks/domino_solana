import { ChainForecast, ChainSpec } from "@domino/core";
import { z } from "zod";

/**
 * Wire schemas for every Domino topic message. Topics are open (anyone can submit), so nothing
 * read from a topic is trusted until it passes these: a malformed message is dropped at decode
 * time instead of crashing the ledger, the grader or the dashboard.
 */
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const id = z.string().min(1).max(64);
const finite = z.number().finite();
const prob = finite.min(0).max(1);
const text = (n: number) => z.string().max(n);
/** Base58 Solana address (32 bytes) and transaction signature (64 bytes). */
const address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
const signature = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,90}$/);

const Register = z.object({ type: z.literal("register"), spec: ChainSpec, specHash: hex64 });
const Commit = z.object({ type: z.literal("commit"), chainId: id, agentId: id, hash: hex64 });
const Reveal = z.object({ type: z.literal("reveal"), chainId: id, agentId: id, forecast: ChainForecast, salt: hex64 });
const Resolution = z.object({
  type: z.literal("resolution"),
  chainId: id,
  nodeId: id,
  resolution: z.discriminatedUnion("status", [
    z.object({ status: z.literal("resolved"), happened: z.boolean(), detail: text(2000) }),
    z.object({ status: z.literal("invalid"), reason: text(2000) }),
    z.object({ status: z.literal("needs_review"), reason: text(2000) }),
  ]),
  evidence: z.array(z.object({ source: text(200), publishTime: finite, updateHash: text(200), price: finite })).max(16),
});
const Grade = z.object({
  type: z.literal("grade"),
  chainId: id,
  agentId: id,
  total: finite,
  links: z.array(z.object({ nodeId: id, linkType: text(100), logScore: finite, skill: finite })).max(16),
  rewardUnits: z.string().regex(/^\d{1,30}$/),
  trackRecord: z.object({ links: z.number().int().min(0), skill: finite, weight: finite }).optional(),
});
const Agent = z.object({
  type: z.literal("agent"),
  agentId: id,
  accountId: address,
  payee: address,
  name: text(80),
  role: z.enum(["specialist", "critic", "baseline", "trader", "resolver", "grader"]),
  model: text(80).optional(),
  profileUri: text(300).optional(),
});
const Trade = z
  .object({
    type: z.literal("trade"),
    chainId: id,
    nodeId: id,
    action: z.enum(["buy", "sell", "abstain"]),
    reason: text(600),
    probability: prob,
    tokenIn: text(40).optional(),
    tokenOut: text(40).optional(),
    amountIn: text(40).optional(),
    txId: text(100).optional(),
  })
  .passthrough();
const Payout = z.object({
  type: z.literal("payout"),
  chainId: id,
  agentId: id,
  gradeSeq: z.number().int().positive(),
  status: z.enum(["requested", "approved", "executed", "rejected", "cancelled"]),
  amountUnits: z.string().regex(/^\d{1,30}$/),
  txSig: signature.optional(),
  detail: text(600).optional(),
});

const Action = z.object({
  type: z.literal("action"),
  user: z.string().regex(/^[0-9a-f]{8,64}$/),
  tool: id,
  chainId: id.optional(),
  network: text(40).optional(),
  market: address.optional(),
  summary: text(400),
  txHash: signature.optional(),
  amountUnits: z.string().regex(/^\d{1,30}$/).optional(),
});

export const MESSAGE_SCHEMAS = {
  register: Register,
  commit: Commit,
  reveal: Reveal,
  resolution: Resolution,
  grade: Grade,
  agent: Agent,
  trade: Trade,
  payout: Payout,
  action: Action,
} as const;

export type MessageType = keyof typeof MESSAGE_SCHEMAS;

/** True when `value` is a well-formed message of its declared type. */
export function isValidMessage(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const t = (value as { type?: unknown }).type;
  if (typeof t !== "string" || !(t in MESSAGE_SCHEMAS)) return false;
  return MESSAGE_SCHEMAS[t as MessageType].safeParse(value).success;
}
