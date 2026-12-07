import type { MarketSummary } from "@/lib/types"
import { cn } from "@/lib/utils"

/** Volume, traders and liquidity, with no made-up numbers for new markets. */
export function Stats({ m, align = "right" }: { m: MarketSummary; align?: "left" | "right" }) {
  return (
    <div className={cn("font-mono text-[10px] uppercase tracking-widest text-muted-foreground", align === "right" && "md:text-right")}>
      {m.volume > 0 ? (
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
