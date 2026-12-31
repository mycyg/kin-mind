import { createPrivateKey, sign } from 'node:crypto'
import { isIP } from 'node:net'

export const WEATHER_35_NAMES = [
  '晴', '多云', '阴', '阵雨', '雷阵雨', '雷阵雨伴有冰雹', '小雨', '小到中雨', '中雨', '中到大雨', '大雨', '大到暴雨',
  '暴雨', '暴雨到大暴雨', '大暴雨', '大暴雨到特大暴雨', '特大暴雨', '冻雨', '雨夹雪', '阵雪', '小雪', '小到中雪',
  '中雪', '中到大雪', '大雪', '大到暴雪', '暴雪', '雾', '霾', '浮尘', '扬沙', '沙尘暴', '强沙尘暴', '雨', '雪',
] as const
export type Weather35 = typeof WEATHER_35_NAMES[number]

export const COARSENED_COORD_BRAND = Symbol('weather')
export interface CoarsenedCoord {
  readonly [COARSENED_COORD_BRAND]: true
  readonly lat: number
  readonly lon: number
  readonly qLonLat: string
  readonly qLatLon: string
  readonly cacheGridKey: string
}

export function roundForWeatherApi(lat: number, lon: number): CoarsenedCoord {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    throw new Error('无效的经纬度坐标')
  }
  const rLat = Math.round(lat * 100) / 100
  const rLon = Math.round(lon * 100) / 100
  const gLat = (Math.round(rLat * 20) / 20).toFixed(2)
  const gLon = (Math.round(rLon * 20) / 20).toFixed(2)
  return Object.freeze({
    [COARSENED_COORD_BRAND]: true as const,
    lat: rLat,
    lon: rLon,
    qLonLat: `${rLon.toFixed(2)},${rLat.toFixed(2)}`,
    qLatLon: `${rLat.toFixed(2)}/${rLon.toFixed(2)}`,
    cacheGridKey: `${gLat},${gLon}`,
  })
}
export const quantizeCoordsForWeather = roundForWeatherApi

export interface SavedWeatherConfig {
  provider: 'auto' | 'qweather' | 'open-meteo'
  dailyBudget: number
  qweather?: {
    apiHost: string
    authMode: 'jwt' | 'apikey'
    iss?: string
    kid?: string
    sub?: string
    privateKeyRef?: string
    apiKeyRef?: string
  }
}

export interface WeatherWarning {
  id: string
  typeName: string
  severity: 'minor' | 'moderate' | 'severe' | 'extreme'
  levelLabel: string
  headline: string
  effectiveTime?: string
  expireTime?: string
}

export interface HourlyWeatherPoint {
  fxTime: string
  localHour: number
  tempC: number
  weather35: Weather35
  rawText: string
  popPct: number | null
  precipMm: number
  windSpeedKmh: number
  cloudPct: number
}

export interface QWeatherNow {
  weather35: Weather35
  rawText: string
  icon?: string
  tempC: number
  feelsLikeC: number
  humidityPct?: number
  windDir?: string
  windScale?: string
  windSpeedKmh?: number
  precipMm?: number
  visKm?: number
  cloudPct?: number
  aqi?: number
  aqiCategory?: string
  primaryPollutant?: string
  pm25?: number
  pm10?: number
}

export interface QWeatherFetchResult {
  now: QWeatherNow
  hourly24: HourlyWeatherPoint[]
  warnings: WeatherWarning[]
  stale: boolean
  fetchedAt: string
  alertApiSupported: boolean
  geo?: { city?: string; district?: string; tz?: string }
}

export function validateQWeatherHost(input: string) {
  const host = input.toLowerCase().replace(/^https:\/\//, '')
  if (host.length > 253 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)
      || /(?:^|\.)(?:localhost|local|internal|lan|home|localdomain|home\.arpa|in-addr\.arpa|ip6\.arpa|onion)$/.test(host)
      || /^127\./.test(host) || isIP(new URL('https://' + host).hostname)) {
    throw Error('和风天气服务域名无效')
  }
  return { host, isOfficialQWeatherDomain: /\.(qweatherapi|qweather)\.com$/.test(host) }
}

export interface QWeatherCredentials {
  apiHost: string
  authMode: 'jwt' | 'apikey'
  apiKey?: string
  iss?: string
  kid?: string
  sub?: string
  privateKeyPem?: string
  dailyBudget?: number
}

export function ed25519Key(pem: string) {
  try {
    const key = createPrivateKey(pem)
    if (key.asymmetricKeyType === 'ed25519') return key
  } catch { /* Do not echo OpenSSL diagnostics or key material. */ }
  throw Error('请提供有效的 Ed25519 私钥')
}

export function signQWeatherJwt({ iss, kid, sub, privateKeyPem }: Pick<QWeatherCredentials, 'iss' | 'kid' | 'sub' | 'privateKeyPem'>,
  nowSec = Math.floor(Date.now() / 1000)) {
  if (!kid || !sub || !privateKeyPem) throw Error('JWT 凭据不完整')
  const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url')
  const input = encode({ alg: 'EdDSA', kid }) + '.' + encode({ ...(iss ? { iss } : {}), sub, iat: nowSec - 30, exp: nowSec + 900 })
  return input + '.' + sign(null, Buffer.from(input), ed25519Key(privateKeyPem)).toString('base64url')
}

const icons: Record<number, Weather35> = {
  100: '晴', 150: '晴', 101: '多云', 102: '多云', 103: '多云', 151: '多云', 152: '多云', 153: '多云', 104: '阴',
  300: '阵雨', 350: '阵雨', 301: '阵雨', 351: '阵雨', 302: '雷阵雨', 303: '雷阵雨', 304: '雷阵雨伴有冰雹',
  305: '小雨', 309: '小雨', 314: '小到中雨', 306: '中雨', 315: '中到大雨', 307: '大雨', 316: '大到暴雨',
  310: '暴雨', 317: '暴雨到大暴雨', 311: '大暴雨', 318: '大暴雨到特大暴雨', 312: '特大暴雨', 308: '特大暴雨',
  313: '冻雨', 399: '雨', 404: '雨夹雪', 405: '雨夹雪', 406: '雨夹雪', 456: '雨夹雪', 407: '阵雪', 457: '阵雪',
  400: '小雪', 408: '小到中雪', 401: '中雪', 409: '中到大雪', 402: '大雪', 410: '大到暴雪', 403: '暴雪', 499: '雪',
  500: '雾', 501: '雾', 509: '雾', 510: '雾', 514: '雾', 515: '雾', 502: '霾', 511: '霾', 512: '霾', 513: '霾',
  504: '浮尘', 503: '扬沙', 507: '沙尘暴', 508: '强沙尘暴',
}
type Observation = Record<string, string | number | undefined>
interface V1Weather {
  condition?: { code?: string | number; text?: string }
  temperature?: { value?: number }
  feelsLike?: { value?: number }
  humidity?: number
  cloudCover?: number
  wind?: {
    direction?: { degree?: number; compass?: string }
    speed?: { value?: number; unit?: string }
    scale?: number | string
  }
  precipitation?: { amount?: { value?: number }; probability?: number }
  precipitationProbability?: number
  visibility?: { value?: number; unit?: string }
  forecastTime?: string
}

const compassNames: Record<string, string> = {
  n: '北风', ne: '东北风', e: '东风', se: '东南风', s: '南风', sw: '西南风', w: '西风', nw: '西北风',
}
function percent(value?: number) {
  return value == null ? undefined : Math.round(value <= 1 ? value * 100 : value)
}
function observation(data: V1Weather): Observation {
  const { condition, wind, precipitation, visibility } = data
  const compass = wind?.direction?.compass?.trim()
  const speed = wind?.speed?.value, vis = visibility?.value
  return {
    icon: condition?.code, text: condition?.text, temp: data.temperature?.value, feelsLike: data.feelsLike?.value,
    humidity: percent(data.humidity), cloud: percent(data.cloudCover),
    windDir: compass ? compassNames[compass.toLowerCase()] ?? compass : wind?.direction?.degree,
    windScale: wind?.scale,
    windSpeed: speed != null && (wind?.speed?.unit ?? 'm/s') === 'm/s' ? Math.round(speed * 3.6 * 10) / 10 : speed,
    vis: vis != null && (visibility?.unit ?? 'm') === 'm' ? Math.round((vis / 1000) * 10) / 10 : vis,
    precip: precipitation?.amount?.value, pop: percent(precipitation?.probability ?? data.precipitationProbability),
    fxTime: data.forecastTime,
  }
}

interface Air {
  indexes?: { code: string; aqi: number; category?: string; primaryPollutant?: { name: string } }[]
  pollutants?: { code: string; concentration?: { value: number } }[]
  pm10?: number
  pm25?: number
  pm2p5?: number
  aqi?: number
}
function airInfo(air: Air) {
  const indexes = air.indexes?.filter(i => Number.isFinite(i.aqi)) ?? []
  const index = indexes.find(i => i.code === 'cn-mee') ?? indexes[0]
  const value = (code: string) => air.pollutants?.find(p => p.code === code)?.concentration?.value
  return {
    aqi: index?.aqi ?? air.aqi, aqiCategory: index?.category, primaryPollutant: index?.primaryPollutant?.name,
    pm10: value('pm10') ?? air.pm10, pm25: value('pm2p5') ?? air.pm2p5 ?? air.pm25,
  }
}

export function isActiveWarning(w: WeatherWarning, time: number) {
  return (!w.effectiveTime || Date.parse(w.effectiveTime) <= time) && (!w.expireTime || time <= Date.parse(w.expireTime))
}

export function dedupeWarnings(warnings: WeatherWarning[], time?: number): WeatherWarning[] {
  const rank = (w: WeatherWarning) => severities.indexOf(w.severity)
  const exp = (w: WeatherWarning) => (w.expireTime && Number.isFinite(Date.parse(w.expireTime)) ? Date.parse(w.expireTime) : 0)
  const best = new Map<string, WeatherWarning>()
  for (const w of warnings) {
    const active = time === undefined ? true : isActiveWarning(w, time)
    const base = w.typeName.trim() || w.headline.trim() || w.id
    const key = (time === undefined ? '' : active ? 'a:' : 'i:') + base
    const prev = best.get(key)
    if (!prev || rank(w) > rank(prev) || (rank(w) === rank(prev) && exp(w) > exp(prev))) {
      best.set(key, w)
    }
  }
  return [...best.values()].sort((a, b) => rank(b) - rank(a))
}

export function mapQWeatherToWeather35(now: Observation, air: Air = {}, warnings: WeatherWarning[] = [], time = Date.now()): Weather35 {
  const icon = Number(now.icon), precip = Number(now.precip), cloud = Number(now.cloud)
  const vis = Number(now.vis), humidity = Number(now.humidity), wind = Number(now.windSpeed)
  let state = icons[icon] ?? WEATHER_35_NAMES.find(name => name === now.text) ?? (cloud >= 85 ? '阴' : cloud >= 35 ? '多云' : '晴')
  if ((icon === 301 || icon === 351) && precip >= 8) state = '大雨'
  if (['晴', '多云', '阴'].includes(state)) {
    const { pm10 = 0, pm25 = 0, aqi = 0 } = airInfo(air)
    if (pm10 >= 150 && pm10 / Math.max(pm25, 1) >= 2.2) {
      state = pm10 >= 600 && vis <= .5 && wind >= 38 ? '强沙尘暴'
        : pm10 >= 420 && vis <= 1 && wind >= 28 ? '沙尘暴' : pm10 >= 250 && wind >= 18 ? '扬沙' : '浮尘'
    } else if (vis <= 1 && humidity >= 90) state = '雾'
    else if ((aqi >= 150 || pm25 >= 115) && humidity < 85 && vis < 10) state = '霾'
  }
  for (const w of warnings) {
    if (!isActiveWarning(w, time)) continue
    const red = w.levelLabel === '红色' || w.severity === 'extreme'
    const high = red || w.levelLabel === '橙色' || w.severity === 'severe'
    if (state === '雷阵雨' && w.typeName.includes('冰雹')) return '雷阵雨伴有冰雹'
    if (high && (state === '扬沙' || state === '沙尘暴') && w.typeName.includes('沙尘暴') && vis <= .5) return '强沙尘暴'
    if (high && (state === '雾' || state === '阴') && w.typeName.includes('大雾') && vis <= 1.5) return '雾'
    if (high && ['晴', '多云', '阴'].includes(state) && w.typeName.includes('霾')) return '霾'
    if (red && (state === '暴雨' || state === '大暴雨') && w.typeName.includes('暴雨') && precip >= 50) return '特大暴雨'
  }
  return state
}

interface Alert {
  id: string
  eventType?: { name: string }
  typeName?: string
  severity?: string
  color?: { code: string }
  severityColor?: string
  level?: string
  headline?: string
  title?: string
  effectiveTime?: string
  expireTime?: string
  startTime?: string
  endTime?: string
}
export const severities = ['minor', 'moderate', 'severe', 'extreme'] as const
function warning(w: Alert): WeatherWarning {
  const color = (w.color?.code || w.severityColor || w.level || '').toLowerCase()
  const labels = ['蓝色', '黄色', '橙色', '红色']
  const rank = Math.max(0, labels.indexOf(color), ['blue', 'yellow', 'orange', 'red'].indexOf(color),
    severities.findIndex(s => s === w.severity?.toLowerCase()))
  return {
    id: w.id, typeName: w.eventType?.name ?? w.typeName ?? '', severity: severities[rank], levelLabel: labels[rank],
    headline: w.headline ?? w.title ?? '', effectiveTime: w.effectiveTime || w.startTime, expireTime: w.expireTime || w.endTime,
  }
}

export interface WeatherDeps { fetch?: typeof fetch; now?: () => number; usage?: WeatherUsage }
export class WeatherUsage {
  private day = ''
  qweatherCalls = 0
  openMeteoCalls = 0
  resetDay(time: number) {
    const day = new Date(time).toISOString().slice(0, 10)
    if (day !== this.day) {
      this.day = day
      this.qweatherCalls = this.openMeteoCalls = 0
    }
  }
}

interface Entry<T> { value: T; at: number; stale: boolean }
export class WeatherCache {
  private failures = new Map<string, { until: number; count: number; error: unknown }>()
  clearFailures() { this.failures.clear() }
  private rows = new Map<string, Entry<unknown>>()
  private pending = new Map<string, Promise<Entry<unknown>>>()
  async read<T>(coord: CoarsenedCoord, name: string, minutes: number, time: number, force: boolean, load: () => Promise<T>): Promise<Entry<T>> {
    const key = coord.cacheGridKey + '/' + name
    const old = this.rows.get(key) as Entry<T> | undefined
    if (old && !force && time - old.at < minutes * 60_000) return old
    const pending = this.pending.get(key)
    if (pending) return pending as Promise<Entry<T>>
    // A provider error follows the endpoint even when the phone changes grid.
    const failed = this.failures.get(name)
    if (failed && time < failed.until) {
      if (old && time - old.at <= 3 * 3600_000) return { ...old, stale: true }
      throw failed.error
    }
    const request = load().then(value => {
      this.failures.delete(name)
      const row = { value, at: time, stale: false }
      this.rows.set(key, row)
      return row
    }).catch(error => {
      if (!(error instanceof WeatherError) || [401, 403, 404].includes(error.status)) {
        const count = failed?.count ?? 0
        this.failures.set(name, { count: count + 1, until: time + [5, 15, 60][Math.min(count, 2)] * 60_000, error })
      }
      if (old && time - old.at <= 3 * 3600_000) return { ...old, stale: true }
      throw error
    }).finally(() => this.pending.delete(key))
    this.pending.set(key, request)
    return request
  }
}

class WeatherError extends Error {
  constructor(readonly status: number) { super('和风天气请求失败 (' + status + ')') }
}
function canUseLegacy(error: unknown) {
  return error instanceof WeatherError && (error.status === 403 || error.status === 404)
}
const numberOf = (v: unknown) => v !== '' && v != null && Number.isFinite(Number(v)) ? Number(v) : undefined

export class QWeatherClient {
  private cache = new WeatherCache()
  private token?: { jwt: string; until: number }
  private retryAt = 0
  private failures = 0
  private readonly clock: () => number
  private readonly usage: WeatherUsage
  private readonly host: string
  constructor(private config: QWeatherCredentials, private deps: WeatherDeps = {}) {
    this.host = validateQWeatherHost(config.apiHost).host
    this.clock = deps.now ?? Date.now
    this.usage = deps.usage ?? new WeatherUsage()
  }

  clearFailures() {
    this.retryAt = this.failures = 0
    this.cache.clearFailures()
  }

  invalidate() {
    this.clearFailures()
    this.cache = new WeatherCache()
    this.token = undefined
  }

  private headers(time: number): Record<string, string> {
    if (this.config.authMode === 'apikey') {
      if (!this.config.apiKey) throw Error('未配置和风天气密钥')
      return { 'X-QW-Api-Key': this.config.apiKey }
    }
    if (!this.token || time >= this.token.until) {
      this.token = { jwt: signQWeatherJwt(this.config, Math.floor(time / 1000)), until: time + 600_000 }
    }
    return { Authorization: 'Bearer ' + this.token.jwt }
  }

  private async get<T>(path: string): Promise<T> {
    const time = this.clock()
    this.usage.resetDay(time)
    if (time < this.retryAt) throw new WeatherError(429)
    if (this.usage.qweatherCalls >= Math.min(2000, Math.max(50, this.config.dailyBudget ?? 500))) throw Error('今日和风天气请求已达上限')
    const headers = this.headers(time)
    this.usage.qweatherCalls++
    const res = await (this.deps.fetch ?? fetch)('https://' + this.host + path, {
      headers, signal: AbortSignal.timeout(6000), redirect: 'error',
    })
    const body = res.ok && res.status !== 204 ? await res.json() : null
    const status = res.ok ? Number(body?.code ?? res.status) : res.status
    if (status === 204 && path.startsWith('/v7/warning/now')) return { warning: [] } as T
    if (status === 429 && this.retryAt <= time) {
      this.retryAt = this.clock() + [5, 15, 60][Math.min(2, this.failures++)] * 60_000
    }
    if (status !== 200 || !body) throw new WeatherError(status)
    return body
  }

  private async current(coord: CoarsenedCoord, query: string) {
    try {
      const data = await this.get<V1Weather>('/weather/v1/current/' + coord.qLatLon + '?lang=zh&localTime=true')
      if (!Number.isFinite(data.temperature?.value)) throw Error('天气实况缺少温度')
      return observation(data)
    } catch (error) {
      if (!canUseLegacy(error)) throw error
      const { now } = await this.get<{ now: Observation }>('/v7/weather/now' + query)
      if (numberOf(now?.temp) === undefined) throw Error('天气实况缺少温度')
      return now
    }
  }

  private async hourly(coord: CoarsenedCoord, query: string) {
    try {
      const data = await this.get<{ hours: V1Weather[] }>('/weather/v1/hourly/' + coord.qLatLon + '?hours=24&lang=zh&localTime=true')
      return data.hours.slice(0, 24).map(observation)
    } catch (error) {
      if (!canUseLegacy(error)) throw error
      const data = await this.get<{ hourly: Observation[] }>('/v7/weather/24h' + query)
      return (data.hourly ?? []).slice(0, 24)
    }
  }

  private async alerts(coord: CoarsenedCoord) {
    try {
      const data = await this.get<{ alerts?: Alert[] }>('/weatheralert/v1/current/' + coord.qLatLon + '?lang=zh&localTime=true')
      return { warnings: (data.alerts ?? []).map(warning), alertApiSupported: true }
    } catch (error) {
      if (!canUseLegacy(error)) throw error
      const data = await this.get<{ warning?: Alert[] }>('/v7/warning/now?location=' + coord.qLonLat + '&lang=zh')
      return { warnings: (data.warning ?? []).map(warning), alertApiSupported: false }
    }
  }

  async fetch(coord: CoarsenedCoord, opts: { forceRefresh?: boolean; probe?: boolean } = {}): Promise<QWeatherFetchResult> {
    if (!coord[COARSENED_COORD_BRAND]) throw Error('天气请求需要粗化坐标')
    if (opts.forceRefresh || opts.probe) this.clearFailures()
    const time = this.clock(), query = '?location=' + coord.qLonLat + '&lang=zh'
    const read = <T>(key: string, ttl: number, load: () => Promise<T>) =>
      opts.probe ? load().then(value => ({ value, at: time, stale: false }))
        : this.cache.read(coord, key, ttl, time, !!opts.forceRefresh, load)
    const current = await read('now', 30, () => this.current(coord, query))
    const [alert, hourly, air, geo] = await Promise.all([
      read('alerts', 30, () => this.alerts(coord)),
      opts.probe ? null : read('hourly', 60, () => this.hourly(coord, query)),
      opts.probe ? null : read('air', 60, () => this.get<Air>('/airquality/v1/current/' + coord.qLatLon + '?lang=zh')),
      opts.probe ? null : read('geo', 1440, () => this.get<{ location: { name: string; adm2: string; tz: string }[] }>('/geo/v2/city/lookup' + query)),
    ])
    if (this.retryAt <= time) this.failures = 0
    const obs = current.value, area = geo?.value.location?.[0]
    const { warnings: rawWarnings, alertApiSupported } = alert.value
    const warnings = dedupeWarnings(rawWarnings, time)
    const weather35 = mapQWeatherToWeather35(obs, air?.value, warnings, time)
    return {
      stale: [current, alert, hourly, air, geo].some(row => row?.stale), fetchedAt: new Date(current.at).toISOString(),
      warnings, alertApiSupported, geo: area && { city: area.adm2 || area.name, district: area.name, tz: area.tz },
      now: {
        weather35, rawText: String(obs.text || weather35), icon: String(obs.icon ?? ''),
        tempC: Number(obs.temp), feelsLikeC: numberOf(obs.feelsLike) ?? Number(obs.temp),
        humidityPct: numberOf(obs.humidity), windDir: String(obs.windDir ?? ''), windScale: String(obs.windScale ?? ''),
        windSpeedKmh: numberOf(obs.windSpeed), precipMm: numberOf(obs.precip), visKm: numberOf(obs.vis),
        cloudPct: numberOf(obs.cloud), ...airInfo(air?.value ?? {}),
      },
      hourly24: (hourly?.value ?? []).map(p => ({
        fxTime: String(p.fxTime), localHour: Number(String(p.fxTime).slice(11, 13)), tempC: Number(p.temp),
        weather35: mapQWeatherToWeather35(p), rawText: String(p.text ?? ''), popPct: numberOf(p.pop) ?? null,
        precipMm: Number(p.precip ?? 0), windSpeedKmh: Number(p.windSpeed ?? 0), cloudPct: Number(p.cloud ?? 0),
      })),
    }
  }
}
