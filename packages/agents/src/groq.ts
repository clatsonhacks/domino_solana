import * as z from "zod/v4";
import type { ChainSpec } from "@domino/core";
import type { EvidencePack } from "./evidence.js";
import { Critique, ForecastDraft, ModelRefusalError, renderDraft, type ForecastModel, type ResearchBrief } from "./model.js";
import type { AgentProfile } from "./profiles.js";
import { CRITIC_SYSTEM, critiquePrompt, draftPrompt, revisionPrompt, specialistSystem } from "./prompts.js";

/**
 * Forecasting agents on Groq (OpenAI-compatible Chat Completions). Same pipeline as the Claude
 * model: a code-controlled structured forecast per specialist, then a critic. Groq has no web
 * search model on this account, so `research` returns a fixed note and the agents work from the
 * statistical evidence pack (replayed base and conditional rates) that the prompt already carries.
 */

type Fetch = typeof globalThis.fetch;

/** Each attempt gives up after this long, so one stuck request cannot hold a forecast round forever. */
const REQUEST_TIMEOUT_MS = Number(process.env.GROQ_TIMEOUT_MS ?? 120_000);
/** A Retry-After longer than this (e.g. a daily token limit) fails the call; the agent abstains. */
const MAX_RETRY_WAIT_MS = Number(process.env.GROQ_MAX_RETRY_WAIT_MS ?? 90_000);
/** Calls in flight at once across every agent and chain (the account's tokens-per-minute is small). */
const CONCURRENCY = Math.max(1, Number(process.env.GROQ_CONCURRENCY ?? 1));
/**
 * Output budget per call. Groq counts it against the per-minute token limit before the call runs,
 * so on a small plan (8,000 tokens a minute) a large budget alone makes every call wait minutes.
 */
const MAX_TOKENS = Number(process.env.GROQ_MAX_TOKENS ?? 3500);
let active = 0;
const waiting: (() => void)[] = [];
async function groqQueue<T>(fn: () => Promise<T>): Promise<T> {
  // A finishing call hands its slot straight to the next waiter, so the count never overshoots.
  if (active >= CONCURRENCY) await new Promise<void>((r) => waiting.push(r));
  else active++;
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
type Effort = "low" | "medium" | "high";

export interface GroqModelOptions {
  apiKey?: string;
  /** Defaults to GROQ_MODEL or openai/gpt-oss-120b. */
  model?: string;
  baseUrl?: string;
  /** Reasoning effort for gpt-oss models. */
  effort?: Effort;
  fetch?: Fetch;
  /** Retries after a 429 / 5xx (waits for Retry-After when given). */
  maxRetries?: number;
  /** Model to use when the main one's daily token cap is spent. */
  fallbackModel?: string;
  sleep?: (ms: number) => Promise<void>;
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface ChatResponse {
  choices?: { message?: { content?: string | null; refusal?: string | null }; finish_reason?: string }[];
  error?: { message?: string; type?: string; code?: string };
}

export class GroqForecastModel implements ForecastModel {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly effort: Effort;
  private readonly fetchImpl: Fetch;
  private readonly maxRetries: number;
  /** Used for a call when the main model's daily token cap is spent (GROQ_FALLBACK_MODEL; "" turns it off). */
  private readonly fallbackModel: string;
  /** The model that answered the last call, for transcripts and logs. */
  lastModel: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: GroqModelOptions = {}) {
    const key = opts.apiKey ?? process.env.GROQ_API_KEY;
    if (!key) throw new Error("set GROQ_API_KEY");
    this.apiKey = key;
    this.model = opts.model ?? process.env.GROQ_MODEL ?? "openai/gpt-oss-120b";
    this.baseUrl = (opts.baseUrl ?? "https://api.groq.com/openai/v1").replace(/\/$/, "");
    this.effort = opts.effort ?? (process.env.GROQ_EFFORT as Effort | undefined) ?? "low";
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.maxRetries = opts.maxRetries ?? 6;
    this.fallbackModel = opts.fallbackModel ?? process.env.GROQ_FALLBACK_MODEL ?? "openai/gpt-oss-20b";
    this.lastModel = this.model;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async research(): Promise<ResearchBrief> {
    return {
      text: "No live web research is available to this agent. Reason from the statistical evidence above (replayed base and conditional rates, recent volatility, market odds) and say plainly where you lack information.",
      sources: [],
    };
  }

  /**
   * One chat call with 429/5xx retries. Returns the message text. Calls share a small queue (the
   * account's per-minute token limit is low, and many agents at once only collide), each attempt
   * has a timeout, and a long Retry-After (a daily limit) fails the call instead of stalling it.
   */
  private async chat(messages: ChatMessage[], format: unknown, maxTokens = MAX_TOKENS): Promise<{ text: string; finish: string }> {
    return groqQueue(async () => {
      let model = this.model;
      for (let attempt = 0; ; attempt++) {
        let res: Response;
        try {
          res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
            body: JSON.stringify({
              model,
              messages,
              temperature: 0.4,
              max_completion_tokens: maxTokens,
              ...(model.includes("gpt-oss") ? { reasoning_effort: this.effort } : {}),
              response_format: format,
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
        } catch (e) {
          if ((e as Error).name === "TimeoutError" || (e as Error).name === "AbortError") throw new GroqError(408, `no reply within ${REQUEST_TIMEOUT_MS / 1000}s`);
          throw e;
        }
        // The model's daily token cap is spent: use the fallback model (its own cap) for this call.
        if (res.status === 429 && this.fallbackModel && model !== this.fallbackModel) {
          const err = ((await res.clone().json().catch(() => ({}))) as ChatResponse).error?.message ?? "";
          if (/per day|TPD/i.test(err)) {
            model = this.fallbackModel;
            this.lastModel = model;
            continue;
          }
        }
        if ((res.status === 429 || res.status >= 500) && attempt < this.maxRetries) {
          const hdr = Number(res.headers.get("retry-after"));
          const waitMs = Number.isFinite(hdr) && hdr > 0 ? hdr * 1000 : Math.min(60_000, 2000 * 2 ** attempt);
          if (waitMs > MAX_RETRY_WAIT_MS) throw new GroqError(res.status, `rate limited for ${Math.round(waitMs / 1000)}s`);
          await this.sleep(waitMs + 250);
          continue;
        }
      const body = (await res.json().catch(() => ({}))) as ChatResponse;
      if (!res.ok) throw new GroqError(res.status, body.error?.message ?? `HTTP ${res.status}`, body.error?.code);
      const choice = body.choices?.[0];
      if (choice?.message?.refusal) throw new ModelRefusalError("groq", choice.message.refusal.slice(0, 80));
        this.lastModel = model;
        return { text: choice?.message?.content ?? "", finish: choice?.finish_reason ?? "" };
      }
    });
  }

  /** Ask for JSON matching `schema`: strict json_schema first, then plain json_object with the schema in the prompt. */
  private async structured<T extends z.ZodType>(schema: T, schemaName: string, messages: ChatMessage[], who: string): Promise<z.infer<T>> {
    const jsonSchema = z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
    delete jsonSchema.$schema;
    let r: { text: string; finish: string };
    try {
      r = await this.chat(messages, { type: "json_schema", json_schema: { name: schemaName, strict: true, schema: jsonSchema } });
    } catch (e) {
      if (!(e instanceof GroqError) || e.status !== 400) throw e;
      const sys = `${messages[0]!.content}\n\nReply with ONLY a JSON object matching this JSON Schema, no prose:\n${JSON.stringify(jsonSchema)}`;
      r = await this.chat([{ role: "system", content: sys }, ...messages.slice(1)], { type: "json_object" });
    }
    if (r.finish === "length") throw new Error(`${who} was cut off at the output limit`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(extractJson(r.text));
    } catch {
      throw new Error(`${who} did not return JSON`);
    }
    const out = schema.safeParse(parsed);
    if (!out.success) throw new Error(`${who} did not match the schema: ${out.error.issues[0]?.path.join(".")} ${out.error.issues[0]?.message}`);
    return out.data;
  }

  async draft(
    profile: AgentProfile,
    spec: ChainSpec,
    evidence: EvidencePack,
    research: ResearchBrief,
    now: Date,
    revision?: { previous: ForecastDraft; critique: string },
  ): Promise<ForecastDraft> {
    const messages: ChatMessage[] = [
      { role: "system", content: specialistSystem(profile) },
      { role: "user", content: draftPrompt(spec, evidence, research.text, now) },
    ];
    if (revision) {
      messages.push({ role: "assistant", content: renderDraft(revision.previous) });
      messages.push({ role: "user", content: revisionPrompt(revision.critique) });
    }
    return this.structured(ForecastDraft, "forecast_draft", messages, `forecast for ${profile.id}`);
  }

  async critique(spec: ChainSpec, evidence: EvidencePack, drafts: { agentId: string; draft: ForecastDraft }[]): Promise<Critique> {
    const messages: ChatMessage[] = [
      { role: "system", content: CRITIC_SYSTEM },
      {
        role: "user",
        content: critiquePrompt(
          spec,
          evidence,
          drafts.map((d) => ({ agentId: d.agentId, text: renderDraft(d.draft) })),
        ),
      },
    ];
    return this.structured(Critique, "critique", messages, "critique");
  }
}

export class GroqError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(`Groq ${status}: ${message}`);
  }
}

/** Models sometimes wrap JSON in fences or add a preface; take the outermost object. */
function extractJson(text: string): string {
  const t = text.trim();
  if (t.startsWith("{")) return t;
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  return a >= 0 && b > a ? t.slice(a, b + 1) : t;
}
