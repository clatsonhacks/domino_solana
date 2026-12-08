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

type Sort = "featured" | "closing" | "volume" | "traders"
/** Next moment something in the market settles (open events only); far future when nothing is left. */
const nextClose = (m: MarketSummary) => Math.min(...m.events.filter((e) => e.resolved === null).map((e) => Date.parse(e.windowEnd)), Number.MAX_SAFE_INTEGER)
const SORTS: { id: Sort; label: string; by: (a: MarketSummary, b: MarketSummary) => number }[] = [
  { id: "featured", label: "Featured", by: (a, b) => rank(a) - rank(b) },
  { id: "closing", label: "Closing soon", by: (a, b) => (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1) || nextClose(a) - nextClose(b) },
  { id: "volume", label: "Most traded", by: (a, b) => b.volume - a.volume },
  { id: "traders", label: "Most traders", by: (a, b) => b.traders - a.traders },
]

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
    <div className="group grid grid-cols-[4.5rem_minmax(0,1fr)] items-start gap-x-4 gap-y-4 border-b border-border/50 py-5 md:gap-5 md:py-7 md:grid-cols-[3rem_9rem_minmax(0,1.2fr)_minmax(0,1fr)_10rem] md:items-center">
      <span className="hidden font-mono text-[12px] uppercase tracking-[0.3em] text-muted-foreground md:block">No.{String(n).padStart(2, "0")}</span>
      <Link href={`/markets/${m.id}`} className="relative block aspect-square overflow-hidden rounded-md border border-border/60 md:aspect-[4/3] md:rounded-none">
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
          <h2 className="mt-1.5 font-display text-2xl leading-none tracking-tight transition-colors hover:text-accent md:mt-2 md:text-4xl">{m.title}</h2>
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
      <Link href={`/markets/${m.id}`} className="col-span-2 overflow-x-auto md:col-span-1">
        <MiniChain events={m.events} />
      </Link>
      <div className="col-span-2 md:col-span-1">
        <Stats m={m} />
      </div>
    </div>
  )
}

export default function MarketsPage() {
  const { data, isLoading, error } = useMarkets()
  const [cat, setCat] = useState<Category | "all">("all")
  const [kind, setKind] = useState<Kind>("all")
  const [q, setQ] = useState("")
  const [sort, setSort] = useState<Sort>("featured")
  const all = data?.data ?? []
  const match = (m: MarketSummary) => !q || `${m.title} ${m.events.map((e) => e.label).join(" ")}`.toLowerCase().includes(q.toLowerCase())
  const groups = useMemo(
    () =>
      groupBySeries(
        all
          .filter((m) => (cat === "all" || m.category === cat) && ofKind(m, kind) && match(m))
          .map((m, i) => ({ m, i }))
          .sort((a, b) => SORTS.find((o) => o.id === sort)!.by(a.m, b.m) || rank(a.m) - rank(b.m) || a.i - b.i)
          .map((x) => x.m),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data, cat, kind, q, sort],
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
      {/* Stays under the header while you scroll: search and sort on one line, the filters in one scrolling row. */}
      <div className="sticky top-16 z-30 -mx-5 mb-6 border-b border-border/60 bg-background/90 px-5 py-2.5 backdrop-blur-md md:-mx-4 md:px-4">
        <div className="flex items-center gap-2">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            type="search"
            placeholder="Search markets"
            className="min-w-0 flex-1 rounded-full border-2 border-border bg-secondary/40 px-4 py-2 font-mono text-[13px] placeholder:text-muted-foreground focus:border-accent focus:outline-none md:max-w-sm"
          />
          <label className="relative flex shrink-0 items-center">
            <span className="sr-only">Sort markets</span>
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as Sort)}
              className="appearance-none rounded-full border-2 border-border bg-secondary/40 py-2 pl-3.5 pr-8 font-mono text-[13px] uppercase tracking-wider text-foreground focus:border-accent focus:outline-none"
            >
              {SORTS.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
            <span aria-hidden className="pointer-events-none absolute right-3.5 text-[12px] text-muted-foreground">⇅</span>
          </label>
        </div>
        <div className="-mx-5 mt-2.5 flex items-center gap-2 overflow-x-auto px-5 pb-0.5 [scrollbar-width:none] md:-mx-0 md:px-0 [&::-webkit-scrollbar]:hidden">
          <div className="inline-flex shrink-0 rounded-full border border-border bg-secondary/40 p-0.5" role="tablist" aria-label="Market type">
            {KINDS.map((k) => (
              <button
                key={k.id}
                role="tab"
                aria-selected={kind === k.id}
                onClick={() => setKind(k.id)}
                className={cn(
                  "whitespace-nowrap rounded-full px-3 py-1.5 font-mono text-[12px] uppercase tracking-wider transition-colors",
                  kind === k.id ? "bg-accent text-white" : "text-foreground/75 hover:text-foreground",
                )}
              >
                {k.label} <span className={cn("ml-0.5 text-[11px]", kind === k.id ? "text-white/80" : "text-muted-foreground")}>{count(cat, k.id)}</span>
              </button>
            ))}
          </div>
          <span aria-hidden className="h-5 w-px shrink-0 bg-border" />
          {CATS.map((c) => (
            <button
              key={c}
              onClick={() => setCat(c)}
              className={cn(
                "shrink-0 whitespace-nowrap rounded-full border px-3 py-1.5 font-mono text-[12px] uppercase tracking-wider transition-colors",
                cat === c ? "border-accent bg-accent/10 text-accent" : "border-border text-foreground/75 hover:border-foreground/40 hover:text-foreground",
              )}
            >
              {c} <span className="ml-0.5 text-[11px] text-muted-foreground">{count(c, kind)}</span>
            </button>
          ))}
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
