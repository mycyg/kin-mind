/* What works anywhere on the pane: files can be let go over it, and one can simply begin to type. */
import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { hasOpenMenu, paneHasKeyboard } from '../../ui/Menu.js'
import { isDomElement } from '../../ui/motion.js'

type Pane = RefObject<HTMLElement | null>

/** True while files are held over the pane; `take` gets what is let go. While it is off they are only kept from opening in place of the page.
    A place that takes pictures itself carries data-drops: what falls there is its own affair. */
export function useDropped(paneRef: Pane, on: boolean, take: (files: readonly File[]) => void): boolean {
  const [over, setOver] = useState(false)
  const latest = useRef(take)
  latest.current = take
  useEffect(() => {
    const kin = paneRef.current
    if (!isDomElement(kin)) return undefined
    const carries = (event: DragEvent): boolean => event.dataTransfer?.types.includes('Files') === true
    const isTheirs = (event: DragEvent): boolean => event.target instanceof Element && event.target.closest('[data-drops]') !== null
    const drag = (event: DragEvent): void => {
      if (!carries(event)) return
      if (isTheirs(event)) return setOver(false)
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = on ? 'copy' : 'none'
      setOver(on)
    }
    const leave = (event: DragEvent): void => { if (!event.relatedTarget) setOver(false) }
    const drop = (event: DragEvent): void => {
      setOver(false)
      if (!carries(event) || event.defaultPrevented || isTheirs(event)) return
      event.preventDefault()
      if (on) latest.current(Array.from(event.dataTransfer?.files ?? []))
    }
    kin.addEventListener('dragover', drag)
    kin.addEventListener('dragleave', leave)
    kin.addEventListener('drop', drop)
    return () => {
      setOver(false)
      kin.removeEventListener('dragover', drag)
      kin.removeEventListener('dragleave', leave)
      kin.removeEventListener('drop', drop)
    }
  }, [paneRef, on])
  return over
}

/** A letter typed while nothing else listens goes into the field. Space and / belong to the page. */
export function useTypeAhead(paneRef: Pane, on: boolean, field: () => HTMLElement | null | undefined): void {
  const latest = useRef(field)
  latest.current = field
  useEffect(() => {
    if (!on) return undefined
    const type = (event: KeyboardEvent): void => {
      const kin = paneRef.current
      if (event.key.length !== 1 || event.key === ' ' || event.key === '/' || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return
      if (!isDomElement(kin) || !paneHasKeyboard(kin) || hasOpenMenu(kin) || kin.querySelector('.finder[data-on], .unfold[data-open], .viewer, .pop')) return
      if (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable], [role="slider"]')) return
      latest.current()?.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', type)
    return () => document.removeEventListener('keydown', type)
  }, [paneRef, on])
}
