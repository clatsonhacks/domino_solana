"use client"

import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { apiPost, ApiError, API_BASE } from "@/lib/api"
import { PageShell, DemoBadge } from "@/components/page-shell"
import { cn } from "@/lib/utils"

interface Step {
  tool: string
  input: unknown
  ok: boolean
  output: unknown
}
interface Msg {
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

const SAMPLE: Msg[] = [
  { role: "user", content: "I want exposure to SOL this week. What chain drives it?" },
  {
    role: "assistant",
    content:
      "The live chain is SOL ↓ 1% → BTC ↓ 0.5% → ETH ↓ 1% (closes 17:00 UTC). SOL ↓ is at 42%. If it happens, BTC ↓ goes from 36% to 68%, so the cheapest way to bet on a SOL sell-off spreading is the path bet BTC ↓ only if SOL ↓: 3 shares cost about 0.87 USDC and pay 3 USDC. Forecasters lean the same way (crypto-flow 47%, baseline 46%). Want me to buy 3 shares? That is inside your 10 USDC per-trade cap.",
    steps: [
      { tool: "advise", input: { goal: "exposure to SOL" }, ok: true, output: "chain sol-btc-eth" },
      { tool: "quote", input: { market: "SOL slides → BTC follows → ETH follows", event: { sol_down: true, btc_down: true }, shares: 3 }, ok: true, output: { cost: 0.87 } },
      { tool: "get_account", input: {}, ok: true, output: { perTradeCap: 10, dailyLeft: 32.6 } },
    ],
  },
]

export default function AgentPage() {
  const [messages, setMessages] = useState<Msg[]>(SAMPLE)
  const [input, setInput] = useState("")
  const [busy, setBusy] = useState(false)
  const [demo, setDemo] = useState(false)
  const end = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (messages.length > SAMPLE.length) end.current?.scrollIntoView({ behavior: "smooth", block: "end" })
  }, [messages.length])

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
      if (e instanceof ApiError && e.status === 0) {
        setDemo(true)
        setMessages([...next, { role: "assistant", content: "The API is offline, so I can't read markets right now. Start it with `pnpm dev:api` and ask again." }])
      } else toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <PageShell kicker="Agent / trades within your on-chain limits" title="ASK THE AGENT" aside={<DemoBadge show={demo} />}>
      <div className="grid gap-12 xl:grid-cols-[minmax(0,1fr)_22rem]">
        <section className="flex min-h-[60vh] flex-col border border-border bg-card/40">
          <div className="flex-1 space-y-6 overflow-y-auto p-6">
            {messages.map((m, i) => (
              <div key={i} className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}>
                <div className={cn("max-w-[44rem]", m.role === "user" ? "border border-border/80 bg-secondary/60 px-4 py-3" : "")}>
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
            {busy && <div className="font-mono text-[10px] uppercase tracking-widest text-muted-foreground animate-pulse">Agent is reading the chain…</div>}
            <div ref={end} />
          </div>

          <div className="border-t border-border p-4">
            <div className="mb-3 flex flex-wrap gap-2">
              {SUGGESTIONS.map((s) => (
                <button key={s} onClick={() => send(s)} className="border border-border/70 px-2.5 py-1 font-mono text-[10px] text-muted-foreground hover:border-accent hover:text-accent">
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
                placeholder="Ask about a chain, or tell the agent what to do when something happens"
                className="flex-1 bg-transparent px-4 py-3 font-mono text-xs placeholder:text-muted-foreground/60 focus:outline-none"
              />
              <button disabled={busy || !input.trim()} className="bg-accent px-6 font-mono text-[10px] uppercase tracking-widest text-accent-foreground disabled:opacity-50">
                Send
              </button>
            </form>
          </div>
        </section>

        <aside className="space-y-8">
          <div className="border border-border p-5">
            <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-accent">What it can do</span>
            <ul className="mt-4 space-y-3 font-mono text-[11px] text-muted-foreground">
              <li><span className="text-foreground">Advise</span>: turns a goal into the chain that drives it, with odds and costs.</li>
              <li><span className="text-foreground">Trade</span>: buys and sells from its own key, refused on chain past your caps.</li>
              <li><span className="text-foreground">Watch</span>: “if X then Y happens, buy Z”, checked every 30 seconds.</li>
              <li><span className="text-foreground">Listen</span>: reads the news oracle and flags headlines that move your chains.</li>
            </ul>
          </div>
          <div className="border border-border p-5">
            <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-accent">Use it from Claude or Cursor</span>
            <p className="mt-3 font-mono text-[11px] text-muted-foreground">The same tools are an MCP server. Add it to your client:</p>
            <pre className="mt-3 overflow-x-auto bg-secondary/60 p-3 font-mono text-[10px] text-foreground/80">{`{
  "mcpServers": {
    "domino": {
      "url": "${API_BASE}/mcp"
    }
  }
}`}</pre>
          </div>
        </aside>
      </div>
    </PageShell>
  )
}
