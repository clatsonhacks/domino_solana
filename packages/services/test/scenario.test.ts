import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ActionMessage } from "@domino/solana";
import type { MarketView } from "@domino/markets";
import { AccountStore, callTool, checkConditions, createAgentRuntime, mentions, type MarketListing, type NewsItem, type TradingPort } from "../src/index.js";

const M = "Mkt11111111111111111111111111111111111aa" as const;
const WAD = 10n ** 18n;
const nodes = [
  { id: "usdjpy_down", label: "USD/JPY down" },
  { id: "gold_up", label: "Gold up" },
];
const viewOf = (resolvedMask = 0, outcomeMask = 0, status = "open") =>
  ({ status, chainId: "c1", nodeCount: 2, nodePrices: [WAD / 2n, WAD / 4n], statePrices: [WAD / 4n, WAD / 4n, WAD / 4n, WAD / 4n], resolvedMask, outcomeMask, alive: 15n, b: 10_000_000n, feeBps: 100, lossBound: 30_000_000n }) as unknown as MarketView;
const news = (title: string, at = "2030-01-01T00:00:00Z"): NewsItem => ({ sourceId: "reuters", title, url: "https://example.org/a", text: "", firstSeenAt: at });

describe("scenario conditions", () => {
  const market = { nodes, resolvedMask: 0, outcomeMask: 0 };
  it("waits for an event to settle, fires when it settles the right way, retires when it cannot happen", () => {
    const when = [{ type: "resolved" as const, node: "usdjpy_down", happened: true }];
    expect(checkConditions(when, market, () => 0, [])).toMatchObject({ met: false, impossible: false, why: ["waiting: USD/JPY down has not settled"] });
    expect(checkConditions(when, { ...market, resolvedMask: 1, outcomeMask: 1 }, () => 0, [])).toMatchObject({ met: true, why: ["USD/JPY down settled YES"] });
    expect(checkConditions(when, { ...market, resolvedMask: 1, outcomeMask: 0 }, () => 0, [])).toMatchObject({ met: false, impossible: true });
  });

  it("odds above / below a level", () => {
    const c = { type: "odds" as const, event: { gold_up: true }, mask: "12", below: 0.3 };
    expect(checkConditions([c], market, () => 0.25, []).met).toBe(true);
    expect(checkConditions([c], market, () => 0.35, []).met).toBe(false);
    expect(checkConditions([{ ...c, below: undefined, above: 0.6 }], market, () => 0.61, []).why[0]).toBe("Gold up at 61.0% (needs ≥ 60.0%)");
  });

  it("news matches whole words or phrases only, and every condition must hold", () => {
    expect(mentions("Trump delays tariff order", "tariff")).toBe(true);
    expect(mentions("Tariffs rise", "tariff")).toBe(false);
    expect(mentions("White House: tariff   delay confirmed", "tariff delay")).toBe(true);
    const when = [
      { type: "resolved" as const, node: "usdjpy_down", happened: true },
      { type: "news" as const, words: ["tariff delay"] },
    ];
    const settled = { ...market, resolvedMask: 1, outcomeMask: 1 };
    expect(checkConditions(when, settled, () => 0, [news("Gold flat")]).met).toBe(false);
    const hit = checkConditions(when, settled, () => 0, [news("Tariff delay announced")]);
    expect(hit).toMatchObject({ met: true, news: { title: "Tariff delay announced" } });
  });
});

async function world(opts: { held?: bigint; price?: bigint } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "scn-"));
  const accounts = new AccountStore(dir);
  const { account } = await accounts.create("t", { perTradeUnits: "5000000", dailyUnits: "8000000" });
  const listing: MarketListing = { network: "solana-devnet", address: M, url: "x", view: viewOf(), chain: { chainId: "c1", title: "USD/JPY → gold", topicId: "0.0.1", nodes } };
  const sent: string[] = [];
  const logged: ActionMessage[] = [];
  const captures: NewsItem[] = [];
  const port = {
    eventPrice: async () => opts.price ?? WAD / 5n,
    quoteBuy: async () => ({ cost: 1_000_000n, fee: 0n, total: 1_000_000n }),
    buy: async (_m: unknown, mask: bigint, amount: bigint) => (sent.push(`buy ${mask} ${amount}`), { hash: `0x${"11".repeat(32)}`, quote: { total: 1_000_000n } }),
    sell: async (_m: unknown, mask: bigint, amount: bigint) => (sent.push(`sell ${mask} ${amount}`), { hash: `0x${"22".repeat(32)}`, quote: { net: 700_000n } }),
    positions: async () => [2, 3].map((state) => ({ state, shares: opts.held ?? 0n })),
  } as unknown as TradingPort;
  const ops = { list: async () => [listing], draft: async () => ({}) as never, launch: async () => ({}) as never };
  const rt = await createAgentRuntime({
    ops: ops as never,
    store: {} as never,
    domino: { postAction: async (_c: string, m: ActionMessage) => void logged.push(m) } as never,
    dataDir: dir,
    news: { captures: async () => captures },
    port: () => port,
  });
  const ctx = { ...rt.context(account), ops: ops as never };
  const user = async () => (await rt.accounts.get(account.userId))!;
  return { rt, ctx, listing, sent, logged, captures, user };
}

describe("scenario rules run by the agent", () => {
  it("buys the later event once the earlier one settles, within limits, and logs it to the topic log", async () => {
    const w = await world();
    const set = await callTool(w.ctx, "set_scenario", { market: M, when: [{ type: "resolved", event: "usdjpy_down" }], then: { action: "buy", event: { gold_up: true }, shares: 2, maxPrice: 0.4 } });
    expect(set).toMatchObject({ ok: true, result: { will: "when USD/JPY down settles YES, buy 2 shares of [Gold up: yes] at up to 40%" } });
    expect(await w.rt.runRules()).toBe(0);
    expect((await w.user()).rules[0]!.status).toEqual(["waiting: USD/JPY down has not settled"]);

    w.listing.view = viewOf(1, 1); // the oracle settled USD/JPY down = YES
    expect(await w.rt.runRules()).toBe(1);
    expect(w.sent).toEqual(["buy 12 2000000"]);
    const r = (await w.user()).rules[0]!;
    expect(r.result).toMatch(/^bought 2.00 shares at 20.0% for 1.00 USDC because USD\/JPY down settled YES/);
    expect((await w.user()).usage.spentUnits).toBe("1000000");
    expect(w.logged.at(-1)).toMatchObject({ tool: "scenario", txHash: `0x${"11".repeat(32)}` });
    expect(await w.rt.runRules()).toBe(0); // fires once
  });

  it("does not overpay: waits while the price is above maxPrice", async () => {
    const w = await world({ price: WAD / 2n });
    await callTool(w.ctx, "set_scenario", { market: M, when: [{ type: "resolved", event: "usdjpy_down" }], then: { action: "buy", event: { gold_up: true }, maxPrice: 0.4 } });
    w.listing.view = viewOf(1, 1);
    expect(await w.rt.runRules()).toBe(0);
    expect(w.sent).toEqual([]);
    expect((await w.user()).rules[0]!.status!.at(-1)).toMatch(/waiting for the price to fall to 40.0% \(now 50.0%\)/);
  });

  it("retires a scenario the oracle has ruled out, without trading", async () => {
    const w = await world();
    await callTool(w.ctx, "set_scenario", { market: M, when: [{ type: "resolved", event: "usdjpy_down" }], then: { action: "buy", event: { gold_up: true } } });
    w.listing.view = viewOf(1, 0); // settled NO
    await w.rt.runRules();
    expect(w.sent).toEqual([]);
    expect((await w.user()).rules[0]!.result).toMatch(/will not fire: USD\/JPY down settled NO/);
  });

  it("sells the held shares on breaking news captured after the rule was set", async () => {
    const w = await world({ held: 3_000_000n });
    w.captures.push(news("Tariff delay rumoured", "2000-01-01T00:00:00Z")); // old: ignored
    await callTool(w.ctx, "set_scenario", { market: M, when: [{ type: "news", words: ["tariff delay"] }], then: { action: "sell", event: { gold_up: true }, shares: 10 } });
    expect(await w.rt.runRules()).toBe(0);
    w.captures.push(news("White House confirms tariff delay"));
    expect(await w.rt.runRules()).toBe(1);
    expect(w.sent).toEqual(["sell 12 3000000"]); // capped at what is held
    expect((await w.user()).rules[0]!.result).toMatch(/news: "White House confirms tariff delay"/);
  });

  it("sells when an earlier event's odds drop, and the kill switch stops everything", async () => {
    const w = await world({ held: 1_000_000n });
    await callTool(w.ctx, "set_scenario", { market: M, when: [{ type: "odds", event: { usdjpy_down: true }, below: 0.3 }], then: { action: "sell", event: { gold_up: true } } });
    const u = await w.user();
    u.limits.killed = true;
    await w.rt.accounts.save(u);
    await w.rt.runRules(); // price 20% < 30%: met, but killed
    expect(w.sent).toEqual([]);
    expect((await w.user()).rules[0]!.result).toMatch(/kill switch/);
  });

  it("rejects a scenario on an unknown event", async () => {
    const w = await world();
    expect(await callTool(w.ctx, "set_scenario", { market: M, when: [{ type: "resolved", event: "sol_up" }], then: { action: "alert", event: { gold_up: true } } })).toMatchObject({ ok: false, error: expect.stringMatching(/unknown event "sol_up"/) });
  });
});
