import { PYTH_FEEDS, type ChainForecast, type ChainSpec } from "@domino/core";
import {
  ataOf,
  bookTotals,
  type BookAccount,
  type BookRole,
  type MarketAccount,
  createAtaIdempotentIx,
  createPolicyIx,
  escrowPda,
  nodeOrder,
  policyPda,
  toUnits,
  transferIx,
  updatePolicyIx,
  vaultPda,
  withdrawEscrowIx,
  WAD,
  type MarketsClient,
  type MarketView,
} from "@domino/markets";
import { getTransactionPaced, withBackoff } from "@domino/solana";
import { PublicKey, type Connection, type ParsedTransactionWithMeta, type TransactionInstruction } from "@solana/web3.js";
import type { AgentRuntime } from "./agent/runtime.js";
import { categoryOf } from "./category.js";
import type { MarketImages } from "./images.js";
import type { MarketListing, MarketOps } from "./marketops.js";
import type { NewsOracle } from "./newsoracle.js";
import type { ChainView } from "./readmodel.js";
import type { ChainEntry, DataStore } from "./store.js";

/**
 * The web app's API: market cards and pages, wallet positions and agent policies, the oracle feed,
 * market proposals, and unsigned v0 transactions for the user's wallet to sign (buy, sell, redeem,
 * agent policy). Everything that moves funds is signed by the user's wallet, never by this server,
 * except the devnet test-USDC faucet.
 */

export interface WebDeps {
  markets: MarketOps;
  store: DataStore;
  agent?: AgentRuntime;
  news?: NewsOracle;
  view(chainId: string): Promise<ChainView>;
  images?: MarketImages;
  log?: (m: string) => void;
}

const base58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const HOUR = 3_600_000;
/** Test USDC per faucet claim, and claims per address per UTC day. */
const FAUCET_USDC = Number(process.env.FAUCET_USDC ?? 1000);

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const bad = (m: string) => new HttpError(400, m);
const pk = (s: unknown, what: string) => {
  if (typeof s !== "string" || !base58.test(s)) throw bad(`${what} must be a Solana address`);
  return new PublicKey(s);
};
const num = (x: unknown, what: string, min = 0) => {
  const n = Number(x);
  if (!Number.isFinite(n) || n <= min) throw bad(`${what} must be a number above ${min}`);
  return n;
};
const wad = (x: bigint) => Number((x * 1_000_000n) / WAD) / 1_000_000;

// ------------------------------------------------------------------ chain spec from the Create page

interface WebEvent {
  label: string;
  /** Index of the earlier event this one depends on (default: the one just before). Lets one event drive several. */
  after?: number;
  /** Further earlier events it also depends on: the link then reads "if all of them happened" (a branch joining again). */
  alsoAfter?: number[];
  windowStart: string;
  windowEnd: string;
  settlement: { kind: "pyth"; feed: string; rule: string } | { kind: "news"; rule: string };
}
interface WebSpec {
  title: string;
  category?: string;
  events: WebEvent[];
}

const slug = (s: string, max = 24) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, max) || "event";

const STOP = new Set(["will", "the", "that", "this", "with", "from", "into", "than", "then", "does", "within", "window", "official", "sources", "confirm", "news", "oracle", "before", "after"]);
const keywords = (s: string) => [...new Set(s.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w.length >= 4 && !STOP.has(w.toLowerCase())))].slice(0, 6);

/** The Create page's market (one event or a chain) as a chain spec the forecasters and the program take. */
export function chainSpecOf(w: WebSpec, now = Date.now()): ChainSpec {
  if (!w || typeof w.title !== "string" || !w.title.trim()) throw bad("a market needs a title");
  if (!Array.isArray(w.events) || w.events.length < 1 || w.events.length > 6) throw bad("a market has 1 to 6 events");
  const ids = new Set<string>();
  const nodes = w.events.map((e, i) => {
    const start = Date.parse(e.windowStart);
    const end = Date.parse(e.windowEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw bad(`event ${i + 1}: the window must end after it starts`);
    if (!e.label?.trim()) throw bad(`event ${i + 1} needs a label`);
    let id = slug(e.label);
    while (ids.has(id)) id = `${id}_${i}`;
    ids.add(id);
    const from = i === 0 ? -1 : Number.isInteger(e.after) && e.after! >= 0 && e.after! < i ? e.after! : i - 1;
    const parent = from < 0 ? null : [...ids][from]!;
    const s = e.settlement;
    let source: ChainSpec["nodes"][number]["source"] | undefined;
    if (s?.kind === "pyth") {
      const feedId = (PYTH_FEEDS as Record<string, string>)[s.feed];
      const pct = /(\d+(?:\.\d+)?)%\s*of window start/.exec(s.rule);
      if (feedId && pct) {
        const v = Math.abs(Number(pct[1]) - 100);
        if (v > 0) source = { kind: "pyth_move", feedId, symbol: s.feed, direction: /≥|>=/.test(s.rule) ? "up" : "down", threshold: { unit: "pct", value: +v.toFixed(4) }, maxConfidenceRatio: 0.005 };
      }
    }
    if (!source) {
      const yesIf = s?.rule && s.rule.length >= 10 ? s.rule : `Official sources confirm: ${e.label}`;
      const words = keywords(e.label);
      const topics = words.length ? words : [e.label.slice(0, 40)];
      source = { kind: "judgment", question: e.label.endsWith("?") ? e.label : `${e.label}?`, resolversRequired: 2, news: { yesIf, mustMention: topics, topics, primary: [], minIndependent: 2, noByAbsence: true, correctionWindowMin: 60, giveUpHours: 24 } };
    }
    const prev = from < 0 ? undefined : w.events[from]!;
    const also = from < 0 ? [] : [...new Set((e.alsoAfter ?? []).filter((j) => Number.isInteger(j) && j >= 0 && j < i && j !== from))].map((j) => [...ids][j]!);
    return {
      id,
      label: e.label.trim(),
      parent,
      ...(also.length ? { also } : {}),
      linkType: prev ? `${slug(prev.label, 12)}->${slug(e.label, 12)}` : `root:${slug(e.label, 12)}`,
      source,
      window: { start: new Date(start).toISOString(), end: new Date(end).toISOString() },
    };
  });
  // Forecasts are sealed before the first window opens; the market opens once they are in.
  const first = Date.parse(nodes[0]!.window.start);
  if (first < now + 10 * 60_000) throw bad("the first event must start at least 10 minutes from now, so the forecasters can price it first");
  return {
    id: `${slug(w.title, 40)}-${now.toString(36)}`,
    title: w.title.trim().slice(0, 120),
    commitDeadline: new Date(first).toISOString(),
    nodes,
  } as ChainSpec;
}

/** What makes two events the same: how they settle and over which window (labels may be worded differently). */
function eventKey(n: ChainSpec["nodes"][number]): string {
  const src = n.source.kind === "pyth_move" ? `pyth:${n.source.symbol}:${n.source.direction}:${n.source.threshold.value}` : `news:${n.source.kind === "judgment" ? n.source.question.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() : n.id}`;
  return `${src}@${n.window.start}/${n.window.end}`;
}

/** The existing market with exactly these events over exactly these windows, if there is one. */
export function duplicateOf(spec: ChainSpec, existing: { chainId: string; spec: ChainSpec }[]): string | undefined {
  const key = nodeOrder(spec).map(eventKey).join(" > ");
  return existing.find((e) => nodeOrder(e.spec).map(eventKey).join(" > ") === key)?.chainId;
}

// ------------------------------------------------------------------ views

/** Bit string of a state, event 0 first ("101" = e0 yes, e1 no, e2 yes). */
const pathOf = (state: number, n: number) => Array.from({ length: n }, (_, i) => ((state >> i) & 1 ? "1" : "0")).join("");

type OrderNode = { id: string; parent: string | null; also?: string[] };
/** Indexes of each event's parents in market order (empty for the root). A chain can branch, and branches can join. */
const parentsOf = (order: OrderNode[]) =>
  order.map((n) => (n.parent === null ? [] : [n.parent, ...(n.also ?? [])].map((id) => order.findIndex((m) => m.id === id))));
/** Every parent's bit is set in state s. */
const allSet = (s: number, idx: number[]) => idx.every((j) => ((s >> j) & 1) === 1);

/** Path probabilities implied by a forecast (root, then each event given its parent). */
function pathsFromForecast(order: OrderNode[], f: ChainForecast | undefined): number[] {
  const n = order.length;
  const par = parentsOf(order);
  return Array.from({ length: 2 ** n }, (_, s) => {
    let p = 1;
    for (let i = 0; i < n; i++) {
      const yes = (s >> i) & 1;
      const q = par[i]!.length === 0 ? f?.root.p ?? 0.5 : allSet(s, par[i]!) ? f?.links[order[i]!.id]?.pGivenParent ?? 0.5 : f?.links[order[i]!.id]?.pGivenNotParent ?? 0.5;
      p *= yes ? q : 1 - q;
    }
    return p;
  });
}

function marginals(paths: number[], n: number) {
  const prob = (i: number) => paths.reduce((a, p, s) => a + ((s >> i) & 1 ? p : 0), 0);
  /** P(event i | its parents (indexes js) all happened, or not). */
  const cond = (i: number, parentYes: boolean, js: number[] = [i - 1]) => {
    let both = 0;
    let par = 0;
    paths.forEach((p, s) => {
      if (allSet(s, js) !== parentYes) return;
      par += p;
      if ((s >> i) & 1) both += p;
    });
    return par > 0 ? both / par : 0;
  };
  return { prob, cond };
}

function settlementOf(node: ChainSpec["nodes"][number]) {
  const s = node.source;
  if (s.kind === "pyth_move") {
    const t = s.threshold.unit === "pct" ? `${s.direction === "up" ? "≥" : "≤"} ${+(100 + (s.direction === "up" ? 1 : -1) * s.threshold.value).toFixed(2)}% of window start` : `moves ${s.direction} by ${s.threshold.value}`;
    return { kind: "pyth" as const, feed: s.symbol, rule: `${s.symbol.split(".").pop()} at window end ${t}` };
  }
  if (s.kind === "judgment") return { kind: "news" as const, rule: s.news?.yesIf ?? s.question };
  return { kind: "news" as const, rule: node.label };
}

interface Item {
  id: string;
  entry: ChainEntry & { market?: { address?: string; b: number; feeBps: number } };
  listing?: MarketListing;
}

/** The on-chain market list, shared for a few seconds; when the RPC refuses (rate limits), the last good list is used. */
let listCache: { at: number; p: Promise<MarketListing[]>; last?: MarketListing[] } | undefined;
async function marketList(d: WebDeps): Promise<MarketListing[]> {
  if (!listCache || Date.now() - listCache.at > 10_000) {
    const prev = listCache?.last;
    const p = withBackoff(() => d.markets.list(), 3, 700);
    listCache = { at: Date.now(), p, last: prev };
    p.then((l) => { if (listCache?.p === p) listCache.last = l; }).catch(() => { if (listCache?.p === p) listCache.at = 0; });
  }
  const c = listCache;
  try {
    return await c.p;
  } catch (e) {
    if (c.last) return c.last;
    throw e;
  }
}

async function items(d: WebDeps): Promise<Item[]> {
  const [listings, chains] = await Promise.all([marketList(d), d.store.chains()]);
  const out: Item[] = [];
  for (const entry of chains as Item["entry"][]) {
    if (!entry.market) continue;
    const listing = entry.market.address ? listings.find((l) => l.address === entry.market!.address) : undefined;
    // a request the daemon gave up on (its first window passed before it could open) is not shown
    if (!listing && Date.now() > Date.parse(entry.spec.commitDeadline)) continue;
    out.push({ id: listing?.address ?? entry.chainId, entry, listing });
  }
  return out;
}

/** One transaction on a market, read from how much USDC moved in or out of its vault. */
interface TradeInfo {
  sig: string;
  at: string;
  who: string;
  usdc: number;
  side: "open" | "buy" | "sell" | "back" | "claim";
}

/** Only buys and sells are trades: opening deposits, backing and book claims move USDC too. */
const isTrade = (t: TradeInfo) => t.side === "buy" || t.side === "sell";

/** Confirmed transactions never change: each one is parsed once per process. */
const txInfo = new Map<string, TradeInfo | null>();
const tradeCache = new Map<string, { at: number; p: Promise<TradeInfo[]>; last?: TradeInfo[] }>();

function tradeOf(tx: ParsedTransactionWithMeta | null, sig: string, vaultOwner: string): TradeInfo | null {
  if (!tx || tx.meta?.err) return null;
  const vault = (b?: { owner?: string; uiTokenAmount: { amount: string } }[] | null) => b?.find((x) => x.owner === vaultOwner)?.uiTokenAmount.amount;
  const pre = vault(tx.meta?.preTokenBalances);
  const post = vault(tx.meta?.postTokenBalances);
  if (post === undefined) return null;
  const delta = BigInt(post) - BigInt(pre ?? "0");
  if (delta === 0n) return null;
  const logs = tx.meta?.logMessages ?? [];
  const book = logs.some((l) => l === "Program log: Instruction: Back") ? "back" : logs.some((l) => l === "Program log: Instruction: ClaimBook") ? "claim" : undefined;
  return {
    sig,
    at: new Date((tx.blockTime ?? 0) * 1000).toISOString(),
    who: tx.transaction.message.accountKeys[0]!.pubkey.toBase58(),
    usdc: Math.abs(Number(delta)) / 1e6,
    side: book ?? (pre === undefined ? "open" : delta > 0n ? "buy" : "sell"),
  };
}

async function readTrades(conn: Connection, market: string): Promise<TradeInfo[]> {
  // the market's USDC sits in a token account owned by its vault PDA
  const vaultOwner = vaultPda(new PublicKey(market)).toBase58();
  const sigs = (await withBackoff(() => conn.getSignaturesForAddress(new PublicKey(market), { limit: 50 }, "confirmed"))).filter((s) => !s.err);
  for (const { signature } of sigs) {
    if (txInfo.has(signature)) continue;
    try {
      txInfo.set(signature, tradeOf(await getTransactionPaced(conn, signature), signature, vaultOwner));
    } catch {
      break; // the RPC is busy: show what is known, the next refresh continues
    }
  }
  return sigs.map((s) => txInfo.get(s.signature)).filter((t): t is TradeInfo => !!t);
}

/** A market's trades, newest first, refreshed at most once a minute; a page never waits more than a few seconds. */
async function tradesOf(d: WebDeps, market: string): Promise<TradeInfo[]> {
  let c = tradeCache.get(market);
  if (!c || Date.now() - c.at > 60_000) {
    const prev = c?.last;
    const p = readTrades(d.markets.client().conn, market).catch(() => prev ?? []);
    c = { at: Date.now(), p, last: prev };
    tradeCache.set(market, c);
    const entry = c;
    void p.then((v) => (entry.last = v));
  }
  const timeout = new Promise<undefined>((r) => setTimeout(() => r(undefined), 4000));
  return (await Promise.race([c.p, timeout])) ?? c.last ?? [];
}

async function summaryOf(d: WebDeps, it: Item) {
  const spec = it.entry.spec;
  const order = nodeOrder(spec);
  const n = order.length;
  const v: MarketView | undefined = it.listing?.view;
  const paths = v ? v.statePrices.slice(0, 2 ** n).map(wad) : pathsFromForecast(order, (await d.store.round(it.entry.chainId))?.consensus ?? (await d.store.round(it.entry.chainId))?.baseline);
  const { prob } = marginals(paths, n);
  const category = categoryOf(spec);
  const trades = it.listing ? await tradesOf(d, it.listing.address) : [];
  return {
    id: it.id,
    chainId: it.entry.chainId,
    // hourly markets repeat: name each by the hour it starts so the list tells them apart
    title: spec.title.endsWith("(hourly)") ? `${spec.title.replace(/\s*\(hourly\)$/, "").replace("->", "→")} · ${order[0]!.window.start.slice(11, 16)} UTC` : spec.title,
    category,
    status: v ? v.status : ("awaiting" as const),
    // a market opens once the AI agents have forecast it; they start this long before its commit deadline
    forecastsFrom: v ? undefined : new Date(Date.parse(spec.commitDeadline) - Number(process.env.FORECAST_LEAD_MIN ?? 60) * 60_000).toISOString(),
    currency: "USDC" as const,
    liquidity: v ? Number(v.b) / 1e6 : it.entry.market!.b,
    volume: Math.round(trades.filter(isTrade).reduce((a, t) => a + t.usdc, 0) * 100) / 100,
    traders: new Set(trades.filter(isTrade).map((t) => t.who)).size,
    image: d.images?.pathFor(it.entry.chainId, spec.title, order.map((n) => n.label), category),
    events: order.map((node, i) => ({
      id: node.id,
      label: node.label,
      parent: node.parent,
      also: node.also,
      probability: v && (v.resolvedMask >> i) & 1 ? ((v.outcomeMask >> i) & 1 ? 1 : 0) : prob(i),
      resolved: v && (v.resolvedMask >> i) & 1 ? ((v.outcomeMask >> i) & 1) === 1 : null,
      windowStart: node.window.start,
      windowEnd: node.window.end,
      settlement: settlementOf(node),
    })),
    _paths: paths,
    _trades: trades,
  };
}

/**
 * The chain's topic log, read in the background: a page never waits on a slow RPC for more than a few
 * seconds, and later requests get the last read (refreshed at most once a minute).
 */
const viewCache = new Map<string, { at: number; p: Promise<ChainView | undefined>; last?: ChainView }>();
async function chainViewOf(d: WebDeps, chainId: string): Promise<ChainView | undefined> {
  let c = viewCache.get(chainId);
  if (!c || Date.now() - c.at > 60_000) {
    const prev = c?.last;
    const p = d.view(chainId).catch(() => prev);
    c = { at: Date.now(), p, last: prev };
    viewCache.set(chainId, c);
    const entry = c;
    void p.then((v) => (entry.last = v ?? entry.last));
  }
  const timeout = new Promise<undefined>((r) => setTimeout(() => r(undefined), 4000));
  return (await Promise.race([c.p, timeout])) ?? c.last;
}

async function detailOf(d: WebDeps, it: Item) {
  const { _paths: paths, _trades: trades, ...s } = await summaryOf(d, it);
  const n = s.events.length;
  const { cond } = marginals(paths, n);
  const cv = await chainViewOf(d, it.entry.chainId);
  const order = nodeOrder(it.entry.spec);
  return {
    ...s,
    links: s.events.slice(1).map((e, k) => {
      const js = parentsOf(order)[k + 1]!.map((j) => Math.max(0, j));
      return { to: e.id, from: order[js[0]!]!.id, also: js.slice(1).map((j) => order[j]!.id), ifHappened: cond(k + 1, true, js), ifNot: cond(k + 1, false, js) };
    }),
    paths: paths.map((p, st) => ({ path: pathOf(st, n), probability: p })),
    feeBps: it.listing?.view.feeBps ?? it.entry.market!.feeBps,
    subsidy: it.listing ? Number(it.listing.view.lossBound) / 1e6 : 0,
    address: it.listing?.address ?? null,
    explorer: it.listing?.url ?? null,
    topic: it.entry.topicId,
    forecasts: (cv?.agents ?? []).map((a) => ({
      agent: a.name || a.agentId,
      role: a.role,
      summary: a.revealed ? "Revealed after the deadline" : "Sealed: the hash is on chain, the numbers stay hidden until the deadline",
      first: a.forecast?.root.p ?? NaN,
      links: order.slice(1).map((node) => ({ to: node.id, ifHappened: a.forecast?.links[node.id]?.pGivenParent ?? NaN, ifNot: a.forecast?.links[node.id]?.pGivenNotParent ?? NaN })),
      skill: a.links.length ? a.totalSkill : null,
      sealedAt: cv!.timeline.find((t) => t.seq === a.commitSeq)?.ts ? new Date(cv!.timeline.find((t) => t.seq === a.commitSeq)!.tsMs).toISOString() : "",
      commitSig: a.commitHash,
    })),
    activity: [
      ...trades.map((t) => ({
        at: t.at,
        kind: t.side === "open" ? ("open" as const) : ("trade" as const),
        text:
          t.side === "open"
            ? `Market opened with ${t.usdc.toFixed(2)} USDC of liquidity`
            : `${{ buy: "Buy", sell: "Sell", back: "Backed", claim: "Earnings claimed" }[t.side]} · ${t.usdc.toFixed(2)} USDC · ${t.who.slice(0, 4)}…${t.who.slice(-4)}`,
        sig: t.sig,
      })),
      ...(cv?.timeline ?? [])
        // trades come from the vault above; the topic adds sealed forecasts, reveals and settlements
        .filter((t) => t.type === "resolution" || t.type === "commit" || t.type === "reveal")
        .map((t) => ({ at: new Date(t.tsMs).toISOString(), kind: t.type === "resolution" ? ("settle" as const) : ("seal" as const), text: t.summary, sig: "" })),
    ]
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, 30),
  };
}

async function find(d: WebDeps, id: string): Promise<Item> {
  const it = (await items(d)).find((x) => x.id === id || x.entry.chainId === id);
  if (!it) throw new HttpError(404, `unknown market ${id}`);
  return it;
}

async function positionsOf(d: WebDeps, owner: string) {
  const c = d.markets.client();
  const out = [];
  for (const it of await items(d)) {
    if (!it.listing) continue;
    const held = await c.positions(it.listing.address, owner).catch(() => []);
    const order = nodeOrder(it.entry.spec);
    for (const p of held) {
      const price = wad(it.listing.view.statePrices[p.state] ?? 0n);
      out.push({ marketId: it.id, title: it.entry.spec.title, event: Object.fromEntries(order.map((node, i) => [node.id, ((p.state >> i) & 1) === 1])), shares: Number(p.shares) / 1e6, avgPrice: p.shares > 0n ? Math.max(0, Number(p.spent) / Number(p.shares)) : 0, price });
    }
  }
  return out;
}

// ------------------------------------------------------------------ earnings book

const usd = (x: bigint) => Number(x) / 1e6;
const firstWindow = (mk: MarketAccount) => Math.min(...mk.nodes.map((n) => n.windowStart));

/** The market's earnings book as the market page shows it. */
async function bookOf(d: WebDeps, id: string) {
  const it = await find(d, id);
  if (!it.listing) return null;
  const e = await d.markets.client().earnings(it.listing.address);
  if (!e) return null;
  return bookView(e.market, e.book);
}

function bookView(mk: MarketAccount, book: BookAccount) {
  const t = bookTotals(mk, book);
  const untraded = mk.feesAccrued === 0n && mk.totalShares.every((x) => x === 0n);
  return {
    split: { owners: 40, liquidity: 40, protocol: 20 },
    status: mk.status,
    settled: t.settled,
    feesSoFar: usd(t.fees),
    pool: usd(t.pool),
    owners: book.owners.map((o, i) => ({ wallet: o.owner.toBase58(), role: i === 0 ? "chain" : "event", pct: o.bps / 100, amount: usd(t.shares.owner(i)), claimed: o.claimed })),
    house: { wallet: mk.creator.toBase58(), stake: usd(book.houseStake), amount: usd(t.shares.stake(book.houseStake)), claimed: book.houseClaimed },
    backed: usd(book.backed),
    protocol: { amount: usd(t.shares.protocol), claimed: book.protocolClaimed },
    backing: { open: mk.status === "open" && Date.now() / 1000 < firstWindow(mk), closesAt: new Date(firstWindow(mk) * 1000).toISOString(), deepens: untraded },
  };
}

/** Everything a wallet earns or can claim across books: as an owner, the house, a backer or the protocol. */
async function earningsOf(d: WebDeps, wallet: string) {
  const c = d.markets.client();
  const [list, books, stakes, cfg] = await Promise.all([items(d), c.books(), c.stakes(wallet), c.config()]);
  const byAddr = new Map(list.filter((it) => it.listing).map((it) => [it.listing!.address, it]));
  const rows: { marketId: string; title: string; role: string; roleKey: BookRole; index: number; stake?: number; pct?: number; amount: number; status: string; claimable: boolean; claimed: boolean }[] = [];
  for (const book of books) {
    const it = byAddr.get(book.market.toBase58());
    if (!it) continue;
    const mk = await c.account(it.listing!.address);
    const t = bookTotals(mk, book);
    const add = (role: string, roleKey: BookRole, index: number, amount: bigint, claimed: boolean, extra: { stake?: number; pct?: number } = {}) =>
      rows.push({ marketId: it.id, title: it.entry.spec.title, role, roleKey, index, ...extra, amount: usd(amount), status: mk.status, claimable: t.settled && !claimed && amount > 0n, claimed });
    book.owners.forEach((o, i) => {
      if (o.owner.toBase58() === wallet) add(i === 0 ? "Chain owner" : "Event owner", "owner", i, t.shares.owner(i), o.claimed, { pct: o.bps / 100 });
    });
    if (mk.creator.toBase58() === wallet) add("House stake", "house", 0, t.shares.stake(book.houseStake), book.houseClaimed, { stake: usd(book.houseStake) });
    const st = stakes.find((x) => x.market.equals(book.market));
    if (st) add("Backer", "backer", 0, t.shares.stake(st.stake), st.claimed, { stake: usd(st.stake) });
    if (cfg?.feeRecipient.toBase58() === wallet) add("Protocol", "protocol", 0, t.shares.protocol, book.protocolClaimed);
  }
  return { wallet, total: rows.reduce((a, r) => a + r.amount, 0), claimable: rows.filter((r) => r.claimable).reduce((a, r) => a + r.amount, 0), rows };
}

async function policyOf(d: WebDeps, owner: string) {
  const acct = d.agent ? (await d.agent.accounts.list()).find((a) => a.owner === owner) : undefined;
  if (!acct) return null;
  const c = d.markets.client();
  const address = policyPda(new PublicKey(owner), new PublicKey(acct.address));
  const pol = await c.policy(address);
  if (!pol) return null;
  const esc = await c.conn.getTokenAccountBalance(escrowPda(address)).catch(() => null);
  return {
    address: address.toBase58(),
    agent: acct.address,
    escrowUsdc: esc ? Number(esc.value.amount) / 1e6 : 0,
    perTradeCap: Number(pol.perTradeCap) / 1e6,
    dailyCap: Number(pol.dailyCap) / 1e6,
    spentToday: Number(pol.spentToday) / 1e6,
    killed: pol.killed,
    allowedMarkets: pol.allowedMarkets.length ? pol.allowedMarkets.map((m) => m.toBase58()) : ("all" as const),
    trades: Number(pol.totalTrades),
  };
}

async function oracleFeed(d: WebDeps) {
  const records: unknown[] = [];
  const chains = await d.store.chains();
  for (const r of (await d.news?.records().catch(() => [])) ?? []) {
    const res = r.result as { status?: string; happened?: boolean; detail?: string };
    const node = chains.find((c) => c.chainId === r.chainId)?.spec.nodes.find((x) => x.id === r.nodeId);
    records.push({ at: r.at, eventId: r.nodeId, label: node?.label ?? r.question, kind: "news", outcome: res?.status === "resolved" ? !!res.happened : null, detail: res?.detail ?? `${r.captures} captures, ${r.readers} readers`, sources: [], recordHash: r.recordHash, sig: "" });
  }
  // Pyth settlements come from the topic logs of chains with markets.
  const all = await items(d).catch(() => [] as Item[]);
  for (const it of all.slice(0, 20)) {
    try {
      const v = await chainViewOf(d, it.entry.chainId);
      if (!v) continue;
      for (const t of v.timeline.filter((x) => x.type === "resolution" && x.nodeId)) {
        const node = it.entry.spec.nodes.find((x) => x.id === t.nodeId);
        if (node?.source.kind !== "pyth_move") continue;
        records.push({ at: new Date(t.tsMs).toISOString(), eventId: node.id, label: node.label, kind: "pyth", outcome: /HAPPENED/.test(t.summary) ? true : /did not happen/.test(t.summary) ? false : null, detail: t.summary, sources: [{ name: "Pyth" }], recordHash: "", sig: "" });
      }
    } catch {
      /* skip unreadable topics */
    }
  }
  records.sort((a, b) => String((b as { at: string }).at).localeCompare(String((a as { at: string }).at)));
  // What settles next, so the page says when the first verdicts land.
  const now = Date.now();
  const upcoming = all
    .flatMap((it) =>
      it.entry.spec.nodes
        .filter((n) => Date.parse(n.window.end) > now)
        .map((n) => ({ at: n.window.end, label: n.label, kind: n.source.kind === "pyth_move" ? "pyth" : "news", market: it.entry.spec.title })),
    )
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(0, 8);
  const caps = d.news ? await d.news.store.captures().catch(() => []) : [];
  const headlines = caps
    .slice(-25)
    .reverse()
    .map((c) => ({ at: c.firstSeenAt, source: c.sourceId, title: c.title, touches: [] }));
  return { records: records.slice(0, 50), upcoming, headlines };
}

// ------------------------------------------------------------------ transactions

const maskOf = (order: { id: string }[], select: Record<string, boolean>) => {
  const n = order.length;
  let mask = 0n;
  for (let s = 0; s < 2 ** n; s++) {
    let ok = true;
    for (const [id, want] of Object.entries(select)) {
      const i = order.findIndex((x) => x.id === id);
      if (i < 0) throw bad(`unknown event ${id}`);
      if ((((s >> i) & 1) === 1) !== want) ok = false;
    }
    if (ok) mask |= 1n << BigInt(s);
  }
  if (Object.keys(select).length === 0) throw bad("pick at least one event outcome");
  return mask;
};

async function tradeTx(d: WebDeps, side: "buy" | "sell", b: Record<string, unknown>) {
  const it = await find(d, String(b.market));
  if (!it.listing) throw bad("this market is not open yet: the forecasters are still pricing it");
  const owner = pk(b.owner, "owner");
  const shares = toUnits(num(b.shares, "shares"));
  const mask = maskOf(nodeOrder(it.entry.spec), (b.select ?? b.event ?? {}) as Record<string, boolean>);
  const c = d.markets.client();
  if (side === "buy") {
    const q = await c.quoteBuy(it.listing.address, mask, shares);
    const limit = b.maxCost !== undefined ? toUnits(num(b.maxCost, "maxCost")) : q.total + q.total / 50n + 1n;
    return { tx: await c.buyTx(owner, it.listing.address, mask, shares, limit > q.total ? limit : q.total + 1n), cost: Number(q.total) / 1e6 };
  }
  const q = await c.quoteSell(it.listing.address, mask, shares);
  const min = b.minProceeds !== undefined ? toUnits(Number(b.minProceeds)) : q.net - q.net / 50n;
  return { tx: await c.sellTx(owner, it.listing.address, mask, shares, min > 0n ? min : 0n), proceeds: Number(q.net) / 1e6 };
}

/** Policy transactions: create (with an optional escrow deposit), update caps / kill switch, deposit, withdraw. */
async function policyTx(d: WebDeps, action: string, b: Record<string, unknown>) {
  if (!d.agent) throw new HttpError(404, "agents are not enabled");
  const owner = pk(b.owner, "owner");
  const c: MarketsClient = d.markets.client();
  let acct = (await d.agent.accounts.list()).find((a) => a.owner === owner.toBase58());
  let apiKey: string | undefined;
  if (action === "create" && !acct) {
    const made = await d.agent.createAccount(`wallet ${owner.toBase58().slice(0, 6)}`);
    made.account.owner = owner.toBase58();
    await d.agent.accounts.save(made.account);
    acct = made.account;
    apiKey = made.apiKey;
  }
  if (!acct) throw bad("this wallet has no agent yet: create one first");
  const agent = new PublicKey(acct.address);
  const policy = policyPda(owner, agent);
  const allowed = Array.isArray(b.allowedMarkets) ? (b.allowedMarkets as unknown[]).map((m) => pk(m, "allowed market")) : [];
  const ixs: TransactionInstruction[] = [];
  if (action === "create") {
    ixs.push(createPolicyIx(owner, agent, c.mint, toUnits(num(b.perTradeCap ?? 10, "perTradeCap")), toUnits(num(b.dailyCap ?? 50, "dailyCap")), allowed).ix);
    const dep = Number(b.deposit ?? 0);
    if (dep > 0) ixs.push(createAtaIdempotentIx(owner, owner, c.mint), transferIx(ataOf(owner, c.mint), escrowPda(policy), owner, toUnits(dep)));
  } else if (action === "update") {
    const cur = await c.policy(policy);
    if (!cur) throw bad("no agent policy on chain for this wallet");
    const per = b.perTradeCap !== undefined ? toUnits(num(b.perTradeCap, "perTradeCap")) : cur.perTradeCap;
    const day = b.dailyCap !== undefined ? toUnits(num(b.dailyCap, "dailyCap")) : cur.dailyCap;
    ixs.push(updatePolicyIx(owner, agent, per, day, b.killed !== undefined ? !!b.killed : cur.killed, b.allowedMarkets !== undefined ? allowed : cur.allowedMarkets));
  } else if (action === "deposit") {
    ixs.push(transferIx(ataOf(owner, c.mint), escrowPda(policy), owner, toUnits(num(b.amount, "amount"))));
  } else if (action === "withdraw") {
    const esc = await c.conn.getTokenAccountBalance(escrowPda(policy)).catch(() => null);
    const all = esc ? BigInt(esc.value.amount) : 0n;
    const amt = b.amount !== undefined ? toUnits(num(b.amount, "amount")) : all;
    if (amt <= 0n) throw bad("the escrow is empty");
    ixs.push(createAtaIdempotentIx(owner, owner, c.mint), withdrawEscrowIx(owner, agent, ataOf(owner, c.mint), amt));
  } else throw new HttpError(404, `unknown policy action ${action}`);
  return { tx: await c.unsigned(owner, ixs), policy: policy.toBase58(), agent: agent.toBase58(), ...(apiKey ? { apiKey } : {}) };
}


// ------------------------------------------------------------------ agentic drafting

const DRAFT_FEEDS = ["Crypto.SOL/USD", "Crypto.BTC/USD", "Crypto.ETH/USD", "Metal.XAU/USD", "FX.USD/JPY", "FX.EUR/USD"];

const DRAFT_SYSTEM = `You draft prediction markets for Domino on Solana. A market is ONE event, or a CHAIN of 2 to 6 events where
each event depends on an earlier one: by default the one just before it ("X, then Y"). When one event drives several
("if BTC rallies, ETH and SOL follow"), give each later event "after": <index of the event it depends on, 0-based>.
When an event needs two earlier ones to both happen (branches joining again), also give "alsoAfter": [<other index>].
Reply with JSON only:
{"reply": "<one or two sentences: what you drafted and why each event settles the way it does>",
 "spec": {"title": "<short title>", "category": "crypto"|"economy"|"politics"|"sports",
  "events": [{"label": "<short label>", "after": <optional index>, "windowStart": "<ISO UTC>", "windowEnd": "<ISO UTC>",
   "settlement": {"kind": "pyth", "feed": "<feed>", "rule": "<PAIR> at window end ≥ 101% of window start"}
              | {"kind": "news", "rule": "Official sources confirm “<label>” within the window (news oracle)"}}]}}
Settlement: use "pyth" ONLY for a price move of one of these feeds: ${DRAFT_FEEDS.join(", ")}; the rule must be exactly
"<PAIR> at window end ≥ <100+pct>% of window start" for up, or "≤ <100-pct>% of window start" for down (PAIR like SOL/USD;
default 1% if no size is given). Everything else (elections, rates decisions, sports, launches, any asset not listed)
uses "news". Windows: events run in order, never in the past, the first starts at the next full hour unless the user
says otherwise, one hour long unless the user gives a time ("by Friday", "today", "on Dec 17"). If the user is refining
an existing draft (given as CURRENT), change only what they ask. Never invent facts in labels.`;

async function draftWithModel(text: string, current: unknown, now = new Date()): Promise<{ spec: WebSpec; reply: string }> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new HttpError(501, "no drafting model on this server");
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: process.env.GROQ_MODEL ?? "openai/gpt-oss-120b",
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: DRAFT_SYSTEM },
        { role: "user", content: `NOW: ${now.toISOString()}
${current ? `CURRENT: ${JSON.stringify(current)}
` : ""}REQUEST: ${text.slice(0, 800)}` },
      ],
    }),
    signal: AbortSignal.timeout(25_000),
  }).catch(() => null);
  if (!res || !res.ok) throw new HttpError(501, "the drafting model is unavailable");
  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  let out: { spec?: WebSpec; reply?: string };
  try {
    out = JSON.parse(body.choices?.[0]?.message?.content ?? "{}");
  } catch {
    throw new HttpError(501, "the drafting model returned no JSON");
  }
  const spec = out.spec;
  if (!spec?.events?.length || spec.events.length > 6) throw new HttpError(501, "the drafting model returned no events");
  const HOURMS = 3_600_000;
  let prevEnd = Math.ceil(now.getTime() / HOURMS) * HOURMS;
  spec.events = spec.events.map((e) => {
    // keep the order and the future; fix anything the model got wrong
    let start = Date.parse(e.windowStart);
    let end = Date.parse(e.windowEnd);
    if (!Number.isFinite(start) || start < prevEnd) start = prevEnd;
    if (!Number.isFinite(end) || end <= start) end = start + HOURMS;
    prevEnd = end;
    let settlement = e.settlement;
    if (settlement?.kind === "pyth" && !(DRAFT_FEEDS.includes(settlement.feed) && /(?:≥|≤)\s*\d+(?:\.\d+)?% of window start/.test(settlement.rule))) settlement = { kind: "news", rule: "" };
    if (!settlement || settlement.kind !== "pyth") settlement = { kind: "news", rule: settlement?.rule && settlement.rule.length >= 10 ? settlement.rule : `Official sources confirm “${e.label.replace(/\?$/, "")}” within the window (news oracle)` };
    return { label: String(e.label).slice(0, 80), after: Number.isInteger(e.after) ? e.after : undefined, alsoAfter: Array.isArray(e.alsoAfter) ? e.alsoAfter.filter((j) => Number.isInteger(j)) : undefined, windowStart: new Date(start).toISOString(), windowEnd: new Date(end).toISOString(), settlement };
  });
  if (!["crypto", "economy", "politics", "sports"].includes(spec.category ?? "")) spec.category = spec.events.every((e) => e.settlement.kind === "pyth") ? "crypto" : "economy";
  spec.title = (spec.title || spec.events.map((e) => e.label).join(" → ")).slice(0, 120);
  return { spec, reply: out.reply ?? `Drafted ${spec.events.length === 1 ? "one event" : `a chain of ${spec.events.length} events`}.` };
}

// ------------------------------------------------------------------ routes

const faucetLog = new Map<string, string>();

export function createWebRoutes(d: WebDeps) {
  const get: [RegExp, (m: RegExpMatchArray, url: URL) => Promise<unknown>][] = [
    [/^\/api\/markets$/, async () => Promise.all((await items(d)).map(async (it) => (({ _paths, _trades, ...s }) => s)(await summaryOf(d, it))))],
    [/^\/api\/markets\/([A-Za-z0-9_-]{3,80})$/, async (m) => detailOf(d, await find(d, m[1]!))],
    [/^\/api\/positions\/([1-9A-HJ-NP-Za-km-z]{32,44})$/, async (m) => positionsOf(d, m[1]!)],
    [/^\/api\/earnings\/([1-9A-HJ-NP-Za-km-z]{32,44})$/, async (m) => earningsOf(d, m[1]!)],
    [/^\/api\/book\/([A-Za-z0-9_-]{3,80})$/, async (m) => bookOf(d, m[1]!)],
    [/^\/api\/policy\/([1-9A-HJ-NP-Za-km-z]{32,44})$/, async (m) => policyOf(d, m[1]!)],
    [/^\/api\/balance\/([1-9A-HJ-NP-Za-km-z]{32,44})$/, async (m) => ({ usdc: Number(await d.markets.client().balance(new PublicKey(m[1]!))) / 1e6, mint: d.markets.deployment.mint })],
    [/^\/api\/oracle$/, async () => oracleFeed(d)],
    [/^\/api\/deployment$/, async () => d.markets.deployment],
    // Solana Actions (Blinks): a market as a shareable buy card.
    [
      /^\/api\/actions\/markets\/([A-Za-z0-9_-]{3,80})$/,
      async (m, url) => {
        const s = await summaryOf(d, await find(d, m[1]!));
        const first = s.events[0]!;
        return {
          type: "action",
          icon: s.image ? `${url.origin}${s.image}` : undefined,
          title: s.title,
          description: s.events.map((e) => `${e.label}: ${(e.probability * 100).toFixed(1)}%`).join(" · "),
          label: "Buy YES",
          links: {
            actions: [
              { type: "transaction", label: `YES on ${first.label} (5 shares)`, href: `${url.pathname}?event=${first.id}&yes=1&shares=5` },
              { type: "transaction", label: `NO on ${first.label} (5 shares)`, href: `${url.pathname}?event=${first.id}&yes=0&shares=5` },
            ],
          },
        };
      },
    ],
  ];

  async function post(path: string, body: Record<string, unknown>, url: URL): Promise<unknown | undefined> {
    if (path === "/api/markets/draft" && typeof body.text === "string") return draftWithModel(body.text, body.current);
    if (path === "/api/markets/propose") {
      const spec = chainSpecOf(body as unknown as WebSpec);
      const dup = duplicateOf(spec, (await d.store.chains()) as { chainId: string; spec: ChainSpec }[]);
      if (dup) throw new HttpError(409, `this market already exists (${dup}): the same events over the same windows can only be listed once. Change a window to open another in its series.`);
      const liquidity = Math.min(Math.max(Number(body.liquidity ?? 10), 5), 500);
      const proposer = typeof body.creator === "string" && base58.test(body.creator) ? body.creator : undefined;
      const e = await d.markets.launch(spec, { b: liquidity, proposer });
      d.log?.(`[${e.chainId}] proposed from the web (${spec.nodes.length} event(s))`);
      return { chainId: e.chainId, topic: e.topicId, id: e.chainId };
    }
    if (path === "/api/tx/buy") return tradeTx(d, "buy", body);
    if (path === "/api/tx/sell") return tradeTx(d, "sell", body);
    if (path === "/api/tx/redeem") {
      const it = await find(d, String(body.market));
      if (!it.listing) throw bad("this market never opened");
      const owner = pk(body.owner, "owner");
      const c = d.markets.client();
      return { tx: it.listing.view.status === "cancelled" ? await c.refundTx(owner, it.listing.address) : await c.redeemTx(owner, it.listing.address) };
    }
    if (path === "/api/tx/back") {
      const it = await find(d, String(body.market));
      if (!it.listing) throw bad("this market has not opened yet");
      const amount = Number(body.amount);
      if (!(amount >= 1 && amount <= 10_000)) throw bad("back with 1 to 10,000 USDC");
      return { tx: await d.markets.client().backTx(pk(body.owner, "owner"), it.listing.address, toUnits(amount)) };
    }
    if (path === "/api/tx/claim-share") {
      const it = await find(d, String(body.market));
      if (!it.listing) throw bad("this market never opened");
      const role = String(body.role) as BookRole;
      if (!["owner", "house", "backer", "protocol"].includes(role)) throw bad("role is owner, house, backer or protocol");
      const owner = pk(body.owner, "owner");
      return { tx: await d.markets.client().claimBookTx(owner, it.listing.address, owner, role, Number(body.index ?? 0)) };
    }
    const pol = /^\/api\/tx\/policy\/(create|update|deposit|withdraw)$/.exec(path);
    if (pol) return policyTx(d, pol[1]!, body);
    if (path === "/api/faucet") {
      const owner = pk(body.owner, "owner");
      const day = new Date().toISOString().slice(0, 10);
      if (faucetLog.get(owner.toBase58()) === day) throw new HttpError(429, "one faucet claim per wallet per day");
      const op = d.markets.operator();
      const sig = await op.mintTo(owner, toUnits(FAUCET_USDC));
      faucetLog.set(owner.toBase58(), day);
      return { sig, usdc: FAUCET_USDC };
    }
    const act = /^\/api\/actions\/markets\/([A-Za-z0-9_-]{3,80})$/.exec(path);
    if (act) {
      const it = await find(d, act[1]!);
      const ev = url.searchParams.get("event") ?? nodeOrder(it.entry.spec)[0]!.id;
      const r = await tradeTx(d, "buy", { market: it.id, owner: body.account, select: { [ev]: url.searchParams.get("yes") !== "0" }, shares: Number(url.searchParams.get("shares") ?? 5) });
      return { type: "transaction", transaction: r.tx, message: `Buying ${url.searchParams.get("shares") ?? 5} shares for about ${r.cost?.toFixed(2)} USDC` };
    }
    return undefined;
  }

  return { get, post, HttpError };
}

export { HttpError, HOUR };
