/* One sentence before something that cannot be undone: it names what is lost. It hangs on the thing itself. */
import { useLayoutEffect, useRef } from 'react'
import { GlassButton } from '../../../ui/Controls.js'
import { isDomElement } from '../../../ui/motion.js'
import { useEscape } from '../../../ui/useEscape.js'
import { keepFocusNear, rollUp, unroll } from './moves.js'

interface AskProps {
  readonly text: string
  readonly yes: string
  readonly no?: string
  readonly danger?: boolean
  readonly busy?: boolean
  readonly onYes: () => void
  readonly onNo: () => void
}

export function Ask({ text, yes, no = '取消', danger = false, busy = false, onYes, onNo }: AskProps) {
  const box = useRef<HTMLDivElement>(null)
  const back = (): void => {
    const node = box.current
    void rollUp(node).then(() => { onNo(); keepFocusNear(node) })
  }
  useLayoutEffect(() => {
    const node = box.current
    if (!isDomElement(node)) return
    unroll(node)
    node.querySelectorAll('button')[1]?.focus({ preventScroll: true }) // the way back lies under the finger, not the loss
    node.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [])
  useEscape('question', !busy, back)
  return (
    <div ref={box} className="mem-ask" role="group" aria-label={text}>
      <p>{text}</p>
      <div>
        <GlassButton danger={danger} busy={busy} onClick={onYes}>{yes}</GlassButton>
        <GlassButton tone="bare" disabled={busy} onClick={back}>{no}</GlassButton>
      </div>
    </div>
  )
}
