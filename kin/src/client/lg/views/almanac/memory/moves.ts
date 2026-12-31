/* How these two pages move: a list that makes room, a sheet that grows with what lies on it, a row that leaves to the right. */
import { useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { E, enter, isDomElement, isReducedMotion, leave } from '../../../ui/motion.js'
import type { Direction } from '../../../ui/motion.js'

/** A phone: one page at a time, and a page that slides in brings everything on it along. */
export const onPhone = (node: Element | null | undefined): boolean => node?.closest<HTMLElement>('.kin')?.dataset.form === 'phone'

/**
 * Rows travel to their new places after a render; new ones fall in one after another, like water over steps.
 * `scene` names what the list shows: when it changes everything on it is new. Give the rows data-key.
 * comesAlong: the list lies on a page that slides in on a phone, so there its rows are simply there.
 */
export function useCascade(root: RefObject<HTMLElement | null>, selector: string, scene: string, from: Direction = 'above', comesAlong = false): void {
  const last = useRef<{ scene?: string; places: Map<string, number> }>({ places: new Map() })
  useLayoutEffect(() => {
    if (!isDomElement(root.current)) return
    const fresh = last.current.scene !== scene
    const before = fresh ? new Map<string, number>() : last.current.places
    const first = last.current.scene === undefined && fresh
    const places = new Map<string, number>()
    const calm = isReducedMotion()
    const still = comesAlong && fresh && onPhone(root.current)
    let step = 0
    for (const node of root.current.querySelectorAll<HTMLElement>(selector)) {
      const key = node.dataset.key ?? ''
      places.set(key, node.offsetTop)
      const was = before.get(key)
      if (was === undefined && still) continue
      if (was === undefined) enter(node, { from, distance: fresh ? 16 : 10, scale: 1, delay: Math.min(step++, 9) * (fresh ? 42 : 26) + (first ? 60 : 0) })
      else if (!calm && Math.abs(was - node.offsetTop) > 1) node.animate([{ transform: `translateY(${was - node.offsetTop}px)` }, { transform: 'none' }], { ...E.sheet })
    }
    last.current = { scene, places }
  })
}

/** The sheet takes its new height as one piece of glass whenever `scene` changes; what is opened on it grows by itself. On its way it can be sent elsewhere. */
export function useGrow(ref: RefObject<HTMLElement | null>, scene: string): void {
  const last = useRef<{ scene: string; height: number }>()
  const going = useRef<Animation | null>(null)
  useLayoutEffect(() => {
    const node = ref.current
    if (!isDomElement(node)) return
    const running = going.current, at = running?.currentTime ?? null, here = node.offsetHeight
    running?.cancel() // it is measured as it will be, not as it is on its way there
    const height = node.offsetHeight, was = last.current
    last.current = { scene, height }
    if (running && was && Math.abs(was.height - height) < 3) {
      running.play()
      running.currentTime = at
      return
    }
    going.current = null
    delete node.dataset.growing
    const from = running ? here : was?.height
    if (from === undefined || !running && was?.scene === scene || Math.abs(from - height) < 3 || isReducedMotion() || node.closest('.person-room') && onPhone(node)) return
    node.dataset.growing = ''
    const grows = node.animate([{ height: `${from}px` }, { height: `${height}px` }], { ...E.sheet })
    grows.onfinish = () => {
      going.current = null
      delete node.dataset.growing
    }
    going.current = grows
  })
}

/** A row goes to the right; the rest closes up once it is out of the list. */
export const leaveRight = (node: HTMLElement | null | undefined): Promise<void> =>
  isDomElement(node) ? leave(node, { to: 'right', distance: 30, scale: 1 }) : Promise.resolve()

/** What had the focus is about to go. Afterwards the keyboard is at the menu of the thing it was about, unless it is already somewhere else. */
export function keepFocusNear(node: Element | null | undefined): void {
  const thing = node?.closest('li')
  let frames = 0
  const look = (): void => {
    const at = document.activeElement
    if (at === document.body) thing?.querySelector<HTMLElement>('.mem-dots')?.focus({ preventScroll: true })
    else if (node?.contains(at) && frames++ < 12) requestAnimationFrame(look)
  }
  requestAnimationFrame(look)
}

/** A light goes over a thing: this is where it happened. */
export function glow(node: HTMLElement | null | undefined): void {
  if (!isDomElement(node)) return
  node.removeAttribute('data-glow')
  void node.offsetWidth
  node.setAttribute('data-glow', '')
  setTimeout(() => node.removeAttribute('data-glow'), 1100)
}

/** Something opens under a thing: the room for it grows, and what lies below moves on as one. */
export function unroll(node: HTMLElement | null | undefined): void {
  if (!isDomElement(node) || isReducedMotion()) return
  const height = node.offsetHeight
  node.animate([{ height: '0px', opacity: 0, overflow: 'clip' }, { opacity: 0, offset: 0.2, overflow: 'clip' }, { height: `${height}px`, opacity: 1, overflow: 'clip' }], { duration: 340, easing: E.sheet.easing })
}
/** And closes again. Take it away afterwards. */
export function rollUp(node: HTMLElement | null | undefined): Promise<void> {
  if (!isDomElement(node) || isReducedMotion()) return Promise.resolve()
  const { height, marginTop, marginBottom } = getComputedStyle(node)
  return node.animate([{ height, marginTop, marginBottom, opacity: 1, overflow: 'clip' }, { opacity: 0, offset: 0.5, overflow: 'clip' }, { height: '0px', marginTop: '0px', marginBottom: '0px', opacity: 0, overflow: 'clip' }], { duration: 210, easing: E.settle.easing, fill: 'forwards' }).finished.then(() => undefined, () => undefined)
}
