import { describe, expect, it } from "vitest";
import { chainSpecOf, duplicateOf } from "../src/web.js";

const now = Date.parse("2026-12-08T06:00:00Z");
const spec = (label: string, start: string, end: string, title = "Arsenal win") =>
  chainSpecOf(
    {
      title,
      events: [{ label, windowStart: start, windowEnd: end, settlement: { kind: "news", rule: "Official result: Arsenal win their Premier League match" } }],
    },
    now,
  );

describe("one market per event and window", () => {
  const first = spec("Arsenal win their weekend match", "2026-12-12T11:00:00Z", "2026-12-13T23:00:00Z");
  const existing = [{ chainId: first.id, spec: first }];

  it("refuses the same event over the same window, even under another title", () => {
    const again = spec("Arsenal win their weekend match", "2026-12-12T11:00:00Z", "2026-12-13T23:00:00Z", "Gunners again");
    expect(duplicateOf(again, existing)).toBe(first.id);
  });

  it("allows the same event over another window: the next market in its series", () => {
    const next = spec("Arsenal win their weekend match", "2026-12-19T11:00:00Z", "2026-12-20T23:00:00Z");
    expect(duplicateOf(next, existing)).toBeUndefined();
  });

  it("allows another event over the same window", () => {
    const other = spec("Chelsea win their weekend match", "2026-12-12T11:00:00Z", "2026-12-13T23:00:00Z");
    expect(duplicateOf(other, existing)).toBeUndefined();
  });
});
