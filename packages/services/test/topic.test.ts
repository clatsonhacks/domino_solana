import { describe, expect, it } from "vitest";
import { aboutTopic } from "../src/agent/scenario.js";

describe("aboutTopic", () => {
  it("does not take short words as prefixes", () => {
    expect(aboutTopic("Pakistani air strike kills three Afghan soldiers", "sol")).toBe(false);
    expect(aboutTopic("Europe braces for winter", "eur")).toBe(false);
    expect(aboutTopic("Federal budget talks stall", "fed")).toBe(false);
  });
  it("matches short words alone or as plurals", () => {
    expect(aboutTopic("SOL jumps 4% as Solana ETFs see inflows", "sol")).toBe(true);
    expect(aboutTopic("Spot ETFs post record week", "etf")).toBe(true);
    expect(aboutTopic("EUR/USD slips", "eur")).toBe(true);
  });
  it("keeps prefix matching for longer words and phrases", () => {
    expect(aboutTopic("Cryptocurrency markets wobble", "crypto")).toBe(true);
    expect(aboutTopic("Ethereum gas fees fall", "ether")).toBe(true);
    expect(aboutTopic("The Bank  of Japan holds", "bank of japan")).toBe(true);
  });
});
