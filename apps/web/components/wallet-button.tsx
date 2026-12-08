"use client"

import { useEffect, useRef, useState } from "react"
import { useWallet } from "@solana/wallet-adapter-react"
import { useWalletModal } from "@solana/wallet-adapter-react-ui"
import { toast } from "sonner"
import { cn } from "@/lib/utils"

export const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`

/**
 * Connect button in the site's style; opens the standard wallet picker. Any Solana wallet that speaks the Wallet
 * Standard shows up there: Phantom, Solflare, Backpack, and MetaMask once its Solana account is turned on.
 * Once connected, the address opens a menu (copy, Explorer, change wallet, disconnect) instead of disconnecting.
 */
export function WalletButton({ className }: { className?: string }) {
  const { publicKey, connecting, disconnect, wallet } = useWallet()
  const { setVisible } = useWalletModal()
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false)
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false)
    document.addEventListener("mousedown", close)
    document.addEventListener("keydown", esc)
    return () => {
      document.removeEventListener("mousedown", close)
      document.removeEventListener("keydown", esc)
    }
  }, [open])

  const base =
    "inline-flex items-center gap-2 whitespace-nowrap rounded-full border px-4 py-2.5 font-mono text-[13px] uppercase tracking-widest transition-colors duration-200"
  if (!publicKey) {
    return (
      <button onClick={() => setVisible(true)} className={cn(base, "border-accent text-accent hover:bg-accent hover:text-white", className)}>
        {connecting ? "Connecting…" : <><span className="sm:hidden">Connect</span><span className="hidden sm:inline">Connect wallet</span></>}
      </button>
    )
  }

  const address = publicKey.toBase58()
  const item = "flex w-full items-center justify-between gap-6 px-4 py-3 text-left font-mono text-[13px] transition-colors hover:bg-secondary"
  return (
    <div ref={box} className="relative">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={cn(base, "border-border text-foreground hover:border-accent", open && "border-accent", className)}
      >
        {wallet?.adapter.icon && <img src={wallet.adapter.icon} alt="" className="h-4 w-4" />}
        {short(address)}
        <span className={cn("text-[11px] transition-transform", open && "rotate-180")}>▾</span>
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-50 mt-2 w-64 overflow-hidden rounded-xl border border-border bg-card shadow-2xl">
          <div className="border-b border-border px-4 py-3">
            <div className="font-mono text-[12px] uppercase tracking-widest text-muted-foreground">{wallet?.adapter.name ?? "Wallet"} · devnet</div>
            <div className="mt-1 break-all font-mono text-[13px] text-foreground">{address}</div>
          </div>
          <button role="menuitem" className={item} onClick={() => void navigator.clipboard.writeText(address).then(() => toast.success("Address copied"))}>
            Copy address <span className="text-muted-foreground">⧉</span>
          </button>
          <a role="menuitem" className={item} href={`https://explorer.solana.com/address/${address}?cluster=devnet`} target="_blank" rel="noreferrer">
            View on Explorer <span className="text-muted-foreground">↗</span>
          </a>
          <button role="menuitem" className={item} onClick={() => (setOpen(false), setVisible(true))}>
            Change wallet <span className="text-muted-foreground">⇄</span>
          </button>
          <button
            role="menuitem"
            className={cn(item, "border-t border-border text-red-300 hover:bg-red-400/10")}
            onClick={() => {
              setOpen(false)
              void disconnect()
            }}
          >
            Disconnect <span>⏻</span>
          </button>
        </div>
      )}
    </div>
  )
}
