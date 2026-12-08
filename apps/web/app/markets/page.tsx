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
      <span className="hidden font-mono text-[10px] uppercase tracking-[0.3em] text-muted-foreground md:block">No.{String(n).padStart(2, "0")}</span>
      <Link href={`/markets/${m.id}`} className="relative block aspect-[16/9] overflow-hidden border border-border/60 md:aspect-[4/3]">
        {m.image ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={imageSrc(m.image)} alt="" loading="lazy" onError={fallbackImage(m.category, m.id)} className="h-full w-full object-cover opacity-80 grayscale-[30%] transition duration-500 group-hover:scale-105 group-hover:opacity-100" />
        ) : (
          <div className="h-full w-full bg-secondary" />
        )}
      </Link>
      <div className="min-w-0">
        <span className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          {m.category} · {m.events.length} events · {2 ** m.events.length} paths
        </span>
        <Link href={`/markets/${m.id}`}>
          <h2 className="mt-2 font-display text-3xl leading-none tracking-tight transition-colors hover:text-accent md:text-4xl">{m.title}</h2>
        </Link>
        {group.length > 1 && m.series && (
          <div className="mt-3">
            <div className="mb-1.5 font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
              {m.series.title}: same chain, {group.length} time windows
            </div>
            <div className="flex flex-wrap gap-1.5">
              {group.map((g, j) => (
                <button
                  key={g.id}
                  onClick={() => setI(j)}
                  className={cn(
                    "border px-2 py-1 font-mono text-[10px] tracking-wider transition-colors",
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
  const [q, setQ] = useState("")
  const groups = useMemo(
    () =>
      groupBySeries(
        (data?.data ?? []).filter(
          (m) => (cat === "all" || m.category === cat) && (!q || `${m.title} ${m.events.map((e) => e.label).join(" ")}`.toLowerCase().includes(q.toLowerCase())),
        ),
      ),
    [data, cat, q],
  )

  return (
    <PageShell
      kicker="Markets / Solana devnet"
      title="OPEN CHAINS"
      aside={
        <div className="flex w-full flex-col items-start gap-3 md:w-auto md:items-end">
          <DemoBadge show={data?.demo} />
          <div className="flex w-full gap-2 md:w-auto">
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search: SOL, Fed, Arsenal…"
              className="min-w-0 flex-1 border border-border bg-transparent px-3 py-2 font-mono text-xs placeholder:text-muted-foreground/60 focus:border-accent focus:outline-none md:w-72"
            />
            <Link href="/create" className="shrink-0 border border-accent px-3 py-2 font-mono text-[10px] uppercase tracking-widest text-accent hover:bg-accent hover:text-accent-foreground">
              + Create
            </Link>
          </div>
        </div>
      }
    >
      <div className="mb-8 flex flex-wrap gap-2">
        {CATS.map((c) => (
          <button
            key={c}
            onClick={() => setCat(c)}
            className={cn(
              "border px-3 py-1.5 font-mono text-[10px] uppercase tracking-widest transition-colors",
              cat === c ? "border-accent text-accent" : "border-border text-muted-foreground hover:text-foreground",
            )}
          >
            {c}
          </button>
        ))}
      </div>

      {isLoading && <p className="font-mono text-xs text-muted-foreground">Loading markets…</p>}
      {error && <p className="font-mono text-xs text-destructive">{(error as Error).message}</p>}

      <div className="border-t border-border/50">
        {groups.map((g, i) => (
          <Row key={g[0].series?.id ?? g[0].id} group={g} n={i + 1} />
        ))}
        {!isLoading && groups.length === 0 && <p className="py-10 font-mono text-xs text-muted-foreground">No market matches.</p>}
      </div>
    </PageShell>
  )
}
