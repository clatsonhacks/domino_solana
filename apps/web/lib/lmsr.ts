/**
 * Client-side LMSR quotes over a chain's paths. The program prices in Q60 fixed point and rounds in
 * the maker's favour, so the wallet is always asked for a small slippage margin above this quote.
 */
export function pathMask(paths: { path: string }[], select: Record<number, boolean>): boolean[] {
  return paths.map(({ path }) => Object.entries(select).every(([i, yes]) => (path[Number(i)] === "1") === yes))
}

/** Cost in USDC of buying `shares` of the event selected by `inMask`, from path probabilities and liquidity b. */
export function quoteBuy(probs: number[], inMask: boolean[], shares: number, b: number): number {
  const s = probs.reduce((acc, p, j) => acc + p * (inMask[j] ? Math.exp(shares / b) : 1), 0)
  return b * Math.log(s)
}

export function eventProbability(probs: number[], inMask: boolean[]): number {
  return probs.reduce((acc, p, j) => acc + (inMask[j] ? p : 0), 0)
}

/** Probabilities after buying: the selected paths' weights scale by e^{shares/b}. */
export function afterBuy(probs: number[], inMask: boolean[], shares: number, b: number): number[] {
  const w = probs.map((p, j) => p * (inMask[j] ? Math.exp(shares / b) : 1))
  const s = w.reduce((a, x) => a + x, 0)
  return w.map((x) => x / s)
}

/** Event mask (u64 bitmap of states, bit j = state j) for the program; state j has bit i set when event i happened. */
export function toStateMask(n: number, select: Record<number, boolean>): bigint {
  let m = 0n
  for (let j = 0; j < 1 << n; j++) {
    if (Object.entries(select).every(([i, yes]) => (((j >> Number(i)) & 1) === 1) === yes)) m |= 1n << BigInt(j)
  }
  return m
}
