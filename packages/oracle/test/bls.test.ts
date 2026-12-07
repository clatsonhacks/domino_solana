import { describe, expect, it } from "vitest";
import { BlsClient, pctOneDecimal } from "../src/index.js";

describe("BLS", () => {
  it("rounds exact .x5 ties the way BLS publishes them", () => {
    expect(pctOneDecimal(319.145, 310)).toBe(3.0); // exactly 2.95%: float math gives 2.9
    expect(pctOneDecimal(310, 319.145)).toBe(-2.9);
    expect(pctOneDecimal(324.122, 315.605)).toBe(2.7);
  });

  it("treats a throttled response as an error, not as unpublished", async () => {
    const fetch = async () => ({ ok: true, status: 200, json: async () => ({ status: "REQUEST_NOT_PROCESSED", Results: {} }) });
    const bls = new BlsClient({ fetch: fetch as never });
    await expect(bls.value({ seriesId: "CUUR0000SA0", transform: "YoY", period: "2026-11" })).rejects.toThrow(/not served/);
  });
});
