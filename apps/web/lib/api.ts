"use client"

import { useQuery } from "@tanstack/react-query"
import type { AgentPolicyView, Headline, MarketDetail, MarketSummary, OracleRecord, Position } from "./types"
import { DEMO_HEADLINES, DEMO_MARKETS, DEMO_ORACLE, DEMO_POLICY, DEMO_POSITIONS, demoDetail } from "./demo"

/** The Domino API. Unset in a production build means "no API yet": the app shows its demo data. */
export const API_BASE = (
  process.env.NEXT_PUBLIC_DOMINO_API ?? (process.env.NODE_ENV === "development" ? "http://localhost:8787" : "")
).replace(/\/$/, "")

const offline = () => new ApiError(API_BASE ? `API unreachable at ${API_BASE}` : "API not configured", 0)

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export async function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  if (!API_BASE) throw offline()
  let res: Response
  try {
    res = await fetch(`${API_BASE}${path}`, { signal, cache: "no-store" })
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e
    throw offline()
  }
  const body = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new ApiError(body.error ?? `HTTP ${res.status}`, res.status)
  return body
}

export async function apiPost<T>(path: string, data: unknown, key?: string | null): Promise<T> {
  if (!API_BASE) throw offline()
  const res = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify(data),
  }).catch(() => {
    throw offline()
  })
  const body = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new ApiError(body.error ?? `HTTP ${res.status}`, res.status)
  return body
}

/** Data plus whether it came from the live API or the bundled demo set (API offline). */
export interface Sourced<T> {
  data: T
  demo: boolean
}

async function withDemo<T>(live: () => Promise<T>, demo: () => T | undefined): Promise<Sourced<T>> {
  try {
    return { data: await live(), demo: false }
  } catch (e) {
    const d = e instanceof ApiError && e.status === 0 ? demo() : undefined
    if (d === undefined) throw e
    return { data: d, demo: true }
  }
}

export const useMarkets = () =>
  useQuery<Sourced<MarketSummary[]>>({
    queryKey: ["markets"],
    queryFn: ({ signal }) => withDemo(() => apiGet<MarketSummary[]>("/api/markets", signal), () => DEMO_MARKETS),
    refetchInterval: 15_000,
  })

export const useMarket = (id: string) =>
  useQuery<Sourced<MarketDetail>>({
    queryKey: ["market", id],
    queryFn: ({ signal }) => withDemo(() => apiGet<MarketDetail>(`/api/markets/${id}`, signal), () => demoDetail(id)),
    refetchInterval: 10_000,
  })

/** Open positions for a wallet (shares per event selection, read from its Position accounts). */
export const usePositions = (owner?: string) =>
  useQuery<Sourced<Position[]>>({
    queryKey: ["positions", owner],
    enabled: !!owner,
    queryFn: ({ signal }) => withDemo(() => apiGet<Position[]>(`/api/positions/${owner}`, signal), () => DEMO_POSITIONS),
    refetchInterval: 15_000,
  })

/** The wallet's on-chain AgentPolicy account, or null if it has not created one. */
export const usePolicy = (owner?: string) =>
  useQuery<Sourced<AgentPolicyView | null>>({
    queryKey: ["policy", owner],
    enabled: !!owner,
    queryFn: ({ signal }) => withDemo(() => apiGet<AgentPolicyView | null>(`/api/policy/${owner}`, signal), () => DEMO_POLICY),
    refetchInterval: 15_000,
  })

export interface Upcoming {
  at: string
  label: string
  kind: "pyth" | "news"
  market: string
}

export const useOracle = () =>
  useQuery<Sourced<{ records: OracleRecord[]; upcoming?: Upcoming[]; headlines: Headline[] }>>({
    queryKey: ["oracle"],
    queryFn: ({ signal }) =>
      withDemo(
        () => apiGet<{ records: OracleRecord[]; upcoming?: Upcoming[]; headlines: Headline[] }>("/api/oracle", signal),
        () => ({ records: DEMO_ORACLE, headlines: DEMO_HEADLINES }),
      ),
    refetchInterval: 30_000,
  })

/** Every open market with its paths and forecasts (for Advise and the duplicate check on Create). */
export const useMarketDetails = () =>
  useQuery<Sourced<MarketDetail[]>>({
    queryKey: ["market-details"],
    queryFn: ({ signal }) =>
      withDemo(
        async () => {
          const list = await apiGet<MarketSummary[]>("/api/markets", signal)
          return Promise.all(list.map((m) => apiGet<MarketDetail>(`/api/markets/${m.id}`, signal)))
        },
        () => DEMO_MARKETS.map((m) => demoDetail(m.id)!),
      ),
    refetchInterval: 30_000,
  })
