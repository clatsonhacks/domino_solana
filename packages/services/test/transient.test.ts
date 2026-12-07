import { describe, expect, it } from "vitest";
import { TRANSIENT } from "../src/domino.js";

describe("transient abstentions (round may run again)", () => {
  it("matches rate limits, timeouts and server errors", () => {
    for (const m of ["Groq 429: rate limited for 452s", "Groq 408: no reply within 120s", "Groq 503: overloaded", "fetch failed"]) expect(TRANSIENT.test(m)).toBe(true);
  });
  it("does not match a refusal or a bad answer", () => {
    for (const m of ["groq refused: policy", "policy-hawk did not match the schema: root.p", "draft was cut off at the output limit"]) expect(TRANSIENT.test(m)).toBe(false);
  });
});
