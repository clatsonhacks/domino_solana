import { sha256 } from "@noble/hashes/sha2.js";
import { MAX_NODES } from "./joint.js";
import { PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, TransactionInstruction, type AccountMeta } from "@solana/web3.js";

/**
 * Low-level client for the domino_market program: PDAs, instruction encoding and account decoding.
 * Accounts and arguments are Borsh, as Anchor lays them out; no IDL is needed at runtime.
 */

export const PROGRAM_ID = new PublicKey("49XEAF6YUSYQaWdLt96SyJwvbHnNMydCda9JnocYZSWC");
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
/** Pyth price-feed accounts that Pyth keeps updated on chain (shard 0). */
export const PYTH_PUSH_ORACLE_ID = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

export const MAX_STATES = 64;
export const MAX_ALLOWED_MARKETS = 8;
export const PPB = 1_000_000_000;
export const MIN_PPB = 1_000;

export const STATUS = { 1: "open", 2: "settled", 3: "cancelled" } as const;
export type MarketStatus = (typeof STATUS)[keyof typeof STATUS];
export const NODE_KIND = { attested: 0, pythMove: 1 } as const;

const enc = new TextEncoder();
const disc = (prefix: string, name: string) => sha256(enc.encode(`${prefix}:${name}`)).slice(0, 8);
export const ixDisc = (name: string) => disc("global", name);
export const accountDisc = (name: string) => disc("account", name);

export const hashChainId = (chainId: string) => sha256(enc.encode(chainId));

// ------------------------------------------------------------------ PDAs

const pda = (seeds: (Uint8Array | Buffer)[], program = PROGRAM_ID) => PublicKey.findProgramAddressSync(seeds, program)[0];
const s = (x: string) => Buffer.from(x);

export const configPda = () => pda([s("dm:config")]);
export const marketPda = (creator: PublicKey, chainId: string) => pda([s("dm:market"), creator.toBuffer(), hashChainId(chainId)]);
export const vaultPda = (market: PublicKey) => pda([s("dm:vault"), market.toBuffer()]);
export const positionPda = (market: PublicKey, owner: PublicKey) => pda([s("dm:pos"), market.toBuffer(), owner.toBuffer()]);
export const policyPda = (owner: PublicKey, agent: PublicKey) => pda([s("dm:agent"), owner.toBuffer(), agent.toBuffer()]);
export const escrowPda = (policy: PublicKey) => pda([s("dm:escrow"), policy.toBuffer()]);
export const bookPda = (market: PublicKey) => pda([s("dm:book"), market.toBuffer()]);
export const backerPda = (market: PublicKey, owner: PublicKey) => pda([s("dm:backer"), market.toBuffer(), owner.toBuffer()]);
export const ataOf = (owner: PublicKey, mint: PublicKey) => pda([owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()], ATA_PROGRAM_ID);
/** Pyth's on-chain price account for a feed id (hex, with or without 0x). */
export function pythFeedAccount(feedId: string, shard = 0): PublicKey {
  const sh = Buffer.alloc(2);
  sh.writeUInt16LE(shard);
  return pda([sh, Buffer.from(feedId.replace(/^0x/, ""), "hex")], PYTH_PUSH_ORACLE_ID);
}

// ------------------------------------------------------------------ Borsh

class W {
  private parts: Buffer[] = [];
  bytes(b: Uint8Array) {
    this.parts.push(Buffer.from(b));
    return this;
  }
  u8(v: number) {
    return this.bytes(Uint8Array.of(v));
  }
  bool(v: boolean) {
    return this.u8(v ? 1 : 0);
  }
  u16(v: number) {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(v);
    return this.bytes(b);
  }
  u32(v: number) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(v);
    return this.bytes(b);
  }
  u64(v: bigint | number) {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(v));
    return this.bytes(b);
  }
  i64(v: bigint | number) {
    const b = Buffer.alloc(8);
    b.writeBigInt64LE(BigInt(v));
    return this.bytes(b);
  }
  done() {
    return Buffer.concat(this.parts);
  }
}

class R {
  o = 8; // skip the account discriminator
  constructor(private readonly d: Buffer) {}
  u8() {
    return this.d.readUInt8(this.o++);
  }
  bool() {
    return this.u8() === 1;
  }
  u16() {
    const v = this.d.readUInt16LE(this.o);
    this.o += 2;
    return v;
  }
  u32() {
    const v = this.d.readUInt32LE(this.o);
    this.o += 4;
    return v;
  }
  i32() {
    const v = this.d.readInt32LE(this.o);
    this.o += 4;
    return v;
  }
  u64() {
    const v = this.d.readBigUInt64LE(this.o);
    this.o += 8;
    return v;
  }
  i64() {
    const v = this.d.readBigInt64LE(this.o);
    this.o += 8;
    return v;
  }
  i128() {
    const lo = this.d.readBigUInt64LE(this.o);
    const hi = this.d.readBigInt64LE(this.o + 8);
    this.o += 16;
    return (hi << 64n) + lo;
  }
  bytes(n: number) {
    const v = this.d.subarray(this.o, this.o + n);
    this.o += n;
    return Uint8Array.from(v);
  }
  key() {
    return new PublicKey(this.bytes(32));
  }
}

// ------------------------------------------------------------------ accounts

export interface NodeRule {
  kind: number;
  feedId: Uint8Array;
  /** 0 = down, 1 = up. */
  direction: number;
  thresholdBps: number;
  maxConfBps: number;
  maxSkewS: number;
  windowStart: number;
  windowEnd: number;
}

export interface MarketAccount {
  address: PublicKey;
  creator: PublicKey;
  collateralMint: PublicKey;
  chainIdHash: Uint8Array;
  specHash: Uint8Array;
  b: bigint;
  feeBps: number;
  nNodes: number;
  status: MarketStatus;
  live: bigint;
  resolvedMask: number;
  outcomeMask: number;
  finalState: number;
  nodes: NodeRule[];
  startPrice: bigint[];
  startExpo: number[];
  /** Q60 log-weight per state. */
  weights: bigint[];
  totalShares: bigint[];
  subsidy: bigint;
  feesAccrued: bigint;
  /** Set at settlement / cancel: what the maker kept, and the fees. */
  creatorClaim: bigint;
  feeClaim: bigint;
  creatorClaimed: boolean;
  feeClaimed: boolean;
  createdAt: number;
  lastWindowEnd: number;
}

function readRule(r: R): NodeRule {
  return {
    kind: r.u8(),
    feedId: r.bytes(32),
    direction: r.u8(),
    thresholdBps: r.u32(),
    maxConfBps: r.u16(),
    maxSkewS: r.u32(),
    windowStart: Number(r.i64()),
    windowEnd: Number(r.i64()),
  };
}

export function decodeMarket(address: PublicKey, data: Buffer): MarketAccount {
  const r = new R(data);
  const creator = r.key();
  const collateralMint = r.key();
  const chainIdHash = r.bytes(32);
  const specHash = r.bytes(32);
  const b = r.u64();
  const feeBps = r.u16();
  const nNodes = r.u8();
  const status = STATUS[r.u8() as 1 | 2 | 3] ?? "open";
  const live = r.u64();
  const resolvedMask = r.u8();
  const outcomeMask = r.u8();
  const finalState = r.u8();
  const nodes = Array.from({ length: MAX_NODES }, () => readRule(r)).slice(0, nNodes);
  const startPrice = Array.from({ length: MAX_NODES }, () => r.i64());
  const startExpo = Array.from({ length: MAX_NODES }, () => r.i32());
  const weights = Array.from({ length: MAX_STATES }, () => r.i128()).slice(0, 1 << nNodes);
  const totalShares = Array.from({ length: MAX_STATES }, () => r.u64()).slice(0, 1 << nNodes);
  const subsidy = r.u64();
  const feesAccrued = r.u64();
  r.u64(); // pos_spent
  const creatorClaim = r.u64();
  const feeClaim = r.u64();
  r.u64(); // refund_scale
  const creatorClaimed = r.bool();
  const feeClaimed = r.bool();
  const createdAt = Number(r.i64());
  const lastWindowEnd = Number(r.i64());
  return {
    address,
    creator,
    collateralMint,
    chainIdHash,
    specHash,
    b,
    feeBps,
    nNodes,
    status,
    live,
    resolvedMask,
    outcomeMask,
    finalState,
    nodes,
    startPrice,
    startExpo,
    weights,
    totalShares,
    subsidy,
    feesAccrued,
    creatorClaim,
    feeClaim,
    creatorClaimed,
    feeClaimed,
    createdAt,
    lastWindowEnd,
  };
}

export interface PositionAccount {
  market: PublicKey;
  owner: PublicKey;
  shares: bigint[];
  spent: bigint;
  refunded: boolean;
}

export function decodePosition(data: Buffer): PositionAccount {
  const r = new R(data);
  return { market: r.key(), owner: r.key(), shares: Array.from({ length: MAX_STATES }, () => r.u64()), spent: r.i64(), refunded: r.bool() };
}

export interface PolicyAccount {
  address: PublicKey;
  owner: PublicKey;
  agent: PublicKey;
  collateralMint: PublicKey;
  perTradeCap: bigint;
  dailyCap: bigint;
  day: number;
  spentToday: bigint;
  killed: boolean;
  allowedMarkets: PublicKey[];
  totalTrades: bigint;
}

export function decodePolicy(address: PublicKey, data: Buffer): PolicyAccount {
  const r = new R(data);
  const owner = r.key();
  const agent = r.key();
  const collateralMint = r.key();
  const perTradeCap = r.u64();
  const dailyCap = r.u64();
  const day = Number(r.i64());
  const spentToday = r.u64();
  const killed = r.bool();
  const allowedMarkets = Array.from({ length: MAX_ALLOWED_MARKETS }, () => r.key()).filter((k) => !k.equals(PublicKey.default));
  const totalTrades = r.u64();
  return { address, owner, agent, collateralMint, perTradeCap, dailyCap, day, spentToday, killed, allowedMarkets, totalTrades };
}

export interface ConfigAccount {
  admin: PublicKey;
  resolver: PublicKey;
  feeRecipient: PublicKey;
}

/** Earnings book: owners split 40% of the fees, stakes (house + backers) split the maker's result plus 40%, the protocol takes 20%. */
export const OWNERS_FEE_BPS = 4_000;
export const LP_FEE_BPS = 4_000;
export const PROTOCOL_FEE_BPS = 2_000;
export const BOOK_ROLE = { owner: 0, house: 1, backer: 2, protocol: 3 } as const;
export type BookRole = keyof typeof BOOK_ROLE;

export interface BookAccount {
  address: PublicKey;
  market: PublicKey;
  owners: { owner: PublicKey; bps: number; claimed: boolean }[];
  houseStake: bigint;
  backed: bigint;
  snapped: boolean;
  pool: bigint;
  fees: bigint;
  houseClaimed: boolean;
  protocolClaimed: boolean;
}

export function decodeBook(address: PublicKey, data: Buffer): BookAccount {
  const r = new R(data);
  const market = r.key();
  const keys = Array.from({ length: 6 }, () => r.key());
  const bps = Array.from({ length: 6 }, () => r.u16());
  const n = r.u8();
  const houseStake = r.u64();
  const backed = r.u64();
  const snapped = r.bool();
  const pool = r.u64();
  const fees = r.u64();
  const claimedBits = r.u8();
  const houseClaimed = r.bool();
  const protocolClaimed = r.bool();
  const owners = keys.slice(0, n).map((owner, i) => ({ owner, bps: bps[i] ?? 0, claimed: ((claimedBits >> i) & 1) === 1 }));
  return { address, market, owners, houseStake, backed, snapped, pool, fees, houseClaimed, protocolClaimed };
}

export interface BackerAccount {
  market: PublicKey;
  owner: PublicKey;
  stake: bigint;
  claimed: boolean;
}

export function decodeBacker(data: Buffer): BackerAccount {
  const r = new R(data);
  return { market: r.key(), owner: r.key(), stake: r.u64(), claimed: r.bool() };
}

/**
 * What each share of a book pays. Before settlement `pool` and `fees` are estimates the caller
 * passes in (e.g. the vault's excess and the fees so far); after the snapshot they are the book's own.
 */
export function bookShares(b: Pick<BookAccount, "owners" | "houseStake" | "backed">, pool: bigint, fees: bigint) {
  const stakes = b.houseStake + b.backed;
  const lpPot = pool + (fees * BigInt(LP_FEE_BPS)) / 10_000n;
  const ownersPot = (fees * BigInt(OWNERS_FEE_BPS)) / 10_000n;
  return {
    lpPot,
    ownersPot,
    protocol: (fees * BigInt(PROTOCOL_FEE_BPS)) / 10_000n,
    owner: (i: number) => (ownersPot * BigInt(b.owners[i]?.bps ?? 0)) / 10_000n,
    stake: (stake: bigint) => (stakes === 0n ? 0n : (lpPot * stake) / stakes),
  };
}

/**
 * The pool and fees a book pays out: its snapshot once claimed, the market's settled numbers before
 * the first claim, and while open the stakes (break-even) and the fees so far.
 */
export function bookTotals(mk: MarketAccount, book: BookAccount) {
  const settled = mk.status !== "open";
  const pool = book.snapped ? book.pool : settled ? (mk.creatorClaimed ? 0n : mk.creatorClaim) : book.houseStake + book.backed;
  const fees = book.snapped ? book.fees : settled ? (mk.status === "settled" && !mk.feeClaimed ? mk.feeClaim : 0n) : mk.feesAccrued;
  return { settled, pool, fees, shares: bookShares(book, pool, fees) };
}

export function decodeConfig(data: Buffer): ConfigAccount {
  const r = new R(data);
  return { admin: r.key(), resolver: r.key(), feeRecipient: r.key() };
}

// ------------------------------------------------------------------ pricing (mirrors the on-chain LMSR)

const Q60 = 2 ** 60;
const live = (m: Pick<MarketAccount, "live">, j: number) => ((m.live >> BigInt(j)) & 1n) === 1n;

function lse(l: number[], liveMask: (j: number) => boolean): number {
  let max = -Infinity;
  l.forEach((x, j) => {
    if (liveMask(j)) max = Math.max(max, x);
  });
  let sum = 0;
  l.forEach((x, j) => {
    if (liveMask(j)) sum += Math.exp(x - max);
  });
  return max + Math.log(sum);
}

/** Probability of each path (0 for paths already ruled out). */
export function stateProbabilities(m: Pick<MarketAccount, "weights" | "live">): number[] {
  const l = m.weights.map((w) => Number(w) / Q60);
  const z = lse(l, (j) => live(m, j));
  return l.map((x, j) => (live(m, j) ? Math.exp(x - z) : 0));
}

const feeOf = (amount: number, feeBps: number) => Math.ceil((amount * feeBps) / 10_000);

/** Cost in base units to buy `shares` (base units) of `mask`, plus the fee. Rounded like the program. */
export function quoteBuy(m: Pick<MarketAccount, "weights" | "live" | "b" | "feeBps">, mask: bigint, shares: bigint) {
  const b = Number(m.b);
  const l = m.weights.map((w) => Number(w) / Q60);
  const isLive = (j: number) => live(m, j);
  const before = lse(l, isLive);
  const step = Math.ceil((Number(shares) / b) * Q60) / Q60;
  const after = lse(
    l.map((x, j) => (((mask >> BigInt(j)) & 1n) === 1n && isLive(j) ? x + step : x)),
    isLive,
  );
  const cost = Math.max(1, Math.ceil(b * (after - before)));
  const fee = feeOf(cost, m.feeBps);
  return { cost: BigInt(cost), fee: BigInt(fee), total: BigInt(cost + fee) };
}

export function quoteSell(m: Pick<MarketAccount, "weights" | "live" | "b" | "feeBps">, mask: bigint, shares: bigint) {
  const b = Number(m.b);
  const l = m.weights.map((w) => Number(w) / Q60);
  const isLive = (j: number) => live(m, j);
  const before = lse(l, isLive);
  const step = Math.floor((Number(shares) / b) * Q60) / Q60;
  const after = lse(
    l.map((x, j) => (((mask >> BigInt(j)) & 1n) === 1n && isLive(j) ? x - step : x)),
    isLive,
  );
  const proceeds = Math.max(0, Math.floor(b * (before - after)));
  const fee = feeOf(proceeds, m.feeBps);
  return { proceeds: BigInt(proceeds), fee: BigInt(fee), net: BigInt(Math.max(0, proceeds - fee)) };
}

// ------------------------------------------------------------------ instructions

const ix = (keys: AccountMeta[], data: Buffer) => new TransactionInstruction({ programId: PROGRAM_ID, keys, data });
const m = (pubkey: PublicKey, isSigner = false, isWritable = false): AccountMeta => ({ pubkey, isSigner, isWritable });
const ruleBytes = (w: W, r: NodeRule) =>
  w.u8(r.kind).bytes(r.feedId).u8(r.direction).u32(r.thresholdBps).u16(r.maxConfBps).u32(r.maxSkewS).i64(r.windowStart).i64(r.windowEnd);

export function initConfigIx(admin: PublicKey, resolver: PublicKey, feeRecipient: PublicKey) {
  return ix(
    [m(admin, true, true), m(configPda(), false, true), m(SystemProgram.programId)],
    new W().bytes(ixDisc("init_config")).bytes(resolver.toBytes()).bytes(feeRecipient.toBytes()).done(),
  );
}

export function createMarketIx(a: {
  creator: PublicKey;
  mint: PublicKey;
  chainId: string;
  specHash: Uint8Array;
  b: bigint;
  feeBps: number;
  probsPpb: number[];
  nodes: NodeRule[];
}) {
  const market = marketPda(a.creator, a.chainId);
  const w = new W().bytes(ixDisc("create_market")).bytes(hashChainId(a.chainId)).bytes(a.specHash).u64(a.b).u16(a.feeBps);
  w.u32(a.probsPpb.length);
  for (const p of a.probsPpb) w.u32(p);
  w.u32(a.nodes.length);
  for (const r of a.nodes) ruleBytes(w, r);
  return {
    market,
    ix: ix(
      [
        m(a.creator, true, true),
        m(a.mint),
        m(market, false, true),
        m(vaultPda(market), false, true),
        m(ataOf(a.creator, a.mint), false, true),
        m(TOKEN_PROGRAM_ID),
        m(SystemProgram.programId),
      ],
      w.done(),
    ),
  };
}

function tradeIx(name: "buy" | "sell", trader: PublicKey, market: PublicKey, mint: PublicKey, mask: bigint, shares: bigint, limit: bigint) {
  return ix(
    [
      m(trader, true, true),
      m(market, false, true),
      m(vaultPda(market), false, true),
      m(positionPda(market, trader), false, true),
      m(ataOf(trader, mint), false, true),
      m(TOKEN_PROGRAM_ID),
      m(SystemProgram.programId),
    ],
    new W().bytes(ixDisc(name)).u64(mask).u64(shares).u64(limit).done(),
  );
}
export const buyIx = (trader: PublicKey, market: PublicKey, mint: PublicKey, mask: bigint, shares: bigint, maxCost: bigint) =>
  tradeIx("buy", trader, market, mint, mask, shares, maxCost);
export const sellIx = (trader: PublicKey, market: PublicKey, mint: PublicKey, mask: bigint, shares: bigint, minProceeds: bigint) =>
  tradeIx("sell", trader, market, mint, mask, shares, minProceeds);

export function recordStartPriceIx(market: PublicKey, priceUpdate: PublicKey, node: number) {
  return ix([m(market, false, true), m(priceUpdate)], new W().bytes(ixDisc("record_start_price")).u8(node).done());
}

export function resolvePythIx(market: PublicKey, priceUpdate: PublicKey, node: number) {
  return ix([m(market, false, true), m(vaultPda(market)), m(priceUpdate)], new W().bytes(ixDisc("resolve_node_pyth")).u8(node).done());
}

export function resolveAttestedIx(resolver: PublicKey, market: PublicKey, node: number, happened: boolean, evidence: Uint8Array) {
  return ix(
    [m(resolver, true), m(configPda()), m(market, false, true), m(vaultPda(market))],
    new W().bytes(ixDisc("resolve_node_attested")).u8(node).bool(happened).bytes(evidence).done(),
  );
}

export function cancelIx(caller: PublicKey, market: PublicKey) {
  return ix([m(caller, true), m(configPda()), m(market, false, true), m(vaultPda(market))], new W().bytes(ixDisc("cancel")).done());
}

function claimIx(name: "redeem" | "refund", owner: PublicKey, market: PublicKey, to: PublicKey) {
  return ix(
    [m(owner, true), m(market), m(vaultPda(market), false, true), m(positionPda(market, owner), false, true), m(to, false, true), m(TOKEN_PROGRAM_ID)],
    new W().bytes(ixDisc(name)).done(),
  );
}
export const redeemIx = (owner: PublicKey, market: PublicKey, to: PublicKey) => claimIx("redeem", owner, market, to);
export const refundIx = (owner: PublicKey, market: PublicKey, to: PublicKey) => claimIx("refund", owner, market, to);

export function claimCreatorIx(market: PublicKey, to: PublicKey) {
  return ix(
    [m(market, false, true), m(vaultPda(market), false, true), m(to, false, true), m(bookPda(market)), m(TOKEN_PROGRAM_ID)],
    new W().bytes(ixDisc("claim_creator")).done(),
  );
}

/** Name who owns the chain and its events (bps sum to 10_000). Signed by the market creator. */
export function openBookIx(creator: PublicKey, market: PublicKey, owners: { owner: PublicKey; bps: number }[]) {
  const w = new W().bytes(ixDisc("open_book")).u32(owners.length);
  for (const o of owners) w.bytes(o.owner.toBytes());
  w.u32(owners.length);
  for (const o of owners) w.u16(o.bps);
  return ix([m(creator, true, true), m(market), m(bookPda(market), false, true), m(SystemProgram.programId)], w.done());
}

/** Stake collateral behind the market maker (before the first event's window opens). */
export function backIx(backer: PublicKey, market: PublicKey, mint: PublicKey, amount: bigint) {
  return ix(
    [
      m(backer, true, true),
      m(market, false, true),
      m(bookPda(market), false, true),
      m(vaultPda(market), false, true),
      m(backerPda(market, backer), false, true),
      m(ataOf(backer, mint), false, true),
      m(TOKEN_PROGRAM_ID),
      m(SystemProgram.programId),
    ],
    new W().bytes(ixDisc("back")).u64(amount).done(),
  );
}

/** Pay one share of a settled market's book to `to` (a token account owned by the payee). */
export function claimBookIx(market: PublicKey, to: PublicKey, role: BookRole, index = 0, backer?: PublicKey) {
  return ix(
    [
      m(configPda()),
      m(market, false, true),
      m(bookPda(market), false, true),
      m(vaultPda(market), false, true),
      backer ? m(backerPda(market, backer), false, true) : m(PROGRAM_ID),
      m(to, false, true),
      m(TOKEN_PROGRAM_ID),
    ],
    new W().bytes(ixDisc("claim_book")).u8(BOOK_ROLE[role]).u8(index).done(),
  );
}

export function createPolicyIx(owner: PublicKey, agent: PublicKey, mint: PublicKey, perTradeCap: bigint, dailyCap: bigint, allowed: PublicKey[]) {
  const policy = policyPda(owner, agent);
  const w = new W().bytes(ixDisc("create_policy")).u64(perTradeCap).u64(dailyCap).u32(allowed.length);
  for (const k of allowed) w.bytes(k.toBytes());
  return {
    policy,
    escrow: escrowPda(policy),
    ix: ix(
      [
        m(owner, true, true),
        m(agent),
        m(mint),
        m(policy, false, true),
        m(escrowPda(policy), false, true),
        m(TOKEN_PROGRAM_ID),
        m(SystemProgram.programId),
      ],
      w.done(),
    ),
  };
}

export function updatePolicyIx(owner: PublicKey, agent: PublicKey, perTradeCap: bigint, dailyCap: bigint, killed: boolean, allowed: PublicKey[]) {
  const w = new W().bytes(ixDisc("update_policy")).u64(perTradeCap).u64(dailyCap).bool(killed).u32(allowed.length);
  for (const k of allowed) w.bytes(k.toBytes());
  return ix([m(owner, true), m(policyPda(owner, agent), false, true)], w.done());
}

export function withdrawEscrowIx(owner: PublicKey, agent: PublicKey, to: PublicKey, amount: bigint) {
  const policy = policyPda(owner, agent);
  return ix(
    [m(owner, true), m(policy), m(escrowPda(policy), false, true), m(to, false, true), m(TOKEN_PROGRAM_ID)],
    new W().bytes(ixDisc("withdraw_escrow")).u64(amount).done(),
  );
}

function agentTradeIx(name: "agent_buy" | "agent_sell", agent: PublicKey, owner: PublicKey, market: PublicKey, mask: bigint, shares: bigint, limit: bigint) {
  const policy = policyPda(owner, agent);
  return ix(
    [
      m(agent, true, true),
      m(policy, false, true),
      m(escrowPda(policy), false, true),
      m(market, false, true),
      m(vaultPda(market), false, true),
      m(positionPda(market, policy), false, true),
      m(TOKEN_PROGRAM_ID),
      m(SystemProgram.programId),
    ],
    new W().bytes(ixDisc(name)).u64(mask).u64(shares).u64(limit).done(),
  );
}
export const agentBuyIx = (agent: PublicKey, owner: PublicKey, market: PublicKey, mask: bigint, shares: bigint, maxCost: bigint) =>
  agentTradeIx("agent_buy", agent, owner, market, mask, shares, maxCost);
export const agentSellIx = (agent: PublicKey, owner: PublicKey, market: PublicKey, mask: bigint, shares: bigint, minProceeds: bigint) =>
  agentTradeIx("agent_sell", agent, owner, market, mask, shares, minProceeds);

export function agentRedeemIx(owner: PublicKey, agent: PublicKey, market: PublicKey) {
  const policy = policyPda(owner, agent);
  return ix(
    [m(policy), m(escrowPda(policy), false, true), m(market), m(vaultPda(market), false, true), m(positionPda(market, policy), false, true), m(TOKEN_PROGRAM_ID)],
    new W().bytes(ixDisc("agent_redeem")).done(),
  );
}

// ------------------------------------------------------------------ SPL token helpers (no extra dependency)

export const MINT_SIZE = 82;

export function createAtaIdempotentIx(payer: PublicKey, owner: PublicKey, mint: PublicKey) {
  return new TransactionInstruction({
    programId: ATA_PROGRAM_ID,
    keys: [
      m(payer, true, true),
      m(ataOf(owner, mint), false, true),
      m(owner),
      m(mint),
      m(SystemProgram.programId),
      m(TOKEN_PROGRAM_ID),
    ],
    data: Buffer.from([1]),
  });
}

export function initializeMintIx(mint: PublicKey, decimals: number, authority: PublicKey) {
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [m(mint, false, true), m(SYSVAR_RENT_PUBKEY)],
    data: Buffer.concat([Buffer.from([0, decimals]), authority.toBuffer(), Buffer.from([0])]),
  });
}

export function mintToIx(mint: PublicKey, to: PublicKey, authority: PublicKey, amount: bigint) {
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [m(mint, false, true), m(to, false, true), m(authority, true)],
    data: new W().u8(7).u64(amount).done(),
  });
}

export function transferIx(from: PublicKey, to: PublicKey, authority: PublicKey, amount: bigint) {
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM_ID,
    keys: [m(from, false, true), m(to, false, true), m(authority, true)],
    data: new W().u8(3).u64(amount).done(),
  });
}

/** SPL token account balance (base units) from raw account data. */
export const tokenAmount = (data: Buffer) => data.readBigUInt64LE(64);
