const WEATHER_35_NAMES = [
  '晴', '多云', '阴', '阵雨', '雷阵雨', '雷阵雨伴有冰雹', '小雨', '小到中雨', '中雨', '中到大雨', '大雨', '大到暴雨',
  '暴雨', '暴雨到大暴雨', '大暴雨', '大暴雨到特大暴雨', '特大暴雨', '冻雨', '雨夹雪', '阵雪', '小雪', '小到中雪',
  '中雪', '中到大雪', '大雪', '大到暴雪', '暴雪', '雾', '霾', '浮尘', '扬沙', '沙尘暴', '强沙尘暴', '雨', '雪',
] as const
import { human } from './guard.js'
import { sayDay, sayHour, sayTime, sayWhen, type At, type Zone } from './time.js'

/** A tone is the data-s of a dot: warn waits for you, live is under way, off is at rest. */
export type Tone = 'info' | 'ok' | 'live' | 'warn' | 'bad' | 'off'

const known35: ReadonlySet<string> = new Set(WEATHER_35_NAMES)

export function sayDegrees(celsius: number | null | undefined): string {
  if (celsius == null || !Number.isFinite(celsius)) return ''
  const whole = Math.round(celsius)
  return `${whole < 0 ? '−' : ''}${Math.abs(whole)}°`
}

interface Sky { weather35?: string | null; rawText?: string | null; tempC?: number | null }
/** 小雨 17°, for now or for an hour of the day. */
export function saySky(sky: Sky | null | undefined): string {
  if (!sky) return ''
  const weather = known35.has(sky.weather35 ?? '') ? sky.weather35 : human(sky.rawText)
  return [weather, sayDegrees(sky.tempC)].filter(Boolean).join(' ')
}

interface Somewhere { city?: string; district?: string; label?: string }
/** 东京. The town, or the first name in the label; coordinates are not a name. */
export function placeName(place: Somewhere | null | undefined): string {
  const names = [place?.city, place?.district, place?.label?.split(/[·,，/|]/)[0]]
  return names.map((name) => name?.trim() ?? '').find((name) => /\p{L}/u.test(name)) ?? ''
}

/** 东京 · 晴 8° */
export function sayPlace(ambient: { location?: Somewhere | null; now?: Sky | null } | null | undefined): string {
  return [placeName(ambient?.location), saySky(ambient?.now)].filter(Boolean).join(' · ')
}

/** Today's sky as the backend sends it, or as the client's own astronomy works it out for another day. */
export interface SkyDay {
  twilight?: { daylightMinutes?: number | null; polarState?: string | null } | null
  daylightMinutes?: number | null
  polarState?: string | null
  moonPhaseName?: string | null
  moon?: { phaseName?: string | null } | object | null
  moonrise?: string | null
  moonset?: string | null
  moonriseHm?: string | null
  moonsetHm?: string | null
  moonVisibleTonight?: boolean
}

const DAY_MINUTES = 1440
const lightOf = (sky: SkyDay | null | undefined) => {
  const minutes = sky?.twilight?.daylightMinutes ?? sky?.daylightMinutes
  return minutes != null && Number.isFinite(minutes) ? minutes : null
}

/** 白天 9 小时 46 分，比昨天多 1 分钟. The one place where two units are right. For another day than today, than is 前一天. */
export function sayDaylight(sky: SkyDay | null | undefined, yesterday?: SkyDay | null, than = '昨天'): string {
  const light = lightOf(sky)
  const polar = (sky?.twilight?.polarState ?? sky?.polarState ?? '').replace('_', '-')
  if (polar === 'polar-day' || light !== null && light >= DAY_MINUTES) return '太阳整天都不落'
  if (polar === 'polar-night' || light === 0) return '太阳整天都不出来'
  if (light === null) return ''
  const minutes = Math.round(light), hours = Math.floor(minutes / 60), rest = minutes % 60
  const long = hours ? `${hours} 小时${rest ? ` ${rest} 分` : ''}` : `${rest} 分钟`
  const before = lightOf(yesterday)
  if (before === null) return `白天 ${long}`
  const more = Math.round(light - before)
  return `白天 ${long}，${more ? `比${than}${more > 0 ? '多' : '少'} ${Math.abs(more)} 分钟` : `和${than}一样长`}`
}

const PHASES: Readonly<Record<string, string>> = {
  new: '新月', waxing_crescent: '蛾眉月', first_quarter: '上弦月', waxing_gibbous: '盈凸月',
  full: '满月', waning_gibbous: '亏凸月', last_quarter: '下弦月', waning_crescent: '残月',
}
const PHASE_NAMES = Object.values(PHASES)

/** 下弦月，23:12 升起 */
export function sayMoon(sky: SkyDay | null | undefined): string {
  if (!sky) return ''
  const slug = sky.moon && 'phaseName' in sky.moon ? sky.moon.phaseName : undefined
  const phase = PHASE_NAMES.find((name) => name === sky.moonPhaseName) ?? PHASES[slug ?? ''] ?? ''
  const rises = sayTime(sky.moonrise ?? sky.moonriseHm), sets = sayTime(sky.moonset ?? sky.moonsetHm)
  const then = phase === '新月' || sky.moonVisibleTonight === false ? '今晚看不见'
    : rises ? `${rises} 升起` : sets ? `${sets} 落下` : ''
  return phase ? [phase, then].filter(Boolean).join('，') : then && `月亮${then.startsWith('今晚') ? '' : ' '}${then}`
}

interface Warning { typeName?: string; severity?: string; levelLabel?: string; headline?: string; expireTime?: string }

const DANGERS: readonly (readonly [RegExp, string])[] = [
  [/台风/, '台风要来了，尽量待在屋里'], [/冰雹/, '可能下冰雹，别停在外面'], [/雷/, '会打雷，别待在空旷的地方'], [/暴雨/, '雨会很大，少出门'],
  [/暴雪/, '雪会很大，路上当心'], [/寒潮|降温/, '要降温了，多穿一点'], [/结冰/, '路上会结冰，走慢一点'], [/低温|霜冻|冰冻|寒冷/, '夜里会很冷，注意保暖'],
  [/高温/, '会很热，多喝点水'], [/雾/, '雾很大，路上慢一点'], [/霾/, '空气不太好，少开窗'], [/沙尘/, '有沙尘，关好窗'],
  [/火险|火灾/, '天干，小心火'], [/洪/, '可能涨水，离河边远一点'], [/地质|滑坡|泥石流/, '山边不太安全，绕开走'], [/风/, '风会很大，出门当心'],
]
const TONES: Readonly<Record<string, Tone>> = { minor: 'info', moderate: 'warn', severe: 'bad', extreme: 'bad' }
const TONES_BY_COLOUR: Readonly<Record<string, Tone>> = { 蓝: 'info', 黄: 'warn', 橙: 'bad', 红: 'bad' }

const BULLETIN = /^.*?(?:发布|更新|变更为?|升级为?|继续发布).*?预警(?:信号)?(?:\s*[[［【(（][^\]］】)）]*[\]］】)）])?\s*[:：,，。]?\s*/
const LEVEL = /(?:蓝|黄|橙|红)色(?:预警)?(?:信号)?|[ⅠⅡⅢⅣ]\s*级|\bI[IV]{0,2}\s*级|预警(?:信号)?/g
const NO_NEWS = /^(?:受.*影响|目前|预计|请.*(?:防范|准备|关注).*|.*(?:注意|做好).*(?:防范|防御|准备).*)$/
const LONG_ENOUGH = 26

/** The sentence of a warning without its bureaucracy or its level; the tone carries the level. */
export function sayWarning(warning: Warning | null | undefined, now?: At, zone?: Zone): { text: string; tone: Tone; until: string } | null {
  if (!warning) return null
  const type = human(warning.typeName).replace(LEVEL, '').trim()
  const parts = human((warning.headline ?? '').replace(BULLETIN, ''), now, zone).replace(LEVEL, '').split(/[，,。；;！!]/)
    .map((part) => part.trim().replace(/^预计/, '')).filter((part) => part.length > 3 && !NO_NEWS.test(part))
  let text = parts[0] ?? ''
  for (const part of parts.slice(1)) {
    if (text.length + part.length >= LONG_ENOUGH) break
    text += '，' + part
  }
  if (!text) text = DANGERS.find(([danger]) => danger.test(type))?.[1] ?? (type ? `可能有${type}，多留意` : '天气要变，多留意')
  const until = sayWhen(warning.expireTime, now, zone)
  return {
    text,
    tone: TONES[warning.severity ?? ''] ?? TONES_BY_COLOUR[warning.levelLabel?.[0] ?? ''] ?? 'warn',
    until: until && `到${until}`,
  }
}

/** 停在东京 18:30 的大雪天: what the settings hold still, for the corner. '' when nothing is held. */
export function sayHeld(held: { place?: string | null; hour?: number | null; weather?: string | null } | null | undefined): string {
  const place = held?.place?.trim() ?? '', hour = sayHour(held?.hour)
  const weather = known35.has(held?.weather ?? '') ? `${held?.weather}天` : ''
  const spot = `${place}${hour && ' ' + hour}`
  return spot || weather ? `停在${spot}${spot && weather && (hour ? ' 的' : '的')}${weather}` : ''
}

interface Hour extends Sky { fxTime?: string; localHour?: number; popPct?: number | null; windSpeedKmh?: number | null }
/** Where the next stronger wind begins, in km/h: 1 级风, 2 级风 and so on. */
const WINDS = [1, 6, 12, 20, 29, 39, 50, 62, 75, 89, 103, 118]
/** 40% 会下，3 级风: what an hour has besides its sky. A chance nobody would take an umbrella for is not mentioned. */
export function rainAndWind({ popPct, windSpeedKmh }: Hour): string {
  const chance = Math.round(popPct ?? 0), wind = WINDS.filter((from) => (windSpeedKmh ?? 0) >= from).length
  return [chance >= 20 && `${chance}% 会下`, wind > 0 && `${wind} 级风`].filter(Boolean).join('，')
}
const isWet = (hour: Hour) => /[雨雪雹]/.test(hour.weather35 ?? '') || (hour.popPct ?? 0) >= 60

/** 18 点前后可能下雨: the next change worth knowing within the coming hours, '' when the sky stays as it is. */
export function sayNextRain(hours: readonly Hour[] | null | undefined, now?: At, zone?: Zone): string {
  const [first, ...later] = hours ?? []
  if (!first || isWet(first)) return ''
  const next = later.slice(0, 15).find(isWet)
  const day = sayDay(next?.fxTime, now, zone), clock = sayTime(next?.fxTime, zone)
  if (!next || !clock) return ''
  return `${day === '今天' ? '' : day} ${Number(clock.slice(0, 2))} 点前后可能下${/雪/.test(next.weather35 ?? '') ? '雪' : '雨'}`.trim()
}

interface DayOfHours {
  hourlyWeather?: readonly Hour[] | null
  snapshots?: readonly { localHour?: number; feeling?: string | null }[] | null
}
/** The one that stands nearest to an hour of the day, if it is no further away than that. */
function nearest<T extends { localHour?: number }>(all: readonly T[] | null | undefined, hour: number, within: number): T | undefined {
  const away = (one: T) => Math.abs((one.localHour ?? Infinity) - hour)
  const [first] = [...all ?? []].sort((a, b) => away(a) - away(b))
  return first && away(first) <= within ? first : undefined
}
/** 多云 17°，专注投入: the weather at an hour of a day and how she felt then. Past nowHour nobody has felt anything yet. */
export function hourSays(day: DayOfHours | null | undefined, hour: number, nowHour = 24): string {
  const felt = hour <= nowHour ? human(nearest(day?.snapshots, hour, 1.5)?.feeling) : ''
  return [saySky(nearest(day?.hourlyWeather, hour, 0.75)), felt].filter(Boolean).join('，')
}
