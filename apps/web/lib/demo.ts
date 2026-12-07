import type { AgentForecast, AgentPolicyView, ChainEvent, Headline, Link, MarketDetail, MarketSummary, OracleRecord, Position } from "./types"

/**
 * Bundled sample markets, shown only while the API is unreachable (the UI marks them "demo").
 * Path probabilities are built from the chain's first-event probability and each link's
 * conditionals, the same way the market opens at the agents' pooled forecast.
 */

interface Spec {
  id: string
  chainId: string
  title: string
  category: MarketSummary["category"]
  liquidity: number
  volume: number
  traders: number
  first: number
  events: Omit<ChainEvent, "probability" | "resolved">[]
  links: Omit<Link, "to">[]
  resolved?: (boolean | null)[]
  image?: string
  series?: MarketSummary["series"]
}

/** Hours from the current hour, so the sample windows always sit around "now". */
const HOUR = 3_600_000
const BASE = Math.floor(Date.now() / HOUR) * HOUR
const h = (n: number) => new Date(BASE + n * HOUR).toISOString()
const hhmm = (n: number) => h(n).slice(11, 16)

const SPECS: Spec[] = [
  {
    id: "7Hq3sB2xk9VtZr4mJd1PcWnE6yLaQ8fT5uGoKiR3vNx",
    chainId: "sol-btc-eth-2026120814",
    title: "SOL slides → BTC follows → ETH follows",
    category: "crypto",
    liquidity: 250,
    volume: 0,
    traders: 0,
    image: "/markets/crypto.jpg",
    series: { id: "sol-btc-eth", title: "SOL sell-off spreads", window: `${hhmm(1)}–${hhmm(4)} UTC` },
    first: 0.42,
    events: [
      { id: "sol_down", label: "SOL ↓ 1%", windowStart: h(1), windowEnd: h(2), settlement: { kind: "pyth", feed: "Crypto.SOL/USD", rule: "SOL/USD at window end ≤ 99% of window start (Pyth, fully verified)" } },
      { id: "btc_down", label: "BTC ↓ 0.5%", windowStart: h(2), windowEnd: h(3), settlement: { kind: "pyth", feed: "Crypto.BTC/USD", rule: "BTC/USD at window end ≤ 99.5% of window start" } },
      { id: "eth_down", label: "ETH ↓ 1%", windowStart: h(3), windowEnd: h(4), settlement: { kind: "pyth", feed: "Crypto.ETH/USD", rule: "ETH/USD at window end ≤ 99% of window start" } },
    ],
    links: [
      { ifHappened: 0.68, ifNot: 0.12 },
      { ifHappened: 0.74, ifNot: 0.09 },
    ],
  },
  {
    id: "8Rk4TnZq1YwPv6LdXc3HmJs7EbGa2UoQi9NtWe5BkFy",
    chainId: "sol-btc-eth-late",
    title: "SOL slides → BTC follows → ETH follows",
    category: "crypto",
    liquidity: 250,
    volume: 0,
    traders: 0,
    first: 0.38,
    image: "/markets/crypto.jpg",
    series: { id: "sol-btc-eth", title: "SOL sell-off spreads", window: `${hhmm(7)}–${hhmm(10)} UTC` },
    events: [
      { id: "sol_down_late", label: "SOL ↓ 1%", windowStart: h(7), windowEnd: h(8), settlement: { kind: "pyth", feed: "Crypto.SOL/USD", rule: "SOL/USD at window end ≤ 99% of window start (Pyth, fully verified)" } },
      { id: "btc_down_late", label: "BTC ↓ 0.5%", windowStart: h(8), windowEnd: h(9), settlement: { kind: "pyth", feed: "Crypto.BTC/USD", rule: "BTC/USD at window end ≤ 99.5% of window start" } },
      { id: "eth_down_late", label: "ETH ↓ 1%", windowStart: h(9), windowEnd: h(10), settlement: { kind: "pyth", feed: "Crypto.ETH/USD", rule: "ETH/USD at window end ≤ 99% of window start" } },
    ],
    links: [
      { ifHappened: 0.64, ifNot: 0.11 },
      { ifHappened: 0.71, ifNot: 0.1 },
    ],
  },
  {
    id: "3Fx8LmPq2RcYt7WvBn5KjHs9EaDu4ZgQo1XiTr6VbMk",
    chainId: "fomc-2026-12",
    title: "Fed holds → yields fall → dollar weakens → gold rallies",
    category: "economy",
    liquidity: 500,
    volume: 0,
    traders: 0,
    image: "/markets/economy.jpg",
    first: 0.81,
    events: [
      { id: "fed_hold", label: "Fed holds", windowStart: h(-20), windowEnd: h(24), settlement: { kind: "news", rule: "Federal Reserve statement says the target range is unchanged; official source decides alone" } },
      { id: "us2y_down", label: "US2Y ↓ 5bp", windowStart: h(24), windowEnd: h(26), settlement: { kind: "pyth", feed: "Rates.US2Y", rule: "2-year yield down ≥ 5bp over the window" } },
      { id: "dxy_down", label: "DXY ↓ 0.3%", windowStart: h(26), windowEnd: h(28), settlement: { kind: "pyth", feed: "FX.USDXY", rule: "Dollar index down ≥ 0.3%" } },
      { id: "gold_up", label: "Gold ↑ 0.5%", windowStart: h(28), windowEnd: h(30), settlement: { kind: "pyth", feed: "Metal.XAU/USD", rule: "XAU/USD up ≥ 0.5%" } },
    ],
    links: [
      { ifHappened: 0.36, ifNot: 0.71 },
      { ifHappened: 0.62, ifNot: 0.21 },
      { ifHappened: 0.66, ifNot: 0.24 },
    ],
  },
  {
    id: "9Pd2WqXn6TyLs4HcRv8MjKb3EfGa1ZoUi7NtBe5YkQw",
    chainId: "tariff-usdjpy-gold-btc",
    title: "Tariff order signed → USD/JPY ↓ → Gold ↑ → BTC ↑",
    category: "politics",
    liquidity: 300,
    volume: 0,
    traders: 0,
    image: "/markets/politics.jpg",
    first: 0.38,
    events: [
      { id: "tariff_signed", label: "Tariff order", windowStart: h(-48), windowEnd: h(20), settlement: { kind: "news", rule: "Two independent publishers quote the signing, or the official source alone" } },
      { id: "usdjpy_down", label: "USD/JPY ↓ 0.3%", windowStart: h(20), windowEnd: h(22), settlement: { kind: "pyth", feed: "FX.USD/JPY", rule: "USD/JPY down ≥ 0.3%" } },
      { id: "gold_up", label: "Gold ↑ 0.5%", windowStart: h(22), windowEnd: h(24), settlement: { kind: "pyth", feed: "Metal.XAU/USD", rule: "XAU/USD up ≥ 0.5%" } },
      { id: "btc_up", label: "BTC ↑ 1%", windowStart: h(24), windowEnd: h(28), settlement: { kind: "pyth", feed: "Crypto.BTC/USD", rule: "BTC/USD up ≥ 1%" } },
    ],
    links: [
      { ifHappened: 0.58, ifNot: 0.27 },
      { ifHappened: 0.64, ifNot: 0.3 },
      { ifHappened: 0.41, ifNot: 0.22 },
    ],
  },
  {
    id: "5Bk7RtYp3MwQz9LcVn2HsJd8EgFa6XuTi4NoWe1PkGr",
    chainId: "arsenal-derby-2026-12",
    title: "Arsenal win → Saka scores → Over 2.5 goals",
    category: "sports",
    liquidity: 150,
    volume: 0,
    traders: 0,
    image: "/markets/sports.jpg",
    first: 0.55,
    events: [
      { id: "ars_win", label: "Arsenal win", windowStart: h(5), windowEnd: h(8), settlement: { kind: "news", rule: "Final score from two independent sports publishers" } },
      { id: "saka_goal", label: "Saka scores", windowStart: h(5), windowEnd: h(8), settlement: { kind: "news", rule: "Goal scorer list from the official match report" } },
      { id: "over_25", label: "Over 2.5", windowStart: h(5), windowEnd: h(8), settlement: { kind: "news", rule: "Total goals ≥ 3 in the final score" } },
    ],
    links: [
      { ifHappened: 0.48, ifNot: 0.22 },
      { ifHappened: 0.7, ifNot: 0.44 },
    ],
  },
]

/** Joint path probabilities from a Markov chain of events. Path string: event 0 first. */
export function chainPaths(first: number, links: { ifHappened: number; ifNot: number }[]): { path: string; probability: number }[] {
  let out = [
    { path: "1", probability: first },
    { path: "0", probability: 1 - first },
  ]
  for (const l of links) {
    out = out.flatMap(({ path, probability }) => {
      const p = path.endsWith("1") ? l.ifHappened : l.ifNot
      return [
        { path: path + "1", probability: probability * p },
        { path: path + "0", probability: probability * (1 - p) },
      ]
    })
  }
  return out.sort((a, b) => b.probability - a.probability)
}

function marginals(paths: { path: string; probability: number }[], n: number): number[] {
  return Array.from({ length: n }, (_, i) => paths.reduce((a, p) => a + (p.path[i] === "1" ? p.probability : 0), 0))
}

function summary(s: Spec): MarketSummary {
  const paths = chainPaths(s.first, s.links)
  const m = marginals(paths, s.events.length)
  return {
    id: s.id,
    chainId: s.chainId,
    title: s.title,
    category: s.category,
    status: "open",
    currency: "USDC",
    liquidity: s.liquidity,
    volume: s.volume,
    traders: s.traders,
    events: s.events.map((e, i) => ({ ...e, probability: m[i], resolved: s.resolved?.[i] ?? null })),
    image: s.image,
    series: s.series,
  }
}

export const DEMO_MARKETS: MarketSummary[] = SPECS.map(summary)

const AGENTS: [string, string][] = [
  ["policy-hawk", "Policy & politics"],
  ["rates-desk", "Rates"],
  ["fx-macro", "FX & macro"],
  ["crypto-flow", "Crypto flows"],
  ["baseline", "Statistical baseline"],
]

export function demoDetail(id: string): MarketDetail | undefined {
  const s = SPECS.find((x) => x.id === id)
  if (!s) return undefined
  const base = summary(s)
  const links = s.links.map((l, i) => ({ to: s.events[i + 1].id, ...l }))
  const jitter = (x: number, k: number) => Math.min(0.97, Math.max(0.03, x + (((k * 37) % 11) - 5) / 100))
  const forecasts: AgentForecast[] = AGENTS.map(([agent, role], k) => ({
    agent,
    role,
    summary:
      agent === "baseline"
        ? "Empirical frequencies from two years of hourly prints; the bar every agent must beat."
        : `Weighs ${role.toLowerCase()} evidence for each link; strongest view on "${s.events[Math.min(k, s.events.length - 1)].label}".`,
    first: jitter(s.first, k + 1),
    links: links.map((l, i) => ({ to: l.to, ifHappened: jitter(l.ifHappened, k + i + 2), ifNot: jitter(l.ifNot, k + i + 3) })),
    skill: agent === "baseline" ? 0 : [0.041, 0.017, -0.006, 0.029][k] ?? null,
    sealedAt: h(-2),
    commitSig: `${"5wTzq8KdP2nV4rLm9XcYb7HsJf3GeA6Ut1QoWi"}${k}`,
  }))
  return {
    ...base,
    links,
    paths: chainPaths(s.first, s.links),
    feeBps: 100,
    subsidy: Math.round(s.liquidity * Math.log(1 / Math.min(...chainPaths(s.first, s.links).map((p) => p.probability))) * 100) / 100,
    forecasts,
    activity: [],
  }
}

export const DEMO_POSITIONS: Position[] = [
  { marketId: SPECS[0].id, title: SPECS[0].title, event: { btc_down: true }, shares: 12, avgPrice: 0.31, price: 0.36 },
  { marketId: SPECS[0].id, title: SPECS[0].title, event: { sol_down: true, eth_down: true }, shares: 8, avgPrice: 0.22, price: 0.25 },
  { marketId: SPECS[2].id, title: SPECS[2].title, event: { gold_up: true }, shares: 20, avgPrice: 0.41, price: 0.4 },
]

export const DEMO_POLICY: AgentPolicyView = {
  address: "AgPo1icy7fQx2LmVb9KdTr3NsWc5HyEu8JaZq4GpXo1",
  agent: "7fQx2LmVb9KdTr3NsWc5HyEu8JaZq4GpXo1AgPo1icy",
  escrowUsdc: 42.5,
  perTradeCap: 10,
  dailyCap: 50,
  spentToday: 17.4,
  killed: false,
  allowedMarkets: [SPECS[0].id, SPECS[2].id],
  trades: 9,
}

export const DEMO_ORACLE: OracleRecord[] = [
  {
    at: h(-3),
    eventId: "fed_hold_prev",
    label: "ECB holds",
    kind: "news",
    outcome: true,
    detail: "\"The Governing Council today decided to keep the three key ECB interest rates unchanged.\"",
    sources: [{ name: "ecb.europa.eu (official)" }, { name: "Reuters" }],
    recordHash: "0x9c41…e07a",
    sig: "3Jr8…uK2p",
  },
  {
    at: h(-2),
    eventId: "sol_down_prev",
    label: `SOL ↓ 1% (${hhmm(-3)}–${hhmm(-2)} UTC)`,
    kind: "pyth",
    outcome: false,
    detail: "Start 231.42 → end 230.18 (−0.54%). Needed ≤ −1.00%. Conf 0.03%, fully verified.",
    sources: [{ name: "Pyth Crypto.SOL/USD" }],
    recordHash: "0x51b7…a3c9",
    sig: "5Gq2…mW8e",
  },
  {
    at: h(-1),
    eventId: "tariff_delay",
    label: "Tariff delay announced",
    kind: "news",
    outcome: null,
    detail: "One publisher only, and the quote is about a proposal, not a signed order: not counted yet.",
    sources: [{ name: "Bloomberg" }],
    recordHash: "—",
    sig: "—",
  },
]

export const DEMO_HEADLINES: Headline[] = [
  { at: h(-0.3), source: "Reuters", title: "Fed officials signal patience ahead of December meeting", touches: [{ eventId: "fed_hold", label: "Fed holds", stance: "for" }] },
  { at: h(-0.8), source: "CoinDesk", title: "SOL open interest climbs as funding turns negative", touches: [{ eventId: "sol_down", label: "SOL ↓ 1%", stance: "for" }] },
  { at: h(-1.6), source: "AP", title: "White House says tariff order text is still under review", touches: [{ eventId: "tariff_signed", label: "Tariff order", stance: "against" }] },
  { at: h(-2.4), source: "FT", title: "Gold steadies near record as dollar slips", touches: [{ eventId: "gold_up", label: "Gold ↑ 0.5%", stance: "neutral" }] },
]
