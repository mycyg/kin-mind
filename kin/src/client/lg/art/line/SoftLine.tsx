import { useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { isDomElement } from '../../ui/motion.js'
import { FILL, useEasel } from '../canvas/Painted.js'
import { clockOf, roll } from '../canvas/digits.js'
import { clamp } from '../canvas/tone.js'
import { LinePainter } from './line-painter.js'
import { hoursAround, hoursBelow } from './range.js'
import type { LinePoint } from './range.js'

export interface SoftLineProps {
  /** In the order of the day. */
  readonly points: readonly LinePoint[]
  /** What the line is about, for whoever hears it instead of seeing it. */
  readonly label?: string | undefined
  /** The lowest and the highest a value can be, 0 and 100 if left out. The line uses as much of its height as it needs. */
  readonly low?: number | undefined
  readonly high?: number | undefined
  /** The hours at its two ends. Left out, it begins with the first moment and ends with the last. */
  readonly from?: number | undefined
  readonly to?: number | undefined
  /** The moment one reads, and null when one looks away. */
  readonly onRead?: ((point: LinePoint | null) => void) | undefined
}

/** The ups and downs of a day as one line of light. A finger on it, or the arrow keys, read one moment after the other. */
export function SoftLine(props: SoftLineProps) {
  return props.points.length === 0 ? null : <Line {...props} />
}

function Line({ points, label = '今天的起伏', low = 0, high = 100, onRead, ...range }: SoftLineProps) {
  const [earliest, latest] = hoursAround(points)
  const { from = earliest, to = latest } = range
  const canvas = useRef<HTMLCanvasElement>(null)
  const say = useRef<HTMLDivElement>(null)
  const time = useRef<HTMLElement>(null)
  const [painter] = useState(() => new LinePainter())
  const [reading, setReading] = useState<number | null>(null)
  const [width, setWidth] = useState(0)
  const easel = useEasel(canvas, { paint: painter.paint, fps: 0 })
  useLayoutEffect(() => painter.attach(easel.current, setWidth), [painter, easel])
  useLayoutEffect(() => painter.show({ points, low, high, from, to }), [painter, points, low, high, from, to])

  const last = points.length - 1
  const point = reading === null ? undefined : points[reading]
  // the words walk along above the line and stay inside it
  useLayoutEffect(() => {
    const words = say.current
    if (!isDomElement(words) || !isDomElement(time.current) || point === undefined) return undefined
    roll(time.current, clockOf(point.at))
    const room = Math.max(0, (words.parentElement?.clientWidth ?? 0) - words.offsetWidth)
    const walk = (x: number): void => {
      words.style.transform = `translateX(${clamp(x - words.offsetWidth / 2, 0, room).toFixed(1)}px)`
    }
    walk(painter.eye.value)
    return painter.eye.subscribe(walk)
  }, [painter, point])

  const read = (index: number): void => {
    painter.read(index)
    if (index === reading) return
    setReading(index)
    onRead?.(points[index] ?? null)
  }
  const close = (): void => {
    painter.close()
    if (reading === null) return
    setReading(null)
    onRead?.(null)
  }
  const follow = (event: PointerEvent<HTMLElement>): void => read(painter.nearest(event.clientX - event.currentTarget.getBoundingClientRect().left))
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === 'Escape' && reading !== null) {
      event.stopPropagation()
      close()
      return
    }
    // the first press begins with the last moment, whichever way it goes
    const by = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key]
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? last : by === undefined ? null : reading === null ? last : reading + by
    if (next === null) return
    event.preventDefault()
    read(clamp(next, 0, last))
  }

  const shown = point ?? points[last]
  return (
    <div
      className="soft-line"
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={last}
      aria-valuenow={reading ?? last}
      aria-valuetext={shown ? [clockOf(shown.at), shown.label].filter(Boolean).join('，') : undefined}
      data-reading={reading === null ? undefined : ''}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return
        event.currentTarget.setPointerCapture(event.pointerId)
        follow(event)
      }}
      onPointerMove={(event) => {
        if (event.pointerType === 'mouse' || event.currentTarget.hasPointerCapture(event.pointerId)) follow(event)
      }}
      onPointerUp={(event) => {
        if (event.pointerType !== 'mouse') close()
      }}
      onPointerCancel={close}
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse') close()
      }}
      onKeyDown={onKeyDown}
      onBlur={close}
    >
      <div className="soft-line-say" ref={say} aria-hidden="true">
        <b className="numeral" ref={time} />
        <span>{point?.label}</span>
      </div>
      <div className="soft-line-glass">
        <canvas ref={canvas} style={FILL} aria-hidden="true" />
      </div>
      <div className="soft-line-hours" aria-hidden="true">
        {hoursBelow(from, to, width).map((hour) => (
          <span key={hour} style={{ left: `${((hour - from) / (to - from)) * 100}%` }}>
            {clockOf(hour)}
          </span>
        ))}
      </div>
    </div>
  )
}
