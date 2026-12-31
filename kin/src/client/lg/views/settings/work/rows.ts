/* Lists that live: what comes makes room first, what changes places glides there, and behind what goes the others close up. */
import { useLayoutEffect, useRef } from 'react'
import { E, enter, isDomElement, isReducedMotion, leave } from '../../../ui/motion.js'

const SHUT: Keyframe = { height: '0px', minHeight: '0px', paddingTop: '0px', paddingBottom: '0px', borderTopWidth: '0px' }
const openOf = (row: HTMLElement): Keyframe => {
  const { paddingTop, paddingBottom, borderTopWidth } = getComputedStyle(row)
  return { height: `${row.offsetHeight}px`, minHeight: '0px', paddingTop, paddingBottom, borderTopWidth }
}

function arrive(row: HTMLElement): void {
  if (isReducedMotion()) return void enter(row)
  const open = openOf(row)
  row.style.overflow = 'clip'
  row.animate([SHUT, open], { ...E.sheet }).finished.then(() => { row.style.overflow = '' }, () => undefined)
  enter(row, { from: 'right', distance: 24, scale: 1 })
}

/** A row goes to the right and its gap closes; only then it may be taken out of the list. */
export async function sendAway(list: HTMLElement | null, key: string): Promise<void> {
  const row = [...list?.querySelectorAll<HTMLElement>('[data-key]') ?? []].find((node) => node.dataset.key === key)
  if (!isDomElement(row)) return
  await leave(row, { to: 'right', distance: 30, scale: 1 })
  if (isReducedMotion()) return
  const open = openOf(row)
  row.style.overflow = 'clip'
  await row.animate([open, SHUT], { ...E.sheet, fill: 'forwards' }).finished.catch(() => undefined)
}

/** Watches the rows of a list, each with its data-key. Whoever has already put them in their places by hand says so in what it gives back. */
export function useRows(root: { readonly current: HTMLElement | null }, selector: string): { current: boolean } {
  const places = useRef(new Map<string, number>())
  const placed = useRef(false)
  useLayoutEffect(() => {
    if (!isDomElement(root.current)) return
    const before = places.current, rows = [...root.current.querySelectorAll<HTMLElement>(selector)]
    const now = new Map(rows.map((row) => [row.dataset.key ?? '', row.offsetTop] as const))
    const order = (one: ReadonlyMap<string, number>, other: ReadonlyMap<string, number>): string => [...one.keys()].filter((key) => other.has(key)).join('\n')
    const turned = order(before, now) !== order(now, before)
    if (!placed.current && before.size > 0) for (const row of rows) {
      const was = before.get(row.dataset.key ?? '')
      if (was === undefined) arrive(row)
      else if (turned && was !== row.offsetTop && !isReducedMotion()) row.animate([{ transform: `translateY(${was - row.offsetTop}px)` }, { transform: 'none' }], { ...E.sheet })
    }
    places.current = now
    placed.current = false
  })
  return placed
}
