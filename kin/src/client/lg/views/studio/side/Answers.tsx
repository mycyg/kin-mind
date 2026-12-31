/* What everybody answered, each in a pane of glass of their own: behind frost until all are in, then side by side, or one
   brought forward with the next one looking in. */
import { useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, MouseEvent, Ref } from 'react'
import { flushSync } from 'react-dom'
import type { RichTextOptions } from '../../../../RichText.js'
import { More, useHeld } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { drag, E, isReducedMotion, release, rubber } from '../../../ui/motion.js'
import type { ReleaseHandle } from '../../../ui/motion.js'
import type { SpecialistQuota } from '../../lg-fetch.js'
import { dissolve, DISSOLVE } from '../room/softly.js'
import { Beside } from '../room/useNewLines.js'
import { keepTogether } from '../room/text.js'
import { AnswerWords } from './AnswerWords.js'
import { Who } from './crew.js'
import type { Profile } from './crew.js'
import { FrostSheet } from './frost.js'

export interface Answer {
  readonly key: string
  readonly id: string
  readonly name: string
  /** '' as long as nobody may read it. */
  readonly text: string
  /** One line below the name: what they are doing, or why there are no words. */
  readonly says: string
  readonly writing: boolean
  /** How much of it is written, 0 to 1. */
  readonly written: number
}

/** writing and ready are behind frost; thawing: the light is on its way. */
export type Round = 'writing' | 'ready' | 'thawing' | 'open'

export interface AnswersHandle {
  /** Brings one of these to the front, unless one of them is there already. */
  readonly turnTo: (indexes: readonly number[]) => void
  /** Brings the panes into sight, together with what stands below them if there is room for both. */
  readonly sight: (below?: Element | null) => void
}

interface Props extends RichTextOptions {
  readonly hold: Ref<AnswersHandle>
  readonly answers: readonly Answer[]
  readonly profiles: readonly Profile[]
  readonly quotas?: ReadonlyMap<string, SpecialistQuota>
  readonly round: Round
  /** The seal is broken and the words have arrived. */
  readonly certain: boolean
  readonly onThaw: () => void
  readonly onOpened: () => void
  /** Somebody pressed the frost while they are still writing. */
  readonly onEarly: () => void
  readonly full: boolean
  readonly onFull: (full: boolean) => void
  readonly tight: boolean
  readonly onTight: (tight: boolean) => void
  /** For each answer the words that are lit now, or null. */
  readonly lit: readonly (readonly string[])[] | null
  readonly menuOf: (index: number) => MenuList
}

/** How the panes stand. */
interface Stand {
  readonly forward: boolean
  readonly full: boolean
  readonly sealed: boolean
  readonly height: number
  readonly x: number
  /** How wide each of them is, and how its words are laid out. */
  readonly panes: readonly { readonly width: number; readonly words: string }[]
}

const GAP = 12
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

/** How wide the row is once the glass has come to rest: --story, or --alone when nothing stands beside the room. */
const restOf = (row: HTMLElement, width: '--story' | '--alone') => Number.parseFloat(getComputedStyle(row).getPropertyValue(width)) || row.clientWidth

/** Where the panes stand when one of them is in front. */
function berths(row: HTMLElement, count: number) {
  const room = restOf(row, '--story')
  const wide = count < 2 ? room : room < 480 ? room - 44 : Math.min(620, Math.round(room * .76))
  const most = Math.max(0, count * wide + (count - 1) * GAP - room)
  return { wide, stop: (index: number) => -clamp(index * (wide + GAP) - (room - wide) / 2, 0, most) }
}

/** Whether there is no room for all of them side by side. What stands beside the room for a while does not count: they keep their form, and the threads below them too. */
const isCrowded = (row: HTMLElement, count: number) => restOf(row, '--alone') / Math.max(1, count) < (count > 3 ? 200 : 230)
const paneOf = (row: HTMLElement | null, index: number) => row?.querySelectorAll<HTMLElement>('.answer')[index] ?? null
const isNarrow = (node: HTMLElement) => (node.closest<HTMLElement>('.studio')?.clientWidth ?? 1000) < 860

export function Answers({ hold, answers, profiles, quotas, round, certain, onThaw, onOpened, onEarly, full, onFull, tight, onTight, lit, menuOf, ...rich }: Props) {
  const row = useRef<HTMLDivElement>(null)
  const belt = useRef<HTMLDivElement>(null)
  const frost = useRef<FrostSheet | null>(null)
  const count = answers.length
  const frosted = round !== 'open'
  const read = round === 'open' || round === 'thawing'
  const forward = read && count > 1 && (tight || full)
  const [chosenFront, setFront] = useState(0)
  const front = clamp(chosenFront, 0, Math.max(0, count - 1))
  const legible = answers.some(answer => answer.text !== '')
  const texts = answers.map(answer => answer.text).join('\u0000')
  const written = answers.map(answer => answer.written)

  /* The newest of everything, for listeners that stay. */
  const now = useRef({ front, forward, round, count, tight, written, legible, onThaw, onOpened, onEarly, onTight })
  useLayoutEffect(() => { now.current = { front, forward, round, count, tight, written, legible, onThaw, onOpened, onEarly, onTight } })

  /* Where the belt stands */
  const x = useRef(0)
  const moving = useRef<ReleaseHandle | null>(null)
  const place = useCallback((at: number) => {
    const node = row.current
    if (!node || !belt.current) return
    x.current = at
    const { forward: turned, count: many } = now.current, { stop } = berths(node, many)
    belt.current.style.transform = turned ? `translateX(${at.toFixed(1)}px)` : ''
    let position = 0
    for (let i = 0; i < many - 1; i++) if (at <= stop(i)) position = i + clamp((stop(i) - at) / Math.max(1, stop(i) - stop(i + 1)), 0, 1)
    node.querySelectorAll<HTMLElement>('.answer').forEach((pane, i) => pane.style.setProperty('--near', turned ? clamp(1 - Math.abs(i - position), 0, 1).toFixed(3) : '1'))
  }, [])
  const glide = useCallback((index: number, velocity = 0) => {
    const node = row.current
    if (!node) return
    moving.current?.stop()
    const to = berths(node, now.current.count).stop(index)
    moving.current = release({ from: x.current, to, velocity, k: 210, c: 27, onUpdate: place, onRest: () => { moving.current = null } })
  }, [place])
  const turnTo = useCallback((index: number, velocity = 0) => {
    const next = clamp(index, 0, now.current.count - 1)
    setFront(next)
    if (now.current.forward) glide(next, velocity)
  }, [glide])

  /* From one arrangement to another the glass changes its size as one body; so it does when the room gets another width. The words are laid out once, for
     the size it comes to, and what stood there dissolves into them. */
  const beside = useContext(Beside)
  const stood = useRef<Stand | null>(null)
  const turning = useRef<Animation[]>([])
  const stand = useCallback((node: HTMLElement): Stand => ({
    forward: now.current.forward, full: node.hasAttribute('data-full'), sealed: node.hasAttribute('data-sealed'), height: node.getBoundingClientRect().height,
    x: belt.current ? new DOMMatrixReadOnly(getComputedStyle(belt.current).transform).m41 : 0,
    panes: [...node.querySelectorAll<HTMLElement>('.answer')].map(pane => {
      const words = pane.querySelector<HTMLElement>('.kin-rt'), { fontSize, lineHeight } = getComputedStyle(words ?? pane)
      return { width: pane.getBoundingClientRect().width, words: words ? `left: ${words.offsetLeft}px; top: ${words.offsetTop}px; width: ${words.offsetWidth}px; font-size: ${fontSize}; line-height: ${lineHeight}` : '' }
    }),
  }), [])
  const settle = useCallback(() => {
    const node = row.current
    if (!node) return
    const { forward: turned, front: at, count: many } = now.current, { wide, stop } = berths(node, many)
    node.style.setProperty('--wide', `${wide}px`)
    if (!moving.current) place(turned ? stop(at) : 0)
    node.style.height = turned && node.hasAttribute('data-full') ? `${paneOf(node, at)?.offsetHeight ?? 0}px` : ''
  }, [place])
  useLayoutEffect(() => {
    const node = row.current, before = stood.current
    if (!node?.clientWidth) return
    if (isCrowded(node, count) !== tight) { // before anybody has seen them, and when one more joins, they simply stand the way their room asks for
      if (before?.panes.length !== count) stood.current = null
      onTight(!tight)
      return
    }
    for (const turn of turning.current) turn.cancel()
    const turns: Animation[] = turning.current = []
    if (before && (before.forward !== forward || before.full !== node.hasAttribute('data-full'))) { moving.current?.stop(); moving.current = null }
    settle()
    const after = stood.current = stand(node)
    if (!before || before.panes.length !== count || typeof node.animate !== 'function') return
    const panes = [...node.querySelectorAll<HTMLElement>('.answer')], words = panes.map(pane => pane.querySelector<HTMLElement>('.kin-rt'))
    if (before.sealed && !after.sealed) frost.current?.melt()
    else if (!after.sealed) words.forEach((one, i) => { if (one && before.panes[i]!.words !== after.panes[i]!.words) dissolve(one, before.panes[i]!.words) })
    if (isReducedMotion()) return
    // where the frost has just gone, all but the height stays as it was
    if (Math.abs(before.height - after.height) > .5) turns.push(node.animate([{ height: `${before.height}px` }, { height: `${after.height}px` }], before.sealed && !after.sealed ? { duration: DISSOLVE, easing: 'ease-out' } : { ...E.sheet }))
    if (!before.forward && !after.forward) return // side by side they go along with the room by themselves
    if (belt.current) turns.push(belt.current.animate([{ transform: `translateX(${before.x}px)` }, { transform: `translateX(${after.x}px)` }], { ...E.sheet }))
    const fixed = (width: number) => ({ flexGrow: 0, flexShrink: 0, flexBasis: `${width}px` })
    panes.forEach((pane, i) => {
      const one = words[i]
      if (one) one.style.width = `${one.offsetWidth}px`
      const turn = pane.animate([fixed(before.panes[i]!.width), fixed(after.panes[i]!.width)], { ...E.sheet }), freed = () => { if (one && turning.current === turns) one.style.width = '' }
      turns.push(turn)
      turn.finished.then(freed, freed)
    })
  }, [forward, full, frosted, beside, count, tight, settle, stand])
  useLayoutEffect(settle, [front, texts, settle])

  useEffect(() => {
    const node = row.current
    if (!node || typeof ResizeObserver !== 'function') return
    const sizes = new ResizeObserver(() => {
      if (!node.clientWidth) return
      const crowded = isCrowded(node, now.current.count)
      if (crowded !== now.current.tight) flushSync(() => now.current.onTight(crowded)) // in this very frame, or the squeezed panes would be seen
      settle()
      stood.current = stand(node)
    })
    sizes.observe(node)
    return () => sizes.disconnect()
  }, [settle, stand])

  /* The frost */
  useEffect(() => {
    const node = row.current
    if (!frosted || !node) return
    const panes = [...node.querySelectorAll<HTMLElement>('.answer')].flatMap(pane => {
      const words = pane.querySelector<HTMLElement>('.answer-words'), canvas = pane.querySelector('canvas')
      return words && canvas ? [{ node: pane, words, canvas }] : []
    })
    const sheet = new FrostSheet(node, panes)
    const fit = () => sheet.fit(now.current.written, now.current.legible)
    frost.current = sheet
    fit()
    const sizes = new ResizeObserver(fit)
    sizes.observe(node)
    for (const { node: pane } of panes) sizes.observe(pane)
    return () => { sizes.disconnect(); sheet.remove(); frost.current = null }
  }, [frosted, count])
  useEffect(() => { frost.current?.fit(now.current.written, now.current.legible) }, [texts])
  const writtenKey = written.map(part => part.toFixed(2)).join()
  useEffect(() => { frost.current?.write(now.current.written) }, [writtenKey])
  useEffect(() => { if (round === 'thawing') frost.current?.thaw(() => now.current.onOpened()); else frost.current?.settle(false) }, [round])
  useEffect(() => { if (round === 'thawing' && certain) frost.current?.settle(true) }, [round, certain])

  /* Warm hands: the frost thins under a pointer, and a finger or a dragged mouse wipes it away. */
  useEffect(() => {
    const node = row.current
    if (!frosted || !node) return
    let held: { id: number; x: number; y: number; far: number; share: number; on: boolean } | null = null
    const down = (event: PointerEvent) => {
      if (event.button !== 0 || now.current.round !== 'ready') return
      if (event.pointerType !== 'mouse') event.stopPropagation() // on the frost a finger wipes; the room it lies in does not go along
      held = { id: event.pointerId, x: event.clientX, y: event.clientY, far: 0, share: 0, on: false }
    }
    const move = (event: PointerEvent) => {
      if (!held) { if (event.pointerType === 'mouse') frost.current?.warm(event.clientX, event.clientY, now.current.round === 'ready' ? .8 : .45); return }
      if (event.pointerId !== held.id || now.current.round !== 'ready') return
      const way = Math.hypot(event.clientX - held.x, event.clientY - held.y)
      if (!held.on) {
        if (way < 5) return
        held.on = true
        try { node.setPointerCapture(event.pointerId) } catch { /* it has already been lifted */ }
      }
      const pieces = Math.max(1, Math.ceil(way / 9)), radius = event.pointerType === 'mouse' ? 26 : 34
      for (let i = 1; i <= pieces; i++) held.share = frost.current?.wipe(held.x + (event.clientX - held.x) * i / pieces, held.y + (event.clientY - held.y) * i / pieces, radius) ?? 0
      held.far += way
      held.x = event.clientX; held.y = event.clientY
    }
    const up = (event: PointerEvent) => {
      if (!held || event.pointerId !== held.id) return
      const { on, share, far } = held
      held = null
      if (!on) return
      const swallow = (click: Event) => { click.stopPropagation(); click.preventDefault() }
      node.addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => node.removeEventListener('click', swallow, true), 60)
      if (event.type === 'pointerup' && (share * now.current.count > .5 || far > node.clientWidth * .9)) now.current.onThaw()
      setTimeout(() => { if (now.current.round === 'ready') frost.current?.close() }, 40) // too little, or it cannot be opened
    }
    const out = () => frost.current?.warm(0, 0, 0)
    node.addEventListener('pointerdown', down)
    node.addEventListener('pointermove', move)
    node.addEventListener('pointerup', up)
    node.addEventListener('pointercancel', up)
    node.addEventListener('pointerleave', out)
    return () => {
      node.removeEventListener('pointerdown', down)
      node.removeEventListener('pointermove', move)
      node.removeEventListener('pointerup', up)
      node.removeEventListener('pointercancel', up)
      node.removeEventListener('pointerleave', out)
    }
  }, [frosted])

  /* One pane after the other: the belt follows the finger, can be caught on its way and keeps its speed. */
  useEffect(() => {
    const node = row.current
    if (!forward || !node) return
    let from = 0
    const nearest = (at: number, speed: number) => {
      const { stop } = berths(node, count), land = at + speed * .16
      if (Math.abs(speed) > 500) return clamp(now.current.front - Math.sign(speed), 0, count - 1)
      return Array.from({ length: count }, (_, i) => i).reduce((best, i) => Math.abs(stop(i) - land) < Math.abs(stop(best) - land) ? i : best, 0)
    }
    const caught = () => {
      if (!moving.current) return
      moving.current.stop()
      moving.current = null
      node.addEventListener('pointerup', () => { if (!moving.current && !node.hasAttribute('data-held')) turnTo(nearest(x.current, 0)) }, { once: true })
    }
    node.addEventListener('pointerdown', caught)
    const stopDrag = drag(node, {
      axis: 'x',
      onStart: (event, way) => {
        if (now.current.front === 0 && way > 0 && isNarrow(node)) return false // that one takes the whole room back to the list
        if (event.pointerType === 'mouse' && (event.target as Element).closest('[data-front] .answer-words')) return false // a mouse picks words there
        node.ownerDocument.getSelection()?.removeAllRanges()
        node.setAttribute('data-held', '')
        from = x.current
        return true
      },
      onMove: way => {
        const { stop } = berths(node, count), at = from + way, last = stop(count - 1), first = stop(0)
        place(at > first ? first + rubber(at - first, 160) : at < last ? last + rubber(at - last, 160) : at)
      },
      onEnd: (_way, speed) => { node.removeAttribute('data-held'); turnTo(nearest(x.current, speed), speed) },
    })
    /* Two fingers on a trackpad push it as well. What rolls on after they have left does not count. */
    let pushed: { from: number; most: number; timer: number; over: boolean } | null = null
    const land = () => {
      const near = nearest(x.current, 0), at = now.current.front, way = x.current - (pushed?.from ?? x.current)
      turnTo(near === at && Math.abs(way) > 48 ? at - Math.sign(way) : near)
    }
    const push = (event: WheelEvent) => {
      const force = Math.abs(event.deltaX)
      if (!pushed && force <= Math.abs(event.deltaY)) return
      event.preventDefault()
      const roll = pushed ??= { from: x.current, most: 0, timer: 0, over: false }
      clearTimeout(roll.timer)
      roll.timer = window.setTimeout(() => { if (!roll.over) land(); pushed = null }, 110)
      if (roll.over) return
      moving.current?.stop()
      moving.current = null
      const { stop } = berths(node, count)
      place(clamp(x.current - event.deltaX, stop(count - 1) - 40, stop(0) + 40))
      roll.most = Math.max(roll.most, force)
      if (roll.most > 8 && force < roll.most * .3) { roll.over = true; land() }
    }
    node.addEventListener('wheel', push, { passive: false })
    return () => {
      node.removeEventListener('pointerdown', caught)
      node.removeEventListener('wheel', push)
      clearTimeout(pushed?.timer)
      node.removeAttribute('data-held')
      stopDrag()
    }
  }, [forward, count, place, turnTo])

  useImperativeHandle(hold, () => ({
    turnTo: indexes => { if (indexes.length > 0 && !indexes.includes(now.current.front)) turnTo(indexes[0]!) },
    sight: below => {
      const node = row.current, feed = node?.closest<HTMLElement>('.feed')
      if (!node || !feed) return
      const frame = feed.getBoundingClientRect(), top = node.getBoundingClientRect().top - frame.top - 22
      const end = (below ?? node).getBoundingClientRect().bottom - frame.bottom + 26
      if (top >= 0 && end <= 0) return
      feed.scrollBy({ top: top < 0 ? top : Math.min(top, end), behavior: isReducedMotion() ? 'auto' : 'smooth' })
    },
  }), [turnTo])

  useHeld(row, '.answer', pane => frosted ? [] : menuOf(Number(pane.dataset.at)), pane => answers[Number(pane.dataset.at)]?.name)

  const press = (index: number) => {
    if (round === 'ready') onThaw()
    else if (round === 'writing') onEarly()
    else if (round !== 'open') return
    else if (forward && index !== front) turnTo(index)
    else { if (!full) turnTo(index); onFull(!full) }
  }
  const onClick = (event: MouseEvent<HTMLElement>, index: number) => {
    if ((event.target as Element).closest('a, button, pre') || String(getSelection() ?? '')) return
    if (round === 'writing') { frost.current?.warm(event.clientX, event.clientY, 1.1); setTimeout(() => frost.current?.warm(0, 0, 0), 420) }
    press(index)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLElement>, index: number) => {
    if (event.target !== event.currentTarget) return
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (step) {
      const next = clamp(index + step, 0, count - 1)
      if (forward) turnTo(next)
      paneOf(row.current, next)?.focus({ preventScroll: true })
    } else if (event.key === 'Enter' || event.key === ' ') press(index)
    else if (event.key === 'Escape' && full) { event.stopPropagation(); onFull(false) }
    else return
    event.preventDefault()
  }

  return <div className="answers" ref={row} style={{ '--n': count } as CSSProperties} data-mode={forward ? 'forward' : 'together'} data-round={round} data-at={front}
    data-last={front === count - 1 ? '' : undefined} data-full={full && read ? '' : undefined} data-sealed={frosted ? '' : undefined}>
    <div className="answers-in" ref={belt}>
      {answers.map(({ key, id, name, text, says, writing }, i) => {
        const standing = frosted ? (writing ? '还在写' : '写完了，还没揭开') : forward && i === front ? '在最前面' : ''
        return <article key={key} className="answer" data-at={i} data-front={forward && i === front ? '' : undefined} tabIndex={0}
          aria-label={[name ? `${name} 的回答` : '一份回答', standing].filter(Boolean).join('，')} onClick={event => onClick(event, i)} onKeyDown={event => onKeyDown(event, i)}>
          <header>
            <Who id={id} profiles={profiles} quotas={quotas} live={writing} />
            <span><b>{name || says}</b>{name && says && <small>{says}</small>}</span>
            {!frosted && text && <More label={`${name} 的回答`} items={() => menuOf(i)} />}
          </header>
          <AnswerWords text={frosted ? '' : keepTogether(text)} quotes={frosted ? null : lit?.[i] ?? (lit ? [] : null)} inert={frosted} {...rich} />
          {frosted && <canvas className="frost" aria-hidden="true" />}
        </article>
      })}
    </div>
  </div>
}
