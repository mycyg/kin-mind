/* Where they meet: a thread from each helper. Where they say the same it is tied, where they differ the threads part and
   both sides stand there, and what only one of them saw shines alone. */
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'
import { E, enter, isReducedMotion } from '../../../ui/motion.js'
import { useNewLines } from '../room/useNewLines.js'
import { Who } from './crew.js'
import type { Profile } from './crew.js'
import { lightFromLeft } from './frost.js'
import type { Tie } from './weave-words.js'

interface Props {
  readonly seats: readonly string[]
  readonly names: readonly string[]
  readonly profiles: readonly Profile[]
  readonly ties: readonly Tie[]
  readonly unclear: string
  /** The knot that is lit now, and the one that stays lit. */
  readonly lit: string | undefined
  readonly chosen: string | undefined
  readonly onAim: (key: string | undefined) => void
  readonly onChoose: (key: string | undefined, knot: HTMLElement) => void
  /** The frost has just gone: the threads are drawn before one's eyes. */
  readonly fresh: boolean
}

const at = (values: Record<string, number | string>) => Object.fromEntries(Object.entries(values).map(([name, value]) => ['--' + name, value])) as CSSProperties
/** So long a finger rests before the knot lights; anything quicker is a tap or the start of scrolling. */
const RESTS = 130
/** Held for longer than this it was a look, not a choice. */
const LOOKED = 420

/** Keeps the room from scrolling. A browser does not always let a touch be cancelled inside a scroller with soft edges. */
function holdStill(node: HTMLElement): () => void {
  const room = node.closest<HTMLElement>('.feed')
  if (!room) return () => {}
  room.style.overflowY = 'hidden'
  return () => { room.style.overflowY = '' }
}

export function Weave({ seats, names, profiles, ties, unclear, lit, chosen, onAim, onChoose, fresh }: Props) {
  const loom = useRef<HTMLOListElement>(null)
  const hold = useRef<{ since: number; timer: number; free?: () => void } | null>(null)
  const looked = useRef(false)
  const last = seats.map((_, seat) => ties.findLastIndex(tie => tie.seats.includes(seat)))
  useNewLines(loom, '.tie-words, .tie-sides', '.tie')

  /* Drawn once, right after the frost: threads fall, the knots are tied from the side of the light. */
  const drawn = useRef(false)
  useLayoutEffect(() => {
    const node = loom.current
    if (!node || drawn.current) return
    drawn.current = true
    if (!fresh || isReducedMotion() || typeof node.animate !== 'function') return
    const fromLeft = lightFromLeft(node)
    node.querySelectorAll<HTMLElement>('.tie').forEach((tie, row) => {
      const start = 220 + row * 190
      tie.querySelectorAll('.warp').forEach((warp, i) => warp.animate([{ transform: 'scaleY(0)' }, { transform: 'none' }], { duration: 420, delay: start - 160 + i * 50, easing: 'cubic-bezier(.5,0,.2,1)', fill: 'backwards' }))
      tie.querySelectorAll<HTMLElement>('.thread').forEach(thread => {
        thread.style.transformOrigin = fromLeft ? '0 50%' : '100% 50%'
        thread.animate([{ transform: 'scaleX(0)' }, { transform: 'none' }], { duration: 460, delay: start, easing: 'cubic-bezier(.4,0,.2,1)', fill: 'backwards' })
      })
      tie.querySelectorAll('.parting').forEach(parting => parting.animate([{ opacity: 0 }, { opacity: .9 }], { duration: 460, delay: start + 120, easing: 'ease-out', fill: 'backwards' }))
      const knots = [...tie.querySelectorAll('.knot')]
      ;(fromLeft ? knots : knots.reverse()).forEach((knot, i) => knot.animate([{ transform: 'scale(.3)', opacity: 0 }, { opacity: 1, offset: .4 }, { transform: 'none', opacity: 1 }], { ...E.menu, delay: start + 40 + i * 150, fill: 'backwards' }))
      tie.querySelectorAll<HTMLElement>('.tie-words, .tie-side').forEach(words => enter(words, { distance: 8, scale: 1, delay: start + 130 }))
    })
  }, [fresh, ties.length])

  /* A finger that has come to rest on a knot runs along the others like along strings; the room holds still meanwhile. */
  const aim = useRef(onAim)
  useLayoutEffect(() => { aim.current = onAim })
  const drop = useCallback(() => {
    if (hold.current) clearTimeout(hold.current.timer)
    hold.current?.free?.()
    hold.current = null
  }, [])
  const lift = useCallback(() => {
    const held = hold.current
    drop()
    if (!held?.free) return
    looked.current = performance.now() - held.since > LOOKED
    aim.current(undefined)
  }, [drop])
  const press = (event: PointerEvent<HTMLElement>, key: string) => {
    looked.current = false
    if (event.pointerType === 'mouse' || event.button !== 0) return
    drop()
    const node = event.currentTarget
    const held: NonNullable<typeof hold.current> = { since: performance.now(), timer: window.setTimeout(() => { held.free = holdStill(node); onAim(key) }, RESTS) }
    hold.current = held
  }
  useEffect(() => {
    const node = loom.current
    if (!node) return
    const run = (event: TouchEvent) => {
      const touch = event.touches[0]
      if (!hold.current?.free || !touch) return
      if (event.cancelable) event.preventDefault()
      const knot = node.ownerDocument.elementFromPoint(touch.clientX, touch.clientY)?.closest<HTMLElement>('.tie')
      if (knot && node.contains(knot)) aim.current(knot.dataset.key)
    }
    const keep = (event: Event) => { if (hold.current?.free) event.stopPropagation() } // nor does the room go back to the list
    node.addEventListener('pointermove', keep)
    node.addEventListener('touchmove', run, { passive: false })
    node.addEventListener('touchend', lift)
    node.addEventListener('touchcancel', lift)
    return () => {
      node.removeEventListener('pointermove', keep)
      node.removeEventListener('touchmove', run)
      node.removeEventListener('touchend', lift)
      node.removeEventListener('touchcancel', lift)
      drop()
    }
  }, [drop, lift])
  const onKeyDown = (event: KeyboardEvent<HTMLElement>, key: string) => {
    if (event.key === 'Escape' && chosen === key) { event.stopPropagation(); event.preventDefault(); onChoose(undefined, event.currentTarget); return }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (!step) return
    event.preventDefault()
    const knots = [...loom.current?.querySelectorAll<HTMLElement>('.tie-press') ?? []]
    knots[Math.min(knots.length - 1, Math.max(0, knots.indexOf(event.currentTarget) + step))]?.focus()
  }

  return <section className="weave" aria-label="观点对比" style={at({ n: seats.length })}>
    <h3>观点对比</h3>
    <ol className="loom" ref={loom} data-lit={lit ? '' : undefined}>
      {ties.map((tie, row) => {
        const first = Math.min(...tie.seats), end = Math.max(...tie.seats)
        return <li key={tie.key} className="tie" data-key={tie.key} data-stance={tie.stance} data-n={tie.seats.length} data-lit={lit === tie.key ? '' : undefined}>
          {seats.map((id, seat) => <i key={id} className="warp" aria-hidden="true" data-id={id} style={at({ k: seat })}
            data-run={row < last[seat]! ? 'on' : row === last[seat] ? 'end' : 'past'} />)}
          <button type="button" className="tie-press" aria-pressed={chosen === tie.key}
            onPointerEnter={event => { if (event.pointerType === 'mouse') onAim(tie.key) }} onPointerLeave={event => { if (event.pointerType === 'mouse') onAim(undefined) }}
            onPointerDown={event => press(event, tie.key)} onPointerUp={lift} onPointerCancel={() => { if (!hold.current?.free) drop() }} onContextMenu={event => event.preventDefault()}
            onFocus={event => { if (event.currentTarget.matches(':focus-visible')) onAim(tie.key) }} onBlur={() => onAim(undefined)}
            onKeyDown={event => onKeyDown(event, tie.key)}
            onClick={event => { if (looked.current) { looked.current = false; return } onChoose(chosen === tie.key ? undefined : tie.key, event.currentTarget) }}>
            <span className="tie-line" aria-hidden="true">
              {tie.stance === 'diverge' ? tie.seats.slice(1).map((seat, i) => <Parting key={seat} from={tie.seats[i]!} to={seat} ids={[seats[tie.seats[i]!]!, seats[seat]!]} />)
                : tie.seats.length > 1 && <i className="thread" style={at({ a: first, b: end })} />}
              {seats.map((id, seat) => <span key={id} className="knot" data-not={tie.seats.includes(seat) ? undefined : ''} style={at({ k: seat })}>
                {tie.seats.includes(seat) && <Who id={id} profiles={profiles} />}
              </span>)}
            </span>
            <span className="tie-words" style={at({ k: first })}><b>{tie.title}</b><small>{clausesOf(tie.says).map((clause, i) => <span key={i}>{clause}</span>)}</small></span>
            {tie.sides.length > 0 && <span className="tie-sides">
              {tie.sides.map(({ seat, words }) => <span key={seat} className="tie-side" style={at({ k: seat })}>
                <span className="knot" aria-hidden="true"><Who id={seats[seat]!} profiles={profiles} /></span><b>{names[seat]}</b>「{words}」</span>)}
            </span>}
          </button>
        </li>
      })}
    </ol>
    {unclear && <p className="weave-open"><b>待定：</b>{unclear}</p>}
  </section>
}

/** A line ends between two clauses, never within one that fits. */
const clausesOf = (text: string) => text.split(/(?<=[，：；])/)

/** Two threads that come towards each other and turn away, each in the colour of whose it is. */
function Parting({ from, to, ids }: { from: number; to: number; ids: readonly [string, string] }) {
  return <svg className="parting" style={at({ a: from, b: to })} viewBox="0 0 200 24" preserveAspectRatio="none">
    <path data-id={ids[0]} d="M0 12 H58 C78 12 84 10 94 0" /><path data-id={ids[1]} d="M200 12 H142 C122 12 116 14 106 24" />
  </svg>
}
