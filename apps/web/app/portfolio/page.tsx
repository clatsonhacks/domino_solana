"use client"

import { useState } from "react"
import Link from "next/link"
import { useWallet } from "@solana/wallet-adapter-react"
import { useWalletModal } from "@solana/wallet-adapter-react-ui"
import { toast } from "sonner"
import { usePolicy, usePositions } from "@/lib/api"
import { DEMO_POLICY, DEMO_POSITIONS } from "@/lib/demo"
import type { AgentPolicyView, Position } from "@/lib/types"
import { PageShell, DemoBadge } from "@/components/page-shell"
import { short } from "@/components/wallet-button"
import { cn } from "@/lib/utils"

export default function PortfolioPage() {
  const { publicKey } = useWallet()
  const { setVisible } = useWalletModal()
  const owner = publicKey?.toBase58()
  const positions = usePositions(owner)
  const policy = usePolicy(owner)

  // Without a wallet, show what the page looks like with sample data.
  const preview = !owner
  const pos = preview ? DEMO_POSITIONS : positions.data?.data ?? []
  const pol = preview ? DEMO_POLICY : policy.data?.data ?? null
  const demo = preview || positions.data?.demo || policy.data?.demo

  const value = pos.reduce((a, p) => a + p.shares * p.price, 0)
  const cost = pos.reduce((a, p) => a + p.shares * p.avgPrice, 0)
  const pnl = value - cost

  return (
    <PageShell
      kicker={owner ? `Portfolio / ${short(owner)}` : "Portfolio / preview"}
      title="YOUR POSITIONS"
      aside={
        <div className="flex flex-col items-start gap-2 md:items-end">
          {preview ? (
            <button onClick={() => setVisible(true)} className="border border-accent px-4 py-2 font-mono text-[10px] uppercase tracking-widest text-accent hover:bg-accent hover:text-accent-foreground">
              Connect wallet to see yours
            </button>
          ) : (
            <DemoBadge show={demo} />
          )}
        </div>
      }
    >
      <div className="mb-14 grid grid-cols-2 gap-px border border-border/60 bg-border/60 md:grid-cols-4">
        {[
          ["Value", `${value.toFixed(2)} USDC`],
          ["Cost", `${cost.toFixed(2)} USDC`],
          ["P&L", `${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} USDC`],
          ["Open positions", String(pos.length)],
        ].map(([k, v], i) => (
          <div key={k} className="bg-background p-5">
            <div className="font-mono text-[9px] uppercase tracking-[0.3em] text-muted-foreground">{k}</div>
            <div className={cn("mt-2 font-display text-4xl", i === 2 && (pnl >= 0 ? "text-emerald-400" : "text-red-400"))}>{v}</div>
          </div>
        ))}
      </div>

      <div className="grid gap-12 xl:grid-cols-[minmax(0,1fr)_26rem]">
        <Positions pos={pos} />
        <PolicyCard pol={pol} preview={preview} />
      </div>
    </PageShell>
  )
}

function Positions({ pos }: { pos: Position[] }) {
  if (!pos.length)
    return (
      <div className="border border-dashed border-border p-10 text-center font-mono text-xs text-muted-foreground">
        No positions yet. <Link href="/markets" className="text-accent">Open a market →</Link>
      </div>
    )
  return (
    <section>
      <h2 className="mb-4 font-display text-3xl">Holdings</h2>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[620px] font-mono text-[11px]">
          <thead>
            <tr className="text-left text-[9px] uppercase tracking-widest text-muted-foreground">
              <th className="pb-3 font-normal">Bet</th>
              <th className="pb-3 font-normal text-right">Shares</th>
              <th className="pb-3 font-normal text-right">Avg</th>
              <th className="pb-3 font-normal text-right">Now</th>
              <th className="pb-3 font-normal text-right">P&L</th>
              <th className="pb-3" />
            </tr>
          </thead>
          <tbody>
            {pos.map((p, i) => {
              const pnl = p.shares * (p.price - p.avgPrice)
              return (
                <tr key={i} className="border-t border-border/40">
                  <td className="py-4 pr-4">
                    <Link href={`/markets/${p.marketId}`} className="text-foreground hover:text-accent">
                      {p.title}
                    </Link>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {Object.entries(p.event).map(([id, yes]) => (
                        <span key={id} className={cn("border px-1.5 py-0.5 text-[9px] uppercase tracking-wider", yes ? "border-emerald-400/50 text-emerald-300" : "border-red-400/50 text-red-300")}>
                          {id.replace(/_/g, " ")} · {yes ? "yes" : "no"}
                        </span>
                      ))}
                      {Object.keys(p.event).length > 1 && <span className="px-1 py-0.5 text-[9px] uppercase tracking-wider text-muted-foreground">path bet</span>}
                    </div>
                  </td>
                  <td className="py-4 text-right">{p.shares}</td>
                  <td className="py-4 text-right">{(p.avgPrice * 100).toFixed(0)}¢</td>
                  <td className="py-4 text-right">{(p.price * 100).toFixed(0)}¢</td>
                  <td className={cn("py-4 text-right", pnl >= 0 ? "text-emerald-400" : "text-red-400")}>
                    {pnl >= 0 ? "+" : ""}
                    {pnl.toFixed(2)}
                  </td>
                  <td className="py-4 pl-4 text-right">
                    <button onClick={() => toast("Sell opens the trade ticket on the market page")} className="text-[9px] uppercase tracking-widest text-muted-foreground hover:text-accent">
                      Sell
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}

function PolicyCard({ pol, preview }: { pol: AgentPolicyView | null; preview: boolean }) {
  const [perTrade, setPerTrade] = useState(pol?.perTradeCap ?? 10)
  const [daily, setDaily] = useState(pol?.dailyCap ?? 50)
  const [killed, setKilled] = useState(pol?.killed ?? false)
  const used = pol ? Math.min(1, pol.spentToday / pol.dailyCap) : 0
  const save = (what: string) => toast(preview ? "Connect a wallet to change your agent's limits" : `${what}: sign the update in your wallet`)

  return (
    <aside className="h-fit border border-border bg-card/60">
      <div className="flex items-center justify-between border-b border-border px-5 py-4">
        <div>
          <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-accent">Agent limits</span>
          <p className="mt-1 font-mono text-[10px] text-muted-foreground">Enforced by the Solana program, not by our server</p>
        </div>
        <span className={cn("flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest", killed ? "text-red-400" : "text-emerald-400")}>
          <span className={cn("h-1.5 w-1.5 rounded-full", killed ? "bg-red-400" : "bg-emerald-400 animate-pulse")} />
          {killed ? "Stopped" : "Active"}
        </span>
      </div>

      {!pol ? (
        <div className="space-y-4 px-5 py-6 font-mono text-[11px] text-muted-foreground">
          <p>You have no agent yet. Create one: fund an escrow, set caps, and the agent key can only trade inside them.</p>
          <button onClick={() => save("Create agent")} className="w-full bg-accent py-3 text-xs uppercase tracking-widest text-accent-foreground">
            Create agent policy
          </button>
        </div>
      ) : (
        <div className="space-y-6 px-5 py-5 font-mono text-[11px]">
          <dl className="space-y-2">
            {[
              ["Agent key", short(pol.agent)],
              ["Policy account", short(pol.address)],
              ["Escrow", `${pol.escrowUsdc.toFixed(2)} USDC`],
              ["Trades so far", String(pol.trades)],
              ["Markets", pol.allowedMarkets === "all" ? "Any" : `${pol.allowedMarkets.length} allowed`],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between">
                <dt className="text-muted-foreground">{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>

          <div>
            <div className="mb-2 flex justify-between text-[10px] uppercase tracking-widest text-muted-foreground">
              <span>Spent today</span>
              <span className="text-foreground">
                {pol.spentToday.toFixed(2)} / {pol.dailyCap} USDC
              </span>
            </div>
            <div className="h-1.5 bg-secondary">
              <div className={cn("h-full", used > 0.8 ? "bg-red-400" : "bg-accent")} style={{ width: `${used * 100}%` }} />
            </div>
            <p className="mt-2 text-[10px] text-muted-foreground">Resets at 00:00 UTC by the Solana clock.</p>
          </div>

          {[
            ["Per trade cap", perTrade, setPerTrade, 1, 100],
            ["Daily cap", daily, setDaily, 5, 500],
          ].map(([label, v, set, min, max]) => (
            <label key={label as string} className="block">
              <div className="mb-2 flex justify-between text-[10px] uppercase tracking-widest text-muted-foreground">
                <span>{label as string}</span>
                <span className="text-foreground">{v as number} USDC</span>
              </div>
              <input
                type="range"
                min={min as number}
                max={max as number}
                value={v as number}
                onChange={(e) => (set as (n: number) => void)(Number(e.target.value))}
                className="w-full accent-[var(--accent)]"
              />
            </label>
          ))}

          <div className="grid grid-cols-2 gap-2">
            <button onClick={() => save("Update caps")} className="border border-border py-2.5 text-[10px] uppercase tracking-widest hover:border-accent hover:text-accent">
              Save caps
            </button>
            <button
              onClick={() => {
                setKilled((k) => !k)
                save(killed ? "Resume agent" : "Kill switch")
              }}
              className={cn("border py-2.5 text-[10px] uppercase tracking-widest", killed ? "border-emerald-400/60 text-emerald-300" : "border-red-400/60 text-red-300 hover:bg-red-400/10")}
            >
              {killed ? "Resume" : "Kill switch"}
            </button>
          </div>
          <button onClick={() => save("Withdraw escrow")} className="w-full text-[10px] uppercase tracking-widest text-muted-foreground hover:text-foreground">
            Withdraw escrow →
          </button>
        </div>
      )}
    </aside>
  )
}
