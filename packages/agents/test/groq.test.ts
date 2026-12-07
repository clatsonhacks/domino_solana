import { describe, expect, it } from "vitest";
import { parseChainSpec } from "@domino/core";
import { GroqForecastModel, SPECIALISTS, type EvidencePack } from "../src/index.js";

const spec = parseChainSpec({
  id: "t",
  title: "t",
  commitDeadline: "2026-12-09T18:00:00Z",
  nodes: [
    { id: "a", label: "A up", parent: null, linkType: "root", source: { kind: "pyth_move", feedId: "0x" + "11".repeat(32), symbol: "X", direction: "up", threshold: { unit: "pct", value: 1 } }, window: { start: "2026-12-09T19:00:00Z", end: "2026-12-09T20:00:00Z" } },
    { id: "b", label: "B up", parent: "a", linkType: "a->b", source: { kind: "pyth_move", feedId: "0x" + "22".repeat(32), symbol: "Y", direction: "up", threshold: { unit: "pct", value: 1 } }, window: { start: "2026-12-09T20:00:00Z", end: "2026-12-09T21:00:00Z" } },
  ],
});
const evidence = { nodes: [], links: [], asOf: "2026-12-05T00:00:00Z" } as unknown as EvidencePack;
const draft = {
  root: { p: 0.4, reasoning: "r" },
  links: [{ nodeId: "b", pGivenParent: 0.7, pGivenNotParent: 0.2, reasoning: "r" }],
  summary: "s",
  confidence: "medium",
};
const reply = (content: string, finish = "stop") => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: finish }] }), { status: 200 });

describe("GroqForecastModel", () => {
  it("requests strict JSON schema output and parses the draft", async () => {
    const seen: any[] = [];
    const fetch = (async (_u: string, init: any) => (seen.push(JSON.parse(init.body)), reply("```json\n" + JSON.stringify(draft) + "\n```"))) as any;
    const m = new GroqForecastModel({ apiKey: "k", fetch });
    const out = await m.draft(SPECIALISTS[0]!, spec, evidence, await m.research(), new Date("2026-12-05T00:00:00Z"));
    expect(out.root.p).toBe(0.4);
    expect(seen[0].model).toBe("openai/gpt-oss-120b");
    expect(seen[0].response_format.type).toBe("json_schema");
    expect(seen[0].response_format.json_schema.strict).toBe(true);
    expect(seen[0].reasoning_effort).toBe("low");
    expect(seen[0].max_completion_tokens).toBe(3500);
  });

  it("falls back to json_object when the schema format is rejected", async () => {
    const formats: string[] = [];
    const fetch = (async (_u: string, init: any) => {
      const b = JSON.parse(init.body);
      formats.push(b.response_format.type);
      return b.response_format.type === "json_schema"
        ? new Response(JSON.stringify({ error: { message: "json_schema not supported" } }), { status: 400 })
        : reply(JSON.stringify(draft));
    }) as any;
    const m = new GroqForecastModel({ apiKey: "k", fetch });
    await m.draft(SPECIALISTS[0]!, spec, evidence, await m.research(), new Date());
    expect(formats).toEqual(["json_schema", "json_object"]);
  });

  it("waits out a 429 using Retry-After, then succeeds", async () => {
    let n = 0;
    const sleeps: number[] = [];
    const fetch = (async () => (n++ === 0 ? new Response("{}", { status: 429, headers: { "retry-after": "7" } }) : reply(JSON.stringify(draft)))) as any;
    const m = new GroqForecastModel({ apiKey: "k", fetch, sleep: async (ms) => void sleeps.push(ms) });
    await m.draft(SPECIALISTS[0]!, spec, evidence, await m.research(), new Date());
    expect(sleeps[0]).toBeGreaterThanOrEqual(7000);
  });

  it("rejects truncated and off-schema output", async () => {
    const trunc = new GroqForecastModel({ apiKey: "k", fetch: (async () => reply("{", "length")) as any });
    await expect(trunc.draft(SPECIALISTS[0]!, spec, evidence, await trunc.research(), new Date())).rejects.toThrow(/cut off/);
    const bad = new GroqForecastModel({ apiKey: "k", fetch: (async () => reply(JSON.stringify({ root: { p: "x" } }))) as any });
    await expect(bad.draft(SPECIALISTS[0]!, spec, evidence, await bad.research(), new Date())).rejects.toThrow(/schema/);
  });
  it("fails fast on a long Retry-After instead of stalling the round", async () => {
    const fetch = (async () => new Response("{}", { status: 429, headers: { "retry-after": "900" } })) as any;
    const m = new GroqForecastModel({ apiKey: "k", fetch, sleep: async () => {} });
    await expect(m.draft(SPECIALISTS[0]!, spec, evidence, await m.research(), new Date())).rejects.toThrow(/rate limited/);
  });

  it("runs one call at a time across agents", async () => {
    let inFlight = 0;
    let peak = 0;
    const fetch = (async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      return reply(JSON.stringify(draft));
    }) as any;
    const m = new GroqForecastModel({ apiKey: "k", fetch });
    await Promise.all(SPECIALISTS.slice(0, 4).map((p) => m.draft(p, spec, evidence, { text: "", sources: [] }, new Date())));
    expect(peak).toBe(1);
  });
  it("switches to the fallback model when the daily token cap is spent", async () => {
    const models: string[] = [];
    const fetch = (async (_u: string, init: any) => {
      const b = JSON.parse(init.body);
      models.push(b.model);
      return b.model === "openai/gpt-oss-120b"
        ? new Response(JSON.stringify({ error: { message: "Rate limit reached on tokens per day (TPD): Limit 200000" } }), { status: 429, headers: { "retry-after": "1083" } })
        : reply(JSON.stringify(draft));
    }) as any;
    const m = new GroqForecastModel({ apiKey: "k", fetch, fallbackModel: "openai/gpt-oss-20b" });
    const out = await m.draft(SPECIALISTS[0]!, spec, evidence, await m.research(), new Date());
    expect(out.root.p).toBe(0.4);
    expect(models).toEqual(["openai/gpt-oss-120b", "openai/gpt-oss-20b"]);
    expect(m.lastModel).toBe("openai/gpt-oss-20b");
  });
});
