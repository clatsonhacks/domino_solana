import type { Capture, NewsQuestion } from "./types.js";

/**
 * READERS. A reader is a model behind a narrow port: it is shown the question and the captured
 * texts and returns claims with exact quotations. It never decides; code does.
 * Two readers must be INDEPENDENT: different model families, so one model's blind spot is not
 * counted twice.
 */
export interface ReaderModel {
  id: string;
  /** The model family, for the independence check. */
  family: string;
  model: string;
  read(prompt: string): Promise<unknown>;
}

export function assertIndependentReaders(rs: readonly ReaderModel[]): void {
  if (rs.length < 2) throw new Error("the oracle needs at least two readers");
  if (new Set(rs.map((r) => r.family)).size !== rs.length) throw new Error("the readers must be different model families");
}

export const PROMPT_VERSION = "domino-reader/1";

export function buildReaderPrompt(q: NewsQuestion, caps: readonly Capture[], now: Date): string {
  const docs = caps
    .map((c) => `<capture id="${c.id}" source="${c.sourceId}" published="${c.publishedAt}">\n${c.title}\n${c.text.slice(0, 2500)}\n</capture>`)
    .join("\n\n");
  return `You extract evidence for a prediction-market question. You do NOT decide the answer.

QUESTION: ${q.question}
YES MEANS: ${q.yesIf}
EVENT WINDOW: ${q.window.start} to ${q.window.end} (UTC). Now: ${now.toISOString()}.

For each capture below that states, in its own words, that the event HAPPENED inside the window, return a claim with answer "YES".
Only if a capture states explicitly that the event did NOT happen (and the window has closed), return answer "NO".
Plans, threats, proposals, expectations and opinions are not events: you may return them, but code will not count them.

Every claim must carry "quote": ONE sentence copied EXACTLY, character for character, from that capture (no ellipsis, no paraphrase, 20-400 characters). The quote must itself say what happened.
Return JSON only: {"claims":[{"captureId":"<id>","answer":"YES"|"NO","quote":"<exact sentence>"}],"notes":"<one line>"}. Return {"claims":[]} if nothing qualifies.

${docs}`;
}

/** A Groq-hosted reader (OpenAI-compatible chat API, JSON output). */
export function groqReader(opts: { id: string; model: string; family: string; apiKey?: string; baseUrl?: string }): ReaderModel {
  const key = opts.apiKey ?? process.env.GROQ_API_KEY;
  const base = opts.baseUrl ?? "https://api.groq.com/openai/v1";
  return {
    id: opts.id,
    family: opts.family,
    model: opts.model,
    async read(prompt: string) {
      if (!key) throw new Error("set GROQ_API_KEY");
      for (let attempt = 0; ; attempt++) {
        const r = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: opts.model,
            temperature: 0,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: "You copy exact sentences from documents and return strict JSON. You never invent text." },
              { role: "user", content: prompt },
            ],
          }),
          signal: AbortSignal.timeout(90_000),
        });
        if (r.status === 429 && attempt < 3) {
          const wait = Number(r.headers.get("retry-after") ?? "5");
          await new Promise((res) => setTimeout(res, Math.min(30, Math.max(1, wait)) * 1000));
          continue;
        }
        if (!r.ok) throw new Error(`${opts.model}: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
        const body = (await r.json()) as { choices: { message: { content: string } }[] };
        const content = body.choices[0]?.message.content ?? "";
        try {
          return JSON.parse(content.replace(/^[\s\S]*?(\{[\s\S]*\})[\s\S]*$/, "$1"));
        } catch {
          return { unparsable: content.slice(0, 2000) };
        }
      }
    },
  };
}

/** The default pair: two model families. */
export function defaultReaders(apiKey?: string): ReaderModel[] {
  return [
    groqReader({ id: "reader-a", model: process.env.ORACLE_READER_A ?? "openai/gpt-oss-120b", family: "gpt-oss", apiKey }),
    groqReader({ id: "reader-b", model: process.env.ORACLE_READER_B ?? "qwen/qwen3.8-27b", family: "qwen", apiKey }),
  ];
}
