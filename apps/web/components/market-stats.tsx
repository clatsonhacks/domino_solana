import type { MarketSummary } from "@/lib/types"
import { cn } from "@/lib/utils"

/** Volume, traders and liquidity, with no made-up numbers for new markets. */
export function Stats({ m, align = "right" }: { m: MarketSummary; align?: "left" | "right" }) {
  return (
    <div className={cn("font-mono text-[12px] uppercase tracking-widest text-muted-foreground", align === "right" && "md:text-right")}>
      {m.status === "awaiting" ? (
        <>
          <div className="text-accent">Awaiting AI forecasts</div>
          <div title="The forecasting agents price every path first; trading opens as soon as they have.">{whenForecasts(m.forecastsFrom)}</div>
        </>
      ) : m.volume > 0 ? (
        <>
          <div className="text-foreground">{m.volume.toLocaleString()} USDC traded</div>
          <div>{m.traders} traders</div>
        </>
      ) : (
        <div className="text-foreground">New · no trades yet</div>
      )}
      <div className="mt-1" title="How much money backs the prices: the more liquidity, the less one trade moves them.">
        Liquidity {m.liquidity} USDC
      </div>
    </div>
  )
}

function whenForecasts(iso?: string) {
  if (!iso) return "Opens once forecast"
  const t = new Date(iso)
  if (t.getTime() <= Date.now()) return "Agents forecasting now"
  const sameDay = t.toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10)
  return `Forecasts from ${sameDay ? "" : t.toUTCString().slice(5, 11) + " "}${t.toISOString().slice(11, 16)} UTC`
}
