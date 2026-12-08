import { canonicalJson, sha256Hex, type ChainForecast, type ChainSpec } from "@domino/core";
import { connectionFor } from "@domino/solana";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import { jointProbabilities, nodeOrder, WAD } from "./joint.js";
import {
  accountDisc,
  agentBuyIx,
  agentSellIx,
  ataOf,
  buyIx,
  cancelIx,
  claimCreatorIx,
  backIx,
  backerPda,
  bookPda,
  bookTotals,
  claimBookIx,
  decodeBacker,
  decodeBook,
  openBookIx,
  type BookAccount,
  type BookRole,
  configPda,
  createAtaIdempotentIx,
  createMarketIx,
  decodeConfig,
  decodeMarket,
  decodePolicy,
  decodePosition,
  initConfigIx,
  initializeMintIx,
  MIN_PPB,
  mintToIx,
  MINT_SIZE,
  NODE_KIND,
  PPB,
  PROGRAM_ID,
  positionPda,
  pythFeedAccount,
  quoteBuy as quoteBuyOf,
  quoteSell as quoteSellOf,
  recordStartPriceIx,
  redeemIx,
  refundIx,
  resolveAttestedIx,
  resolvePythIx,
  sellIx,
  stateProbabilities,
  TOKEN_PROGRAM_ID,
  tokenAmount,
  type MarketAccount,
  type MarketStatus,
  type NodeRule,
} from "./program.js";

/** Markets pay in a 6-decimal USDC test token: 1 share = 1e6 base units = 1 USDC. Gas is paid in SOL. */
export const DECIMALS = 6;
export const UNIT = 10n ** BigInt(DECIMALS);
export const SYMBOL = "USDC";
const SLIPPAGE_DEFAULT_BPS = 100;

/** Worst-case loss of the market maker, b * ln(1 / p_min), in collateral units (rounded up). */
export function lossBoundOf(openingProbs: bigint[], b: bigint): bigint {
  const sum = openingProbs.reduce((a, c) => a + c, 0n);
  const min = openingProbs.reduce((a, c) => (c < a ? c : a), openingProbs[0]!);
  return BigInt(Math.ceil(Number(b) * Math.log(Number(sum) / Number(min))));
}

/** Pyth feeds whose on-chain price accounts Pyth keeps fresh on devnet: these settle with no one's input. */
export const ON_CHAIN_FEEDS = new Set([
  "0xef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", // SOL/USD
  "0xe62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", // BTC/USD
  "0xff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", // ETH/USD
]);

export interface MarketsConfig {
  rpcUrl: string;
  /** Collateral mint (the USDC test token). */
  mint: PublicKey;
  /** Signer for writes (creator, trader or resolver). */
  signer?: Keypair;
}

export interface MarketView {
  address: string;
  chainIdHash: string;
  status: MarketStatus;
  nodeCount: number;
  b: bigint;
  feeBps: number;
  lossBound: bigint;
  creator: string;
  alive: bigint;
  resolvedMask: number;
  outcomeMask: number;
  finalState: number;
  /** P(node i happened), WAD. */
  nodePrices: bigint[];
  /** Probability of each of the 2^n paths, WAD (0 for paths already ruled out). */
  statePrices: bigint[];
  nodes: NodeRule[];
  /** Window-start Pyth price per event (0 = not recorded yet). */
  startPrices: bigint[];
  totalShares: bigint[];
  createdAt: number;
}

const toWad = (p: number) => BigInt(Math.round(p * 1e18));

export function toView(a: MarketAccount): MarketView {
  const probs = stateProbabilities(a);
  const nodePrices = a.nodes.map((_, i) => toWad(probs.reduce((s, p, j) => ((j >> i) & 1 ? s + p : s), 0)));
  return {
    address: a.address.toBase58(),
    chainIdHash: Buffer.from(a.chainIdHash).toString("hex"),
    status: a.status,
    nodeCount: a.nNodes,
    b: a.b,
    feeBps: a.feeBps,
    lossBound: a.subsidy,
    creator: a.creator.toBase58(),
    alive: a.live,
    resolvedMask: a.resolvedMask,
    outcomeMask: a.outcomeMask,
    finalState: a.finalState,
    nodePrices,
    statePrices: probs.map(toWad),
    nodes: a.nodes,
    startPrices: a.startPrice.slice(0, a.nNodes),
    totalShares: a.totalShares,
    createdAt: a.createdAt,
  };
}

/** On-chain settlement rule for each node of a spec, in market bit order. */
export function nodeRules(spec: ChainSpec): NodeRule[] {
  return nodeOrder(spec).map((n) => {
    const windowStart = Math.floor(Date.parse(n.window.start) / 1000);
    const windowEnd = Math.floor(Date.parse(n.window.end) / 1000);
    const src = n.source;
    if (src.kind === "pyth_move" && src.threshold.unit === "pct" && ON_CHAIN_FEEDS.has(src.feedId.toLowerCase())) {
      return {
        kind: NODE_KIND.pythMove,
        feedId: Buffer.from(src.feedId.slice(2), "hex"),
        direction: src.direction === "up" ? 1 : 0,
        thresholdBps: Math.round(src.threshold.value * 100),
        maxConfBps: Math.max(1, Math.round((src.maxConfidenceRatio ?? 0.005) * 10_000)),
        maxSkewS: 120,
        windowStart,
        windowEnd,
      };
    }
    // Everything else is settled by the resolver key from a replayable record (Pyth off-chain prints or the news oracle).
    return { kind: NODE_KIND.attested, feedId: new Uint8Array(32), direction: 0, thresholdBps: 0, maxConfBps: 0, maxSkewS: 0, windowStart, windowEnd };
  });
}

/** Opening probabilities in parts per billion, each at least the program's floor, summing to exactly 1e9. */
export function toPpb(wad: bigint[]): number[] {
  const ppb = wad.map((w) => Math.max(MIN_PPB, Number((w * BigInt(PPB)) / WAD)));
  let top = 0;
  for (let i = 1; i < ppb.length; i++) if (ppb[i]! > ppb[top]!) top = i;
  ppb[top] = ppb[top]! + (PPB - ppb.reduce((a, b) => a + b, 0));
  return ppb;
}

export class MarketsClient {
  readonly conn: Connection;
  readonly mint: PublicKey;
  readonly signer?: Keypair;

  constructor(cfg: MarketsConfig) {
    this.conn = connectionFor(cfg.rpcUrl);
    this.mint = cfg.mint;
    this.signer = cfg.signer;
  }

  private need(): Keypair {
    if (!this.signer) throw new Error("this action needs a signing key");
    return this.signer;
  }

  /** Unsigned v0 transaction (base64) for a wallet to sign; `payer` pays the fee. */
  async unsigned(payer: PublicKey, ixs: TransactionInstruction[], cu = 600_000): Promise<string> {
    const { blockhash } = await this.conn.getLatestBlockhash("confirmed");
    const msg = new TransactionMessage({
      payerKey: payer,
      recentBlockhash: blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ...ixs],
    }).compileToV0Message();
    return Buffer.from(new VersionedTransaction(msg).serialize()).toString("base64");
  }

  /** Sign with the client's key (plus extra signers) and send; returns the signature once confirmed. */
  async send(ixs: TransactionInstruction[], extra: Keypair[] = [], cu = 600_000): Promise<string> {
    const signer = this.need();
    const { blockhash, lastValidBlockHeight } = await this.conn.getLatestBlockhash("confirmed");
    const msg = new TransactionMessage({
      payerKey: signer.publicKey,
      recentBlockhash: blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: cu }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }), ...ixs],
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    tx.sign([signer, ...extra]);
    const sig = await this.conn.sendRawTransaction(tx.serialize(), { maxRetries: 5 });
    const res = await this.conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    if (res.value.err) throw new Error(`transaction failed: ${JSON.stringify(res.value.err)}`);
    return sig;
  }

  // ---------------------------------------------------------------- setup

  async initConfig(resolver: PublicKey, feeRecipient: PublicKey): Promise<string | null> {
    if (await this.conn.getAccountInfo(configPda())) return null;
    return this.send([initConfigIx(this.need().publicKey, resolver, feeRecipient)]);
  }

  async config() {
    const a = await this.conn.getAccountInfo(configPda());
    return a ? decodeConfig(a.data) : null;
  }

  /** Create a 6-decimal test-dollar mint whose authority is this client's key. */
  async createMint(): Promise<PublicKey> {
    const signer = this.need();
    const mint = Keypair.generate();
    const rent = await this.conn.getMinimumBalanceForRentExemption(MINT_SIZE);
    await this.send(
      [
        SystemProgram.createAccount({ fromPubkey: signer.publicKey, newAccountPubkey: mint.publicKey, lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
        initializeMintIx(mint.publicKey, DECIMALS, signer.publicKey),
      ],
      [mint],
    );
    return mint.publicKey;
  }

  /** Mint test dollars to `owner` (creates their token account if needed). The signer must be the mint authority. */
  async mintTo(owner: PublicKey, amount: bigint): Promise<string> {
    const signer = this.need();
    return this.send([createAtaIdempotentIx(signer.publicKey, owner, this.mint), mintToIx(this.mint, ataOf(owner, this.mint), signer.publicKey, amount)]);
  }

  async balance(owner: PublicKey): Promise<bigint> {
    const a = await this.conn.getAccountInfo(ataOf(owner, this.mint));
    return a ? tokenAmount(a.data) : 0n;
  }

  // ---------------------------------------------------------------- markets

  async create(args: { spec: ChainSpec; forecast: ChainForecast; b: bigint; feeBps?: number; owners?: { owner: PublicKey; bps: number }[] }) {
    const signer = this.need();
    const openingProbs = jointProbabilities(args.spec, args.forecast);
    const probsPpb = toPpb(openingProbs);
    const { market, ix } = createMarketIx({
      creator: signer.publicKey,
      mint: this.mint,
      chainId: args.spec.id,
      specHash: Buffer.from(sha256Hex(canonicalJson(args.spec)), "hex"),
      b: args.b,
      feeBps: args.feeBps ?? 100,
      probsPpb,
      nodes: nodeRules(args.spec),
    });
    // The deposit is the maker's worst case, b * ln(1 / rarest path). On the test mint the operator is the mint
    // authority, so it tops itself up first; on any other mint this step fails and the deposit must be there already.
    const need = lossBoundOf(probsPpb.map((p) => BigInt(p)), args.b) + UNIT;
    const have = await this.balance(signer.publicKey);
    if (have < need) {
      try {
        await this.mintTo(signer.publicKey, need - have + 100n * UNIT);
      } catch {
        /* not the mint authority: create below reports the shortfall */
      }
    }
    // The earnings book opens in the same transaction: owners default to the creator alone.
    const owners = args.owners?.length ? args.owners : [{ owner: signer.publicKey, bps: 10_000 }];
    const sig = await this.send(
      [createAtaIdempotentIx(signer.publicKey, signer.publicKey, this.mint), ix, openBookIx(signer.publicKey, market, owners)],
      [],
      1_000_000,
    );
    return { market: market.toBase58(), sig, openingProbs };
  }

  async accounts(): Promise<MarketAccount[]> {
    const disc = accountDisc("Market");
    const rows = await this.conn.getProgramAccounts(PROGRAM_ID, {
      filters: [{ memcmp: { offset: 0, bytes: Buffer.from(disc).toString("base64"), encoding: "base64" } }],
    });
    return rows.map((r: { pubkey: PublicKey; account: { data: Buffer } }) => decodeMarket(r.pubkey, r.account.data));
  }

  async list(): Promise<string[]> {
    return (await this.accounts()).map((a) => a.address.toBase58());
  }

  async account(market: string): Promise<MarketAccount> {
    const pk = new PublicKey(market);
    const a = await this.conn.getAccountInfo(pk);
    if (!a) throw new Error(`no market at ${market}`);
    return decodeMarket(pk, a.data);
  }

  async view(market: string): Promise<MarketView> {
    return toView(await this.account(market));
  }

  async specHashOf(market: string): Promise<string> {
    return `0x${Buffer.from((await this.account(market)).specHash).toString("hex")}`;
  }

  async quoteBuy(market: string, mask: bigint, amount: bigint) {
    return quoteBuyOf(await this.account(market), mask, amount);
  }

  async quoteSell(market: string, mask: bigint, amount: bigint) {
    return quoteSellOf(await this.account(market), mask, amount);
  }

  async buy(market: string, mask: bigint, amount: bigint, slippageBps = SLIPPAGE_DEFAULT_BPS) {
    const quote = await this.quoteBuy(market, mask, amount);
    const maxCost = quote.total + (quote.total * BigInt(slippageBps)) / 10_000n + 1n;
    const sig = await this.send([buyIx(this.need().publicKey, new PublicKey(market), this.mint, mask, amount, maxCost)]);
    return { hash: sig, quote };
  }

  async sell(market: string, mask: bigint, amount: bigint, slippageBps = SLIPPAGE_DEFAULT_BPS) {
    const quote = await this.quoteSell(market, mask, amount);
    const min = quote.net - (quote.net * BigInt(slippageBps)) / 10_000n - 1n;
    const sig = await this.send([sellIx(this.need().publicKey, new PublicKey(market), this.mint, mask, amount, min > 0n ? min : 0n)]);
    return { hash: sig, quote };
  }

  /** Unsigned buy for a wallet: creates the trader's token account if needed. */
  async buyTx(owner: PublicKey, market: string, mask: bigint, amount: bigint, maxCost: bigint): Promise<string> {
    return this.unsigned(owner, [createAtaIdempotentIx(owner, owner, this.mint), buyIx(owner, new PublicKey(market), this.mint, mask, amount, maxCost)]);
  }

  async sellTx(owner: PublicKey, market: string, mask: bigint, amount: bigint, minProceeds: bigint): Promise<string> {
    return this.unsigned(owner, [sellIx(owner, new PublicKey(market), this.mint, mask, amount, minProceeds)]);
  }

  async redeemTx(owner: PublicKey, market: string): Promise<string> {
    return this.unsigned(owner, [createAtaIdempotentIx(owner, owner, this.mint), redeemIx(owner, new PublicKey(market), ataOf(owner, this.mint))]);
  }

  async refundTx(owner: PublicKey, market: string): Promise<string> {
    return this.unsigned(owner, [createAtaIdempotentIx(owner, owner, this.mint), refundIx(owner, new PublicKey(market), ataOf(owner, this.mint))]);
  }

  /** Shares held per state (only states with a balance). */
  async positions(market: string, owner: string): Promise<{ state: number; shares: bigint; spent: bigint }[]> {
    const a = await this.conn.getAccountInfo(positionPda(new PublicKey(market), new PublicKey(owner)));
    if (!a) return [];
    const pos = decodePosition(a.data);
    // `spent` is the net USDC put into the whole market; each holding carries its share of it, by shares held.
    const total = pos.shares.reduce((x, y) => x + y, 0n);
    return pos.shares
      .map((shares, state) => ({ state, shares, spent: total > 0n ? (pos.spent * shares) / total : 0n }))
      .filter((p) => p.shares > 0n);
  }

  // ---------------------------------------------------------------- settlement

  /** Record a Pyth event's window-start price from Pyth's on-chain account (anyone may call). */
  recordStartPrice(market: string, node: number, feedId: string): Promise<string> {
    return this.send([recordStartPriceIx(new PublicKey(market), pythFeedAccount(feedId), node)]);
  }

  /** Settle a Pyth event from Pyth's on-chain account at window end (anyone may call). */
  resolvePyth(market: string, node: number, feedId: string): Promise<string> {
    return this.send([resolvePythIx(new PublicKey(market), pythFeedAccount(feedId), node)]);
  }

  /** Settle an event as the configured resolver; `evidence` is the hash of the settlement record. */
  resolveNode(market: string, node: number, happened: boolean, evidence: Uint8Array = new Uint8Array(32)): Promise<string> {
    return this.send([resolveAttestedIx(this.need().publicKey, new PublicKey(market), node, happened, evidence)]);
  }

  cancel(market: string): Promise<string> {
    return this.send([cancelIx(this.need().publicKey, new PublicKey(market))]);
  }

  redeem(market: string): Promise<string> {
    const me = this.need().publicKey;
    return this.send([createAtaIdempotentIx(me, me, this.mint), redeemIx(me, new PublicKey(market), ataOf(me, this.mint))]);
  }

  refund(market: string): Promise<string> {
    const me = this.need().publicKey;
    return this.send([createAtaIdempotentIx(me, me, this.mint), refundIx(me, new PublicKey(market), ataOf(me, this.mint))]);
  }

  claimCreator(market: string): Promise<string> {
    return this.send([claimCreatorIx(new PublicKey(market), ataOf(this.need().publicKey, this.mint))]);
  }

  // ---------------------------------------------------------------- earnings book

  /** Open the book on a market this key created (markets launched before books existed). */
  openBook(market: string, owners: { owner: PublicKey; bps: number }[]): Promise<string> {
    return this.send([openBookIx(this.need().publicKey, new PublicKey(market), owners)]);
  }

  async book(market: string): Promise<BookAccount | null> {
    const pk = bookPda(new PublicKey(market));
    const a = await this.conn.getAccountInfo(pk);
    return a ? decodeBook(pk, a.data) : null;
  }

  async books(): Promise<BookAccount[]> {
    const disc = accountDisc("Book");
    const rows = await this.conn.getProgramAccounts(PROGRAM_ID, {
      filters: [{ memcmp: { offset: 0, bytes: Buffer.from(disc).toString("base64"), encoding: "base64" } }],
    });
    return rows.map((r: { pubkey: PublicKey; account: { data: Buffer } }) => decodeBook(r.pubkey, r.account.data));
  }

  /** Every backer stake, optionally only one wallet's. */
  async stakes(owner?: string) {
    const disc = accountDisc("Backer");
    const filters: { memcmp: { offset: number; bytes: string; encoding?: "base64" | "base58" } }[] = [
      { memcmp: { offset: 0, bytes: Buffer.from(disc).toString("base64"), encoding: "base64" } },
    ];
    if (owner) filters.push({ memcmp: { offset: 40, bytes: owner } });
    const rows = await this.conn.getProgramAccounts(PROGRAM_ID, { filters });
    return rows.map((r: { pubkey: PublicKey; account: { data: Buffer } }) => ({ address: r.pubkey, ...decodeBacker(r.account.data) }));
  }

  async stake(market: string, owner: string) {
    const a = await this.conn.getAccountInfo(backerPda(new PublicKey(market), new PublicKey(owner)));
    return a ? decodeBacker(a.data) : null;
  }

  /** What the book pays each role (see bookTotals). */
  async earnings(market: string) {
    const [mk, book] = await Promise.all([this.account(market), this.book(market)]);
    if (!book) return null;
    return { market: mk, book, ...bookTotals(mk, book) };
  }

  backTx(owner: PublicKey, market: string, amount: bigint): Promise<string> {
    return this.unsigned(owner, [backIx(owner, new PublicKey(market), this.mint, amount)]);
  }

  back(market: string, amount: bigint): Promise<string> {
    return this.send([backIx(this.need().publicKey, new PublicKey(market), this.mint, amount)]);
  }

  /** Claim a share for its payee. Anyone may send it; the funds go to the payee's token account. */
  claimBookTx(payer: PublicKey, market: string, payee: PublicKey, role: BookRole, index = 0): Promise<string> {
    return this.unsigned(payer, [
      createAtaIdempotentIx(payer, payee, this.mint),
      claimBookIx(new PublicKey(market), ataOf(payee, this.mint), role, index, role === "backer" ? payee : undefined),
    ]);
  }

  claimBook(market: string, payee: PublicKey, role: BookRole, index = 0): Promise<string> {
    const me = this.need().publicKey;
    return this.send([
      createAtaIdempotentIx(me, payee, this.mint),
      claimBookIx(new PublicKey(market), ataOf(payee, this.mint), role, index, role === "backer" ? payee : undefined),
    ]);
  }

  // ---------------------------------------------------------------- agent policies

  async policy(address: PublicKey) {
    const a = await this.conn.getAccountInfo(address);
    return a ? decodePolicy(address, a.data) : null;
  }

  /** The agent trades from the policy's escrow; the program refuses anything past the owner's caps. */
  async agentBuy(owner: PublicKey, market: string, mask: bigint, amount: bigint, slippageBps = SLIPPAGE_DEFAULT_BPS) {
    const quote = await this.quoteBuy(market, mask, amount);
    const maxCost = quote.total + (quote.total * BigInt(slippageBps)) / 10_000n + 1n;
    const sig = await this.send([agentBuyIx(this.need().publicKey, owner, new PublicKey(market), mask, amount, maxCost)]);
    return { hash: sig, quote };
  }

  async agentSell(owner: PublicKey, market: string, mask: bigint, amount: bigint, slippageBps = SLIPPAGE_DEFAULT_BPS) {
    const quote = await this.quoteSell(market, mask, amount);
    const min = quote.net - (quote.net * BigInt(slippageBps)) / 10_000n - 1n;
    const sig = await this.send([agentSellIx(this.need().publicKey, owner, new PublicKey(market), mask, amount, min > 0n ? min : 0n)]);
    return { hash: sig, quote };
  }
}

/** Whole USDC (or shares) to base units. */
export const toUnits = (x: number): bigint => BigInt(Math.round(x * 1e6));
export const fromWad = (x: bigint): number => Number((x * 10_000n) / WAD) / 10_000;
export const fromUnits = (x: bigint): number => Number(x) / 1e6;
