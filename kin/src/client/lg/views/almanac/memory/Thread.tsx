/* A thread with its knots, from the first talk to what is still open. At its left the day, or what kind of knot it is. */
import { useState } from 'react'
import { More } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { Rewrite } from './Rewrite.js'

/** step: something happened. turn: it was put right. tied: it is settled. open: it still waits. */
type KnotKind = 'step' | 'turn' | 'tied' | 'open'

export interface Knot {
  readonly key: string
  readonly kind: KnotKind
  /** 今天 12:55, 说定了, 还等着. */
  readonly lead?: string | undefined
  readonly text: string
  /** Given, it can be written anew. */
  readonly onRewrite?: ((text: string) => void) | undefined
  readonly onRemove?: ((node: HTMLElement | null) => void) | undefined
}

export function Thread({ knots, label }: { readonly knots: readonly Knot[]; readonly label: string }) {
  return (
    <ol className="mem-thread" aria-label={label}>
      {knots.map((knot, index) => <KnotRow key={knot.key} knot={knot} lead={knot.lead === knots[index - 1]?.lead ? undefined : knot.lead} />)}
    </ol>
  )
}

function KnotRow({ knot, lead }: { readonly knot: Knot; readonly lead: string | undefined }) {
  const [writing, setWriting] = useState(false)
  const { kind, text, onRewrite, onRemove } = knot
  const items = (row: HTMLElement | null): MenuList => [
    onRewrite && { icon: 'pencil', label: '编辑', run: () => setWriting(true) },
    onRemove && { icon: 'close', label: '删除', run: () => onRemove(row) },
  ]
  const [row, setRow] = useState<HTMLLIElement | null>(null)
  return (
    <li ref={setRow} className="mem-knot" data-kind={kind} data-key={knot.key}>
      <span className="mem-lead">{lead}</span>
      <i aria-hidden="true" />
      {writing && onRewrite
        ? <Rewrite className="mem-knot-text" text={text} label="改写这一句" onDone={(next) => { setWriting(false); if (next) onRewrite(next) }} />
        : <span className="mem-knot-text">{text}</span>}
      {!writing && (onRewrite || onRemove) ? <More label="这一句" items={() => items(row)} width={160} size={15} className="mem-dots" /> : null}
    </li>
  )
}
