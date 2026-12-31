/* A story one can open: its name, how far it came, and inside the whole of it. */
import { useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode, Ref } from 'react'
import { GlassIcon } from '../../../ui/Controls.js'
import { More } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import type { Tone } from '../../../words.js'
import { Rewrite } from './Rewrite.js'

interface StoryRowProps {
  readonly id: string
  readonly name: string
  readonly under: string
  readonly state?: { readonly word: string; readonly tone: Tone } | undefined
  /** Something before the name: the bead of a chat. */
  readonly lead?: ReactNode
  readonly open: boolean
  readonly onToggle: () => void
  readonly menu: () => MenuList
  readonly naming: boolean
  readonly onName: (name: string | null) => void
  /** A question that hangs on it. */
  readonly question?: ReactNode
  readonly rowRef?: Ref<HTMLLIElement>
  readonly children: ReactNode
}

export function StoryRow({ id, name, under, state, lead, open, onToggle, menu, naming, onName, question, rowRef, children }: StoryRowProps) {
  const [made, setMade] = useState(open)
  if (open && !made) setMade(true)
  const fold = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => { if (fold.current) fold.current.inert = !open }, [open])
  const words = (
    <>
      <small>{under}</small>
      {state ? <span className="state" data-s={state.tone}>{state.word}</span> : null}
    </>
  )
  return (
    <li ref={rowRef} className="mem-story" data-key={id} data-open={open ? '' : undefined} data-lead={lead ? '' : undefined}>
      <div className="mem-story-head">
        {lead}
        {naming
          ? <div className="mem-story-name"><Rewrite className="mem-name" text={name} label="给这件事改个名" maxLength={120} onDone={onName} />{words}</div>
          : (
            <button type="button" className="mem-story-name" aria-expanded={open} onClick={onToggle}>
              <strong className="mem-name">{name}</strong>
              {words}
            </button>
          )}
        <GlassIcon name="chev-down" size={15} />
        <More label="这件事" title={name} items={menu} width={224} className="mem-dots" />
      </div>
      {question}
      <div ref={fold} className="fold" data-open={open ? '' : undefined}>
        <div><div className="mem-story-in">{made ? children : null}</div></div>
      </div>
    </li>
  )
}
