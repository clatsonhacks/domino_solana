import type { SyntheticEvent } from "react"
import { API_BASE } from "@/lib/api"

/** Generated pictures are served by the API; stock pictures by this site. */
export function imageSrc(image?: string) {
  return image?.startsWith("/api/") ? `${API_BASE}${image}` : image
}

/** Market pictures are generated per market; if one can't load, show the category's stock picture instead. */
export function fallbackImage(category?: string) {
  const stock = `/markets/${category ?? "crypto"}.jpg`
  return (e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget
    if (!img.src.endsWith(stock)) img.src = stock
  }
}
