/* From one page to the next the glass that holds them stays. What was in it leaves to one side, the new one comes from the other, and the glass takes the new height. */
import { useCallback, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { E, isDomElement, isReducedMotion, leave, stagger } from '../../../ui/motion.js'

/** A picture of what is leaving, its painted parts included. */
function likeness(page: HTMLElement): HTMLElement {
  const copy = page.cloneNode(true) as HTMLElement
  copy.removeAttribute('data-of')
  copy.dataset.gone = ''
  copy.inert = true
  copy.setAttribute('aria-hidden', 'true')
  for (const node of [copy, ...copy.querySelectorAll('[id], [data-id]')]) {
    node.removeAttribute('id')
    node.removeAttribute('data-id')
  }
  const painted = page.querySelectorAll('canvas')
  copy.querySelectorAll('canvas').forEach((canvas, index) => {
    const from = painted[index]
    if (from && from.width > 0 && from.height > 0) canvas.getContext('2d')?.drawImage(from, 0, 0)
  })
  return copy
}

export interface SheetTurn {
  /** What takes the new height. */
  readonly glass: RefObject<HTMLElement | null>
  /** What the pages lie in. */
  readonly body: RefObject<HTMLElement | null>
  /** The class of a page. */
  readonly page: string
  readonly axis?: 'x' | 'y' | undefined
  readonly moves?: (() => boolean) | undefined
}

interface Left {
  readonly page: HTMLElement
  readonly height: number
  readonly top: number
  /** 1: the new one lies further down the index. */
  readonly way: 1 | -1
}

/** Call the returned function right before the page changes, with 1 when the new one lies further on, -1 when it lies before. `on` is what changes with it. */
export function useSheetTurn(on: string, { glass: glassRef, body: bodyRef, page: name, axis = 'y', moves }: SheetTurn): (way: number) => void {
  const left = useRef<Left | null>(null)
  const pages = `:scope > .${name}:not([data-gone])`
  const ghost = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    const [was, glass, body] = [left.current, glassRef.current, bodyRef.current]
    left.current = null
    if (!was || !isDomElement(glass) || !isDomElement(body)) return
    const page = body.querySelector<HTMLElement>(pages)
    if (!page) return
    const { page: copy, way } = was
    ghost.current?.remove()
    ghost.current = copy
    body.append(copy)
    const [before, after] = axis === 'y' ? (['above', 'below'] as const) : (['left', 'right'] as const)
    void leave(copy, { to: way > 0 ? before : after, distance: 26, scale: 1 }).then(() => {
      copy.remove()
      if (ghost.current === copy) ghost.current = null
    })
    const box = glass.getBoundingClientRect()
    if (Math.abs(box.height - was.height) + Math.abs(box.top - was.top) > 1) {
      glass.animate?.([{ height: `${was.height}px`, transform: `translateY(${was.top - box.top}px)` }, { height: `${box.height}px`, transform: 'none' }], { ...E.sheet })
    }
    stagger(Array.from(page.children).filter(isDomElement), { from: way > 0 ? after : before, distance: 40, scale: 1, delay: 95 }, 26)
  }, [on, glassRef, bodyRef, pages, axis])

  return useCallback((way: number) => {
    const [glass, page] = [glassRef.current, bodyRef.current?.querySelector<HTMLElement>(pages)]
    if (way === 0 || isReducedMotion() || moves?.() === false || !isDomElement(glass) || !isDomElement(page)) return
    const box = glass.getBoundingClientRect()
    left.current = { page: likeness(page), height: box.height, top: box.top, way: way > 0 ? 1 : -1 }
  }, [glassRef, bodyRef, pages, moves])
}
