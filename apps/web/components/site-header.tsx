"use client"

import { useEffect, useState } from "react"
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

function Logo() {
  return (
    <Link href="/" className="flex shrink-0 items-center gap-2">
      <span className="relative h-5 w-2.5 rounded-[2px] border border-foreground/80">
        <span className="absolute inset-x-0.5 top-1/2 h-px bg-foreground/60" />
      </span>
      <span className="relative h-5 w-2.5 origin-bottom-right rotate-[24deg] rounded-[2px] border border-accent" />
      <span className="ml-1 font-display text-3xl tracking-wide">DOMINO</span>
    </Link>
  )
}

/** Top bar: wordmark, app navigation, create, network and wallet. On phones the links fold into a menu. */
export function SiteHeader() {
  const path = usePathname()
  const [open, setOpen] = useState(false)
  useEffect(() => setOpen(false), [path])

  const active = (href: string) => path?.startsWith(href)

  return (
    <header className="fixed inset-x-0 top-0 z-40 border-b border-border/60 bg-background/85 backdrop-blur-sm">
      <div className="flex h-16 items-center gap-8 pl-4 pr-4 md:pl-28 md:pr-12">
        <Logo />
        <nav className="hidden items-center gap-7 md:flex">
          {NAV.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className={cn(
                "relative py-1 font-mono text-[14px] font-medium uppercase tracking-widest transition-colors",
                active(n.href) ? "text-accent after:absolute after:inset-x-0 after:-bottom-1 after:h-0.5 after:rounded-full after:bg-accent" : "text-foreground/75 hover:text-foreground",
              )}
            >
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-3 md:gap-4">
          <Link
            href="/create"
            className={cn(
              "hidden items-center gap-2 whitespace-nowrap rounded-full bg-accent px-4 py-2.5 font-mono text-[13px] font-semibold uppercase tracking-widest text-white shadow-[0_0_18px_-4px_var(--accent)] transition-all hover:brightness-110 sm:inline-flex",
              active("/create") && "ring-2 ring-accent/50 ring-offset-2 ring-offset-background",
            )}
          >
            <span className="text-base leading-none">+</span> Create market
          </Link>
          <span className="hidden items-center gap-2 font-mono text-[12px] uppercase tracking-widest text-muted-foreground lg:inline-flex">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
            Devnet
          </span>
          <WalletButton className="px-3 md:px-4" />
          <button
            onClick={() => setOpen((o) => !o)}
            aria-label={open ? "Close menu" : "Open menu"}
            aria-expanded={open}
            className="flex h-9 w-9 flex-col items-center justify-center gap-1.5 border border-border md:hidden"
          >
            <span className={cn("h-px w-4 bg-foreground transition-transform", open && "translate-y-[3.5px] rotate-45")} />
            <span className={cn("h-px w-4 bg-foreground transition-transform", open && "-translate-y-[3.5px] -rotate-45")} />
          </button>
        </div>
      </div>

      {open && (
        <nav className="border-t border-border/60 bg-background md:hidden">
          {[...NAV, { href: "/create", label: "+ Create market" }].map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className={cn(
                "flex items-center justify-between border-b border-border/50 px-5 py-4 font-mono text-xs uppercase tracking-widest",
                active(n.href) ? "text-accent" : "text-foreground",
              )}
            >
              {n.label}
              <span className="text-muted-foreground">→</span>
            </Link>
          ))}
          <div className="flex items-center gap-2 px-5 py-3 font-mono text-[12px] uppercase tracking-widest text-muted-foreground">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
            Solana devnet · test USDC only
          </div>
        </nav>
      )}
    </header>
  )
}
