"use client"

import { use, useMemo, useState } from "react"
import Link from "next/link"
import { useWallet, useConnection } from "@solana/wallet-adapter-react"
import { useWalletModal } from "@solana/wallet-adapter-react-ui"
import { VersionedTransaction } from "@solana/web3.js"
import { toast } from "sonner"
import { useMarket, apiPost, API_BASE } from "@/lib/api"
import type { MarketDetail } from "@/lib/types"
import { afterBuy, eventProbability, pathMask, quoteBuy } from "@/lib/lmsr"
import { PageShell, DemoBadge } from "@/components/page-shell"
import { pct } from "@/components/mini-chain"
import { cn } from "@/lib/utils"

const CLUSTER = process.env.NEXT_PUBLIC_SOLANA_CLUSTER ?? "devnet"
const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=${CLUSTER}`

export default function MarketPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params)
  const { data, isLoading, error } = useMarket(id)
  const m = data?.data
  const [selected, setSelected] = useState(0)

  if (isLoading) return <PageShell kicker="Market" title="LOADING…">{null}</PageShell>
  if (error || !m)
    return (
      <PageShell kicker="Market" title="NOT FOUND">
        <p className="font-mono text-xs text-muted-foreground">{(error as Error)?.message ?? "No such market."}</p>
      </PageShell>
    )

  return (
    <PageShell
      kicker={`Market / ${m.category} / ${m.events.length} events · ${m.paths.length} paths`}
      title={m.title.toUpperCase()}
      aside={
        <div className="flex flex-col items-start gap-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground md:items-end">
          <DemoBadge show={data?.demo} />
          <span>
            <span className="text-foreground">{m.volume.toLocaleString()} USDC</span> traded · {m.traders} traders
          </span>
          <span>b = {m.liquidity} USDC · fee {(m.feeBps / 100).toFixed(2)}% · maker locked {m.subsidy} USDC</span>
        </div>
      }
    >
      <div className="grid gap-12 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="space-y-16 min-w-0">
          <ChainView m={m} selected={selected} onSelect={setSelected} />
          <Paths m={m} />
          <Forecasts m={m} />
          <Settlement m={m} />
          <Activity m={m} />
        </div>
        <div className="xl:sticky xl:top-24 h-fit">
          <Ticket m={m} selected={selected} onSelect={setSelected} demo={!!data?.demo} />
        </div>
      </div>
    </PageShell>
  )
}

function Section({ n, title, children, note }: { n: string; title: string; children: React.ReactNode; note?: string }) {
  return (
    <section>
      <div className="mb-6 flex items-end justify-between gap-4 border-b border-border/50 pb-3">
        <h2 className="font-display text-3xl tracking-tight">
          <span className="mr-3 font-mono text-[10px] tracking-[0.3em] text-accent align-middle">{n}</span>
          {title}
        </h2>
        {note && <span className="hidden md:block font-mono text-[10px] text-muted-foreground">{note}</span>}
      </div>
      {children}
    </section>
  )
}

function ChainView({ m, selected, onSelect }: { m: MarketDetail; selected: number; onSelect: (i: number) => void }) {
  return (
    <Section n="01" title="The chain" note="Click an event to trade it">
      <div className="-mx-6 flex items-stretch gap-y-8 overflow-x-auto px-6 pb-2 md:mx-0 md:flex-wrap md:px-0">
        {m.events.map((e, i) => {
          const link = i > 0 ? m.links[i - 1] : null
          return (
            <div key={e.id} className="flex items-stretch">
              {link && (
                <div className="flex w-28 shrink-0 flex-col items-center justify-center gap-1 px-2 font-mono text-[10px] text-muted-foreground">
                  <span className="text-foreground/80">if yes → {pct(link.ifHappened)}</span>
                  <span className="h-px w-full bg-gradient-to-r from-border via-accent/60 to-border" />
                  <span>if no → {pct(link.ifNot)}</span>
                </div>
              )}
              <button
                onClick={() => onSelect(i)}
                className={cn(
                  "group flex w-36 shrink-0 flex-col items-center gap-3 border p-4 transition-colors",
                  selected === i ? "border-accent bg-accent/[0.06]" : "border-border/60 hover:border-foreground/40",
                )}
              >
                <span className={cn("font-display text-4xl leading-none", e.resolved === null ? "text-accent" : "text-muted-foreground")}>
                  {e.resolved === null ? pct(e.probability) : e.resolved ? "YES" : "NO"}
                </span>
                <div
                  className={cn(
                    "relative h-24 w-10 rounded-md border bg-gradient-to-br from-secondary to-card transition-transform",
                    e.resolved !== null ? "rotate-[20deg] origin-bottom-right border-border opacity-60" : "border-foreground/70 group-hover:-rotate-3",
                  )}
                >
                  <span className="absolute inset-x-1.5 top-1/2 h-px bg-foreground/40" />
                  {[22, 34, 66, 78].map((t) => (
                    <span key={t} className="absolute left-1/2 h-1.5 w-1.5 -translate-x-1/2 rounded-full bg-foreground/80" style={{ top: `${t}%` }} />
                  ))}
                </div>
                <span className="text-center font-mono text-[11px] uppercase tracking-wider">{e.label}</span>
                <span className="font-mono text-[9px] uppercase tracking-widest text-muted-foreground">
                  {e.settlement.kind === "pyth" ? "Pyth" : "News oracle"} · {new Date(e.windowEnd).toUTCString().slice(17, 22)} UTC
                </span>
              </button>
            </div>
          )
        })}
      </div>
    </Section>
  )
}

function Paths({ m }: { m: MarketDetail }) {
  const top = m.paths.slice(0, 8)
  return (
    <Section n="02" title="Every path" note="One market maker prices all of them; they always sum to 100%">
      <div className="space-y-2">
        {top.map((p) => (
          <div key={p.path} className="grid grid-cols-[minmax(0,1fr)_4rem] items-center gap-4">
            <div className="relative h-8 border border-border/40">
              <div className="absolute inset-y-0 left-0 bg-accent/20" style={{ width: `${Math.max(1, p.probability * 100)}%` }} />
              <div className="relative flex h-full items-center gap-3 px-3 font-mono text-[11px]">
                {p.path.split("").map((b, i) => (
                  <span key={i} className={b === "1" ? "text-foreground" : "text-muted-foreground line-through decoration-muted-foreground/60"}>
                    {m.events[i].label}
                  </span>
                ))}
              </div>
            </div>
            <span className="text-right font-mono text-xs">{pct(p.probability)}</span>
          </div>
        ))}
        {m.paths.length > top.length && (
          <p className="font-mono text-[10px] text-muted-foreground">+ {m.paths.length - top.length} less likely paths</p>
        )}
      </div>
    </Section>
  )
}

function Forecasts({ m }: { m: MarketDetail }) {
  return (
    <Section n="03" title="AI forecasters" note="Sealed on Solana before the deadline; graded per link against the baseline">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] font-mono text-[11px]">
          <thead>
            <tr className="text-left text-[9px] uppercase tracking-widest text-muted-foreground">
              <th className="pb-3 font-normal">Agent</th>
              <th className="pb-3 font-normal">{m.events[0].label}</th>
              {m.links.map((l) => (
                <th key={l.to} className="pb-3 font-normal">{m.events.find((e) => e.id === l.to)?.label} | yes</th>
              ))}
              <th className="pb-3 font-normal text-right">Skill</th>
            </tr>
          </thead>
          <tbody>
            {m.forecasts.map((f) => (
              <tr key={f.agent} className="border-t border-border/40">
                <td className="py-3 pr-4">
                  <div className="text-foreground">{f.agent}</div>
                  <div className="text-[9px] uppercase tracking-widest text-muted-foreground">{f.role}</div>
                </td>
                <td className="py-3">{pct(f.first)}</td>
                {f.links.map((l) => (
                  <td key={l.to} className="py-3">{pct(l.ifHappened)}</td>
                ))}
                <td className={cn("py-3 text-right", (f.skill ?? 0) > 0 ? "text-emerald-400" : (f.skill ?? 0) < 0 ? "text-red-400" : "text-muted-foreground")}>
                  {f.skill === null ? "—" : `${f.skill > 0 ? "+" : ""}${f.skill.toFixed(3)}`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Section>
  )
}

function Settlement({ m }: { m: MarketDetail }) {
  return (
    <Section n="04" title="How it settles">
      <ol className="grid gap-4 md:grid-cols-2">
        {m.events.map((e, i) => (
          <li key={e.id} className="border border-border/50 p-4">
            <div className="flex items-baseline justify-between font-mono text-[10px] uppercase tracking-widest">
              <span className="text-muted-foreground">Event {i + 1}</span>
              <span className={e.settlement.kind === "pyth" ? "text-accent" : "text-foreground/70"}>
                {e.settlement.kind === "pyth" ? `Pyth · ${e.settlement.feed}` : "News oracle"}
              </span>
            </div>
            <div className="mt-2 font-display text-2xl">{e.label}</div>
            <p className="mt-2 font-mono text-[11px] leading-relaxed text-muted-foreground">{e.settlement.rule}</p>
            <p className="mt-3 font-mono text-[9px] uppercase tracking-widest text-muted-foreground/70">
              {e.settlement.kind === "pyth" ? "Permissionless: anyone posts the print, the program checks it" : "Resolver posts the hash of a replayable settlement record"}
            </p>
          </li>
        ))}
      </ol>
    </Section>
  )
}

function Activity({ m }: { m: MarketDetail }) {
  return (
    <Section n="05" title="On-chain activity">
      <ul className="divide-y divide-border/40 font-mono text-[11px]">
        {m.activity.map((a, i) => (
          <li key={i} className="flex items-center gap-4 py-3">
            <span className="w-14 text-[9px] uppercase tracking-widest text-accent">{a.kind}</span>
            <span className="flex-1 text-foreground/85">{a.text}</span>
            <span className="text-muted-foreground">{a.sig}</span>
          </li>
        ))}
      </ul>
    </Section>
  )
}

function Ticket({ m, selected, onSelect, demo }: { m: MarketDetail; selected: number; onSelect: (i: number) => void; demo: boolean }) {
  const { publicKey, signTransaction } = useWallet()
  const { connection } = useConnection()
  const { setVisible } = useWalletModal()
  const [yes, setYes] = useState(true)
  const [onlyIfPrev, setOnlyIfPrev] = useState(false)
  const [shares, setShares] = useState(5)
  const [busy, setBusy] = useState(false)

  const probs = useMemo(() => {
    // paths are sorted by probability; index them by path string in state order for the math
    return m.paths.map((p) => p.probability)
  }, [m.paths])
  const select = useMemo(() => {
    const s: Record<number, boolean> = { [selected]: yes }
    if (onlyIfPrev && selected > 0) s[selected - 1] = true
    return s
  }, [selected, yes, onlyIfPrev])
  const mask = useMemo(() => pathMask(m.paths, select), [m.paths, select])
  const price = eventProbability(probs, mask)
  const cost = shares > 0 ? quoteBuy(probs, mask, shares, m.liquidity) : 0
  const fee = cost * (m.feeBps / 10_000)
  const after = shares > 0 ? eventProbability(afterBuy(probs, mask, shares, m.liquidity), mask) : price
  const ev = m.events[selected]

  async function buy() {
    if (!publicKey || !signTransaction) return setVisible(true)
    if (demo) return toast.error("The API is offline, so this is demo data: start the API to trade on devnet.")
    setBusy(true)
    try {
      const { tx } = await apiPost<{ tx: string }>("/api/tx/buy", {
        market: m.id,
        owner: publicKey.toBase58(),
        select: Object.fromEntries(Object.entries(select).map(([i, v]) => [m.events[Number(i)].id, v])),
        shares,
        maxCost: (cost + fee) * 1.02,
      })
      const signed = await signTransaction(VersionedTransaction.deserialize(Uint8Array.from(atob(tx), (c) => c.charCodeAt(0))))
      const sig = await connection.sendRawTransaction(signed.serialize())
      toast.success("Order sent", { action: { label: "Explorer", onClick: () => window.open(explorer(sig), "_blank") } })
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const blink = `https://dial.to/?action=solana-action:${encodeURIComponent(`${API_BASE}/api/actions/markets/${m.id}`)}`

  return (
    <div className="border border-border bg-card/60 backdrop-blur-sm">
      <div className="border-b border-border px-5 py-4">
        <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-accent">Trade ticket</span>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {m.events.map((e, i) => (
            <button
              key={e.id}
              onClick={() => onSelect(i)}
              disabled={e.resolved !== null}
              className={cn(
                "border px-2 py-1 font-mono text-[10px] uppercase tracking-wider transition-colors disabled:opacity-40",
                selected === i ? "border-accent text-accent" : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              {e.label}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-5 px-5 py-5">
        <div className="grid grid-cols-2 gap-2">
          {[true, false].map((v) => (
            <button
              key={String(v)}
              onClick={() => setYes(v)}
              className={cn(
                "border py-3 font-display text-2xl tracking-wide transition-colors",
                yes === v ? (v ? "border-emerald-400/80 bg-emerald-400/10 text-emerald-300" : "border-red-400/80 bg-red-400/10 text-red-300") : "border-border text-muted-foreground",
              )}
            >
              {v ? "YES" : "NO"} {pct(eventProbability(probs, pathMask(m.paths, { ...select, [selected]: v })))}
            </button>
          ))}
        </div>

        {selected > 0 && (
          <label className="flex cursor-pointer items-start gap-3 font-mono text-[11px] text-muted-foreground">
            <input type="checkbox" checked={onlyIfPrev} onChange={(e) => setOnlyIfPrev(e.target.checked)} className="mt-0.5 accent-[var(--accent)]" />
            <span>
              Only if <span className="text-foreground">{m.events[selected - 1].label}</span> happens first (a path bet: cheaper, pays only on that path)
            </span>
          </label>
        )}

        <div>
          <div className="mb-2 flex justify-between font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
            <span>Shares</span>
            <span>1 share pays 1 USDC</span>
          </div>
          <div className="flex items-center border border-border">
            <button onClick={() => setShares((s) => Math.max(1, s - 1))} className="px-4 py-2 font-mono text-muted-foreground hover:text-foreground">−</button>
            <input
              type="number"
              min={1}
              value={shares}
              onChange={(e) => setShares(Math.max(0, Number(e.target.value)))}
              className="w-full bg-transparent py-2 text-center font-mono text-sm focus:outline-none"
            />
            <button onClick={() => setShares((s) => s + 1)} className="px-4 py-2 font-mono text-muted-foreground hover:text-foreground">+</button>
          </div>
        </div>

        <dl className="space-y-2 border-t border-border/60 pt-4 font-mono text-[11px]">
          {[
            ["You pay", `${(cost + fee).toFixed(2)} USDC`],
            ["Avg price", shares ? `${((cost / shares) * 100).toFixed(1)}¢` : "—"],
            ["Pays if right", `${shares.toFixed(0)} USDC`],
            ["Chance after", `${(price * 100).toFixed(1)}% → ${(after * 100).toFixed(1)}%`],
          ].map(([k, v]) => (
            <div key={k} className="flex justify-between">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="text-foreground">{v}</dd>
            </div>
          ))}
        </dl>

        <button
          onClick={buy}
          disabled={busy || shares <= 0 || ev.resolved !== null}
          className="w-full bg-accent py-3 font-mono text-xs uppercase tracking-widest text-accent-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {!publicKey ? "Connect wallet to buy" : busy ? "Waiting for wallet…" : `Buy ${yes ? "YES" : "NO"} · ${ev.label}`}
        </button>

        <div className="flex items-center justify-between font-mono text-[10px] uppercase tracking-widest">
          <button
            onClick={() => {
              navigator.clipboard.writeText(blink)
              toast.success("Blink link copied: anyone can trade this market from X or their wallet")
            }}
            className="text-muted-foreground hover:text-accent"
          >
            Share as Blink ↗
          </button>
          <Link href="/agent" className="text-muted-foreground hover:text-accent">
            Ask the agent →
          </Link>
        </div>
      </div>
    </div>
  )
}
