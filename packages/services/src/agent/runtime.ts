import { toUnits } from "@domino/markets";
import { LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import type { Domino } from "../domino.js";
import type { MarketOps } from "../marketops.js";
import type { DataStore } from "../store.js";
import { AccountStore, applyPolicy, checkTrade, fmt, recordSpend, type AgentAccount } from "./accounts.js";
import { checkConditions, type NewsItem } from "./scenario.js";
import type { ToolContext } from "./tools.js";
import { tradingPort, type TradingPort } from "./trading.js";
import { createWatcher, type Watcher } from "./watcher.js";

/** SOL (for fees and position rent) and test USDC (to trade) the operator gives a new agent account (devnet). */
const START_SOL = Number(process.env.AGENT_START_SOL ?? 0.05);
const START_USDC = Number(process.env.AGENT_START_USDC ?? 100);
const firstLine = (e: unknown) => (e as Error).message.split(/\r?\n/)[0];

export interface AgentRuntime {
  accounts: AccountStore;
  /** Tool context for a caller (anonymous when no account). */
  context(user?: AgentAccount): ToolContext;
  /** New agent account: key, API key, SOL for fees and test USDC from the operator. */
  createAccount(label?: string): Promise<{ account: AgentAccount; apiKey: string; funding: string }>;
  /** Fire stop-loss / take-profit rules and scenario rules (settled events, odds, news) that are met. */
  runRules(): Promise<number>;
  /** The agent's ears: reads new headlines and writes suggestions the user can approve. */
  watcher: Watcher;
}

export async function createAgentRuntime(deps: { ops: MarketOps; store: DataStore; domino: Domino; dataDir: string; news?: { captures(): Promise<NewsItem[]> };
  /** Tests: the trading port to use instead of a live one. */
  port?: (user: AgentAccount) => TradingPort;
  log?: (m: string) => void }): Promise<AgentRuntime> {
  const log = deps.log ?? (() => {});
  const accounts = new AccountStore(deps.dataDir);
  const cfg = () => ({ rpcUrl: deps.ops.deployment.rpcUrl, mint: new PublicKey(deps.ops.deployment.mint) });
  const port = (u?: AgentAccount): TradingPort => (deps.port ? deps.port(u!) : tradingPort(cfg(), u));

  const news = async (): Promise<NewsItem[]> => (deps.news ? [...(await deps.news.captures().catch(() => []))] : []);
  const watcher = createWatcher({ dataDir: deps.dataDir, markets: () => deps.ops.list(), news, log });

  const context = (user?: AgentAccount): ToolContext => ({
    news,
    insights: () => watcher.insights(),
    ops: deps.ops,
    store: deps.store,
    accounts,
    user,
    trading: (u) => port(u),
    reader: () => port(),
    client: deps.ops.client ? () => deps.ops.client() : undefined,
    postAction: async (chainId, msg) => void (await deps.domino.postAction(chainId, msg)),
  });

  return {
    accounts,
    context,
    watcher,

    async createAccount(label) {
      const { account, apiKey } = await accounts.create(label);
      let funding = "not funded";
      const op = deps.ops.operator();
      if (op.signer) {
        // The operator is the test-USDC mint authority on devnet: it sends SOL for fees and mints dollars.
        const me = new PublicKey(account.address);
        const parts: string[] = [];
        try {
          await op.send([SystemProgram.transfer({ fromPubkey: op.signer.publicKey, toPubkey: me, lamports: Math.round(START_SOL * LAMPORTS_PER_SOL) })]);
          parts.push(`${START_SOL} SOL for fees`);
        } catch (e) {
          parts.push(`no SOL (${firstLine(e)})`);
        }
        try {
          await op.mintTo(me, toUnits(START_USDC));
          parts.push(`${fmt(await op.balance(me))} test USDC`);
        } catch (e) {
          parts.push(`no test USDC (${firstLine(e)})`);
        }
        funding = `${parts.join(" and ")} from the operator; link your wallet and open an agent policy to trade from your own escrow`;
      }
      log(`agent account ${account.userId} created at ${account.address} (${funding})`);
      return { account, apiKey, funding };
    },

    async runRules() {
      let fired = 0;
      const listings = await deps.ops.list();
      // news captured by the oracle, newest first, read at most once a tick and only if a rule needs it
      let newsCache: NewsItem[] | undefined;
      const news = async () => (newsCache ??= deps.news ? [...(await deps.news.captures().catch(() => []))].sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt)) : []);
      for (const user of await accounts.list()) {
        let changed = false;
        for (const rule of user.rules) {
          if (rule.firedAt) continue;
          const m = listings.find((x) => x.address === rule.market);
          if (!m || !m.chain) continue;
          const retire = (result: string) => {
            rule.firedAt = new Date().toISOString();
            rule.result = result;
            changed = true;
          };
          if (m.view.status !== "open") {
            retire(`market ${m.view.status}; rule retired`);
            continue;
          }
          const chain = m.chain;
          const label = rule.kind === "scenario" ? `scenario ${rule.action}` : rule.kind.replace("_", "-");
          const post = (summary: string, txHash?: string, amount?: bigint) =>
            deps.domino
              .postAction(chain.chainId, { type: "action", user: user.userId, tool: rule.kind, chainId: chain.chainId, network: m.network, market: m.address, summary: summary.slice(0, 400), txHash, amountUnits: amount?.toString() })
              .catch(() => {});
          try {
            const t = port(user);
            const market = m.address;
            const mask = BigInt(rule.mask);
            const price = Number(await t.eventPrice(market, mask)) / 1e18;
            let why: string[] = [];
            if (rule.kind === "scenario") {
              const odds = new Map<string, number>();
              for (const c of rule.when ?? []) if (c.type === "odds") odds.set(c.mask, Number(await t.eventPrice(market, BigInt(c.mask))) / 1e18);
              const needsNews = (rule.when ?? []).some((c) => c.type === "news");
              const fresh = needsNews ? (await news()).filter((n) => n.firstSeenAt > rule.createdAt) : [];
              const check = checkConditions(rule.when ?? [], { nodes: chain.nodes, resolvedMask: m.view.resolvedMask, outcomeMask: m.view.outcomeMask }, (k) => odds.get(k) ?? 0, fresh);
              if (JSON.stringify(check.why) !== JSON.stringify(rule.status)) {
                rule.status = check.why;
                changed = true;
              }
              if (check.impossible) {
                retire(`will not fire: ${check.why.find((w) => w.includes("cannot happen"))}`);
                continue;
              }
              if (!check.met) continue;
              why = check.why;
              if (rule.action === "alert") {
                retire(`scenario happened: ${why.join("; ")}${check.news ? ` (${check.news.url})` : ""}`);
                fired++;
                await post(`scenario alert: ${why.join("; ")}`);
                log(`[agent ${user.userId}] scenario ${rule.id}: ${rule.result}`);
                continue;
              }
            } else {
              const hit = rule.kind === "stop_loss" ? price <= rule.price : price >= rule.price;
              if (!hit) continue;
            }
            if (user.limits.killed) {
              retire("triggered, but the kill switch is on: nothing traded");
              continue;
            }
            const because = why.length ? ` because ${why.join("; ")}` : "";
            if (rule.kind === "scenario" && rule.action === "buy") {
              if (rule.maxPrice !== undefined && price > rule.maxPrice) {
                const s = `all conditions met; waiting for the price to fall to ${(rule.maxPrice * 100).toFixed(1)}% (now ${(price * 100).toFixed(1)}%)`;
                if (rule.status?.at(-1) !== s) {
                  rule.status = [...why, s];
                  changed = true;
                }
                continue;
              }
              const amount = BigInt(rule.shares);
              const q = await t.quoteBuy(market, mask, amount);
              const onChain = await t.policy?.();
              if (onChain) applyPolicy(user, onChain);
              const refused = checkTrade(user, market, q.total);
              if (refused) {
                retire(`all conditions met, but refused: ${refused}`);
                await post(`scenario buy refused by the account's limits: ${refused}`);
                continue;
              }
              const r = await t.buy(market, mask, amount, 300);
              recordSpend(user, q.total);
              retire(`bought ${fmt(amount)} shares at ${(price * 100).toFixed(1)}% for ${fmt(q.total)} USDC${because}`);
              fired++;
              await post(`scenario buy: ${rule.result}`, r.hash, q.total);
              log(`[agent ${user.userId}] scenario ${rule.id}: ${rule.result}`);
              continue;
            }
            // sell: the smallest holding across the event's still-possible paths
            const held = await t.positions(market);
            let min: bigint | undefined;
            for (let s = 0; s < 2 ** chain.nodes.length; s++) {
              if (!((mask >> BigInt(s)) & 1n) || !((m.view.alive >> BigInt(s)) & 1n)) continue;
              const h = held.find((p) => p.state === s)?.shares ?? 0n;
              min = min === undefined || h < min ? h : min;
            }
            const amount = [BigInt(rule.shares), min ?? 0n].reduce((a, b) => (a < b ? a : b));
            if (amount <= 0n) {
              retire(`triggered${because}, but no shares left to sell`);
              continue;
            }
            const r = await t.sell(market, mask, amount, 300);
            retire(`sold ${fmt(amount)} shares at ${(price * 100).toFixed(1)}% for ${fmt(r.quote.net)} USDC${because}`);
            fired++;
            await post(`${label} fired: ${rule.result}`, r.hash, r.quote.net);
            log(`[agent ${user.userId}] ${label} ${rule.id}: ${rule.result}`);
          } catch (e) {
            log(`[agent ${user.userId}] rule ${rule.id}: ${(e as Error).message.split("\n")[0]}`);
          }
        }
        if (changed) await accounts.save(user);
      }
      return fired;
    },
  };
}
