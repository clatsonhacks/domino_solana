"use client"

import { useState } from "react"
import { useConnection, useWallet } from "@solana/wallet-adapter-react"
import { useWalletModal } from "@solana/wallet-adapter-react-ui"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { apiPost } from "@/lib/api"
import { explorerTx, signAndSend } from "@/lib/wallet-tx"
import { cn } from "@/lib/utils"

/** Collect what a settled market owes the wallet (or the refund from a cancelled one), in one signed transaction. */
export function RedeemButton({ marketId, cancelled = false, className }: { marketId: string; cancelled?: boolean; className?: string }) {
  const { publicKey, signTransaction } = useWallet()
  const { connection } = useConnection()
  const { setVisible } = useWalletModal()
  const qc = useQueryClient()
  const [busy, setBusy] = useState(false)
  const label = cancelled ? "Refund" : "Redeem"

  async function run() {
    if (!publicKey || !signTransaction) return setVisible(true)
    setBusy(true)
    try {
      const { tx } = await apiPost<{ tx: string }>("/api/tx/redeem", { market: marketId, owner: publicKey.toBase58() })
      const sig = await signAndSend(connection, signTransaction, tx)
      toast.success(cancelled ? "Refunded to your wallet" : "Winnings sent to your wallet", { action: { label: "Explorer", onClick: () => window.open(explorerTx(sig), "_blank") } })
      await qc.invalidateQueries()
    } catch (e) {
      const msg = (e as Error).message
      toast.error(/nothing to claim/i.test(msg) ? "Nothing to collect: none of your shares were on the path that happened." : msg)
    } finally {
      setBusy(false)
    }
  }

  return (
    <button
      onClick={run}
      disabled={busy}
      className={cn("bg-accent px-4 py-2 font-mono text-[12px] uppercase tracking-widest text-accent-foreground disabled:opacity-60", className)}
    >
      {busy ? `${label}ing…` : !publicKey ? `Connect wallet to ${label.toLowerCase()}` : label}
    </button>
  )
}
