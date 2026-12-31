/* The light of one day at one place: what the tube shows, and the same thing in words. */
import { computeAstronomy } from '../../engine/astronomy.js'
import { computeBandDay } from '../../engine/band.js'
import type { BandDay } from '../../engine/band.js'
import { moonAltitude, sunAltitude, zonedToUtc } from '../../engine/daylight.js'
import type { DayTuple, SceneId, WeatherSlug } from '../../engine/types.js'
import { sayDaylight, sayMoon } from '../../words.js'

/** Where and when. Everything about the light follows from it. */
export interface DayPlace {
  readonly scene: SceneId
  readonly date: DayTuple
  readonly lat: number
  readonly lon: number
  /** IANA name */
  readonly tz: string
  /** Of today. Left out for days whose weather nobody knows. */
  readonly weather?: WeatherSlug | null | undefined
}

export const bandOf = ({ scene, date, lat, lon, tz, weather }: DayPlace): BandDay =>
  computeBandDay({ scene, date, lat, lon, tz, weather: weather ?? null })

export const placeKey = ({ scene, date, lat, lon, tz, weather }: DayPlace): string => [scene, date, lat, lon, tz, weather].join('|')

/** One height for every twenty minutes, the last midnight included. */
export const HEIGHTS = 73
const TWENTY_MINUTES = 12e5

/** How high the sun and the moon stand through the day, in degrees. */
export function heightsOf({ date, lat, lon, tz }: DayPlace): readonly [sun: readonly number[], moon: readonly number[]] {
  const midnight = zonedToUtc(date, 0, tz)
  const through = (altitude: (ms: number, lat: number, lon: number) => number): number[] =>
    Array.from({ length: HEIGHTS }, (_, i) => altitude(midnight + i * TWENTY_MINUTES, lat, lon))
  return [through(sunAltitude), through(moonAltitude)]
}

const PHASES = ['新月', '蛾眉月', '上弦月', '盈凸月', '满月', '亏凸月', '下弦月', '残月'] as const

export const moonName = (phase: number): string => PHASES[((Math.round(phase * 8) % 8) + 8) % 8] ?? PHASES[0]

/** One unit, the way one says it. */
const spanOf = (hours: number): string => {
  const minutes = Math.max(1, Math.round(hours * 60))
  return minutes < 60 ? `${minutes} 分钟` : `${Math.round(minutes / 60)} 小时`
}

const CLOSE = 0.15

/** What the sky does at an hour: 离天黑还有 3 小时. `noon` is the height of the sun at midday, for days without a sunrise. */
export function skyAtHour({ rise, set, moonRise, moonSet }: BandDay, hour: number, noon: number): string {
  if (rise === null || set === null) return noon > 0 ? '太阳今天不落下去' : '太阳今天不出来'
  const at = (event: number | null): boolean => event !== null && Math.abs(hour - event) < CLOSE
  if (at(rise)) return '太阳出来了'
  if (at(set)) return '太阳落下去了'
  if (at(moonRise)) return '月亮出来了'
  if (at(moonSet)) return '月亮落下去了'
  if (hour < rise) return `离天亮还有 ${spanOf(rise - hour)}`
  if (hour < set) return `离天黑还有 ${spanOf(set - hour)}`
  return `天黑了 ${spanOf(hour - set)}`
}

export interface DayWords {
  /** 17:22, null on a day without it. */
  readonly rises: string | null
  readonly sets: string | null
  /** 白天 9 小时 46 分，比昨天多 1 分钟 */
  readonly light: string
  /** 下弦月，23:12 升起 */
  readonly moon: string
  /** For a small drawing of the moon: 0 new, .5 full. */
  readonly phase: number
}

/** What stands beside the date, the same on every page. `today` says whether the day before is yesterday. Worth a useMemo: it asks the stars. */
export function dayWords(place: DayPlace, today: boolean): DayWords {
  const skyOn = (offset: number) => computeAstronomy(place.lat, place.lon, place.tz, zonedToUtc(place.date, 12 + offset * 24, place.tz))
  const sky = skyOn(0), { sunrise, sunset, moonrise, moonset, phase } = bandOf(place)
  // the light has its own reckoning of the moon, a minute or two apart: one time is said, and it is the one that is drawn
  const said = sayMoon(sky), time = /升起$/.test(said) ? moonrise : moonset
  return { rises: sunrise, sets: sunset, light: sayDaylight(sky, skyOn(-1), today ? '昨天' : '前一天'), moon: time ? said.replace(/\d\d:\d\d/, time) : said, phase }
}
