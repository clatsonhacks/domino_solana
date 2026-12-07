import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { ChainSpec } from "@domino/core";
import type { EvidencePack } from "./evidence.js";
import {
  Critique,
  ForecastDraft,
  ModelRefusalError,
  renderDraft,
  type ForecastModel,
  type ResearchBrief,
} from "./model.js";
import type { AgentProfile } from "./profiles.js";
import {
  CRITIC_SYSTEM,
  critiquePrompt,
  draftPrompt,
  researchPrompt,
  revisionPrompt,
  specialistSystem,
} from "./prompts.js";

type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeModelOptions {
  client?: Anthropic;
  /** Defaults to DOMINO_MODEL or claude-opus-5-5. */
  model?: string;
  /** Effort for forecasting and critique. Research runs one level lower. */
  effort?: Effort;
  /** Use Anthropic web search during research. */
  webSearch?: boolean;
  maxSearches?: number;
  /** Server-side refusal fallbacks ("default" routing). On by default. */
  fallbacks?: boolean;
}

const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const lowerEffort: Record<Effort, Effort> = { low: "low", medium: "low", high: "medium", xhigh: "high", max: "high" };

/**
 * Forecasting agents on the Claude Messages API. Each step is a code-controlled call
 * (research with web search, then a structured forecast), so the pipeline decides
 * when agents commit on Solana; the model never holds keys.
 */
export class ClaudeForecastModel implements ForecastModel {
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly effort: Effort;
  private readonly webSearch: boolean;
  private readonly maxSearches: number;
  private readonly fallbacks: boolean;

  constructor(opts: ClaudeModelOptions = {}) {
    this.client = opts.client ?? new Anthropic();
    this.model = opts.model ?? process.env.DOMINO_MODEL ?? "claude-opus-5-5";
    this.effort = opts.effort ?? "high";
    this.webSearch = opts.webSearch ?? true;
    this.maxSearches = opts.maxSearches ?? 6;
    this.fallbacks = opts.fallbacks ?? process.env.DOMINO_FALLBACKS !== "off";
  }

  private fallbackParams() {
    return this.fallbacks ? { betas: [FALLBACK_BETA], fallbacks: "default" as const } : {};
  }

  async research(profile: AgentProfile, spec: ChainSpec, evidence: EvidencePack, now: Date): Promise<ResearchBrief> {
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: researchPrompt(spec, evidence, now) }];
    const sources = new Map<string, string | undefined>();
    let text = "";
    let complete = false;
    // Server tools can pause a long turn; resume by sending the turn back unchanged.
    for (let i = 0; i < 4; i++) {
      const res = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: 16000,
        system: [{ type: "text", text: specialistSystem(profile), cache_control: { type: "ephemeral" } }],
        messages,
        tools: this.webSearch ? [{ type: "web_search_20260209", name: "web_search", max_uses: this.maxSearches }] : [],
        output_config: { effort: lowerEffort[this.effort] },
        ...this.fallbackParams(),
      });
      if (res.stop_reason === "refusal") throw new ModelRefusalError(profile.id, res.stop_details?.category ?? null);
      for (const block of res.content) {
        if (block.type === "text") text += block.text;
        if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
          for (const r of block.content) if (r.type === "web_search_result") sources.set(r.url, r.title);
        }
      }
      if (res.stop_reason === "max_tokens") {
        text += "\n\n[research brief truncated at the output limit]";
        complete = true;
        break;
      }
      if (res.stop_reason !== "pause_turn") {
        complete = true;
        break;
      }
      messages.push({ role: "assistant", content: res.content });
    }
    // Still paused after the resume budget: say so instead of passing a partial brief as complete.
    if (!complete) text += "\n\n[research stopped before finishing: search budget exhausted]";
    return { text: text.trim(), sources: [...sources].map(([url, title]) => ({ url, title })) };
  }

  async draft(
    profile: AgentProfile,
    spec: ChainSpec,
    evidence: EvidencePack,
    research: ResearchBrief,
    now: Date,
    revision?: { previous: ForecastDraft; critique: string },
  ): Promise<ForecastDraft> {
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: draftPrompt(spec, evidence, research.text, now) }];
    if (revision) {
      messages.push({ role: "assistant", content: renderDraft(revision.previous) });
      messages.push({ role: "user", content: revisionPrompt(revision.critique) });
    }
    const res = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 16000,
      system: [{ type: "text", text: specialistSystem(profile), cache_control: { type: "ephemeral" } }],
      messages,
      output_config: { effort: this.effort, format: betaZodOutputFormat(ForecastDraft) },
      ...this.fallbackParams(),
    });
    if (res.stop_reason === "refusal") throw new ModelRefusalError(profile.id, res.stop_details?.category ?? null);
    if (res.stop_reason === "max_tokens") throw new Error(`forecast for ${profile.id} was cut off at max_tokens`);
    if (!res.parsed_output) throw new Error(`forecast for ${profile.id} did not match the schema`);
    return res.parsed_output;
  }

  async critique(
    spec: ChainSpec,
    evidence: EvidencePack,
    drafts: { agentId: string; draft: ForecastDraft }[],
  ): Promise<Critique> {
    const res = await this.client.beta.messages.parse({
      model: this.model,
      max_tokens: 16000,
      system: [{ type: "text", text: CRITIC_SYSTEM, cache_control: { type: "ephemeral" } }],
      messages: [
        {
          role: "user",
          content: critiquePrompt(
            spec,
            evidence,
            drafts.map((d) => ({ agentId: d.agentId, text: renderDraft(d.draft) })),
          ),
        },
      ],
      output_config: { effort: this.effort, format: betaZodOutputFormat(Critique) },
      ...this.fallbackParams(),
    });
    if (res.stop_reason === "refusal") throw new ModelRefusalError("critic", res.stop_details?.category ?? null);
    if (res.stop_reason === "max_tokens") throw new Error("critique was cut off at max_tokens");
    if (!res.parsed_output) throw new Error("critique did not match the schema");
    return res.parsed_output;
  }
}
