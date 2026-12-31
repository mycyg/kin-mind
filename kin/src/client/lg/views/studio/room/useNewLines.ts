/* The glass of a room gets narrower when what came out comes to stand beside it, and wider when it goes. The words in it are laid out at once for the width
   the glass comes to (--story and --breadth in the style). What stood there dissolves into the new lines, and what is below glides to its place with the glass. */
import { createContext, useContext, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { E, isReducedMotion } from '../../../ui/motion.js'
import { dissolve } from './softly.js'

/** Whether what came out is there. */
export const Beside = createContext(false)

/** `words` may find other lines when the room gets another width; `boxes` are as high as the words in them. */
export function useNewLines(root: RefObject<HTMLElement | null>, words: string, boxes: string): void {
  const beside = useContext(Beside)
  const stood = useRef<{ width: string; lines: ReadonlyMap<HTMLElement, string>; heights: ReadonlyMap<HTMLElement, number> } | null>(null)
  const gliding = useRef<Animation[]>([])
  useLayoutEffect(() => {
    const node = root.current
    if (!node || typeof ResizeObserver !== 'function') return undefined
    const look = () => {
      const style = getComputedStyle(node), [story, breadth] = ['--story', '--breadth'].map((name) => style.getPropertyValue(name))
      const measured = <T,>(what: string, measure: (one: HTMLElement) => T) => new Map([...node.querySelectorAll<HTMLElement>(what)].map((one) => [one, measure(one)]))
      return { width: breadth ? `--story: ${story}; --breadth: ${breadth}` : '', lines: measured(words, (one) => `${one.offsetWidth} ${one.offsetHeight}`), heights: measured(boxes, (box) => box.getBoundingClientRect().height) }
    }
    const before = stood.current
    for (const glide of gliding.current) glide.cancel()
    gliding.current = []
    const now = stood.current = look()
    if (before?.width && now.width) {
      for (const [one, lines] of now.lines) if (before.lines.has(one) && before.lines.get(one) !== lines) dissolve(one, before.width)
      if (!isReducedMotion()) for (const [box, height] of now.heights) {
        const from = before.heights.get(box) ?? height
        if (Math.abs(from - height) > 0.5) gliding.current.push(box.animate([{ height: `${from}px` }, { height: `${height}px` }], { ...E.sheet }))
      }
    }
    const sizes = new ResizeObserver(() => { stood.current = look() })
    sizes.observe(node)
    return () => sizes.disconnect()
  }, [beside])
}
