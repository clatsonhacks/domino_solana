import { PYTH_FEEDS } from "./feeds.js";
import { parseChainSpec, type ChainSpec } from "./spec.js";

const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

/**
 * A repeating crypto-only chain: BTC move -> SOL follows.
 * Crypto trades 24/7, so this chain can run every hour and produces
 * the volume of graded links that single macro events cannot.
 */
export function hourlyCryptoChain(
  startMs: number,
  opts: { btcPct?: number; followerPct?: number; follower?: "ETH" | "SOL" } = {},
): ChainSpec {
  const btcPct = opts.btcPct ?? 0.4;
  const follower = opts.follower ?? "SOL";
  const followerPct = opts.followerPct ?? (follower === "SOL" ? 0.6 : 0.5);
  const f = follower.toLowerCase();
  const fSymbol = `Crypto.${follower}/USD` as const;
  const t0 = startMs;
  const id = `hourly-btc-${f}-${new Date(t0).toISOString().slice(0, 13).replace(/[-T:]/g, "")}`;
  return parseChainSpec({
    id,
    title: `BTC move → ${follower} follows · ${iso(t0).slice(11, 16)} UTC`,
    commitDeadline: iso(t0),
    nodes: [
      {
        id: "btc_up",
        label: `BTC up >= ${btcPct}% in 30 min`,
        parent: null,
        linkType: "root:btc_move",
        source: {
          kind: "pyth_move",
          feedId: PYTH_FEEDS["Crypto.BTC/USD"],
          symbol: "Crypto.BTC/USD",
          direction: "up",
          threshold: { unit: "pct", value: btcPct },
        },
        window: { start: iso(t0), end: iso(t0 + 30 * MIN) },
      },
      {
        id: `${f}_up`,
        label: `${follower} up >= ${followerPct}% in the following 30 min`,
        parent: "btc_up",
        linkType: `btc->${f}`,
        source: {
          kind: "pyth_move",
          feedId: PYTH_FEEDS[fSymbol],
          symbol: fSymbol,
          direction: "up",
          threshold: { unit: "pct", value: followerPct },
        },
        window: { start: iso(t0 + 30 * MIN), end: iso(t0 + 60 * MIN) },
      },
    ],
  });
}
