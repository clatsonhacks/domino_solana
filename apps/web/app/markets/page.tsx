"use client"

import Link from "next/link"
import { useMemo, useState } from "react"
import { useMarkets } from "@/lib/api"
import type { Category, MarketSummary } from "@/lib/types"
import { PageShell, DemoBadge } from "@/components/page-shell"
import { MiniChain } from "@/components/mini-chain"
import { cn } from "@/lib/utils"
import { Stats } from "@/components/market-stats"
import { fallbackImage, imageSrc } from "@/lib/market-image"

const CATS: (Category | "all")[] = ["all", "crypto", "economy", "politics", "sports"]
type Kind = "all" | "chains" | "single"
const KINDS: { id: Kind; label: string }[] = [
  { id: "all", label: "Everything" },
  { id: "chains", label: "Chains" },
  { id: "single", label: "Single events" },
]
const ofKind = (m: MarketSummary, k: Kind) => k === "all" || (k === "chains" ? m.events.length > 1 : m.events.length === 1)
/** Open markets first, then the longest chains (the point of Domino), then the rest as listed. */
const rank = (m: MarketSummary) => (m.status === "open" ? 0 : m.status === "awaiting" ? 50 : 100) - m.events.length

/** Markets in one series (same chain, different time windows) are shown as one group. */
function groupBySeries(list: MarketSummary[]): MarketSummary[][] {
  const groups: MarketSummary[][] = []
  const bySeries = new Map<string, MarketSummary[]>()
  for (const m of list) {
    if (!m.series) {
      groups.push([m])
      continue
    }
    let g = bySeries.get(m.series.id)
    if (!g) {
      g = []
      bySeries.set(m.series.id, g)
      groups.push(g)
    }
    g.push(m)
  }
  return groups
}

function Row({ group, n }: { group: MarketSummary[]; n: number }) {
  const [i, setI] = useState(0)
  const m = group[i]
  return (
    <div className="group grid grid-cols-1 gap-5 border-b border-border/50 py-7 md:grid-cols-[3rem_9rem_minmax(0,1.2fr)_minmax(0,1fr)_10rem] md:items-center">
      <span className="hidden font-mono text-[12px] uppercase tracking-[0.3em] text-muted-foreground md:block">No.{String(n).padStart(2, "0")}</span>
      <Link href={`/markets/${m.id}`} className="relative block aspect-[16/9] overflow-hidden border border-border/60 md:aspect-[4/3]">
        {m.image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={imageSrc(m.image)} alt="" loading="lazy" onError={fallbackImage(m.category, m.id)} className="h-full w-full object-cover opacity-80 grayscale-[30%] transition duration-500 group-hover:scale-105 group-hover:opacity-100" />
        ) : (
          <div className="h-full w-full bg-secondary" />
        )}
      </Link>
      <div className="min-w-0">
        <span className="font-mono text-[12px] uppercase tracking-widest text-muted-foreground">
          {m.category} · {m.events.length} events · {2 ** m.events.length} paths
        </span>
        <Link href={`/markets/${m.id}`}>
          <h2 className="mt-2 font-display text-3xl leading-none tracking-tight transition-colors hover:text-accent md:text-4xl">{m.title}</h2>
        </Link>
        {group.length > 1 && m.series && (
          <div className="mt-3">
            <div className="mb-1.5 font-mono text-[11px] uppercase tracking-widest text-muted-foreground">
              {m.series.title}: same chain, {group.length} time windows
            </div>
            <div className="flex flex-wrap gap-1.5">
              {group.map((g, j) => (
                <button
                  key={g.id}
                  onClick={() => setI(j)}
                  className={cn(
                    "border px-2 py-1 font-mono text-[12px] tracking-wider transition-colors",
                    j === i ? "border-accent text-accent" : "border-border text-muted-foreground hover:text-foreground",
                  )}
                >
                  {g.series!.window}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      <Link href={`/markets/${m.id}`} className="overflow-x-auto">
        <MiniChain events={m.events} />
      </Link>
      <Stats m={m} />
    </div>
  )
}

export default function MarketsPage() {
  const { data, isLoading, error } = useMarkets()
  const [cat, setCat] = useState<Category | "all">("all")
  const [kind, setKind] = useState<Kind>("all")
  const [q, setQ] = useState("")
  const all = data?.data ?? []
  const match = (m: MarketSummary) => !q || `${m.title} ${m.events.map((e) => e.label).join(" ")}`.toLowerCase().includes(q.toLowerCase())
  const groups = useMemo(
    () =>
      groupBySeries(
        all
          .filter((m) => (cat === "all" || m.category === cat) && ofKind(m, kind) && match(m))
          .map((m, i) => ({ m, i }))
          .sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i)
          .map((x) => x.m),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, cat, kind, q],
  )
  const count = (c: Category | "all", k: Kind) => all.filter((m) => (c === "all" || m.category === c) && ofKind(m, k) && match(m)).length

  return (
    <PageShell
      kicker="Markets / Solana devnet"
      title="OPEN CHAINS"
      aside={
        <div className="flex w-full flex-col items-start gap-3 md:w-auto md:items-end">
          <DemoBadge show={data?.demo} />
        </div>
      }
    >
      {/* Stays under the header while you scroll, so switching never means scrolling back up. */}
      <div className="sticky top-[4.25rem] z-30 -mx-6 mb-8 border-b border-border/60 bg-background/90 px-6 py-3 backdrop-blur-md md:-mx-4 md:px-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="inline-flex rounded-full border border-border bg-secondary/40 p-1" role="tablist" aria-label="Market type">
            {KINDS.map((k) => (
              <button
                key={k.id}
                role="tab"
                aria-selected={kind === k.id}
                onClick={() => setKind(k.id)}
                className={cn(
                  "rounded-full px-4 py-2 font-mono text-[13px] uppercase tracking-wider transition-colors",
                  kind === k.id ? "bg-accent text-white" : "text-foreground/75 hover:text-foreground",
                )}
              >
                {k.label} <span className={cn("ml-1 text-[12px]", kind === k.id ? "text-white/80" : "text-muted-foreground")}>{count(cat, k.id)}</span>
              </button>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            {CATS.map((c) => (
              <button
                key={c}
                onClick={() => setCat(c)}
                className={cn(
                  "rounded-full border px-4 py-2 font-mono text-[13px] uppercase tracking-wider transition-colors",
                  cat === c ? "border-accent bg-accent/10 text-accent" : "border-border text-foreground/75 hover:border-foreground/40 hover:text-foreground",
                )}
              >
                {c} <span className="ml-1 text-[12px] text-muted-foreground">{count(c, kind)}</span>
              </button>
            ))}
          </div>
          <div className="ml-auto flex w-full gap-2 md:w-auto">
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search: SOL, Fed, Arsenal…"
              className="min-w-0 flex-1 rounded-full border-2 border-border bg-secondary/40 px-4 py-2 font-mono text-[13px] placeholder:text-muted-foreground focus:border-accent focus:outline-none md:w-72"
            />
          </div>
        </div>
      </div>

      {isLoading && <p className="font-mono text-sm text-muted-foreground">Loading markets…</p>}
      {error && <p className="font-mono text-sm text-destructive">{(error as Error).message}</p>}

      <div className="border-t border-border/50">
        {groups.map((g, i) => (
          <Row key={g[0].series?.id ?? g[0].id} group={g} n={i + 1} />
        ))}
        {!isLoading && groups.length === 0 && <p className="py-10 font-mono text-[14px] text-muted-foreground">No market matches{q ? ` “${q}”` : ""}.</p>}
      </div>

      {!isLoading && (
        <div className="mt-10 flex flex-col items-start justify-between gap-4 rounded-xl border border-dashed border-accent/50 bg-accent/5 p-6 sm:flex-row sm:items-center">
          <div>
            <div className="font-display text-2xl">{q && groups.length === 0 ? "Not here yet? Make it." : "Don’t see the event you want?"}</div>
            <p className="mt-1 font-mono text-[13px] text-muted-foreground">
              {q
                ? `The agent drafts a market about “${q}”, links it to related events and checks it isn’t a duplicate. You approve it before it opens.`
                : "Describe it in a sentence: the agent drafts the market, links related events into a chain and checks it isn’t a duplicate."}
            </p>
          </div>
          <Link
            href={q ? `/create?about=${encodeURIComponent(q)}` : "/create"}
            className="shrink-0 whitespace-nowrap rounded-full bg-accent px-5 py-3 font-mono text-[13px] font-semibold uppercase tracking-widest text-white hover:opacity-90"
          >
            {q ? `Create “${q.length > 24 ? q.slice(0, 24) + "…" : q}”` : "Create a market"} →
          </Link>
        </div>
      )}
    </PageShell>
  )
}
