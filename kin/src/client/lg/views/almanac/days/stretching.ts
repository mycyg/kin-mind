/* The ends of a ribbon under a hand: they follow it from the first pixel, give like rubber where the ribbon would turn over, and settle on a day. */
import { useEffect, useLayoutEffect, useRef } from 'react'
import type { PointerEvent } from 'react'
import { enter, leave, release, rubber } from '../../../ui/motion.js'
import { howMany } from '../../../words.js'
import { daysBetween, sheetStart, shiftDay, type Day } from './dates.js'
import type { Stretch } from './MonthSheet.js'

interface Pull {
  readonly key: string
  readonly end: 'from' | 'last'
  readonly sheet: HTMLElement
  readonly start: Day
  /** Where in the grip it was taken. */
  readonly grab: number
  readonly x: number
  readonly y: number
  from: Day
  last: Day
  /** How far the end stands from its day, in px. */
  offset: number
  moved: boolean
  sign: HTMLElement | null
}

const GIVES = 26
const BACK = { k: 320, c: 27 }
const FAR_ENOUGH = 5
const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value))

export interface StretchingOptions {
  readonly stretches: readonly Stretch[]
  readonly onStretch: (key: string, from: Day, last: Day, done: boolean) => void
  readonly onPick: (day: Day) => void
}

export function useStretching(options: StretchingOptions) {
  const latest = useRef(options)
  latest.current = options
  const pull = useRef<Pull | null>(null)

  /** Writes the way still to go on the piece that has the end just now, and only on that one. */
  const paint = (): void => {
    const now = pull.current
    if (!now) return
    const [name, side] = now.end === 'last' ? (['--pull-z', '[data-z]'] as const) : (['--pull-a', '[data-a]'] as const)
    const mine = `[data-id="${CSS.escape(now.key)}"]`
    for (const node of now.sheet.querySelectorAll<HTMLElement>(`.ribbon${mine}, .ribbon-grip${mine}`)) {
      const has = node.matches(`.ribbon${side}, .ribbon-grip[data-end="${now.end}"]`)
      node.style.setProperty(name, has ? `${now.offset.toFixed(1)}px` : '0px')
    }
    const { sign } = now
    if (!sign) return
    const index = daysBetween(now.start, now[now.end])
    const [row, column] = [Math.floor(index / 7) + 1, (index % 7) + 1]
    sign.style.gridArea = `${row} / ${column} / ${row + 1} / ${column + 1}`
    sign.style.setProperty(name, `${now.offset.toFixed(1)}px`)
    sign.textContent = howMany(daysBetween(now.from, now.last) + 1, '天')
  }
  useLayoutEffect(paint)
  useEffect(() => () => {
    pull.current = null
  }, [])

  const begin = (event: PointerEvent<HTMLElement>): void => {
    const grip = event.target instanceof Element ? event.target.closest<HTMLElement>('.ribbon-grip') : null
    const sheet = grip?.closest<HTMLElement>('.cal-month')
    const one = latest.current.stretches.find((stretch) => stretch.key === grip?.dataset.id)
    if (!grip || !sheet || !one || event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    const end = grip.dataset.end === 'from' ? 'from' : 'last'
    const start = sheetStart(Number(sheet.dataset.month))
    const box = sheet.getBoundingClientRect()
    const edge = box.left + ((daysBetween(start, one[end]) % 7) + (end === 'last' ? 1 : 0)) * (box.width / 7)
    pull.current = { key: one.key, end, sheet, start, grab: event.clientX - edge, x: event.clientX, y: event.clientY, from: one.from, last: one.last, offset: 0, moved: false, sign: null }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const move = (event: PointerEvent<HTMLElement>): void => {
    const now = pull.current
    if (!now || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    if (!now.moved) {
      if (Math.hypot(event.clientX - now.x, event.clientY - now.y) < FAR_ENOUGH) return
      now.moved = true
      now.sign = document.createElement('span')
      now.sign.className = 'ribbon-say'
      now.sign.dataset.end = now.end
      now.sheet.append(now.sign)
      enter(now.sign, { distance: 6, spring: 'menu' })
    }
    const box = now.sheet.getBoundingClientRect()
    const [width, height] = [box.width / 7, box.height / 6]
    const atEnd = now.end === 'last'
    const x = clamp(event.clientX - box.left - now.grab, 1, box.width - 1)
    const row = clamp(Math.floor((event.clientY - box.top) / height), 0, 5)
    const column = clamp(Math.floor((x - (atEnd ? 0.5 : -0.5)) / width), 0, 6)
    const wanted = shiftDay(now.start, row * 7 + column)
    const day = atEnd ? (wanted < now.from ? now.from : wanted) : wanted > now.last ? now.last : wanted
    now.offset = day === wanted ? x - (column + (atEnd ? 1 : 0)) * width : rubber(atEnd ? -width : width, GIVES)
    if (day !== now[now.end]) {
      now[now.end] = day
      latest.current.onStretch(now.key, now.from, now.last, false)
    }
    paint()
  }

  const finish = (event: PointerEvent<HTMLElement>): void => {
    const now = pull.current
    if (!now) return
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
    if (!now.moved) {
      pull.current = null
      latest.current.onPick(now[now.end])
      return
    }
    const width = now.sheet.getBoundingClientRect().width / 7
    if (now.end === 'last' && now.offset < -width / 2 && now.last > now.from) {
      now.last = shiftDay(now.last, -1)
      now.offset += width
    } else if (now.end === 'from' && now.offset > width / 2 && now.from < now.last) {
      now.from = shiftDay(now.from, 1)
      now.offset -= width
    }
    latest.current.onStretch(now.key, now.from, now.last, true)
    const { sign } = now
    now.sign = null
    if (sign) void leave(sign, { distance: 6 }).then(() => sign.remove())
    release({
      from: now.offset,
      to: 0,
      ...BACK,
      onUpdate: (offset) => {
        if (pull.current !== now) return
        now.offset = offset
        paint()
      },
      onRest: () => {
        if (pull.current === now) pull.current = null
      },
    })
  }

  return { onPointerDown: begin, onPointerMove: move, onPointerUp: finish, onPointerCancel: finish }
}
