import { Fragment, type ReactNode } from "react"

/** Inline marks: **bold**, *italic* / _italic_, `code`, [text](https://…). Everything else stays plain text. */
function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(\*\*[^*]+\*\*|(?<!\w)__[^_]+__(?!\w)|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|\*[^*\s][^*]*\*|(?<!\w)_[^_\s][^_]*_(?!\w))/g
  let last = 0
  let i = 0
  for (const m of text.matchAll(re)) {
    const tok = m[0]
    if (m.index! > last) out.push(text.slice(last, m.index))
    const k = `${key}-${i++}`
    if (tok.startsWith("**") || tok.startsWith("__")) out.push(<strong key={k} className="font-semibold text-foreground">{inline(tok.slice(2, -2), k)}</strong>)
    else if (tok.startsWith("`")) out.push(<code key={k} className="bg-secondary/70 px-1 text-accent">{tok.slice(1, -1)}</code>)
    else if (tok.startsWith("[")) {
      const [, label, href] = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok)!
      out.push(<a key={k} href={href} target="_blank" rel="noreferrer" className="text-accent underline underline-offset-2">{label}</a>)
    } else out.push(<em key={k} className="italic text-foreground/80">{inline(tok.slice(1, -1), k)}</em>)
    last = m.index! + tok.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

type Block =
  | { kind: "p"; lines: string[] }
  | { kind: "h"; level: number; text: string }
  | { kind: "ul" | "ol"; items: string[] }
  | { kind: "hr" }
  | { kind: "quote"; lines: string[] }

function blocks(src: string): Block[] {
  const out: Block[] = []
  const last = () => out[out.length - 1]
  for (const raw of src.replace(/\r/g, "").split("\n")) {
    const line = raw.trimEnd()
    if (!line.trim()) {
      out.push({ kind: "p", lines: [] })
      continue
    }
    let m: RegExpExecArray | null
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) out.push({ kind: "hr" })
    else if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) out.push({ kind: "h", level: m[1].length, text: m[2] })
    else if ((m = /^\s*[-*•]\s+(.*)$/.exec(line))) {
      const b = last()
      if (b?.kind === "ul") b.items.push(m[1])
      else out.push({ kind: "ul", items: [m[1]] })
    } else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) {
      const b = last()
      if (b?.kind === "ol") b.items.push(m[1])
      else out.push({ kind: "ol", items: [m[1]] })
    } else if ((m = /^>\s?(.*)$/.exec(line))) {
      const b = last()
      if (b?.kind === "quote") b.lines.push(m[1])
      else out.push({ kind: "quote", lines: [m[1]] })
    } else {
      const b = last()
      if (b?.kind === "p" && b.lines.length) b.lines.push(line)
      else if ((b?.kind === "ul" || b?.kind === "ol") && /^\s{2,}/.test(raw)) b.items[b.items.length - 1] += " " + line.trim()
      else out.push({ kind: "p", lines: [line] })
    }
  }
  return out.filter((b) => b.kind !== "p" || b.lines.length > 0)
}

/** A small, safe markdown renderer for agent replies: no HTML is ever injected. */
export function Markdown({ text }: { text: string }) {
  return (
    <div className="space-y-3 font-mono text-[12px] leading-relaxed text-foreground/90">
      {blocks(text).map((b, i) => {
        const k = String(i)
        switch (b.kind) {
          case "hr":
            return <hr key={k} className="border-border" />
          case "h":
            return (
              <p key={k} className={b.level <= 2 ? "font-display text-xl tracking-wide text-foreground" : "font-semibold uppercase tracking-wider text-foreground"}>
                {inline(b.text, k)}
              </p>
            )
          case "ul":
            return (
              <ul key={k} className="space-y-1 pl-4">
                {b.items.map((it, j) => (
                  <li key={j} className="relative before:absolute before:-left-3 before:text-accent before:content-['·']">{inline(it, `${k}-${j}`)}</li>
                ))}
              </ul>
            )
          case "ol":
            return (
              <ol key={k} className="list-decimal space-y-1 pl-5 marker:text-accent">
                {b.items.map((it, j) => (
                  <li key={j}>{inline(it, `${k}-${j}`)}</li>
                ))}
              </ol>
            )
          case "quote":
            return (
              <blockquote key={k} className="border-l-2 border-accent/60 pl-3 text-muted-foreground">
                {b.lines.map((l, j) => (
                  <Fragment key={j}>{j > 0 && <br />}{inline(l, `${k}-${j}`)}</Fragment>
                ))}
              </blockquote>
            )
          default:
            return (
              <p key={k}>
                {b.lines.map((l, j) => (
                  <Fragment key={j}>{j > 0 && <br />}{inline(l, `${k}-${j}`)}</Fragment>
                ))}
              </p>
            )
        }
      })}
    </div>
  )
}
