import * as z from "zod/v4";
import { describeRule } from "@domino/agents";
import type { ActionMessage } from "@domino/solana";
import { eventMask, toUnits, type MarketsClient } from "@domino/markets";
import { PublicKey } from "@solana/web3.js";
import { explorerUrl } from "../marketops.js";
import { applyPolicy, checkLaunch, checkTrade, fmt, recordSpend, type AccountStore, type AgentAccount, type Rule } from "./accounts.js";
import type { MarketListing, MarketOps } from "../marketops.js";
import { aboutTopic, type Condition, type NewsItem } from "./scenario.js";
import { FEED_TOPICS, type Insight } from "./watcher.js";
import type { DataStore } from "../store.js";
import type { TradingPort } from "./trading.js";

export type { TradingPort } from "./trading.js";

/**
 * The Domino agent's tools. The agent window and the MCP server both call exactly these, so what
 * the agent can do for a user is defined once. Writes run from the user's agent account, are checked
 * against its limits first, and are logged to the market's topic on Solana.
 */

export interface ToolContext {
  ops: Pick<MarketOps, "list" | "draft" | "launch">;
  store: DataStore;
  accounts: AccountStore;
  /** The caller's agent account, when authenticated. */
  user?: AgentAccount;
  /** A port trading from the user's agent account (through its on-chain policy when a wallet is linked). */
  trading(user: AgentAccount): TradingPort;
  /** A read-only port. */
  reader(): TradingPort;
  /** The markets client that builds unsigned transactions for people who sign with their own wallet. */
  client?(): MarketsClient;
  /** Log an action to a chain's topic (operator-paid). */
  postAction?(chainId: string, msg: ActionMessage): Promise<void>;
  now?: () => Date;
  /** Who is calling describe_agent: the user from the dashboard, or an agent (default). */
  profileBy?: "user" | "agent";
  /** Headlines the news oracle captured (newest last or any order). */
  news?(): Promise<NewsItem[]>;
  /** What the agent heard in the background and suggested (newest first). */
  insights?(): Promise<Insight[]>;
}

export interface Tool {
  name: string;
  description: string;
  input: z.ZodType;
  write: boolean;
  run(ctx: ToolContext, input: never): Promise<unknown>;
}

// ------------------------------------------------------------------ helpers

const pct = (wad: bigint) => Math.round(Number((wad * 10_000n) / 10n ** 18n)) / 100;
/** Shares (or USDC) to base units: 1 share = 1e6 = 1 USDC. */
const units = (shares: number) => toUnits(shares);
const address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "a Solana address (base58)");
const eventInput = z
  .record(z.string(), z.boolean())
  .describe('Which outcomes you are betting on, by event id: {"eth_down": true} or {"btc_down": true, "eth_down": false}. Events you leave out can go either way.');

class ToolError extends Error {}

async function findMarket(ctx: ToolContext, market: string): Promise<MarketListing> {
  const all = await ctx.ops.list();
  const m = all.find((x) => x.address === market);
  if (!m) throw new ToolError(`unknown market ${market}; call list_markets`);
  if (!m.chain) throw new ToolError(`market ${market} belongs to a chain this operator does not run`);
  return m;
}

function maskOf(m: MarketListing, event: Record<string, boolean>): bigint {
  const nodes = m.chain!.nodes;
  const terms = Object.entries(event).map(([id, happened]) => {
    const node = nodes.findIndex((n) => n.id === id);
    if (node < 0) throw new ToolError(`unknown event "${id}" in this market; its events are ${nodes.map((n) => n.id).join(", ")}`);
    return { node, happened };
  });
  if (terms.length === 0) throw new ToolError("name at least one event outcome");
  return eventMask(nodes.length, terms);
}

function describeEvent(m: MarketListing, event: Record<string, boolean>): string {
  return Object.entries(event)
    .map(([id, h]) => `${m.chain!.nodes.find((n) => n.id === id)?.label ?? id}: ${h ? "yes" : "no"}`)
    .join(" AND ");
}

function needUser(ctx: ToolContext): AgentAccount {
  if (!ctx.user) throw new ToolError("this needs an agent account: connect with your Domino API key");
  return ctx.user;
}

function summarize(m: MarketListing) {
  const v = m.view;
  return {
    market: m.address,
    network: m.network,
    /** What a share pays in (devnet test USDC). */
    currency: m.currency ?? "USDC",
    category: m.chain?.category,
    url: m.url,
    chainId: m.chain?.chainId,
    title: m.chain?.title,
    status: v.status,
    events: (m.chain?.nodes ?? []).map((n, i) => ({
      id: n.id,
      label: n.label,
      /** The event this one depends on (null for the first). One event can drive several. */
      dependsOn: n.parent ?? (i === 0 ? null : m.chain!.nodes[i - 1]!.id),
      /** Further events it depends on: its odds then read "if all of them happened" (branches joining again). */
      ...(n.also?.length ? { alsoDependsOn: n.also } : {}),
      probability: pct(v.nodePrices[i] ?? 0n),
      resolved: ((v.resolvedMask >> i) & 1) === 1 ? (((v.outcomeMask >> i) & 1) === 1 ? "happened" : "did not happen") : null,
    })),
  };
}

async function log(ctx: ToolContext, m: MarketListing, user: AgentAccount, tool: string, summary: string, txHash?: string, amount?: bigint) {
  if (!ctx.postAction || !m.chain) return;
  try {
    await ctx.postAction(m.chain.chainId, {
      type: "action",
      user: user.userId,
      tool,
      chainId: m.chain.chainId,
      network: m.network,
      market: m.address,
      summary: summary.slice(0, 400),
      txHash,
      amountUnits: amount?.toString(),
    });
  } catch {
    /* logging must never undo a trade that already happened */
  }
}

// -------------------------------------------------------------------- tools

export const TOOLS: Tool[] = [
  {
    name: "list_markets",
    description: "List Domino prediction markets (chains of linked events) with each event's current probability and status.",
    input: z.object({}),
    write: false,
    async run(ctx) {
      // Markets from chains this operator does not run (old test deploys) have no events to show: leave them out.
      return (await ctx.ops.list()).filter((m) => m.chain).map(summarize);
    },
  },
  {
    name: "get_market",
    description:
      "One market in detail: each event's probability, outcome and exact settlement rule (Pyth price move, or the multi-source news oracle for news events), the probability of every path, the liquidity, fee and the market maker's worst-case loss.",
    input: z.object({ market: address }),
    write: false,
    async run(ctx, i: { market: string }) {
      const m = await findMarket(ctx, i.market);
      const v = m.view;
      const nodes = m.chain!.nodes;
      const spec = (await ctx.store.chain(m.chain!.chainId))?.spec;
      return {
        ...summarize(m),
        rules: spec ? spec.nodes.map((n) => ({ event: n.id, window: n.window, settles: describeRule(n) })) : undefined,
        liquidity_b: fmt(v.b),
        feePercent: v.feeBps / 100,
        makerWorstCaseLoss: fmt(v.lossBound),
        paths: v.statePrices
          .map((p, s) => ({ s, p }))
          .filter((x) => x.p > 0n)
          .map(({ s, p }) => ({ path: nodes.map((n, k) => `${n.id}=${(s >> k) & 1 ? "yes" : "no"}`).join(", "), probability: pct(p) })),
      };
    },
  },
  {
    name: "explain_market",
    description:
      "Why the market opened where it did: the AI agents' forecast for each link (P(event | previous happened) and P(event | it did not)), the statistical baseline, how much the agents disagree, and the critic's summary.",
    input: z.object({ market: address }),
    write: false,
    async run(ctx, i: { market: string }) {
      const m = await findMarket(ctx, i.market);
      const round = await ctx.store.round(m.chain!.chainId);
      if (!round) return { note: "the agents have not forecast this chain yet" };
      const link = (f: typeof round.consensus) =>
        f && {
          first: { event: m.chain!.nodes[0]?.id, probability: Math.round(f.root.p * 1000) / 10 },
          links: Object.entries(f.links).map(([id, l]) => ({
            event: id,
            ifPreviousHappened: Math.round(l.pGivenParent * 1000) / 10,
            ifItDidNot: Math.round(l.pGivenNotParent * 1000) / 10,
          })),
        };
      return {
        consensus: link(round.consensus),
        baseline: link(round.baseline),
        disagreement: round.disagreement,
        agents: round.agents.map((a) => ({ agent: a.agentId, abstained: a.abstained ?? null, summary: a.forecast?.rationale?.summary ?? null })),
        critic: round.critique?.overall ?? null,
      };
    },
  },
  {
    name: "advise",
    description:
      "Use when the user names something they want to invest in or bet on (\"I want to invest in SOL\", \"is gold a good bet?\", \"Arsenal\"). " +
      "Finds every open market whose events mention it and reads, for each, the chain of earlier events that drives it: the event's odds now, " +
      "its odds if the event before it happens and if it does not, its odds if every earlier event happens, when each event settles, " +
      "whether the AI agents forecast the chain, what 3 shares cost, and recent headlines about it. With no market, says whether one can be opened.",
    input: z.object({ asset: z.string().min(2).max(40).describe("what the user is interested in: SOL, bitcoin, gold, Arsenal, tariffs...") }),
    write: false,
    async run(ctx, i: { asset: string }) {
      const q = i.asset.toLowerCase().trim();
      const feed = FEED_TOPICS.find((t) => t.topic.toLowerCase() === q || t.words.some((w) => w.trim() === q));
      const words = [...new Set([q, ...(feed?.words.map((w) => w.trim()) ?? [])])];
      const hit = (text: string) => words.some((w) => aboutTopic(text, w));
      const markets = (await ctx.ops.list()).filter((m) => m.view.status === "open" && m.chain);
      const found = [];
      for (const m of markets) {
        const nodes = m.chain!.nodes;
        const k = nodes.findIndex((n) => hit(n.label));
        if (k < 0) continue;
        const r = ctx.reader();
        const p = (ev: Record<string, boolean>) => r.eventPrice(m.address, maskOf(m, ev)).then((x) => Number(x) / 1e18);
        const id = nodes[k]!.id;
        const now = Number(m.view.nodePrices[k] ?? 0n) / 1e18;
        // An event's real parents: the one it depends on (not always the event listed before it: chains can
        // branch), plus the others where branches join. Its drivers are every event upstream of it.
        const parentsOf = (j: number): number[] => {
          const n = nodes[j]!;
          const ids = [n.parent ?? (j > 0 ? nodes[j - 1]!.id : undefined), ...(n.also ?? [])].filter((x): x is string => !!x);
          return ids.map((x) => nodes.findIndex((o) => o.id === x)).filter((x) => x >= 0);
        };
        const parents = parentsOf(k);
        const upstream = new Set<number>();
        for (const stack = [...parents]; stack.length; ) {
          const j = stack.pop()!;
          if (!upstream.has(j)) (upstream.add(j), stack.push(...parentsOf(j)));
        }
        const drivers = [...upstream].sort((a, b) => a - b);
        let ifPrev: number | undefined, ifNotPrev: number | undefined, ifAllBefore: number | undefined;
        if (parents.length) {
          const pa = Object.fromEntries(parents.map((j) => [nodes[j]!.id, true]));
          const [both, paYes, yes] = await Promise.all([p({ ...pa, [id]: true }), p(pa), p({ [id]: true })]);
          ifPrev = paYes > 0 ? both / paYes : undefined;
          ifNotPrev = paYes < 1 ? (yes - both) / (1 - paYes) : undefined;
          if (drivers.length > parents.length) {
            const up = Object.fromEntries(drivers.map((j) => [nodes[j]!.id, true]));
            const [all, upAll] = await Promise.all([p({ ...up, [id]: true }), p(up)]);
            ifAllBefore = upAll > 0 ? all / upAll : undefined;
          }
        }
        const spec = (await ctx.store.chain(m.chain!.chainId))?.spec;
        const round = await ctx.store.round(m.chain!.chainId);
        const forecasters = round ? round.agents.filter((a) => a.forecast && !a.abstained).length : 0;
        const q3 = await r.quoteBuy(m.address, maskOf(m, { [id]: true }), units(3)).catch(() => undefined);
        const r1 = (x?: number) => (x === undefined ? null : Math.round(x * 1000) / 10);
        found.push({
          market: m.address,
          title: m.chain!.title,
          currency: m.currency ?? "USDC",
          target: { event: id, label: nodes[k]!.label, settles: spec?.nodes[k]?.window ?? null },
          drivenBy: drivers.map((j) => ({
            event: nodes[j]!.id,
            label: nodes[j]!.label,
            settles: spec?.nodes[j]?.window ?? null,
            probability: r1(Number(m.view.nodePrices[j] ?? 0n) / 1e18),
            resolved: ((m.view.resolvedMask >> j) & 1) === 1 ? (((m.view.outcomeMask >> j) & 1) === 1 ? "happened" : "did not happen") : null,
          })),
          oddsNow: r1(now),
          // name the event each conditional is on, so the answer never attributes it to the wrong one
          link: parents.length
            ? (() => {
                const on = parents.map((j) => `"${nodes[j]!.label}"`).join(" and ");
                return {
                  dependsDirectlyOn: parents.map((j) => nodes[j]!.label).join(" and "),
                  [`oddsIf ${on} ${parents.length > 1 ? "all happen" : "happens"}`]: r1(ifPrev),
                  [`oddsIf ${on} ${parents.length > 1 ? "do not all happen" : "does not happen"}`]: r1(ifNotPrev),
                  ...(ifAllBefore !== undefined || drivers.length > parents.length
                    ? { [`oddsIf every event upstream of it (${drivers.map((j) => nodes[j]!.label).join(", ")}) happens`]: r1(ifAllBefore) }
                    : {}),
                };
              })()
            : null,
          aiForecast: forecasters > 0 ? `${forecasters} AI agent${forecasters === 1 ? "" : "s"} forecast this chain` : "statistical baseline only (the AI agents have not forecast this chain)",
          costOf3Shares: q3 ? `${fmt(q3.total)} USDC` : null,
        });
      }
      const seenTitles = new Set<string>();
      const news = ctx.news
        ? (await ctx.news())
            .filter((n) => hit(`${n.title} ${n.text.slice(0, 400)}`))
            .sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt))
            .filter((n) => !seenTitles.has(n.title) && !!seenTitles.add(n.title)) // the same story from several polls
            .slice(0, 5)
        : [];
      // Match the story and the event it was tied to, not the model's own commentary (which name-drops assets).
      const heard = ctx.insights ? (await ctx.insights()).filter((x) => hit(`${x.headline} ${x.eventLabel ?? ""} ${x.topic ?? ""}`)).slice(0, 3) : [];
      return {
        asset: i.asset,
        markets: found,
        noMarket:
          found.length === 0
            ? feed && ["bitcoin", "ether", "solana", "gold", "USD/JPY", "EUR/USD"].includes(feed.topic)
              ? `no open market on ${feed.topic}; one can be drafted from its Pyth price (draft_chain) and launched`
              : `no open market mentions "${i.asset}", and it is not a price this operator can settle`
            : null,
        headlines: news.map((n) => ({ source: n.sourceId, title: n.title, url: n.url, seen: n.firstSeenAt })),
        heardInBackground: heard.map((x) => ({ headline: x.headline, take: x.take, suggestion: x.suggestion })),
      };
    },
  },
  {
    name: "read_news",
    description:
      "What the agent has been hearing: the latest headlines from the news oracle's 14 sources (optionally only those mentioning some words) " +
      "and the insights the agent wrote in the background about how they affect open markets. Use for \"what's the news?\", \"anything I should know?\".",
    input: z.object({ words: z.array(z.string().min(2)).max(8).optional(), hours: z.number().min(1).max(72).default(24) }),
    write: false,
    async run(ctx, i: { words?: string[]; hours: number }) {
      const since = new Date((ctx.now?.() ?? new Date()).getTime() - i.hours * 3600_000).toISOString();
      const hit = (t: string) => !i.words?.length || i.words.some((w) => t.toLowerCase().includes(w.toLowerCase()));
      const news = ctx.news ? (await ctx.news()).filter((n) => n.firstSeenAt > since && hit(`${n.title} ${n.text.slice(0, 400)}`)) : [];
      return {
        insights: ctx.insights ? (await ctx.insights()).filter((x) => x.at > since && hit(`${x.headline} ${x.take}`)).slice(0, 8) : [],
        headlines: news
          .sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt))
          .slice(0, 12)
          .map((n) => ({ source: n.sourceId, title: n.title, url: n.url, seen: n.firstSeenAt })),
      };
    },
  },
  {
    name: "draft_chain",
    description:
      "Propose the chain of earlier events that drives a target event, from price history, with the evidence for each link (how much the earlier event changes the odds, sample sizes, and whether that is statistically supported). Feeds: Crypto.BTC/USD, Crypto.ETH/USD, Crypto.SOL/USD, Metal.XAU/USD, FX.USD/JPY, FX.EUR/USD.",
    input: z.object({
      symbol: z.enum(["Crypto.BTC/USD", "Crypto.ETH/USD", "Crypto.SOL/USD", "Metal.XAU/USD", "FX.USD/JPY", "FX.EUR/USD"]),
      direction: z.enum(["up", "down"]),
      thresholdPct: z.number().positive().max(20),
      start: z.string().describe("window start, ISO 8601 UTC on the hour, e.g. 2026-12-09T21:00:00Z"),
      minutes: z.union([z.literal(30), z.literal(60), z.literal(120), z.literal(240)]).default(60),
    }),
    write: false,
    async run(ctx, i: { symbol: never; direction: "up" | "down"; thresholdPct: number; start: string; minutes: number }) {
      const d = await ctx.ops.draft(i);
      return {
        spec: d.spec,
        chain: d.spec.title,
        links: d.links.map((l) => ({
          from: l.fromLabel,
          to: l.toLabel,
          ifFromHappened: Math.round(l.pGivenParent * 100),
          otherwise: Math.round(l.pGivenNotParent * 100),
          samples: [l.nParent, l.nNotParent],
          z: Math.round(l.z * 10) / 10,
          supported: l.supported,
        })),
        notes: d.notes,
      };
    },
  },
  {
    name: "describe_agent",
    description:
      "Give this agent account a short name (like a chat title, 2 to 5 words) and a one-sentence purpose, so the user can tell their agents apart and monitor them. Call it once, early, when get_account shows no purpose: summarise what the user wants this agent to do. Only rename an agent the user named themselves if they ask.",
    input: z.object({ name: z.string().min(1).max(40).optional(), purpose: z.string().min(1).max(200).optional() }),
    write: false,
    async run(ctx, i: { name?: string; purpose?: string }) {
      const user = needUser(ctx);
      if (!i.name && !i.purpose) throw new ToolError("give a name, a purpose, or both");
      if (i.name) user.name = i.name.trim();
      if (i.purpose) user.purpose = i.purpose.trim();
      user.profileBy = ctx.profileBy ?? "agent";
      await ctx.accounts.save(user);
      return { name: user.name ?? null, purpose: user.purpose ?? null };
    },
  },
  {
    name: "launch_market",
    description:
      "Register a drafted chain (one event or several linked ones) on Solana and open a prediction market on it. The agents forecast the chain, then the market opens at their forecast. Pass the `spec` returned by draft_chain.",
    input: z.object({ spec: z.record(z.string(), z.unknown()), liquidity: z.number().min(1).max(100).default(10) }),
    write: true,
    async run(ctx, i: { spec: unknown; liquidity: number }) {
      const user = needUser(ctx);
      const why = checkLaunch(user, ctx.now?.());
      if (why) throw new ToolError(`refused: ${why}`);
      const e = await ctx.ops.launch(i.spec, { b: i.liquidity });
      user.usage.launches++;
      await ctx.accounts.save(user);
      return {
        chainId: e.chainId,
        topic: e.topicId,
        topicUrl: explorerUrl("address", e.topicId),
        note: "the market opens automatically once the agents have forecast (up to an hour before the first event); then trade it with buy",
      };
    },
  },
  {
    name: "get_account",
    description: "Your agent account: address, USDC balance (SOL pays the fees), limits, linked wallet and on-chain policy, today's spending, rules, and your positions in every market.",
    input: z.object({}),
    write: false,
    async run(ctx) {
      const user = needUser(ctx);
      const t = ctx.trading(user);
      const positions = await positionsOf(ctx, t.holder);
      return {
        name: user.name ?? null,
        purpose: user.purpose ?? null,
        profileBy: user.profileBy ?? null,
        createdAt: user.createdAt,
        address: user.address,
        network: user.network,
        owner: user.owner ?? null,
        policy: user.owner ? t.holder : null,
        usdc: fmt(await t.balance()),
        limits: { perTrade: fmt(BigInt(user.limits.perTradeUnits)), daily: fmt(BigInt(user.limits.dailyUnits)), killed: user.limits.killed, allowedMarkets: user.limits.allowedMarkets ?? "all" },
        today: { spent: fmt(BigInt(user.usage.spentUnits)), launches: user.usage.launches },
        rules: user.rules.filter((x) => !x.firedAt),
        recentRuleResults: user.rules.filter((x) => x.firedAt).slice(-5).map((x) => ({ rule: x.id, kind: x.kind, firedAt: x.firedAt, result: x.result })),
        positions,
      };
    },
  },
  {
    name: "quote",
    description: "Price of buying or selling shares of an event, and the probability before and after. A share pays 1 USDC if the event happens.",
    input: z.object({ market: address, event: eventInput, side: z.enum(["buy", "sell"]), shares: z.number().positive() }),
    write: false,
    async run(ctx, i: { market: string; event: Record<string, boolean>; side: "buy" | "sell"; shares: number }) {
      const m = await findMarket(ctx, i.market);
      const r = ctx.reader();
      const mask = maskOf(m, i.event);
      const before = await r.eventPrice(m.address, mask);
      if (i.side === "buy") {
        const q = await r.quoteBuy(m.address, mask, units(i.shares));
        return { event: describeEvent(m, i.event), probabilityNow: pct(before), cost: fmt(q.total), fee: fmt(q.fee), payoutIfItHappens: i.shares };
      }
      const q = await r.quoteSell(m.address, mask, units(i.shares));
      return { event: describeEvent(m, i.event), probabilityNow: pct(before), proceeds: fmt(q.net), fee: fmt(q.fee) };
    },
  },
  {
    name: "buy",
    description: "Buy shares of an event from your agent account, within your limits. Each share pays 1 USDC if the event happens.",
    input: z.object({ market: address, event: eventInput, shares: z.number().positive().max(1000) }),
    write: true,
    async run(ctx, i: { market: string; event: Record<string, boolean>; shares: number }) {
      const user = needUser(ctx);
      const m = await findMarket(ctx, i.market);
      const t = ctx.trading(user);
      const mask = maskOf(m, i.event);
      const q = await t.quoteBuy(m.address, mask, units(i.shares));
      const onChain = await t.policy?.();
      if (onChain) applyPolicy(user, onChain, ctx.now?.());
      const why = checkTrade(user, m.address, q.total, ctx.now?.());
      if (why) throw new ToolError(`refused: ${why}`);
      const before = await t.eventPrice(m.address, mask);
      const r = await t.buy(m.address, mask, units(i.shares));
      recordSpend(user, q.total, ctx.now?.());
      await ctx.accounts.save(user);
      const after = await t.eventPrice(m.address, mask);
      const summary = `bought ${i.shares} shares of [${describeEvent(m, i.event)}] for ${fmt(q.total)} USDC; probability ${pct(before)}% -> ${pct(after)}%`;
      await log(ctx, m, user, "buy", summary, r.hash, q.total);
      return { done: summary, tx: r.hash };
    },
  },
  {
    name: "sell",
    description: "Sell shares of an event you hold, from your agent account.",
    input: z.object({ market: address, event: eventInput, shares: z.number().positive() }),
    write: true,
    async run(ctx, i: { market: string; event: Record<string, boolean>; shares: number }) {
      const user = needUser(ctx);
      if (user.limits.killed) throw new ToolError("refused: the kill switch is on for this account");
      const m = await findMarket(ctx, i.market);
      const t = ctx.trading(user);
      const mask = maskOf(m, i.event);
      const r = await t.sell(m.address, mask, units(i.shares));
      const summary = `sold ${i.shares} shares of [${describeEvent(m, i.event)}] for ${fmt(r.quote.net)} USDC`;
      await log(ctx, m, user, "sell", summary, r.hash, r.quote.net);
      return { done: summary, tx: r.hash };
    },
  },
  {
    name: "redeem",
    description: "Collect winnings from a settled market (or a refund from a cancelled one).",
    input: z.object({ market: address }),
    write: true,
    async run(ctx, i: { market: string }) {
      const user = needUser(ctx);
      const m = await findMarket(ctx, i.market);
      const t = ctx.trading(user);
      const before = await t.balance();
      const hash = m.view.status === "cancelled" ? await t.refund(m.address) : await t.redeem(m.address);
      const got = (await t.balance()) - before;
      const summary = `${m.view.status === "cancelled" ? "refunded" : "redeemed"} ${fmt(got)} USDC`;
      await log(ctx, m, user, "redeem", summary, hash, got);
      return { done: summary, tx: hash };
    },
  },
  {
    name: "set_rule",
    description:
      "Have the agent sell automatically: a stop-loss sells when the event's probability falls to `price` or below; a take-profit sells when it rises to `price` or above. Checked every 30 seconds.",
    input: z.object({ market: address, event: eventInput, kind: z.enum(["stop_loss", "take_profit"]), price: z.number().min(0.01).max(0.99), shares: z.number().positive() }),
    write: true,
    async run(ctx, i: { market: string; event: Record<string, boolean>; kind: Rule["kind"]; price: number; shares: number }) {
      const user = needUser(ctx);
      const m = await findMarket(ctx, i.market);
      const rule: Rule = {
        id: `r${Date.now().toString(36)}`,
        market: m.address,
        mask: maskOf(m, i.event).toString(),
        event: i.event,
        kind: i.kind,
        price: i.price,
        shares: units(i.shares).toString(),
        createdAt: (ctx.now?.() ?? new Date()).toISOString(),
      };
      user.rules.push(rule);
      await ctx.accounts.save(user);
      return { rule: rule.id, will: `${i.kind === "stop_loss" ? "sell if" : "take profit when"} [${describeEvent(m, i.event)}] ${i.kind === "stop_loss" ? "≤" : "≥"} ${i.price * 100}%` };
    },
  },
  {
    name: "set_scenario",
    description:
      "Have the agent act when a chain of things has happened (checked every 30 seconds). `when` lists conditions that must ALL hold: " +
      "{type:'resolved', event, happened} (an earlier event settled that way, from Pyth or the news oracle); " +
      "{type:'odds', event:{id:bool}, above?, below?} (an event's probability crossed a level, 0..1); " +
      "{type:'news', words:[...]} (the news oracle captured a NEW article, after now, mentioning any of the words: breaking or adverse news). " +
      "`then` is what to do: buy shares of the target event (optionally only up to maxPrice), sell the shares you hold of it, or just alert. " +
      "Examples: buy 'BTC up' if 'USD/JPY down' and 'gold up' both settle yes; sell 'gold up' if 'USD/JPY down' falls below 30%; sell if news mentions 'tariff delay'. " +
      "A scenario that can no longer happen (an event settled the other way) is retired. Buys count against the account's limits.",
    input: z.object({
      market: address,
      when: z
        .array(
          z.discriminatedUnion("type", [
            z.object({ type: z.literal("resolved"), event: z.string(), happened: z.boolean().default(true) }),
            z.object({ type: z.literal("odds"), event: eventInput, above: z.number().min(0).max(1).optional(), below: z.number().min(0).max(1).optional() }),
            z.object({ type: z.literal("news"), words: z.array(z.string().min(3)).min(1).max(10) }),
          ]),
        )
        .min(1)
        .max(6),
      then: z.object({
        action: z.enum(["buy", "sell", "alert"]),
        event: eventInput,
        shares: z.number().positive().max(1000).default(1),
        maxPrice: z.number().min(0.01).max(0.99).optional().describe("buy only: the most to pay per share, as a probability (0.4 = 40%)"),
      }),
    }),
    write: true,
    async run(
      ctx,
      i: {
        market: string;
        when: ({ type: "resolved"; event: string; happened: boolean } | { type: "odds"; event: Record<string, boolean>; above?: number; below?: number } | { type: "news"; words: string[] })[];
        then: { action: "buy" | "sell" | "alert"; event: Record<string, boolean>; shares: number; maxPrice?: number };
      },
    ) {
      const user = needUser(ctx);
      const m = await findMarket(ctx, i.market);
      if (m.view.status !== "open") throw new ToolError(`market is ${m.view.status}; scenarios need an open market`);
      const nodes = m.chain!.nodes;
      const when: Condition[] = i.when.map((c) => {
        if (c.type === "resolved") {
          if (!nodes.some((n) => n.id === c.event)) throw new ToolError(`unknown event "${c.event}"; its events are ${nodes.map((n) => n.id).join(", ")}`);
          return { type: "resolved", node: c.event, happened: c.happened };
        }
        if (c.type === "odds") {
          if (c.above === undefined && c.below === undefined) throw new ToolError("an odds condition needs `above` or `below`");
          return { type: "odds", event: c.event, mask: maskOf(m, c.event).toString(), above: c.above, below: c.below };
        }
        return { type: "news", words: c.words };
      });
      const rule: Rule = {
        id: `s${Date.now().toString(36)}`,
        market: m.address,
        mask: maskOf(m, i.then.event).toString(),
        event: i.then.event,
        kind: "scenario",
        price: 0,
        shares: units(i.then.shares).toString(),
        createdAt: (ctx.now?.() ?? new Date()).toISOString(),
        when,
        action: i.then.action,
        maxPrice: i.then.action === "buy" ? i.then.maxPrice : undefined,
      };
      user.rules.push(rule);
      await ctx.accounts.save(user);
      const cond = when
        .map((c) =>
          c.type === "resolved"
            ? `${nodes.find((n) => n.id === c.node)!.label} settles ${c.happened ? "YES" : "NO"}`
            : c.type === "odds"
              ? `[${describeEvent(m, c.event)}] ${c.above !== undefined ? `≥ ${c.above * 100}%` : ""}${c.above !== undefined && c.below !== undefined ? " and " : ""}${c.below !== undefined ? `≤ ${c.below * 100}%` : ""}`
              : `news mentions ${c.words.map((w) => `"${w}"`).join(" or ")}`,
        )
        .join(" AND ");
      const act = i.then.action === "alert" ? "alert you" : `${i.then.action} ${i.then.shares} shares of [${describeEvent(m, i.then.event)}]${rule.maxPrice ? ` at up to ${rule.maxPrice * 100}%` : ""}`;
      const will = `when ${cond}, ${act}`;
      rule.will = will;
      await ctx.accounts.save(user);
      await log(ctx, m, user, "set_scenario", `scenario set: ${will}`);
      return { rule: rule.id, will };
    },
  },
  {
    name: "cancel_rule",
    description: "Remove one of your automatic rules (stop-loss, take-profit or scenario).",
    input: z.object({ rule: z.string() }),
    write: true,
    async run(ctx, i: { rule: string }) {
      const user = needUser(ctx);
      const before = user.rules.length;
      user.rules = user.rules.filter((r) => r.id !== i.rule);
      await ctx.accounts.save(user);
      return { removed: before - user.rules.length };
    },
  },
  {
    name: "prepare_buy",
    description:
      "For people who sign with their own wallet (Phantom, Solflare): the transaction that buys shares of an event, unsigned (base64, v0). Nothing is sent. The wallet pays the fee in SOL.",
    input: z.object({ market: address, event: eventInput, shares: z.number().positive(), owner: address, slippagePercent: z.number().min(0).max(20).default(1) }),
    write: false,
    async run(ctx, i: { market: string; event: Record<string, boolean>; shares: number; owner: string; slippagePercent: number }) {
      const m = await findMarket(ctx, i.market);
      const mask = maskOf(m, i.event);
      const q = await ctx.reader().quoteBuy(m.address, mask, units(i.shares));
      const maxCost = q.total + (q.total * BigInt(Math.round(i.slippagePercent * 100))) / 10_000n + 1n;
      return { network: m.network, quote: fmt(q.total), maxCost: fmt(maxCost), transaction: await wallet(ctx).buyTx(new PublicKey(i.owner), m.address, mask, units(i.shares), maxCost), what: `buy ${i.shares} shares` };
    },
  },
  {
    name: "prepare_sell",
    description: "For people who sign with their own wallet: the transaction to sell shares of an event they hold, unsigned (base64, v0). Nothing is sent.",
    input: z.object({ market: address, event: eventInput, shares: z.number().positive(), owner: address, slippagePercent: z.number().min(0).max(20).default(1) }),
    write: false,
    async run(ctx, i: { market: string; event: Record<string, boolean>; shares: number; owner: string; slippagePercent: number }) {
      const m = await findMarket(ctx, i.market);
      const mask = maskOf(m, i.event);
      const q = await ctx.reader().quoteSell(m.address, mask, units(i.shares));
      const min = q.net - (q.net * BigInt(Math.round(i.slippagePercent * 100))) / 10_000n - 1n;
      return { network: m.network, quote: fmt(q.net), transaction: await wallet(ctx).sellTx(new PublicKey(i.owner), m.address, mask, units(i.shares), min > 0n ? min : 0n), what: `sell ${i.shares} shares` };
    },
  },
  {
    name: "prepare_redeem",
    description: "For people who sign with their own wallet: the transaction that collects winnings from a settled market (or the refund from a cancelled one), unsigned.",
    input: z.object({ market: address, owner: address }),
    write: false,
    async run(ctx, i: { market: string; owner: string }) {
      const m = await findMarket(ctx, i.market);
      const c = wallet(ctx);
      const owner = new PublicKey(i.owner);
      const transaction = m.view.status === "cancelled" ? await c.refundTx(owner, m.address) : await c.redeemTx(owner, m.address);
      return { network: m.network, transaction, what: m.view.status === "cancelled" ? "refund" : "redeem" };
    },
  },
  {
    name: "wallet",
    description: "Any Solana wallet's USDC balance and its positions in every Domino market (read-only).",
    input: z.object({ address }),
    write: false,
    async run(ctx, i: { address: string }) {
      return { address: i.address, network: "solana-devnet", usdc: fmt(await ctx.reader().balance(i.address)), positions: await positionsOf(ctx, i.address) };
    },
  },
];

function wallet(ctx: ToolContext): MarketsClient {
  if (!ctx.client) throw new ToolError("this server cannot build wallet transactions");
  return ctx.client();
}

/** Every market position an address holds, valued at current prices. */
async function positionsOf(ctx: ToolContext, who: string) {
  const positions = [];
  for (const m of (await ctx.ops.list()).filter((x) => x.chain)) {
    const ps = await ctx.reader().positions(m.address, who);
    if (ps.length === 0) continue;
    positions.push({
      market: m.address,
      currency: m.currency ?? "USDC",
      title: m.chain!.title,
      status: m.view.status,
      holdings: ps.map((p) => ({
        path: m.chain!.nodes.map((n, k) => `${n.id}=${(p.state >> k) & 1 ? "yes" : "no"}`).join(", "),
        shares: fmt(p.shares),
        value: fmt((p.shares * (m.view.statePrices[p.state] ?? 0n)) / 10n ** 18n),
      })),
    });
  }
  return positions;
}

export function toolByName(name: string): Tool | undefined {
  return TOOLS.find((t) => t.name === name);
}

/** Plain-language reasons for the market program's errors. */
const CONTRACT_ERRORS: [RegExp, string][] = [
  [/Slippage/, "the price moved before the trade landed; quote again and retry"],
  [/NotEnoughShares/, "you do not hold that many shares of this event (on every path it covers)"],
  [/DeadMask/, "that event can no longer happen in this market (an earlier event already ruled it out)"],
  [/NotOpen|NotSettled|NotCancelled/, "the market is not open for that (it may be settled or cancelled)"],
  [/AwaitingResolution/, "trading is paused: an event's window has ended and it is being settled"],
  [/NothingToClaim/, "there is nothing to collect here"],
  [/Math/, "the market cannot take a trade that large at these prices"],
  [/AgentKilled/, "your agent is switched off on chain by your wallet (kill switch)"],
  [/OverTradeCap/, "the program refused it: over your agent's on-chain per-trade cap"],
  [/OverDailyCap/, "the program refused it: over your agent's on-chain daily cap"],
  [/MarketNotAllowed/, "the program refused it: this market is not on your agent's on-chain allow-list"],
  [/insufficient (funds|lamports)|0x1\b/, "not enough USDC (or SOL for fees) in the account"],
];

export function explainError(message: string): string {
  for (const [re, text] of CONTRACT_ERRORS) if (re.test(message)) return text;
  return `failed: ${message.split("\n")[0]}`;
}

/** Validate input and run a tool. Errors a user should see come back as `{ error }`, not exceptions. */
export async function callTool(ctx: ToolContext, name: string, input: unknown): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
  const tool = toolByName(name);
  if (!tool) return { ok: false, error: `unknown tool ${name}` };
  const parsed = tool.input.safeParse(input ?? {});
  if (!parsed.success) return { ok: false, error: `bad input: ${parsed.error.issues.map((x) => `${x.path.join(".")} ${x.message}`).join("; ")}` };
  try {
    return { ok: true, result: await tool.run(ctx, parsed.data as never) };
  } catch (e) {
    const msg = (e as Error).message.split("\n")[0]!;
    return { ok: false, error: e instanceof ToolError ? msg : explainError((e as Error).message) };
  }
}

/** JSON Schema of every tool's input (for MCP and LLM tool use). */
export function toolSchemas(): { name: string; description: string; inputSchema: Record<string, unknown>; write: boolean }[] {
  return TOOLS.map((t) => {
    const s = z.toJSONSchema(t.input, { target: "draft-7" }) as Record<string, unknown>;
    delete s.$schema;
    return { name: t.name, description: t.description, inputSchema: s, write: t.write };
  });
}
