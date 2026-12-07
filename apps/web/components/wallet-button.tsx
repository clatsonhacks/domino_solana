"use client"

import { useWallet } from "@solana/wallet-adapter-react"
import { useWalletModal } from "@solana/wallet-adapter-react-ui"
import { cn } from "@/lib/utils"

export const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`

/** Connect button in the site's style; opens the standard wallet picker (Phantom, Solflare, ...). */
export function WalletButton({ className }: { className?: string }) {
  const { publicKey, connecting, disconnect, wallet } = useWallet()
  const { setVisible } = useWalletModal()
  const base =
    "inline-flex items-center gap-2 border px-4 py-2 font-mono text-[11px] uppercase tracking-widest transition-colors duration-200"
  if (!publicKey) {
    return (
      <button onClick={() => setVisible(true)} className={cn(base, "border-accent text-accent hover:bg-accent hover:text-accent-foreground", className)}>
        {connecting ? "Connecting…" : <><span className="sm:hidden">Connect</span><span className="hidden sm:inline">Connect wallet</span></>}
      </button>
    )
  }
  return (
    <button
      onClick={() => disconnect()}
      title="Disconnect"
      className={cn(base, "border-border text-foreground hover:border-accent hover:text-accent", className)}
    >
      {wallet?.adapter.icon && <img src={wallet.adapter.icon} alt="" className="h-3.5 w-3.5" />}
      {short(publicKey.toBase58())}
    </button>
  )
}
