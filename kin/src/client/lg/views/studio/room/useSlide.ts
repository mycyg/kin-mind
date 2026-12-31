/* On a narrow pane the list lies underneath and what one opens slides over it. The thumb takes it back from anywhere, and can catch it half way. */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { RefObject } from 'react'
import { drag, isDomElement, paneOf, release } from '../../../ui/motion.js'
import type { ReleaseHandle } from '../../../ui/motion.js'
import { worldOf } from '../../../ui/pane.js'

export const NARROW = 860
export const isNarrow = (node: HTMLElement | null) => !!node && (paneOf({ current: null }, node) ?? node).clientWidth < NARROW

/** Between the edge of the sheet and the edge of the pane, so that nothing of it looks in when it is away. */
const BEYOND = 12
/** What moves sideways by itself, or is written in, keeps the finger. */
const OWN_FINGER = 'textarea, input, pre, .code, .diff, .kin-rt-pre, table, [data-sideways], .answers[data-round="ready"], .answers[data-mode="forward"]:not([data-at="0"])'

interface Slide {
  /** Which of the two lies in front; on a wide pane both do. */
  readonly to: (front: 'list' | 'sheet', how?: { quick?: boolean; velocity?: number }) => void
  readonly listed: () => boolean
}

/** `lies` is told whether the sheet covers the list. */
export function useSlide(root: RefObject<HTMLElement | null>, startsWithList: boolean, lies: (over: boolean) => void): Slide {
  const state = useRef<{ x: number; gliding: ReleaseHandle | null; list: boolean }>({ x: 0, gliding: null, list: startsWithList })

  const parts = useCallback(() => {
    const node = root.current
    if (!isDomElement(node)) return null
    const list = node.querySelector<HTMLElement>(':scope > .rail')
    return list ? { node, list, sheet: node.querySelector<HTMLElement>(':scope > .room'), width: node.clientWidth || 1 } : null
  }, [root])

  const draw = useCallback((x: number) => {
    const now = parts()
    state.current.x = x
    if (!now) return
    const away = Math.min(1, Math.max(0, x / now.width))
    if (now.sheet) now.sheet.style.transform = x ? `translateX(${x.toFixed(1)}px)` : ''
    now.list.style.transform = `translateX(${((away - 1) * 24).toFixed(2)}%)`
    now.list.style.opacity = (away * 1.15 - 0.15).toFixed(3)
  }, [parts])

  /** Where things lie when nothing moves. */
  const rest = useCallback(() => {
    const now = parts()
    state.current.gliding = null
    if (!now) return
    const narrow = isNarrow(now.node), { list } = state.current
    lies(narrow && !list)
    now.node.removeAttribute('data-sliding')
    now.node.toggleAttribute('data-list', narrow && list)
    for (const part of [now.list, now.sheet]) if (part) part.style.transform = part.style.opacity = ''
    now.list.inert = narrow && (!list || !now.sheet) // without a room something new is being thought of, on glass of its own
    if (now.sheet) now.sheet.inert = narrow && list
    state.current.x = narrow && list ? now.width + BEYOND : 0
  }, [parts, lies])

  const slide = useMemo((): Slide => ({
    listed: () => state.current.list,
    to: (front, { quick = false, velocity = 0 } = {}) => {
      const now = parts(), list = front === 'list'
      const was = state.current.list
      state.current.list = list
      if (!now?.sheet || !isNarrow(now.node) || quick) { rest(); return }
      const away = now.width + BEYOND
      if (!now.node.hasAttribute('data-sliding')) draw(was ? away : 0)
      state.current.gliding?.stop()
      now.node.setAttribute('data-sliding', '')
      now.node.toggleAttribute('data-list', list)
      now.list.inert = !list
      now.sheet.inert = list
      const active = document.activeElement
      if (active instanceof HTMLElement && now.node.contains(active)) active.blur()
      worldOf(paneOf({ current: null }, now.node))?.hurry(600)
      state.current.gliding = release({
        from: state.current.x, to: list ? away : 0, velocity, k: 210, c: 27, onUpdate: draw,
        onRest: rest,
      })
    },
  }), [parts, draw, rest])

  useEffect(() => {
    const node = root.current
    if (!isDomElement(node)) return undefined
    let grabbed = 0
    const stopDragging = drag(node, {
      axis: 'x',
      onStart: (event, distance) => {
        const target = event.target as Element
        const now = parts()
        if (!now?.sheet || !isNarrow(node) || distance < 0 || !now.sheet.contains(target) || node.hasAttribute('data-inspect') || target.closest(OWN_FINGER)) return false
        if (state.current.list && !state.current.gliding) return false
        state.current.gliding?.stop()
        const from = state.current.x
        node.setAttribute('data-sliding', '')
        draw(from)
        grabbed = from
        return true
      },
      onMove: (distance) => draw(Math.max(0, grabbed + distance)),
      onEnd: (distance, velocity) => slide.to(grabbed + distance > node.clientWidth * 0.34 || velocity > 420 ? 'list' : 'sheet', { velocity }),
    })
    let narrow = isNarrow(node)
    rest()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      const next = isNarrow(node)
      if (next === narrow) return
      narrow = next
      state.current.gliding?.stop()
      if (next) state.current.list = false // the task one was looking at stays in front
      rest()
    }) : null
    observer?.observe(node)
    return () => { stopDragging(); observer?.disconnect(); state.current.gliding?.stop() }
  }, [root, parts, draw, rest, slide])

  return slide
}
