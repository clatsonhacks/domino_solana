"use client"

import { Suspense, use, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { useWallet, useConnection } from "@solana/wallet-adapter-react"
import { useWalletModal } from "@solana/wallet-adapter-react-ui"
import { VersionedTransaction } from "@solana/web3.js"
import { toast } from "sonner"
import { useMarket, useMarkets, apiPost, API_BASE } from "@/lib/api"
import { branches, columnsOf, parentIndex, parentLabels, type MarketDetail } from "@/lib/types"
import { afterBuy, eventProbability, pathMask, quoteBuy } from "@/lib/lmsr"
import { PageShell, DemoBadge } from "@/components/page-shell"
import { pct } from "@/components/mini-chain"
import { Stats } from "@/components/market-stats"
import { cn } from "@/lib/utils"
import { fallbackImage, imageSrc } from "@/lib/market-image"
import { RedeemButton } from "@/components/redeem-button"
import { MarketEarnings } from "@/components/earnings"

const CLUSTER = process.env.NEXT_PUBLIC_SOLANA_CLUSTER ?? "devnet"
const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=${CLUSTER}`
const hhmm = (iso: string) => new Date(iso).toUTCString().slice(17, 22)

export default function MarketPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params)
  return (
    <Suspense fallback={<PageShell kicker="Market" title="LOADING…">{null}</PageShell>}>
      <Market id={id} />
    </Suspense>
  )
}

function Market({ id }: { id: string }) {
  const { data, isLoading, error } = useMarket(id)
  const list = useMarkets()
  const q = useSearchParams()
  const m = data?.data
  const [selected, setSelected] = useState(0)

  useEffect(() => {
    const k = Number(q.get("event"))
    if (m && Number.isInteger(k) && k >= 0 && k < m.events.length) setSelected(k)
  }, [m, q])

  if (isLoading) return <PageShell kicker="Market" title="LOADING…">{null}</PageShell>
  if (error || !m)
    return (
      <PageShell kicker="Market" title="NOT FOUND">
        <p className="font-mono text-xs text-muted-foreground">{(error as Error)?.message ?? "No such market."}</p>
      </PageShell>
    )

  const siblings = m.series ? (list.data?.data ?? []).filter((s) => s.series?.id === m.series!.id) : []

  return (
    <PageShell
      kicker={`Market / ${m.category} / ${m.events.length} events · ${m.paths.length} paths`}
      title={m.title.toUpperCase()}
      aside={
        <div className="flex flex-col items-start gap-2 md:items-end">
          <DemoBadge show={data?.demo} />
          <Stats m={m} />
        </div>
      }
    >
      {(m.image || siblings.length > 1) && (
        <div className="relative mb-10 overflow-hidden border border-border/60">
          {m.image && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={imageSrc(m.image)} alt="" loading="lazy" onError={fallbackImage(m.category, m.id)} className="h-28 w-full object-cover opacity-70 sm:h-40 md:h-56" />
          )}
          <div className={cn("flex flex-wrap items-center gap-2 p-4", m.image && "absolute inset-x-0 bottom-0 bg-gradient-to-t from-background via-background/80 to-transparent pt-12")}>
            {siblings.length > 1 && m.series && (
              <>
                <span className="mr-1 font-mono text-[11px] uppercase tracking-widest text-muted-foreground">{m.series.title}: same chain, other windows</span>
                {siblings.map((s) => (
                  <Link
                    key={s.id}
                    href={`/markets/${s.id}`}
                    className={cn(
                      "border px-2 py-1 font-mono text-[12px] tracking-wider",
                      s.id === m.id ? "border-accent text-accent" : "border-border bg-background/60 text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {s.series?.window}
                  </Link>
                ))}
              </>
            )}
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-12 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0">
          <ChainView m={m} selected={selected} onSelect={setSelected} />
        </div>
        <div className="h-fit xl:sticky xl:top-24 xl:col-start-2 xl:row-span-2 xl:row-start-1">
          {m.status === "open" || data?.demo ? <Ticket m={m} selected={selected} onSelect={setSelected} demo={!!data?.demo} /> : <Closed m={m} />}
        </div>
        <div className="min-w-0 space-y-16">
          <Paths m={m} />
          <Forecasts m={m} />
          <Settlement m={m} />
          <Section n="05" title="Who earns from this market" note="Fees and the maker's result, split by the Solana program">
            <MarketEarnings marketId={m.id} />
          </Section>
          <Activity m={m} />
        </div>
      </div>
    </PageShell>
  )
}

function Section({ n, title, children, note }: { n: string; title: string; children: React.ReactNode; note?: string }) {
  return (
    <section>
      <div className="mb-6 border-b border-border/50 pb-3 md:flex md:items-end md:justify-between md:gap-4">
        <h2 className="font-display text-3xl tracking-tight">
          <span className="mr-3 align-middle font-mono text-[12px] tracking-[0.3em] text-accent">{n}</span>
          {title}
        </h2>
        {note && <span className="mt-1 block font-mono text-[12px] text-muted-foreground">{note}</span>}
      </div>
      {children}
    </section>
  )
}

function Tile({ e, active }: { e: MarketDetail["events"][number]; active: boolean }) {
  return (
    <div
      className={cn(
        "relative h-24 w-10 shrink-0 rounded-md border bg-gradient-to-br from-secondary to-card transition-transform",
        e.resolved !== null ? "origin-bottom-right rotate-[20deg] border-border opacity-60" : active ? "border-accent" : "border-foreground/70 group-hover:-rotate-3",
      )}
    >
      <span className="absolute inset-x-1.5 top-1/2 h-px bg-foreground/40" />
      {[22, 34, 66, 78].map((t) => (
        <span key={t} className="absolute left-1/2 h-1.5 w-1.5 -translate-x-1/2 rounded-full bg-foreground/80" style={{ top: `${t}%` }} />
      ))}
    </div>
  )
}

function ChainView({ m, selected, onSelect }: { m: MarketDetail; selected: number; onSelect: (i: number) => void }) {
  const odds = (e: MarketDetail["events"][number]) => (e.resolved === null ? pct(e.probability) : e.resolved ? "YES" : "NO")
  const source = (e: MarketDetail["events"][number]) => `${e.settlement.kind === "pyth" ? "Pyth" : "News oracle"} · ${hhmm(e.windowStart)}–${hhmm(e.windowEnd)} UTC`
  const par = parentIndex(m.events)
  const tree = branches(m.events)
  return (
    <Section
      n="01"
      title={tree ? "The chain branches" : "The chain"}
      note={tree ? `One event drives several${m.events.some((x) => x.also?.length) ? ", and the branches join again" : ""}. Tap an event to trade it; when it settles, every event that depends on it reprices.` : "Tap an event to trade it. Each one moves the odds of the next."}
    >
      {/* phones: vertical list */}
      <ol className="space-y-2 md:hidden">
        {m.events.map((e, i) => {
          const link = i > 0 ? m.links[i - 1] : null
          const from = m.events[par[i]]
          return (
            <li key={e.id}>
              {link && (
                <div className="ml-5 border-l border-accent/50 py-2 pl-4 font-mono text-[12px] text-muted-foreground">
                  If {parentLabels(m.events, i) || from?.label} {m.events[i].also?.length ? "all happen" : "happens"}: <span className="text-foreground">{pct(link.ifHappened)}</span> · if not: {pct(link.ifNot)}
                </div>
              )}
              <button
                onClick={() => onSelect(i)}
                className={cn("flex w-full items-center gap-4 border p-3 text-left", selected === i ? "border-accent bg-accent/[0.06]" : "border-border/60")}
              >
                <span className="w-8 font-mono text-[12px] text-muted-foreground">{String(i + 1).padStart(2, "0")}</span>
                <span className="min-w-0 flex-1">
                  <span className="block font-mono text-[13px] uppercase tracking-wider">{e.label}</span>
                  <span className="block font-mono text-[11px] uppercase tracking-widest text-muted-foreground">{source(e)}</span>
                </span>
                <span className={cn("font-display text-3xl", e.resolved === null ? "text-accent" : "text-muted-foreground")}>{odds(e)}</span>
              </button>
            </li>
          )
        })}
      </ol>

      {/* desktop: a branching chain, column by column */}
      {tree && (
        <div className="hidden items-center gap-0 overflow-x-auto md:flex">
          {columnsOf(m.events).map((col, d) => (
            <div key={d} className="flex items-center">
              {d > 0 && <span className="mx-1 font-mono text-2xl text-accent/70">→</span>}
              <div className="flex flex-col gap-4">
                {col.map((i) => {
                  const e = m.events[i]
                  const link = i > 0 ? m.links[i - 1] : null
                  return (
                    <div key={e.id} className="flex items-stretch">
                      {link && (
                        <div className="flex w-32 shrink-0 flex-col justify-center gap-1 px-2 text-center font-mono text-[12px] text-muted-foreground">
                          <span className="line-clamp-2 text-foreground/60" title={parentLabels(m.events, i)}>
                            {e.also?.length ? "if both" : "after"} {parentLabels(m.events, i)}
                          </span>
                          <span className="text-foreground/80">if yes → {pct(link.ifHappened)}</span>
                          <span className="h-px w-full bg-gradient-to-r from-border via-accent/60 to-border" />
                          <span>if not → {pct(link.ifNot)}</span>
                        </div>
                      )}
                      <button
                        onClick={() => onSelect(i)}
                        className={cn(
                          "flex w-44 shrink-0 flex-col items-center gap-2 border p-3 transition-colors",
                          selected === i ? "border-accent bg-accent/[0.06]" : "border-border/60 hover:border-foreground/40",
                        )}
                      >
                        <span className={cn("font-display text-3xl leading-none", e.resolved === null ? "text-accent" : "text-muted-foreground")}>{odds(e)}</span>
                        <span className="text-center font-mono text-[13px] uppercase tracking-wider">{e.label}</span>
                        <span className="text-center font-mono text-[11px] uppercase tracking-widest text-muted-foreground">{source(e)}</span>
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* desktop: horizontal chain */}
      <div className={cn("hidden items-stretch gap-y-8 md:flex-wrap", !tree && "md:flex")}>
        {m.events.map((e, i) => {
          const link = i > 0 ? m.links[i - 1] : null
          return (
            <div key={e.id} className="flex items-stretch">
              {link && (
                <div className="flex w-28 shrink-0 flex-col items-center justify-center gap-1 px-2 text-center font-mono text-[12px] text-muted-foreground">
                  <span className="text-foreground/80">if it happens → {pct(link.ifHappened)}</span>
                  <span className="h-px w-full bg-gradient-to-r from-border via-accent/60 to-border" />
                  <span>if not → {pct(link.ifNot)}</span>
                </div>
              )}
              <button
                onClick={() => onSelect(i)}
                className={cn(
                  "group flex w-40 shrink-0 flex-col items-center gap-3 border p-4 transition-colors",
                  selected === i ? "border-accent bg-accent/[0.06]" : "border-border/60 hover:border-foreground/40",
                )}
              >
                <span className={cn("font-display text-4xl leading-none", e.resolved === null ? "text-accent" : "text-muted-foreground")}>{odds(e)}</span>
                <Tile e={e} active={selected === i} />
                <span className="text-center font-mono text-[13px] uppercase tracking-wider">{e.label}</span>
                <span className="text-center font-mono text-[11px] uppercase tracking-widest text-muted-foreground">{source(e)}</span>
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
    <Section n="02" title="Every way it can play out" note="One market maker prices all of them, so they always add up to 100%">
      <div className="mb-3 flex gap-4 font-mono text-[12px] text-muted-foreground">
        <span><span className="text-emerald-400">✓</span> happens</span>
        <span><span className="text-red-400">✕</span> doesn&apos;t happen</span>
      </div>
      <div className="space-y-2">
        {top.map((p) => (
          <div key={p.path} className="grid grid-cols-[minmax(0,1fr)_3.5rem] items-center gap-3">
            <div className="relative min-h-8 border border-border/60">
              <div className="absolute inset-y-0 left-0 bg-accent/20" style={{ width: `${Math.max(1, p.probability * 100)}%` }} />
              <div className="relative flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 font-mono text-[13px]">
                {p.path.split("").map((b, i) => (
                  <span key={i} className={b === "1" ? "text-foreground" : "text-muted-foreground"}>
                    <span className={b === "1" ? "text-emerald-400" : "text-red-400"}>{b === "1" ? "✓" : "✕"}</span> {m.events[i].label}
                  </span>
                ))}
              </div>
            </div>
            <span className="text-right font-mono text-xs">{pct(p.probability)}</span>
          </div>
        ))}
        {m.paths.length > top.length && <p className="font-mono text-[12px] text-muted-foreground">+ {m.paths.length - top.length} less likely paths</p>}
      </div>
    </Section>
  )
}

function Forecasts({ m }: { m: MarketDetail }) {
  const label = (id: string) => m.events.find((e) => e.id === id)?.label
  /** "BTC ↑ happens", or "ETH ↑ and SOL ↑ happen" where branches join. */
  const cause = (to: string) => {
    const l = m.links.find((x) => x.to === to)
    if (!l?.from) return "previous happens"
    const ids = [l.from, ...(l.also ?? [])]
    return `${ids.map(label).join(" and ")} ${ids.length > 1 ? "happen" : "happens"}`
  }
  const skill = (s: number | null) => (s === null ? "—" : `${s > 0 ? "+" : ""}${s.toFixed(3)}`)
  const skillColor = (s: number | null) => ((s ?? 0) > 0 ? "text-emerald-400" : (s ?? 0) < 0 ? "text-red-400" : "text-muted-foreground")
  return (
    <Section n="03" title="AI forecasters" note="Each forecast is sealed on Solana before the deadline, then scored link by link against a baseline">
      <div className="hidden md:block">
        <table className="w-full font-mono text-[13px]">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-widest text-muted-foreground">
              <th className="pb-3 font-normal">Agent</th>
              <th className="pb-3 font-normal">{m.events[0].label}</th>
              {m.links.map((l) => (
                <th key={l.to} className="pb-3 font-normal">{label(l.to)} if {cause(l.to)}</th>
              ))}
              <th className="pb-3 text-right font-normal" title="Positive means it beat the baseline">Score</th>
            </tr>
          </thead>
          <tbody>
            {m.forecasts.map((f) => (
              <tr key={f.agent} className="border-t border-border/60">
                <td className="py-3 pr-4">
                  <div className="text-foreground">{f.agent}</div>
                  <div className="text-[11px] uppercase tracking-widest text-muted-foreground">{f.role}</div>
                </td>
                <td className="py-3">{pct(f.first)}</td>
                {f.links.map((l) => (
                  <td key={l.to} className="py-3">{pct(l.ifHappened)}</td>
                ))}
                <td className={cn("py-3 text-right", skillColor(f.skill))}>{skill(f.skill)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="space-y-3 md:hidden">
        {m.forecasts.map((f) => (
          <div key={f.agent} className="border border-border/50 p-3 font-mono text-[13px]">
            <div className="flex items-baseline justify-between">
              <span className="text-foreground">{f.agent}</span>
              <span className={skillColor(f.skill)}>Score {skill(f.skill)}</span>
            </div>
            <div className="text-[11px] uppercase tracking-widest text-muted-foreground">{f.role}</div>
            <dl className="mt-2 space-y-1">
              <div className="flex justify-between gap-3">
                <dt className="text-muted-foreground">{m.events[0].label}</dt>
                <dd>{pct(f.first)}</dd>
              </div>
              {f.links.map((l) => (
                <div key={l.to} className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">{label(l.to)} if {cause(l.to)}</dt>
                  <dd>{pct(l.ifHappened)}</dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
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
            <div className="flex flex-wrap items-baseline justify-between gap-2 font-mono text-[12px] uppercase tracking-widest">
              <span className="text-muted-foreground">Event {i + 1} · {hhmm(e.windowStart)}–{hhmm(e.windowEnd)} UTC</span>
              <span className={e.settlement.kind === "pyth" ? "text-accent" : "text-foreground/85"}>
                {e.settlement.kind === "pyth" ? `Pyth · ${e.settlement.feed}` : "News oracle"}
              </span>
            </div>
            <div className="mt-2 font-display text-2xl">{e.label}</div>
            <p className="mt-2 font-mono text-[13px] leading-relaxed text-muted-foreground">{e.settlement.rule}</p>
            <p className="mt-3 font-mono text-[11px] uppercase tracking-widest text-muted-foreground">
              {e.settlement.kind === "pyth" ? "Anyone can post the price; the program checks it" : "The resolver posts a record anyone can replay"}
            </p>
          </li>
        ))}
      </ol>
    </Section>
  )
}

function Activity({ m }: { m: MarketDetail }) {
  return (
    <Section n="06" title="On-chain activity">
      {m.activity.length === 0 ? (
        <p className="border border-dashed border-border p-5 font-mono text-[13px] text-muted-foreground">No trades yet. The first buy shows up here with its Solana transaction.</p>
      ) : (
        <ul className="divide-y divide-border/40 font-mono text-[13px]">
          {m.activity.map((a, i) => (
            <li key={i} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3">
              <span className="w-14 text-[11px] uppercase tracking-widest text-accent">{a.kind}</span>
              <span className="min-w-0 flex-1 text-foreground/85">{a.text}</span>
              {a.sig && (
                <a href={explorer(a.sig)} target="_blank" rel="noreferrer" className="truncate text-muted-foreground hover:text-accent">
                  {a.sig.slice(0, 8)}…
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}

/** In place of the ticket when a market can't be traded: settled (redeem), cancelled (refund) or still waiting on forecasts. */
function Closed({ m }: { m: MarketDetail }) {
  const title = m.status === "settled" ? "Settled" : m.status === "cancelled" ? "Cancelled" : "Opening soon"
  return (
    <div className="border border-border bg-card/60 p-5 backdrop-blur-sm">
      <span className="font-mono text-[12px] uppercase tracking-[0.3em] text-accent">{title}</span>
      {m.status === "awaiting" ? (
        <p className="mt-3 font-mono text-[13px] leading-relaxed text-foreground/85">
          The AI agents price every path first; trading opens on Solana as soon as they have. The odds shown are their forecast.
        </p>
      ) : (
        <>
          <ul className="mt-4 space-y-2">
            {m.events.map((e) => (
              <li key={e.id} className="flex items-baseline justify-between gap-3 font-mono text-[13px]">
                <span className="text-foreground/90">{e.label}</span>
                <span className={cn("shrink-0 uppercase tracking-widest", e.resolved === null ? "text-muted-foreground" : e.resolved ? "text-emerald-300" : "text-red-300")}>
                  {e.resolved === null ? "void" : e.resolved ? "yes" : "no"}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-4 font-mono text-[13px] leading-relaxed text-muted-foreground">
            {m.status === "settled"
              ? "Every share on the path that happened pays 1 USDC. If you hold any, collect them in one transaction."
              : "No outcome was recorded in time, so every trader gets back what they paid."}
          </p>
          <RedeemButton marketId={m.id} cancelled={m.status === "cancelled"} className="mt-4 w-full py-3" />
        </>
      )}
    </div>
  )
}

function Ticket({ m, selected, onSelect, demo }: { m: MarketDetail; selected: number; onSelect: (i: number) => void; demo: boolean }) {
  const { publicKey, signTransaction } = useWallet()
  const { connection } = useConnection()
  const { setVisible } = useWalletModal()
  const q = useSearchParams()
  const [mode, setMode] = useState<"one" | "path">(q.get("path") === "1" ? "path" : "one")
  const [yes, setYes] = useState(true)
  const [shares, setShares] = useState(() => {
    const s = Number(q.get("shares"))
    return Number.isFinite(s) && s > 0 ? Math.floor(s) : 5
  })
  const [busy, setBusy] = useState(false)

  const ev = m.events[selected]
  const prev = selected > 0 ? m.events[selected - 1] : undefined
  const pathMode = mode === "path" && !!prev && prev.resolved === null

  const probs = useMemo(() => m.paths.map((p) => p.probability), [m.paths])
  const select = useMemo<Record<number, boolean>>(
    () => (pathMode ? { [selected - 1]: true, [selected]: true } : { [selected]: yes }),
    [pathMode, selected, yes],
  )
  const mask = useMemo(() => pathMask(m.paths, select), [m.paths, select])
  const price = eventProbability(probs, mask)
  const cost = shares > 0 ? quoteBuy(probs, mask, shares, m.liquidity) : 0
  const fee = cost * (m.feeBps / 10_000)
  const after = shares > 0 ? eventProbability(afterBuy(probs, mask, shares, m.liquidity), mask) : price
  const pYes = eventProbability(probs, pathMask(m.paths, { [selected]: true }))
  const pPrev = prev ? eventProbability(probs, pathMask(m.paths, { [selected - 1]: true })) : 1
  const ifPrev = prev && pPrev > 0 ? eventProbability(probs, pathMask(m.paths, { [selected - 1]: true, [selected]: true })) / pPrev : undefined
  const betLabel = pathMode ? `${prev!.label} AND ${ev.label}` : `${ev.label}: ${yes ? "YES" : "NO"}`

  async function buy() {
    if (!publicKey || !signTransaction) return setVisible(true)
    if (demo) return toast.error("Live trading is not connected yet, so these are sample prices. Try again soon.")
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
      const msg = (e as Error).message
      if (/insufficient funds|custom program error: 0x1\b/i.test(msg)) {
        // The token transfer failed: the wallet holds less test USDC than this buy costs.
        const owner = publicKey.toBase58()
        toast.error(`Not enough test USDC for this buy (${(cost + fee).toFixed(2)} USDC needed).`, {
          action: {
            label: "Get 1,000 USDC",
            onClick: () =>
              void apiPost<{ usdc: number }>("/api/faucet", { owner })
                .then((r) => toast.success(`${r.usdc} test USDC sent. Press buy again.`))
                .catch((err) => toast.error((err as Error).message)),
          },
        })
      } else if (/no record of a prior credit|AccountNotFound|InvalidAccountForFee/i.test(msg)) {
        toast.error("This wallet has no devnet SOL for fees. Switch the wallet to devnet and get SOL at faucet.solana.com.")
      } else {
        toast.error(msg)
      }
    } finally {
      setBusy(false)
    }
  }

  const blink = `https://dial.to/?action=solana-action:${encodeURIComponent(`${API_BASE}/api/actions/markets/${m.id}`)}`

  return (
    <div className="border border-border bg-card/60 backdrop-blur-sm">
      <div className="border-b border-border px-5 py-4">
        <span className="font-mono text-[12px] uppercase tracking-[0.3em] text-accent">Trade ticket</span>
        <div className="mt-3 grid grid-cols-2 border border-border font-mono text-[12px] uppercase tracking-widest">
          {(["one", "path"] as const).map((k) => (
            <button
              key={k}
              onClick={() => {
                setMode(k)
                if (k === "path" && selected === 0) onSelect(1)
              }}
              className={cn("py-2 transition-colors", mode === k ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:text-foreground")}
            >
              {k === "one" ? "One event" : "Path bet"}
            </button>
          ))}
        </div>
        <p className="mt-2 font-mono text-[12px] leading-relaxed text-muted-foreground">
          {mode === "one" ? "Bet on a single event, whatever happens before it." : "Bet that two events in a row both happen. Cheaper, pays only on that path."}
        </p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          {m.events.map((e, i) => (
            <button
              key={e.id}
              onClick={() => onSelect(i)}
              disabled={e.resolved !== null || (mode === "path" && i === 0)}
              className={cn(
                "border px-2 py-1 font-mono text-[12px] uppercase tracking-wider transition-colors disabled:opacity-40",
                selected === i ? "border-accent text-accent" : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              {e.label}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-5 px-5 py-5">
        {pathMode ? (
          <div className="space-y-2">
            <div className="border border-emerald-400/80 bg-emerald-400/10 p-3 text-emerald-300">
              <div className="font-mono text-[11px] uppercase tracking-widest">Both happen</div>
              <div className="font-display text-2xl tracking-wide">
                {prev!.label} → {ev.label} · {pct(price)}
              </div>
            </div>
            {ifPrev !== undefined && (
              <p className="font-mono text-[12px] text-muted-foreground">
                {ev.label} if {prev!.label} happens: <span className="text-foreground">{pct(ifPrev)}</span> (on its own: {pct(pYes)})
              </p>
            )}
          </div>
        ) : (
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
                {v ? "YES" : "NO"} {pct(v ? pYes : 1 - pYes)}
              </button>
            ))}
          </div>
        )}
        {mode === "path" && !pathMode && (
          <p className="font-mono text-[12px] text-muted-foreground">Pick an event whose previous event is still open.</p>
        )}

        <div>
          <div className="mb-2 flex justify-between font-mono text-[12px] uppercase tracking-widest text-muted-foreground">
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

        <dl className="space-y-2 border-t border-border/60 pt-4 font-mono text-[13px]">
          {[
            ["You bet on", betLabel],
            ["You pay", `${(cost + fee).toFixed(2)} USDC`],
            ["Avg price", shares ? `${((cost / shares) * 100).toFixed(1)}¢ a share` : "—"],
            ["Pays if right", `${shares.toFixed(0)} USDC`],
            ["Chance after your buy", `${(price * 100).toFixed(1)}% → ${(after * 100).toFixed(1)}%`],
          ].map(([k, v]) => (
            <div key={k} className="flex justify-between gap-4">
              <dt className="shrink-0 text-muted-foreground">{k}</dt>
              <dd className="text-right text-foreground">{v}</dd>
            </div>
          ))}
        </dl>

        <button
          onClick={buy}
          disabled={busy || shares <= 0 || ev.resolved !== null || (mode === "path" && !pathMode)}
          className="w-full bg-accent py-3 font-mono text-xs uppercase tracking-widest text-accent-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {!publicKey ? "Connect wallet to buy" : busy ? "Waiting for wallet…" : "Buy"}
        </button>

        <div className="flex items-center justify-between font-mono text-[12px] uppercase tracking-widest">
          {API_BASE ? (
            <button
              onClick={() => {
                navigator.clipboard.writeText(blink)
                toast.success("Blink link copied: anyone can trade this market from X or their wallet")
              }}
              className="text-muted-foreground hover:text-accent"
            >
              Share as Blink ↗
            </button>
          ) : (
            <span />
          )}
        </div>
      </div>
    </div>
  )
}
