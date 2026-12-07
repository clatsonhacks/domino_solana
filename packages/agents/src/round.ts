import { validateForecast, type ChainForecast, type ChainSpec } from "@domino/core";
import { baselineForecast, type EvidencePack } from "./evidence.js";
import { disagreement, poolForecasts, type PoolOptions } from "./consensus.js";
import { ModelRefusalError, type Critique, type ForecastDraft, type ForecastModel, type ResearchBrief } from "./model.js";
import { SPECIALISTS, type AgentProfile } from "./profiles.js";

const PMIN = 0.02;
const PMAX = 0.98;
const clampP = (p: number) => (Number.isFinite(p) ? Math.min(PMAX, Math.max(PMIN, p)) : 0.5);
const short = (s: string, n = 400) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface AgentTranscript {
  agentId: string;
  research?: ResearchBrief;
  initial?: ForecastDraft;
  review?: Critique["reviews"][number];
  final?: ForecastDraft;
  forecast?: ChainForecast;
  /** Parameters the agent changed after the critique: nodeId -> [before, after] for each probability. */
  revisions: { nodeId: string; field: "p" | "pGivenParent" | "pGivenNotParent"; before: number; after: number }[];
  abstained?: string;
}

export interface RoundResult {
  chainId: string;
  startedAt: string;
  finishedAt: string;
  evidence: EvidencePack;
  baseline: ChainForecast;
  agents: AgentTranscript[];
  critique?: Critique;
  consensus?: ChainForecast;
  disagreement?: Record<string, number>;
}

/** Turn a model draft into a complete, clamped chain forecast for the spec. */
export function draftToForecast(spec: ChainSpec, agentId: string, d: ForecastDraft, fallback: ChainForecast): ChainForecast {
  const root = spec.nodes.find((n) => n.parent === null)!;
  const byId = new Map(d.links.map((l) => [l.nodeId, l]));
  const links: ChainForecast["links"] = {};
  const rationale: Record<string, string> = { [root.id]: short(d.root.reasoning) };
  for (const n of spec.nodes) {
    if (n.parent === null) continue;
    const l = byId.get(n.id);
    // A node the model skipped falls back to the baseline: no claimed edge on it.
    links[n.id] = l
      ? { pGivenParent: clampP(l.pGivenParent), pGivenNotParent: clampP(l.pGivenNotParent) }
      : { ...fallback.links[n.id]! };
    rationale[n.id] = l ? short(l.reasoning) : "not forecast; baseline used";
  }
  rationale.summary = short(d.summary, 600);
  const f: ChainForecast = { chainId: spec.id, agentId, root: { p: clampP(d.root.p) }, links, rationale };
  const errs = validateForecast(spec, f);
  if (errs.length) throw new Error(`invalid forecast from ${agentId}: ${errs.join("; ")}`);
  return f;
}

function diff(spec: ChainSpec, a: ChainForecast, b: ChainForecast): AgentTranscript["revisions"] {
  const out: AgentTranscript["revisions"] = [];
  const root = spec.nodes.find((n) => n.parent === null)!;
  if (Math.abs(a.root.p - b.root.p) > 1e-9) out.push({ nodeId: root.id, field: "p", before: a.root.p, after: b.root.p });
  for (const [id, l] of Object.entries(a.links)) {
    const m = b.links[id]!;
    for (const field of ["pGivenParent", "pGivenNotParent"] as const) {
      if (Math.abs(l[field] - m[field]) > 1e-9) out.push({ nodeId: id, field, before: l[field], after: m[field] });
    }
  }
  return out;
}

function reviewText(review: Critique["reviews"][number] | undefined, overall: string): string {
  if (!review || review.issues.length === 0) return `No specific issues. Overall: ${overall}`;
  return [...review.issues.map((i) => `- [${i.severity}] ${i.nodeId}: ${i.comment}`), `Overall: ${overall}`].join("\n");
}

export interface RoundOptions {
  profiles?: AgentProfile[];
  /** Skip web research (faster, cheaper; agents use the evidence pack only). */
  skipResearch?: boolean;
  /** Skip the critique and revision step. */
  skipDebate?: boolean;
  pool?: PoolOptions;
  now?: Date;
  onEvent?: (e: { agentId: string; stage: "research" | "draft" | "critique" | "revise" | "done" | "abstain"; detail?: string }) => void;
}

/**
 * One forecasting round for a chain:
 * research (parallel) -> draft (parallel) -> critic reviews all drafts -> agents revise -> final forecasts.
 * Agents that fail or are declined abstain; the round still completes with the rest.
 */
export async function runRound(spec: ChainSpec, evidence: EvidencePack, model: ForecastModel, opts: RoundOptions = {}): Promise<RoundResult> {
  const startedAt = new Date().toISOString();
  const now = opts.now ?? new Date();
  const profiles = opts.profiles ?? SPECIALISTS;
  const baseline = baselineForecast(spec, evidence);
  const emit = opts.onEvent ?? (() => {});
  const transcripts = new Map<string, AgentTranscript>(profiles.map((p) => [p.id, { agentId: p.id, revisions: [] }]));

  const abstain = (id: string, err: unknown) => {
    const t = transcripts.get(id)!;
    t.abstained = err instanceof ModelRefusalError ? err.message : err instanceof Error ? err.message : String(err);
    emit({ agentId: id, stage: "abstain", detail: t.abstained });
  };

  await Promise.all(
    profiles.map(async (p) => {
      const t = transcripts.get(p.id)!;
      try {
        emit({ agentId: p.id, stage: "research" });
        t.research = opts.skipResearch ? { text: "", sources: [] } : await model.research(p, spec, evidence, now);
        emit({ agentId: p.id, stage: "draft" });
        t.initial = await model.draft(p, spec, evidence, t.research, now);
        t.forecast = draftToForecast(spec, p.id, t.initial, baseline);
      } catch (err) {
        abstain(p.id, err);
      }
    }),
  );

  const drafted = profiles.filter((p) => transcripts.get(p.id)!.initial && !transcripts.get(p.id)!.abstained);
  let critique: Critique | undefined;
  if (!opts.skipDebate && drafted.length > 0) {
    try {
      emit({ agentId: "critic", stage: "critique" });
      critique = await model.critique(
        spec,
        evidence,
        drafted.map((p) => ({ agentId: p.id, draft: transcripts.get(p.id)!.initial! })),
      );
    } catch (err) {
      emit({ agentId: "critic", stage: "abstain", detail: err instanceof Error ? err.message : String(err) });
    }
  }

  if (critique) {
    await Promise.all(
      drafted.map(async (p) => {
        const t = transcripts.get(p.id)!;
        t.review = critique!.reviews.find((r) => r.agentId === p.id);
        if (!t.review || t.review.verdict === "sound") {
          t.final = t.initial;
          return;
        }
        try {
          emit({ agentId: p.id, stage: "revise" });
          t.final = await model.draft(p, spec, evidence, t.research!, now, {
            previous: t.initial!,
            critique: reviewText(t.review, critique!.overall),
          });
          const revised = draftToForecast(spec, p.id, t.final, baseline);
          t.revisions = diff(spec, t.forecast!, revised);
          t.forecast = revised;
        } catch {
          // Keep the pre-critique forecast if revision fails.
          t.final = t.initial;
        }
      }),
    );
  } else {
    for (const p of drafted) transcripts.get(p.id)!.final = transcripts.get(p.id)!.initial;
  }

  const finals = [...transcripts.values()].filter((t) => t.forecast && !t.abstained).map((t) => t.forecast!);
  for (const t of transcripts.values()) if (t.forecast && !t.abstained) emit({ agentId: t.agentId, stage: "done" });

  return {
    chainId: spec.id,
    startedAt,
    finishedAt: new Date().toISOString(),
    evidence,
    baseline,
    agents: [...transcripts.values()],
    critique,
    consensus: finals.length ? poolForecasts(spec, finals, opts.pool) : undefined,
    disagreement: finals.length > 1 ? disagreement(spec, finals) : undefined,
  };
}
