import { cn } from "@/lib/utils"
import { branches, columnsOf, type ChainEvent } from "@/lib/types"

export const pct = (p: number) => `${(p * 100).toFixed(p >= 0.1 ? 0 : 1)}%`

/** A row of small upright dominoes, one per event, each with its live probability. */
export function MiniChain({ events, className }: { events: ChainEvent[]; className?: string }) {
  if (branches(events)) return <MiniBranches events={events} className={className} />
  return (
    <ol className={cn("flex items-end gap-1.5", className)}>
      {events.map((e, i) => (
        <li key={e.id} className="flex items-end gap-1.5">
          <div className="flex flex-col items-center gap-1.5">
            <span className={cn("font-display text-lg leading-none", e.resolved === null ? "text-accent" : "text-muted-foreground")}>
              {e.resolved === null ? pct(e.probability) : e.resolved ? "YES" : "NO"}
            </span>
            <div
              className={cn(
                "relative h-14 w-6 rounded-[4px] border bg-gradient-to-br from-secondary to-card",
                e.resolved === null ? "border-foreground/60" : "border-border opacity-60 rotate-[18deg] origin-bottom-right",
              )}
            >
              <span className="absolute inset-x-1 top-1/2 h-px bg-foreground/40" />
              <span className="absolute left-1/2 top-[22%] h-1 w-1 -translate-x-1/2 rounded-full bg-foreground/80" />
              <span className="absolute left-1/2 top-[72%] h-1 w-1 -translate-x-1/2 rounded-full bg-foreground/80" />
            </div>
            <span className="max-w-[4.5rem] truncate font-mono text-[11px] uppercase tracking-wider text-muted-foreground" title={e.label}>
              {e.label}
            </span>
          </div>
          {i < events.length - 1 && <span className="mb-9 font-mono text-[12px] text-muted-foreground">→</span>}
        </li>
      ))}
    </ol>
  )
}

/** A branching chain in miniature: one column per step, events that share a parent stacked. */
function MiniBranches({ events, className }: { events: ChainEvent[]; className?: string }) {
  return (
    <div className={cn("flex items-center gap-1.5", className)} title="This chain branches: one event drives several">
      {columnsOf(events).map((col, d) => (
        <div key={d} className="flex items-center gap-1.5">
          {d > 0 && <span className="font-mono text-[12px] text-accent">{col.length > 1 ? "⇉" : "→"}</span>}
          <div className="flex flex-col gap-1">
            {col.map((i) => {
              const e = events[i]
              return (
                <div key={e.id} className="flex items-center gap-1.5" title={e.label}>
                  <span className="h-6 w-3 rounded-[3px] border border-foreground/60 bg-gradient-to-br from-secondary to-card" />
                  <span className={cn("font-display text-base leading-none", e.resolved === null ? "text-accent" : "text-muted-foreground")}>
                    {e.resolved === null ? pct(e.probability) : e.resolved ? "YES" : "NO"}
                  </span>
                  <span className="max-w-[5rem] truncate font-mono text-[11px] uppercase tracking-wider text-muted-foreground">{e.label}</span>
                </div>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}
