/* What the glass shows: the sky of one day, the ways of sun and moon through it, and their times below. */
import { paintBandCanvas } from '../../engine/band.js'
import type { BandDay } from '../../engine/band.js'
import { isReducedMotion } from '../../ui/motion.js'
import { roll } from '../canvas/digits.js'
import { Spring } from '../canvas/spring.js'
import { clamp, lerp } from '../canvas/tone.js'
import { DAY } from './measures.js'
import type { Measures } from './measures.js'
import { HEIGHTS, bandOf, heightsOf, placeKey, skyAtHour } from './sky.js'
import type { DayPlace } from './sky.js'
import type { TubeParts } from './types.js'

type Heights = readonly (readonly number[])[]

const FADE: KeyframeAnimationOptions = { duration: 420, easing: 'ease', fill: 'backwards' }
const TRAVEL = { stiffness: 90, damping: 20 }
/** Two times closer than this would touch, in pixels. */
const APART = 66
const APART_NARROW = 60
/** So close to an end a time is still whole. */
const HALF_A_TIME = 26

const line = (svg: SVGSVGElement, name: string, path: string): void => svg.querySelector(name)?.setAttribute('d', path)

export class Daylight {
  private band: BandDay | null = null
  private heights: Heights | null = null
  private front: 0 | 1 = 0
  private key = ''
  private travel: Spring | null = null

  constructor(
    private readonly parts: TubeParts,
    private readonly size: Measures,
    /** The sun has moved in the glass. */
    private readonly onSun: () => void,
  ) {}

  /** Another day, another place, another weather: one light fades into the other, the arcs swing over. */
  show(place: DayPlace, fade: boolean): void {
    const key = placeKey(place)
    if (fade && key === this.key) return
    const quiet = !fade || this.key === '' || isReducedMotion()
    this.key = key
    this.band = bandOf(place)
    this.paintSky(place, quiet)
    this.paintEnds(this.band, quiet)
    this.swing(heightsOf(place), quiet)
    this.standTimes(this.band)
  }

  stop(): void {
    this.travel?.stop()
  }

  /** How high the sun stands at a minute of the day. */
  sunAt(minutes: number): number {
    const sun = this.heights?.[0]
    if (!sun) return -90
    const at = clamp(minutes / 20, 0, HEIGHTS - 1.001)
    const before = Math.floor(at)
    return lerp(sun[before] ?? 0, sun[before + 1] ?? 0, at - before)
  }

  says(hour: number): string {
    return this.band ? skyAtHour(this.band, hour, this.sunAt(DAY / 2)) : ''
  }

  private paintSky({ scene, date, lat, lon, tz, weather }: DayPlace, quiet: boolean): void {
    const { skies } = this.parts
    const old = skies[this.front]
    this.front = this.front === 0 ? 1 : 0
    const fresh = skies[this.front]
    paintBandCanvas(fresh, { scene, date, lat, lon, tz, weather: weather ?? null })
    fresh.style.zIndex = '1'
    old.style.zIndex = '0'
    if (!quiet) fresh.animate([{ opacity: 0 }, { opacity: 1 }], FADE)
  }

  /** The round ends of the tube go on in the colours of the first and the last half hour. */
  private paintEnds({ cols }: BandDay, quiet: boolean): void {
    const { glass } = this.parts
    const first = cols[0]
    const last = cols[cols.length - 1]
    if (!first || !last) return
    const half = ({ top, low }: typeof first, x: string): string =>
      `linear-gradient(rgb(${top.join(' ')}), rgb(${low.join(' ')})) ${x} 0 / 50.5% 100% no-repeat`
    const before = glass.style.background
    glass.style.background = `${half(first, '0')}, ${half(last, '100%')}`
    if (quiet || !before) return
    const passing = document.createElement('i')
    passing.className = 'tube-ends'
    passing.style.background = before
    glass.prepend(passing)
    const away = (): void => passing.remove()
    passing.animate([{ opacity: 1 }, { opacity: 0 }], { ...FADE, fill: 'forwards' }).finished.then(away, away)
  }

  private swing(to: Heights, quiet: boolean): void {
    this.travel?.stop()
    const from = this.heights
    if (quiet || from === null) {
      this.heights = to
      this.drawArcs()
      return
    }
    this.travel = new Spring({ value: 0, ...TRAVEL, rest: 0.002 })
    this.travel.subscribe((share) => {
      this.heights = to.map((arc, body) => arc.map((height, i) => lerp(from[body]?.[i] ?? height, height, share)))
      this.drawArcs()
    })
    this.travel.to(1)
  }

  private drawArcs(): void {
    const { size, heights } = this
    const { arcs } = this.parts
    const [sun, moon] = heights ?? []
    const through = (arc: readonly number[] = []): string =>
      arc.length === 0 ? '' : 'M' + arc.map((height, i) => `${size.xOf(i * 20).toFixed(1)} ${size.yOf(height).toFixed(1)}`).join('L')
    arcs.setAttribute('viewBox', `0 0 ${size.width} ${size.height}`)
    arcs.querySelector('rect')?.setAttribute('height', size.ground.toFixed(1))
    line(arcs, '.tube-ground', `M0 ${size.ground}H${size.width}`)
    line(arcs, '.tube-sun', through(sun))
    line(arcs, '.tube-moon', through(moon))
    this.onSun()
  }

  /** Sunrise, sunset and the moon, quietly under the glass. They slide when the day is another one: days grow and shrink. */
  private standTimes({ rise, sunrise, set, sunset, moonRise, moonrise, moonSet, moonset }: BandDay): void {
    const { size } = this
    const apart = size.narrow ? APART_NARROW : APART
    const taken: number[] = []
    const isFree = (x: number): boolean => taken.every((other) => Math.abs(other - x) >= apart)
    // the moon may stand at its rise or at its set, wherever there is room
    const events: readonly (readonly [name: string, ...times: (readonly [hour: number | null, text: string | null])[]])[] = [
      ['sunrise', [rise, sunrise]],
      ['sunset', [set, sunset]],
      ['moon', [moonRise, moonrise], [moonSet, moonset]],
    ]
    for (const [name, ...times] of events) {
      const time = this.parts.times.querySelector<HTMLElement>(`[data-m="${name}"]`)
      if (!time) continue
      const [hour, text] = times.find(([at]) => at !== null && isFree(size.xOf(at * 60))) ?? [null, null]
      time.toggleAttribute('data-off', hour === null)
      if (hour === null || text === null) continue
      const x = size.xOf(hour * 60)
      taken.push(x)
      time.style.transform = `translateX(${clamp(x, HALF_A_TIME, size.width - HALF_A_TIME).toFixed(1)}px)`
      const digits = time.querySelector('b')
      if (digits) roll(digits, text)
    }
  }
}
