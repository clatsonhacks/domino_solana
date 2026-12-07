"use client"

import Link from "next/link"
import { useMemo, useState } from "react"
import { useMarkets } from "@/lib/api"
import type { Category } from "@/lib/types"
import { PageShell, DemoBadge } from "@/components/page-shell"
import { MiniChain } from "@/components/mini-chain"
import { cn } from "@/lib/utils"

const CATS: (Category | "all")[] = ["all", "crypto", "economy", "politics", "sports"]

export default function MarketsPage() {
  const { data, isLoading, error } = useMarkets()
  const [cat, setCat] = useState<Category | "all">("all")
  const [q, setQ] = useState("")
  const list = useMemo(
    () =>
      (data?.data ?? []).filter(
        (m) => (cat === "all" || m.category === cat) && (!q || `${m.title} ${m.events.map((e) => e.label).join(" ")}`.toLowerCase().includes(q.toLowerCase())),
      ),
    [data, cat, q],
  )

  return (
    <PageShell
      kicker="Markets / Solana devnet"
      title="OPEN CHAINS"
      aside={
        <div className="flex flex-col items-start gap-3 md:items-end">
          <DemoBadge show={data?.demo} />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search: SOL, Fed, Arsenal…"
            className="w-72 border border-border bg-transparent px-3 py-2 font-mono text-xs placeholder:text-muted-foreground/60 focus:border-accent focus:outline-none"
          />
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
        {list.map((m, i) => (
          <Link
            key={m.id}
            href={`/markets/${m.id}`}
            className="group grid grid-cols-1 gap-6 border-b border-border/50 py-8 transition-colors hover:bg-accent/[0.03] md:grid-cols-[3rem_minmax(0,1.2fr)_minmax(0,1fr)_10rem] md:items-center"
          >
            <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-muted-foreground">No.{String(i + 1).padStart(2, "0")}</span>
            <div>
              <span className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground">{m.category} · {m.events.length} events · {2 ** m.events.length} paths</span>
              <h2 className="mt-2 font-display text-3xl md:text-4xl leading-none tracking-tight transition-colors group-hover:text-accent">{m.title}</h2>
            </div>
            <MiniChain events={m.events} />
            <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground md:text-right">
              <div className="text-foreground">{m.volume.toLocaleString()} USDC</div>
              <div>traded · {m.traders} traders</div>
              <div className="mt-1">b = {m.liquidity}</div>
            </div>
          </Link>
        ))}
        {!isLoading && list.length === 0 && <p className="py-10 font-mono text-xs text-muted-foreground">No market matches.</p>}
      </div>
    </PageShell>
  )
}
