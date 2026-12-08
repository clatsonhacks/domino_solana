"use client"

import { Suspense, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { toast } from "sonner"
import { useWallet } from "@solana/wallet-adapter-react"
import { useMarketDetails, apiPost, ApiError } from "@/lib/api"
import type { Category, MarketDetail } from "@/lib/types"
import { ASSETS, detectSettlement, draftLocal, feedName, FEEDS, MAX_EVENTS, nextHour, NEWS_REASON, PYTH_REASON, type DraftResult, type MarketSpec } from "@/lib/draft"
import { PageShell } from "@/components/page-shell"
import { cn } from "@/lib/utils"

const CATS: Category[] = ["crypto", "economy", "politics", "sports"]
const HOUR = 3_600_000

const EXAMPLES = ["SOL drops 1% in the next hour, then BTC follows", "Will the Fed hold rates on Dec 17?", "Gold up 0.5% by Friday, then USD/JPY down 0.3%"]

interface Draft {
  label: string
  kind: "pyth" | "news"
  feed: string
  rule: string
  /** "YYYY-MM-DDTHH:mm" in UTC (the value of a datetime-local input, read as UTC). */
  start: string
  end: string
  /** Index of the earlier event this one depends on; unset = the one just before. */
  after?: number
}

interface Msg {
  role: "user" | "agent"
  text: string
  local?: boolean
}

const toInput = (ms: number | string) => new Date(ms).toISOString().slice(0, 16)
const toIso = (v: string) => new Date(`${v}:00Z`).toISOString()
const ms = (v: string) => Date.parse(`${v}:00Z`)

const blank = (startMs: number): Draft => ({ label: "", kind: "pyth", feed: FEEDS[0], rule: "", start: toInput(startMs), end: toInput(startMs + HOUR) })
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9%.↑↓]+/g, " ").trim()
/** Windows that overlap settle on the same prices, so they count as the same window. */
const sameWindow = (a: Draft, startIso: string, endIso: string) => ms(a.start) < Date.parse(endIso) && Date.parse(startIso) < ms(a.end)

/** An event is a duplicate when an open market already settles the same thing over the same window. */
function findDuplicate(d: Draft, markets: MarketDetail[]) {
  if (!d.label.trim()) return undefined
  for (const m of markets) {
    if (m.status !== "open") continue
    for (const e of m.events) {
      if (!sameWindow(d, e.windowStart, e.windowEnd)) continue
      const sameSource =
        d.kind === "pyth" && e.settlement.kind === "pyth" ? e.settlement.feed === d.feed && norm(e.settlement.rule) === norm(d.rule || e.settlement.rule) : false
      if (sameSource || norm(e.label) === norm(d.label)) return { market: m, event: e }
    }
  }
  return undefined
}

const fromSpec = (spec: MarketSpec): Draft[] =>
  spec.events.map((e) => ({
    label: e.label,
    kind: e.settlement.kind,
    feed: e.settlement.kind === "pyth" ? e.settlement.feed : FEEDS[0],
    rule: e.settlement.rule,
    start: toInput(e.windowStart),
    end: toInput(e.windowEnd),
    after: e.after,
  }))

function toSpec(title: string, category: Category, events: Draft[]): MarketSpec {
  return {
    title,
    category,
    events: events.map((e, i) => ({
      label: e.label,
      after: i > 0 && e.after !== undefined && e.after < i ? e.after : undefined,
      windowStart: toIso(e.start),
      windowEnd: toIso(e.end),
      settlement: e.kind === "pyth" ? { kind: "pyth", feed: e.feed, rule: e.rule } : { kind: "news", rule: e.rule },
    })),
  }
}

/** Asks the drafting agent; falls back to the in-browser drafter when the API can't be reached. */
async function draft(text: string, current: MarketSpec | null): Promise<DraftResult & { local: boolean }> {
  try {
    const r = await apiPost<DraftResult>("/api/markets/draft", { text, current: current ?? undefined })
    if (!r?.spec?.events?.length) throw new ApiError("empty draft", 0)
    return { ...r, local: false }
  } catch (e) {
    // offline, or an API that doesn't draft yet: draft here instead
    if (e instanceof ApiError && (e.status === 0 || e.status === 404 || e.status === 405 || e.status === 501)) return { ...draftLocal(text, current), local: true }
    throw e
  }
}

export default function CreatePage() {
  return (
    <Suspense fallback={null}>
      <Create />
    </Suspense>
  )
}

function Create() {
  const about = useSearchParams().get("about") ?? ""
  const details = useMarketDetails()
  const markets = details.data?.data ?? []
  const [title, setTitle] = useState("")
  const [category, setCategory] = useState<Category>("crypto")
  const [events, setEvents] = useState<Draft[]>(() => [blank(nextHour().getTime())])
  const [liquidity, setLiquidity] = useState(250)
  const [busy, setBusy] = useState(false)
  /** One thing at a time: describe it to the agent, then review the drafted form, then it is proposed. */
  const [step, setStep] = useState<"chat" | "review" | "done">("chat")
  const [proposed, setProposed] = useState<string | null>(null)

  const [msgs, setMsgs] = useState<Msg[]>([])
  const [prompt, setPrompt] = useState("")
  const [drafting, setDrafting] = useState(false)
  const log = useRef<HTMLDivElement>(null)
  const asked = useRef("")

  const set = (i: number, patch: Partial<Draft>) => setEvents((es) => es.map((e, j) => (j === i ? { ...e, ...patch } : e)))
  const hasDraft = events.some((e) => e.label.trim())

  /** New text for an event: settlement follows it (a Pyth feed for a price move on one, else the news oracle). */
  const relabel = (i: number, text: string) => {
    const s = detectSettlement(text)
    set(i, { label: text, kind: s.kind, feed: s.kind === "pyth" ? s.feed : FEEDS[0], rule: text.trim() ? s.rule : "" })
  }

  async function ask(text: string) {
    const t = text.trim()
    if (!t || drafting) return
    setMsgs((m) => [...m, { role: "user", text: t }])
    setPrompt("")
    setDrafting(true)
    try {
      const r = await draft(t, hasDraft ? toSpec(title, category, events) : null)
      setTitle(r.spec.title)
      setCategory(r.spec.category)
      setEvents(fromSpec(r.spec))
      setMsgs((m) => [...m, { role: "agent", text: r.reply, local: r.local }])
      setStep("review")
    } catch (e) {
      setMsgs((m) => [...m, { role: "agent", text: `I couldn't draft that: ${(e as Error).message}. Try again, or fill in the form yourself.` }])
    } finally {
      setDrafting(false)
    }
  }

  // /create?about=… (from the agent chat) drafts straight away
  useEffect(() => {
    if (about && asked.current !== about) {
      asked.current = about
      ask(about)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [about])

  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight, behavior: "smooth" })
  }, [msgs.length, drafting])

  const problems = useMemo(() => {
    const out: Record<number, string> = {}
    events.forEach((e, i) => {
      if (!(ms(e.end) > ms(e.start))) out[i] = "The window must end after it starts."
      else if (i > 0 && ms(e.start) < ms(events[i - 1].start)) out[i] = "Events go in time order: this one starts before the one above."
      const twin = events.findIndex((o, j) => j < i && norm(o.label) === norm(e.label) && o.start === e.start && o.end === e.end)
      if (e.label && twin >= 0) out[i] = `Same event as #${twin + 1}.`
      const dup = findDuplicate(e, markets)
      if (dup) out[i] = `Already on chain: “${dup.event.label}” in ${dup.market.title}, an overlapping window. Pick another window to open a new one.`
    })
    return out
  }, [events, markets])

  const { publicKey: wallet } = useWallet()
  const ready = title.trim() && events.every((e) => e.label.trim() && e.rule.trim()) && Object.keys(problems).length === 0

  async function submit() {
    if (!ready) return
    setBusy(true)
    try {
      await apiPost("/api/markets/propose", { ...toSpec(title, category, events), liquidity, creator: wallet?.toBase58() })
      setProposed(title)
      setStep("done")
      toast.success("Market proposed. The AI forecasters price it first, then it opens.")
    } catch (e) {
      if (e instanceof ApiError && e.status === 0) toast.error("Can't reach the markets right now. Your draft is kept on this page; try again in a minute.")
      else toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const input = "w-full min-w-0 rounded-lg border-2 border-border bg-secondary/30 px-3 py-2.5 font-mono text-[13px] placeholder:text-muted-foreground focus:border-accent focus:outline-none"
  const label = "mb-1.5 block font-mono text-[12px] uppercase tracking-widest text-muted-foreground"
  const lastReply = [...msgs].reverse().find((m) => m.role === "agent")

  const steps = [
    { id: "chat", label: "Describe" },
    { id: "review", label: "Review & approve" },
    { id: "done", label: "Proposed" },
  ] as const
  const at = steps.findIndex((x) => x.id === step)

  return (
    <PageShell kicker="Create / one event, or a chain of up to 6" title="OPEN A MARKET">
      <ol className="mb-10 flex flex-wrap items-center gap-3 font-mono text-[13px] uppercase tracking-widest">
        {steps.map((x, i) => (
          <li key={x.id} className="flex items-center gap-3">
            {i > 0 && <span className={cn("h-px w-8 md:w-14", i <= at ? "bg-accent" : "bg-border")} />}
            <span className={cn("flex items-center gap-2", i === at ? "text-accent" : i < at ? "text-foreground" : "text-muted-foreground")}>
              <span className={cn("flex h-7 w-7 items-center justify-center rounded-full border-2 text-[13px]", i === at ? "border-accent bg-accent text-white" : i < at ? "border-accent text-accent" : "border-border")}>
                {i < at ? "✓" : i + 1}
              </span>
              {x.label}
            </span>
          </li>
        ))}
      </ol>

      {step === "chat" && (
        <div className="mx-auto max-w-3xl space-y-4">
          {/* Agent drafting */}
          <section className="rounded-2xl border border-border bg-card/40">
            <div className="border-b border-border px-4 py-3">
              <h2 className="font-mono text-[12px] uppercase tracking-widest text-accent">Describe the market you want</h2>
              <p className="mt-1 font-mono text-[12px] leading-relaxed text-muted-foreground">
                One event, or several joined with “then”. The agent drafts the market, then shows it to you as a form to check and approve.
              </p>
            </div>
            {(msgs.length > 0 || drafting) && (
              <div ref={log} className="max-h-[28rem] space-y-4 overflow-y-auto px-4 py-4">
                {msgs.map((m, i) => (
                  <div key={i} className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}>
                    <div className={cn("max-w-full", m.role === "user" && "border border-border/80 bg-secondary/60 px-3 py-2")}>
                      {m.role === "agent" && (
                        <div className="mb-1.5 flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.3em] text-accent">
                          Agent
                          {m.local && <span className="tracking-widest text-muted-foreground">· drafted in your browser</span>}
                        </div>
                      )}
                      <p className="whitespace-pre-wrap break-words font-mono text-[14px] leading-relaxed text-foreground/90">{m.text}</p>
                    </div>
                  </div>
                ))}
                {drafting && <div className="animate-pulse font-mono text-[12px] uppercase tracking-widest text-muted-foreground">Drafting…</div>}
              </div>
            )}
            <div className="border-t border-border p-3">
              {!hasDraft && (
                <div className="mb-3 flex flex-wrap gap-2">
                  {EXAMPLES.map((s) => (
                    <button key={s} onClick={() => ask(s)} className="rounded-full border border-border/70 px-3 py-1.5 text-left font-mono text-[13px] text-foreground/75 hover:border-accent hover:text-accent">
                      {s}
                    </button>
                  ))}
                </div>
              )}
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  ask(prompt)
                }}
                className="flex overflow-hidden rounded-xl border-2 border-border bg-secondary/40 focus-within:border-accent"
              >
                <input
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder={hasDraft ? "Change it: “make the second window 2 hours”, “add ETH after BTC”" : "e.g. SOL drops 1% in the next hour, then BTC follows"}
                  autoFocus
                  className="min-w-0 flex-1 bg-transparent px-4 py-4 font-mono text-[14px] placeholder:text-muted-foreground focus:outline-none"
                />
                <button disabled={drafting || !prompt.trim()} className="m-1.5 rounded-lg bg-accent px-5 font-mono text-[13px] uppercase tracking-widest text-white disabled:opacity-50">
                  {hasDraft ? "Redraft" : "Draft"}
                </button>
              </form>
            </div>
          </section>

          <div className="flex flex-wrap items-center justify-between gap-3 font-mono text-[13px]">
            <button onClick={() => setStep("review")} className="text-muted-foreground underline-offset-4 hover:text-accent hover:underline">
              {hasDraft ? "Back to the drafted form →" : "Skip the agent and fill in the form yourself →"}
            </button>
          </div>
        </div>
      )}

      {step === "review" && (
        <div className="grid grid-cols-1 gap-12 xl:grid-cols-[minmax(0,1fr)_22rem]">
          <div className="min-w-0 space-y-8">
            {lastReply && (
              <div className="rounded-xl border border-accent/40 bg-accent/5 p-4">
                <div className="mb-1.5 font-mono text-[12px] uppercase tracking-[0.3em] text-accent">The agent drafted this</div>
                <p className="whitespace-pre-wrap font-mono text-[13px] leading-relaxed text-foreground/90">{lastReply.text}</p>
              </div>
            )}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-[minmax(0,1fr)_12rem]">
              <div className="min-w-0">
                <span className={label}>Title</span>
                <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Crypto selloff, then gold" className={input} />
              </div>
              <div>
                <span className={label}>Category</span>
                <select value={category} onChange={(e) => setCategory(e.target.value as Category)} className={cn(input, "bg-background")}>
                  {CATS.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </div>
            </div>
  
            <p className="font-mono text-[12px] leading-relaxed text-muted-foreground">
              {events.length === 1
                ? "A single event: people bet on whether it happens. Add more to make a chain."
                : `A chain of ${events.length} events: each one depends on an earlier one (the one before, unless you pick another), so the odds move as earlier events settle. One event can drive several.`}
            </p>
  
            <ol className="space-y-3">
              {events.map((e, i) => (
                <li key={i}>
                  {i > 0 && <div className="ml-5 h-4 border-l border-accent/50" />}
                  <div className={cn("border p-4", problems[i] ? "border-red-400/60" : "border-border/70")}>
                    <div className="mb-3 flex items-center justify-between gap-2 font-mono text-[12px] uppercase tracking-widest">
                      <span className="text-accent">
                        Event {i + 1}
                        {i > 0 && (
                          <span className="text-muted-foreground">
                            {" · depends on "}
                            <select
                              value={e.after ?? i - 1}
                              onChange={(x) => set(i, { after: Number(x.target.value) })}
                              className="rounded border border-border bg-secondary/60 px-1.5 py-0.5 font-mono text-[12px] uppercase text-foreground outline-none focus:border-accent"
                              title="One event can drive several: pick the earlier event this one follows"
                            >
                              {events.slice(0, i).map((p, j) => (
                                <option key={j} value={j}>
                                  Event {j + 1}
                                  {p.label.trim() ? `: ${p.label.trim().slice(0, 28)}` : ""}
                                </option>
                              ))}
                            </select>
                          </span>
                        )}
                      </span>
                      {events.length > 1 && (
                        <button
                          onClick={() =>
                            setEvents((es) =>
                              es
                                .filter((_, j) => j !== i)
                                .map((x) => (x.after === undefined || x.after < i ? x : { ...x, after: x.after === i ? undefined : x.after - 1 })),
                            )
                          } className="text-muted-foreground hover:text-red-300">
                          Remove
                        </button>
                      )}
                    </div>
                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="min-w-0">
                        <span className={label}>What happens</span>
                        <input value={e.label} onChange={(x) => relabel(i, x.target.value)} placeholder="SOL ↓ 1% · Fed holds rates" className={input} />
                      </div>
                      <div className="min-w-0">
                        <span className={label}>Settled by (detected)</span>
                        <div className="truncate border border-border px-3 py-2 font-mono text-xs text-accent">
                          {!e.label.trim() ? <span className="text-muted-foreground">Write what happens first</span> : e.kind === "pyth" ? `Pyth price feed · ${feedName(e.feed)}` : "News oracle"}
                        </div>
                      </div>
                      <div className="min-w-0 md:col-span-2">
                        <span className={label}>Rule</span>
                        <input
                          value={e.rule}
                          onChange={(x) => set(i, { rule: x.target.value })}
                          placeholder={e.kind === "pyth" ? "SOL/USD at window end ≤ 99% of window start" : "Official sources confirm it within the window"}
                          className={input}
                        />
                      </div>
                      <div className="min-w-0">
                        <span className={label}>Window opens (UTC)</span>
                        <input type="datetime-local" value={e.start} onChange={(x) => set(i, { start: x.target.value })} className={input} />
                      </div>
                      <div className="min-w-0">
                        <span className={label}>Window closes (UTC)</span>
                        <input type="datetime-local" value={e.end} onChange={(x) => set(i, { end: x.target.value })} className={input} />
                      </div>
                    </div>
                    <p className="mt-3 flex gap-2 font-mono text-[12px] leading-relaxed text-muted-foreground">
                      <span className="shrink-0 text-accent">{e.kind === "pyth" ? `Pyth · ${feedName(e.feed)}` : "News oracle"}</span>
                      <span>
                        {e.kind === "pyth"
                          ? PYTH_REASON
                          : ASSETS.some((a) => a.re.test(e.label))
                            ? "You picked the news oracle, so it checks official sources (this one also has a Pyth feed)"
                            : NEWS_REASON}
                        .
                      </span>
                    </p>
                    {problems[i] && <p className="mt-2 font-mono text-[12px] text-red-300">{problems[i]}</p>}
                  </div>
                </li>
              ))}
            </ol>
            {events.length < MAX_EVENTS && (
              <button
                onClick={() => setEvents((es) => [...es, blank(ms(es[es.length - 1].end))])}
                className="border border-dashed border-border px-4 py-2 font-mono text-[12px] uppercase tracking-widest text-muted-foreground hover:border-accent hover:text-accent"
              >
                + Add event{events.length === 1 ? " (make it a chain)" : ""}
              </button>
            )}
            <button onClick={() => setStep("chat")} className="rounded-full border border-border px-4 py-2 font-mono text-[13px] uppercase tracking-widest text-foreground/80 hover:border-accent hover:text-accent">
              ← Change it with the agent
            </button>
          </div>

        <aside className="h-fit space-y-6 rounded-2xl border border-border p-5 xl:sticky xl:top-24">
            <div>
              <span className={label}>Liquidity (USDC)</span>
              <input type="number" min={50} step={50} value={liquidity} onChange={(e) => setLiquidity(Math.max(50, Number(e.target.value)))} className={input} />
              <p className="mt-2 font-mono text-[12px] leading-relaxed text-muted-foreground">
                Money that backs the prices. More liquidity means one trade moves the odds less. Most of it comes back when the market settles.
              </p>
            </div>
            <ul className="space-y-2 font-mono text-[12px] leading-relaxed text-muted-foreground">
              <li>· One event works on its own. In a chain, each event depends on the one before it.</li>
              <li>· Prices (SOL, BTC, ETH, gold, USD/JPY, dollar index, US 2Y yield) settle on Pyth. Everything else goes to the news oracle.</li>
              <li>· The same event over the same window can only exist once; use another window to open a new market in its series.</li>
              <li>· The AI forecasters price it first, then it opens on Solana.</li>
            </ul>
            <div className="border border-accent/40 bg-accent/5 p-3 font-mono text-[12px] leading-relaxed text-muted-foreground">
              <span className="text-accent">You earn from it.</span> 40% of every trading fee goes to the market&apos;s owners: {wallet ? <>your wallet <span className="text-foreground">{wallet.toBase58().slice(0, 4)}…{wallet.toBase58().slice(-4)}</span></> : "the wallet you connect"} owns the chain (60% of that), and each event&apos;s first creator shares the rest. Claim it on your portfolio once it settles.
            </div>
            <button
              onClick={submit}
              disabled={!ready || busy}
              className="w-full rounded-full bg-accent py-3.5 font-mono text-[13px] font-semibold uppercase tracking-widest text-white disabled:opacity-50"
            >
              {busy ? "Sending…" : "Approve & propose market"}
            </button>
            <Link href="/markets" className="block text-center font-mono text-[12px] uppercase tracking-widest text-muted-foreground hover:text-accent">
              ← Back to markets
            </Link>
          </aside>
        </div>
      )}

      {step === "done" && (
        <div className="mx-auto max-w-2xl rounded-2xl border border-accent/50 bg-accent/5 p-8 text-center">
          <div className="font-display text-4xl">Proposed</div>
          <p className="mt-3 font-mono text-[14px] leading-relaxed text-foreground/85">
            “{proposed}” is with the AI forecasters. They seal their forecasts on chain, then the market opens at their consensus. It shows on the Markets page as “Awaiting forecasts” until then.
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Link href="/markets" className="rounded-full bg-accent px-5 py-2.5 font-mono text-[13px] uppercase tracking-widest text-white">
              See markets
            </Link>
            <button
              onClick={() => {
                setMsgs([])
                setTitle("")
                setEvents([blank(nextHour().getTime())])
                setStep("chat")
              }}
              className="rounded-full border border-border px-5 py-2.5 font-mono text-[13px] uppercase tracking-widest hover:border-accent hover:text-accent"
            >
              Create another
            </button>
          </div>
        </div>
      )}
    </PageShell>
  )
}
