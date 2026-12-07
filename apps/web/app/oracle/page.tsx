"use client"

import { useOracle } from "@/lib/api"
import { PageShell, DemoBadge } from "@/components/page-shell"
import { cn } from "@/lib/utils"

const RULES = [
  ["Two sources or the official one", "A news event settles only when two independent publishers report it, or the official source (a central bank, a court, a league) says so alone."],
  ["Quotes, not vibes", "Every verdict keeps the exact sentence that decided it, so anyone can read why."],
  ["Negation and numbers checked", "“Did not raise rates” never counts as “raised rates”, and a number in the text must match the number in the rule."],
  ["Inside the window", "A report counts only if the event happened inside the event's time window, not before it opened."],
  ["Pyth needs no one", "Price events settle from a fully verified Pyth print. Anyone can post it; the program checks the feed, the time and the confidence."],
  ["Replayable", "The full record is hashed on chain. Re-run the oracle on the same sources and you get the same hash."],
]

export default function OraclePage() {
  const { data } = useOracle()
  const records = data?.data.records ?? []
  const headlines = data?.data.headlines ?? []

  return (
    <PageShell
      kicker="Oracle / how events settle"
      title="NO KEY DECIDES"
      aside={
        <div className="flex flex-col items-start gap-2 md:items-end">
          <DemoBadge show={data?.demo} />
          <span className="max-w-xs font-mono text-[10px] leading-relaxed text-muted-foreground md:text-right">
            Prices settle from Pyth on chain. News settles from a replayable record whose hash is posted to Solana.
          </span>
        </div>
      }
    >
      <section className="mb-16 grid gap-px border border-border/60 bg-border/60 md:grid-cols-3">
        {RULES.map(([t, d], i) => (
          <div key={t} className="bg-background p-5">
            <span className="font-mono text-[9px] tracking-[0.3em] text-accent">{String(i + 1).padStart(2, "0")}</span>
            <h3 className="mt-2 font-display text-2xl">{t}</h3>
            <p className="mt-2 font-mono text-[11px] leading-relaxed text-muted-foreground">{d}</p>
          </div>
        ))}
      </section>

      <div className="grid gap-12 xl:grid-cols-[minmax(0,1fr)_26rem]">
        <section>
          <h2 className="mb-4 font-display text-3xl">Settlements</h2>
          <ul className="space-y-3">
            {records.map((r) => (
              <li key={r.eventId + r.at} className="border border-border/60 p-5">
                <div className="flex flex-wrap items-baseline justify-between gap-3">
                  <div className="flex items-baseline gap-3">
                    <span
                      className={cn(
                        "border px-2 py-0.5 font-mono text-[9px] uppercase tracking-widest",
                        r.outcome === null ? "border-border text-muted-foreground" : r.outcome ? "border-emerald-400/60 text-emerald-300" : "border-red-400/60 text-red-300",
                      )}
                    >
                      {r.outcome === null ? "pending" : r.outcome ? "yes" : "no"}
                    </span>
                    <span className="font-display text-2xl">{r.label}</span>
                  </div>
                  <span className="font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
                    {r.kind === "pyth" ? "Pyth" : "News oracle"} · {new Date(r.at).toUTCString().slice(5, 22)}
                  </span>
                </div>
                <p className="mt-3 font-mono text-[11px] leading-relaxed text-foreground/85">{r.detail}</p>
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
                  <span>Sources: {r.sources.map((s) => s.name).join(" · ")}</span>
                  <span>
                    record {r.recordHash} · tx {r.sig}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </section>

        <aside>
          <h2 className="mb-4 font-display text-3xl">Listening</h2>
          <ul className="divide-y divide-border/40 border-y border-border/40">
            {headlines.map((h) => (
              <li key={h.title} className="py-4">
                <div className="font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
                  {h.source} · {new Date(h.at).toUTCString().slice(17, 22)} UTC
                </div>
                <p className="mt-1.5 text-sm leading-snug">{h.title}</p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {h.touches.map((t) => (
                    <span
                      key={t.eventId}
                      className={cn(
                        "border px-1.5 py-0.5 font-mono text-[9px] uppercase tracking-wider",
                        t.stance === "for" ? "border-emerald-400/50 text-emerald-300" : t.stance === "against" ? "border-red-400/50 text-red-300" : "border-border text-muted-foreground",
                      )}
                    >
                      {t.stance === "for" ? "↑" : t.stance === "against" ? "↓" : "·"} {t.label}
                    </span>
                  ))}
                </div>
              </li>
            ))}
          </ul>
          <p className="mt-3 font-mono text-[10px] text-muted-foreground">Sources are polled every 10 minutes. Headlines move forecasts; only the rules on the left settle events.</p>
        </aside>
      </div>
    </PageShell>
  )
}
