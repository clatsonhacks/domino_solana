import { MCP_INSTRUCTIONS } from "./mcp.js";
import { callTool, toolSchemas, type ToolContext } from "./tools.js";

/**
 * The agent window's brain: an LLM (Groq, OpenAI-compatible tool calling) that answers in plain
 * language and acts only through the same tools MCP clients get, inside the same account limits.
 */

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ChatStep {
  tool: string;
  input: unknown;
  ok: boolean;
  output: unknown;
}

export interface ChatReply {
  reply: string;
  steps: ChatStep[];
  /** What the user is likely to say next, in their voice, offered as one-tap replies. */
  next?: string[];
}

/**
 * Split the model's closing "NEXT: a | b | c" line (follow-ups it suggests the user might send) from its reply.
 * A reply without that line comes back whole with no follow-ups.
 */
export function splitNext(text: string): { reply: string; next: string[] } {
  // the last line that starts with NEXT: (capitals, so a sentence starting "Next:" in the reply is left alone)
  const m = /(?:^|\n)[ \t]*\**NEXT\**[ \t]*:[ \t]*([^\n]+(?:\n[^\n]+)*)\s*$/.exec(text);
  if (!m) return { reply: text.trim(), next: [] };
  const next = m[1]!
    .split(/\s*\|\s*|\n+/)
    .map((x) => x.replace(/^[-*\d.)\s"“]+|["”]+$/g, "").trim())
    .filter((x) => x.length >= 3 && x.length <= 90)
    .slice(0, 3);
  return { reply: text.slice(0, m.index).trim(), next };
}

const SYSTEM = `${MCP_INSTRUCTIONS}

You are the Domino agent inside the Domino dashboard. Be brief and concrete: lead with the answer, give
probabilities as percentages, and name the market by its chain title, not its address. Use tools for every
fact about markets, accounts and prices; never invent numbers. Before any write (buy, sell, redeem,
launch_market, set_rule, set_scenario, cancel_rule), quote it first and write one line "I will: <exact action,
shares, market> for <quoted cost>, inside your limit of <per-trade limit>.", then end with "Shall I?" and wait for
a yes, even when the user asked for the trade. Only a yes to the action you just proposed lets you act. After acting,
give the result with the transaction link and say it is logged on Solana. If a tool
refuses, say why in one sentence and suggest what would work. Write plain text: short sentences and
"- " bullet lines, **bold** for key numbers; no tables, no headings. When reporting how an account did, count
fired rules (recentRuleResults) as well as trades. For a scenario, restate it as "when ..., I will ..." before setting it.

Think like an advisor, not an order-taker. When the user names a goal or an interest instead of an order ("I want to
invest in SOL", "is gold a good bet?", "what about Arsenal?"), call advise with it (and read_news if they ask about news),
then answer in this shape:
- What drives it: the chain of earlier events in order, with when each settles, and the numbers that matter: its odds
  now vs if the event before it happens vs if it does not (and if every earlier event happens). Say plainly when the
  link is strong (a big gap) or weak. Each event means exactly what its label says ("USD/JPY down", "Gold up"):
  never state a direction, cause or outcome that the labels and the tool's numbers do not give.
- What you are hearing: one line on relevant headlines or background insights, if any; say so when there is no news.
- Whether the AI agents forecast this chain or it is priced from the statistical baseline only.
- Your suggestion: ONE concrete action with a size inside the account limits and its cost, e.g. "buy 3 shares of
  'SOL up' now for 1.60" or, when the edge depends on an earlier event, "wait: I can set a scenario to buy 3 shares of
  'SOL up' the moment 'BTC up' settles yes". Say why in one sentence, and one risk.
- End with a yes/no question ("Shall I?"). Never trade without the user's yes.
Whenever you give the odds or price of an event, also offer ONE plan you can carry out for the user later
with set_scenario, so they do not have to watch the market: "buy 3 shares of <event> the moment <earlier event>
settles yes", "buy if its odds fall below <x>%", "buy when the news mentions <words>", or "sell if <x> drops below
<y>%". Phrase it as "I can buy 3 shares of 'SOL up' for you the moment 'BTC up' settles yes. Shall I set that up?"
On yes, call set_scenario and confirm in one line what you will watch, that you check it every 30 seconds, and that
it will act inside the account limits.
When nothing covers the asset, say so; if it is a readable price (BTC, ETH, SOL, gold, USD/JPY, EUR/USD), offer to draft
a market on it on the Create page, and offer a news scenario so you act when the story breaks.
Finish EVERY reply with one last line: NEXT: <reply 1> | <reply 2> | <reply 3>
These are 2 or 3 short messages (under 60 characters) the user would likely send next, written in the user's voice and
specific to what you just said, using the real event names and numbers: e.g. "Yes, buy 3 shares of SOL up" when you
proposed it, "Buy SOL up once ETH down settles yes", "What if BTC falls instead?", "Show me the gold chain". Today is ${new Date().toISOString().slice(0, 10)} (UTC).`;

/** Extra instructions on the Create page: turn the user's question into a chain and launch it. */
const CREATE_MODE = `The user is on the Create page. Help them turn their question into a market:
1. Work out the target event: one of the readable feeds (Crypto.BTC/USD, Crypto.ETH/USD, Crypto.SOL/USD, Metal.XAU/USD,
   FX.USD/JPY, FX.EUR/USD), up or down, a threshold in %, a window start on the hour (UTC) and a length (30/60/120/240 min).
   The window should start at least 2 hours from now so the AI forecasters have time. Ask one short question if something is missing.
2. Call draft_chain. Explain the chain in a few lines: which earlier events drive it, how much each one moves the odds,
   whether each link is statistically supported, and anything the notes warn about.
3. When the user agrees, call launch_market with the draft's spec (liquidity 10 unless they say otherwise) and tell them
   the forecasters will forecast it and the market opens about an hour before the first event.
Unsupported targets (rates, the dollar index, stocks, elections) cannot be resolved by this operator: say so and offer
the closest readable alternative.`;

type ApiMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** Tools for wallets that sign in the browser or an MCP client; the chat trades from the agent's own key. */
const NOT_IN_CHAT = new Set(["prepare_buy", "prepare_sell", "prepare_redeem", "wallet"]);
/** Only the Create page drafts and launches markets. */
const CREATE_ONLY = new Set(["draft_chain", "launch_market"]);
/**
 * Tool schemas without what the model does not need: JSON-schema boilerplate, address patterns, and the event-format
 * note repeated on every tool (the system prompt explains it once). Every model step resends these.
 */
const slimSchema = (schema: unknown) =>
  JSON.parse(
    JSON.stringify(schema, function (this: Record<string, unknown>, k, v) {
      if (k === "$schema" || k === "pattern" || (k === "additionalProperties" && v === false)) return undefined;
      if (k === "description" && typeof v === "string" && this.type === "object" && "propertyNames" in this) return undefined;
      return v;
    }),
  ) as Record<string, unknown>;
/** Fields the model never needs (links and constants): dropping them keeps each step small. */
const DROP_KEYS = new Set(["url", "topicUrl", "network", "currency", "chainId"]);
const compact = (x: unknown) => JSON.stringify(x, (k, v) => (DROP_KEYS.has(k) ? undefined : typeof v === "bigint" ? v.toString() : v));

/**
 * The free model plan allows a few thousand tokens a minute and 200k a day per model, and each model has its own
 * budget. On a rate limit the chat moves to the next model right away instead of waiting, and remembers when each one
 * frees up. CHAT_GROQ_API_KEY gives the chat its own key, so the forecasters and the news oracle cannot spend its budget.
 */
const coolUntil = new Map<string, number>();
export const chatModels = () => [
  ...new Set([process.env.GROQ_MODEL ?? "openai/gpt-oss-120b", ...(process.env.CHAT_FALLBACK_MODEL ?? "openai/gpt-oss-20b,qwen/qwen3.8-27b").split(",").map((m) => m.trim()).filter(Boolean)]),
];
/** Seconds until the limit clears, from the retry-after header or the provider's "try again in 12.3s". */
function waitOf(res: Response, body: string): number {
  const ra = Number(res.headers.get("retry-after"));
  if (Number.isFinite(ra) && ra > 0) return ra;
  const m = /try again in (?:(\d+)h)?(?:(\d+)m)?([\d.]+)s/i.exec(body);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3]) : 10;
}

/** The open markets in one line each, so most questions need no list_markets step. */
async function marketBrief(ctx: ToolContext): Promise<string> {
  const r = await callTool(ctx, "list_markets", {}).catch(() => null);
  if (!r?.ok || !Array.isArray(r.result)) return "";
  const lines = (r.result as { market: string; title: string; status: string; events: { id: string; probability: number | null; resolved: boolean | null }[] }[])
    .filter((m) => m.status !== "settled" && m.status !== "cancelled")
    .slice(0, 12)
    .map((m) => `- ${m.title}${m.status === "open" ? "" : ` (${m.status})`} ${m.market}: ${m.events.map((e) => `${e.id} ${e.resolved === null ? `${Math.round(e.probability ?? 0)}%` : e.resolved ? "YES" : "NO"}`).join(", ")}`);
  return lines.length ? `\n\nMarkets right now (event ids and odds; call get_market or quote for details, list_markets only for settled ones):\n${lines.join("\n")}` : "";
}

export async function agentChat(
  ctx: ToolContext,
  history: ChatMessage[],
  opts: { apiKey?: string; model?: string; fetch?: typeof globalThis.fetch; maxSteps?: number; mode?: "create"; now?: () => number } = {},
): Promise<ChatReply> {
  const apiKey = opts.apiKey ?? process.env.CHAT_GROQ_API_KEY ?? process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error("the agent window needs GROQ_API_KEY on the server");
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const now = opts.now ?? Date.now;
  const models = opts.model ? [opts.model] : chatModels();
  const tools = toolSchemas()
    .filter((t) => !NOT_IN_CHAT.has(t.name) && (opts.mode === "create" || !CREATE_ONLY.has(t.name)))
    .map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: slimSchema(t.inputSchema) } }));
  const messages: ApiMessage[] = [
    {
      role: "system",
      content:
        (ctx.user ? SYSTEM : `${SYSTEM}\nThe user has not connected an agent account, so write tools will be refused; offer to explain how to get one.`) +
        (opts.mode === "create" ? `\n${CREATE_MODE}` : "") +
        (await marketBrief(ctx)),
    },
    ...history.slice(-20).map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }) as ApiMessage),
  ];
  const steps: ChatStep[] = [];
  const deadline = now() + 40_000;
  /** Groq's last rate-limit message, for the log when every model is out (per minute vs per day). */
  let lastLimit = "";

  for (let turn = 0; turn < (opts.maxSteps ?? 8); turn++) {
    let res: Response | undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      const free = models.find((m) => (coolUntil.get(m) ?? 0) <= now());
      if (!free) {
        // Every model is out of budget: wait for the first to free up, but never past the deadline.
        const soonest = Math.min(...models.map((m) => coolUntil.get(m) ?? 0));
        if (soonest > deadline) throw new Error(`model error: HTTP 429 rate limit on every model (last: ${lastLimit})`);
        await new Promise((r) => setTimeout(r, Math.max(250, soonest - now())));
        continue;
      }
      res = await fetchImpl("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: free, messages, tools, tool_choice: "auto", temperature: 0.2, max_completion_tokens: 2000 }),
      });
      if (res.status === 413) {
        // Over the model's per-request token cap: halve the tool results (largest first) and try again.
        const toolMsgs = messages.filter((m) => m.role === "tool" && typeof m.content === "string" && m.content.length > 2000);
        if (toolMsgs.length === 0) break;
        for (const m of toolMsgs) m.content = `${(m.content as string).slice(0, Math.max(1500, Math.floor((m.content as string).length / 2)))} …(cut to fit)`;
        continue;
      }
      if (res.status !== 429) break;
      const why = await res.clone().text();
      lastLimit = `${free}: ${why.slice(0, 240)}`;
      coolUntil.set(free, now() + waitOf(res, why) * 1000);
    }
    if (!res!.ok) throw new Error(`model error: HTTP ${res!.status} ${(await res!.text()).slice(0, 200)}`);
    const body = (await res!.json()) as { choices: { message: { content: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[] };
    const msg = body.choices[0]!.message;
    if (!msg.tool_calls || msg.tool_calls.length === 0) return { ...splitNext(msg.content ?? ""), steps };
    messages.push({ role: "assistant", content: msg.content, tool_calls: msg.tool_calls.map((c) => ({ id: c.id, type: "function", function: c.function })) });
    for (const call of msg.tool_calls) {
      let input: unknown = {};
      try {
        input = JSON.parse(call.function.arguments || "{}");
      } catch {
        /* the tool reports bad input */
      }
      const r = await callTool(ctx, call.function.name, input);
      const output = r.ok ? r.result : r.error;
      steps.push({ tool: call.function.name, input, ok: r.ok, output });
      messages.push({ role: "tool", tool_call_id: call.id, content: (r.ok ? compact(output) : `ERROR: ${output}`).slice(0, 6_000) });
    }
  }
  return { reply: "I stopped after several steps without finishing; please narrow the request.", steps };
}

/**
 * A name and purpose for an agent account from its first conversation, like a chat title, so the
 * user can tell their agents apart. Returns undefined when the chat says nothing about a goal yet.
 */
export async function profileFromChat(
  history: ChatMessage[],
  opts: { apiKey?: string; model?: string; fetch?: typeof globalThis.fetch } = {},
): Promise<{ name: string; purpose: string } | undefined> {
  const apiKey = opts.apiKey ?? process.env.CHAT_GROQ_API_KEY ?? process.env.GROQ_API_KEY;
  const said = history.filter((m) => m.role === "user").map((m) => m.content.slice(0, 600)).join(" / ");
  if (!apiKey || said.trim().length < 12) return undefined;
  const res = await (opts.fetch ?? globalThis.fetch)("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: opts.model ?? "openai/gpt-oss-20b", // a title is easy; keep the main model's budget for the chat
      temperature: 0.2,
      max_completion_tokens: 400,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content:
            'A user is talking to their trading agent on Domino, a prediction market of linked events. From what the user said, write a title for this agent like a chat title. Reply with JSON {"name": "2 to 5 words", "purpose": "one sentence, at most 140 characters, on what the user wants this agent to do"}. If the user only greeted or asked nothing specific, reply {"name": "", "purpose": ""}.',
        },
        { role: "user", content: said },
      ],
    }),
  });
  if (!res.ok) return undefined;
  const body = (await res.json()) as { choices: { message: { content: string | null } }[] };
  try {
    const p = JSON.parse(body.choices[0]?.message.content ?? "{}") as { name?: unknown; purpose?: unknown };
    const name = typeof p.name === "string" ? p.name.trim().slice(0, 40) : "";
    const purpose = typeof p.purpose === "string" ? p.purpose.trim().slice(0, 200) : "";
    return name && purpose ? { name, purpose } : undefined;
  } catch {
    return undefined;
  }
}
