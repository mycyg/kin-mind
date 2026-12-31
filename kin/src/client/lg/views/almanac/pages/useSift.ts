import { useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { E, enter, isDomElement, isReducedMotion, leave, stagger } from '../../../ui/motion.js'

interface Place {
  readonly node: HTMLElement
  readonly left: number
  readonly top: number
  readonly width: number
  readonly height: number
}

/**
 * Things find their places on the shelf after every render: those that no longer belong sink away where they lie, one that was
 * thrown away leaves to the right, the others travel, and what is new lands once there is room for it.
 * The entries carry data-key.
 */
export function useSift(root: RefObject<HTMLElement | null>, selector: string, thrown: ReadonlySet<string>): void {
  const places = useRef(new Map<string, Place>())
  const width = useRef(0)
  useLayoutEffect(() => {
    const shelf = root.current
    if (!isDomElement(shelf)) return
    const before = places.current
    const now = new Map<string, Place>()
    const calm = isReducedMotion()
    const resized = width.current !== shelf.clientWidth // another width is another shelf: nothing travels
    width.current = shelf.clientWidth
    const fresh: HTMLElement[] = []
    for (const node of shelf.querySelectorAll<HTMLElement>(`${selector}:not(.passing)`)) {
      const key = node.dataset.key ?? ''
      const at: Place = { node, left: node.offsetLeft, top: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight }
      now.set(key, at)
      const was = before.get(key)
      if (was === undefined) fresh.push(node)
      else if (!calm && !resized && Math.abs(was.left - at.left) + Math.abs(was.top - at.top) > 1) {
        node.animate([{ transform: `translate(${was.left - at.left}px,${was.top - at.top}px)` }, { transform: 'none' }], { ...E.sheet })
      }
    }
    if (before.size === 0) stagger(fresh.slice(0, 12), { distance: 22 })
    else fresh.forEach((node, index) => enter(node, { delay: 90 + Math.min(index, 6) * 26 }))
    for (const [key, { node, left, top, width: wide, height }] of before) {
      if (now.has(key) || node.isConnected) continue
      node.classList.add('passing')
      node.setAttribute('aria-hidden', 'true')
      node.inert = true
      Object.assign(node.style, { left: `${left}px`, top: `${top}px`, width: `${wide}px`, height: `${height}px` })
      shelf.append(node)
      void leave(node, thrown.has(key) ? { to: 'right', distance: 30, scale: 1 } : { to: 'here', scale: 0.92 }).then(() => node.remove())
    }
    places.current = now
  })
}
