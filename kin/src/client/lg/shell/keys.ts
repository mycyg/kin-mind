import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { setFinderOpen } from '../store.js'
import type { ViewName } from '../store.js'
import { PAGES } from '../ui/Dock.js'
import { paneHasKeyboard } from '../ui/Menu.js'
import { isDomElement } from '../ui/motion.js'

const FIELDS = 'input, textarea, select, [contenteditable="true"]'

/** Alt and a number go to a page; / searches where one is: the field of this page, and where it has none, everything. */
export function useKeys(kin: RefObject<HTMLElement | null>, go: (view: ViewName) => void): void {
  const latest = useRef(go)
  latest.current = go
  useEffect(() => {
    const pane = kin.current
    if (!isDomElement(pane)) return undefined
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || !paneHasKeyboard(pane)) return
      if (event.target instanceof Element && event.target.closest(FIELDS)) return
      const page = event.altKey ? PAGES[Number(/^Digit([1-4])$/.exec(event.code)?.[1]) - 1] : undefined
      if (page) latest.current(page.id)
      else if (event.key === '/' && !event.altKey) {
        const field = [...pane.querySelectorAll<HTMLElement>('.view[data-active] :is(.search input, input[type="search"])')].find((node) => node.offsetWidth > 0)
        if (field) field.focus()
        else setFinderOpen(true)
      } else return
      event.preventDefault()
    }
    const doc = pane.ownerDocument
    doc.addEventListener('keydown', onKey)
    return () => doc.removeEventListener('keydown', onKey)
  }, [kin])
}
