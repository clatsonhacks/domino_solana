import type { CSSProperties, SyntheticEvent } from "react"
import { API_BASE } from "@/lib/api"

/** Generated pictures are served by the API; stock pictures by this site. */
export function imageSrc(image?: string) {
  return image?.startsWith("/api/") ? `${API_BASE}${image}` : image
}

function hash(s: string) {
  let h = 0
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0
  return h
}

/**
 * Market pictures are generated per market; until one is ready (or if it can't load) show the
 * category's stock picture, cropped, mirrored and tinted per market so neighbours never look alike.
 */
export function fallbackImage(category?: string, id = "") {
  const stock = `/markets/${category ?? "crypto"}.jpg`
  return (e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget
    if (img.src.endsWith(stock)) return
    const h = hash(id)
    const style: CSSProperties = {
      objectPosition: `${h % 101}% ${(h >>> 7) % 101}%`,
      transform: `scale(${1.25 + ((h >>> 14) % 50) / 100})${h & 1 ? " scaleX(-1)" : ""}`,
      filter: `hue-rotate(${((h >>> 3) % 7) * 12 - 36}deg) saturate(${0.7 + ((h >>> 5) % 6) / 10})`,
    }
    Object.assign(img.style, style)
    img.src = stock
  }
}
