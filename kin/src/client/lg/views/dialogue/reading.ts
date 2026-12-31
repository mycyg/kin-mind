/* What she writes, read as blocks and runs. Every run remembers where it stands in the source, because the backend points at places in there. */

export type Run =
  | { readonly t: 'text'; readonly text: string; readonly at: number }
  | { readonly t: 'code'; readonly text: string; readonly at: number }
  | { readonly t: 'strong' | 'em' | 'del'; readonly runs: readonly Run[] }
  | { readonly t: 'link'; readonly href: string; readonly runs: readonly Run[] }
  | { readonly t: 'file'; readonly name: string }
  | { readonly t: 'break' }

export type Block =
  | { readonly t: 'p' | 'quote'; readonly runs: readonly Run[] }
  | { readonly t: 'h'; readonly runs: readonly Run[] }
  | { readonly t: 'ul' | 'ol'; readonly from: number; readonly items: readonly (readonly Run[])[] }
  | { readonly t: 'code'; readonly text: string }
  | { readonly t: 'table'; readonly head: readonly (readonly Run[])[]; readonly rows: readonly (readonly (readonly Run[])[])[] }
  | { readonly t: 'rule' }

interface Line { readonly text: string; readonly at: number }

const URL_END = /[\s<>"'`，。；：！？）】」』]/
const URL_TAIL = /[.,;:!?]+$/
const LOCAL = /^(?:file:\/\/|~?\/|\.\.?\/|[A-Za-z]:[/\\])|^[^\s<>:"|?*#]+\.[A-Za-z0-9]{1,10}(?:#L\d+.*|:\d+.*)?$/
const lastPart = (path: string): string => path.replace(/#L\d+.*$|:\d+(?::\d+)?$/, '').split(/[/\\]/).filter(Boolean).at(-1) ?? path

/** `open`: more is still coming, so a mark without its partner is only not finished yet. */
function runsOf(text: string, at: number, open: boolean, depth = 0): Run[] {
  const runs: Run[] = []
  let from = 0
  let i = 0
  const flush = (to: number): void => {
    if (to > from) runs.push({ t: 'text', text: text.slice(from, to), at: at + from })
  }
  const take = (run: Run | readonly Run[], to: number): void => {
    flush(i)
    runs.push(...(Array.isArray(run) ? run : [run]) as Run[])
    i = from = to
  }
  while (i < text.length) {
    const char = text[i]
    if (char === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i + 1) { take({ t: 'code', text: text.slice(i + 1, end), at: at + i + 1 }, end + 1); continue }
      if (end < 0 && open) { take(i + 1 < text.length ? { t: 'code', text: text.slice(i + 1), at: at + i + 1 } : [], text.length); continue }
    }
    const mark = text.startsWith('**', i) ? '**' : text.startsWith('~~', i) ? '~~' : char === '*' ? '*' : ''
    if (mark && depth < 4) {
      const start = i + mark.length
      const end = closing(text, start, mark)
      const kind = mark === '**' ? 'strong' : mark === '~~' ? 'del' : 'em'
      if (end > start) { take({ t: kind, runs: runsOf(text.slice(start, end), at + start, false, depth + 1) }, end + mark.length); continue }
      if (end < 0 && open && !/^\s/.test(text.slice(start))) { take(start < text.length ? { t: kind, runs: runsOf(text.slice(start), at + start, true, depth + 1) } : [], text.length); continue }
    }
    if (char === '[') {
      const link = /^\[([^\]\n]+)\]\((?:<([^>\n]+)>|((?:[^\s()]|\([^\s()]*\))+))\)/.exec(text.slice(i))
      const target = link?.[2] ?? link?.[3] ?? ''
      if (link?.[1] && /^https?:\/\//.test(target)) { take({ t: 'link', href: target, runs: runsOf(link[1], at + i + 1, false, depth + 1) }, i + link[0].length); continue }
      if (link?.[1] && LOCAL.test(target)) { take({ t: 'file', name: LOCAL.test(link[1]) ? lastPart(link[1]) : link[1].trim() }, i + link[0].length); continue }
      const half = open && !link ? /^\[([^\]\n]*)(?:\](?:\([^)\s]*)?)?$/.exec(text.slice(i)) : null
      if (half) { take(half[1] ? { t: 'text', text: half[1], at: at + i + 1 } : [], text.length); continue }
    }
    if (char === 'h' && /^https?:\/\//.test(text.slice(i, i + 8))) {
      let end = i
      while (end < text.length && !URL_END.test(text[end] ?? '')) end++
      const href = text.slice(i, end).replace(URL_TAIL, '')
      if (href.length > 8) {
        // an address is read by its place, not by all that follows it
        const shown = href.replace(/^https?:\/\/(?:www\.)?/, '')
        take({ t: 'link', href, runs: [{ t: 'text', text: shown.length > 36 ? shown.slice(0, 34) + '…' : shown, at: at + i + href.length - shown.length }] }, i + href.length)
        continue
      }
    }
    i++
  }
  flush(text.length)
  return runs
}

function closing(text: string, start: number, mark: string): number {
  if (mark === '*' && /^[\s*]/.test(text.slice(start, start + 1))) return start // a lone star is a star
  for (let end = text.indexOf(mark, start); end >= 0; end = text.indexOf(mark, end + 1)) {
    if (mark === '*' && (text[end + 1] === '*' || /\s/.test(text[end - 1] ?? ''))) { if (text[end + 1] === '*') end++; continue }
    if (end > start) return end
  }
  return -1
}

const linesTogether = (lines: readonly Line[], open: boolean): Run[] =>
  lines.flatMap((line, index) => [...(index > 0 ? [{ t: 'break' } as const] : []), ...runsOf(line.text, line.at, open && index === lines.length - 1)])

const LIST = /^(\s*)(?:([-*•+])|(\d{1,3})[.)、])(\s+)(?=\S)/
const cells = (line: Line): Line[] => {
  const out: Line[] = []
  let from = line.text.startsWith('|') ? 1 : 0
  const end = line.text.trimEnd().endsWith('|') ? line.text.trimEnd().length - 1 : line.text.length
  for (let i = from; i <= end; i++) {
    if (i < end && line.text[i] !== '|') continue
    const cell = line.text.slice(from, i)
    out.push({ text: cell.trim(), at: line.at + from + (cell.length - cell.trimStart().length) })
    from = i + 1
  }
  return out
}

export function read(source: string, open = false): Block[] {
  const lines: Line[] = []
  for (let at = 0; at <= source.length;) {
    const end = source.indexOf('\n', at)
    const stop = end < 0 ? source.length : end
    lines.push({ text: source.slice(at, stop).replace(/\r$/, ''), at })
    at = stop + 1
  }
  const blocks: Block[] = []
  let para: Line[] = []
  let kind: 'p' | 'quote' = 'p'
  const close = (more: boolean): void => {
    if (para.length) blocks.push({ t: kind, runs: linesTogether(para, more) })
    para = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as Line
    const last = i === lines.length - 1
    if (!line.text.trim()) { close(false); continue }
    if (/^\s*```/.test(line.text)) {
      close(false)
      const code: string[] = []
      while (++i < lines.length && !/^\s*```\s*$/.test(lines[i]?.text ?? '')) code.push(lines[i]?.text ?? '')
      if (code.length || !open) blocks.push({ t: 'code', text: code.join('\n') })
      continue
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line.text)) { close(false); blocks.push({ t: 'rule' }); continue }
    const heading = /^(#{1,6})\s+(?=\S)/.exec(line.text)
    if (heading) {
      close(false)
      blocks.push({ t: 'h', runs: runsOf(line.text.slice(heading[0].length), line.at + heading[0].length, open && last) })
      continue
    }
    if (line.text.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1]?.text ?? '')) {
      close(false)
      const row = (one: Line) => cells(one).map((cell) => runsOf(cell.text, cell.at, false))
      const head = row(line)
      const rows: ReturnType<typeof row>[] = []
      for (i += 2; lines[i]?.text.includes('|'); i++) rows.push(row(lines[i] as Line))
      i--
      blocks.push({ t: 'table', head, rows })
      continue
    }
    const item = LIST.exec(line.text)
    if (item) {
      close(false)
      const t = item[3] === undefined ? 'ul' : 'ol'
      const runs = runsOf(line.text.slice(item[0].length), line.at + item[0].length, open && last)
      const before = blocks.at(-1)
      if (before && 'items' in before && before.t === t) blocks[blocks.length - 1] = { ...before, items: [...before.items, runs] }
      else blocks.push({ t, from: Number(item[3] ?? 1), items: [runs] })
      continue
    }
    const quote = /^\s*>\s?/.exec(line.text)
    const now = quote ? 'quote' : 'p'
    if (now !== kind) close(false)
    kind = now
    para.push(quote ? { text: line.text.slice(quote[0].length), at: line.at + quote[0].length } : line)
  }
  close(open)
  return blocks
}

/* The places that came from a memory */

export interface Lit { readonly from: number; readonly to: number; readonly memoryId: string }

const CLAUSE = /[，。；：！？、\n,;!?]/
/** The backend marks by letters; what lights up on the page is whole clauses, all in one paragraph, and never half a word. */
export function tidyLit(text: string, start: number, end: number): readonly [number, number] | null {
  let best: readonly [number, number] | null = null
  for (let from = Math.max(0, start); from < end;) {
    const stop = text.indexOf('\n', from)
    const to = Math.min(end, stop < 0 ? text.length : stop)
    if (to > from && (best === null || to - from > best[1] - best[0])) best = [from, to]
    if (stop < 0) break
    from = stop + 1
  }
  if (best === null) return null
  let [from, to] = best
  const [first, last] = [clauseAt(text, from), clauseAt(text, to - 1)]
  if (first[1] < to && from > first[0]) from = first[1] - from >= (first[1] - first[0]) / 2 ? first[0] : first[1]
  if (last[0] > from && to < last[1]) to = to - last[0] >= (last[1] - last[0]) / 2 ? last[1] : last[0]
  while (from < to && /[\s，。；：！？、,;!?]/.test(text[from] ?? '')) from++
  while (to > from && /[\s，。；：！？、,;!?.]/.test(text[to - 1] ?? '')) to--
  return to - from > 1 ? [from, to] : null
}
function clauseAt(text: string, at: number): readonly [number, number] {
  let from = at
  let to = at
  while (from > 0 && !CLAUSE.test(text[from - 1] ?? '')) from--
  while (to < text.length && !CLAUSE.test(text[to] ?? '')) to++
  return [from, to]
}
