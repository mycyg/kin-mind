import { useLayoutEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { Waiting } from '../../ui/Quiet.js'
import { CARD_NAMES, Instrument } from './Instrument.js'
import type { InstrumentProps } from './Instrument.js'

export interface Thought {
  readonly text: string
  /** 18 分钟前 */
  readonly ago: string
  /** What she is busy with this minute, or that she rests. */
  readonly busy: string
}

export interface MindCardProps extends Pick<InstrumentProps, 'onOpen'> {
  readonly thought: Thought | undefined
  readonly failed: boolean
  readonly onTalk: () => void
}

/** Whether there is more of it than the card can show: only then its last line fades. */
function useMore(ref: RefObject<HTMLElement | null>): boolean {
  const [more, setMore] = useState(false)
  useLayoutEffect(() => {
    const node = ref.current
    if (!node || typeof ResizeObserver !== 'function') return undefined
    const look = (): void => setMore(node.scrollHeight > node.clientHeight + 2)
    look()
    const observer = new ResizeObserver(look)
    observer.observe(node)
    return () => observer.disconnect()
  })
  return more
}

export function MindCard({ thought, failed, onTalk, onOpen }: MindCardProps) {
  const words = useRef<HTMLQuoteElement>(null)
  const more = useMore(words)
  const when = thought?.busy || thought?.ago
  return (
    <Instrument id="mind" onOpen={onOpen} says={thought?.text}>
      <header className="inst-head">
        <h2 className="micro">{CARD_NAMES.mind}</h2>
        {when ? <span className="micro inst-ago">{when}</span> : null}
      </header>
      {thought ? (
        <blockquote ref={words} data-more={more ? '' : undefined} key={thought.text}>
          {thought.text || '这会儿没想什么。'}
        </blockquote>
      ) : failed ? null : (
        <Waiting lines={4} />
      )}
      <button type="button" className="silk-btn" onClick={onTalk} aria-label="和她聊聊">
        <span>和她</span>聊聊
      </button>
    </Instrument>
  )
}
