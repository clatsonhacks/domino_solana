import { canonicalJson, sha256Hex, type ChainSpec } from "@domino/core";
import type { ChainLedger } from "@domino/solana";
import { NODE_KIND, nodeOrder, type MarketView } from "@domino/markets";

/** What the relay needs from the markets client (the real client implements it; tests fake it). */
export interface MarketsPort {
  list(): Promise<string[]>;
  view(market: string): Promise<MarketView>;
  specHashOf(market: string): Promise<string>;
  /** Settle an event as the resolver (news oracle and off-chain prices). */
  resolveNode(market: string, node: number, happened: boolean, evidence?: Uint8Array): Promise<string>;
  /** Permissionless: record a Pyth event's window-start price from Pyth's on-chain account. */
  recordStartPrice(market: string, node: number, feedId: string): Promise<string>;
  /** Permissionless: settle a Pyth event from Pyth's on-chain account at window end. */
  resolvePyth(market: string, node: number, feedId: string): Promise<string>;
  cancel(market: string): Promise<string>;
}

export interface RelayChains {
  /** The chain whose id hashes to `chainIdHash` (hex), with its ledger; undefined when this operator does not run it. */
  chain(chainIdHash: string): Promise<{ spec: ChainSpec; ledger: ChainLedger } | undefined>;
}

export interface MarketRelayResult {
  resolved: number;
  cancelled: number;
  skipped: number;
  errors: number;
}

const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}`;

/**
 * Settle markets. For every open market whose chain this operator runs:
 * - a Pyth event the program settles itself gets its window-start price recorded once the window opens
 *   and is settled from Pyth's on-chain price at window end (anyone could send these; the daemon does);
 * - any other event the topic ledger has resolved is reported by the resolver key;
 * - an event that ended `invalid` cancels the market so traders are refunded.
 *
 * Safe to run every tick: the market's own `resolvedMask` and start prices are read first, so
 * nothing is sent twice, and one failing market never stops the others.
 */
export async function relayMarkets(
  markets: MarketsPort,
  chains: RelayChains,
  log: (m: string) => void = () => {},
  now: () => number = Date.now,
): Promise<MarketRelayResult> {
  const out: MarketRelayResult = { resolved: 0, cancelled: 0, skipped: 0, errors: 0 };
  for (const address of await markets.list()) {
    try {
      const view = await markets.view(address);
      if (view.status !== "open") {
        out.skipped++;
        continue;
      }
      const c = await chains.chain(view.chainIdHash);
      if (!c) {
        out.skipped++;
        continue;
      }
      // Only act on a market that was created for exactly this chain spec.
      const expected = `0x${sha256Hex(canonicalJson(c.spec))}`;
      if ((await markets.specHashOf(address)).toLowerCase() !== expected.toLowerCase()) {
        log(`[market ${address}] spec hash does not match chain ${c.spec.id}; ignored`);
        out.skipped++;
        continue;
      }
      const order = nodeOrder(c.spec);
      const invalid = c.ledger.unresolved.find((u) => u.reason.startsWith("invalid") && order.some((n) => n.id === u.nodeId));
      if (invalid) {
        await markets.cancel(address);
        out.cancelled++;
        log(`[market ${address}] ${invalid.nodeId} was invalid (${invalid.reason}); market cancelled, traders can refund`);
        continue;
      }
      const t = Math.floor(now() / 1000);
      for (let i = 0; i < order.length; i++) {
        if ((view.resolvedMask >> i) & 1) continue;
        const rule = view.nodes[i]!;
        if (rule.kind === NODE_KIND.pythMove) {
          const feed = hex(rule.feedId);
          if (t >= rule.windowStart && view.startPrices[i] === 0n) {
            await markets.recordStartPrice(address, i, feed);
            log(`[market ${address}] ${order[i]!.id}: window-start price recorded from Pyth`);
            continue;
          }
          if (t >= rule.windowEnd && view.startPrices[i] !== 0n) {
            await markets.resolvePyth(address, i, feed);
            out.resolved++;
            log(`[market ${address}] ${order[i]!.id} settled on chain from Pyth: market repriced`);
          }
          continue;
        }
        const outcome = c.ledger.outcomes[order[i]!.id];
        if (outcome === undefined) continue;
        await markets.resolveNode(address, i, outcome);
        out.resolved++;
        log(`[market ${address}] ${order[i]!.id} ${outcome ? "HAPPENED" : "did not happen"}: market repriced`);
      }
    } catch (e) {
      out.errors++;
      log(`[market ${address}] relay error: ${(e as Error).message.split("\n")[0]}`);
    }
  }
  return out;
}
