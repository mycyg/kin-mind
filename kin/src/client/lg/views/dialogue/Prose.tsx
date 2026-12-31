/* What she writes, set as she would set it: paragraphs, lists, a word in bold. Phrases that came from a memory can light up in it. */
import { Fragment, memo, useMemo } from 'react'
import type { ReactNode } from 'react'
import { fileKind } from '../../words.js'
import { GlassIcon } from '../../ui/Controls.js'
import type { IconName } from '../../ui/Controls.js'
import { read } from './reading.js'
import type { Lit, Run } from './reading.js'

export interface ProseProps {
  readonly text: string
  /** More is still coming. */
  readonly open?: boolean | undefined
  readonly lit?: readonly Lit[] | undefined
  /** The memory whose note is open. */
  readonly shown?: string | undefined
  readonly onLit?: ((memoryId: string, phrase: HTMLElement) => void) | undefined
}

const FILE_ICONS: Readonly<Partial<Record<ReturnType<typeof fileKind>, IconName>>> = { image: 'photo', patch: 'branch', audio: 'play', video: 'play', archive: 'archive' }
export const fileIcon = (name: string): IconName => FILE_ICONS[fileKind(name)] ?? 'file'

/** The last letters of a paragraph keep together, so that none of them stands alone on a line. */
const TAIL = /(?:[^\s\x20-\x7e]{3}|[^\s\x20-\x7e]{2} ?[\x21-\x7e]{1,8})[，。！？、；：」』）”…]*$/

export const Prose = memo(function Prose({ text, open = false, lit, shown, onLit }: ProseProps) {
  const blocks = useMemo(() => read(text, open), [text, open])

  const letters = (words: string, at: number, last: boolean): ReactNode => {
    const tail = last && words.length > 14 ? TAIL.exec(words) : null
    const plain = (part: string, from: number): ReactNode => (tail && from + part.length > tail.index
      ? <>{part.slice(0, Math.max(0, tail.index - from))}<span className="prose-tail">{part.slice(Math.max(0, tail.index - from))}</span></>
      : part)
    const marks = lit?.filter((mark) => mark.from < at + words.length && mark.to > at) ?? []
    if (marks.length === 0) return plain(words, 0)
    const out: ReactNode[] = []
    let from = 0
    for (const { memoryId, ...mark } of marks) {
      const [start, end] = [Math.max(from, mark.from - at), Math.min(words.length, mark.to - at)]
      if (end <= start) continue
      if (start > from) out.push(<span key={from}>{plain(words.slice(from, start), from)}</span>)
      out.push(
        // not a button element: those cannot run over the end of a line
        <span
          key={start} className="lit" role="button" tabIndex={mark.from >= at ? 0 : -1} data-memory={memoryId} aria-expanded={shown === memoryId}
          onClick={(event) => onLit?.(memoryId, event.currentTarget)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            onLit?.(memoryId, event.currentTarget)
          }}
        >
          {plain(words.slice(start, end), start)}
        </span>,
      )
      from = end
    }
    if (from < words.length) out.push(<span key={from}>{plain(words.slice(from), from)}</span>)
    return out
  }

  const runs = (list: readonly Run[], whole: boolean): ReactNode => list.map((run, index) => {
    const last = whole && index === list.length - 1
    switch (run.t) {
      case 'text': return <Fragment key={index}>{letters(run.text, run.at, last)}</Fragment>
      case 'code': return <code key={index}>{run.text}</code>
      case 'break': return <br key={index} />
      case 'link': return <a key={index} href={run.href} target="_blank" rel="noopener noreferrer">{runs(run.runs, false)}</a>
      case 'file': return <span key={index} className="prose-file"><GlassIcon name={fileIcon(run.name)} size={14} />{run.name}</span>
      default: {
        const Tag = run.t
        return <Tag key={index}>{runs(run.runs, last)}</Tag>
      }
    }
  })

  return (
    <div className="prose">
      {blocks.map((block, index) => {
        const whole = !open || index < blocks.length - 1
        switch (block.t) {
          case 'p': return <p key={index}>{runs(block.runs, whole)}</p>
          case 'h': return <p key={index} className="prose-head">{runs(block.runs, false)}</p>
          case 'quote': return <blockquote key={index}>{runs(block.runs, whole)}</blockquote>
          case 'ul': return <ul key={index}>{block.items.map((item, i) => <li key={i}>{runs(item, whole)}</li>)}</ul>
          case 'ol': return <ol key={index} start={block.from}>{block.items.map((item, i) => <li key={i}>{runs(item, whole)}</li>)}</ol>
          case 'code': return <pre key={index}><code>{block.text}</code></pre>
          case 'rule': return <hr key={index} />
          case 'table': return (
            <div key={index} className="prose-table">
              <table>
                <thead><tr>{block.head.map((cell, i) => <th key={i}>{runs(cell, false)}</th>)}</tr></thead>
                <tbody>{block.rows.map((row, i) => <tr key={i}>{block.head.map((_, j) => <td key={j}>{runs(row[j] ?? [], false)}</td>)}</tr>)}</tbody>
              </table>
            </div>
          )
        }
      })}
    </div>
  )
})
