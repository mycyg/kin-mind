/* Nothing on the glass goes or comes in a single frame. What goes or changes leaves a likeness of itself, and that dissolves into what stands there now. */
import { useLayoutEffect, useRef } from 'react'
import type { ReactElement, RefObject } from 'react'

/** So long two pictures take to become one. */
export const DISSOLVE = 170

/** It looks the same, and nobody can press it or hears of it. */
export function likenessOf(node: HTMLElement): HTMLElement {
  const likeness = node.cloneNode(true) as HTMLElement
  likeness.inert = true
  likeness.setAttribute('aria-hidden', 'true')
  return likeness
}

/** It stays where `node` stands now, whatever moves around it. */
export function stayPut(likeness: HTMLElement, node: HTMLElement): void {
  Object.assign(likeness.style, { position: 'absolute', margin: '0', inset: 'auto', left: `${node.offsetLeft}px`, top: `${node.offsetTop}px`, width: `${node.offsetWidth}px`, height: `${node.offsetHeight}px` })
}

/** What has not quite gone yet, by what has taken its place. */
const going = new WeakMap<HTMLElement, HTMLElement>()

/** What stood there dissolves into what stands there now. `was` is the style that gives its likeness the look it had, `said` what it said, if that was something else. */
export function dissolve(node: HTMLElement, was: string, said?: string): void {
  const home = node.parentElement
  if (!home || typeof node.animate !== 'function') return
  const [at, around] = [node.getBoundingClientRect(), home.getBoundingClientRect()], { opacity, marginLeft, marginTop } = getComputedStyle(node)
  const likeness = likenessOf(node), last = going.get(node)
  if (said !== undefined) likeness.textContent = said
  likeness.style.cssText += `;position: absolute; left: ${at.left - around.left + home.scrollLeft - Number.parseFloat(marginLeft)}px; top: ${at.top - around.top + home.scrollTop - Number.parseFloat(marginTop)}px;
    opacity: ${opacity}; mix-blend-mode: plus-lighter; ${was}` // the two add up, so that what stays the same does not grow dim half way
  home.append(likeness)
  going.set(node, likeness)
  home.style.isolation = 'isolate'
  node.animate([{ opacity: last ? getComputedStyle(last).opacity : 0, offset: 0 }], { duration: DISSOLVE }) // what comes back half way goes on from where it was
  last?.remove()
  const gone = () => {
    likeness.remove()
    if (going.get(node) !== likeness) return
    going.delete(node)
    home.style.isolation = ''
  }
  likeness.animate({ opacity: 0 }, { duration: DISSOLVE, fill: 'forwards' }).finished.then(gone, gone)
}

/** Whoever has stood before an empty glass sees what is written on it come softly, all at once, as soon as it is known. */
export function useArrival(root: RefObject<HTMLElement | null>, what: string, known: boolean): void {
  const empty = useRef(false)
  useLayoutEffect(() => {
    if (known && empty.current) for (const part of root.current?.querySelectorAll(what) ?? []) part.animate?.([{ opacity: 0, offset: 0 }], { duration: DISSOLVE })
    empty.current = !known
  }, [known])
}

/** What is in it goes softly once its time is over: a likeness stays for a moment where it stood. */
export function Softly({ children }: { readonly children: ReactElement }) {
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = root.current?.firstElementChild as HTMLElement | null
    return () => {
      const home = root.current?.parentElement
      if (!node?.offsetParent || !home || typeof node.animate !== 'function') return
      const { opacity } = getComputedStyle(node), likeness = likenessOf(node), gone = () => likeness.remove()
      stayPut(likeness, node)
      home.append(likeness)
      likeness.animate([{ opacity }, { opacity: 0 }], { duration: DISSOLVE, fill: 'forwards' }).finished.then(gone, gone)
    }
  }, [])
  return <div ref={root} style={{ display: 'contents' }}>{children}</div>
}
