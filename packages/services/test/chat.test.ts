import { describe, expect, it } from "vitest";
import { agentChat } from "../src/agent/chat.js";
import type { ToolContext } from "../src/agent/tools.js";

const ok = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const limited = (wait: string) => new Response(JSON.stringify({ error: { message: `Rate limit reached. Please try again in ${wait}.` } }), { status: 429 });

describe("agent chat", () => {
  it("moves to the next model on a rate limit instead of waiting", async () => {
    const asked: string[] = [];
    const fetch = (async (_u: string, init: RequestInit) => {
      const model = JSON.parse(String(init.body)).model as string;
      asked.push(model);
      return model === "a" ? limited("40s") : ok("hello");
    }) as typeof globalThis.fetch;
    process.env.GROQ_MODEL = "a";
    process.env.CHAT_FALLBACK_MODEL = "b,c";
    const t0 = Date.now();
    const r = await agentChat({} as ToolContext, [{ role: "user", content: "hi" }], { apiKey: "k", fetch });
    expect(r.reply).toBe("hello");
    expect(asked).toEqual(["a", "b"]);
    expect(Date.now() - t0).toBeLessThan(1000);
    // "a" is still cooling down: the next chat starts on "b" without asking "a" again.
    asked.length = 0;
    await agentChat({} as ToolContext, [{ role: "user", content: "hi" }], { apiKey: "k", fetch });
    expect(asked).toEqual(["b"]);
  });

  it("leaves the wallet-signing tools out of the chat", async () => {
    let names: string[] = [];
    const fetch = (async (_u: string, init: RequestInit) => {
      names = (JSON.parse(String(init.body)).tools as { function: { name: string } }[]).map((t) => t.function.name);
      return ok("hi");
    }) as typeof globalThis.fetch;
    await agentChat({} as ToolContext, [{ role: "user", content: "hi" }], { apiKey: "k", fetch, model: "z" });
    expect(names).toContain("set_scenario");
    expect(names).not.toContain("prepare_buy");
    expect(names).not.toContain("wallet");
  });
});
