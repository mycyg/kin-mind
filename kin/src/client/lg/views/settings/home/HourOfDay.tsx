/* The day as light, with the sun and the moon on their ways. Take the lens and hold an hour: the whole place outside goes there. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { computeBandDay, paintBandCanvas } from '../../../engine/band.js'
import { moonAltitude, sunAltitude, zonedParts, zonedToUtc } from '../../../engine/daylight.js'
import type { DayTuple, SceneId, WeatherSlug } from '../../../engine/types.js'
import { moonName, MoonSign } from '../../../art/index.js'
import { draftStore, useStore } from '../../../store.js'
import { GlassButton } from '../../../ui/Controls.js'
import { enter, isDomElement } from '../../../ui/motion.js'
import { worldOf } from '../../../ui/pane.js'
import { sayHour } from '../../../words.js'
import { asLgAppearance, useNowTick } from '../../lg-fetch.js'
import { draftValue } from '../kit.js'
import type { SectionProps } from '../kit.js'
import { Band } from './Band.js'
import { hold } from './outside.js'

const KEY = 'place.holdHour'
/** Percent from the top: where a height above the horizon stands on the band. */
const heightOf = (altitude: number): number => 84 - (Math.max(-14, Math.min(72, altitude)) / 72) * 66

/** What one would call this hour, looking out: the sun decides, not the clock. */
function airOf(hour: number, sun: number): string {
  if (sun > 5) return hour < 8 ? '清晨' : hour < 11.5 ? '上午' : hour < 13.5 ? '正午' : hour < 17.5 ? '下午' : '傍晚'
  if (sun > -1) return hour < 12 ? '日出' : '日落'
  if (sun > -9) return hour < 12 ? '天快亮了' : '天色暗下来'
  return hour < 4.5 ? '深夜' : hour < 12 ? '天亮之前' : hour < 22.5 ? '晚上' : '夜里'
}

export interface HourOfDayProps {
  readonly props: SectionProps
  readonly scene: SceneId
  readonly weather: WeatherSlug | null
  readonly lat: number
  readonly lon: number
  readonly tz: string
}

export function HourOfDay({ props, scene, weather, lat, lon, tz }: HourOfDayProps) {
  const kept = asLgAppearance(props.appearance)?.livingGlass?.holdHour ?? null
  const held = useStore(draftStore, (drafts) => draftValue(drafts, KEY, kept))
  const minute = Math.floor(useNowTick(true, 20_000) / 60_000)
  const { year, month, day, now } = useMemo(() => {
    const parts = zonedParts(minute * 60_000, tz)
    return { year: parts.year, month: parts.month, day: parts.day, now: parts.hour + parts.minute / 60 }
  }, [minute, tz])
  const date = useMemo((): DayTuple => [year, month, day], [year, month, day])
  const options = useMemo(() => ({ scene, date, lat, lon, tz, weather }), [scene, date, lat, lon, tz, weather])
  const light = useMemo(() => computeBandDay(options), [options])
  const midnight = useMemo(() => zonedToUtc(date, 0, tz), [date, tz])
  const sunAt = (hour: number): number => sunAltitude(midnight + hour * 36e5, lat, lon)
  const moonAt = (hour: number): number => moonAltitude(midnight + hour * 36e5, lat, lon)

  /** Under the hand, before it is held for good. */
  const [passing, setPassing] = useState<number | null>(null)
  const returning = useRef(false)
  const outside = (hour: number | null): void => {
    const world = worldOf(props.paneRef.current)
    world?.update({ hour })
    world?.hurry(320)
  }
  const keep = (value: number | null): void => {
    setPassing(null)
    hold<number>({
      key: KEY, label: '时间模拟', kept,
      say: (hour) => (hour === null ? '当前时间' : sayHour(hour)),
      patch: (holdHour) => ({ livingGlass: { holdHour } }),
      show: (hour) => {
        const next = hour === undefined ? kept : hour
        props.onHourOverride?.(next)
        if (!returning.current) outside(next)
      },
      refresh: props.onRefreshAppearance,
    }, value)
  }
  /** Time runs back to now, and the light with it. */
  const home = (): void => {
    returning.current = true
    keep(null)
  }

  const time = useRef<HTMLElement>(null)
  const note = useRef<HTMLElement>(null)
  const sun = useRef<HTMLElement>(null)
  const isHeld = passing !== null || held !== null
  const heldRef = useRef(isHeld)
  heldRef.current = isHeld
  const handRef = useRef(false)
  handRef.current = passing !== null
  const place = (hour: number): void => {
    const [high, moon] = [sunAt(hour), moonAt(hour)]
    const night = high < -1
    if (time.current) time.current.textContent = sayHour(handRef.current ? Math.round(hour * 12) / 12 : hour)
    if (note.current) note.current.textContent = heldRef.current ? `${airOf(hour, high)}，已固定` : `${airOf(hour, high)}，当前时间`
    if (sun.current) {
      sun.current.style.top = `${heightOf(night ? moon : high)}%`
      sun.current.dataset.of = night ? (moon > 0 ? 'moon' : 'none') : 'sun'
    }
    if (returning.current) outside(Math.min(23.98, hour))
  }
  const value = held ?? now
  const latestPlace = useRef(place)
  useLayoutEffect(() => {
    latestPlace.current = place
    if (passing === null && !returning.current) place(value)
  })
  useEffect(() => {
    if (!returning.current || held !== null) return undefined
    const timer = setTimeout(() => {
      returning.current = false
      outside(null)
      latestPlace.current(now)
    }, 900)
    return () => clearTimeout(timer)
    // only when it is let go
  }, [held])

  const back = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    if (isHeld && isDomElement(back.current)) enter(back.current, { from: 'right', distance: 10, spring: 'menu' })
  }, [isHeld])

  const ways = useMemo(() => [sunAltitude, moonAltitude].map((altitude) => {
    let path = ''
    let up = false
    for (let hour = 0; hour <= 24; hour += 0.25) {
      const high = altitude(midnight + hour * 36e5, lat, lon)
      if (high > -1) path += `${up ? 'L' : 'M'}${hour} ${heightOf(high).toFixed(1)}`
      up = high > -1
    }
    return path
  }), [midnight, lat, lon])
  const moonTimes = [light.moonrise && `${light.moonrise} 升起`, light.moonset && `${light.moonset} 落下`].filter(Boolean)
  return (
    <div className="ctl" data-wide="" data-id={KEY} data-dirty={held !== kept || undefined}>
      <div className="ctl-in">
        <div className="hours-of">
          <div className="look-moment">
            <span className="micro">时间模拟</span>
            <div className="look-moment-line">
              <b className="look-moment-name" ref={time} />
              <small className="look-moment-note" ref={note} />
              {isHeld ? (
                <span className="look-keep" ref={back}>
                  <GlassButton onClick={home}>恢复当前时间</GlassButton>
                </span>
              ) : null}
            </div>
          </div>
          <Band
            kind="day"
            label="时间模拟"
            min={0}
            max={24}
            step={0.25}
            big={2}
            value={value}
            say={(hour) => `${sayHour(hour)}，${airOf(hour, sunAt(hour))}`}
            paintKey={[scene, date.join('-'), lat, lon, tz, weather].join('|')}
            paint={(canvas) => {
              paintBandCanvas(canvas, options)
              const band = canvas.parentElement
              const [first, last] = [light.cols[0], light.cols[light.cols.length - 1]]
              if (!band || !first || !last) return
              const side = ({ top, low }: typeof first, at: string): string => `linear-gradient(rgb(${top.join(' ')}) 14%, rgb(${low.join(' ')}) 86%) ${at} / 50% 100% no-repeat`
              band.style.background = `${side(first, 'left')}, ${side(last, 'right')}`
            }}
            onPlace={(hour) => latestPlace.current(hour)}
            onGrab={() => {
              returning.current = false
              setPassing((was) => was ?? value)
            }}
            onLive={(hour) => outside(Math.min(23.98, hour))}
            onDone={(hour) => keep(Math.min(23.75, Math.round(hour * 4) / 4))}
            over={
              <span className="sky-arcs" aria-hidden="true">
                <svg viewBox="0 0 24 100" preserveAspectRatio="none">
                  <path className="sea" d="M0 84H24" />
                  <path d={ways[0]} />
                  <path className="moon" d={ways[1]} />
                </svg>
              </span>
            }
            inLens={<i className="sky-sun" ref={sun} />}
          />
          <div className="sky-foot">
            <div className="sky-marks">
              {([['日出', light.rise, light.sunrise], ['日落', light.set, light.sunset]] as const).map(([name, hour, clock]) =>
                hour === null ? null : (
                  <span key={name} style={{ left: `${(hour / 24) * 100}%` }}>
                    {clock}
                    <small>{name}</small>
                  </span>
                ),
              )}
            </div>
            <span className="sky-moon">
              <MoonSign phase={light.phase} size={15} />
              {[moonName(light.phase), ...moonTimes].join('，')}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
