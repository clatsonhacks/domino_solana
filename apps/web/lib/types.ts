export type Category = "crypto" | "economy" | "politics" | "sports"

export interface ChainEvent {
  id: string
  label: string
  /** Current probability, 0..1. */
  probability: number
  /** null = still open. */
  resolved: boolean | null
  windowStart: string
  windowEnd: string
  settlement: { kind: "pyth"; feed: string; rule: string } | { kind: "news"; rule: string }
}

export interface Link {
  /** Event this link points to (its parent is the previous event in the chain). */
  to: string
  ifHappened: number
  ifNot: number
}

export interface MarketSummary {
  id: string
  chainId: string
  title: string
  category: Category
  status: "open" | "settled" | "cancelled" | "awaiting"
  /** For a market still waiting on its AI forecasts: when they start. */
  forecastsFrom?: string
  currency: "USDC"
  /** LMSR liquidity b, in USDC. */
  liquidity: number
  volume: number
  traders: number
  events: ChainEvent[]
  /** Picture for the market card and page (under /public/markets). */
  image?: string
  /**
   * Same chain at a different time window. Markets in one series are separate markets with their own
   * prices; they are grouped because an earlier window's outcome is information for the later one.
   */
  series?: { id: string; title: string; window: string }
}

export interface AgentForecast {
  agent: string
  role: string
  summary: string
  /** Probability of the first event and each link's conditional (if previous happened). */
  first: number
  links: { to: string; ifHappened: number; ifNot: number }[]
  skill: number | null
  sealedAt: string
  commitSig: string
}

export interface MarketDetail extends MarketSummary {
  links: Link[]
  /** Probability of each path; key is a bit string, event 0 first ("101" = e0 yes, e1 no, e2 yes). */
  paths: { path: string; probability: number }[]
  feeBps: number
  subsidy: number
  forecasts: AgentForecast[]
  activity: { at: string; kind: "trade" | "settle" | "seal" | "open"; text: string; sig: string }[]
}

export interface Position {
  marketId: string
  title: string
  /** event id -> yes/no */
  event: Record<string, boolean>
  shares: number
  avgPrice: number
  price: number
}

export interface AgentPolicyView {
  address: string
  agent: string
  escrowUsdc: number
  perTradeCap: number
  dailyCap: number
  spentToday: number
  killed: boolean
  allowedMarkets: string[] | "all"
  trades: number
}

export interface OracleRecord {
  at: string
  eventId: string
  label: string
  kind: "pyth" | "news"
  outcome: boolean | null
  /** For Pyth: start and end prints. For news: the quote that decided it. */
  detail: string
  sources: { name: string; url?: string }[]
  /** Hash of the replayable settlement record posted on chain. */
  recordHash: string
  sig: string
}

export interface Headline {
  at: string
  source: string
  title: string
  /** Events this headline moves, with the oracle's read. */
  touches: { eventId: string; label: string; stance: "for" | "against" | "neutral" }[]
}
