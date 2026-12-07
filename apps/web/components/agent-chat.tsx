"use client"

import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { apiPost, ApiError } from "@/lib/api"
import { cn } from "@/lib/utils"

interface Step {
  tool: string
  input: unknown
  ok: boolean
  output: unknown
}
export interface ChatMsg {
  role: "user" | "assistant"
  content: string
  steps?: Step[]
}

const SUGGESTIONS = [
  "I want exposure to SOL this week. What chain drives it?",
  "If the Fed holds and yields fall, buy 5 gold shares",
  "Sell my BTC position if SOL ↓ drops below 30%",
  "What do the forecasters expect for the tariff chain?",
]

const OFFLINE =
  "I can't reach the markets right now, so I can't trade or read live prices. Try again in a minute. Meanwhile, Advise on the Agent page works from the market data you can already see."

/** Chat with the user's agent: it reads markets, quotes, and trades within the on-chain limits. */
export function AgentChat({ compact = false, initial = [] }: { compact?: boolean; initial?: ChatMsg[] }) {
  const [messages, setMessages] = useState<ChatMsg[]>(initial)
  const [input, setInput] = useState("")
  const [busy, setBusy] = useState(false)
  const end = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (messages.length > initial.length) end.current?.scrollIntoView({ behavior: "smooth", block: "end" })
  }, [messages.length, initial.length])

  async function send(text: string) {
    const content = text.trim()
    if (!content || busy) return
    const next = [...messages, { role: "user" as const, content }]
    setMessages(next)
    setInput("")
    setBusy(true)
    try {
      const r = await apiPost<{ reply: string; steps: Step[] }>("/api/agent/chat", {
        messages: next.map(({ role, content }) => ({ role, content })),
      })
      setMessages([...next, { role: "assistant", content: r.reply, steps: r.steps }])
    } catch (e) {
      if (e instanceof ApiError && e.status === 0) setMessages([...next, { role: "assistant", content: OFFLINE }])
      else toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={cn("flex flex-col", compact ? "h-full" : "min-h-[60vh] border border-border bg-card/40")}>
      <div className={cn("flex-1 space-y-5 overflow-y-auto", compact ? "p-4" : "p-6")}>
        {messages.length === 0 && (
          <p className="font-mono text-[11px] leading-relaxed text-muted-foreground">
            Ask about any chain, or tell the agent what to do when something happens. It trades from its own key and the Solana program refuses anything past your limits.
          </p>
        )}
        {messages.map((m, i) => (
          <div key={i} className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}>
            <div className={cn("max-w-[44rem]", m.role === "user" && "border border-border/80 bg-secondary/60 px-4 py-3")}>
              {m.role === "assistant" && (
                <div className="mb-2 flex items-center gap-2 font-mono text-[9px] uppercase tracking-[0.3em] text-accent">
                  <span className="h-3 w-1.5 origin-bottom-right rotate-[20deg] rounded-[1px] border border-accent" />
                  Agent
                </div>
              )}
              {m.steps && m.steps.length > 0 && (
                <div className="mb-3 flex flex-wrap gap-1.5">
                  {m.steps.map((s, j) => (
                    <span
                      key={j}
                      title={JSON.stringify(s.input)}
                      className={cn("border px-2 py-0.5 font-mono text-[9px] uppercase tracking-wider", s.ok ? "border-border text-muted-foreground" : "border-red-400/50 text-red-300")}
                    >
                      {s.ok ? "✓" : "✕"} {s.tool}
                    </span>
                  ))}
                </div>
              )}
              <p className="whitespace-pre-wrap font-mono text-[12px] leading-relaxed text-foreground/90">{m.content}</p>
            </div>
          </div>
        ))}
        {busy && <div className="animate-pulse font-mono text-[10px] uppercase tracking-widest text-muted-foreground">Agent is reading the chain…</div>}
        <div ref={end} />
      </div>

      <div className={cn("border-t border-border", compact ? "p-3" : "p-4")}>
        <div className="mb-3 flex flex-wrap gap-2">
          {SUGGESTIONS.slice(0, compact ? 2 : 4).map((s) => (
            <button key={s} onClick={() => send(s)} className="border border-border/70 px-2.5 py-1 text-left font-mono text-[10px] text-muted-foreground hover:border-accent hover:text-accent">
              {s}
            </button>
          ))}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            send(input)
          }}
          className="flex border border-border focus-within:border-accent"
        >
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask the agent…"
            className="min-w-0 flex-1 bg-transparent px-4 py-3 font-mono text-xs placeholder:text-muted-foreground/60 focus:outline-none"
          />
          <button disabled={busy || !input.trim()} className="bg-accent px-5 font-mono text-[10px] uppercase tracking-widest text-accent-foreground disabled:opacity-50">
            Send
          </button>
        </form>
      </div>
    </div>
  )
}
