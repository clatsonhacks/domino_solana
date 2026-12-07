"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { cn } from "@/lib/utils"
import { WalletButton } from "@/components/wallet-button"

const NAV = [
  { href: "/markets", label: "Markets" },
  { href: "/portfolio", label: "Portfolio" },
  { href: "/agent", label: "Agent" },
  { href: "/oracle", label: "Oracle" },
]

/** Top bar: wordmark, app navigation, network and wallet. */
export function SiteHeader() {
  const path = usePathname()
  return (
    <header className="fixed inset-x-0 top-0 z-40 border-b border-border/40 bg-background/80 backdrop-blur-sm">
      <div className="flex h-14 items-center gap-6 pl-6 md:pl-28 pr-6 md:pr-12">
        <Link href="/" className="flex items-center gap-2">
          <span className="relative h-5 w-2.5 rounded-[2px] border border-foreground/80">
            <span className="absolute inset-x-0.5 top-1/2 h-px bg-foreground/60" />
          </span>
          <span className="relative h-5 w-2.5 origin-bottom-right rotate-[24deg] rounded-[2px] border border-accent" />
          <span className="ml-1 font-display text-2xl tracking-wide">DOMINO</span>
        </Link>
        <nav className="hidden md:flex items-center gap-6">
          {NAV.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className={cn(
                "font-mono text-[11px] uppercase tracking-widest transition-colors",
                path?.startsWith(n.href) ? "text-accent" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-4">
          <span className="hidden sm:inline-flex items-center gap-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
            Devnet
          </span>
          <WalletButton />
        </div>
      </div>
    </header>
  )
}
