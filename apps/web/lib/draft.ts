/**
 * Local market drafter: turns a plain-words description into a market spec.
 * Used when the drafting API can't be reached. Deterministic: assets, up/down,
 * percentages, "then" for chains, time phrases, and Pyth vs the news oracle.
 */
import type { Category } from "./types"

export type Settlement = { kind: "pyth"; feed: string; rule: string } | { kind: "news"; rule: string }

export interface SpecEvent {
  /** Index of the earlier event this one depends on (default: the one just before). */
  after?: number
  label: string
  /** ISO times, UTC. */
  windowStart: string
  windowEnd: string
  settlement: Settlement
}

export interface MarketSpec {
  title: string
  category: Category
  events: SpecEvent[]
}

export interface DraftResult {
  spec: MarketSpec
  reply: string
}

export const MAX_EVENTS = 6
const HOUR = 3_600_000
const MIN = 60_000
const DAY = 24 * HOUR

interface Asset {
  sym: string
  feed: string
  pair: string
  re: RegExp
}

/** Assets with a Pyth price feed. Everything else settles through the news oracle. */
export const ASSETS: Asset[] = [
  { sym: "SOL", feed: "Crypto.SOL/USD", pair: "SOL/USD", re: /\b(sol|solana)\b/i },
  { sym: "BTC", feed: "Crypto.BTC/USD", pair: "BTC/USD", re: /\b(btc|bitcoin)\b/i },
  { sym: "ETH", feed: "Crypto.ETH/USD", pair: "ETH/USD", re: /\b(eth|ether|ethereum)\b/i },
  { sym: "Gold", feed: "Metal.XAU/USD", pair: "XAU/USD", re: /\b(gold|xau)\b/i },
  { sym: "USD/JPY", feed: "FX.USD/JPY", pair: "USD/JPY", re: /\b(usd\s*\/?\s*jpy|jpy|yen)\b/i },
  { sym: "Dollar index", feed: "FX.USDXY", pair: "Dollar index", re: /\b(dxy|usdxy|dollar index|the dollar|dollar)\b/i },
  { sym: "US 2Y", feed: "Rates.US2Y", pair: "US 2Y yield", re: /\b(us\s*2y|2y|2-year|two[- ]year|treasury yields?|yields?)\b/i },
]

export const FEEDS = ASSETS.map((a) => a.feed)
export const feedName = (feed: string) => ASSETS.find((a) => a.feed === feed)?.pair ?? feed

export const PYTH_REASON = "Price move on a Pyth feed, settles without anyone's input"
export const NEWS_REASON = "No price feed for this, so the news oracle checks official sources"
export const settlementReason = (s: Settlement) => (s.kind === "pyth" ? PYTH_REASON : NEWS_REASON)

const findAsset = (text: string) => {
  let best: { a: Asset; at: number } | undefined
  for (const a of ASSETS) {
    const m = a.re.exec(text)
    if (m && (!best || m.index < best.at)) best = { a, at: m.index }
  }
  return best?.a
}

// ---------- times ----------

/** Start of the next whole UTC hour. */
export const nextHour = (now = new Date()) => new Date(Math.floor(now.getTime() / HOUR) * HOUR + HOUR)

const NUM: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, eight: 8, twelve: 12, half: 0.5 }
const num = (s: string) => (NUM[s.toLowerCase()] ?? Number(s)) || 1
const UNIT = (u: string) => (/^m/i.test(u) ? MIN : /^d/i.test(u) ? DAY : HOUR)
const DUR = String.raw`(\d+(?:\.\d+)?|an?|one|two|three|four|five|six|eight|twelve|half)\s*(?:an?\s+)?(hours?|hrs?|h|minutes?|mins?|m|days?)\b`

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]
const MONTH_RE = String.raw`(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`
const DAY_RE = String.raw`(today|tonight|tomorrow|sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|${MONTH_RE}\.?\s+(\d{1,2})(?:st|nd|rd|th)?|(\d{1,2})(?:st|nd|rd|th)?\s+${MONTH_RE})`
const TIME_RE = String.raw`(?:\s*(?:at\s+)?(\d{1,2})(?::(\d{2})\s*(am|pm)?|\s*(am|pm))\s*(?:utc|gmt|z)?\b)?`

interface Window {
  start?: Date
  end?: Date
  dur?: number
}

const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))

function dayOf(word: string, mA: string | undefined, dA: string | undefined, dB: string | undefined, mB: string | undefined, now: Date) {
  const today = utcDay(now)
  const w = word.toLowerCase()
  if (w === "today" || w === "tonight") return today
  if (w === "tomorrow") return new Date(today.getTime() + DAY)
  const month = mA ?? mB
  if (month) {
    const mi = MONTHS.indexOf(month.slice(0, 3).toLowerCase())
    const day = Number(dA ?? dB)
    let d = new Date(Date.UTC(now.getUTCFullYear(), mi, day))
    if (d.getTime() < today.getTime()) d = new Date(Date.UTC(now.getUTCFullYear() + 1, mi, day))
    return d
  }
  const wi = DAYS.findIndex((x) => x.startsWith(w.slice(0, 3)))
  if (wi < 0) return undefined
  const ahead = (wi - now.getUTCDay() + 7) % 7
  return new Date(today.getTime() + ahead * DAY)
}

function withTime(day: Date, h?: string, m?: string, ap?: string) {
  if (h === undefined) return undefined
  let hour = Number(h)
  if (ap?.toLowerCase() === "pm" && hour < 12) hour += 12
  if (ap?.toLowerCase() === "am" && hour === 12) hour = 0
  if (hour > 23) return undefined
  return new Date(day.getTime() + hour * HOUR + Number(m ?? 0) * MIN)
}

/** Reads time phrases out of a clause; returns the window and the clause without them. */
export function parseWhen(clause: string, now = new Date()): { win: Window; rest: string } {
  let rest = clause
  const win: Window = {}
  const cut = (m: RegExpExecArray) => {
    rest = (rest.slice(0, m.index) + " " + rest.slice(m.index + m[0].length)).replace(/\s+/g, " ").trim()
  }

  // "by Friday", "on Dec 17", "Dec 17 14:00 UTC", "tomorrow 14:00 UTC"
  const dm = new RegExp(String.raw`\b(by|before|on|until)?\s*${DAY_RE}(?![a-z])${TIME_RE}`, "i").exec(rest)
  if (dm) {
    const [, prep, word, mA, dA, dB, mB, h, mi, ap1, ap2] = dm
    const ap = ap1 ?? ap2
    const day = dayOf(word, mA, dA, dB, mB, now)
    if (day) {
      const t = withTime(day, h, mi, ap)
      if (prep && /by|before|until/i.test(prep)) win.end = t ?? new Date(day.getTime() + DAY)
      else if (t) {
        win.start = t
        win.dur = HOUR
      } else {
        win.start = day
        win.end = new Date(day.getTime() + DAY)
      }
      cut(dm)
    }
  } else {
    // "at 14:00 UTC" with no day: the next time that clock time comes round
    const tm = /\bat\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:utc|gmt|z)?\b/i.exec(rest)
    if (tm && (tm[2] || tm[3] || /utc|gmt/i.test(tm[0]))) {
      let t = withTime(utcDay(now), tm[1], tm[2], tm[3])
      if (t && t.getTime() <= now.getTime()) t = new Date(t.getTime() + DAY)
      if (t) {
        win.start = t
        win.dur = HOUR
        cut(tm)
      }
    }
  }

  // "in the next hour", "over the next 2 hours", "for 30 minutes", "within 3h"
  const nm = new RegExp(String.raw`\b(?:in|within|over|during|for)\s+(?:the\s+)?next\s+(?:${DUR}|(hour|day))`, "i").exec(rest)
  const fm = new RegExp(String.raw`\b(?:in|within|over|for)\s+(?:the\s+)?${DUR}`, "i").exec(rest)
  if (nm) {
    win.dur = nm[3] ? UNIT(nm[3]) : num(nm[1]) * UNIT(nm[2])
    cut(nm)
  } else if (fm) {
    win.dur = num(fm[1]) * UNIT(fm[2])
    cut(fm)
  } else if (/\bnext hour\b/i.test(rest)) {
    win.dur = HOUR
    rest = rest.replace(/\b(in\s+)?(the\s+)?next hour\b/i, "").trim()
  }
  return { win, rest }
}

// ---------- events ----------

interface PythParts {
  asset: Asset
  dir: "up" | "down"
  pct?: number
  level?: number
}

const DOWN = /\b(down|drops?|dropping|falls?|falling|fell|dips?|dumps?|declines?|loses?|lower|sinks?|slides?|crash(?:es)?|below|under|weaker|weakens?)\b|↓/i
const UP = /\b(up|rises?|rising|rally|rallies|gains?|pumps?|climbs?|jumps?|higher|above|over|surges?|stronger|strengthens?)\b|↑/i
const FOLLOW = /\b(follows?|same|too|as well|also)\b/i

const pctText = (p: number) => `${+p.toFixed(2)}%`

export function pythEvent(p: PythParts, start: Date, end: Date): SpecEvent {
  const arrow = p.dir === "down" ? "↓" : "↑"
  const op = p.dir === "down" ? "≤" : "≥"
  let label: string
  let rule: string
  if (p.level !== undefined) {
    label = `${p.asset.sym} ${p.dir === "down" ? "below" : "above"} ${p.level}`
    rule = `${p.asset.pair} at window end ${op} ${p.level}`
  } else {
    const pct = p.pct ?? 1
    label = `${p.asset.sym} ${arrow} ${pctText(pct)}`
    rule = `${p.asset.pair} at window end ${op} ${+(100 + (p.dir === "down" ? -pct : pct)).toFixed(2)}% of window start`
  }
  return { label, windowStart: start.toISOString(), windowEnd: end.toISOString(), settlement: { kind: "pyth", feed: p.asset.feed, rule } }
}

/** Reads asset, direction and size back out of a Pyth event. */
export function pythParts(e: SpecEvent): PythParts | undefined {
  if (e.settlement.kind !== "pyth") return undefined
  const feed = e.settlement.feed
  const asset = ASSETS.find((a) => a.feed === feed)
  if (!asset) return undefined
  const r = e.settlement.rule
  const dir = /≥|>=/.test(r) ? "up" : "down"
  const rel = /(\d+(?:\.\d+)?)%\s*of window start/.exec(r)
  if (rel) return { asset, dir, pct: Math.abs(+(Number(rel[1]) - 100).toFixed(2)) || 1 }
  const lvl = /(?:≤|≥|<=|>=)\s*\$?([\d.]+)/.exec(r)
  return { asset, dir, level: lvl ? Number(lvl[1]) : undefined, pct: lvl ? undefined : 1 }
}

function newsLabel(text: string) {
  let s = text
    .replace(/^\s*(?:and\s+|if\s+|that\s+|whether\s+)/i, "")
    .replace(/\s+(?:on|by|at|in)\s*$/i, "")
    .replace(/[?.!,;\s]+$/, "")
    .trim()
  const question = /^will\b/i.test(s) || /\?\s*$/.test(text)
  s = s.charAt(0).toUpperCase() + s.slice(1)
  return question && !s.endsWith("?") ? `${s}?` : s
}

export const newsRule = (label: string) => `Official sources confirm “${label.replace(/\?$/, "")}” within the window (news oracle)`

function newsCategory(text: string): Category | undefined {
  if (/\b(fed|fomc|rates?|cpi|inflation|jobs|payrolls|gdp|recession|ecb|boj|unemployment|earnings|ipo|stocks?|s&p|nasdaq)\b/i.test(text)) return "economy"
  if (/\b(game|match|wins?|beats?|cup|final|nba|nfl|mlb|nhl|league|championship|super bowl|olympics?|goal|score)\b/i.test(text)) return "sports"
  if (/\b(election|elect|vote|votes|president|senate|congress|parliament|tariffs?|bill|law|minister|government|shutdown|sanctions?|court)\b/i.test(text)) return "politics"
  if (/\b(etf|crypto|token|coin|stablecoin|sol|btc|eth|bitcoin|solana|ethereum)\b/i.test(text)) return "crypto"
  return undefined
}

/** Splits a description into its chain steps. */
const splitClauses = (text: string) =>
  text
    .split(/\s*(?:,\s*)?\b(?:and then|then|after that|afterwards|followed by|after which)\b\s*|\s*;\s*|\s*(?:->|→|=>)\s*/i)
    .map((s) => s.trim())
    .filter((s) => /[a-z0-9]/i.test(s))

interface Parsed {
  pyth?: PythParts
  news?: string
  win: Window
  text: string
}

function parseClause(raw: string, prev: PythParts | undefined, now: Date): Parsed {
  const { win, rest } = parseWhen(raw, now)
  const asset = findAsset(rest)
  // News words beat a passing asset mention ("Fed holds rates" mentions no price move)
  const priceTalk = asset && (DOWN.test(rest) || UP.test(rest) || /%|\$\d/.test(rest) || FOLLOW.test(rest) || rest.split(/\s+/).length <= 3)
  if (asset && priceTalk) {
    const pm = /(\d+(?:\.\d+)?)\s*%/.exec(rest)
    const lm = /\b(?:above|over|below|under|past|hits?|reach(?:es)?)\s*\$?\s*([\d,]+(?:\.\d+)?)\s*(k)?\b/i.exec(rest)
    const down = DOWN.test(rest)
    const up = UP.test(rest)
    const dir: "up" | "down" = down && !up ? "down" : up && !down ? "up" : down && up ? (rest.search(DOWN) < rest.search(UP) ? "down" : "up") : prev?.dir ?? "down"
    const level = lm && !pm ? Number(lm[1].replace(/,/g, "")) * (lm[2] ? 1000 : 1) : undefined
    const pct = pm ? Number(pm[1]) : level === undefined ? (FOLLOW.test(rest) || (!down && !up) ? prev?.pct : undefined) ?? 1 : undefined
    return { pyth: { asset, dir, pct, level }, win, text: raw }
  }
  return { news: newsLabel(rest || raw), win, text: raw }
}

/** How an event settles, read from its text: a Pyth feed when it is a price move on one, else the news oracle. */
export function detectSettlement(label: string): Settlement {
  const p = parseClause(label, undefined, new Date())
  if (p.pyth) return pythEvent(p.pyth, new Date(0), new Date(HOUR)).settlement
  return { kind: "news", rule: newsRule(label.trim()) }
}

function place(win: Window, prevEnd: Date) {
  let start = win.start ?? (win.end && win.dur ? new Date(win.end.getTime() - win.dur) : prevEnd)
  // events run in order and never start in the past
  if (start.getTime() < prevEnd.getTime()) start = prevEnd
  let end = win.end ?? new Date(start.getTime() + (win.dur ?? HOUR))
  if (end.getTime() <= start.getTime()) end = new Date(start.getTime() + (win.dur ?? HOUR))
  return { start, end }
}

function build(parsed: Parsed[], startAt: Date): SpecEvent[] {
  let prevEnd = startAt
  return parsed.slice(0, MAX_EVENTS).map((p) => {
    const { start, end } = place(p.win, prevEnd)
    prevEnd = end
    if (p.pyth) return pythEvent(p.pyth, start, end)
    return { label: p.news!, windowStart: start.toISOString(), windowEnd: end.toISOString(), settlement: { kind: "news", rule: newsRule(p.news!) } }
  })
}

export function specMeta(events: SpecEvent[]): { title: string; category: Category } {
  const title = events.map((e) => e.label.replace(/\?$/, "")).join(", then ")
  const feeds = events.flatMap((e) => (e.settlement.kind === "pyth" ? [e.settlement.feed] : []))
  let category: Category
  if (feeds.length === events.length) category = feeds.every((f) => f.startsWith("Crypto.")) ? "crypto" : "economy"
  else category = newsCategory(events.map((e) => e.label).join(" ")) ?? (feeds.length ? "crypto" : "politics")
  return { title: title.length > 80 ? `${title.slice(0, 77)}…` : title, category }
}

// ---------- replies ----------

export const fmtUtc = (iso: string) => {
  const d = new Date(iso)
  return `${MONTHS[d.getUTCMonth()].replace(/^./, (c) => c.toUpperCase())} ${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`
}

/** "Dec 8 11:00–12:00 UTC", or with both dates when the window crosses midnight. */
export const fmtRange = (a: string, b: string) => {
  const [s, e] = [fmtUtc(a), fmtUtc(b)]
  const sameDay = s.split(" ").slice(0, 2).join(" ") === e.split(" ").slice(0, 2).join(" ")
  return `${s}–${sameDay ? e.split(" ").pop() : e} UTC`
}

function describe(spec: MarketSpec) {
  const n = spec.events.length
  const head = n === 1 ? "A single-event market:" : `A chain of ${n} events, each one depending on the one before:`
  const lines = spec.events.map((e, i) => {
    const how = e.settlement.kind === "pyth" ? `Pyth ${feedName(e.settlement.feed)}` : "news oracle"
    return `${i + 1}. ${e.label} · ${fmtRange(e.windowStart, e.windowEnd)} · ${how}`
  })
  return [head, ...lines].join("\n")
}

// ---------- edits ----------

const ORD: Record<string, number> = { first: 0, "1st": 0, second: 1, "2nd": 1, third: 2, "3rd": 2, fourth: 3, "4th": 3, fifth: 4, "5th": 4, sixth: 5, "6th": 5 }

/** Which events a change talks about: by position ("the second", "event 2", "last") or by asset ("the BTC one"). */
function targets(text: string, events: SpecEvent[]): number[] {
  if (/\b(all|every|each|both)\b/i.test(text)) return events.map((_, i) => i)
  const out = new Set<number>()
  for (const m of text.matchAll(/\b(first|second|third|fourth|fifth|sixth|1st|2nd|3rd|4th|5th|6th|last)\b|(?:event|#|no\.?)\s*(\d)/gi)) {
    const i = m[2] ? Number(m[2]) - 1 : m[1].toLowerCase() === "last" ? events.length - 1 : ORD[m[1].toLowerCase()]
    if (i >= 0 && i < events.length) out.add(i)
  }
  if (out.size === 0)
    for (const a of ASSETS)
      if (a.re.test(text)) events.forEach((e, i) => e.settlement.kind === "pyth" && e.settlement.feed === a.feed && out.add(i))
  return [...out]
}

const reTime = (events: SpecEvent[], from: number, shift: number) =>
  events.map((e, i) =>
    i < from || !shift ? e : { ...e, windowStart: new Date(Date.parse(e.windowStart) + shift).toISOString(), windowEnd: new Date(Date.parse(e.windowEnd) + shift).toISOString() },
  )

function withSettlement(e: SpecEvent, kind: "pyth" | "news"): SpecEvent | string {
  if (kind === e.settlement.kind) return e
  if (kind === "news") return { ...e, settlement: { kind: "news", rule: newsRule(e.label) } }
  const p = parseClause(e.label, undefined, new Date()).pyth
  if (!p) return `“${e.label}” has no Pyth price feed, so it stays on the news oracle. Feeds: SOL, BTC, ETH, gold, USD/JPY, dollar index, US 2Y yield.`
  return pythEvent(p, new Date(e.windowStart), new Date(e.windowEnd))
}

/** Applies a follow-up change to the current draft. Returns undefined if the text isn't a change. */
function edit(text: string, cur: MarketSpec, now: Date): { events: SpecEvent[]; title?: string; note: string } | undefined {
  let events = cur.events.map((e) => ({ ...e }))
  const notes: string[] = []

  // add ETH after BTC / add the Fed holding rates at the end
  const add = /^\s*(?:please\s+)?(?:add|append|insert)\s+(.+)$/i.exec(text)
  if (add) {
    if (events.length >= MAX_EVENTS) return { events, note: `A market holds at most ${MAX_EVENTS} events. Remove one first.` }
    const [what, rel, ref] = add[1].split(/\s+\b(after|before)\b\s+/i)
    let at = events.length
    if (rel && ref) {
      const t = targets(ref, events)
      if (t.length) at = /before/i.test(rel) ? t[0] : t[t.length - 1] + 1
    } else if (/\b(at the start|first|before everything)\b/i.test(what)) at = 0
    const prevParts = at > 0 ? pythParts(events[at - 1]) : undefined
    const p = parseClause(what.replace(/\b(at the (start|end)|to the chain|as well)\b/gi, ""), prevParts, now)
    const prevEnd = at > 0 ? new Date(events[at - 1].windowEnd) : nextHour(now)
    const { start, end } = place(p.win, prevEnd)
    const ev = p.pyth ? pythEvent(p.pyth, start, end) : { label: p.news!, windowStart: start.toISOString(), windowEnd: end.toISOString(), settlement: { kind: "news" as const, rule: newsRule(p.news!) } }
    const next = events[at]
    const shift = next ? Math.max(0, end.getTime() - Date.parse(next.windowStart)) : 0
    events = reTime(events, at, shift)
    events.splice(at, 0, ev)
    return { events, note: `Added “${ev.label}” as event ${at + 1}.` }
  }

  // remove the second one / drop ETH
  if (/^\s*(?:please\s+)?(remove|drop|delete|cut|take out)\b/i.test(text)) {
    const t = targets(text, events)
    if (!t.length) return { events, note: "Which event should go? Say “remove the second” or name the asset." }
    if (events.length - t.length < 1) return { events, note: "A market needs at least one event." }
    const gone = t.map((i) => events[i].label)
    events = events.filter((_, i) => !t.includes(i))
    return { events, note: `Removed ${gone.map((g) => `“${g}”`).join(", ")}.` }
  }

  const t = targets(text, events)
  const pick = t.length ? t : events.length === 1 ? [0] : []

  // make the second window 2 hours
  const dm = new RegExp(String.raw`(?:window|long|last|lasts?|make|set|change|to)\D*?${DUR}`, "i").exec(text)
  if (dm && /window|long|last|hour|minute|min|day/i.test(text) && !/%/.test(text)) {
    const dur = num(dm[1]) * UNIT(dm[2])
    const which = pick.length ? pick : /\bwindows\b/i.test(text) ? events.map((_, i) => i) : []
    if (!which.length) notes.push("Which window? Say “the second window” or “all windows”.")
    for (const i of [...which].sort((a, b) => a - b)) {
      const e = events[i]
      const newEnd = Date.parse(e.windowStart) + dur
      const shift = newEnd - Date.parse(e.windowEnd)
      events[i] = { ...e, windowEnd: new Date(newEnd).toISOString() }
      // keep later events back to back
      if (shift && i + 1 < events.length && Date.parse(events[i + 1].windowStart) >= Date.parse(e.windowEnd)) events = reTime(events, i + 1, shift)
    }
    if (which.length) notes.push(`Window${which.length > 1 ? "s" : ""} ${which.map((i) => i + 1).join(", ")} now last${which.length > 1 ? "" : "s"} ${dur >= HOUR ? `${+(dur / HOUR).toFixed(2)} h` : `${dur / MIN} min`}.`)
  }

  // use the news oracle for the first one / use Pyth
  const wantsNews = /\b(news oracle|news|official sources?)\b/i.test(text) && /\b(use|switch|settle|via|with|by|through|make)\b/i.test(text)
  const wantsPyth = /\b(pyth|price feed)\b/i.test(text) && /\b(use|switch|settle|via|with|by|through|make)\b/i.test(text)
  if (wantsNews || wantsPyth) {
    const which = pick.length ? pick : events.map((_, i) => i)
    for (const i of which) {
      const r = withSettlement(events[i], wantsNews ? "news" : "pyth")
      if (typeof r === "string") notes.push(r)
      else events[i] = r
    }
    notes.push(`Event${which.length > 1 ? "s" : ""} ${which.map((i) => i + 1).join(", ")} now settle${which.length > 1 ? "" : "s"} by ${wantsNews ? "the news oracle" : "a Pyth price feed"}.`)
  }

  // make BTC 2% / make the first one up
  const pm = /(\d+(?:\.\d+)?)\s*%/.exec(text)
  const dirUp = /\b(up|upside|rise|higher)\b/i.test(text) && /\b(make|flip|change|instead|switch|to)\b/i.test(text)
  const dirDown = /\b(down|downside|drop|fall|lower)\b/i.test(text) && /\b(make|flip|change|instead|switch|to)\b/i.test(text)
  if (pm || dirUp !== dirDown) {
    const which = (pick.length ? pick : events.map((_, i) => i)).filter((i) => events[i].settlement.kind === "pyth")
    for (const i of which) {
      const p = pythParts(events[i])!
      events[i] = pythEvent(
        { ...p, pct: pm ? Number(pm[1]) : p.pct, level: pm ? undefined : p.level, dir: dirUp && !dirDown ? "up" : dirDown && !dirUp ? "down" : p.dir },
        new Date(events[i].windowStart),
        new Date(events[i].windowEnd),
      )
    }
    if (which.length) notes.push(`Updated ${which.map((i) => `“${events[i].label}”`).join(", ")}.`)
  }

  // call it "…"
  const tm = /\b(?:call it|title it|name it|rename it(?: to)?|title:?)\s+["“]?([^"”]+)["”]?\s*$/i.exec(text)
  if (tm) return { events, title: tm[1].trim(), note: [...notes, `Title set to “${tm[1].trim()}”.`].join(" ") }

  // a new time for one event: "move the first to tomorrow 14:00 UTC"
  if (!notes.length && pick.length && /\b(move|shift|start|at|on|by|tomorrow|today)\b/i.test(text)) {
    const { win } = parseWhen(text, now)
    if (win.start || win.end) {
      const i = pick[0]
      const e = events[i]
      const len = Date.parse(e.windowEnd) - Date.parse(e.windowStart)
      const start = win.start ?? new Date(Date.parse(e.windowStart))
      const end = win.end ?? new Date(start.getTime() + (win.dur ?? len))
      events[i] = { ...e, windowStart: start.toISOString(), windowEnd: end.toISOString() }
      notes.push(`Event ${i + 1} now runs ${fmtUtc(events[i].windowStart)}–${fmtUtc(events[i].windowEnd)} UTC.`)
    }
  }

  return notes.length ? { events, note: notes.join(" ") } : undefined
}

/** Text that asks to change the draft rather than describe a new market. */
const EDIT = /^\s*(?:please\s+)?(make|set|change|use|switch|add|append|insert|remove|drop|delete|cut|take|move|shift|flip|call|title|name|rename|settle|put|extend|shorten)\b|\binstead\b/i

/**
 * Drafts a market from words, or changes `current` when the text reads like a change.
 * Windows default to back-to-back 1-hour windows from the next whole UTC hour.
 */
export function draftLocal(text: string, current?: MarketSpec | null, now = new Date()): DraftResult {
  const clean = text.trim()
  if (current?.events.length && EDIT.test(clean)) {
    const changed = edit(clean, current, now)
    if (!changed) return { spec: current, reply: "I didn't catch that change. Try “make the second window 2 hours”, “use the news oracle for the first one” or “add ETH after BTC”." }
    const meta = specMeta(changed.events)
    // keep a title the user wrote; refresh one we generated
    const keepTitle = current.title && current.title !== specMeta(current.events).title
    const spec = { title: changed.title ?? (keepTitle ? current.title : meta.title), category: meta.category, events: changed.events }
    return { spec, reply: `${changed.note}\n\n${describe(spec)}` }
  }
  const parsed: Parsed[] = []
  for (const c of splitClauses(clean)) parsed.push(parseClause(c, parsed[parsed.length - 1]?.pyth, now))
  const events = build(parsed.length ? parsed : [parseClause(clean, undefined, now)], nextHour(now))
  const spec = { ...specMeta(events), events }
  const extra = parsed.length > MAX_EVENTS ? `\n\nOnly the first ${MAX_EVENTS} steps fit in one market.` : ""
  return { spec, reply: `${describe(spec)}\n\nEdit anything below, or tell me what to change.${extra}` }
}
