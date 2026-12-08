"use client"

import { useEffect, useState } from "react"
import { API_BASE } from "@/lib/api"
import { AGENT_KEY } from "@/lib/wallet-tx"
import { PageShell } from "@/components/page-shell"
import { AgentChat } from "@/components/agent-chat"
import { toast } from "sonner"
import { AGENTS_CHANGED, MyAgents, createAgent, mcpConfig } from "@/components/my-agents"

function useActiveKey() {
  const [key, setKey] = useState<string | null>(null)
  useEffect(() => {
    const read = () => setKey(window.localStorage.getItem(AGENT_KEY))
    read()
    window.addEventListener(AGENTS_CHANGED, read)
    return () => window.removeEventListener(AGENTS_CHANGED, read)
  }, [])
  return key
}

export default function AgentPage() {
  const key = useActiveKey()
  return (
    <PageShell kicker="Agent / trades within your on-chain limits" title="ASK THE AGENT">
      <div className="space-y-12">
        <div className="grid grid-cols-1 gap-12 xl:grid-cols-[minmax(0,1fr)_22rem]">
          <section>
            <h2 className="mb-4 font-display text-3xl">Chat</h2>
            <AgentChat />
          </section>

          <aside className="space-y-8">
            <MyAgents />
            <div className="border border-border p-5">
              <span className="font-mono text-[12px] uppercase tracking-[0.3em] text-accent">What it can do</span>
              <ul className="mt-4 space-y-3 font-mono text-[13px] text-muted-foreground">
                <li><span className="text-foreground">Advise</span>: tell it a goal (“I want exposure to SOL”) and it finds the chain that drives it, with odds, the forecast and what 3 shares cost.</li>
                <li><span className="text-foreground">Trade</span>: buys and sells from its own key; the Solana program refuses anything past your caps.</li>
                <li><span className="text-foreground">Watch</span>: “if X then Y happens, buy Z”, checked every 30 seconds.</li>
                <li><span className="text-foreground">Listen</span>: reads the news oracle and flags headlines that move your chains.</li>
              </ul>
            </div>
            <McpBox agentKey={key} />
          </aside>
        </div>
      </div>
    </PageShell>
  )
}

/** MCP setup in three steps. The config always carries an agent key: without one the tools can only read. */
function McpBox({ agentKey }: { agentKey: string | null }) {
  const [busy, setBusy] = useState(false)
  const make = async () => {
    setBusy(true)
    try {
      const { funding } = await createAgent({ name: "MCP agent" })
      toast.success("Agent created for MCP", { description: funding })
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const step = "flex gap-3"
  const n = "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-accent text-[12px] text-accent"
  return (
    <div className="border border-border p-5">
      <span className="font-mono text-[12px] uppercase tracking-[0.3em] text-accent">Use it from Claude or Cursor</span>
      {!API_BASE ? (
        <p className="mt-3 border border-dashed border-border p-3 font-mono text-[13px] text-muted-foreground">
          The MCP address shows here once this site is connected to the Domino API.
        </p>
      ) : (
        <ol className="mt-4 space-y-4 font-mono text-[13px] text-muted-foreground">
          <li className={step}>
            <span className={n}>1</span>
            <div className="min-w-0 flex-1">
              {agentKey ? (
                <>The config below uses the agent you are chatting with. Pick another under Your agents to switch.</>
              ) : (
                <>
                  Every MCP connection acts as one agent, with its own key and limits. Make one for it:
                  <button
                    onClick={make}
                    disabled={busy}
                    className="mt-2 block w-full rounded-full bg-accent py-2 text-[13px] uppercase tracking-widest text-white disabled:opacity-50"
                  >
                    {busy ? "Creating…" : "Create an agent for MCP"}
                  </button>
                </>
              )}
            </div>
          </li>
          <li className={step}>
            <span className={n}>2</span>
            <div className="min-w-0 flex-1">
              Copy this into your client&apos;s MCP settings (Claude Desktop: <span className="text-foreground">claude_desktop_config.json</span>; Cursor:{" "}
              <span className="text-foreground">.cursor/mcp.json</span>). The <span className="text-foreground">Authorization</span> line is your agent&apos;s key:
              keep it private.
              {agentKey ? (
                <>
                  <pre className="mt-2 overflow-x-auto rounded bg-secondary/60 p-3 text-[12px] text-foreground/85">{mcpConfig(agentKey)}</pre>
                  <button
                    onClick={() => void navigator.clipboard.writeText(mcpConfig(agentKey)).then(() => toast.success("MCP config copied"))}
                    className="mt-2 rounded-full border border-accent px-3 py-1.5 text-[12px] uppercase tracking-widest text-accent hover:bg-accent hover:text-white"
                  >
                    Copy config
                  </button>
                </>
              ) : (
                <p className="mt-2 rounded border border-dashed border-border p-3 text-[12px]">Create the agent first; its key goes here.</p>
              )}
            </div>
          </li>
          <li className={step}>
            <span className={n}>3</span>
            <div className="min-w-0 flex-1">
              Restart the client and ask: <span className="text-foreground">&ldquo;list Domino markets&rdquo;</span>. Trades come from this agent&apos;s wallet and stop at its
              caps.
            </div>
          </li>
        </ol>
      )}
    </div>
  )
}
