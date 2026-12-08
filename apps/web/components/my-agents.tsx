"use client"

import { useEffect, useState } from "react"
import { toast } from "sonner"
import { API_BASE, apiPost } from "@/lib/api"
import { AGENT_KEY } from "@/lib/wallet-tx"
import { cn } from "@/lib/utils"

/** Agents made in this browser. Each has its own key; the server keeps only a hash, so the list lives here. */
interface SavedAgent {
  key: string
  name: string | null
  purpose: string | null
  address: string
  createdAt: string
}

interface AccountView {
  address: string
  name: string | null
  purpose: string | null
  usdc: string
  limits: { perTrade: string; daily: string; killed: boolean }
  today: { spent: string }
  rules: { id: string; kind: string; will?: string; status?: string[] }[]
  positions: unknown[]
}

const LIST_KEY = "domino-agents"
export const AGENTS_CHANGED = "domino-agents-changed"

const load = (): SavedAgent[] => {
  try {
    return JSON.parse(window.localStorage.getItem(LIST_KEY) ?? "[]") as SavedAgent[]
  } catch {
    return []
  }
}
const store = (list: SavedAgent[]) => window.localStorage.setItem(LIST_KEY, JSON.stringify(list))
const setActive = (key: string) => {
  window.localStorage.setItem(AGENT_KEY, key)
  window.dispatchEvent(new Event(AGENTS_CHANGED))
}

export const mcpConfig = (key?: string | null) =>
  JSON.stringify(
    { mcpServers: { domino: key ? { url: `${API_BASE}/mcp`, headers: { Authorization: `Bearer ${key}` } } : { url: `${API_BASE}/mcp` } } },
    null,
    2,
  )

/** What a new agent is called until its first chat names it (the server renames agents that were left on these). */
export const DEFAULT_TASK = "Watch the open chains and suggest trades, within its limits"
const defaultName = (n: number) => `Agent ${n}`

/** Make an agent on the server, keep its key in this browser and make it the active one (chat and MCP config). */
export async function createAgent(body: { name?: string; purpose?: string }): Promise<{ agent: SavedAgent; funding: string }> {
  const r = await apiPost<{ apiKey: string; address: string; name: string | null; purpose: string | null; createdAt: string; funding: string }>("/api/agent/account", body)
  const agent: SavedAgent = { key: r.apiKey, name: r.name, purpose: r.purpose, address: r.address, createdAt: r.createdAt }
  store([agent, ...load()])
  setActive(agent.key)
  return { agent, funding: r.funding }
}

const explorer = (a: string) => `https://explorer.solana.com/address/${a}?cluster=devnet`
const short = (s: string) => `${s.slice(0, 4)}…${s.slice(-4)}`

async function account(key: string): Promise<AccountView | null> {
  try {
    const r = await apiPost<{ ok: boolean; result: AccountView }>("/api/agent/tool", { name: "get_account", input: {} }, key)
    return r.result
  } catch {
    return null
  }
}

function copy(text: string, what: string) {
  void navigator.clipboard.writeText(text).then(() => toast.success(`${what} copied`))
}

export function MyAgents() {
  const [list, setList] = useState<SavedAgent[]>([])
  const [active, setActiveKey] = useState<string | null>(null)
  const [views, setViews] = useState<Record<string, AccountView | null>>({})
  const [name, setName] = useState(defaultName(1))
  const [purpose, setPurpose] = useState(DEFAULT_TASK)
  const [busy, setBusy] = useState(false)
  const [fresh, setFresh] = useState<string | null>(null)

  // First visit after the wallet flow made an agent: the key is in AGENT_KEY but not in the list yet.
  useEffect(() => {
    let l = load()
    const cur = window.localStorage.getItem(AGENT_KEY)
    if (cur && !l.some((a) => a.key === cur)) {
      l = [{ key: cur, name: null, purpose: null, address: "", createdAt: new Date().toISOString() }, ...l]
      store(l)
    }
    setList(l)
    setActiveKey(cur)
    setName(defaultName(l.length + 1))
    const reload = () => {
      setList(load())
      setActiveKey(window.localStorage.getItem(AGENT_KEY))
    }
    window.addEventListener(AGENTS_CHANGED, reload)
    return () => window.removeEventListener(AGENTS_CHANGED, reload)
  }, [])

  // Status of each agent (balance, caps, active rules), refreshed every 30 s like the rule checks.
  useEffect(() => {
    if (!list.length) return
    let stop = false
    const tick = async () => {
      const entries = await Promise.all(list.map(async (a) => [a.key, await account(a.key)] as const))
      if (stop) return
      setViews(Object.fromEntries(entries))
      // Fill in names and purposes the agent gave itself from its first chat.
      let changed = false
      const next = list.map((a) => {
        const v = entries.find(([k]) => k === a.key)?.[1]
        if (v && (v.name !== a.name || v.purpose !== a.purpose || v.address !== a.address)) {
          changed = true
          return { ...a, name: v.name, purpose: v.purpose, address: v.address }
        }
        return a
      })
      if (changed) {
        store(next)
        setList(next)
      }
    }
    void tick()
    const t = setInterval(tick, 30_000)
    return () => {
      stop = true
      clearInterval(t)
    }
  }, [list.map((a) => a.key).join()])

  async function create() {
    setBusy(true)
    // Left on the defaults: send nothing, so the agent names itself from its first chat.
    const n = name.trim() && name.trim() !== defaultName(list.length + 1) ? name.trim() : undefined
    const p = purpose.trim() && purpose.trim() !== DEFAULT_TASK ? purpose.trim() : undefined
    try {
      const { agent: a, funding } = await createAgent({ name: n, purpose: p })
      const next = load()
      setList(next)
      setActiveKey(a.key)
      setFresh(a.key)
      setName(defaultName(next.length + 1))
      setPurpose(DEFAULT_TASK)
      toast.success("Agent created", { description: funding })
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  function forget(key: string) {
    const next = list.filter((a) => a.key !== key)
    store(next)
    setList(next)
    if (active === key) {
      window.localStorage.removeItem(AGENT_KEY)
      window.dispatchEvent(new Event(AGENTS_CHANGED))
      setActiveKey(null)
    }
  }

  return (
    <div className="space-y-8">
      <div className="border border-border p-5">
        <span className="font-mono text-[12px] uppercase tracking-[0.3em] text-accent">New agent</span>
        <p className="mt-3 font-mono text-[13px] text-muted-foreground">
          Both fields are optional. Leave them as they are and the agent renames itself from your first chat with it. It gets its own
          Solana key, test USDC and an API key for Claude, Cursor or this chat.
        </p>
        <div className="mt-4 space-y-3">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={40}
            placeholder="Name (optional)"
            className="w-full border-2 border-border bg-secondary/50 px-3 py-2 font-mono text-[13px] outline-none focus:border-accent"
          />
          <textarea
            value={purpose}
            onChange={(e) => setPurpose(e.target.value)}
            maxLength={200}
            rows={3}
            placeholder="Its task (optional), e.g. Buy SOL follows when BTC rallies, never more than 5 USDC a trade"
            className="w-full resize-none border-2 border-border bg-secondary/50 px-3 py-2 font-mono text-[13px] outline-none focus:border-accent"
          />
          <button
            onClick={create}
            disabled={busy || !API_BASE}
            className="w-full bg-accent py-2.5 font-mono text-[12px] uppercase tracking-widest text-accent-foreground disabled:opacity-50"
          >
            {busy ? "Creating and funding…" : "Create agent"}
          </button>
        </div>
      </div>

      <div className="border border-border p-5">
        <span className="font-mono text-[12px] uppercase tracking-[0.3em] text-accent">Your agents</span>
        {!list.length ? (
          <p className="mt-3 font-mono text-[13px] text-muted-foreground">None yet in this browser. Create one above, or open an agent policy on the Portfolio page.</p>
        ) : (
          <ul className="mt-4 space-y-4">
            {list.map((a) => {
              const v = views[a.key]
              const on = active === a.key
              const rules = v?.rules ?? []
              return (
                <li key={a.key} className={cn("border p-4 font-mono text-[13px]", on ? "border-accent" : "border-border")}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate text-foreground">{a.name ?? `Agent ${list.length - list.indexOf(a)}`}</div>
                      <p className="mt-1 text-muted-foreground">{a.purpose ?? "Default task: its first chat renames it and sets one."}</p>
                    </div>
                    <span className={cn("flex shrink-0 items-center gap-1.5 text-[11px] uppercase tracking-widest", v?.limits.killed ? "text-red-400" : "text-emerald-400")}>
                      <span className={cn("h-1.5 w-1.5 rounded-full", v?.limits.killed ? "bg-red-400" : "bg-emerald-400")} />
                      {v === undefined ? "…" : v === null ? "offline" : v.limits.killed ? "stopped" : "active"}
                    </span>
                  </div>

                  {v && (
                    <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 text-[12px]">
                      <dt className="text-muted-foreground">Balance</dt>
                      <dd className="text-right">{v.usdc} USDC</dd>
                      <dt className="text-muted-foreground">Caps</dt>
                      <dd className="text-right">{v.limits.perTrade} / trade · {v.limits.daily} / day</dd>
                      <dt className="text-muted-foreground">Spent today</dt>
                      <dd className="text-right">{v.today.spent} USDC</dd>
                      <dt className="text-muted-foreground">Positions</dt>
                      <dd className="text-right">{v.positions.length}</dd>
                    </dl>
                  )}

                  {rules.length > 0 && (
                    <div className="mt-3 border-t border-border pt-3">
                      <div className="text-[11px] uppercase tracking-widest text-muted-foreground">Watching</div>
                      <ul className="mt-1 space-y-1 text-[12px]">
                        {rules.map((r) => (
                          <li key={r.id}>
                            {r.will ?? r.kind}
                            {r.status?.length ? <span className="block text-muted-foreground">{r.status.join(" · ")}</span> : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {fresh === a.key && (
                    <div className="mt-3 border border-accent/60 bg-accent/5 p-3 text-[12px]">
                      <p className="text-accent">Save this key now: the server only keeps its hash.</p>
                      <code className="mt-2 block break-all text-foreground">{a.key}</code>
                    </div>
                  )}

                  <div className="mt-3 flex flex-wrap gap-2 text-[11px] uppercase tracking-widest">
                    {!on && (
                      <button onClick={() => (setActive(a.key), setActiveKey(a.key))} className="border border-accent px-2.5 py-1.5 text-accent hover:bg-accent/10">
                        Use in chat
                      </button>
                    )}
                    {on && <span className="border border-accent bg-accent/10 px-2.5 py-1.5 text-accent">In chat</span>}
                    <button onClick={() => copy(a.key, "API key")} className="border border-border px-2.5 py-1.5 hover:border-accent hover:text-accent">
                      Copy key
                    </button>
                    <button onClick={() => copy(mcpConfig(a.key), "MCP config")} className="border border-border px-2.5 py-1.5 hover:border-accent hover:text-accent">
                      Copy MCP config
                    </button>
                    {a.address && (
                      <a href={explorer(a.address)} target="_blank" rel="noreferrer" className="border border-border px-2.5 py-1.5 hover:border-accent hover:text-accent">
                        {short(a.address)} ↗
                      </a>
                    )}
                    <button onClick={() => forget(a.key)} className="ml-auto px-1 py-1.5 text-muted-foreground hover:text-red-300">
                      Forget
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}
