/* A year of light to choose a colour from: move over it and the whole app wears that moment, press and it is yours. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { UiPalette } from '../../../engine/types.js'
import { GlassButton } from '../../../ui/Controls.js'
import { enter, isDomElement } from '../../../ui/motion.js'
import { sayHour } from '../../../words.js'
import { paletteAt, YEAR, yearOf } from './year.js'
import type { Moment, YearPlace } from './year.js'
import { YearHand } from './year-hand.js'
import type { YearState } from './year-hand.js'

export interface YearFieldProps {
  readonly place: YearPlace
  readonly now: Moment
  /** Whether the hour may change the colour at all. */
  readonly hours: boolean
  readonly strength: number
  /** The app wears it for as long as a finger is on it; null: no more. */
  readonly onPass: (palette: UiPalette | null) => void
  /** ring: what carries the colour to where it is kept. */
  readonly onKeep: (palette: UiPalette, ring: HTMLElement) => void
}

const NOTES: Readonly<Record<YearState, string>> = { now: '现在', passing: '点击应用颜色', offered: '' }

export function YearField(props: YearFieldProps) {
  const { place, now, hours, strength } = props
  const field = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const ring = useRef<HTMLElement>(null)
  const offer = useRef<HTMLSpanElement>(null)
  const hand = useRef<YearHand | null>(null)
  const [told, setTold] = useState<{ readonly words: string; readonly how: YearState }>({ words: '', how: 'now' })
  const latest = useRef(props)
  useLayoutEffect(() => {
    latest.current = props
  })

  useEffect(() => {
    const [box, sheet, light] = [field.current, canvas.current, ring.current]
    if (!isDomElement(box) || !sheet || !isDomElement(light)) return undefined
    const made = new YearHand(box, light, () => Array.from(box.querySelectorAll<HTMLElement>('.year-name')), () => ({
      now: () => latest.current.now,
      paletteAt: (moment) => paletteAt(moment, latest.current.place),
      onPass: (_moment, palette) => latest.current.onPass(palette),
      onKeep: (_moment, palette) => {
        latest.current.onKeep(palette, light)
        made.rest(false)
      },
      onTell: (moment, how) => {
        const words = `${YEAR[moment.season]?.name ?? ''}，${sayHour(moment.hour)}`
        box.setAttribute('aria-valuetext', words)
        box.setAttribute('aria-valuenow', String(Math.round(moment.hour * 4)))
        setTold((was) => (was.words === words && was.how === how ? was : { words, how }))
      },
    }))
    hand.current = made
    const fit = (): void => {
      if (box.clientWidth === 0) return
      made.fit(box.clientWidth, box.clientHeight)
      const { place: here, hours: byHour, strength: much } = latest.current
      yearOf(here).paint(sheet, made.panes, { hours: byHour, strength: much })
    }
    fit()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null
    observer?.observe(box)
    return () => {
      observer?.disconnect()
      made.destroy()
      hand.current = null
    }
  }, [])

  const key = [place.lat, place.lon, place.tz, place.year].join('|')
  useEffect(() => {
    const year = yearOf(latest.current.place)
    const paint = (): void => {
      const [sheet, made] = [canvas.current, hand.current]
      if (!sheet || !made || sheet.clientWidth === 0) return
      const old = year.done ? likeness(sheet) : null
      const { hours: byHour, strength: much } = latest.current
      year.paint(sheet, made.panes, { hours: byHour, strength: much })
      if (old) void old.animate?.([{ opacity: 1 }, { opacity: 0 }], { duration: 360, easing: 'ease-out', fill: 'forwards' }).finished.then(() => old.remove(), () => old.remove())
    }
    paint()
    return year.onDone(paint)
  }, [key, hours, strength])

  const { season, days, hour } = now
  useEffect(() => {
    hand.current?.rest(true)
  }, [season, days, hour])

  useLayoutEffect(() => {
    if (told.how === 'offered' && isDomElement(offer.current)) enter(offer.current, { from: 'right', distance: 10, spring: 'menu' })
  }, [told.how])

  return (
    <>
      <div className="look-moment">
        <span className="micro">全年配色</span>
        <div className="look-moment-line">
          <b className="look-moment-name">{told.words}</b>
          {told.how === 'offered' ? (
            <span className="look-keep" ref={offer}>
              <GlassButton onClick={() => hand.current?.keep()}>应用颜色</GlassButton>
            </span>
          ) : (
            <small className="look-moment-note">{NOTES[told.how]}</small>
          )}
        </div>
      </div>
      <div className="look-year">
        <div className="year-field" ref={field} role="slider" tabIndex={0} aria-label="全年配色，方向键切换时间和季节，回车应用" aria-valuemin={0} aria-valuemax={96} aria-valuenow={Math.round(hour * 4)}>
          <canvas ref={canvas} aria-hidden="true" />
          {YEAR.map(({ id, name }, index) => (
            <span key={id} className="year-name" style={{ '--row': index } as CSSProperties}>
              {name}
            </span>
          ))}
          <i className="year-ring" ref={ring} aria-hidden="true" />
        </div>
        <div className="year-hours" aria-hidden="true">
          {[0, 6, 12, 18, 24].map((at) => (
            <span key={at} style={{ left: `${(at / 24) * 100}%` }}>
              {at} 点
            </span>
          ))}
        </div>
      </div>
    </>
  )
}

/** What stands on the canvas now, laid over it, so that the next painting can come up from under it. */
function likeness(canvas: HTMLCanvasElement): HTMLCanvasElement | null {
  if (canvas.width < 3) return null
  const copy = document.createElement('canvas')
  copy.width = canvas.width
  copy.height = canvas.height
  copy.getContext('2d')?.drawImage(canvas, 0, 0)
  copy.setAttribute('aria-hidden', 'true')
  canvas.after(copy)
  return copy
}
