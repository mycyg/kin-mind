/* Reading a story that grows. At its end one stays at the end and everything glides to make room; further up nothing moves, and a number says what came in. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { E, enter, isDomElement, isReducedMotion, release } from '../../../ui/motion.js'
import type { ReleaseHandle } from '../../../ui/motion.js'
import { arrive, writingIn } from './arrive.js'
import type { Writing } from './arrive.js'
import { snug } from './snug.js'
import type { Place } from './drafts.js'

/** Nearer than this to the end counts as at the end. */
const NEAR = 60
/** Further away than this the way back is offered. */
const FAR = 140
/** What grows this soon after a press in the story was unfolded by that press, and stays where it is. */
const BY_HAND = 1200
/** Words that are too tall for the window begin this far down in it. */
const BEGINS = .45
/** What grows by more than this share of the window does not take one along. */
const SHIFT = .5
/** So long after the talk has become wider or narrower its height only settles: nothing has come in. */
const REFLOWS = 700
/** What moves this soon after it has become taller or shorter was moved by that. */
const SETTLES = 200
/** The bar at its side is held for this long without a word of it. */
const BY_THE_BAR = 5000
/** A first view may be moved by at most this much, so that it does not begin in the middle of a line. */
const AIR = 140

interface FollowOptions {
  place: Place
  /** Changes whenever something in the story does. */
  version: unknown
  ready: boolean
  oldest?: number
  newest: number
  /** Something to begin at when the room is entered; without it one begins at the end. */
  landing?: (story: HTMLElement) => HTMLElement | null
}

export function useFollow({ place, version, ready, oldest, newest, landing }: FollowOptions) {
  const scroll = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const rolling = useRef<ReleaseHandle | null>(null)
  const known = useRef<Set<string> | null>(null)
  const before = useRef<{ oldest?: number; height: number; top: number }>({ height: 0, top: 0 })
  /** Nothing has come in or been scrolled since the room was entered. */
  const fresh = useRef(true)
  const pressed = useRef(-BY_HAND)
  /** Something in the story was opened or looked up: it stays where it is, whatever comes in, until one goes on oneself. */
  const held = useRef(0)
  /** When one last moved it by hand. */
  const moved = useRef(0)
  const sized = useRef(0)
  /** How wide the talk was when it was last looked at, and when that changed. */
  const breadth = useRef(0)
  const reflowed = useRef(0)
  /** Who was writing before this, and where. */
  const writing = useRef<ReadonlyMap<string, Writing>>(new Map())
  const [far, setFar] = useState(!place.pinned)
  const [seen, setSeen] = useState(place.seen)

  /** Measured from the layout: while the story glides a transform makes scrollHeight longer than it is. */
  const last = useCallback(() => {
    const [node, words] = [scroll.current, inner.current]
    if (!node || !words) return 0
    const { paddingTop, paddingBottom } = getComputedStyle(node)
    return Math.max(0, words.offsetHeight + Number.parseFloat(paddingTop) + Number.parseFloat(paddingBottom) - node.clientHeight)
  }, [])

  /** At its end this keeps the place; the browser does where one reads further up, and both at once would pull against each other. */
  const anchor = useCallback(() => { if (scroll.current) scroll.current.style.overflowAnchor = place.pinned ? 'none' : '' }, [place])

  const stopRolling = useCallback(() => { rolling.current?.stop(); rolling.current = null }, [])
  const rollTo = useCallback((goal: number) => {
    const node = scroll.current
    if (!node) return
    stopRolling()
    const to = Math.min(last(), Math.max(0, goal))
    if (isReducedMotion() || Math.abs(to - node.scrollTop) < 2) { node.scrollTop = to; return }
    rolling.current = release({ from: node.scrollTop, to, k: 150, c: 25, onUpdate: (y) => { node.scrollTop = y }, onRest: () => { rolling.current = null } })
  }, [last, stopRolling])

  /** How far one goes along when these lines have come in: to the end where all of them can be seen then, else only so far that they begin, with what one was reading still in sight. */
  const along = useCallback((added: readonly HTMLElement[]) => {
    const [node, words] = [scroll.current, inner.current], end = last(), line = added.find(({ dataset }) => dataset.from !== 'you')
    if (!node || !words || !line) return end
    const zero = words.getBoundingClientRect().top - Number.parseFloat(getComputedStyle(node).paddingTop)
    const begins = line.getBoundingClientRect().top - zero
    if (begins >= end) return end
    const part = [...words.children].find((child) => child.contains(line)), read = part === line ? part.previousElementSibling : part
    const top = read ? read.getBoundingClientRect().top - zero : Infinity, stays = begins - top < node.clientHeight * 1.2 ? top - 10 : Infinity
    return Math.min(begins - node.clientHeight * BEGINS, stays)
  }, [last])

  /** One begins at the end, but not in the middle of something: a little air under the last line moves what would be cut out of sight. */
  const breathe = useCallback(() => {
    const [node, words] = [scroll.current, inner.current]
    if (!node?.clientHeight || !words) return
    words.style.paddingBottom = ''
    if (!fresh.current || !place.pinned) return
    const end = last()
    if (!end) return
    const first = end - Number.parseFloat(getComputedStyle(node).paddingTop), origin = words.getBoundingClientRect().top
    const next = [...words.children].map((line) => line.getBoundingClientRect()).find(({ top, height }) => height > 0 && top - origin >= first)
    const air = next === undefined ? 0 : next.top - origin - first - 30
    if (air > 4 && air < Math.min(AIR, node.clientHeight * 0.3)) words.style.paddingBottom = `${Math.round(air)}px`
    node.scrollTop = last()
  }, [last, place])

  useLayoutEffect(() => {
    const [node, words] = [scroll.current, inner.current]
    if (!isDomElement(node) || !isDomElement(words) || !ready) return
    snug(words)
    const lines = [...words.querySelectorAll<HTMLElement>('[data-key]')]
    const was = before.current, first = known.current === null
    const added = first ? [] : lines.filter((line) => !known.current!.has(line.dataset.key!))
    known.current = new Set(lines.map((line) => line.dataset.key!))
    // a card beside it has gone or come: every line breaks anew, and how far it was scrolled before says nothing
    const breaksAnew = breadth.current > 0 && breadth.current !== words.clientWidth
    if (breaksAnew) reflowed.current = performance.now()
    breadth.current = words.clientWidth
    const comeIn = (fresh: readonly HTMLElement[]) => fresh.filter((line) => !line.hasAttribute('data-quiet')).forEach((line, index) => {
      if (line.classList.contains('msg')) arrive(line, words, writing.current, index)
      else enter(line, { distance: 14, delay: 40 + index * 40 })
    })
    const older = !first && was.oldest !== undefined && oldest !== undefined && oldest < was.oldest

    if (first) {
      const goal = place.pinned ? landing?.(words) : null
      if (goal) {
        place.pinned = false
        fresh.current = false
        node.scrollTop = goal.getBoundingClientRect().top - words.getBoundingClientRect().top
        place.top = node.scrollTop
        setSeen(place.seen)
      } else if (place.pinned) breathe()
      else node.scrollTop = place.top
    } else if (older) node.scrollTop = was.top + words.offsetHeight - was.height
    else if (place.pinned) {
      if (added.length) { fresh.current = false; words.style.paddingBottom = '' }
      const { top } = was // as it was before what stands below the story changed its height
      stopRolling()
      const goal = along(added), end = last()
      node.scrollTop = goal < end ? Math.max(top, goal) : end
      place.pinned = end - node.scrollTop < NEAR
      const moved = node.scrollTop - top
      if (breaksAnew && !isReducedMotion()) words.animate([{ opacity: 0.2, offset: 0 }], { duration: 240, easing: 'ease-out' })
      else if (Math.abs(moved) > 1 && !isReducedMotion()) words.animate([{ transform: `translateY(${moved}px)` }, { transform: 'none' }], { ...E.sheet, composite: 'add' })
      comeIn(added)
    } else {
      const foot = node.getBoundingClientRect().bottom
      comeIn(added.filter((line) => line.getBoundingClientRect().top < foot))
    }
    writing.current = writingIn(words, writing.current)
    before.current = { oldest, height: words.offsetHeight, top: node.scrollTop }
    anchor()
    setFar(last() - node.scrollTop > FAR)
    if (place.pinned && place.seen !== newest) { place.seen = newest; setSeen(newest) }
  }, [version, ready, oldest, newest])

  useEffect(() => {
    const [node, words] = [scroll.current, inner.current]
    if (!isDomElement(node) || !isDomElement(words)) return undefined
    const settle = () => {
      if (!node.clientHeight || rolling.current) return
      if (performance.now() - pressed.current < BY_HAND) {
        fresh.current = false
        place.pinned = !held.current && last() - node.scrollTop < NEAR
      } else if (place.pinned) {
        const most = node.clientHeight * SHIFT
        if (!fresh.current && performance.now() - reflowed.current > REFLOWS && words.offsetHeight - before.current.height > most && last() - node.scrollTop > most) place.pinned = false
        else {
          node.scrollTop = last()
          if (fresh.current) breathe()
        }
      }
      if (before.current.height !== words.offsetHeight) sized.current = performance.now()
      before.current.height = words.offsetHeight
      anchor()
      setFar(last() - node.scrollTop > FAR)
    }
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      if (words.clientWidth !== breadth.current) { breadth.current = words.clientWidth; reflowed.current = performance.now(); snug(words) }
      settle()
    }) : null
    observer?.observe(node)
    observer?.observe(words)
    const onPress = (event: PointerEvent | KeyboardEvent) => {
      stopRolling()
      pressed.current = performance.now()
      if ('key' in event) moved.current = pressed.current
      else if (event.target === node && event.pointerType === 'mouse') moved.current = pressed.current + BY_THE_BAR
    }
    let began = 0
    const onWheel = () => { stopRolling(); moved.current = performance.now() }
    const onTouch = () => { stopRolling(); began = performance.now() }
    const onDrag = () => { if (began > held.current) moved.current = performance.now() } // not the finger that has just wiped the frost away
    const over = new AbortController(), how = { passive: true, signal: over.signal }
    node.addEventListener('wheel', onWheel, how)
    node.addEventListener('touchstart', onTouch, how)
    node.addEventListener('touchmove', onDrag, how)
    node.addEventListener('pointerdown', onPress, how)
    node.addEventListener('keydown', onPress, how)
    return () => { observer?.disconnect(); over.abort(); stopRolling() }
  }, [place, last, breathe, anchor, stopRolling])

  const onScroll = () => {
    const node = scroll.current, now = performance.now()
    if (!node?.clientHeight) return
    const y = node.scrollTop, away = last() - y
    if (!rolling.current) {
      const byHand = now - moved.current < BY_HAND, settles = now - sized.current < SETTLES || inner.current?.offsetHeight !== before.current.height
      if (byHand && moved.current > held.current && Math.abs(y - before.current.top) > 1) held.current = 0
      if (away < NEAR && !held.current) place.pinned = true
      else if (y < before.current.top - 1 && (byHand || !settles)) { place.pinned = false; fresh.current = false }
    }
    place.top = before.current.top = y
    anchor()
    setFar(away > FAR)
    if (away < NEAR && place.seen !== newest) { place.seen = newest; setSeen(newest) }
  }
  /** From here on one goes along with what comes in. */
  const join = useCallback(() => { place.pinned = true; held.current = 0; anchor() }, [place, anchor])
  const toEnd = useCallback(() => { join(); rollTo(Number.MAX_SAFE_INTEGER) }, [join, rollTo])
  /** Something here is being looked at: what comes in must not pull one away from it. */
  const stay = useCallback(() => { place.pinned = false; fresh.current = false; held.current = performance.now(); anchor() }, [place, anchor])
  return { scroll, inner, far, seen, onScroll, join, toEnd, stay, rollTo }
}
export type Follow = ReturnType<typeof useFollow>
