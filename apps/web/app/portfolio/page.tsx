"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { useConnection, useWallet } from "@solana/wallet-adapter-react"
import { useQueryClient } from "@tanstack/react-query"
import { useWalletModal } from "@solana/wallet-adapter-react-ui"
import { toast } from "sonner"
import { apiPost, useMarkets, usePolicy, usePositions } from "@/lib/api"
import { RedeemButton } from "@/components/redeem-button"
import { AGENT_KEY, explorerTx, signAndSend } from "@/lib/wallet-tx"
import { WalletEarnings } from "@/components/earnings"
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

  // Without a wallet there is nothing to show yet: the page explains what connecting unlocks.
  const preview = !owner
  const pos = preview ? [] : positions.data?.data ?? []
  const pol = preview ? null : policy.data?.data ?? null
  const demo = !preview && !!(positions.data?.demo || policy.data?.demo)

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
            <button onClick={() => setVisible(true)} className="border border-accent px-4 py-2 font-mono text-[12px] uppercase tracking-widest text-accent hover:bg-accent hover:text-accent-foreground">
              Connect wallet to see yours
            </button>
          ) : (
            <>
              <DemoBadge show={demo} />
              <Faucet owner={owner} />
            </>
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
            <div className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground">{k}</div>
            <div className={cn("mt-2 font-display text-4xl", i === 2 && (pnl >= 0 ? "text-emerald-400" : "text-red-400"))}>{v}</div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 gap-12 xl:grid-cols-[minmax(0,1fr)_26rem]">
        <Positions pos={pos} />
        <PolicyCard pol={pol} preview={preview} />
      </div>

      {!preview && (
        <section className="mt-16">
          <h2 className="mb-1 font-display text-3xl">Earnings</h2>
          <p className="mb-4 font-mono text-[12px] text-muted-foreground">Your shares of market fees and maker results: as a chain or event owner, a backer, or the house.</p>
          <WalletEarnings />
        </section>
      )}
    </PageShell>
  )
}

/** Hook: send a transaction the API built for this wallet, then refresh the wallet's data. */
function useWalletTx() {
  const { publicKey, signTransaction } = useWallet()
  const { connection } = useConnection()
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  async function run(path: string, body: Record<string, unknown>, done: string) {
    if (!publicKey || !signTransaction) return toast.error("Connect a wallet first")
    setBusy(true)
    try {
      const r = await apiPost<{ tx: string; apiKey?: string }>(path, { owner: publicKey.toBase58(), ...body })
      if (r.apiKey) window.localStorage.setItem(AGENT_KEY, r.apiKey)
      const sig = await signAndSend(connection, signTransaction, r.tx)
      toast.success(done, { action: { label: "Explorer", onClick: () => window.open(explorerTx(sig), "_blank") } })
      await qc.invalidateQueries()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return { run, busy }
}

function Faucet({ owner }: { owner: string }) {
  const [busy, setBusy] = useState(false)
  const qc = useQueryClient()
  return (
    <button
      disabled={busy}
      onClick={async () => {
        setBusy(true)
        try {
          const r = await apiPost<{ usdc: number; sig: string }>("/api/faucet", { owner })
          toast.success(`${r.usdc} test USDC sent to your wallet`, { action: { label: "Explorer", onClick: () => window.open(explorerTx(r.sig), "_blank") } })
          await qc.invalidateQueries()
        } catch (e) {
          toast.error((e as Error).message)
        } finally {
          setBusy(false)
        }
      }}
      className="border border-border px-4 py-2 font-mono text-[12px] uppercase tracking-widest hover:border-accent hover:text-accent disabled:opacity-50"
    >
      {busy ? "Sending…" : "Get 1,000 test USDC"}
    </button>
  )
}

function Positions({ pos }: { pos: Position[] }) {
  const { data: markets } = useMarkets()
  const byId = new Map((markets?.data ?? []).map((m) => [m.id, m]))
  /** "won" | "lost" once the market has settled, "refund" if it was cancelled, else undefined (still trading). */
  const outcome = (p: Position) => {
    const m = byId.get(p.marketId)
    if (m?.status === "cancelled") return "refund"
    if (m?.status !== "settled") return undefined
    return Object.entries(p.event).every(([id, yes]) => m.events.find((e) => e.id === id)?.resolved === yes) ? "won" : "lost"
  }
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
        <table className="w-full min-w-[620px] font-mono text-[13px]">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-widest text-muted-foreground">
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
                <tr key={i} className="border-t border-border/60">
                  <td className="py-4 pr-4">
                    <Link href={`/markets/${p.marketId}`} className="text-foreground hover:text-accent">
                      {p.title}
                    </Link>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {Object.entries(p.event).map(([id, yes]) => (
                        <span key={id} className={cn("border px-1.5 py-0.5 text-[11px] uppercase tracking-wider", yes ? "border-emerald-400/50 text-emerald-300" : "border-red-400/50 text-red-300")}>
                          {id.replace(/_/g, " ")} · {yes ? "yes" : "no"}
                        </span>
                      ))}
                      {Object.keys(p.event).length > 1 && <span className="px-1 py-0.5 text-[11px] uppercase tracking-wider text-muted-foreground">path bet</span>}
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
                    {outcome(p) === "won" || outcome(p) === "refund" ? (
                      <RedeemButton marketId={p.marketId} cancelled={outcome(p) === "refund"} className="px-3 py-1.5 text-[11px]" />
                    ) : outcome(p) === "lost" ? (
                      <span className="text-[11px] uppercase tracking-widest text-red-300">Lost</span>
                    ) : (
                      <Link href={`/markets/${p.marketId}`} className="text-[11px] uppercase tracking-widest text-muted-foreground hover:text-accent">
                        Sell →
                      </Link>
                    )}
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
  const [deposit, setDeposit] = useState(25)
  // The policy arrives after the first render and changes after each signed update: follow it.
  useEffect(() => {
    if (!pol) return
    setPerTrade(pol.perTradeCap)
    setDaily(pol.dailyCap)
    setKilled(pol.killed)
  }, [pol?.address, pol?.perTradeCap, pol?.dailyCap, pol?.killed])
  const used = pol ? Math.min(1, pol.spentToday / pol.dailyCap) : 0
  const { run, busy } = useWalletTx()
  const guard = (f: () => void) => () => (preview ? toast("Connect a wallet to set up your agent") : f())

  return (
    <aside className="h-fit border border-border bg-card/60">
      <div className="flex items-center justify-between border-b border-border px-5 py-4">
        <div>
          <span className="font-mono text-[12px] uppercase tracking-[0.3em] text-accent">Agent limits</span>
          <p className="mt-1 font-mono text-[12px] text-muted-foreground">Enforced by the Solana program, not by our server</p>
        </div>
        <span className={cn("flex items-center gap-2 font-mono text-[12px] uppercase tracking-widest", killed ? "text-red-400" : "text-emerald-400")}>
          <span className={cn("h-1.5 w-1.5 rounded-full", killed ? "bg-red-400" : "bg-emerald-400 animate-pulse")} />
          {killed ? "Stopped" : "Active"}
        </span>
      </div>

      {!pol ? (
        <div className="space-y-4 px-5 py-6 font-mono text-[13px] text-muted-foreground">
          <p>You have no agent yet. Create one: fund an escrow, set caps, and the agent key can only trade inside them.</p>
          {[
            ["Escrow deposit", deposit, setDeposit, 0, 500],
            ["Per trade cap", perTrade, setPerTrade, 1, 100],
            ["Daily cap", daily, setDaily, 5, 500],
          ].map(([label, v, set, min, max]) => (
            <label key={label as string} className="block">
              <div className="mb-2 flex justify-between text-[12px] uppercase tracking-widest">
                <span>{label as string}</span>
                <span className="text-foreground">{v as number} USDC</span>
              </div>
              <input type="range" min={min as number} max={max as number} value={v as number} onChange={(e) => (set as (n: number) => void)(Number(e.target.value))} className="w-full accent-[var(--accent)]" />
            </label>
          ))}
          <button
            disabled={busy}
            onClick={guard(() => run("/api/tx/policy/create", { perTradeCap: perTrade, dailyCap: Math.max(daily, perTrade), deposit }, "Agent created: its limits now live on chain"))}
            className="w-full bg-accent py-3 text-xs uppercase tracking-widest text-accent-foreground disabled:opacity-50"
          >
            {busy ? "Waiting for your wallet…" : "Create agent policy"}
          </button>
        </div>
      ) : (
        <div className="space-y-6 px-5 py-5 font-mono text-[13px]">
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
            <div className="mb-2 flex justify-between text-[12px] uppercase tracking-widest text-muted-foreground">
              <span>Spent today</span>
              <span className="text-foreground">
                {pol.spentToday.toFixed(2)} / {pol.dailyCap} USDC
              </span>
            </div>
            <div className="h-1.5 bg-secondary">
              <div className={cn("h-full", used > 0.8 ? "bg-red-400" : "bg-accent")} style={{ width: `${used * 100}%` }} />
            </div>
            <p className="mt-2 text-[12px] text-muted-foreground">Resets at 00:00 UTC by the Solana clock.</p>
          </div>

          {[
            ["Per trade cap", perTrade, setPerTrade, 1, 100],
            ["Daily cap", daily, setDaily, 5, 500],
          ].map(([label, v, set, min, max]) => (
            <label key={label as string} className="block">
              <div className="mb-2 flex justify-between text-[12px] uppercase tracking-widest text-muted-foreground">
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
            <button disabled={busy} onClick={guard(() => run("/api/tx/policy/update", { perTradeCap: perTrade, dailyCap: Math.max(daily, perTrade) }, "Caps updated on chain"))} className="border border-border py-2.5 text-[12px] uppercase tracking-widest hover:border-accent hover:text-accent">
              Save caps
            </button>
            <button
              disabled={busy}
              onClick={guard(() => {
                const next = !killed
                void run("/api/tx/policy/update", { killed: next }, next ? "Kill switch on: the program refuses every agent trade" : "Agent resumed").then(() => setKilled(next))
              })}
              className={cn("border py-2.5 text-[12px] uppercase tracking-widest", killed ? "border-emerald-400/60 text-emerald-300" : "border-red-400/60 text-red-300 hover:bg-red-400/10")}
            >
              {killed ? "Resume" : "Kill switch"}
            </button>
          </div>
          <div className="flex gap-2">
            <button disabled={busy} onClick={guard(() => run("/api/tx/policy/deposit", { amount: deposit }, `Deposited ${deposit} USDC to the escrow`))} className="flex-1 border border-border py-2.5 text-[12px] uppercase tracking-widest hover:border-accent hover:text-accent">
              Deposit {deposit} USDC
            </button>
            <input type="number" min={1} value={deposit} onChange={(e) => setDeposit(Math.max(1, Number(e.target.value)))} className="w-20 border border-border bg-transparent px-2 text-right" />
          </div>
          <button disabled={busy} onClick={guard(() => run("/api/tx/policy/withdraw", {}, "Escrow withdrawn to your wallet"))} className="w-full text-[12px] uppercase tracking-widest text-muted-foreground hover:text-foreground">
            Withdraw escrow →
          </button>
        </div>
      )}
    </aside>
  )
}
