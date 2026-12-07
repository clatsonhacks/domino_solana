import { readFile } from "node:fs/promises";
import { z } from "zod";
import { keypairJson, loadKeypair } from "@domino/solana";

/** A signer from a keypair JSON array or a path to a keypair file. */
export function signerOf(source: string): Signer {
  const k = loadKeypair(source);
  return { accountId: k.publicKey.toBase58(), privateKey: keypairJson(k) };
}

const Env = z.object({
  SOLANA_RPC_URL: z.string().url().default("https://api.devnet.solana.com"),
  /**
   * Operator keypair (JSON byte array, or a path to one): creates topics, registers chains, creates
   * markets and pays for messages. Also baseline/resolver/grader unless those are set.
   */
  OPERATOR_KEY: z.string().min(1).default("keys/deployer-keypair.json"),
  RESOLVER_KEY: z.string().optional(),
  GRADER_KEY: z.string().optional(),
  /** Topic where agents self-register their identity; created by `domino registry:create`. */
  DOMINO_REGISTRY_TOPIC: z.string().optional(),
  DOMINO_DATA_DIR: z.string().default(".domino"),
  /** JSON file of agent accounts and keys (never committed). */
  DOMINO_AGENT_KEYS: z.string().default(".domino/agent-keys.json"),
  PYTH_HERMES_URL: z.string().url().default("https://hermes.pyth.network"),
  PYTH_API_KEY: z.string().optional(),
  /** Pyth Pro access token for the hosted MCP server (works on the free plan; prices delayed 15 min). Used instead of Hermes when set. */
  PYTH_PRO_ACCESS_TOKEN: z.string().optional(),
  PYTH_MCP_URL: z.string().url().optional(),
  /** JSON map of Hermes feed id -> MCP symbol, when a default symbol name does not resolve. */
  PYTH_MCP_SYMBOLS: z.string().optional(),
  /** Seconds to wait after a window closes before resolving price nodes (default 960 with MCP, else 0). */
  PYTH_DELAY_SEC: z.coerce.number().int().min(0).optional(),
  KALSHI_API_URL: z.string().url().default("https://api.elections.kalshi.com/trade-api/v2"),
  BLS_API_KEY: z.string().optional(),
  /** Reward pool per graded chain, in token base units (USDC has 6 decimals). */
  CHAIN_REWARD_UNITS: z.string().regex(/^\d+$/).default("20000000"),
  /** Trading agent's keypair: the key users name as their agent in their on-chain AgentPolicy. */
  TRADER_KEY: z.string().optional(),
  /** Forecasting LLM: "groq" or "claude". Default: groq when GROQ_API_KEY is set, else claude. */
  DOMINO_LLM: z.enum(["groq", "claude"]).optional(),
  GROQ_API_KEY: z.string().optional(),
  GROQ_MODEL: z.string().optional(),
  /** "off" stops the daemon from queuing hourly BTC chains (saves LLM quota and Pyth calls). */
  DOMINO_HOURLY: z.enum(["on", "off"]).optional(),
  /** Second leg of the hourly BTC chain the daemon keeps queued. */
  HOURLY_FOLLOWER: z.enum(["ETH", "SOL"]).optional(),
  /** Links an agent must be graded on before it is paid (default 8). */
  REWARD_MIN_LINKS: z.coerce.number().int().min(0).optional(),
  /** Shrinkage prior, in links, on cumulative skill (default 12). */
  REWARD_PRIOR_LINKS: z.coerce.number().min(0).optional(),
  /** Forecast this many minutes before a chain's commit deadline. */
  FORECAST_LEAD_MIN: z.coerce.number().positive().default(60),
  /** Skip web research in agent rounds (cheaper, faster). */
  DOMINO_SKIP_RESEARCH: z.enum(["0", "1"]).default("0"),
  API_PORT: z.coerce.number().int().positive().default(8787),
});
export type Env = z.infer<typeof Env>;

/** A Solana signer: its address and its secret key (JSON byte array). */
export interface Signer {
  accountId: string;
  privateKey: string;
}

const base58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const AgentKey = z.object({
  accountId: z.string().regex(base58),
  privateKey: z.string().min(1),
  /** Address that receives the agent's USDC rewards. */
  payee: z.string().regex(base58),
  name: z.string().optional(),
  model: z.string().optional(),
});
export const AgentKeys = z.record(z.string(), AgentKey);
export type AgentKeys = z.infer<typeof AgentKeys>;

export interface Config {
  env: Env;
  operator: Signer;
  resolver: Signer;
  grader: Signer;
  agents: AgentKeys;
  /** Trading agent signer, when configured. */
  trader?: Signer;
}

export async function loadConfig(raw: NodeJS.ProcessEnv = process.env): Promise<Config> {
  const env = Env.parse(raw);
  const operator = signerOf(env.OPERATOR_KEY);
  const pick = (key?: string): Signer => (key ? signerOf(key) : operator);
  let agents: AgentKeys = {};
  try {
    agents = AgentKeys.parse(JSON.parse(await readFile(env.DOMINO_AGENT_KEYS, "utf8")));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return {
    env,
    operator,
    resolver: pick(env.RESOLVER_KEY),
    grader: pick(env.GRADER_KEY),
    agents,
    trader: env.TRADER_KEY ? signerOf(env.TRADER_KEY) : undefined,
  };
}
