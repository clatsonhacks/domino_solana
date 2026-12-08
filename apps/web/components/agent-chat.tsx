"use client"

import { useEffect, useRef, useState } from "react"
import Link from "next/link"
import { toast } from "sonner"
import { apiPost, ApiError } from "@/lib/api"
import { cn } from "@/lib/utils"
import { agentKey } from "@/lib/wallet-tx"
import { Markdown } from "@/components/markdown"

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
  /** What the user might say next (from the agent), offered as one-tap replies under the latest answer. */
  next?: string[]
  /** A page that can finish the job, shown under the reply. */
  link?: { href: string; label: string }
}

/** "create a market on X", "open a market where …", "make me a market about …" */
const CREATE = /\b(?:create|open|make|launch|start|set up|draft|build|propose)\s+(?:me\s+)?(?:a\s+|an\s+|new\s+)*(?:prediction\s+)?(?:market|chain)\b/i

/** What the market should be about: the words after "on / about / for / where / that", else the whole message. */
function createTopic(text: string) {
  const m = CREATE.exec(text)
  if (!m) return undefined
  const after = text.slice(m.index + m[0].length).replace(/^\s*(?::|on|about|for|where|that|when|if|with)\b\s*/i, "").trim()
  return after || text
}

/** Only for an empty chat: after the first answer, the agent suggests what to say next. */
const STARTERS = ["I want exposure to SOL this week", "Is gold a good bet right now?", "What are my agent's positions?"]

const OFFLINE =
  "I can't reach the markets right now, so I can't trade or read live prices. Try again in a minute. Meanwhile, every market page shows its odds and the forecasters’ view."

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
    const topic = createTopic(content)
    if (topic) {
      setMessages([
        ...next,
        {
          role: "assistant",
          content: "The Create page drafts markets from a description like this one. It picks the price feed or the news oracle and the time windows; you can change anything before it goes on chain.",
          link: { href: `/create?about=${encodeURIComponent(topic)}`, label: "Draft it on the Create page →" },
        },
      ])
      return
    }
    setBusy(true)
    try {
      const r = await apiPost<{ reply: string; steps: Step[]; next?: string[] }>("/api/agent/chat", {
        messages: next.map(({ role, content }) => ({ role, content })),
      }, agentKey())
      setMessages([...next, { role: "assistant", content: r.reply, steps: r.steps, next: r.next }])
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
          <p className="font-mono text-[13px] leading-relaxed text-muted-foreground">
            Ask about any chain, or tell the agent what to do when something happens. It trades from its own key and the Solana program refuses anything past your limits.
          </p>
        )}
        {messages.map((m, i) => (
          <div key={i} className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}>
            <div className={cn("max-w-[44rem]", m.role === "user" && "border border-border/80 bg-secondary/60 px-4 py-3")}>
              {m.role === "assistant" && (
                <div className="mb-2 flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.3em] text-accent">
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
                      className={cn("border px-2 py-0.5 font-mono text-[11px] uppercase tracking-wider", s.ok ? "border-border text-muted-foreground" : "border-red-400/50 text-red-300")}
                    >
                      {s.ok ? "✓" : "✕"} {s.tool}
                    </span>
                  ))}
                </div>
              )}
              {m.role === "assistant" ? (
                <Markdown text={m.content} />
              ) : (
                <p className="whitespace-pre-wrap font-mono text-[13px] leading-relaxed text-foreground/90">{m.content}</p>
              )}
              {m.link && (
                <Link href={m.link.href} className="mt-3 inline-block border border-accent px-3 py-1.5 font-mono text-[12px] uppercase tracking-widest text-accent hover:bg-accent hover:text-accent-foreground">
                  {m.link.label}
                </Link>
              )}
            </div>
          </div>
        ))}
        {!busy && (() => {
          const last = messages[messages.length - 1]
          const options = messages.length === 0 ? STARTERS : last?.role === "assistant" ? last.next ?? [] : []
          if (!options.length) return null
          return (
            <div className="flex flex-col items-end gap-2 pt-1">
              {messages.length > 0 && <span className="font-mono text-[11px] uppercase tracking-[0.25em] text-muted-foreground">Reply with</span>}
              {options.map((s) => (
                <button
                  key={s}
                  onClick={() => send(s)}
                  className="group flex max-w-full items-center gap-3 rounded-lg bg-white px-4 py-2.5 text-left font-mono text-[13px] text-black shadow-sm transition-transform hover:-translate-x-0.5 active:scale-[0.98]"
                >
                  <span className="min-w-0">{s}</span>
                  <span aria-hidden className="shrink-0 text-black/50 transition-colors group-hover:text-black">→</span>
                </button>
              ))}
            </div>
          )
        })()}
        {busy && <div className="animate-pulse font-mono text-[12px] uppercase tracking-widest text-muted-foreground">Agent is reading the chain…</div>}
        <div ref={end} />
      </div>

      <div className={cn("border-t border-border", compact ? "p-3" : "p-4")}>
        <label htmlFor={compact ? "agent-input-compact" : "agent-input"} className="mb-2 block font-mono text-[12px] uppercase tracking-[0.25em] text-foreground/80">
          Message the agent
        </label>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            send(input)
          }}
          className="flex items-center border-2 border-foreground/25 bg-secondary/50 transition-colors hover:border-foreground/40 focus-within:border-accent focus-within:bg-secondary/80"
        >
          <span aria-hidden className="pl-4 font-mono text-sm text-accent">›</span>
          <input
            id={compact ? "agent-input-compact" : "agent-input"}
            value={input}
            autoFocus={!compact}
            autoComplete="off"
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask or tell the agent…"
            className="min-w-0 flex-1 bg-transparent px-3 py-3.5 font-mono text-[14px] text-foreground caret-accent placeholder:text-muted-foreground focus:outline-none"
          />
          <button
            disabled={busy || !input.trim()}
            className="m-1.5 flex items-center gap-2 bg-accent px-5 py-2.5 font-mono text-[12px] uppercase tracking-widest text-accent-foreground disabled:cursor-not-allowed disabled:opacity-60"
          >
            Send <span aria-hidden>↵</span>
          </button>
        </form>
      </div>
    </div>
  )
}
