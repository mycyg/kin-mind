/** How her page moves: glass that catches the light under the pointer, and views that glide into one another. */
import { useEffect, useLayoutEffect, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'

/** Only decorative surfaces under `root` follow the pointer (`--kin-px`, `--kin-py`). */
export function useSheen(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const element = root.current
    if (!element) return
    const pointer = typeof matchMedia === 'function'
      ? matchMedia('(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)')
      : null
    let frame = 0
    const move = (event: PointerEvent) => {
      const glass = (event.target as Element | null)?.closest?.<HTMLElement>('[data-sheen]')
      if (!pointer?.matches || event.pointerType === 'touch' || !glass || glass.closest('.kin-studio, .kin-settings')) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const box = glass.getBoundingClientRect()
        glass.style.setProperty('--kin-px', `${event.clientX - box.left}px`)
        glass.style.setProperty('--kin-py', `${event.clientY - box.top}px`)
      })
    }
    element.addEventListener('pointermove', move, { passive: true })
    return () => {
      element.removeEventListener('pointermove', move)
      cancelAnimationFrame(frame)
    }
  }, [root])
}

type Transitioning = Document & { startViewTransition?: (update: () => void) => unknown }

/** Only spatial changes, such as opening a World tile, opt in to shared-element transitions. */
export function glide(change: () => void, spatial = false) {
  if (!spatial) return change()
  const start = (document as Transitioning).startViewTransition
  if (!start || matchMedia('(prefers-reduced-motion: reduce)').matches) return change()
  start.call(document, () => flushSync(change))
}

/** Whether `root` is narrower than `limit` pixels, kept current as the pane is resized. */
export function useNarrow(root: RefObject<HTMLElement | null>, limit: number) {
  const [narrow, setNarrow] = useState(false)
  useLayoutEffect(() => {
    const element = root.current
    if (!element) return
    // Before the first paint, so the page never shows the wrong layout for a frame.
    setNarrow(element.clientWidth < limit)
    const observer = new ResizeObserver(([entry]) => setNarrow(entry!.contentRect.width < limit))
    observer.observe(element)
    return () => observer.disconnect()
  }, [root, limit])
  return narrow
}


/** Leave ambient sky drift still when another window has focus; pause everything when the tab is hidden. */
export function useWindowActive() {
  const active = () => !document.hidden && document.hasFocus()
  const [visible, setVisible] = useState(active)
  useEffect(() => {
    const update = () => setVisible(active())
    document.addEventListener('visibilitychange', update)
    window.addEventListener('focus', update)
    window.addEventListener('blur', update)
    update()
    return () => {
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('focus', update)
      window.removeEventListener('blur', update)
    }
  }, [])
  return visible
}

/** True only when the document itself is hidden/minimized (side-by-side unfocused desktop windows remain false). */
export function useDocumentHidden() {
  const [hidden, setHidden] = useState(() => document.hidden)
  useEffect(() => {
    const update = () => setHidden(document.hidden)
    document.addEventListener('visibilitychange', update)
    update()
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  return hidden
}
