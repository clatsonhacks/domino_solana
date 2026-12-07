import * as z from "zod/v4";
import type { ChainSpec } from "@domino/core";
import type { EvidencePack } from "./evidence.js";
import type { AgentProfile } from "./profiles.js";

export const ForecastDraft = z.object({
  root: z.object({
    p: z.number().describe("P(root node happens), between 0.02 and 0.98"),
    reasoning: z.string(),
  }),
  links: z
    .array(
      z.object({
        nodeId: z.string().describe("exact id of a non-root node"),
        pGivenParent: z.number().describe("P(node | parent happened), between 0.02 and 0.98"),
        pGivenNotParent: z.number().describe("P(node | parent did not happen), between 0.02 and 0.98"),
        reasoning: z.string(),
      }),
    )
    .describe("one entry per non-root node"),
  summary: z.string().describe("two or three sentences: the story of the chain as you see it"),
  confidence: z.enum(["low", "medium", "high"]),
});
export type ForecastDraft = z.infer<typeof ForecastDraft>;

export const Critique = z.object({
  reviews: z.array(
    z.object({
      agentId: z.string(),
      verdict: z.enum(["sound", "revise"]),
      issues: z.array(
        z.object({
          nodeId: z.string().describe('node id, or "chain" for chain-level issues'),
          severity: z.enum(["minor", "major"]),
          comment: z.string(),
        }),
      ),
    }),
  ),
  overall: z.string().describe("one paragraph on where the agents agree, disagree and herd"),
});
export type Critique = z.infer<typeof Critique>;

export interface ResearchBrief {
  text: string;
  sources: { url: string; title?: string }[];
}

/** The LLM operations a forecasting round needs. Implemented by Claude; faked in tests. */
export interface ForecastModel {
  research(profile: AgentProfile, spec: ChainSpec, evidence: EvidencePack, now: Date): Promise<ResearchBrief>;
  draft(
    profile: AgentProfile,
    spec: ChainSpec,
    evidence: EvidencePack,
    research: ResearchBrief,
    now: Date,
    revision?: { previous: ForecastDraft; critique: string },
  ): Promise<ForecastDraft>;
  critique(spec: ChainSpec, evidence: EvidencePack, drafts: { agentId: string; draft: ForecastDraft }[]): Promise<Critique>;
}

export class ModelRefusalError extends Error {
  constructor(
    readonly agentId: string,
    readonly category: string | null,
  ) {
    super(`model declined for ${agentId}${category ? ` (${category})` : ""}`);
  }
}

export function renderDraft(d: ForecastDraft): string {
  return [
    `root p=${d.root.p.toFixed(3)}: ${d.root.reasoning}`,
    ...d.links.map(
      (l) => `${l.nodeId}: P|parent=${l.pGivenParent.toFixed(3)} P|¬parent=${l.pGivenNotParent.toFixed(3)}: ${l.reasoning}`,
    ),
    `summary (${d.confidence}): ${d.summary}`,
  ].join("\n");
}
