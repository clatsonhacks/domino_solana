import { PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import { bookShares } from "../src/program.js";

const k = (n: number) => new PublicKey(new Uint8Array(32).fill(n));

describe("earnings book payouts", () => {
  const book = { owners: [{ owner: k(1), bps: 8_000 }, { owner: k(2), bps: 2_000 }], houseStake: 30_000_000n, backed: 10_000_000n };

  it("splits fees 40 / 40 / 20 and the maker pool pro rata to stakes", () => {
    const fees = 1_000_000n; // 1 USDC of fees
    const pool = 40_000_000n; // the maker broke even
    const s = bookShares(book, pool, fees);
    expect(s.ownersPot).toBe(400_000n);
    expect(s.protocol).toBe(200_000n);
    expect(s.lpPot).toBe(40_400_000n);
    expect(s.owner(0)).toBe(320_000n);
    expect(s.owner(1)).toBe(80_000n);
    expect(s.stake(book.houseStake)).toBe(30_300_000n);
    expect(s.stake(book.backed)).toBe(10_100_000n);
  });

  it("never pays out more than it holds", () => {
    const fees = 999_999n;
    const pool = 12_345_679n;
    const s = bookShares(book, pool, fees);
    const out = s.owner(0) + s.owner(1) + s.protocol + s.stake(book.houseStake) + s.stake(book.backed);
    expect(out <= pool + fees).toBe(true);
  });
});
