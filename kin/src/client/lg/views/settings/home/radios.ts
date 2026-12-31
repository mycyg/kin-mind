import type { KeyboardEvent } from 'react'

const STEP: Readonly<Record<string, number>> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }

/** Arrow keys in a group of pictures to choose from: the next one is chosen, and has the focus. */
export function walkRadios(event: KeyboardEvent<HTMLElement>): void {
  const step = STEP[event.key]
  if (step === undefined) return
  const all = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]:not(:disabled)'))
  const at = all.indexOf(event.target as HTMLElement)
  const next = at < 0 ? undefined : all[(at + step + all.length) % all.length]
  if (!next) return
  event.preventDefault()
  event.stopPropagation()
  next.focus()
  next.click()
}
