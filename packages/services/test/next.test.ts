import { describe, expect, it } from "vitest";
import { splitNext } from "../src/agent/chat.js";

describe("follow-ups the agent suggests", () => {
  it("takes the closing NEXT line off the reply", () => {
    const r = splitNext("SOL up is at **24%**.\n- Shall I?\nNEXT: Yes, buy 3 shares of SOL up | Buy once BTC up settles yes | What if BTC falls?");
    expect(r.reply).toBe("SOL up is at **24%**.\n- Shall I?");
    expect(r.next).toEqual(["Yes, buy 3 shares of SOL up", "Buy once BTC up settles yes", "What if BTC falls?"]);
  });

  it("keeps a reply without one whole", () => {
    const r = splitNext("Next: the Fed meets on Wednesday.");
    expect(r).toEqual({ reply: "Next: the Fed meets on Wednesday.", next: [] });
  });

  it("accepts bold and quoted follow-ups", () => {
    expect(splitNext('Done.\n**NEXT**: "Show my positions" | "Sell half"').next).toEqual(["Show my positions", "Sell half"]);
  });
});
