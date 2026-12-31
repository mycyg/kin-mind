/* The next twenty-four hours as one band of light: the sky as it will be, clouds and rain in it, and the warmth as a line. */
import { useMemo, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import type { AmbientSnapshot } from '../../../api.js'
import { computeBandDay } from '../../engine/band.js'
import type { BandColumn } from '../../engine/band.js'
import type { SceneId } from '../../engine/types.js'
import { glow, mix, Painted, rgba } from '../../art/index.js'
import type { Brush, Rgb } from '../../art/index.js'
import { msOf, rainAndWind, sayDegrees, saySky, sayTime } from '../../words.js'
import type { PlaceClock } from './clock.js'

const HOUR = 3_600_000
const HOURS = 24
/** Where the line of the temperatures may run, as parts of the height. */
const [TOP, BOTTOM] = [0.36, 0.76]
const CLOUD: Rgb = [196, 204, 212]
const SHADE: Rgb = [16, 32, 48]

interface Point {
  /** 0 now, 1 in a day */
  readonly x: number
  readonly y: number
  readonly at: number
  readonly temp: number
  readonly cloud: number
  readonly falls: 'rain' | 'snow' | null
  readonly says: string
  /** The chance of rain, and the wind. */
  readonly more: string
}

const fallsOf = (weather: string | null | undefined): Point['falls'] => (/雪/.test(weather ?? '') ? 'snow' : /雨|雷|雹/.test(weather ?? '') ? 'rain' : null)

function pointsOf(hours: AmbientSnapshot['hourly24'], now: number): Point[] {
  const ahead = hours.flatMap((hour) => {
    const at = msOf(hour.fxTime)
    return at === null || !Number.isFinite(hour.tempC) || at < now - HOUR || at > now + HOURS * HOUR ? [] : [{ hour, at }]
  })
  // whole degrees come in steps; the air does not
  const temps = ahead.map((_, index) => {
    const near = ahead.slice(Math.max(0, index - 2), index + 3)
    return near.reduce((sum, { hour }) => sum + hour.tempC, 0) / near.length
  })
  const [low, high] = [Math.min(...temps), Math.max(...temps)]
  // a still day is a still line, not a mountain range of half degrees
  const span = Math.max(6, high - low)
  const middle = (low + high) / 2
  return ahead.map(({ hour, at }, index) => ({
    x: Math.max(0, (at - now) / (HOURS * HOUR)),
    y: BOTTOM - (BOTTOM - TOP) * (0.5 + ((temps[index] ?? middle) - middle) / span),
    at,
    temp: hour.tempC,
    cloud: (hour.cloudPct ?? 0) / 100,
    falls: fallsOf(hour.weather35),
    says: saySky(hour),
    more: rainAndWind(hour),
  }))
}

/** From today's column at this hour to tomorrow's at the same one. */
function skyOf(scene: SceneId, { date: [year, month, day], hour, lat, lon, tz }: PlaceClock): readonly BandColumn[] {
  const after = new Date(Date.UTC(year, month - 1, day + 1))
  const days = [computeBandDay({ scene, date: [year, month, day], lat, lon, tz }), computeBandDay({ scene, date: [after.getUTCFullYear(), after.getUTCMonth() + 1, after.getUTCDate()], lat, lon, tz })]
  const all = [...(days[0]?.cols.slice(0, -1) ?? []), ...(days[1]?.cols ?? [])]
  const from = Math.round(hour * 2)
  return all.slice(from, from + HOURS * 2 + 1)
}

/** Drops fall where they always fell: a picture that is painted twice must not flicker. */
const scatter = (seed: number): number => {
  const wave = Math.sin(seed * 127.1) * 43758.5453
  return wave - Math.floor(wave)
}

interface Light {
  readonly top: Rgb
  readonly low: Rgb
  readonly night: number
}

function lightAt(sky: readonly BandColumn[], x: number): Light {
  const place = Math.min(1, x) * (sky.length - 1)
  const [a, b] = [sky[Math.floor(place)], sky[Math.ceil(place)]]
  if (!a || !b) return { top: [40, 50, 70], low: [70, 80, 100], night: 0 }
  const t = place - Math.floor(place)
  return { top: mix(a.top, b.top, t), low: mix(a.low, b.low, t), night: a.night + (b.night - a.night) * t }
}

/** The first temperature stands to the right of its place: so far, as a part of the band. */
const FIRST = 0.075
/** Above this a dark word is easier to read on it than a light one. */
const BRIGHT = 0.19
const linear = (part: number): number => (part <= 10 ? part / 3294 : ((part / 255 + 0.055) / 1.055) ** 2.4)
function isBright(sky: readonly BandColumn[], { x, y }: Point): boolean {
  const { top, low } = lightAt(sky, x)
  const [r, g, b] = mix(top, low, Math.max(0, y - 0.16))
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b) > BRIGHT
}

function painter(sky: readonly BandColumn[], points: readonly Point[]) {
  return ({ ctx, width, height, palette: { spec, lum } }: Brush): void => {
    for (let x = 0; x < width; x++) {
      const here = lightAt(sky, x / width)
      const light = ctx.createLinearGradient(0, 0, 0, height)
      light.addColorStop(0, rgba(here.top, 1))
      light.addColorStop(1, rgba(here.low, 1))
      ctx.fillStyle = light
      ctx.fillRect(x, 0, 2, height)
    }
    for (let i = 0; i < 46; i++) {
      const x = scatter(i + 1)
      const { night } = lightAt(sky, x)
      if (night < 0.6) continue
      ctx.fillStyle = rgba(spec, (night - 0.5) * (0.3 + 0.7 * scatter(i + 99)))
      ctx.beginPath()
      ctx.arc(x * width, scatter(i + 51) * height * 0.5, 0.5 + 0.6 * scatter(i + 7), 0, Math.PI * 2)
      ctx.fill()
    }
    const wide = width / HOURS
    for (const point of points) {
      const x = point.x * width
      const dim = lightAt(sky, point.x).night
      if (point.cloud > 0.25) glow(ctx, x, height * 0.1, wide * 1.7, mix(CLOUD, [70, 80, 100], dim), point.cloud * 0.62)
      if (!point.falls) continue
      ctx.strokeStyle = ctx.fillStyle = rgba(spec, 0.5)
      ctx.lineWidth = 0.8
      for (let i = 0; i < 6; i++) {
        const [dx, dy] = [scatter(point.at / HOUR + i * 3.7), scatter(point.at / HOUR + i * 9.1)]
        const [px, py] = [x + (dx - 0.5) * wide, height * (0.16 + dy * 0.7)]
        ctx.beginPath()
        if (point.falls === 'snow') ctx.arc(px, py, 1, 0, Math.PI * 2)
        else {
          ctx.moveTo(px, py)
          ctx.lineTo(px - 1.6, py + 6)
        }
        if (point.falls === 'snow') ctx.fill()
        else ctx.stroke()
      }
    }
    const [first] = points
    if (!first) return
    const line = new Path2D()
    line.moveTo(0, first.y * height)
    points.forEach((point, index) => {
      const after = points[index + 1] ?? { x: 1, y: point.y }
      line.quadraticCurveTo(point.x * width, point.y * height, ((point.x + after.x) / 2) * width, ((point.y + after.y) / 2) * height)
    })
    line.lineTo(width, (points.at(-1)?.y ?? 0.5) * height)
    ctx.lineCap = 'round'
    // on a bright sky the line lives from its shade
    ctx.translate(0, 1.5)
    ctx.lineWidth = 5
    ctx.strokeStyle = rgba(SHADE, 0.2)
    ctx.stroke(line)
    ctx.translate(0, -1.5)
    for (const [thick, alpha, colour] of [
      [9, 0.16, lum],
      [4, 0.3, lum],
      [1.8, 0.95, spec],
    ] as const) {
      ctx.lineWidth = thick
      ctx.strokeStyle = rgba(colour, alpha)
      ctx.stroke(line)
    }
  }
}

/** The warmest and the coldest hour, and now. They keep their distance. */
function labelled(points: readonly Point[]): Point[] {
  const [first] = points
  if (!first) return []
  const by = (best: (a: number, b: number) => boolean): Point => points.reduce((kept, point) => (best(point.temp, kept.temp) ? point : kept), first)
  const out = [first]
  for (const point of [by((a, b) => a > b), by((a, b) => a < b)]) if (out.every((other) => Math.abs(other.x - point.x) > 0.14) && point.x < 0.94) out.push(point)
  return out
}

/** The number already stands on the line. */
const withoutDegrees = (says: string): string => says.replace(/\s*-?\d+°$/, '')

/** How many hours it is to the next midnight, morning, noon and evening; one that would touch 现在 or the end is left out. */
const quartersAfter = (hour: number): number[] => [1, 2, 3, 4].map((step) => (Math.floor(hour / 6) + step) * 6 - hour).filter((away) => away > 4 && away < 22.4)

export interface SkyBandProps {
  readonly hours: AmbientSnapshot['hourly24']
  readonly scene: SceneId | undefined
  readonly clock: PlaceClock
}

export function SkyBand({ hours, scene = 'summer-1', clock }: SkyBandProps) {
  const points = useMemo(() => pointsOf(hours, clock.now), [hours, clock.now])
  const sky = useMemo(() => skyOf(scene, clock), [scene, clock])
  const paint = useMemo(() => painter(sky, points), [sky, points])
  const [reading, setReading] = useState<number | null>(null)
  if (points.length < 2) return null
  const zone = { tz: clock.tz }
  const read = (event: PointerEvent<HTMLElement>): void => {
    const box = event.currentTarget.getBoundingClientRect()
    const x = (event.clientX - box.left) / box.width
    setReading(points.reduce((best, point, index) => (Math.abs(point.x - x) < Math.abs((points[best]?.x ?? 0) - x) ? index : best), 0))
  }
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    const by = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key]
    if (by === undefined) return
    event.preventDefault()
    setReading(Math.max(0, Math.min(points.length - 1, (reading ?? -1) + by)))
  }
  const point = reading === null ? undefined : points[reading]
  const spoken = point ?? points[0]
  return (
    <div
      className="sky-band"
      role="slider"
      tabIndex={0}
      aria-label="往后一天的天气"
      aria-valuemin={0}
      aria-valuemax={points.length - 1}
      aria-valuenow={reading ?? 0}
      aria-valuetext={spoken ? [sayTime(spoken.at, zone), spoken.says, spoken.more].filter(Boolean).join('，') : undefined}
      data-reading={point ? '' : undefined}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId)
        read(event)
      }}
      onPointerMove={(event) => {
        if (event.pointerType === 'mouse' || event.currentTarget.hasPointerCapture(event.pointerId)) read(event)
      }}
      onPointerUp={(event) => {
        if (event.pointerType !== 'mouse') setReading(null)
      }}
      onPointerCancel={() => setReading(null)}
      onPointerLeave={() => setReading(null)}
      onKeyDown={onKeyDown}
      onBlur={() => setReading(null)}
    >
      <div className="sky-band-glass">
        <Painted paint={paint} />
        {point ? <i className="sky-band-eye" style={{ left: `${point.x * 100}%`, top: `${point.y * 100}%` }} /> : null}
        {(point ? [point] : labelled(points)).map((one) => (
          <span key={one.at} className="sky-band-temp numeral" data-bright={isBright(sky, one === points[0] && !point ? { ...one, x: one.x + FIRST } : one) ? '' : undefined} style={{ left: point ? `clamp(24px, ${one.x * 100}%, calc(100% - 24px))` : `${one.x * 100}%`, top: `${one.y * 100}%` }}>
            {sayDegrees(one.temp)}
          </span>
        ))}
      </div>
      <div className="sky-band-hours" aria-hidden="true">
        {point ? (
          <span style={{ left: `${point.x * 100}%`, translate: `${point.x * -100}% 0` }} data-said="">
            {sayTime(point.at, zone)} {[withoutDegrees(point.says), point.more].filter(Boolean).join('，')}
          </span>
        ) : (
          [0, ...quartersAfter(clock.hour)].map((away) => (
            <span key={away} style={{ left: `${(away / HOURS) * 100}%` }}>
              {away === 0 ? '现在' : sayTime(clock.now + away * HOUR, zone)}
            </span>
          ))
        )}
      </div>
    </div>
  )
}
