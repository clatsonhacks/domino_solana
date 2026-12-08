"use client"

import { useRef, useEffect } from "react"
import gsap from "gsap"
import { ScrollTrigger } from "gsap/ScrollTrigger"

gsap.registerPlugin(ScrollTrigger)

export function ColophonSection() {
  const sectionRef = useRef<HTMLElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const footerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!sectionRef.current) return

    const ctx = gsap.context(() => {
      // Header slide in
      if (headerRef.current) {
        gsap.from(headerRef.current, {
          x: -60,
          opacity: 0,
          duration: 1,
          ease: "power3.out",
          scrollTrigger: {
            trigger: headerRef.current,
            start: "top 85%",
            toggleActions: "play none none reverse",
          },
        })
      }

      // Grid columns fade up with stagger
      if (gridRef.current) {
        const columns = gridRef.current.querySelectorAll(":scope > div")
        gsap.from(columns, {
          y: 40,
          opacity: 0,
          duration: 0.8,
          stagger: 0.1,
          ease: "power3.out",
          scrollTrigger: {
            trigger: gridRef.current,
            start: "top 85%",
            toggleActions: "play none none reverse",
          },
        })
      }

      // Footer fade in
      if (footerRef.current) {
        gsap.from(footerRef.current, {
          y: 20,
          opacity: 0,
          duration: 0.8,
          ease: "power3.out",
          scrollTrigger: {
            trigger: footerRef.current,
            start: "top 95%",
            toggleActions: "play none none reverse",
          },
        })
      }
    }, sectionRef)

    return () => ctx.revert()
  }, [])

  return (
    <section
      ref={sectionRef}
      id="colophon"
      className="relative py-32 pl-6 md:pl-28 pr-6 md:pr-12 border-t border-border/50"
    >
      {/* Section header */}
      <div ref={headerRef} className="mb-16">
        <span className="font-mono text-[12px] uppercase tracking-[0.3em] text-accent">04 / Stack</span>
        <h2 className="mt-4 font-display text-5xl md:text-7xl tracking-tight">UNDER THE HOOD</h2>
      </div>

      {/* Multi-column layout */}
      <div ref={gridRef} className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-8 md:gap-12">
        <div className="col-span-1">
          <h4 className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground mb-4">Programs</h4>
          <ul className="space-y-2">
            <li className="font-mono text-xs text-foreground/80">domino_market</li>
            <li className="font-mono text-xs text-foreground/80">domino_registry</li>
            <li className="font-mono text-xs text-foreground/80">domino_treasury</li>
          </ul>
        </div>
        <div className="col-span-1">
          <h4 className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground mb-4">Settlement</h4>
          <ul className="space-y-2">
            <li className="font-mono text-xs text-foreground/80">Pyth (on-chain verified)</li>
            <li className="font-mono text-xs text-foreground/80">News oracle</li>
          </ul>
        </div>
        <div className="col-span-1">
          <h4 className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground mb-4">Collateral</h4>
          <ul className="space-y-2">
            <li className="font-mono text-xs text-foreground/80">USDC (devnet)</li>
            <li className="font-mono text-xs text-foreground/80">Test dollar faucet</li>
          </ul>
        </div>
        <div className="col-span-1">
          <h4 className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground mb-4">Wallets</h4>
          <ul className="space-y-2">
            <li className="font-mono text-xs text-foreground/80">Phantom</li>
            <li className="font-mono text-xs text-foreground/80">Solflare</li>
            <li className="font-mono text-xs text-foreground/80">Any wallet standard</li>
          </ul>
        </div>
        <div className="col-span-1">
          <h4 className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground mb-4">Agents</h4>
          <ul className="space-y-2">
            <li className="font-mono text-xs text-foreground/80">MCP server</li>
            <li className="font-mono text-xs text-foreground/80">Claude / ChatGPT</li>
            <li className="font-mono text-xs text-foreground/80">On-chain limits</li>
          </ul>
        </div>
        <div className="col-span-1">
          <h4 className="font-mono text-[11px] uppercase tracking-[0.3em] text-muted-foreground mb-4">Network</h4>
          <ul className="space-y-2">
            <li className="font-mono text-xs text-foreground/80">Solana devnet</li>
            <li className="font-mono text-xs text-foreground/80">Anchor programs</li>
          </ul>
        </div>
      </div>

      {/* Bottom copyright */}
      <div
        ref={footerRef}
        className="mt-24 pt-8 border-t border-border/50 flex flex-col md:flex-row md:items-center md:justify-between gap-4"
      >
        <p className="font-mono text-[12px] text-muted-foreground uppercase tracking-widest">
          © 2026 Domino. Testnet software: no real money.
        </p>
        <p className="font-mono text-[12px] text-muted-foreground">Prediction markets on chains of linked events.</p>
      </div>
    </section>
  )
}
