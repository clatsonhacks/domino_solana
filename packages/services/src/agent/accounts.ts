import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { keypairJson } from "@domino/solana";
import type { Condition } from "./scenario.js";

/**
 * Agent accounts: one Solana keypair per user that the Domino agent trades from on the user's
 * behalf, inside hard limits the user sets. When the user links a wallet (`owner`) and opens an
 * on-chain agent policy, trades go through the policy escrow and the program enforces the caps too. The user authenticates with an API key (shown once,
 * stored only as a hash); their public id is a prefix of that hash, so nothing personal is posted.
 */

export interface Limits {
  /** Max USDC per trade, in base units (6 decimals). */
  perTradeUnits: string;
  /** Max USDC spent per UTC day, in base units. */
  dailyUnits: string;
  /** If set, the agent may only trade these markets. */
  allowedMarkets?: string[];
  /** Market launches per UTC day (each opens a chain topic and a market, paid by the operator). */
  launchesPerDay: number;
  /** Kill switch: no writes at all while set. */
  killed: boolean;
}

export interface Rule {
  id: string;
  market: string;
  /** Event bitmap (states) as a decimal string, plus the readable form. */
  mask: string;
  event: Record<string, boolean>;
  /**
   * stop_loss / take_profit: sell `event` when its probability crosses `price`.
   * scenario: when every condition in `when` holds, `action` on `event` (the target).
   */
  kind: "stop_loss" | "take_profit" | "scenario";
  /** Trigger probability 0..1 (stop_loss / take_profit; 0 for scenario). */
  price: number;
  /** Shares to sell (or buy) when it fires (base units). */
  shares: string;
  createdAt: string;
  /** scenario: what must have happened (settled events, odds, news), all of them. */
  when?: Condition[];
  /** scenario: what the agent does then. "alert" only records and logs it. */
  action?: "buy" | "sell" | "alert";
  /** scenario buy: never pay more than this probability (0..1) per share. */
  maxPrice?: number;
  /** The rule in words, as set ("when X settles YES, buy 3 shares of Y"). */
  will?: string;
  /** scenario: the last check, one line per condition (shown to the user). */
  status?: string[];
  firedAt?: string;
  result?: string;
}

export interface AgentAccount {
  userId: string;
  apiKeyHash: string;
  label?: string;
  /** A short name the user (or the agent, from the first chat) gave this agent, like a chat title. */
  name?: string;
  /** What this agent is for, in one sentence; helps the user tell their agents apart and monitor them. */
  purpose?: string;
  /** Who wrote name and purpose: the user, or the agent summarising the first conversation. */
  profileBy?: "user" | "agent";
  network: "solana-devnet";
  /** The agent's public key (base58). */
  address: string;
  /** The agent's secret key, as a JSON array of 64 bytes. */
  privateKey: string;
  /** The user's own wallet, when linked: trades then go through that wallet's on-chain agent policy. */
  owner?: string;
  limits: Limits;
  usage: { day: string; spentUnits: string; launches: number };
  rules: Rule[];
  createdAt: string;
}

export const DEFAULT_LIMITS: Limits = {
  perTradeUnits: "10000000", // 10 USDC
  dailyUnits: "50000000", // 50 USDC
  launchesPerDay: 2,
  killed: false,
};

export const hashKey = (apiKey: string) => createHash("sha256").update(apiKey).digest("hex");
export const today = (now = new Date()) => now.toISOString().slice(0, 10);

export class AccountStore {
  private readonly file: string;
  constructor(dataDir: string) {
    this.file = join(dataDir, "agent-accounts.json");
  }

  private async all(): Promise<Record<string, AgentAccount>> {
    try {
      return JSON.parse(await readFile(this.file, "utf8")) as Record<string, AgentAccount>;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw e;
    }
  }

  private async write(all: Record<string, AgentAccount>): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    await rename(tmp, this.file);
  }

  /** New account and API key. The key is returned once and never stored in clear. */
  async create(label?: string, limits: Partial<Limits> = {}): Promise<{ account: AgentAccount; apiKey: string }> {
    const apiKey = `dmn_${randomBytes(24).toString("hex")}`;
    const apiKeyHash = hashKey(apiKey);
    const key = Keypair.generate();
    const account: AgentAccount = {
      userId: apiKeyHash.slice(0, 16),
      apiKeyHash,
      label,
      network: "solana-devnet",
      address: key.publicKey.toBase58(),
      privateKey: keypairJson(key),
      limits: { ...DEFAULT_LIMITS, ...limits },
      usage: { day: today(), spentUnits: "0", launches: 0 },
      rules: [],
      createdAt: new Date().toISOString(),
    };
    const all = await this.all();
    all[account.userId] = account;
    await this.write(all);
    return { account, apiKey };
  }

  /** Accounts created on a UTC day (to cap how much SOL and test USDC the operator gives away). */
  async createdOn(day = today()): Promise<number> {
    return Object.values(await this.all()).filter((a) => a.createdAt.slice(0, 10) === day).length;
  }

  async byApiKey(apiKey: string): Promise<AgentAccount | undefined> {
    const h = hashKey(apiKey);
    return Object.values(await this.all()).find((a) => a.apiKeyHash === h);
  }

  async get(userId: string): Promise<AgentAccount | undefined> {
    return (await this.all())[userId];
  }

  async list(): Promise<AgentAccount[]> {
    return Object.values(await this.all());
  }

  async save(account: AgentAccount): Promise<void> {
    const all = await this.all();
    all[account.userId] = account;
    await this.write(all);
  }
}

/** Why a write is refused, or undefined when it is allowed. Rolls the daily counters over first. */
export function checkTrade(account: AgentAccount, market: string, costUnits: bigint, now = new Date()): string | undefined {
  rollDay(account, now);
  const l = account.limits;
  if (l.killed) return "the kill switch is on for this account";
  if (l.allowedMarkets && !l.allowedMarkets.includes(market))
    return "this market is not on the account's allowed list";
  if (costUnits > BigInt(l.perTradeUnits)) return `cost ${fmt(costUnits)} USDC is over the per-trade limit of ${fmt(BigInt(l.perTradeUnits))}`;
  const after = BigInt(account.usage.spentUnits) + costUnits;
  if (after > BigInt(l.dailyUnits))
    return `this would bring today's spending to ${fmt(after)} USDC, over the daily limit of ${fmt(BigInt(l.dailyUnits))}`;
  return undefined;
}

export function recordSpend(account: AgentAccount, units: bigint, now = new Date()): void {
  rollDay(account, now);
  account.usage.spentUnits = (BigInt(account.usage.spentUnits) + units).toString();
}

export function checkLaunch(account: AgentAccount, now = new Date()): string | undefined {
  rollDay(account, now);
  if (account.limits.killed) return "the kill switch is on for this account";
  if (account.usage.launches >= account.limits.launchesPerDay) return `already launched ${account.usage.launches} market(s) today (limit ${account.limits.launchesPerDay})`;
  return undefined;
}

/** The owner's on-chain policy as the program stores it (caps in base units, day = unix day number). */
export interface PolicyLimits {
  perTradeCap: bigint;
  dailyCap: bigint;
  day: number;
  spentToday: bigint;
  killed: boolean;
  allowedMarkets: { toBase58(): string }[];
}

/**
 * When a wallet is linked, the program enforces the owner's policy; copy it onto the account so a
 * refusal names the owner's real caps and the kill switch stops the agent before it sends anything.
 */
export function applyPolicy(account: AgentAccount, p: PolicyLimits, now = new Date()): void {
  rollDay(account, now);
  account.limits.perTradeUnits = p.perTradeCap.toString();
  account.limits.dailyUnits = p.dailyCap.toString();
  account.limits.killed = p.killed;
  account.limits.allowedMarkets = p.allowedMarkets.length ? p.allowedMarkets.map((k) => k.toBase58()) : undefined;
  account.usage.spentUnits = p.day === Math.floor(now.getTime() / 86_400_000) ? p.spentToday.toString() : "0";
}

function rollDay(account: AgentAccount, now: Date): void {
  const d = today(now);
  if (account.usage.day !== d) account.usage = { day: d, spentUnits: "0", launches: 0 };
}

/** USDC base units as USDC, 2 decimals. */
export const fmt = (units: bigint) => (Number(units) / 1e6).toFixed(2);
