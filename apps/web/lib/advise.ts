import type { MarketDetail } from "./types"
import { eventProbability, pathMask, quoteBuy } from "./lmsr"

/** Words that point at the same thing a user might name. */
const ALIASES: Record<string, string[]> = {
  sol: ["sol", "solana"],
  btc: ["btc", "bitcoin"],
  eth: ["eth", "ether", "ethereum"],
  gold: ["gold", "xau"],
  fed: ["fed", "federal reserve", "rates", "interest"],
  dollar: ["dxy", "dollar", "usd"],
  yen: ["usd/jpy", "jpy", "yen"],
  yields: ["us2y", "yield", "yields", "treasury", "treasuries"],
  tariff: ["tariff", "tariffs", "trade war"],
  arsenal: ["arsenal", "saka", "gunners"],
}

export function wordsFor(query: string): string[] {
  const q = query.toLowerCase().trim()
  const hit = Object.values(ALIASES).find((list) => list.some((w) => q.includes(w)))
  return [...new Set([q, ...(hit ?? [])])].filter((w) => w.length >= 2)
}

export interface Advice {
  market: MarketDetail
  /** Index of the event the user asked about. */
  k: number
  now: number
  ifPrev?: number
  ifNotPrev?: number
  ifAllBefore?: number
  /** Pooled AI forecast for the event given the one before happened (or the first event). */
  forecast?: number
  /** Cost in USDC of 3 YES shares of the event now. */
  cost3: number
  settlesAt: string
  /** The one concrete, sized suggestion. */
  suggestion: { text: string; select: Record<number, boolean>; shares: number; cost: number }
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined)

/** P(event k | the given events), from the market's path probabilities. */
function conditional(m: MarketDetail, probs: number[], k: number, given: Record<number, boolean>): number | undefined {
  const base = eventProbability(probs, pathMask(m.paths, given))
  if (base <= 0) return undefined
  return eventProbability(probs, pathMask(m.paths, { ...given, [k]: true })) / base
}

/** For each open market with an event matching the query: the chain that drives it, priced. */
export function advise(query: string, markets: MarketDetail[]): Advice[] {
  const words = wordsFor(query)
  if (!words.length) return []
  const match = (label: string) => words.some((w) => label.toLowerCase().includes(w))
  const out: Advice[] = []
  for (const m of markets) {
    const k = m.events.findIndex((e) => e.resolved === null && match(e.label))
    if (k < 0) continue
    const probs = m.paths.map((p) => p.probability)
    const now = eventProbability(probs, pathMask(m.paths, { [k]: true }))
    const ifPrev = k > 0 ? conditional(m, probs, k, { [k - 1]: true }) : undefined
    const ifNotPrev = k > 0 ? conditional(m, probs, k, { [k - 1]: false }) : undefined
    const all = Object.fromEntries(Array.from({ length: k }, (_, i) => [i, true]))
    const ifAllBefore = k > 1 ? conditional(m, probs, k, all) : undefined
    const forecast =
      k === 0 ? mean(m.forecasts.map((f) => f.first)) : mean(m.forecasts.map((f) => f.links[k - 1]?.ifHappened).filter((x): x is number => x !== undefined))
    const cost3 = quoteBuy(probs, pathMask(m.paths, { [k]: true }), 3, m.liquidity) * (1 + m.feeBps / 10_000)

    // Suggest the path bet when the chain makes the event much likelier, else the plain event.
    const lift = ifPrev !== undefined ? ifPrev - now : 0
    const select: Record<number, boolean> = lift > 0.15 ? { [k - 1]: true, [k]: true } : { [k]: true }
    const pathCost = quoteBuy(probs, pathMask(m.paths, select), 3, m.liquidity) * (1 + m.feeBps / 10_000)
    const label = m.events[k].label
    const text =
      lift > 0.15
        ? `Buy 3 shares of "${label} only if ${m.events[k - 1].label} happens first" for ${pathCost.toFixed(2)} USDC. It pays 3 USDC on that path; the chain lifts ${label} from ${pct(now)} to ${pct(ifPrev!)}.`
        : `Buy 3 shares of ${label} YES for ${cost3.toFixed(2)} USDC; it pays 3 USDC if it happens.`

    out.push({
      market: m,
      k,
      now,
      ifPrev,
      ifNotPrev,
      ifAllBefore,
      forecast,
      cost3,
      settlesAt: m.events[k].windowEnd,
      suggestion: { text, select, shares: 3, cost: lift > 0.15 ? pathCost : cost3 },
    })
  }
  return out.sort((a, b) => a.k - b.k)
}

const pct = (p: number) => `${Math.round(p * 100)}%`
