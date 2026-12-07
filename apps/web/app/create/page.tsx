"use client"

import { Suspense, useMemo, useState } from "react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { toast } from "sonner"
import { useMarketDetails, apiPost, ApiError } from "@/lib/api"
import type { Category, MarketDetail } from "@/lib/types"
import { PageShell } from "@/components/page-shell"
import { cn } from "@/lib/utils"

const FEEDS = ["Crypto.SOL/USD", "Crypto.BTC/USD", "Crypto.ETH/USD", "Metal.XAU/USD", "FX.USD/JPY", "FX.USDXY", "Rates.US2Y"]
const CATS: Category[] = ["crypto", "economy", "politics", "sports"]

interface Draft {
  label: string
  kind: "pyth" | "news"
  feed: string
  rule: string
  start: string
  end: string
}

/** datetime-local value (local time) for the start of the UTC hour, n hours from now. */
function at(hours: number) {
  const d = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 + hours * 3_600_000)
  const z = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}`
}

const blank = (i: number): Draft => ({ label: "", kind: "pyth", feed: FEEDS[i % FEEDS.length], rule: "", start: at(i + 1), end: at(i + 2) })
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9%.↑↓]+/g, " ").trim()
/** Windows that overlap settle on the same prices, so they count as the same window. */
const sameWindow = (a: Draft, startIso: string, endIso: string) =>
  new Date(a.start).getTime() < new Date(endIso).getTime() && new Date(startIso).getTime() < new Date(a.end).getTime()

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
  const [title, setTitle] = useState(about ? `${about}: what drives it` : "")
  const [category, setCategory] = useState<Category>("crypto")
  const [events, setEvents] = useState<Draft[]>([blank(0), blank(1)])
  const [liquidity, setLiquidity] = useState(250)
  const [busy, setBusy] = useState(false)

  const set = (i: number, patch: Partial<Draft>) => setEvents((es) => es.map((e, j) => (j === i ? { ...e, ...patch } : e)))

  const problems = useMemo(() => {
    const out: Record<number, string> = {}
    events.forEach((e, i) => {
      if (new Date(e.end) <= new Date(e.start)) out[i] = "The window must end after it starts."
      else if (i > 0 && new Date(e.start) < new Date(events[i - 1].start)) out[i] = "Events go in time order: this one starts before the one above."
      const twin = events.findIndex((o, j) => j < i && norm(o.label) === norm(e.label) && o.start === e.start && o.end === e.end)
      if (e.label && twin >= 0) out[i] = `Same event as #${twin + 1}.`
      const dup = findDuplicate(e, markets)
      if (dup) out[i] = `Already on chain: “${dup.event.label}” in ${dup.market.title}, an overlapping window.`
    })
    return out
  }, [events, markets])

  const ready = title.trim() && events.every((e) => e.label.trim() && e.rule.trim()) && Object.keys(problems).length === 0

  async function submit() {
    if (!ready) return
    setBusy(true)
    try {
      await apiPost("/api/markets/propose", {
        title,
        category,
        liquidity,
        events: events.map((e) => ({
          label: e.label,
          windowStart: new Date(e.start).toISOString(),
          windowEnd: new Date(e.end).toISOString(),
          settlement: e.kind === "pyth" ? { kind: "pyth", feed: e.feed, rule: e.rule } : { kind: "news", rule: e.rule },
        })),
      })
      toast.success("Market proposed. The AI forecasters price it first, then it opens.")
    } catch (e) {
      if (e instanceof ApiError && e.status === 0) toast.error("Can't reach the markets right now. Your draft is kept on this page; try again in a minute.")
      else toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const input = "w-full border border-border bg-transparent px-3 py-2 font-mono text-xs placeholder:text-muted-foreground/60 focus:border-accent focus:outline-none"
  const label = "mb-1.5 block font-mono text-[9px] uppercase tracking-widest text-muted-foreground"

  return (
    <PageShell kicker="Create / a chain of 2 to 6 events" title="OPEN A MARKET">
      <div className="grid gap-12 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="space-y-8">
          <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_12rem]">
            <div>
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

          <ol className="space-y-3">
            {events.map((e, i) => (
              <li key={i}>
                {i > 0 && <div className="ml-5 h-4 border-l border-accent/50" />}
                <div className={cn("border p-4", problems[i] ? "border-red-400/60" : "border-border/70")}>
                  <div className="mb-3 flex items-center justify-between font-mono text-[10px] uppercase tracking-widest">
                    <span className="text-accent">Event {i + 1}{i > 0 && <span className="text-muted-foreground"> · depends on event {i}</span>}</span>
                    {events.length > 2 && (
                      <button onClick={() => setEvents((es) => es.filter((_, j) => j !== i))} className="text-muted-foreground hover:text-red-300">
                        Remove
                      </button>
                    )}
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    <div>
                      <span className={label}>What happens</span>
                      <input value={e.label} onChange={(x) => set(i, { label: x.target.value })} placeholder="SOL ↓ 1%" className={input} />
                    </div>
                    <div>
                      <span className={label}>Settled by</span>
                      <div className="grid grid-cols-2 border border-border font-mono text-[10px] uppercase tracking-widest">
                        {(["pyth", "news"] as const).map((k) => (
                          <button key={k} onClick={() => set(i, { kind: k })} className={cn("py-2", e.kind === k ? "bg-accent text-accent-foreground" : "text-muted-foreground")}>
                            {k === "pyth" ? "Pyth price" : "News oracle"}
                          </button>
                        ))}
                      </div>
                    </div>
                    {e.kind === "pyth" && (
                      <div>
                        <span className={label}>Price feed</span>
                        <select value={e.feed} onChange={(x) => set(i, { feed: x.target.value })} className={cn(input, "bg-background")}>
                          {FEEDS.map((f) => (
                            <option key={f}>{f}</option>
                          ))}
                        </select>
                      </div>
                    )}
                    <div className={e.kind === "pyth" ? "" : "md:col-span-2"}>
                      <span className={label}>Rule</span>
                      <input
                        value={e.rule}
                        onChange={(x) => set(i, { rule: x.target.value })}
                        placeholder={e.kind === "pyth" ? "Price at window end ≤ 99% of window start" : "Official source confirms it"}
                        className={input}
                      />
                    </div>
                    <div>
                      <span className={label}>Window opens</span>
                      <input type="datetime-local" value={e.start} onChange={(x) => set(i, { start: x.target.value })} className={input} />
                    </div>
                    <div>
                      <span className={label}>Window closes</span>
                      <input type="datetime-local" value={e.end} onChange={(x) => set(i, { end: x.target.value })} className={input} />
                    </div>
                  </div>
                  {problems[i] && <p className="mt-3 font-mono text-[10px] text-red-300">{problems[i]}</p>}
                </div>
              </li>
            ))}
          </ol>
          {events.length < 6 && (
            <button
              onClick={() => setEvents((es) => [...es, blank(es.length)])}
              className="border border-dashed border-border px-4 py-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground hover:border-accent hover:text-accent"
            >
              + Add event
            </button>
          )}
        </div>

        <aside className="h-fit space-y-6 border border-border p-5 xl:sticky xl:top-24">
          <div>
            <span className={label}>Liquidity (USDC)</span>
            <input type="number" min={50} step={50} value={liquidity} onChange={(e) => setLiquidity(Math.max(50, Number(e.target.value)))} className={input} />
            <p className="mt-2 font-mono text-[10px] leading-relaxed text-muted-foreground">
              Money that backs the prices. More liquidity means one trade moves the odds less. Most of it comes back when the market settles.
            </p>
          </div>
          <ul className="space-y-2 font-mono text-[10px] leading-relaxed text-muted-foreground">
            <li>· Each event depends on the one before it.</li>
            <li>· The same event over the same window can only exist once; use another window to open a new market in its series.</li>
            <li>· The AI forecasters price it first, then it opens on Solana.</li>
          </ul>
          <button
            onClick={submit}
            disabled={!ready || busy}
            className="w-full bg-accent py-3 font-mono text-xs uppercase tracking-widest text-accent-foreground disabled:opacity-50"
          >
            {busy ? "Sending…" : "Propose market"}
          </button>
          <Link href="/markets" className="block text-center font-mono text-[10px] uppercase tracking-widest text-muted-foreground hover:text-accent">
            ← Back to markets
          </Link>
        </aside>
      </div>
    </PageShell>
  )
}
