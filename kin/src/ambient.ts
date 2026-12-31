import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { appearanceStore, locationSource, type AppearanceConfig } from './appearance.js'
import { computeAstronomy, type AstronomySnapshot } from './astronomy.js'
import { CredentialStore, credentialGate, readCredentialConfig, savedCredentialRef } from './credential-store.js'
import { BadRequestError, type Host } from './index.js'
import { OpenMeteoClient } from './weather-openmeteo.js'
import {
  dedupeWarnings, ed25519Key, isActiveWarning, QWeatherClient, roundForWeatherApi, validateQWeatherHost, WeatherUsage,
  type HourlyWeatherPoint, type QWeatherCredentials, type QWeatherFetchResult, type QWeatherNow, type SavedWeatherConfig, type WeatherWarning,
} from './weather-qweather.js'

export { roundForWeatherApi, quantizeCoordsForWeather, type CoarsenedCoord, type Weather35, type SavedWeatherConfig,
  type WeatherWarning, type HourlyWeatherPoint, type QWeatherNow } from './weather-qweather.js'

declare module '@deepseek-ai/cordis' {
  interface Context { kinAmbient: AmbientService }
}

export interface AmbientDeps { fetch?: typeof fetch; now?: () => number; credentialMemory?: Map<string, string> }

export interface AmbientLocation {
  source: 'phone-bridge' | 'manual'
  precisionMode: 'coarse' | 'fine'
  lat: number
  lon: number
  tz: string
  city?: string
  district?: string
  street?: string
  poi?: string
  label: string
  accuracyM?: number
  updatedAt: string
  ageSec: number
  stale: boolean
}

export interface AmbientSnapshot {
  locationSource: AppearanceConfig['locationSource']
  ok: boolean
  source: 'qweather' | 'open-meteo' | 'fallback'
  stale: boolean
  fetchedAt: string
  bucketedAt: string
  location: AmbientLocation | null
  observedHourly?: Observation[]
  hourly24: HourlyWeatherPoint[]
  warnings: WeatherWarning[]
  now: QWeatherNow | null
  astronomy: AstronomySnapshot | null
  promptSummary: string
}

export function coarseAmbient(snapshot: AmbientSnapshot, time = Date.now()) {
  const { location, now, warnings } = snapshot
  const activeWarnings = dedupeWarnings(warnings.filter(w => isActiveWarning(w, time)))
    .map(w => w.typeName + w.levelLabel + '预警')
  return [location?.city, now && (now.weather35 + ' ' + bucket(now.tempC) + '°C'), ...activeWarnings]
    .filter(Boolean).join('；')
}

type Observation = Pick<HourlyWeatherPoint, 'fxTime' | 'localHour' | 'tempC' | 'weather35' | 'rawText'> & { observed: true }
export function timelineWeather(snapshot?: AmbientSnapshot, date?: string) {
  if (!snapshot) return []
  const history = snapshot.observedHourly ?? []
  const hours = new Map<string, Observation | HourlyWeatherPoint>()
  for (const p of [...snapshot.hourly24, ...history]) {
    if (date && !p.fxTime.startsWith(date)) continue
    hours.set(p.fxTime.slice(0, 13), p)
  }
  return [...hours.values()].sort((a, b) => a.fxTime.localeCompare(b.fxTime))
}

export interface AmbientService {
  snapshot(opts?: { forceRefresh?: boolean }): Promise<AmbientSnapshot>
  cachedPrompt(scope: string, coarse: boolean): { weather: string; astronomy: string }
  promptLine(scopeKey?: string): Promise<string>
  backgroundItem(): Promise<{ bridge: 'ambient'; label: '位置天色与预报'; text: string; fetched_at: string } | null>
  invalidate(): void
}

export async function ambientExternalSnapshot(ctx: Host['ctx'], coarse = false) {
  const [bridge, item] = await Promise.all([
    Promise.resolve().then(() => ctx.get?.('kinMcpBridges')?.backgroundSnapshot?.(coarse) ?? null).catch(() => null),
    Promise.resolve().then(async () => {
      const weather = ctx.get?.('kinAmbient')
      if (!coarse) return weather?.backgroundItem?.() ?? null
      const snap = await weather?.snapshot?.()
      const text = snap && coarseAmbient(snap)
      return snap && text ? { bridge: 'ambient', label: '城市与天气', text, fetched_at: snap.bucketedAt } : null
    }).catch(() => null),
  ])
  if (!bridge && !item) return null
  const rest = bridge?.items?.slice(0, item ? 9 : 10) ?? []
  return {
    captured_at: bridge?.captured_at ?? item!.fetched_at,
    items: item ? [item, ...rest] : rest,
    ...(bridge?.changes?.length ? { changes: bridge.changes } : {}),
  }
}

const phoneFix = z.object({
  ok: z.literal(true), lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180),
  precision_mode: z.enum(['coarse', 'fine']), tz: z.string().nullish(), city: z.string().nullish(), district: z.string().nullish(),
  street: z.string().nullish(), poi: z.string().nullish(), accuracy_m: z.number().nullish(),
  updated_at: z.string().nullish(), age_sec: z.number().nullish(), stale: z.boolean().optional(),
})
function label(location: Partial<AmbientLocation>) {
  const street = location.street && location.poi?.includes(location.street) ? undefined : location.street
  return [...new Set([location.city, location.district, street, location.poi].filter(Boolean))].join('')
}
async function locate(host: Host, time: number, appearance = appearanceStore(host).load()): Promise<AmbientLocation | null> {
  const bridges = host.ctx.get('kinMcpBridges')
  let staleFix: AmbientLocation | null = null
  if (appearance.locationSource !== 'manual' && bridges?.callReadOnlyTool) {
    try {
      const tool = 'phone_location'
      const listed = await bridges.listReadOnlyBridges?.()
      const ids = listed?.filter(b => b.tools?.some(t => t.name === tool) || b.backgroundCalls?.some(c => c.tool === tool))
        ?? bridges.listConfigs().filter(b => b.enabled && (b.allowTools?.includes(tool) || b.background?.calls.some(c => c.tool === tool)))
      for (const { id } of ids) {
        if (bridges.isActive?.(id) === false) continue
        const result = await bridges.callReadOnlyTool(id, tool, {})
        if (!result.ok) continue
        const parsed = phoneFix.safeParse(typeof result.text === 'string' ? JSON.parse(result.text) : result)
        if (!parsed.success) continue
        const p = parsed.data
        const updated = Date.parse(p.updated_at ?? '')
        const ageSec = Math.max(0, p.age_sec ?? (Number.isFinite(updated) ? Math.floor((time - updated) / 1000) : 0))
        const address = {
          city: p.city ?? undefined, district: p.district ?? undefined,
          ...(p.precision_mode === 'fine' ? { street: p.street ?? undefined, poi: p.poi ?? undefined } : {}),
        }
        const fix: AmbientLocation = {
          source: 'phone-bridge', precisionMode: p.precision_mode, lat: p.lat, lon: p.lon, tz: p.tz ?? '',
          ...address, label: label(address), accuracyM: p.accuracy_m ?? undefined,
          updatedAt: p.updated_at || new Date(time - ageSec * 1000).toISOString(), ageSec, stale: !!p.stale || ageSec > 10800,
        }
        if (!fix.stale) return fix
        staleFix = fix
      }
    } catch { host.log('手机位置读取失败。') }
  }
  const manual = appearance.livingGlass?.manualLocation
  if (appearance.locationSource === 'phone' || !manual) return staleFix
  return {
    ...manual, source: 'manual', precisionMode: 'coarse', label: label(manual),
    updatedAt: new Date(time).toISOString(), ageSec: 0, stale: false,
  }
}

const bucket = (temp: number) => Math.round(temp / 2) * 2
function forecast(points: HourlyWeatherPoint[], date: string, state: string) {
  if (!points.length) return ''
  const temps = points.map(p => p.tempC)
  const low = bucket(Math.min(...temps)), high = bucket(Math.max(...temps))
  const range = ' ' + (low === high ? low : low + '–' + high) + '°C'
  const turn = ['晴', '多云', '阴'].includes(state) && points.find(p =>
    /雨|雪|沙|尘/.test(p.weather35) && ((p.popPct ?? 0) >= 40 || p.precipMm >= .5 || /沙|尘/.test(p.weather35)))
  if (!turn) {
    const counts = new Map<string, number>()
    for (const p of points) counts.set(p.weather35, (counts.get(p.weather35) ?? 0) + 1)
    return '以' + [...counts].sort((a, b) => b[1] - a[1])[0][0] + '为主' + range
  }
  const h = turn.localHour
  const period = h < 5 ? '凌晨' : h < 12 && turn.fxTime.slice(0, 10) > date ? '明早'
    : h < 9 ? '早间' : h < 12 ? '上午' : h < 17 ? '午后' : h < 20 ? '傍晚' : '夜间'
  return period + '转' + turn.weather35 + range
}

interface Anchor { key: string; temp: number; feels: number; day: string; sky: string }
function summary(snap: AmbientSnapshot, anchors: Map<string, Anchor>, scope: string, time: number) {
  const { now, location, astronomy: sky } = snap
  if (!location || !sky) return { weather: '', astronomy: '' }
  const warnings = dedupeWarnings(snap.warnings.filter(w => isActiveWarning(w, time)))
    .slice(0, 2).map(w => w.typeName + w.levelLabel + '预警').join('、')
  const key = [location.city, location.district, sky.dateLocal, now?.weather35, warnings].join('|')
  const old = anchors.get(scope)
  const stable = (value: number, last: number) => old?.key === key && Math.abs(value - last) < 3 ? last : value
  const temp = stable(now?.tempC ?? 0, old?.temp ?? 0)
  const feels = stable(now?.feelsLikeC ?? temp, old?.feels ?? 0)
  const { sunrise, sunset, polarState } = sky.twilight
  const sun = polarState === 'polar-day' ? '极昼' : polarState === 'polar-night' ? '极夜'
    : [sunrise && '今日日出 ' + sunrise, sunset && '日落 ' + sunset].filter(Boolean).join(' · ')
  const day = sky.dateLocal + '|' + sky.tz + '|' + location.city + '|' + location.district
  const daily = old?.day === day ? old.sky : sun + '；' + sky.moonPhaseName + ' ' + sky.moonIlluminationPct5 + '%' + (sky.moonVisibleTonight ? '（今晚可见）' : '')
  anchors.set(scope, { key, temp, feels, day, sky: daily })
  const weather = now && now.weather35 + ' ' + bucket(temp) + '°C' + (Math.abs(feels - temp) >= 3 ? '，体感 ' + bucket(feels) + '°C' : '')
  return { astronomy: daily, weather: [location.label, weather, now && forecast(snap.hourly24, sky.dateLocal, now.weather35), warnings && '预警：' + warnings]
    .filter(Boolean).join('；') }
}
function staleLabel(snap: AmbientSnapshot) {
  return snap.location?.stale ? '（位置已超3小时未更新）' : ''
}

const settings = {
  provider: z.enum(['auto', 'qweather', 'open-meteo']), dailyBudget: z.number().int().min(50).max(2000),
}
const publicFields = {
  apiHost: z.string().trim(), authMode: z.enum(['jwt', 'apikey']),
  iss: z.string().trim().optional(), kid: z.string().trim().optional(), sub: z.string().trim().optional(),
}
const saved = z.strictObject({
  ...settings, qweather: z.strictObject({
    ...publicFields, apiKeyRef: z.string().transform(savedCredentialRef).optional(),
    privateKeyRef: z.string().transform(savedCredentialRef).optional(),
  }).optional(),
})
const patchSchema = z.strictObject({
  ...settings, qweather: z.strictObject({
    ...publicFields, apiKey: z.string().trim(), privateKeyPem: z.string().trim(), clearSecret: z.boolean(),
  }).partial().nullable(),
}).partial()
type Patch = z.infer<typeof patchSchema>

export function registerAmbientService(host: Host, deps: AmbientDeps = {}): AmbientService {
  const clock = deps.now ?? Date.now
  const path = join(host.config.dataDir, 'weather.json')
  const store = new CredentialStore(host.ctx, deps.credentialMemory, host.log)
  let config: SavedWeatherConfig = { provider: 'auto', dailyBudget: 500 }
  const refs = (c: SavedWeatherConfig) => [{ id: 'weather', urlRef: c.qweather?.apiKeyRef, headersRef: c.qweather?.privateKeyRef }]
  const gate = credentialGate(async () => {
    config = readCredentialConfig(path, config, raw => saved.parse(raw))
    await store.cleanupBridges(path, refs(config))
  })
  void gate.ready().catch(() => host.log('天气配置读取失败。'))
  const usage = new WeatherUsage()
  const clients = { fetch: deps.fetch, now: clock, usage }
  const open = new OpenMeteoClient(clients)
  const observations = new Map<string, Observation>()
  const anchors = new Map<string, Anchor>()
  let active: { credentials: QWeatherCredentials; client: QWeatherClient } | undefined
  let fallbackActive = false, lastError = '', forcedAt = -Infinity

  async function env(key: string) {
    const value = await store.read(key, true).catch(() => undefined)
    return value ?? process.env[key]
  }
  async function credentials(patch: Patch = {}) {
    const old = config.qweather, q = patch.qweather
    const envHost = await env('QWEATHER_API_HOST')
    const apiHost = q?.apiHost ?? old?.apiHost ?? envHost ?? ''
    const normalized = apiHost && validateQWeatherHost(apiHost).host
    const keep = normalized === old?.apiHost
    const secret = async (ref: string | undefined, name: string) => {
      if (q?.clearSecret || q === null) return undefined
      if (ref) {
        if (!keep) return undefined
        return ref.startsWith('kin:') ? store.read(ref, true) : env(ref)
      }
      if (envHost && normalized !== validateQWeatherHost(envHost).host) return undefined
      return env(name)
    }
    const [apiKey, privateKeyPem, iss, kid, sub] = await Promise.all([
      q?.apiKey || secret(old?.apiKeyRef, 'QWEATHER_API_KEY'),
      q?.privateKeyPem || secret(old?.privateKeyRef, 'QWEATHER_PRIVATE_KEY'),
      (q?.iss ?? old?.iss) || env('QWEATHER_ISS'),
      q?.kid ?? old?.kid ?? env('QWEATHER_KID'), q?.sub ?? old?.sub ?? env('QWEATHER_SUB'),
    ])
    const authMode = q?.authMode ?? old?.authMode ?? (privateKeyPem ? 'jwt' : 'apikey')
    return { apiHost: normalized, authMode, iss: iss?.trim() || undefined, kid, sub, apiKey, privateKeyPem, dailyBudget: patch.dailyBudget ?? config.dailyBudget }
  }
  const configured = (c: QWeatherCredentials) => !!(c.apiHost && (c.authMode === 'jwt' ? c.privateKeyPem && c.sub && c.kid : c.apiKey))
  async function view() {
    await gate.ready()
    const { apiHost, authMode, iss, kid, sub, apiKey, privateKeyPem } = await credentials()
    const current = authMode === 'jwt' ? privateKeyPem : apiKey
    const ref = authMode === 'jwt' ? config.qweather?.privateKeyRef : config.qweather?.apiKeyRef
    usage.resetDay(clock())
    const { qweatherCalls, openMeteoCalls } = usage
    return {
      provider: config.provider, dailyBudget: config.dailyBudget,
      qweather: { apiHost, authMode, iss, kid, sub, hasApiKey: !!apiKey, hasPrivateKey: !!privateKeyPem,
        keySource: !current ? 'none' : ref?.startsWith('kin:') ? 'keychain' : 'env' },
      usageToday: { qweatherCalls, openMeteoCalls, fallbackActive, ...(lastError && { lastError }) },
    }
  }

  async function weather(location: AmbientLocation, forceRefresh: boolean) {
    const coord = roundForWeatherApi(location.lat, location.lon)
    await gate.ready()
    lastError = ''
    fallbackActive = false
    if (config.provider !== 'open-meteo') {
      try {
        const c = await credentials()
        if (configured(c)) {
          if (!active || !isDeepStrictEqual(active.credentials, c)) {
            active = { credentials: c, client: new QWeatherClient(c, clients) }
          }
          const data = await active.client.fetch(coord, { forceRefresh })
          return { source: 'qweather' as const, data }
        }
      } catch { lastError = '和风天气暂不可用' }
      fallbackActive = true
    }
    return { source: 'open-meteo' as const, data: await open.fetch(coord, { forceRefresh }) }
  }

  const appearance = appearanceStore(host)
  let latest: AmbientSnapshot | undefined
  let refreshedAt = -Infinity
  let pending: Promise<AmbientSnapshot> | undefined
  function clearFailures() {
    active?.client.clearFailures()
    open.clearFailures()
  }
  function snapshot(opts?: { forceRefresh?: boolean }) {
    if (opts?.forceRefresh) clearFailures()
    if (pending && !opts?.forceRefresh) return pending
    const request = Promise.resolve().then(() => refresh(opts)).then(snap => {
      if (pending === request) {
        latest = snap
        refreshedAt = clock()
      }
      return snap
    }).finally(() => { if (pending === request) pending = undefined })
    pending = request
    return request
  }
  async function refresh(opts?: { forceRefresh?: boolean }): Promise<AmbientSnapshot> {
    const time = clock()
    const prefs = appearance.load()
    const snap: AmbientSnapshot = {
      locationSource: prefs.locationSource, ok: false, source: 'fallback', stale: false, fetchedAt: new Date(time).toISOString(),
      bucketedAt: new Date(Math.floor(time / 1_800_000) * 1_800_000).toISOString(),
      location: null, now: null, hourly24: [], warnings: [], astronomy: null, promptSummary: '',
    }
    const location = await locate(host, time, prefs)
    if (!location) return snap
    const force = !!opts?.forceRefresh && (time - forcedAt >= 30_000 || !!lastError || !!latest?.stale)
    if (force) forcedAt = time
    try {
      const { source, data } = await weather(location, force)
      const { geo, now, hourly24, warnings, stale, fetchedAt } = data
      location.city ||= geo?.city
      location.district ||= geo?.district
      location.tz ||= geo?.tz ?? ''
      location.label = label(location)
      Object.assign(snap, { ok: true, source, now, hourly24, warnings, stale, fetchedAt })
    } catch { lastError = '天气数据暂不可用' }
    snap.location = location
    snap.astronomy = computeAstronomy(location.lat, location.lon, location.tz, time)
    location.tz = snap.astronomy.tz
    if (snap.now && !snap.stale && Number.isFinite(Date.parse(snap.fetchedAt))) {
      const clock = new Intl.DateTimeFormat('en-GB', {
        timeZone: location.tz, hour: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
      })
      const at = new Date(snap.fetchedAt)
      const day = new Intl.DateTimeFormat('sv-SE', { timeZone: location.tz }).format(at)
      const parts = clock.formatToParts(at)
      const hour = parts.find(p => p.type === 'hour')!.value
      const offset = parts.find(p => p.type === 'timeZoneName')!.value.slice(3) || 'Z'
      if (day === snap.astronomy.dateLocal) {
        const { tempC, weather35, rawText } = snap.now
        observations.set(hour, { fxTime: day + 'T' + hour + ':00' + offset, localHour: Number(hour), tempC, weather35, rawText, observed: true })
      }
    }
    snap.observedHourly = [...observations.values()].filter(p => p.fxTime.startsWith(snap.astronomy!.dateLocal))
    const parts = summary(snap, anchors, 'default', time)
    snap.promptSummary = [parts.weather, parts.astronomy].filter(Boolean).join('；') + staleLabel(snap)
    return snap
  }
  const service: AmbientService = {
    snapshot,
    cachedPrompt(scope, coarse) {
      if (!pending && clock() - refreshedAt >= 180_000) {
        refreshedAt = clock()
        void snapshot().catch(() => host.log('天气背景刷新失败。'))
      }
      if (!latest || coarse) return { weather: latest ? coarseAmbient(latest) : '', astronomy: '' }
      const parts = summary(latest, anchors, scope, clock())
      return { ...parts, weather: parts.weather + staleLabel(latest) }
    },
    async promptLine(scope = 'default') {
      const snap = await snapshot()
      const parts = summary(snap, anchors, scope, clock())
      return [parts.weather, parts.astronomy].filter(Boolean).join('；') + staleLabel(snap)
    },
    async backgroundItem() {
      const s = await snapshot()
      return s.location ? { bridge: 'ambient', label: '位置天色与预报', text: s.promptSummary, fetched_at: s.bucketedAt } : null
    },
    invalidate() {
      latest = pending = undefined
      refreshedAt = -Infinity
      active?.client.invalidate()
      active = undefined
      open.invalidate()
      anchors.clear()
      forcedAt = -Infinity
      fallbackActive = false
      lastError = ''
    },
  }

  async function parse(request: Request) {
    const result = patchSchema.safeParse(await host.body(request))
    if (!result.success) throw new BadRequestError('天气配置格式不正确。')
    const q = result.data.qweather
    try {
      if (q?.apiHost !== undefined) q.apiHost = validateQWeatherHost(q.apiHost).host
      if (q?.privateKeyPem) ed25519Key(q.privateKeyPem)
    } catch { throw new BadRequestError('请检查和风天气域名及 Ed25519 私钥。') }
    return result.data
  }

  host.ctx.provide('kinAmbient', service)
  host.route('/api/kin/ambient', {
    GET: req => service.snapshot({ forceRefresh: new URL(req.url).searchParams.get('force') === '1' }),
    POST: async request => {
      const input = z.strictObject({ locationSource }).safeParse(await host.body(request))
      if (!input.success) throw new BadRequestError('请选择位置来源。')
      appearance.save({ ...appearance.load(), ...input.data })
      service.invalidate()
      return service.snapshot()
    },
  }, { allowBeforeReady: true })
  host.route('/api/kin/weather/config', {
    GET: view,
    POST: async request => {
      const patch = await parse(request)
      await gate.edit(async () => {
        const previous = config
        const q = patch.qweather, old = previous.qweather
        config = await store.save<SavedWeatherConfig>(path, async put => {
          const next = { provider: patch.provider ?? previous.provider, dailyBudget: patch.dailyBudget ?? previous.dailyBudget }
          if (q === null) return next
          if (!q) return { ...next, qweather: old }
          const { apiHost, authMode, kid, sub } = await credentials(patch)
          const iss = (q.iss ?? old?.iss) || undefined
          if (!apiHost) throw new BadRequestError('请填写和风天气服务域名。')
          if (authMode === 'jwt' && (!kid || !sub) && !q.clearSecret) throw new BadRequestError('请填写凭据 ID 和项目 ID。')
          const retain = old?.apiHost === apiHost ? old : undefined
          const apiKeyRef = q.clearSecret ? undefined : q.apiKey ? await put(q.apiKey) : retain?.apiKeyRef
          const privateKeyRef = q.clearSecret ? undefined : q.privateKeyPem ? await put(q.privateKeyPem) : retain?.privateKeyRef
          return { ...next, qweather: { apiHost, authMode, iss, kid, sub, apiKeyRef, privateKeyRef } }
        })
        service.invalidate()
        await store.cleanupBridges(path, refs(config), refs(previous))
      })
      return view()
    },
  })
  host.route('/api/kin/weather/test', {
    POST: async request => {
      const patch = await parse(request)
      await gate.ready()
      clearFailures()
      const start = clock()
      let provider = patch.provider ?? config.provider
      try {
        const location = await locate(host, start)
        const coord = location ? roundForWeatherApi(location.lat, location.lon) : roundForWeatherApi(39.92, 116.41)
        let data: QWeatherFetchResult
        const c = provider === 'open-meteo' ? undefined : await credentials(patch)
        if (provider === 'auto') provider = c && configured(c) ? 'qweather' : 'open-meteo'
        if (provider === 'qweather') {
          if (!c || !configured(c)) throw Error('和风天气凭据不完整')
          data = await new QWeatherClient(c, clients).fetch(coord, { probe: true })
        } else data = await new OpenMeteoClient(clients).fetch(coord)
        const { weather35, rawText, tempC } = data.now
        return { ok: true, provider, ms: clock() - start, weather35, rawText, tempC, alertApiSupported: data.alertApiSupported }
      } catch {
        return { ok: false, provider, ms: clock() - start, weather35: null, rawText: '', tempC: null,
          alertApiSupported: false, error: '天气服务测试失败，请检查凭据和网络。' }
      }
    },
  })
  return service
}
