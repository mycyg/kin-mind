import type { KeyboardEvent } from 'react'

/** Up and down go from one thing to the next; Home and End to the first and the last. Give it to onKeyDown of the list. */
export function arrowsAmong(selector: string) {
  return (event: KeyboardEvent<HTMLElement>): void => {
    const by = { ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity }[event.key]
    if (by === undefined || !(event.target instanceof HTMLElement) || !event.target.matches(selector)) return
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>(selector)].filter((node) => node.offsetWidth > 0)
    const at = all.indexOf(event.target)
    const next = all[Math.max(0, Math.min(all.length - 1, at + by))]
    if (at < 0 || !next || next === event.target) return
    event.preventDefault()
    next.focus({ preventScroll: true })
    next.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }
}
