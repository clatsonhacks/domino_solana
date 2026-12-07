"use client"

import { useMemo, useState, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react"
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui"
import { clusterApiUrl } from "@solana/web3.js"
import { Toaster } from "@/components/ui/sonner"
import "@solana/wallet-adapter-react-ui/styles.css"

export const CLUSTER = (process.env.NEXT_PUBLIC_SOLANA_CLUSTER ?? "devnet") as "devnet" | "mainnet-beta"
export const RPC = process.env.NEXT_PUBLIC_SOLANA_RPC ?? clusterApiUrl(CLUSTER)

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(() => new QueryClient({ defaultOptions: { queries: { staleTime: 5_000 } } }))
  // Phantom, Solflare, Backpack and every other Wallet Standard wallet register themselves.
  const wallets = useMemo(() => [], [])
  return (
    <QueryClientProvider client={client}>
      <ConnectionProvider endpoint={RPC}>
        <WalletProvider wallets={wallets} autoConnect>
          <WalletModalProvider>
            {children}
            <Toaster />
          </WalletModalProvider>
        </WalletProvider>
      </ConnectionProvider>
    </QueryClientProvider>
  )
}
