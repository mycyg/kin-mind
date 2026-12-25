/** Lightweight, zero-dependency rich text renderer (paragraphs, headings, emphasis, strikethrough, inline code, fenced blocks with copy, quotes, lists, tables, safe links). */
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { stripInternalMarkers } from '../compaction-text.js'
import { Check, Copy } from './icons.js'

export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* fallback below */ }
  try {
    if (typeof document === 'undefined') return false
    const el = document.createElement('textarea')
    el.value = text
    el.setAttribute('readonly', '')
    el.style.position = 'fixed'
    el.style.opacity = '0'
    document.body.appendChild(el)
    el.select()
    const ok = document.execCommand('copy')
    el.remove()
    return ok
  } catch {
    return false
  }
}

export interface RichTextOptions {
  /** Maps lowercase handle / alias (without @) to display name for inline @mention pills. */
  mentions?: ReadonlyMap<string, string>
  /** Resolves a local file markdown link target/label to an open callback (e.g. artifact preview). */
  openFile?: (path: string, label: string) => (() => void) | undefined
}

export function RichText({ text, mentions, openFile }: { text: string } & RichTextOptions) {
  text = stripInternalMarkers(text)
  const blocks = splitCodeBlocks(text)
  const opts: RichTextOptions | undefined = mentions || openFile ? { mentions, openFile } : undefined
  return (
    <div className="kin-rt">
      {blocks.map((block, index) => block.kind === 'code'
        ? <CodeBlock key={index} lang={block.lang} text={block.text} />
        : <Prose key={index} text={block.text} opts={opts} />)}
    </div>
  )
}

function CodeBlock({ lang, text }: { lang?: string; text: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number>()
  useEffect(() => () => { if (timer.current !== undefined) window.clearTimeout(timer.current) }, [])
  const onCopy = () => {
    void copyText(text).then((ok) => {
      if (!ok) return
      setCopied(true)
      if (timer.current !== undefined) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => { timer.current = undefined; setCopied(false) }, 1600)
    })
  }
  return (
    <pre className="kin-rt-pre">
      <div className="kin-rt-pre-head">
        <span className="kin-rt-lang">{lang ?? ''}</span>
        <button type="button" className="kin-rt-copy" onClick={onCopy} aria-label={copied ? '已复制代码' : '复制代码'}>
          {copied ? <><Check size={11} /> 已复制</> : <><Copy size={11} /> 复制</>}
        </button>
      </div>
      <code>{text}</code>
    </pre>
  )
}

type Segment = { kind: 'prose'; text: string } | { kind: 'code'; lang?: string; text: string }

/** Splits normalized markdown into prose and fenced code blocks, supporting `c++`/`c#` tags and unclosed streaming fences. */
export function splitCodeBlocks(raw: string): Segment[] {
  const input = raw.replace(/\r\n?/g, '\n')
  const lines = input.split('\n')
  const out: Segment[] = []
  let prose: string[] = []
  let inCode = false
  let lang: string | undefined
  let code: string[] = []

  const flushProse = () => {
    if (!prose.length) return
    out.push({ kind: 'prose', text: prose.join('\n') })
    prose = []
  }

  for (const line of lines) {
    if (!inCode) {
      const open = line.match(/^\s*```([^\n`]*)$/)
      if (open) {
        flushProse()
        inCode = true
        const tag = open[1]!.trim()
        lang = tag || undefined
        code = []
        continue
      }
      prose.push(line)
    } else if (/^\s*```\s*$/.test(line)) {
      out.push({ kind: 'code', lang, text: code.join('\n') })
      inCode = false
      lang = undefined
      code = []
    } else {
      code.push(line)
    }
  }
  if (inCode) {
    // Graceful unclosed streaming fence: render as a code block instead of flickering raw backticks.
    out.push({ kind: 'code', lang, text: code.join('\n') })
  } else {
    flushProse()
  }
  return out
}

const HEADING_RE = /^(#{1,6})\s+(.+)$/
const UL_RE = /^\s*[-*•]\s+(.*)$/
const OL_RE = /^\s*\d+[.)]\s+(.*)$/
const QUOTE_RE = /^\s*>\s?(.*)$/
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/

function parseTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  return trimmed.split('|').map((cell) => cell.trim())
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false
  const head = lines[idx]!
  const sep = lines[idx + 1]!
  if (!head.includes('|') || !sep.includes('|')) return false
  return TABLE_SEP_RE.test(sep)
}

function Prose({ text, opts }: { text: string; opts?: RichTextOptions }) {
  const lines = text.split('\n')
  const nodes: ReactNode[] = []
  let i = 0
  let key = 0

  while (i < lines.length) {
    const line = lines[i]!
    if (!line.trim()) { i++; continue }

    const heading = line.match(HEADING_RE)
    if (heading) {
      nodes.push(<p key={key++} className="kin-rt-h" data-level={heading[1]!.length}>{inline(heading[2]!, 0, opts)}</p>)
      i++
      continue
    }

    if (isTableStart(lines, i)) {
      const headers = parseTableRow(line)
      i += 2
      const bodyRows: string[][] = []
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|') && !HEADING_RE.test(lines[i]!)) {
        bodyRows.push(parseTableRow(lines[i]!))
        i++
      }
      nodes.push(
        <div key={key++} className="kin-rt-table-wrap">
          <table className="kin-rt-table">
            <thead>
              <tr>{headers.map((cell, ci) => <th key={ci}>{inline(cell, 0, opts)}</th>)}</tr>
            </thead>
            {bodyRows.length ? (
              <tbody>
                {bodyRows.map((row, ri) => (
                  <tr key={ri}>{headers.map((_, ci) => <td key={ci}>{inline(row[ci] ?? '', 0, opts)}</td>)}</tr>
                ))}
              </tbody>
            ) : null}
          </table>
        </div>,
      )
      continue
    }

    if (UL_RE.test(line)) {
      const items: string[] = []
      while (i < lines.length && UL_RE.test(lines[i]!)) {
        items.push(lines[i]!.match(UL_RE)![1]!)
        i++
      }
      nodes.push(
        <ul key={key++} className="kin-rt-list">
          {items.map((item, idx) => <li key={idx}>{inline(item, 0, opts)}</li>)}
        </ul>,
      )
      continue
    }

    if (OL_RE.test(line)) {
      const items: string[] = []
      while (i < lines.length && OL_RE.test(lines[i]!)) {
        items.push(lines[i]!.match(OL_RE)![1]!)
        i++
      }
      nodes.push(
        <ol key={key++} className="kin-rt-list kin-rt-ol">
          {items.map((item, idx) => <li key={idx}>{inline(item, 0, opts)}</li>)}
        </ol>,
      )
      continue
    }

    if (QUOTE_RE.test(line)) {
      const quoted: string[] = []
      while (i < lines.length && QUOTE_RE.test(lines[i]!)) {
        quoted.push(lines[i]!.match(QUOTE_RE)![1]!)
        i++
      }
      nodes.push(<blockquote key={key++} className="kin-rt-quote">{inlineLines(quoted, opts)}</blockquote>)
      continue
    }

    const para: string[] = []
    while (
      i < lines.length
      && lines[i]!.trim()
      && !HEADING_RE.test(lines[i]!)
      && !UL_RE.test(lines[i]!)
      && !OL_RE.test(lines[i]!)
      && !QUOTE_RE.test(lines[i]!)
      && !isTableStart(lines, i)
    ) {
      para.push(lines[i]!)
      i++
    }
    nodes.push(<p key={key++} className="kin-rt-p">{inlineLines(para, opts)}</p>)
  }

  return <>{nodes}</>
}

function inlineLines(lines: string[], opts?: RichTextOptions): ReactNode {
  return lines.map((line, idx) => (
    <Fragment key={idx}>
      {idx > 0 ? <br /> : null}
      {inline(line, 0, opts)}
    </Fragment>
  ))
}

const URL_STOP = /[\s<>"'`）】」』]/
const URL_TRAIL = /[.,;:!?，。；：！？]+$/

function scanBareUrl(text: string, start: number): number {
  let i = start
  let parens = 0
  while (i < text.length) {
    const ch = text[i]!
    if (URL_STOP.test(ch)) break
    if (ch === '(') { parens++; i++; continue }
    if (ch === ')') {
      if (parens === 0) break
      parens--
      i++
      continue
    }
    i++
  }
  return i
}

const LOCAL_FILE_TARGET = /^(?:file:\/\/\/|\/|~\/|\.\.?\/|[A-Za-z]:[/\\])/
const RELATIVE_FILE_TARGET = /^(?![A-Za-z][A-Za-z0-9+.-]*:)[^\s<>:"|?*#]+\.[A-Za-z0-9]{1,10}(?:#L\d+(?:-L?\d+)?|:\d+(?::\d+)?)?$/

function classifyLinkTarget(raw: string): { kind: 'http' | 'file'; href: string } | null {
  if (raw.startsWith('http://') || raw.startsWith('https://')) return { kind: 'http', href: raw }
  if (LOCAL_FILE_TARGET.test(raw) || RELATIVE_FILE_TARGET.test(raw)) {
    const clean = raw.startsWith('file://') ? decodeSafeUri(raw.replace(/^file:\/\/(?:localhost)?/, '')) : raw
    return { kind: 'file', href: clean }
  }
  return null
}

function decodeSafeUri(value: string): string {
  try { return decodeURIComponent(value) } catch { return value }
}

function cleanFileLabel(label: string, path: string): string {
  const trimmed = label.trim()
  const baseOf = (raw: string) => {
    const withoutLine = raw.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '')
    const parts = withoutLine.split(/[/\\]/).filter(Boolean)
    return parts.at(-1) || trimmed || raw
  }
  if (!trimmed || LOCAL_FILE_TARGET.test(trimmed)) return baseOf(trimmed || path)
  return trimmed
}

function scanMarkdownLink(text: string, start: number): { kind: 'http' | 'file'; label: string; href: string; end: number } | null {
  const closeBracket = text.indexOf(']', start + 1)
  if (closeBracket <= start + 1) return null
  if (text[closeBracket + 1] !== '(') return null
  const hrefStart = closeBracket + 2
  const label = text.slice(start + 1, closeBracket)
  // Support CommonMark angle-bracketed destinations: [file.md](</path/with spaces/file.md>)
  if (text[hrefStart] === '<') {
    const closeAngle = text.indexOf('>', hrefStart + 1)
    if (closeAngle > hrefStart + 1 && text[closeAngle + 1] === ')') {
      const target = text.slice(hrefStart + 1, closeAngle).trim()
      const classified = classifyLinkTarget(target)
      if (!classified) return null
      return { ...classified, label, end: closeAngle + 2 }
    }
    return null
  }
  let i = hrefStart
  let parens = 0
  while (i < text.length) {
    const ch = text[i]!
    if (/\s/.test(ch)) return null
    if (ch === '(') { parens++; i++; continue }
    if (ch === ')') {
      if (parens === 0) {
        const classified = classifyLinkTarget(text.slice(hrefStart, i))
        if (!classified) return null
        return { ...classified, label, end: i + 1 }
      }
      parens--
      i++
      continue
    }
    i++
  }
  return null
}

const MENTION_BEFORE = /[A-Za-z0-9_.-]/
const MENTION_AFTER = /[A-Za-z0-9_-]/

function scanMention(text: string, start: number, mentions: ReadonlyMap<string, string>): { display: string; end: number } | null {
  if (start > 0 && MENTION_BEFORE.test(text[start - 1]!)) return null
  if (text.startsWith('@kin-ref:', start)) return null
  const rest = text.slice(start + 1)
  const lower = rest.toLowerCase()
  let bestKey = ''
  let bestDisplay = ''
  for (const [key, display] of mentions) {
    if (!key || key.length <= bestKey.length) continue
    if (!lower.startsWith(key)) continue
    const next = rest[key.length]
    if (next && MENTION_AFTER.test(next)) continue
    bestKey = key
    bestDisplay = display
  }
  return bestKey ? { display: bestDisplay, end: start + 1 + bestKey.length } : null
}

function FileGlyph() {
  return (
    <svg className="kin-rt-file-icon" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 2.5h5.2L12.5 5.8V13.5H4V2.5Z" />
      <path d="M9 2.5v3.5h3.5" />
    </svg>
  )
}

function findDelimited(text: string, start: number, delim: string): number {
  const contentStart = start + delim.length
  if (contentStart >= text.length) return -1
  let pos = contentStart
  while (pos < text.length) {
    let end = text.indexOf(delim, pos)
    if (end === -1) return -1
    if (delim === '**') {
      while (text[end + 2] === '*') end++
    }
    if (end > contentStart) return end
    pos = end + 1
  }
  return -1
}

function inline(text: string, depth = 0, opts?: RichTextOptions): ReactNode {
  if (depth > 4) return text
  const nodes: ReactNode[] = []
  let buf = ''
  let i = 0
  let key = 0

  const flush = () => {
    if (!buf) return
    nodes.push(buf)
    buf = ''
  }

  while (i < text.length) {
    const ch = text[i]!

    // Inline code: `code`
    if (ch === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i + 1) {
        flush()
        nodes.push(<code key={key++} className="kin-rt-code">{text.slice(i + 1, end)}</code>)
        i = end + 1
        continue
      }
    }

    // Bold: **text** (supports nested inline formatting)
    if (ch === '*' && text[i + 1] === '*') {
      const end = findDelimited(text, i, '**')
      if (end !== -1) {
        flush()
        nodes.push(<strong key={key++}>{inline(text.slice(i + 2, end), depth + 1, opts)}</strong>)
        i = end + 2
        continue
      }
    }

    // Strikethrough: ~~text~~
    if (ch === '~' && text[i + 1] === '~') {
      const end = findDelimited(text, i, '~~')
      if (end !== -1) {
        flush()
        nodes.push(<del key={key++}>{inline(text.slice(i + 2, end), depth + 1, opts)}</del>)
        i = end + 2
        continue
      }
    }

    // Italic: *text* (non-whitespace edges, not **)
    if (ch === '*' && text[i + 1] !== '*' && text[i + 1] && !/\s/.test(text[i + 1]!)) {
      let end = text.indexOf('*', i + 1)
      while (end !== -1 && (text[end + 1] === '*' || /\s/.test(text[end - 1]!))) {
        end = text.indexOf('*', end + 1)
      }
      if (end > i + 1) {
        flush()
        nodes.push(<em key={key++}>{inline(text.slice(i + 1, end), depth + 1, opts)}</em>)
        i = end + 1
        continue
      }
    }

    // Markdown link: [label](https://...) or local file [label](</path/to/file>)
    if (ch === '[') {
      const link = scanMarkdownLink(text, i)
      if (link) {
        flush()
        if (link.kind === 'http') {
          nodes.push(
            <a key={key++} className="kin-rt-link" href={link.href} target="_blank" rel="noopener noreferrer">
              {inline(link.label, depth + 1, opts)}
            </a>,
          )
        } else {
          const display = cleanFileLabel(link.label, link.href)
          const open = opts?.openFile?.(link.href, display)
          nodes.push(open ? (
            <button key={key++} type="button" className="kin-rt-file" data-clickable="" title={display} onClick={open}>
              <FileGlyph />
              <span>{display}</span>
            </button>
          ) : (
            <span key={key++} className="kin-rt-file" title={link.href}>
              <FileGlyph />
              <span>{display}</span>
            </span>
          ))
        }
        i = link.end
        continue
      }
    }

    // Inline @mention chips when configured (e.g. Swarm group chat)
    if (ch === '@' && opts?.mentions?.size) {
      const mention = scanMention(text, i, opts.mentions)
      if (mention) {
        flush()
        nodes.push(<span key={key++} className="kin-rt-mention">@{mention.display}</span>)
        i = mention.end
        continue
      }
    }

    // Bare HTTP(S) URL with balanced parentheses
    if (ch === 'h' && (text.startsWith('https://', i) || text.startsWith('http://', i))) {
      const end = scanBareUrl(text, i)
      const raw = text.slice(i, end)
      const clean = raw.replace(URL_TRAIL, '')
      if (clean.length > 8) {
        flush()
        nodes.push(<a key={key++} className="kin-rt-link" href={clean} target="_blank" rel="noopener noreferrer">{clean}</a>)
        const tail = raw.slice(clean.length)
        if (tail) nodes.push(tail)
        i = end
        continue
      }
    }

    buf += ch
    i++
  }

  flush()
  return nodes
}
