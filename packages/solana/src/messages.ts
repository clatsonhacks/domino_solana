import {
  canonicalJson,
  sha256Hex,
  type ChainSpec,
  type CommitMessage,
  type Resolution,
  type RevealMessage,
} from "@domino/core";
import { isValidMessage } from "./schema.js";

/**
 * Every message on a chain's topic (an on-chain Memo log on Solana). In order of the chain's life:
 * register -> commit (before deadline) -> resolution (per node) -> reveal -> grade.
 */
export interface RegisterMessage {
  type: "register";
  spec: ChainSpec;
  specHash: string;
}

export interface ResolutionMessage {
  type: "resolution";
  chainId: string;
  nodeId: string;
  resolution: Resolution;
  evidence: { source: string; publishTime: number; updateHash: string; price: number }[];
}

export interface GradeMessage {
  type: "grade";
  chainId: string;
  agentId: string;
  /** Joint log score and per-link skill vs baseline. */
  total: number;
  links: { nodeId: string; linkType: string; logScore: number; skill: number }[];
  /** Reward in token base units (e.g. USDC 6 decimals) to be relayed to the treasury. */
  rewardUnits: string;
  /** Cumulative track record the reward weight was computed from (auditable). */
  trackRecord?: { links: number; skill: number; weight: number };
}

/**
 * Agent identity, posted to the registry topic by the agent's own account (self-registration),
 * so the account that pays for the message is the account bound to the agent id.
 */
export interface AgentMessage {
  type: "agent";
  agentId: string;
  /** Solana address that signs (and pays for) this agent's commits and reveals. */
  accountId: string;
  /** Solana address that receives this agent's USDC rewards. */
  payee: string;
  name: string;
  role: "specialist" | "critic" | "baseline" | "trader" | "resolver" | "grader";
  model?: string;
  /** Optional profile URI. */
  profileUri?: string;
}

/** A trading agent decision (including abstentions), posted before or with execution. */
export interface TradeMessage {
  type: "trade";
  chainId: string;
  /** Node whose window the trade targets. */
  nodeId: string;
  action: "buy" | "sell" | "abstain";
  reason: string;
  /** Consensus probability of the node at decision time (after upstream resolutions). */
  probability: number;
  tokenIn?: string;
  tokenOut?: string;
  amountIn?: string;
  /** Solana transaction signature once executed. */
  txId?: string;
}

/** Status of the reward payout for a grade, paid in USDC on Solana. */
export interface PayoutMessage {
  type: "payout";
  chainId: string;
  agentId: string;
  /** Sequence number of the grade message being paid. */
  gradeSeq: number;
  status: "requested" | "approved" | "executed" | "rejected" | "cancelled";
  amountUnits: string;
  /** Solana transaction signature of the payout. */
  txSig?: string;
  detail?: string;
}

/**
 * Something an agent did for a user (a trade, a redeem, a market launch, a rule firing), posted by
 * the operator to the chain's topic so every action taken on someone's behalf is auditable.
 */
export interface ActionMessage {
  type: "action";
  /** Pseudonymous user id (hash of the user's key), never personal data. */
  user: string;
  tool: string;
  chainId?: string;
  network?: string;
  market?: string;
  summary: string;
  txHash?: string;
  /** Collateral moved, in base units (6 decimals). */
  amountUnits?: string;
}

export type DominoMessage =
  | RegisterMessage
  | CommitMessage
  | RevealMessage
  | ResolutionMessage
  | GradeMessage
  | AgentMessage
  | TradeMessage
  | PayoutMessage
  | ActionMessage;

export function specHash(spec: ChainSpec): string {
  return sha256Hex(canonicalJson(spec));
}

export function makeRegister(spec: ChainSpec): RegisterMessage {
  return { type: "register", spec, specHash: specHash(spec) };
}

export function encodeMessage(msg: DominoMessage): Uint8Array {
  return new TextEncoder().encode(canonicalJson(msg));
}

/**
 * Decode and validate one message. Returns null for anything that is not a well-formed Domino
 * message, so a malicious or buggy submitter cannot break readers. The original object is
 * returned (not the schema's parsed copy) so hashes over it stay exact.
 */
export function decodeMessage(bytes: Uint8Array | string): DominoMessage | null {
  try {
    const text = typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes);
    const parsed = JSON.parse(text) as unknown;
    return isValidMessage(parsed) ? (parsed as DominoMessage) : null;
  } catch {
    return null;
  }
}
