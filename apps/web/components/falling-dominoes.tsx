"use client"

import { useEffect, useRef } from "react"
import gsap from "gsap"

export interface DominoEvent {
  /** Short label printed on the tile, e.g. "SOL ↓ 1%". */
  label: string
  /** Probability before the previous event settles, 0..100. */
  before: number
  /** Probability once the previous event settled yes, 0..100. */
  after: number
}

const DEFAULT_EVENTS: DominoEvent[] = [
  { label: "SOL ↓ 1%", before: 42, after: 100 },
  { label: "BTC ↓ 0.5%", before: 31, after: 68 },
  { label: "ETH ↓ 1%", before: 27, after: 74 },
]

const W = 64 // tile width
const H = 210 // tile height
const GROUND = 300
const XS = [90, 250, 410] // left edge of each tile
const GAP = XS[1] - XS[0] - W
/** Angle at which a tile's top corner meets the next tile. */
const LEAN = (Math.asin(GAP / H) * 180) / Math.PI

/** Pip positions (in a 1x1 half-face) for 1..6. */
const PIPS: Record<number, [number, number][]> = {
  1: [[0.5, 0.5]],
  2: [[0.28, 0.28], [0.72, 0.72]],
  3: [[0.25, 0.25], [0.5, 0.5], [0.75, 0.75]],
  4: [[0.28, 0.28], [0.72, 0.28], [0.28, 0.72], [0.72, 0.72]],
  5: [[0.25, 0.25], [0.75, 0.25], [0.5, 0.5], [0.25, 0.75], [0.75, 0.75]],
  6: [[0.28, 0.2], [0.72, 0.2], [0.28, 0.5], [0.72, 0.5], [0.28, 0.8], [0.72, 0.8]],
}
const FACES: [number, number][] = [
  [6, 3],
  [5, 2],
  [4, 1],
]

function Pips({ n, x, y, size }: { n: number; x: number; y: number; size: number }) {
  return (
    <>
      {PIPS[n].map(([px, py], i) => (
        <circle key={i} cx={x + px * size} cy={y + py * size} r={4.2} className="fill-foreground/85" />
      ))}
    </>
  )
}

/**
 * Three dominoes, each an event in a chain. The first one tips, and as it lands on the next,
 * the next event reprices (its conditional probability), until the whole chain has fallen.
 * Loops: the tiles stand back up and the chain plays again.
 */
export function FallingDominoes({ events = DEFAULT_EVENTS, className = "" }: { events?: DominoEvent[]; className?: string }) {
  const root = useRef<SVGSVGElement>(null)

  useEffect(() => {
    const svg = root.current
    if (!svg) return
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    const tiles = [0, 1, 2].map((i) => svg.querySelector<SVGGElement>(`[data-tile="${i}"]`)!)
    const probs = [0, 1, 2].map((i) => svg.querySelector<SVGTextElement>(`[data-prob="${i}"]`)!)
    const tags = [0, 1, 2].map((i) => svg.querySelector<SVGTextElement>(`[data-tag="${i}"]`)!)
    const glows = [0, 1, 2].map((i) => svg.querySelector<SVGRectElement>(`[data-glow="${i}"]`)!)
    const pivot = (i: number) => `${XS[i] + W} ${GROUND}`

    const setProb = (i: number, v: number) => {
      probs[i].textContent = `${Math.round(v)}%`
    }
    const reset = () => {
      events.forEach((e, i) => {
        setProb(i, e.before)
        tags[i].textContent = i === 0 ? "LIVE" : "IF ↑ HAPPENS"
        gsap.set(tiles[i], { rotation: 0, svgOrigin: pivot(i) })
        gsap.set(glows[i], { opacity: 0 })
      })
    }
    reset()
    if (reduce) return

    const reprice = (i: number) => {
      const o = { v: events[i].before }
      return gsap.to(o, {
        v: events[i].after,
        duration: 0.9,
        ease: "power2.out",
        onUpdate: () => setProb(i, o.v),
        onStart: () => {
          tags[i].textContent = "REPRICED"
        },
      })
    }
    const settle = (i: number) => () => {
      tags[i].textContent = "SETTLED YES"
      setProb(i, 100)
    }

    const tl = gsap.timeline({ repeat: -1, repeatDelay: 0.6, onRepeat: reset, delay: 0.8 })
    tl.to(tiles[0], { rotation: 4, duration: 0.35, ease: "sine.inOut", svgOrigin: pivot(0) })
      .to(tiles[0], { rotation: LEAN, duration: 0.45, ease: "power2.in", svgOrigin: pivot(0) })
      .call(settle(0))
      .to(glows[1], { opacity: 1, duration: 0.15 })
      .add(reprice(1), "<")
      .to(glows[1], { opacity: 0, duration: 0.8 }, ">-0.2")
      .to(tiles[1], { rotation: LEAN, duration: 0.5, ease: "power2.in", svgOrigin: pivot(1) }, "+=0.5")
      .to(tiles[0], { rotation: LEAN + 9, duration: 0.5, ease: "power2.in", svgOrigin: pivot(0) }, "<")
      .call(settle(1))
      .to(glows[2], { opacity: 1, duration: 0.15 })
      .add(reprice(2), "<")
      .to(glows[2], { opacity: 0, duration: 0.8 }, ">-0.2")
      .to(tiles[2], { rotation: 88, duration: 0.7, ease: "power3.in", svgOrigin: pivot(2) }, "+=0.5")
      .to(tiles[1], { rotation: LEAN + 26, duration: 0.7, ease: "power3.in", svgOrigin: pivot(1) }, "<")
      .to(tiles[0], { rotation: LEAN + 20, duration: 0.7, ease: "power3.in", svgOrigin: pivot(0) }, "<")
      .call(settle(2))
      .to({}, { duration: 1.8 })
      .to(tiles, { opacity: 0, duration: 0.4 })
      .call(reset)
      .to(tiles, { opacity: 1, duration: 0.5 })

    return () => {
      tl.kill()
    }
  }, [events])

  return (
    <svg
      ref={root}
      viewBox="0 0 720 380"
      className={className}
      role="img"
      aria-label={`A chain of three events falling like dominoes: ${events.map((e) => e.label).join(", then ")}`}
    >
      <defs>
        <linearGradient id="dm-face" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="oklch(0.2 0 0)" />
          <stop offset="100%" stopColor="oklch(0.13 0 0)" />
        </linearGradient>
      </defs>
      {/* ground */}
      <line x1="40" x2="700" y1={GROUND} y2={GROUND} className="stroke-border" strokeWidth="1" />
      {Array.from({ length: 34 }).map((_, i) => (
        <line key={i} x1={44 + i * 20} x2={36 + i * 20} y1={GROUND + 2} y2={GROUND + 10} className="stroke-border/60" strokeWidth="1" />
      ))}

      {/* links between events */}
      {[0, 1].map((i) => (
        <text key={i} x={XS[i] + W + GAP / 2} y={GROUND + 34} textAnchor="middle" className="fill-muted-foreground font-mono" fontSize="11" letterSpacing="2">
          THEN →
        </text>
      ))}

      {events.slice(0, 3).map((e, i) => (
        <g key={i}>
          {/* labels under the tile (do not rotate) */}
          <text x={XS[i] + W / 2} y={GROUND + 60} textAnchor="middle" className="fill-foreground font-mono" fontSize="13" letterSpacing="1">
            {e.label}
          </text>
          <text data-tag={i} x={XS[i] + W / 2} y={GROUND + 78} textAnchor="middle" className="fill-muted-foreground font-mono" fontSize="9" letterSpacing="2">
            LIVE
          </text>

          <g data-tile={i}>
            <rect data-glow={i} x={XS[i] - 6} y={GROUND - H - 6} width={W + 12} height={H + 12} rx="12" className="fill-accent/25" opacity="0" />
            <rect x={XS[i]} y={GROUND - H} width={W} height={H} rx="9" fill="url(#dm-face)" className="stroke-foreground/70" strokeWidth="1.5" />
            <line x1={XS[i] + 10} x2={XS[i] + W - 10} y1={GROUND - H / 2} y2={GROUND - H / 2} className="stroke-foreground/50" strokeWidth="1.5" />
            <circle cx={XS[i] + W / 2} cy={GROUND - H / 2} r="2.4" className="fill-accent" />
            <Pips n={FACES[i][0]} x={XS[i] + 6} y={GROUND - H + 8} size={W - 12} />
            <Pips n={FACES[i][1]} x={XS[i] + 6} y={GROUND - H / 2 + 10} size={W - 12} />
            {/* live probability, printed on the tile's edge */}
            <text data-prob={i} x={XS[i] + W / 2} y={GROUND - H - 16} textAnchor="middle" className="fill-accent font-display" fontSize="30" letterSpacing="1">
              {e.before}%
            </text>
          </g>
        </g>
      ))}
    </svg>
  )
}
