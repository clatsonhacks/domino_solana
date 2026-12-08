import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

/** Common frame for app pages: grid background, header offset, section label and title. */
export function PageShell({ kicker, title, aside, children, className }: { kicker: string; title: ReactNode; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <main className="relative min-h-screen">
      <div className="grid-bg fixed inset-0 opacity-20" aria-hidden="true" />
      <div className={cn("relative z-10 pt-24 pb-24 pl-5 md:pt-28 md:pl-28 pr-5 md:pr-12", className)}>
        <div className="mb-8 flex flex-col gap-4 md:mb-12 md:flex-row md:items-end md:justify-between md:gap-6">
          <div>
            <span className="font-mono text-[12px] uppercase tracking-[0.3em] text-accent">{kicker}</span>
            <h1 className="mt-3 font-display text-4xl leading-none tracking-tight sm:text-5xl md:text-7xl">{title}</h1>
          </div>
          {aside}
        </div>
        {children}
      </div>
    </main>
  )
}

export function DemoBadge({ show }: { show?: boolean }) {
  if (!show) return null
  return (
    <span className="inline-block border border-accent/40 px-2 py-1 font-mono text-[11px] uppercase tracking-widest text-accent">
      demo data: API offline
    </span>
  )
}
