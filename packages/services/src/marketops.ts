import { draftChain, type ChainDraft, type TargetEvent } from "@domino/agents";
import { parseChainSpec, type ChainSpec } from "@domino/core";
import { createHash } from "node:crypto";
import { loadDeployment, MarketsClient, nodeOrder, toUnits, toView, type MarketsDeployment, type MarketView } from "@domino/markets";
import type { PriceSource } from "@domino/oracle";
import { loadKeypair } from "@domino/solana";
import { PublicKey } from "@solana/web3.js";
import type { Signer } from "./config.js";
import type { Domino } from "./domino.js";
import { relayMarkets, type MarketRelayResult } from "./marketrelay.js";
import type { ChainEntry, DataStore } from "./store.js";
import { categoryOf, type Category } from "./category.js";

/** Markets run on one Solana cluster. */
export type MarketsNetwork = "solana-devnet";
export const NETWORK: MarketsNetwork = "solana-devnet";
export const explorerUrl = (kind: "address" | "tx", id: string) => `https://explorer.solana.com/${kind}/${id}?cluster=devnet`;
export const chainIdHashOf = (chainId: string) => createHash("sha256").update(chainId).digest("hex");

export interface MarketRequest {
  network: MarketsNetwork;
  /** Liquidity parameter in USDC (whole units); the deposit is about b x ln(1 / rarest path). */
  b: number;
  feeBps: number;
  requestedAt: string;
  address?: string;
  createdAt?: string;
  lastError?: string;
  /** What the market's opening prices came from. */
  openedFrom?: "consensus" | "baseline";
  /** Markets this chain had before a reopen (cancelled; their traders get their spend back). */
  previous?: string[];
  /** Wallet that proposed the chain (base58); it owns the chain in the earnings book. */
  proposer?: string;
  /** The market's earnings book is open on chain. */
  book?: boolean;
}

/** The chain's proposer earns this part of the owners' fee share; the rest goes to the events' original owners. */
export const CHAIN_OWNER_BPS = 6_000;

const eventKey = (n: ChainSpec["nodes"][number]) => JSON.stringify({ s: n.source, w: n.window });

/**
 * Who owns a chain for its earnings book: the proposer takes 60%, and the other 40% is split over
 * its events, each going to whoever first listed a market with that same event (same rule and
 * window). Events nobody listed before belong to the proposer. Wallets are merged; at most 6.
 */
export function bookOwners(entry: { chainId: string; spec: ChainSpec; market?: MarketRequest }, all: { chainId: string; spec: ChainSpec; market?: MarketRequest }[], operator: string) {
  const me = entry.market?.proposer ?? operator;
  const firstOwner = new Map<string, { at: number; owner: string }>();
  for (const c of all) {
    if (c.chainId === entry.chainId || !c.market) continue;
    const at = Date.parse(c.market.requestedAt);
    for (const n of c.spec.nodes) {
      const k = eventKey(n);
      const prev = firstOwner.get(k);
      if (!prev || at < prev.at) firstOwner.set(k, { at, owner: c.market.proposer ?? operator });
    }
  }
  const bps = new Map<string, number>([[me, CHAIN_OWNER_BPS]]);
  const nodes = entry.spec.nodes;
  const each = Math.floor((10_000 - CHAIN_OWNER_BPS) / nodes.length);
  for (const n of nodes) {
    const o = firstOwner.get(eventKey(n))?.owner ?? me;
    bps.set(o, (bps.get(o) ?? 0) + each);
  }
  bps.set(me, bps.get(me)! + 10_000 - [...bps.values()].reduce((a, b) => a + b, 0));
  const rows = [...bps.entries()].map(([owner, b]) => ({ owner, bps: b }));
  rows.sort((a, b) => (a.owner === me ? -1 : b.owner === me ? 1 : b.bps - a.bps));
  while (rows.length > 6) rows[0]!.bps += rows.pop()!.bps;
  return rows;
}

export interface MarketListing {
  network: MarketsNetwork;
  /** What the market pays in. */
  currency?: string;
  address: string;
  url: string;
  view: MarketView;
  chain?: { chainId: string; title: string; topicId: string; category?: Category; nodes: { id: string; label: string; parent?: string | null; also?: string[] }[] };
}

export interface MarketOps {
  /** Settle markets: crank on-chain Pyth events and report the topic ledger's outcomes (resolver key). */
  relay(): Promise<MarketRelayResult>;
  /** Create the markets requested for chains whose agents' round now exists. */
  createPending(): Promise<number>;
  /** Propose the chain behind a target event. */
  draft(target: TargetEvent): Promise<ChainDraft>;
  /** Register the chain on its topic and request a market; the daemon creates it after the agents forecast. */
  launch(spec: unknown, opts?: { b?: number; network?: MarketsNetwork; feeBps?: number; proposer?: string }): Promise<ChainEntry & { market?: MarketRequest }>;
  list(): Promise<MarketListing[]>;
  /** Client for reads and for building unsigned wallet transactions. */
  client(): MarketsClient;
  /** The operator's signing client (creates markets; mints test USDC on devnet as the mint authority). */
  operator(): MarketsClient;
  deployment: MarketsDeployment;
}

export async function createMarketOps(deps: {
  store: DataStore;
  domino: Domino;
  pyth: PriceSource;
  /** Creates and funds markets; also the program's resolver unless MARKET_RESOLVER_KEY is set. */
  operator: Signer;
  rpcUrl: string;
  log?: (m: string) => void;
}): Promise<MarketOps | undefined> {
  const log = deps.log ?? (() => {});
  let dep: MarketsDeployment;
  try {
    dep = await loadDeployment();
  } catch {
    return undefined;
  }
  const mint = new PublicKey(dep.mint);
  const creator = loadKeypair(deps.operator.privateKey);
  const resolver = process.env.MARKET_RESOLVER_KEY ? loadKeypair(process.env.MARKET_RESOLVER_KEY) : creator;
  const reader = new MarketsClient({ rpcUrl: deps.rpcUrl, mint });
  const writer = new MarketsClient({ rpcUrl: deps.rpcUrl, mint, signer: creator });
  const settler = new MarketsClient({ rpcUrl: deps.rpcUrl, mint, signer: resolver });
  const LIST_TTL_MS = 5_000;
  let listCache: { at: number; p: Promise<MarketListing[]> } | null = null;
  const chainSource = {
    async chain(chainIdHash: string) {
      const entry = (await deps.store.chains()).find((e) => chainIdHashOf(e.chainId) === chainIdHash);
      if (!entry) return undefined;
      const { ledger } = await deps.domino.ledger(entry.chainId);
      return { spec: entry.spec, ledger };
    },
  };

  return {
    deployment: dep,
    client: () => reader,
    operator: () => writer,

    relay(): Promise<MarketRelayResult> {
      return relayMarkets(settler, chainSource, log);
    },

    async createPending() {
      let created = 0;
      for (const entry of (await deps.store.chains()) as (ChainEntry & { market?: MarketRequest })[]) {
        const req = entry.market;
        if (!req) continue;
        if (req.address && !req.book) {
          // markets opened before earnings books existed get theirs here (the operator created them)
          try {
            const mk = await reader.account(req.address);
            if ((await reader.book(req.address)) || mk.status !== "open") req.book = true;
            else if (mk.creator.equals(creator.publicKey)) {
              const all = (await deps.store.chains()) as (ChainEntry & { market?: MarketRequest })[];
              const owners = bookOwners(entry, all, creator.publicKey.toBase58()).map((o) => ({ owner: new PublicKey(o.owner), bps: o.bps }));
              const sig = await writer.openBook(req.address, owners);
              req.book = true;
              log(`[${entry.chainId}] earnings book opened (${owners.length} owner(s)) ${sig}`);
            } else req.book = true;
            await deps.store.updateChain(entry);
          } catch (e) {
            log(`[${entry.chainId}] earnings book: ${(e as Error).message.split("\n")[0]}`);
          }
        }
        if (req.address) {
          // MARKETS_REOPEN=chainId,...: a market that opened from the baseline before the agents
          // finished is cancelled (traders are refunded) and reopened from their consensus.
          const reopen = (process.env.MARKETS_REOPEN ?? "").split(",").map((x) => x.trim());
          if (!reopen.includes(entry.chainId) || req.openedFrom === "consensus") continue;
          if (Date.now() >= Date.parse(entry.spec.commitDeadline)) continue;
          const r0 = await deps.store.round(entry.chainId);
          if (!r0?.consensus) continue;
          try {
            await settler.cancel(req.address);
            log(`[${entry.chainId}] cancelled ${req.address} (opened from the baseline) to reopen from the agents' consensus`);
          } catch (e) {
            const msg = (e as Error).message.split("\n")[0]!;
            if (!/NotOpen|0x1771/i.test(msg)) {
              req.lastError = `cancel: ${msg}`;
              await deps.store.updateChain(entry);
              continue;
            }
          }
          req.previous = [...(req.previous ?? []), req.address];
          delete req.address;
          await deps.store.updateChain(entry);
        }
        if (Date.now() >= Date.parse(entry.spec.commitDeadline)) continue; // too late to open fairly
        const round = await deps.store.round(entry.chainId);
        const forecast = round?.consensus ?? round?.baseline;
        if (!forecast) continue; // the agents have not forecast yet
        try {
          const all = (await deps.store.chains()) as (ChainEntry & { market?: MarketRequest })[];
          const owners = bookOwners(entry, all, creator.publicKey.toBase58()).map((o) => ({ owner: new PublicKey(o.owner), bps: o.bps }));
          const r = await writer.create({ spec: entry.spec, forecast, b: toUnits(req.b), feeBps: req.feeBps, owners });
          req.address = r.market;
          req.book = true;
          req.createdAt = new Date().toISOString();
          req.openedFrom = round?.consensus ? "consensus" : "baseline";
          delete req.lastError;
          created++;
          log(`[${entry.chainId}] market opened at ${r.market} (${r.sig}) from the ${round?.consensus ? "agents' consensus" : "baseline"}`);
        } catch (e) {
          req.lastError = (e as Error).message.split("\n")[0];
          log(`[${entry.chainId}] market create failed: ${req.lastError}`);
        }
        await deps.store.updateChain(entry);
      }
      return created;
    },

    draft(target) {
      return draftChain(target, { pyth: deps.pyth });
    },

    async launch(input, opts = {}) {
      void opts.network;
      const spec: ChainSpec = parseChainSpec(input);
      nodeOrder(spec); // at most 6 events
      const network = NETWORK;
      const entry = (await deps.store.chain(spec.id)) ?? (await deps.domino.registerChain(spec));
      const withMarket = entry as ChainEntry & { market?: MarketRequest };
      if (!withMarket.market) {
        withMarket.market = { network, b: opts.b ?? 10, feeBps: opts.feeBps ?? 100, requestedAt: new Date().toISOString(), ...(opts.proposer ? { proposer: opts.proposer } : {}) };
        await deps.store.updateChain(withMarket);
      }
      return withMarket;
    },

    /**
     * Every market with its on-chain view. Concurrent callers share one read and the result is
     * reused for a few seconds: the public RPC throttles bursts, and a page asks several times.
     */
    list() {
      const now = Date.now();
      if (listCache && now - listCache.at < LIST_TTL_MS) return listCache.p;
      const p = readAll().catch((e) => {
        listCache = null;
        throw e;
      });
      listCache = { at: now, p };
      return p;
    },
  };

  async function readAll(): Promise<MarketListing[]> {
    const chains = await deps.store.chains();
    const out: MarketListing[] = [];
    for (const a of await reader.accounts()) {
      try {
        const view = toView(a);
        const entry = chains.find((e) => chainIdHashOf(e.chainId) === view.chainIdHash);
        out.push({
          network: NETWORK,
          currency: "USDC",
          address: view.address,
          url: explorerUrl("address", view.address),
          view,
          chain: entry
            ? { chainId: entry.chainId, title: entry.spec.title, topicId: entry.topicId, category: categoryOf(entry.spec), nodes: nodeOrder(entry.spec).map((n) => ({ id: n.id, label: n.label, parent: n.parent, also: n.also })) }
            : undefined,
        });
      } catch (e) {
        log(`market ${a.address.toBase58()}: ${(e as Error).message.split("\n")[0]}`);
      }
    }
    return out;
  }
}
