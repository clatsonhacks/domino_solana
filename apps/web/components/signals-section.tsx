"use client"

import { useRef, useState, useEffect } from "react"
import Link from "next/link"
import { cn } from "@/lib/utils"
import { useMarkets } from "@/lib/api"
import { Stats } from "@/components/market-stats"
import type { MarketSummary } from "@/lib/types"
import { MiniChain } from "@/components/mini-chain"
import gsap from "gsap"
import { ScrollTrigger } from "gsap/ScrollTrigger"
import { fallbackImage, imageSrc } from "@/lib/market-image"

gsap.registerPlugin(ScrollTrigger)


export function SignalsSection() {
  const markets = useMarkets()
  const list = markets.data?.data ?? []
  const scrollRef = useRef<HTMLDivElement>(null)
  const sectionRef = useRef<HTMLElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)
  const cardsRef = useRef<HTMLDivElement>(null)
  const cursorRef = useRef<HTMLDivElement>(null)
  const [isHovering, setIsHovering] = useState(false)

  useEffect(() => {
    if (!sectionRef.current || !cursorRef.current) return

    const section = sectionRef.current
    const cursor = cursorRef.current

    const handleMouseMove = (e: MouseEvent) => {
      const rect = section.getBoundingClientRect()
      const x = e.clientX - rect.left
      const y = e.clientY - rect.top

      gsap.to(cursor, {
        x: x,
        y: y,
        duration: 0.5,
        ease: "power3.out",
      })
    }

    const handleMouseEnter = () => setIsHovering(true)
    const handleMouseLeave = () => setIsHovering(false)

    section.addEventListener("mousemove", handleMouseMove)
    section.addEventListener("mouseenter", handleMouseEnter)
    section.addEventListener("mouseleave", handleMouseLeave)

    return () => {
      section.removeEventListener("mousemove", handleMouseMove)
      section.removeEventListener("mouseenter", handleMouseEnter)
      section.removeEventListener("mouseleave", handleMouseLeave)
    }
  }, [])

  useEffect(() => {
    if (!sectionRef.current || !headerRef.current || !cardsRef.current) return

    const ctx = gsap.context(() => {
      // Header slide in from left
      gsap.fromTo(
        headerRef.current,
        { x: -60, opacity: 0 },
        {
          x: 0,
          opacity: 1,
          duration: 1,
          ease: "power3.out",
          scrollTrigger: {
            trigger: headerRef.current,
            start: "top 85%",
            toggleActions: "play none none reverse",
          },
        },
      )

      const cards = cardsRef.current?.querySelectorAll("article")
      if (cards) {
        gsap.fromTo(
          cards,
          { x: -100, opacity: 0 },
          {
            x: 0,
            opacity: 1,
            duration: 0.8,
            stagger: 0.2,
            ease: "power3.out",
            scrollTrigger: {
              trigger: cardsRef.current,
              start: "top 90%",
              toggleActions: "play none none reverse",
            },
          },
        )
      }
    }, sectionRef)

    return () => ctx.revert()
  }, [])

  return (
    <section id="signals" ref={sectionRef} className="relative py-32 pl-6 md:pl-28">
      <div
        ref={cursorRef}
        className={cn(
          "pointer-events-none absolute top-0 left-0 -translate-x-1/2 -translate-y-1/2 z-50",
          "w-12 h-12 rounded-full border-2 border-accent bg-accent",
          "transition-opacity duration-300",
          isHovering ? "opacity-100" : "opacity-0",
        )}
      />

      {/* Section header */}
      <div ref={headerRef} className="mb-16 pr-6 md:pr-12">
        <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-accent">01 / Live chains</span>
        <h2 className="mt-4 font-display text-5xl md:text-7xl tracking-tight">OPEN MARKETS</h2>
        {markets.data?.demo && (
          <span className="mt-3 inline-block border border-accent/40 px-2 py-1 font-mono text-[9px] uppercase tracking-widest text-accent">demo data: API offline</span>
        )}
      </div>

      {/* Horizontal scroll container */}
      <div
        ref={(el) => {
          scrollRef.current = el
          cardsRef.current = el
        }}
        className="flex gap-8 overflow-x-auto pb-8 pr-12 scrollbar-hide"
        style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
      >
        {list.map((m, index) => (
          <SignalCard key={m.id} market={m} index={index} />
        ))}
      </div>
    </section>
  )
}

function SignalCard({ market, index }: { market: MarketSummary; index: number }) {
  return (
    <Link href={`/markets/${market.id}`} className="block flex-shrink-0">
    <article
      className={cn(
        "group relative flex-shrink-0 w-[22rem]",
        "transition-transform duration-500 ease-out",
        "hover:-translate-y-2",
      )}
    >
      {/* Card with paper texture effect */}
      <div className="relative overflow-hidden bg-card border border-border/50 md:border-t md:border-l md:border-r-0 md:border-b-0 p-8">
        {market.image && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={imageSrc(market.image)} alt="" loading="lazy" onError={fallbackImage(market.category, market.id)} className="-mx-8 -mt-8 mb-6 h-32 w-[calc(100%+4rem)] max-w-none object-cover opacity-70 grayscale-[30%] transition duration-500 group-hover:opacity-100" />
        )}
        {/* Top torn edge effect */}
        <div className="absolute -top-px left-0 right-0 h-px bg-gradient-to-r from-transparent via-border/40 to-transparent" />

        {/* Issue number - editorial style */}
        <div className="flex items-baseline justify-between mb-8">
          <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-muted-foreground">
            No. {String(index + 1).padStart(2, "0")}
          </span>
          <span className="font-mono text-[10px] uppercase text-muted-foreground/60">{market.category}</span>
        </div>

        {/* Title */}
        <h3 className="font-display text-3xl leading-none tracking-tight mb-4 min-h-[3.6rem] group-hover:text-accent transition-colors duration-300">
          {market.title}
        </h3>

        {/* Divider line */}
        <div className="w-12 h-px bg-accent/60 mb-6 group-hover:w-full transition-all duration-500" />

        {/* Description */}
        <MiniChain events={market.events} />
        <div className="mt-6">
          <Stats m={market} align="left" />
        </div>

        {/* Bottom right corner fold effect */}
        <div className="absolute bottom-0 right-0 w-6 h-6 overflow-hidden">
          <div className="absolute bottom-0 right-0 w-8 h-8 bg-background rotate-45 translate-x-4 translate-y-4 border-t border-l border-border/30" />
        </div>
      </div>

      {/* Shadow/depth layer */}
      <div className="absolute inset-0 -z-10 translate-x-1 translate-y-1 bg-accent/5 opacity-0 group-hover:opacity-100 transition-opacity duration-300" />
    </article>
    </Link>
  )
}
