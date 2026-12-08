"use client"

import { useState } from "react"
import Link from "next/link"
import { useConnection, useWallet } from "@solana/wallet-adapter-react"
import { useWalletModal } from "@solana/wallet-adapter-react-ui"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { apiGet, apiPost } from "@/lib/api"
import { explorerTx, signAndSend } from "@/lib/wallet-tx"
import { cn } from "@/lib/utils"

type Role = "owner" | "house" | "backer" | "protocol"

export interface BookView {
  split: { owners: number; liquidity: number; protocol: number }
  status: "open" | "settled" | "cancelled"
  settled: boolean
  feesSoFar: number
  pool: number
  owners: { wallet: string; role: "chain" | "event"; pct: number; amount: number; claimed: boolean }[]
  house: { wallet: string; stake: number; amount: number; claimed: boolean }
  backed: number
  protocol: { amount: number; claimed: boolean }
  backing: { open: boolean; closesAt: string; deepens: boolean }
}

export interface EarningRow {
  marketId: string
  title: string
  role: string
  roleKey: Role
  index: number
  stake?: number
  pct?: number
  amount: number
  status: string
  claimable: boolean
  claimed: boolean
}

const short = (w: string) => `${w.slice(0, 4)}…${w.slice(-4)}`
const usd = (x: number) => `${x.toLocaleString(undefined, { maximumFractionDigits: 2, minimumFractionDigits: 2 })} USDC`

export const useBook = (id: string) =>
  useQuery<BookView | null>({ queryKey: ["book", id], queryFn: ({ signal }) => apiGet<BookView | null>(`/api/book/${id}`, signal), refetchInterval: 20_000, retry: 1 })

export const useEarnings = (owner?: string) =>
  useQuery<{ total: number; claimable: number; rows: EarningRow[] }>({
    queryKey: ["earnings", owner],
    enabled: !!owner,
    queryFn: ({ signal }) => apiGet(`/api/earnings/${owner}`, signal),
    refetchInterval: 30_000,
    retry: 1,
  })

/** Sign one wallet transaction the API prepared, then refresh. */
function useWalletTx() {
  const { publicKey, signTransaction } = useWallet()
  const { connection } = useConnection()
  const { setVisible } = useWalletModal()
  const qc = useQueryClient()
  const [busy, setBusy] = useState<string | null>(null)
  async function run(key: string, path: string, body: Record<string, unknown>, done: string) {
    if (!publicKey || !signTransaction) return setVisible(true)
    setBusy(key)
    try {
      const { tx } = await apiPost<{ tx: string }>(path, { ...body, owner: publicKey.toBase58() })
      const sig = await signAndSend(connection, signTransaction, tx)
      toast.success(done, { action: { label: "Explorer", onClick: () => window.open(explorerTx(sig), "_blank") } })
      await qc.invalidateQueries()
    } catch (e) {
      const msg = (e as Error).message
      // wallets report program errors by code: 0x1772 not settled, 0x1782 nothing to claim, 0x178b backing closed
      toast.error(
        /nothing to claim|0x1782/i.test(msg)
          ? "Nothing to collect for this share."
          : /BackingClosed|backing is closed|0x178b/i.test(msg)
            ? "Backing closed: the first event's window has started."
            : /NotSettled|0x1772/i.test(msg)
              ? "This market has not settled yet."
              : /insufficient funds|0x1/i.test(msg)
                ? "Not enough USDC in this wallet. Get test USDC from the faucet on your portfolio."
                : msg,
      )
    } finally {
      setBusy(null)
    }
  }
  return { publicKey, busy, run }
}

function Row({ who, what, amount, note }: { who: React.ReactNode; what: string; amount: string; note?: string }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 border-b border-border/40 py-3 last:border-b-0">
      <div className="min-w-0">
        <div className="font-mono text-[13px] text-foreground">{what}</div>
        <div className="font-mono text-[12px] text-muted-foreground">{who}</div>
      </div>
      <div className="text-right">
        <div className="font-mono text-[13px] tabular-nums text-foreground">{amount}</div>
        {note && <div className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">{note}</div>}
      </div>
    </div>
  )
}

/** The market page's "who earns" panel: the on-chain split, the stakes, backing and claims. */
export function MarketEarnings({ marketId }: { marketId: string }) {
  const { data: b, isLoading } = useBook(marketId)
  const { publicKey, busy, run } = useWalletTx()
  const [amount, setAmount] = useState("10")
  if (isLoading) return <p className="font-mono text-[13px] text-muted-foreground">Reading the earnings book…</p>
  if (!b) return <p className="border border-dashed border-border p-5 font-mono text-[13px] text-muted-foreground">This market opens its earnings book when it goes on chain.</p>
  const me = publicKey?.toBase58()
  const est = !b.settled
  const stakes = b.house.stake + b.backed
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-3 border border-border">
        {[
          ["Owners", b.split.owners, "chain + event creators"],
          ["Liquidity", b.split.liquidity, "house + backers"],
          ["Protocol", b.split.protocol, "treasury"],
        ].map(([k, v, d]) => (
          <div key={k as string} className="border-r border-border p-4 last:border-r-0">
            <div className="font-display text-3xl tabular-nums">{v}%</div>
            <div className="font-mono text-[12px] uppercase tracking-widest text-foreground/80">{k}</div>
            <div className="font-mono text-[11px] text-muted-foreground">{d}</div>
          </div>
        ))}
      </div>
      <p className="font-mono text-[13px] leading-relaxed text-muted-foreground">
        Every trade pays a fee into this market&apos;s vault. When it settles, the Solana program splits those fees as above, and the stakes behind the market maker share whatever it kept (its result after paying winners) pro rata. Fees so far: <span className="text-foreground">{usd(b.feesSoFar)}</span>.
      </p>

      <div className="border border-border px-4">
        {b.owners.map((o, i) => (
          <Row
            key={o.wallet + i}
            what={`${o.role === "chain" ? "Chain owner" : "Event owner"} · ${o.pct}% of the owners' share`}
            who={me === o.wallet ? "you" : short(o.wallet)}
            amount={usd(o.amount)}
            note={o.claimed ? "claimed" : est ? "so far" : undefined}
          />
        ))}
        <Row what={`House stake · ${usd(b.house.stake)} opening deposit`} who={me === b.house.wallet ? "you" : short(b.house.wallet)} amount={usd(b.house.amount)} note={b.house.claimed ? "claimed" : est ? "at break-even so far" : undefined} />
        <Row what={`Backers · ${usd(b.backed)} staked`} who={stakes > 0 ? `${((b.backed / stakes) * 100).toFixed(1)}% of the liquidity pool` : "none yet"} amount={usd(stakes > 0 ? (b.pool + (b.feesSoFar * b.split.liquidity) / 100) * (b.backed / stakes) : 0)} note={est ? "so far" : undefined} />
        <Row what="Protocol treasury" who="Domino" amount={usd(b.protocol.amount)} note={b.protocol.claimed ? "claimed" : est ? "so far" : undefined} />
      </div>

      {b.backing.open ? (
        <div className="border border-accent/50 bg-accent/5 p-4">
          <div className="font-mono text-[12px] uppercase tracking-widest text-accent">Back this market</div>
          <p className="mt-2 font-mono text-[13px] leading-relaxed text-muted-foreground">
            Stake USDC behind the market maker until it settles. You share its result and {b.split.liquidity}% of the fees with the house, in proportion to your stake. You can lose part of the stake if traders win more than the maker took in.
            {b.backing.deepens ? " Nobody has traded yet, so your stake also deepens the market (prices move less per trade)." : ""} Open until {new Date(b.backing.closesAt).toUTCString().slice(5, 22)} UTC.
          </p>
          <form
            className="mt-3 flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              run("back", "/api/tx/back", { market: marketId, amount: Number(amount) }, `Backed with ${amount} USDC`)
            }}
          >
            <input
              value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))}
              inputMode="decimal"
              aria-label="USDC to stake"
              className="w-24 border border-border bg-background px-3 py-2 font-mono text-base tabular-nums focus:border-accent focus:outline-none sm:w-28 sm:text-[14px]"
            />
            <span className="font-mono text-[12px] text-muted-foreground">USDC</span>
            <button disabled={busy === "back" || !(Number(amount) >= 1)} className="ml-auto whitespace-nowrap bg-accent px-4 py-2.5 font-mono text-[12px] uppercase tracking-widest text-accent-foreground disabled:opacity-60">
              {busy === "back" ? "Backing…" : publicKey ? "Back" : "Connect"}
            </button>
          </form>
        </div>
      ) : (
        b.status === "open" && <p className="font-mono text-[12px] text-muted-foreground">Backing closed when the first event&apos;s window opened.</p>
      )}

      {b.settled && me && <p className="font-mono text-[12px] text-muted-foreground">Settled. Anything this wallet earned is on <Link href="/portfolio" className="text-accent underline-offset-4 hover:underline">your portfolio</Link>, ready to claim.</p>}
    </div>
  )
}

/** Portfolio: every share of every book this wallet holds, with claim buttons once markets settle. */
export function WalletEarnings() {
  const { publicKey, busy, run } = useWalletTx()
  const { data, isLoading } = useEarnings(publicKey?.toBase58())
  if (!publicKey) return null
  if (isLoading) return <p className="font-mono text-[13px] text-muted-foreground">Reading your earnings…</p>
  const rows = data?.rows ?? []
  if (!rows.length)
    return (
      <p className="border border-dashed border-border p-5 font-mono text-[13px] leading-relaxed text-muted-foreground">
        Nothing yet. You earn by proposing a chain on <Link href="/create" className="text-accent hover:underline">Create</Link> (40% of its fees go to its owners), when a later chain reuses an event you listed first, or by backing a market before its first window opens.
      </p>
    )
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-6 font-mono text-[13px]">
        <span>
          Total <span className="tabular-nums text-foreground">{usd(data!.total)}</span>
        </span>
        <span>
          Ready to claim <span className="tabular-nums text-accent">{usd(data!.claimable)}</span>
        </span>
      </div>
      <div className="border border-border px-4">
        {rows.map((r) => {
          const key = `${r.marketId}:${r.roleKey}:${r.index}`
          return (
            <div key={key} className="grid grid-cols-1 items-center gap-2 border-b border-border/40 py-3 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:gap-4">
              <div className="min-w-0">
                <Link href={`/markets/${r.marketId}`} className="block truncate font-mono text-[13px] text-foreground hover:text-accent">
                  {r.title}
                </Link>
                <div className="font-mono text-[12px] text-muted-foreground">
                  {r.role}
                  {r.pct !== undefined ? ` · ${r.pct}% of owners' fees` : ""}
                  {r.stake !== undefined ? ` · ${usd(r.stake)} staked` : ""} · {r.status}
                </div>
              </div>
              <div className="flex items-center justify-between gap-3 sm:justify-end">
                <span className="font-mono text-[13px] tabular-nums">{usd(r.amount)}</span>
                {r.claimable ? (
                  <button
                    onClick={() => run(key, "/api/tx/claim-share", { market: r.marketId, role: r.roleKey, index: r.index }, `Claimed ${usd(r.amount)}`)}
                    disabled={busy === key}
                    className="bg-accent px-4 py-2 font-mono text-[11px] uppercase tracking-widest text-accent-foreground disabled:opacity-60"
                  >
                    {busy === key ? "Claiming…" : "Claim"}
                  </button>
                ) : (
                  <span className={cn("font-mono text-[11px] uppercase tracking-wider text-muted-foreground")}>{r.claimed ? "claimed" : r.status === "open" ? "accruing" : "—"}</span>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
