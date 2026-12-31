import type { ISession } from '@deepseek-ai/dsh-api-session-controller/client'
/* One thing said: hers on the bare glass, in her own hand; yours on a small piece of its own. */
import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MouseEvent, MutableRefObject, ReactNode } from 'react'

import { beside, sayTime } from '../../words.js'
import { GlassIcon } from '../../ui/Controls.js'
import { More } from '../../ui/Menu.js'
import type { MenuList } from '../../ui/Menu.js'
import { isDomElement } from '../../ui/motion.js'
import { apart } from './bring.js'
import { FilePane, Picture, VoiceNote } from './Carried.js'
import { lift, snug, untilLanded } from './lift.js'
import type { Launch } from './lift.js'
import { createPen } from './pen.js'
import type { Pen } from './pen.js'
import { Prose } from './Prose.js'
import type { Lit } from './reading.js'
import type { Hers, Mine } from './turns.js'
import type { Viewing } from './Viewer.js'

interface Common {
  readonly deedsOf: (key: string) => MenuList
  readonly onView: (picture: Viewing) => void
  readonly kept: boolean
  /** On its way out: 'out' to the right, 'mist' with the fog. */
  readonly leaving?: 'out' | undefined
  readonly children?: ReactNode
}

export const titleOf = (row: Mine | Hers): string => `${row.kind === 'kin' ? 'Kin' : '你'}，${sayTime(row.at)}`

/** How long a tap keeps the hour beside a message. */
const TOLD = 3200
/** A thumb has nothing to hover with: a tap on the words tells when they were said. */
function useTold(): readonly [boolean, (event: MouseEvent<HTMLElement>) => void] {
  const [told, setTold] = useState(false)
  useEffect(() => {
    if (!told) return undefined
    const timer = setTimeout(() => setTold(false), TOLD)
    return () => clearTimeout(timer)
  }, [told])
  return [told, (event) => {
    if (!(event.target instanceof Element) || event.target.closest('button, a, [role="button"]')) return
    if (matchMedia('(pointer: coarse)').matches) setTold((now) => !now)
  }]
}

function Aside({ row, deedsOf }: { readonly row: Mine | Hers } & Pick<Common, 'deedsOf'>) {
  return (
    <span className="turn-more">
      <time>{sayTime(row.at)}</time>
      <More label={row.kind === 'kin' ? '她这句话' : '你这句话'} title={titleOf(row)} width={236} align={row.kind === 'me' ? 'end' : 'start'} items={() => deedsOf(row.key)} />
    </span>
  )
}

const WRITTEN_LIKE_A_PAGE = /```|https?:\/\/|\*\*|^\s*(?:[-*•]|\d+[.)])\s/m

interface MyTurnProps extends Common {
  readonly row: Mine
  readonly session?: ISession | undefined
  readonly launch: MutableRefObject<Launch | null>
  readonly onAgain: (key: string) => void
  readonly onRewrite: (key: string) => void
}

export const MyTurn = memo(function MyTurn({ row, session, launch, kept, leaving, deedsOf, onView, onAgain, onRewrite }: MyTurnProps) {
  const node = useRef<HTMLElement | null>(null)
  const [told, tell] = useTold()
  const { sending, lost, whisper } = row
  const carried = apart(row.text)
  const words = carried?.words ?? row.text
  useLayoutEffect(() => {
    const said = node.current?.querySelector<HTMLElement>('.said')
    if (isDomElement(said)) snug(said)
  }, [words])
  useLayoutEffect(() => {
    const from = launch.current
    if (!isDomElement(node.current) || !from || !(sending || whisper)) return
    launch.current = null
    lift(node.current, from)
  }, [])
  return (
    <article className="turn" ref={node} data-from="me" data-key={row.key} data-whisper={whisper ? '' : undefined} data-kept={kept ? '' : undefined} data-lost={lost ? '' : undefined} data-leaving={leaving} data-told={told ? '' : undefined} aria-label={titleOf(row)} onClick={tell}>
      {row.via ? <small className="turn-via">{beside('在', row.via, row.via === '群里' ? '说的' : '上说的')}</small> : null}
      {carried ? <span className="rode"><GlassIcon name={carried.icon} size={15} /><span>{carried.label}</span></span> : null}
      {row.pictures.map((shot, index) => <Picture key={index} {...shot} session={session} alt="你发的图" onView={onView} />)}
      {row.files.map((file, index) => <FilePane key={index} {...file} />)}
      {words ? <div className="said">{WRITTEN_LIKE_A_PAGE.test(words) ? <Prose text={words} /> : words}</div> : null}
      {lost ? (
        <p className="turn-foot" role="status">
          {lost.why ? <><span>{lost.why}</span><button type="button" className="btn" data-bare="" onClick={() => onRewrite(row.key)}>编辑</button></>
            : <button type="button" className="btn" data-bare="" onClick={() => onAgain(row.key)}>没送到，再试一次</button>}
        </p>
      ) : sending ? <small className="turn-way" role="status">还在路上</small> : null}
      {sending ? null : <Aside row={row} deedsOf={deedsOf} />}
    </article>
  )
})

interface HerTurnProps extends Common {
  readonly row: Hers
  /** Said while somebody was looking: it is written before their eyes. */
  readonly fresh: boolean
  readonly visible: boolean
  readonly lit?: readonly Lit[] | undefined
  /** The memory whose note is open. */
  readonly shown?: string | undefined
  readonly recalling: boolean
  readonly onLit: (memoryId: string, phrase: HTMLElement) => void
}

export const HerTurn = memo(function HerTurn({ row, fresh, visible, kept, leaving, lit, shown, recalling, deedsOf, onView, onLit, children }: HerTurnProps) {
  const { text, live = false, media } = row
  const [writing, setWriting] = useState(live || fresh)
  const [cooling, setCooling] = useState(false)
  const [told, tell] = useTold()
  const frame = useRef<HTMLDivElement | null>(null)
  const words = useRef<HTMLDivElement | null>(null)
  const light = useRef<HTMLElement | null>(null)
  const pen = useRef<Pen | null>(null)
  /** She had begun before anybody was looking. */
  const late = useRef(!visible && text !== '')
  const begun = text !== ''
  const writes = writing && begun && !media

  useLayoutEffect(() => {
    if (!writes) return undefined
    if (!visible) {
      late.current = true
      return undefined
    }
    if (!isDomElement(frame.current) || !isDomElement(words.current) || !isDomElement(light.current)) return undefined
    const made = createPen({
      frame: frame.current, words: words.current, light: light.current, late: late.current, patience: untilLanded(),
      onDone: () => {
        setWriting(false)
        setCooling(true)
      },
    })
    pen.current = made
    return () => {
      pen.current = null
      made.stop()
    }
  }, [writes, visible])
  useLayoutEffect(() => pen.current?.look(!live), [text, live, writes, visible])
  useEffect(() => {
    if (writing && !live && (!visible || media)) setWriting(false)
  }, [writing, live, visible, media])
  useEffect(() => {
    if (!cooling) return undefined
    const timer = setTimeout(() => setCooling(false), 380)
    return () => clearTimeout(timer)
  }, [cooling])

  const source = media ? 'api/kin/media?file=' + encodeURIComponent(media.file) : ''
  return (
    <article className="turn" data-from="kin" data-key={row.key} data-whisper={row.whisper ? '' : undefined} data-kept={kept ? '' : undefined} data-leaving={leaving} data-told={told ? '' : undefined} data-recalling={recalling ? '' : undefined}
      aria-label={begun ? titleOf(row) : 'Kin'} aria-busy={writing ? true : undefined} onClick={tell}>
      {media?.kind === 'voice' ? <VoiceNote src={source} words={text} /> : media ? <Picture url={source} alt={text || '她发的图'} onView={onView} /> : (
        <div className="hers" ref={frame} data-writing={writing ? '' : undefined}>
          <div ref={words}><Prose text={text} open={live} lit={lit} shown={shown} onLit={onLit} /></div>
          {writing || cooling ? <i className="nib" ref={light} data-think={begun ? undefined : ''} data-out={cooling ? '' : undefined} aria-hidden="true" /> : null}
          {begun ? null : <span className="thinking" role="status">在想</span>}
        </div>
      )}
      {children}
      {writing ? null : <Aside row={row} deedsOf={deedsOf} />}
    </article>
  )
})
