"use client"

import { useState } from "react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { AgentChat } from "@/components/agent-chat"

/** "Ask agent" on every page: a fixed button that opens the agent chat in a side panel. */
export function AskAgent() {
  const path = usePathname()
  const [open, setOpen] = useState(false)
  if (path?.startsWith("/agent")) return null

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="fixed bottom-5 right-5 z-40 flex items-center gap-2.5 border border-accent bg-background/90 px-4 py-3 font-mono text-[11px] uppercase tracking-widest text-accent shadow-[0_0_0_4px_rgba(0,0,0,0.4)] backdrop-blur-sm transition-colors hover:bg-accent hover:text-accent-foreground md:bottom-8 md:right-8"
      >
        <span className="h-4 w-2 origin-bottom-right rotate-[20deg] rounded-[2px] border border-current" />
        Ask agent
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="w-full gap-0 p-0 sm:max-w-md">
          <div className="border-b border-border px-4 py-4 pr-12">
            <SheetTitle className="font-display text-2xl font-normal tracking-wide">Ask the agent</SheetTitle>
            <SheetDescription className="mt-1 font-mono text-[10px] text-muted-foreground">
              Trades only inside your on-chain limits.{" "}
              <Link href="/agent" onClick={() => setOpen(false)} className="text-accent">
                Get advice on a goal →
              </Link>
            </SheetDescription>
          </div>
          <div className="min-h-0 flex-1">
            <AgentChat compact />
          </div>
        </SheetContent>
      </Sheet>
    </>
  )
}
