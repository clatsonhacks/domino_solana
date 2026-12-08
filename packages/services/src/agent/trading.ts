import { agentRedeemIx, escrowPda, MarketsClient, policyPda, WAD, type MarketView } from "@domino/markets";
import { loadKeypair } from "@domino/solana";
import { PublicKey } from "@solana/web3.js";
import type { AgentAccount, PolicyLimits } from "./accounts.js";

/** What the agent's tools and rules need to trade one account (the live client implements it; tests fake it). */
export interface TradingPort {
  /** Who holds this account's shares: the agent's own key, or its on-chain policy when a wallet is linked. */
  holder: string;
  view(market: string): Promise<MarketView>;
  /** Price of an event (a set of paths), WAD (1e18 = 100%). */
  eventPrice(market: string, mask: bigint): Promise<bigint>;
  quoteBuy(market: string, mask: bigint, amount: bigint): Promise<{ cost: bigint; fee: bigint; total: bigint }>;
  quoteSell(market: string, mask: bigint, amount: bigint): Promise<{ proceeds: bigint; fee: bigint; net: bigint }>;
  buy(market: string, mask: bigint, amount: bigint, slippageBps?: number): Promise<{ hash: string; quote: { total: bigint } }>;
  sell(market: string, mask: bigint, amount: bigint, slippageBps?: number): Promise<{ hash: string; quote: { net: bigint } }>;
  /** Shares per path held by `holder` (defaults to this port's holder). */
  positions(market: string, holder?: string): Promise<{ state: number; shares: bigint }[]>;
  /** USDC this account can spend (its token account, or the policy escrow). */
  balance(who?: string): Promise<bigint>;
  redeem(market: string): Promise<string>;
  refund(market: string): Promise<string>;
  /** The owner's on-chain policy when a wallet is linked (null if not opened yet). */
  policy?(): Promise<PolicyLimits | null>;
}

export const priceOf = (view: MarketView, mask: bigint): bigint => {
  let p = 0n;
  view.statePrices.forEach((x, s) => {
    if ((mask >> BigInt(s)) & 1n) p += x;
  });
  return p > WAD ? WAD : p;
};

/**
 * A trading port over the markets client. Without a linked wallet the agent trades from its own key.
 * With one (`account.owner`) every trade goes through the owner's on-chain agent policy: the program
 * pays from the policy escrow and refuses trades past the owner's caps or after the kill switch.
 */
export function tradingPort(cfg: { rpcUrl: string; mint: PublicKey }, account?: Pick<AgentAccount, "privateKey" | "owner">): TradingPort {
  const signer = account ? loadKeypair(account.privateKey) : undefined;
  const c = new MarketsClient({ rpcUrl: cfg.rpcUrl, mint: cfg.mint, signer });
  const owner = account?.owner ? new PublicKey(account.owner) : undefined;
  const policy = owner && signer ? policyPda(owner, signer.publicKey) : undefined;
  const holder = policy?.toBase58() ?? signer?.publicKey.toBase58() ?? "";
  const need = () => {
    if (!signer) throw new Error("this action needs an agent account");
    return signer;
  };
  return {
    holder,
    view: (m) => c.view(m),
    eventPrice: async (m, mask) => priceOf(await c.view(m), mask),
    quoteBuy: (m, mask, n) => c.quoteBuy(m, mask, n),
    quoteSell: (m, mask, n) => c.quoteSell(m, mask, n),
    buy: (m, mask, n, slip) => (owner ? c.agentBuy(owner, m, mask, n, slip) : c.buy(m, mask, n, slip)),
    sell: (m, mask, n, slip) => (owner ? c.agentSell(owner, m, mask, n, slip) : c.sell(m, mask, n, slip)),
    positions: (m, who) => c.positions(m, who ?? holder),
    balance: async (who) => {
      if (!who && policy) {
        const b = await c.conn.getTokenAccountBalance(escrowPda(policy)).catch(() => null);
        return b ? BigInt(b.value.amount) : 0n;
      }
      return c.balance(new PublicKey(who ?? holder));
    },
    redeem: (m) => (owner ? c.send([agentRedeemIx(owner, need().publicKey, new PublicKey(m))]) : c.redeem(m)),
    refund: (m) => {
      if (owner) throw new Error("refunds of agent-policy positions go to the policy escrow from the owner's wallet");
      return c.refund(m);
    },
    ...(policy ? { policy: () => c.policy(policy) } : {}),
  };
}
