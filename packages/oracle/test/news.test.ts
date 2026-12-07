import { describe, expect, it } from "vitest";
import {
  Register,
  assertIndependentReaders,
  independenceGroups,
  parseFeed,
  replaySettlement,
  settle,
  sha256Hex,
  type Capture,
  type NewsQuestion,
  type PollRecord,
  type ReaderModel,
} from "../src/index.js";

/*
 * Every article text in this file is SYNTHETIC: written for these tests, not copied from any
 * publisher. The source ids are the registered ones so the tier and ownership rules apply.
 */

const Q: NewsQuestion = {
  question: "Does the US President sign a new tariff proclamation or executive order before Dec 9, 2026 18:00 UTC?",
  yesIf: "The President signs a proclamation or executive order that imposes or raises tariffs.",
  mustMention: ["tariff"],
  topics: ["tariff"],
  primary: ["whitehouse"],
  minIndependent: 2,
  noByAbsence: true,
  correctionWindowMin: 60,
  window: { start: "2026-12-05T20:00:00Z", end: "2026-12-09T18:00:00Z" },
  giveUpAt: "2026-12-10T18:00:00Z",
};
const reg = new Register();
const DURING = new Date("2026-12-07T12:00:00Z");
const AFTER = new Date("2026-12-09T19:00:00Z");

function cap(sourceId: string, text: string, o: Partial<Capture> = {}): Capture {
  const title = o.title ?? text.split(".")[0]!;
  return {
    id: sha256Hex(`${sourceId}\n${text}\n${o.url ?? ""}`),
    sourceId,
    url: o.url ?? `https://example.org/${sourceId}/${sha256Hex(text).slice(0, 8)}`,
    title,
    publishedAt: o.publishedAt ?? "2026-12-06T15:00:00Z",
    firstSeenAt: o.firstSeenAt ?? "2026-12-06T15:05:00Z",
    lastSeenAt: o.lastSeenAt ?? "2026-12-06T15:05:00Z",
    text,
  };
}

/** A reader that returns fixed claims: the procedure, not the model, is under test. */
const fixed = (id: string, family: string, claims: (caps: Capture[]) => unknown[]): ReaderModel & { caps: Capture[] } => {
  const r = { id, family, model: `fixed-${family}`, caps: [] as Capture[], read: async () => ({ claims: claims(r.caps) }) };
  return r;
};

async function run(caps: Capture[], claims: (c: Capture[]) => unknown[], now = DURING, polls: PollRecord[] = [], claimsB = claims) {
  const a = fixed("a", "gpt-oss", claims);
  const b = fixed("b", "qwen", claimsB);
  a.caps = caps;
  b.caps = caps;
  return settle({ question: Q, register: reg, captures: caps, polls, readers: [a, b], now });
}

const yes = (c: Capture, quote: string) => ({ captureId: c.id, answer: "YES", quote });

describe("news oracle: claims are checked in code", () => {
  it("refuses a quotation that is not in the captured text", async () => {
    const c = cap("bbc", "The President spoke about tariff policy on Monday. Officials gave no details.");
    const rec = await run([c], () => [yes(c, "The President signed a tariff proclamation on Monday.")]);
    expect(rec.readings[0]!.validation.rejected[0]!.reason).toBe("QUOTE_NOT_FOUND");
    expect(rec.result.kind).toBe("NOT_YET");
  });

  it("keeps a hedged statement as a lead and never counts it", async () => {
    const c = cap("bbc", "The President is expected to sign a tariff order later this week, officials said.");
    const rec = await run([c], () => [yes(c, "The President is expected to sign a tariff order later this week, officials said.")]);
    expect(rec.readings[0]!.validation.leads).toHaveLength(1);
    expect(rec.result).toMatchObject({ kind: "NOT_YET", reason: "ONLY_LEADS" });
  });

  it("refuses NO while there is still time for the event to happen", async () => {
    const c = cap("bbc", "The President has not signed any new tariff order so far this week.");
    const rec = await run([c], () => [{ captureId: c.id, answer: "NO", quote: "The President has not signed any new tariff order so far this week." }]);
    expect(rec.readings[0]!.validation.rejected[0]!.reason).toBe("NO_BEFORE_DEADLINE");
  });

  it("refuses a report published before the event window", async () => {
    const c = cap("bbc", "The President signed a tariff proclamation on steel imports.", { publishedAt: "2026-12-01T10:00:00Z" });
    const rec = await run([c], () => [yes(c, "The President signed a tariff proclamation on steel imports.")]);
    expect(rec.captures).toHaveLength(0); // not even shown to the readers
    expect(rec.result.kind).toBe("NOT_YET");
  });
});

describe("news oracle: the source rule", () => {
  const signed = "The President signed a proclamation adjusting tariffs on imports of steel.";

  it("lets the primary source decide alone once its page has stood for the correction window", async () => {
    const c = cap("whitehouse", signed, { firstSeenAt: "2026-12-06T15:05:00Z", lastSeenAt: "2026-12-06T16:30:00Z" });
    const rec = await run([c], () => [yes(c, signed)]);
    expect(rec.result).toMatchObject({ kind: "ANSWER", value: "YES", via: "PRIMARY", oneSourceOnly: true });
  });

  it("waits while the primary page is still inside its correction window", async () => {
    const c = cap("whitehouse", signed);
    const rec = await run([c], () => [yes(c, signed)]);
    expect(rec.result).toMatchObject({ kind: "NOT_YET", reason: "PRIMARY_IN_CORRECTION_WINDOW" });
  });

  it("counts two outlets of one owner as one witness (CNBC and NBC News)", async () => {
    const a = cap("cnbc", "Markets fell after the President signed new tariffs on Chinese electronics on Tuesday.");
    const b = cap("nbc", "In a White House ceremony the President signed new tariffs on imported cars.");
    const rec = await run([a, b], () => [yes(a, a.text), yes(b, b.text)]);
    expect(rec.result).toMatchObject({ kind: "NOT_YET", reason: "NOT_ENOUGH_INDEPENDENT_SOURCES" });
  });

  it("decides with two independent publishers", async () => {
    const a = cap("cnbc", "Markets fell after the President signed new tariffs on Chinese electronics on Tuesday.");
    const b = cap("guardian", "On Tuesday afternoon the president signed an order raising tariffs on electronics from China, a move that unsettled allies.");
    const rec = await run([a, b], () => [yes(a, a.text), yes(b, b.text)]);
    expect(rec.result).toMatchObject({ kind: "ANSWER", value: "YES", via: "INDEPENDENT", independentGroups: 2, oneSourceOnly: false });
  });

  it("counts the same wire story run by two outlets once", () => {
    const t1 = "WASHINGTON (AP) — The president signed new tariffs on Tuesday, the White House said.";
    const t2 = "The president on Tuesday signed new tariffs, according to an Associated Press report from Washington.";
    const g = independenceGroups([
      { entry: reg.get("bbc")!, cap: cap("bbc", t1) },
      { entry: reg.get("fox")!, cap: cap("fox", t2) },
    ]);
    expect(g[0]).toBe(g[1]);
  });

  it("needs both readers to agree", async () => {
    const a = cap("cnbc", "Markets fell after the President signed new tariffs on Chinese electronics on Tuesday.");
    const b = cap("guardian", "On Tuesday afternoon the president signed an order raising tariffs on electronics from China, a move that unsettled allies.");
    const rec = await run([a, b], () => [yes(a, a.text), yes(b, b.text)], DURING, [], () => []);
    expect(rec.result).toMatchObject({ kind: "NOT_YET", reason: "READERS_DISAGREE" });
  });

  it("refuses readers of the same model family", () => {
    expect(() => assertIndependentReaders([fixed("a", "x", () => []), fixed("b", "x", () => [])])).toThrow();
  });
});

describe("news oracle: NO by absence", () => {
  const polls = (gapMin: number): PollRecord[] => {
    const out: PollRecord[] = [];
    const from = Date.parse(Q.window.start) - 600_000;
    const to = AFTER.getTime();
    for (const s of reg.entries) for (let t = from; t <= to; t += gapMin * 60_000) out.push({ sourceId: s.sourceId, at: new Date(t).toISOString(), ok: true, items: 20 });
    return out;
  };

  it("answers NO after the deadline when every source was watched and nobody reported it", async () => {
    const rec = await run([], () => [], AFTER, polls(10));
    expect(rec.result).toMatchObject({ kind: "ANSWER", value: "NO", via: "ABSENCE" });
  });

  it("does not answer NO when the polls had gaps", async () => {
    const rec = await run([], () => [], AFTER, polls(300));
    expect(rec.result.kind).toBe("NOT_YET");
  });
});

describe("news oracle: records", () => {
  it("replays a settlement without any model and detects tampering", async () => {
    const a = cap("cnbc", "Markets fell after the President signed new tariffs on Chinese electronics on Tuesday.");
    const b = cap("guardian", "On Tuesday afternoon the president signed an order raising tariffs on electronics from China, a move that unsettled allies.");
    const rec = await run([a, b], () => [yes(a, a.text), yes(b, b.text)]);
    const texts = new Map([a, b].map((c) => [c.id, c]));
    expect(replaySettlement(rec, texts, reg).ok).toBe(true);
    const forged = { ...rec, result: { ...rec.result, value: "NO" } } as typeof rec;
    expect(replaySettlement(forged, texts, reg)).toMatchObject({ ok: false, hashOk: false });
  });

  it("parses an RSS feed", () => {
    const xml = `<rss><channel><item><title>Tariff order signed</title><link>https://www.bbc.com/news/x</link><pubDate>Sun, 06 Dec 2026 15:00:00 GMT</pubDate><description><![CDATA[<p>The president signed it &amp; left.</p>]]></description></item></channel></rss>`;
    expect(parseFeed(xml)).toEqual([{ url: "https://www.bbc.com/news/x", title: "Tariff order signed", publishedAt: "2026-12-06T15:00:00.000Z", text: "The president signed it & left." }]);
  });
});
