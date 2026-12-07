import { describe, expect, it } from "vitest";
import { Keypair, PublicKey } from "@solana/web3.js";
import { createMarketIx, ixDisc, marketPda, quoteBuy, quoteSell, stateProbabilities } from "../src/program.js";
import { toPpb } from "../src/client.js";
import { WAD } from "../src/joint.js";

const Q60 = 2n ** 60n;
const lnQ = (p: number) => BigInt(Math.round(Math.log(p) * 2 ** 60));

describe("program client", () => {
  it("uses Anchor's 8-byte instruction discriminators", () => {
    expect(ixDisc("buy")).toHaveLength(8);
    expect(Buffer.from(ixDisc("buy")).toString("hex")).not.toEqual(Buffer.from(ixDisc("sell")).toString("hex"));
  });

  it("encodes create_market with Borsh vectors", () => {
    const creator = Keypair.generate().publicKey;
    const { market, ix } = createMarketIx({
      creator,
      mint: PublicKey.default,
      chainId: "sol-1h",
      specHash: new Uint8Array(32),
      b: 10_000_000n,
      feeBps: 100,
      probsPpb: [600_000_000, 400_000_000],
      nodes: [{ kind: 1, feedId: new Uint8Array(32), direction: 0, thresholdBps: 100, maxConfBps: 50, maxSkewS: 120, windowStart: 1, windowEnd: 2 }],
    });
    // disc 8 + hashes 64 + b 8 + fee 2 + vec(2 u32) 12 + vec(1 rule) 4 + 60
    expect(ix.data.length).toBe(8 + 64 + 8 + 2 + 12 + 4 + 60);
    expect(market.equals(marketPda(creator, "sol-1h"))).toBe(true);
  });

  it("prices like the LMSR: probabilities from weights, cost of a full set = shares", () => {
    const m = { weights: [lnQ(0.6), lnQ(0.4)], live: 3n, b: 10_000_000n, feeBps: 0 };
    const p = stateProbabilities(m);
    expect(p[0]).toBeCloseTo(0.6, 9);
    // buying every state costs exactly the shares
    expect(Number(quoteBuy(m, 3n, 5_000_000n).cost)).toBeCloseTo(5_000_000, -1);
    // a small buy of state 1 costs about its price
    expect(Number(quoteBuy(m, 2n, 1_000n).cost)).toBeCloseTo(400, -1);
    expect(Number(quoteSell(m, 2n, 1_000n).proceeds)).toBeLessThanOrEqual(400);
    expect(Q60).toBeGreaterThan(0n);
  });

  it("opening prices in ppb sum to 1e9 for a single event", () => {
    const ppb = toPpb([(WAD * 3n) / 10n, (WAD * 7n) / 10n]);
    expect(ppb.reduce((a, b) => a + b, 0)).toBe(1_000_000_000);
  });
});
