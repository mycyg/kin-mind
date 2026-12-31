import { useState } from 'react'
import type { KeyboardEvent } from 'react'
import { clock, readClock } from './dates.js'

/** The hour of a line, written over where it stands. 1630 is as good as 16:30; up and down move it by a quarter. */
export function HourField({ hour, onChange, label, free = false, className = 'hour-field' }: {
  readonly hour: number | null
  readonly onChange: (hour: number | null) => void
  readonly label: string
  /** An empty field means the whole day. */
  readonly free?: boolean
  readonly className?: string
}) {
  const [typed, setTyped] = useState<string | null>(null)
  const finish = (): void => {
    if (typed === null) return
    const read = readClock(typed)
    setTyped(null)
    if (read !== null) onChange(read)
    else if (free && typed.trim() === '') onChange(null)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    const step = event.key === 'ArrowUp' ? 0.25 : event.key === 'ArrowDown' ? -0.25 : 0
    if (step !== 0) {
      event.preventDefault()
      setTyped(null)
      onChange(Math.min(23.75, Math.max(0, Math.round(((hour ?? 9) + step) * 4) / 4)))
    } else if (event.key === 'Enter') finish()
  }
  return (
    <input
      className={className}
      inputMode="numeric"
      autoComplete="off"
      aria-label={label}
      placeholder="全天"
      value={typed ?? (hour === null ? '' : clock(hour))}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setTyped(event.target.value)}
      onBlur={finish}
      onKeyDown={onKeyDown}
    />
  )
}
