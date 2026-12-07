"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { useMarketDetails, useOracle } from "@/lib/api"
import { advise } from "@/lib/advise"
import { wordsFor } from "@/lib/advise"
import { pct } from "@/components/mini-chain"
import { cn } from "@/lib/utils"

const IDEAS = ["SOL", "Bitcoin", "Gold", "The Fed", "Tariffs", "Arsenal"]

/** "What do you want to invest in?" → the chains that drive it, priced, with one sized suggestion. */
export function AdvisePanel() {
  const [query, setQuery] = useState("")
  const [asked, setAsked] = useState("")
  const details = useMarketDetails()
  const oracle = useOracle()
  const results = useMemo(() => (asked ? advise(asked, details.data?.data ?? []) : []), [asked, details.data])
  const headlines = useMemo(() => {
    if (!asked) return []
    const words = wordsFor(asked)
    return (oracle.data?.data.headlines ?? []).filter((h) => words.some((w) => `${h.title} ${h.touches.map((t) => t.label).join(" ")}`.toLowerCase().includes(w)))
  }, [asked, oracle.data])

  const ask = (q: string) => {
    setQuery(q)
    setAsked(q)
  }

  return (
    <section className="border border-border bg-card/40">
      <div className="border-b border-border p-5 md:p-6">
        <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-accent">Advise</span>
        <h2 className="mt-2 font-display text-3xl md:text-4xl">What do you want to bet on?</h2>
        <p className="mt-2 max-w-2xl font-mono text-[11px] leading-relaxed text-muted-foreground">
          Name an asset, a team or a policy. The agent finds the chain of events that drives it, what each earlier event does to its odds, what the AI forecasters expect, and one bet sized to your limits.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            setAsked(query)
          }}
          className="mt-5 flex max-w-xl border border-border focus-within:border-accent"
        >
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="e.g. I want exposure to SOL"
            className="min-w-0 flex-1 bg-transparent px-4 py-3 font-mono text-xs placeholder:text-muted-foreground/60 focus:outline-none"
          />
          <button disabled={!query.trim()} className="bg-accent px-6 font-mono text-[10px] uppercase tracking-widest text-accent-foreground disabled:opacity-50">
            Advise
          </button>
        </form>
        <div className="mt-3 flex flex-wrap gap-2">
          {IDEAS.map((i) => (
            <button key={i} onClick={() => ask(i)} className="border border-border/70 px-2.5 py-1 font-mono text-[10px] uppercase tracking-wider text-muted-foreground hover:border-accent hover:text-accent">
              {i}
            </button>
          ))}
        </div>
      </div>

      {asked && (
        <div className="space-y-4 p-5 md:p-6">
          {results.length === 0 ? (
            <div className="border border-dashed border-border p-6 font-mono text-[11px] text-muted-foreground">
              No open chain mentions “{asked}” yet.{" "}
              <Link href={`/create?about=${encodeURIComponent(asked)}`} className="text-accent">
                Open a market for it →
              </Link>
            </div>
          ) : (
            results.map((a) => {
              const m = a.market
              const ev = m.events[a.k]
              const prev = a.k > 0 ? m.events[a.k - 1] : undefined
              const href = `/markets/${m.id}?${new URLSearchParams({ event: String(a.k), ...(Object.keys(a.suggestion.select).length > 1 ? { path: "1" } : {}), shares: String(a.suggestion.shares) })}`
              return (
                <article key={m.id} className="border border-border/70">
                  <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-border/50 px-4 py-3">
                    <Link href={`/markets/${m.id}`} className="font-display text-2xl hover:text-accent">
                      {m.title}
                    </Link>
                    <span className="font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
                      {m.series ? `${m.series.window} · ` : ""}settles {new Date(a.settlesAt).toUTCString().slice(17, 22)} UTC
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-px bg-border/50 md:grid-cols-4">
                    {[
                      [`${ev.label} now`, pct(a.now), true],
                      prev ? [`If ${prev.label} happens`, a.ifPrev !== undefined ? pct(a.ifPrev) : "—", false] : null,
                      prev ? [`If it doesn't`, a.ifNotPrev !== undefined ? pct(a.ifNotPrev) : "—", false] : null,
                      a.ifAllBefore !== undefined ? ["If every earlier event happens", pct(a.ifAllBefore), false] : null,
                      a.forecast !== undefined ? ["AI forecasters", pct(a.forecast), false] : null,
                      ["3 shares cost", `${a.cost3.toFixed(2)} USDC`, false],
                    ]
                      .filter((x): x is [string, string, boolean] => x !== null)
                      .map(([k, v, hot]) => (
                        <div key={k} className="bg-background px-4 py-3">
                          <div className="font-mono text-[9px] uppercase tracking-widest text-muted-foreground">{k}</div>
                          <div className={cn("mt-1 font-display text-3xl", hot && "text-accent")}>{v}</div>
                        </div>
                      ))}
                  </div>
                  <div className="flex flex-col gap-3 px-4 py-4 md:flex-row md:items-center md:justify-between">
                    <p className="font-mono text-[11px] leading-relaxed text-foreground/90">
                      <span className="mr-2 text-accent">Suggestion</span>
                      {a.suggestion.text}
                    </p>
                    <Link href={href} className="shrink-0 bg-accent px-5 py-2.5 text-center font-mono text-[10px] uppercase tracking-widest text-accent-foreground">
                      Review and buy →
                    </Link>
                  </div>
                </article>
              )
            })
          )}
          {headlines.length > 0 && (
            <div>
              <div className="mb-2 font-mono text-[9px] uppercase tracking-[0.3em] text-muted-foreground">Recent headlines</div>
              <ul className="space-y-1.5">
                {headlines.map((h) => (
                  <li key={h.title} className="font-mono text-[11px] text-foreground/80">
                    <span className="text-muted-foreground">{h.source} · </span>
                    {h.title}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="font-mono text-[10px] text-muted-foreground">Not financial advice. Testnet markets with test USDC.</p>
        </div>
      )}
    </section>
  )
}
