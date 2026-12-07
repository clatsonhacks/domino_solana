"use client"

import { useEffect, useRef } from "react"
import Link from "next/link"
import { ScrambleTextOnHover } from "@/components/scramble-text"
import { SplitFlapText, SplitFlapMuteToggle, SplitFlapAudioProvider } from "@/components/split-flap-text"
import { AnimatedNoise } from "@/components/animated-noise"
import { BitmapChevron } from "@/components/bitmap-chevron"
import { FallingDominoes } from "@/components/falling-dominoes"
import gsap from "gsap"
import { ScrollTrigger } from "gsap/ScrollTrigger"

gsap.registerPlugin(ScrollTrigger)

export function HeroSection() {
  const sectionRef = useRef<HTMLElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!sectionRef.current || !contentRef.current) return

    const ctx = gsap.context(() => {
      gsap.to(contentRef.current, {
        y: -100,
        opacity: 0,
        scrollTrigger: {
          trigger: sectionRef.current,
          start: "top top",
          end: "bottom top",
          scrub: 1,
        },
      })
    }, sectionRef)

    return () => ctx.revert()
  }, [])

  return (
    <section ref={sectionRef} id="hero" className="relative min-h-screen flex items-center pl-6 md:pl-28 pr-6 md:pr-12 pt-20">
      <AnimatedNoise opacity={0.03} />

      {/* Left vertical label */}
      <div className="absolute left-4 md:left-6 top-1/2 -translate-y-1/2">
        <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-muted-foreground -rotate-90 origin-left block whitespace-nowrap">
          DOMINO / SOLANA
        </span>
      </div>

      <div ref={contentRef} className="flex-1 w-full">
        <SplitFlapAudioProvider>
            <div className="relative">
              <SplitFlapText text="DOMINO" speed={80} />
              <div className="mt-4">
                <SplitFlapMuteToggle />
              </div>
            </div>
        </SplitFlapAudioProvider>

        <div className="mt-6 grid lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] gap-12 items-center">
        <div>
          <h2 className="font-display text-muted-foreground/70 text-[clamp(1.2rem,3vw,2.2rem)] tracking-wide">
            Trade the chain, not the event
          </h2>

          <p className="mt-8 max-w-md font-mono text-sm text-muted-foreground leading-relaxed">
            One event tips the next. Domino prices every path through a chain of linked events with one market
            maker on Solana. When an event settles, everything after it reprices in the same transaction.
          </p>

          <div className="mt-12 flex flex-wrap items-center gap-8">
            <Link
              href="/markets"
              className="group inline-flex items-center gap-3 border border-foreground/20 px-6 py-3 font-mono text-xs uppercase tracking-widest text-foreground hover:border-accent hover:text-accent transition-all duration-200"
            >
              <ScrambleTextOnHover text="Open markets" as="span" duration={0.6} />
              <BitmapChevron className="transition-transform duration-[400ms] ease-in-out group-hover:rotate-45" />
            </Link>
            <a
              href="#work"
              className="font-mono text-xs uppercase tracking-widest text-muted-foreground hover:text-foreground transition-colors duration-200"
            >
              How it works
            </a>
          </div>
        </div>

        <div className="relative">
          <div className="absolute -inset-6 border border-border/30 pointer-events-none" aria-hidden="true" />
          <span className="absolute -top-9 left-0 font-mono text-[10px] uppercase tracking-[0.3em] text-accent">
            Live chain / repricing
          </span>
          <FallingDominoes className="w-full h-auto" />
        </div>
        </div>
      </div>

      {/* Floating info tag */}
      <div className="absolute bottom-8 right-8 hidden md:block md:bottom-12 md:right-12">
        <div className="border border-border px-4 py-2 font-mono text-[10px] uppercase tracking-widest text-muted-foreground">
          Devnet / USDC / Pyth settled
        </div>
      </div>
    </section>
  )
}
