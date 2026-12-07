"use client"

import { API_BASE } from "@/lib/api"
import { PageShell } from "@/components/page-shell"
import { AdvisePanel } from "@/components/advise-panel"
import { AgentChat } from "@/components/agent-chat"

export default function AgentPage() {
  return (
    <PageShell kicker="Agent / trades within your on-chain limits" title="ASK THE AGENT">
      <div className="space-y-12">
        <AdvisePanel />

        <div className="grid gap-12 xl:grid-cols-[minmax(0,1fr)_22rem]">
          <section>
            <h2 className="mb-4 font-display text-3xl">Chat</h2>
            <AgentChat />
          </section>

          <aside className="space-y-8">
            <div className="border border-border p-5">
              <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-accent">What it can do</span>
              <ul className="mt-4 space-y-3 font-mono text-[11px] text-muted-foreground">
                <li><span className="text-foreground">Advise</span>: turns a goal into the chain that drives it, with odds and costs.</li>
                <li><span className="text-foreground">Trade</span>: buys and sells from its own key; the Solana program refuses anything past your caps.</li>
                <li><span className="text-foreground">Watch</span>: “if X then Y happens, buy Z”, checked every 30 seconds.</li>
                <li><span className="text-foreground">Listen</span>: reads the news oracle and flags headlines that move your chains.</li>
              </ul>
            </div>
            <div className="border border-border p-5">
              <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-accent">Use it from Claude or Cursor</span>
              <p className="mt-3 font-mono text-[11px] text-muted-foreground">The same tools are an MCP server. Add it to your client:</p>
              {API_BASE ? (
                <pre className="mt-3 overflow-x-auto bg-secondary/60 p-3 font-mono text-[10px] text-foreground/80">{`{
  "mcpServers": {
    "domino": { "url": "${API_BASE}/mcp" }
  }
}`}</pre>
              ) : (
                <p className="mt-3 border border-dashed border-border p-3 font-mono text-[10px] text-muted-foreground">
                  The MCP address shows here once this site is connected to the Domino API.
                </p>
              )}
            </div>
          </aside>
        </div>
      </div>
    </PageShell>
  )
}
