/* The small movements of this page. Words of another day push the old ones aside, and never do two texts stand in one place.
   A sheet that has to become longer or shorter does so as one body. And only the digits that change, change. */
import { useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { E, enter, isDomElement, isReducedMotion } from '../../../ui/motion.js'
import { useFlip } from '../../../ui/useFlip.js'

const ASIDE: KeyframeAnimationOptions = { duration: 110, easing: 'cubic-bezier(.3,.6,.6,1)', fill: 'forwards' }

export interface PassingOptions {
  /** How far the words travel, in px. */
  readonly far?: number | undefined
  /** Whether the new words travel as well; a list lets its lines arrive by themselves. */
  readonly enters?: boolean | undefined
}

/** When `key` changes, what stood in `ref` leaves and the new words come. way: 1 later, from the right; -1 earlier, from the left; 0 at once. */
export function usePassing(ref: RefObject<HTMLElement | null>, key: string | number, way: number, { far = 18, enters = true }: PassingOptions = {}): void {
  const before = useRef<{ readonly key: string | number; readonly likeness: HTMLElement; readonly left: number; readonly top: number; readonly width: number } | null>(null)
  useLayoutEffect(() => {
    const node = ref.current
    if (!isDomElement(node)) return
    const old = before.current
    if (old !== null && old.key !== key && way !== 0 && !isReducedMotion() && node.offsetWidth > 0) {
      const ghost = old.likeness
      ghost.removeAttribute('id')
      ghost.setAttribute('aria-hidden', 'true')
      ghost.inert = true
      ghost.classList.add('passing')
      Object.assign(ghost.style, { left: `${old.left}px`, top: `${old.top}px`, width: `${old.width + 1}px` })
      node.after(ghost)
      const gone = (): void => ghost.remove()
      ghost.animate([{ transform: 'none', opacity: 1 }, { transform: `translateX(${way * far * -0.7}px)`, opacity: 0 }], ASIDE).finished.then(gone, gone)
      if (enters) enter(node, { from: way > 0 ? 'right' : 'left', distance: far, scale: 1, spring: 'settle', delay: 60 })
    }
    before.current = { key, likeness: node.cloneNode(true) as HTMLElement, left: node.offsetLeft, top: node.offsetTop, width: node.offsetWidth }
  })
}

/** So long the others need to make room, in ms. */
const ROOM = 110

/** A list whose entries (li with a data-key) travel to their places. It makes room first; then the new one lands. */
export function useList(ref: RefObject<HTMLElement | null>): void {
  useFlip(ref, ':scope > li', { enters: false })
  const known = useRef<ReadonlySet<string> | null>(null)
  useLayoutEffect(() => {
    if (!isDomElement(ref.current)) return
    const here = [...ref.current.children].filter(isDomElement)
    const before = known.current
    known.current = new Set(here.map((entry) => entry.dataset.key ?? ''))
    if (before === null) return
    for (const entry of here) if (!before.has(entry.dataset.key ?? '')) enter(entry, { distance: 14, delay: ROOM })
  })
}

/** Cards of different heights below each other: the ones that stay make room for a new one, or close up where one was. Call `before` right before the change. */
export function useRoom(ref: RefObject<HTMLElement | null>, cards: string, change: unknown): () => void {
  const were = useRef<ReadonlyMap<HTMLElement, number> | null>(null)
  useLayoutEffect(() => {
    const before = were.current
    were.current = null
    if (before === null || isReducedMotion()) return
    for (const [card, top] of before) {
      const by = card.isConnected ? top - card.getBoundingClientRect().top : 0
      if (Math.abs(by) > 1) card.animate([{ transform: `translateY(${by}px)` }, { transform: 'none' }], { ...E.sheet })
    }
  }, [change])
  return () => {
    were.current = new Map([...(ref.current?.querySelectorAll<HTMLElement>(cards) ?? [])].map((card) => [card, card.getBoundingClientRect().top]))
  }
}
/** The new one lands in the room it was given. */
export function useLanding(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    if (isDomElement(ref.current)) enter(ref.current, { distance: 14, delay: ROOM })
  }, [])
}

/** Below this nobody sees it. */
const TOO_LITTLE = 2

/** The height of `ref` follows its content instead of jumping to it. Drawn anew on the way, it goes on; sent elsewhere, it turns from where it is. */
export function useGrowing(ref: RefObject<HTMLElement | null>): void {
  const last = useRef({ height: 0, width: 0 })
  const moving = useRef<Animation | null>(null)
  useLayoutEffect(() => {
    const node = ref.current
    if (!isDomElement(node)) return
    const run = moving.current
    const time = run?.currentTime ?? null
    const seen = run ? node.offsetHeight : last.current.height
    run?.cancel()
    const [height, width] = [node.offsetHeight, node.offsetWidth]
    const { height: goal, width: before } = last.current
    last.current = { height, width }
    if (run && height === goal && width === before) {
      run.play()
      run.currentTime = time
      return
    }
    moving.current = null
    node.removeAttribute('data-growing')
    if (width !== before || seen === 0 || height === 0 || Math.abs(height - seen) < TOO_LITTLE || isReducedMotion() || typeof node.animate !== 'function') return
    node.setAttribute('data-growing', '')
    const growing = node.animate([{ height: `${seen}px` }, { height: `${height}px` }], { ...E.sheet })
    moving.current = growing
    growing.onfinish = () => {
      if (moving.current !== growing) return
      moving.current = null
      node.removeAttribute('data-growing')
    }
  })
}
