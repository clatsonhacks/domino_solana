import { describe, expect, it } from "vitest";
import { applyPolicy, checkTrade, type AgentAccount } from "../src/agent/accounts.js";

const now = new Date("2026-12-08T12:00:00Z");
const unixDay = Math.floor(now.getTime() / 86_400_000);
const market = "Mkt1111111111111111111111111111111111111aa";
const key = (s: string) => ({ toBase58: () => s });

function account(): AgentAccount {
  return {
    userId: "u1",
    apiKeyHash: "h",
    network: "solana-devnet",
    address: "Agt1111111111111111111111111111111111111aa",
    privateKey: "[]",
    owner: "Own1111111111111111111111111111111111111aa",
    limits: { perTradeUnits: "10000000", dailyUnits: "50000000", launchesPerDay: 3, killed: false },
    usage: { day: "2026-12-08", spentUnits: "0", launches: 0 },
    rules: [],
  } as unknown as AgentAccount;
}

describe("on-chain policy limits", () => {
  it("refusals name the owner's on-chain caps, not the server defaults", () => {
    const a = account();
    applyPolicy(a, { perTradeCap: 5_000_000n, dailyCap: 20_000_000n, day: unixDay, spentToday: 0n, killed: false, allowedMarkets: [] }, now);
    expect(checkTrade(a, market, 6_000_000n, now)).toMatch(/per-trade limit of 5.00/);
    expect(checkTrade(a, market, 4_000_000n, now)).toBeUndefined();
  });

  it("counts what the program already spent today, and resets on a new day", () => {
    const a = account();
    applyPolicy(a, { perTradeCap: 5_000_000n, dailyCap: 20_000_000n, day: unixDay, spentToday: 18_000_000n, killed: false, allowedMarkets: [] }, now);
    expect(checkTrade(a, market, 3_000_000n, now)).toMatch(/daily limit of 20.00/);
    applyPolicy(a, { perTradeCap: 5_000_000n, dailyCap: 20_000_000n, day: unixDay - 1, spentToday: 18_000_000n, killed: false, allowedMarkets: [] }, now);
    expect(checkTrade(a, market, 3_000_000n, now)).toBeUndefined();
  });

  it("the owner's kill switch and allow-list stop the agent before it sends anything", () => {
    const a = account();
    applyPolicy(a, { perTradeCap: 5_000_000n, dailyCap: 20_000_000n, day: unixDay, spentToday: 0n, killed: true, allowedMarkets: [] }, now);
    expect(checkTrade(a, market, 1n, now)).toMatch(/kill switch/);
    applyPolicy(a, { perTradeCap: 5_000_000n, dailyCap: 20_000_000n, day: unixDay, spentToday: 0n, killed: false, allowedMarkets: [key("Other111111111111111111111111111111111111aa")] }, now);
    expect(checkTrade(a, market, 1n, now)).toMatch(/allowed list/);
  });
});
