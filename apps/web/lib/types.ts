export type Category = "crypto" | "economy" | "politics" | "sports"

export interface ChainEvent {
  id: string
  label: string
  /** Event this one depends on; null for the first. A chain can branch: one event may drive several. */
  parent?: string | null
  /** Further events it depends on, where branches join again: its link reads "if all of them happened". */
  also?: string[]
  /** Current probability, 0..1. */
  probability: number
  /** null = still open. */
  resolved: boolean | null
  windowStart: string
  windowEnd: string
  settlement: { kind: "pyth"; feed: string; rule: string } | { kind: "news"; rule: string }
}

export interface Link {
  /** Event this link points to. */
  to: string
  /** Event it depends on (older API: the previous event). */
  from?: string
  /** Further events the link is conditioned on (all must happen). */
  also?: string[]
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

/** Parent index of each event (-1 for the first); without parent info, the previous event. */
export const parentIndex = (events: ChainEvent[]) =>
  events.map((e, i) => {
    if (i === 0) return -1
    const j = e.parent ? events.findIndex((x) => x.id === e.parent) : -1
    return j >= 0 ? j : i - 1
  })

/** True when some event depends on an earlier one than the event just before it: the chain branches. */
export const branches = (events: ChainEvent[]) => parentIndex(events).some((j, i) => i > 0 && j !== i - 1) || events.some((e) => e.also?.length)

/** Labels of every event an event depends on, joined for display ("ETH ↑ and SOL ↑"). */
export const parentLabels = (events: ChainEvent[], i: number) => {
  const j = parentIndex(events)[i]
  if (j < 0) return ""
  return [events[j].label, ...(events[i].also ?? []).map((id) => events.find((e) => e.id === id)?.label ?? id)].join(" and ")
}

/** Events grouped by depth (steps from the first event), for drawing a branching chain column by column. */
export function columnsOf(events: ChainEvent[]): number[][] {
  const par = parentIndex(events)
  const depth: number[] = []
  par.forEach((j, i) => {
    const extra = (events[i].also ?? []).map((id) => events.findIndex((e) => e.id === id)).filter((k) => k >= 0 && k < i)
    depth[i] = j < 0 ? 0 : Math.max(depth[j], ...extra.map((k) => depth[k])) + 1
  })
  const cols: number[][] = []
  depth.forEach((d, i) => (cols[d] ??= []).push(i))
  return cols
}
