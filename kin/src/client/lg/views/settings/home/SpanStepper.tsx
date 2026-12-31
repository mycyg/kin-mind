/* A length of time, said in minutes and hours. The two keys walk along the lengths people use; whoever needs another one writes the minutes. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { GlassIcon } from '../../../ui/Controls.js'

const LADDER = [0, 1, 2, 3, 5, 10, 15, 20, 25, 30, 45, 60, 90, 120, 150, 180, 240, 300, 360, 480, 600, 720, 960, 1200, 1440]

/** 25 分钟, 1 小时半, 3 小时, 2 小时 10 分 */
export function sayMinutes(minutes: number): string {
  if (minutes <= 0) return '马上'
  if (minutes < 60) return `${minutes} 分钟`
  const [hours, rest] = [Math.floor(minutes / 60), minutes % 60]
  return rest === 0 ? `${hours} 小时` : rest === 30 ? `${hours} 小时半` : `${hours} 小时 ${rest} 分`
}

export interface SpanStepperProps {
  readonly label: string
  readonly value: number
  readonly min: number
  readonly max: number
  readonly onChange: (minutes: number) => void
}

export function SpanStepper({ label, value, min, max, onChange }: SpanStepperProps) {
  const [typed, setTyped] = useState<string | null>(null)
  const step = (by: 1 | -1): boolean => {
    const next = by > 0 ? LADDER.find((minutes) => minutes > value) : LADDER.findLast((minutes) => minutes < value)
    const to = Math.min(max, Math.max(min, next ?? value))
    if (to === value) return false
    onChange(to)
    return true
  }
  const stepRef = useRef(step)
  useLayoutEffect(() => {
    stepRef.current = step
  })
  const walking = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const stop = (): void => clearTimeout(walking.current)
  useEffect(() => stop, [])

  const key = (by: 1 | -1) => (
    <button
      type="button"
      tabIndex={-1}
      aria-label={by > 0 ? '增加时长' : '减少时长'}
      disabled={by > 0 ? value >= max : value <= min}
      onPointerDown={(event: PointerEvent) => {
        if (event.button !== 0) return
        stop()
        let pause = 380
        const again = (): void => {
          if (!stepRef.current(by)) return
          pause = Math.max(90, pause * 0.8)
          walking.current = setTimeout(again, pause)
        }
        stepRef.current(by)
        walking.current = setTimeout(again, pause)
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onContextMenu={(event) => event.preventDefault()}
      onClick={(event) => {
        if (event.detail === 0) stepRef.current(by) // without a pointer: a screen reader
      }}
    >
      <GlassIcon name={by > 0 ? 'plus' : 'minus'} size={15} />
    </button>
  )
  const finish = (): void => {
    const minutes = Math.round(Number(typed?.trim()))
    setTyped(null)
    if (typed?.trim() && Number.isFinite(minutes)) {
      const to = Math.min(max, Math.max(min, minutes))
      if (to !== value) onChange(to)
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'ArrowUp') step(1)
    else if (event.key === 'ArrowDown') step(-1)
    else if (event.key === 'Enter') event.currentTarget.blur()
    else if (event.key === 'Escape' && typed !== null) setTyped(null)
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  return (
    <div className="stepper" data-of="span" role="group" aria-label={label}>
      {key(-1)}
      <span className="stepper-value">
        <input
          type="text"
          inputMode="numeric"
          role="spinbutton"
          aria-label={label}
          aria-valuenow={value}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuetext={sayMinutes(value)}
          autoComplete="off"
          data-escape={typed === null ? undefined : 'own'}
          value={typed ?? sayMinutes(value)}
          onFocus={(event) => {
            const field = event.currentTarget
            setTyped(String(value))
            requestAnimationFrame(() => field.select())
          }}
          onChange={(event) => setTyped(event.target.value)}
          onBlur={finish}
          onKeyDown={onKeyDown}
        />
        {typed === null ? null : <span className="unit">分钟</span>}
      </span>
      {key(1)}
    </div>
  )
}
