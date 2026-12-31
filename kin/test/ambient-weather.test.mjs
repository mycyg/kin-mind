import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { createHash, generateKeyPairSync, hash, randomUUID, verify } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestSession } from './helpers/session.mjs'

const root = resolve(import.meta.dirname, '..')
const temp = mkdtempSync(join(root, '.test-ambient-'))
after(() => rmSync(temp, { recursive: true, force: true }))
const modules = ['ambient', 'scenes', 'appearance', 'astronomy', 'weather-qweather', 'weather-openmeteo',
  'preset', 'mcp-bridges/index', 'contact/draft', 'steward/explore']
await build({ entryPoints: modules.map(m => join(root, 'src', m + '.ts')), outdir: temp, platform: 'node',
  format: 'esm', bundle: true, splitting: true, packages: 'external' })
const [ambient, scenes, appearance, astronomy, qw, om, preset, bridges, contact, explore] =
  await Promise.all(modules.map(m => import(pathToFileURL(join(temp, m + '.js')))))
const time = Date.parse('2026-03-20T15:12:34Z')
const manualLocation = { city: '测试城', district: '示例区', lat: 35.12345, lon: 118.67891, tz: 'Etc/GMT-8' }
const coord = qw.roundForWeatherApi(manualLocation.lat, manualLocation.lon)
const apiHost = 'abc.re.qweatherapi.com'
const apiKey = randomUUID()
const credentials = { apiHost, authMode: 'apikey', apiKey }
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const jwt = { apiHost, authMode: 'jwt', kid: randomUUID(), sub: randomUUID(),
  privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
const active = { effectiveTime: new Date(time - 1000).toISOString(), expireTime: new Date(time + 1000).toISOString() }

test('all 35 states by icon, night equivalents, text and cloud fallbacks', () => {
  const names = '晴 多云 阴 阵雨 雷阵雨 雷阵雨伴有冰雹 小雨 小到中雨 中雨 中到大雨 大雨 大到暴雨 暴雨 暴雨到大暴雨 大暴雨 大暴雨到特大暴雨 特大暴雨 冻雨 雨夹雪 阵雪 小雪 小到中雪 中雪 中到大雪 大雪 大到暴雪 暴雪 雾 霾 浮尘 扬沙 沙尘暴 强沙尘暴 雨 雪'.split(' ')
  assert.deepEqual(qw.WEATHER_35_NAMES, names)
  const codes = [100,101,104,300,302,304,305,314,306,315,307,316,310,317,311,318,312,313,404,407,400,408,401,409,402,410,403,500,502,504,503,507,508,399,499]
  const map = qw.mapQWeatherToWeather35
  for (const [i, text] of names.entries()) {
    assert.equal(map({ icon: String(codes[i]) }), text)
    assert.equal(map({ icon: 999, text }), text)
  }
  for (const [text, icons] of Object.entries({ 晴: [150], 多云: [102,103,151,152,153], 阵雨: [301,350,351],
    雷阵雨: [303], 小雨: [309], 特大暴雨: [308], 雨夹雪: [405,406,456], 阵雪: [457],
    雾: [501,509,510,514,515], 霾: [511,512,513] })) {
    for (const icon of icons) assert.equal(map({ icon }), text)
  }
  for (const icon of [301,351]) assert.equal(map({ icon, precip: '8' }), '大雨')
  assert.deepEqual([34,35,85].map(cloud => map({ icon: 900, cloud })), ['晴','多云','阴'])
})

test('air overlays, coarse particles, observation-only escalation and active windows', () => {
  const map = qw.mapQWeatherToWeather35
  const clear = { icon: 100, vis: .5, windSpeed: 40, humidity: 60 }
  for (const [pm10, expected] of [[150,'浮尘'],[250,'扬沙'],[420,'沙尘暴'],[600,'强沙尘暴']]) {
    assert.equal(map(clear, { pm10, pm2p5: 30 }), expected)
  }
  assert.equal(map(clear, { pollutants: [{ code: 'pm2p5', concentration: { value: 115 } }], pm10: 200 }), '霾')
  assert.equal(map(clear, { indexes: [{ aqi: 20 }, { code: 'cn-mee', aqi: 150 }] }), '霾')
  assert.equal(map({ ...clear, humidity: 90 }, { aqi: 180 }), '雾')
  assert.equal(map({ ...clear, icon: 400 }, { pm10: 700 }), '小雪')
  for (const [icon, typeName, expected] of [[302,'冰雹','雷阵雨伴有冰雹'],[503,'沙尘暴','强沙尘暴'],
    [104,'大雾','雾'],[101,'霾','霾'],[310,'暴雨','特大暴雨'],[100,'暴雨','晴'],[100,'暴雪','晴']]) {
    const obs = { icon, vis: .5, precip: 50 }
    const warning = { ...active, typeName, levelLabel: '红色' }
    assert.equal(map(obs, {}, [warning], time), expected)
    for (const t of [time - 2000, time + 2000]) assert.equal(map(obs, {}, [warning], t), map(obs))
  }
})

test('strict hosts and coarse coordinates', () => {
  assert.deepEqual(qw.validateQWeatherHost('https://' + apiHost.toUpperCase()), { host: apiHost, isOfficialQWeatherDomain: true })
  assert.equal(qw.validateQWeatherHost('weather.example').isOfficialQWeatherDomain, false)
  for (const bad of ['http://a.example','a.example/','a.example?x','a.example#','user@example.com','a.example:443',
    'localhost','test.localhost','127.0.0.1','127.1','0x7f.1','10.0.0.1','169.254.0.1','172.16.0.1','192.168.0.1',
    '[::1]','::1','[fe80::1]','bad-.example','a..example','a_b.example','host.local','host.internal']) {
    assert.throws(() => qw.validateQWeatherHost(bad), bad)
  }
  assert.equal(coord.cacheGridKey, '35.10,118.70')
  assert.equal(coord.qLonLat, '118.68,35.12')
  assert.equal(coord.qLatLon, '35.12/118.68')
  assert.throws(() => qw.roundForWeatherApi(91, 0))
  assert.throws(() => qw.quantizeCoordsForWeather(0, NaN))
})

const currentPath = '/weather/v1/current/35.12/118.68?lang=zh&localTime=true'
const hourlyPath = '/weather/v1/hourly/35.12/118.68?hours=24&lang=zh&localTime=true'
const alertPath = '/weatheralert/v1/current/35.12/118.68?lang=zh&localTime=true'
const airPath = '/airquality/v1/current/35.12/118.68?lang=zh'
const query = '?location=118.68,35.12&lang=zh'
const urls = paths => paths.map(p => 'https://' + apiHost + p)

function network() {
  const state = { time, temp: 12, calls: [], alertStatus: 200, status: 200, warnings: [] }
  state.current = {
    condition: { code: '100', text: '晴' }, feelsLike: { value: 8 }, humidity: .72, cloudCover: .056,
    wind: { direction: { compass: 'sw', degree: 226 }, speed: { value: 4.74, unit: 'm/s' }, scale: 3 },
    visibility: { value: 12860, unit: 'm' }, precipitation: { amount: { value: .2 } },
  }
  state.hours = [
    { forecastTime: '2026-03-20T23:00+08:00', temperature: { value: 12 }, condition: { code: '100', text: '晴' },
      precipitation: { probability: 0 }, cloudCover: 0, wind: { speed: { value: 2.1 } } },
    { forecastTime: '2026-03-21T08:00+08:00', temperature: { value: 19 }, condition: { code: 305, text: '零星小雨' },
      precipitation: { probability: .6, amount: { value: 1.2 } }, cloudCover: .92, wind: { speed: { value: 3.42, unit: 'm/s' } } },
  ]
  state.fetch = async (url, init) => {
    state.calls.push({ url, headers: new Headers(init.headers), redirect: init.redirect })
    const path = new URL(url).pathname
    const { status, temp, alertStatus } = state
    if (state.offline) throw Error('offline')
    if (path === '/v1/forecast') return Response.json({ current: { temperature_2m: temp, weather_code: 2 },
      hourly: { time: ['2026-03-21T08:00'], temperature_2m: [19], weather_code: [61], precipitation: [1] } })
    if (path === '/v1/air-quality') return Response.json({ current: { pm10: 20 } })
    if (status !== 200) return new Response(null, { status })
    if (path.startsWith('/weather/v1/current/')) return state.currentStatus ? new Response(null, { status: state.currentStatus })
      : Response.json({ temperature: { value: temp }, ...state.current })
    if (path.startsWith('/weather/v1/hourly/')) return state.hourlyStatus ? new Response(null, { status: state.hourlyStatus })
      : Response.json({ hours: state.hours })
    if (path === '/v7/weather/now') return Response.json({ code: '200', now: { icon: '100', text: '晴', temp: String(temp), feelsLike: '8' } })
    if (path === '/v7/weather/24h') return Response.json({ hourly: [
      { fxTime: '2026-03-20T23:00+08:00', temp: '12', icon: '100', pop: '0' },
      { fxTime: '2026-03-21T08:00+08:00', temp: '19', icon: '305', pop: '60' }] })
    if (path.startsWith('/weatheralert/')) return Response.json({ alerts: state.warnings }, { status: alertStatus })
    if (path === '/v7/warning/now') return Response.json({ warning: [{ typeName: '大风', severityColor: 'Orange', startTime: active.effectiveTime }] })
    if (path.startsWith('/airquality/')) return Response.json({ indexes: [{ code: 'cn-mee', aqi: 30 }] })
    if (path === '/geo/v2/city/lookup') return Response.json({ location: [] })
    throw Error('unexpected provider path')
  }
  state.now = () => state.time
  return state
}

test('Ed25519 signature, exact claims, ten-minute token reuse and invalidation', async () => {
  const net = network()
  const client = new qw.QWeatherClient(jwt, net)
  async function token() {
    await client.fetch(coord, { forceRefresh: true, probe: true })
    const auth = net.calls.at(-1).headers.get('authorization')
    assert.match(auth, /^Bearer [\w.-]+$/)
    return auth.slice(7)
  }
  const original = await token()
  const [header, payload, signature] = original.split('.')
  const decode = s => JSON.parse(Buffer.from(s, 'base64url'))
  const sec = Math.floor(time / 1000)
  assert.deepEqual(decode(header), { alg: 'EdDSA', kid: jwt.kid })
  assert.deepEqual(decode(payload), { sub: jwt.sub, iat: sec - 30, exp: sec + 900 })
  assert.ok(verify(null, Buffer.from(header + '.' + payload), publicKey, Buffer.from(signature, 'base64url')))
  const iss = 'Q123456789'
  const [h, p, sig] = qw.signQWeatherJwt({ ...jwt, iss }, sec).split('.')
  assert.deepEqual(decode(p), { iss, sub: jwt.sub, iat: sec - 30, exp: sec + 900 })
  assert.ok(verify(null, Buffer.from(h + '.' + p), publicKey, Buffer.from(sig, 'base64url')))
  net.time += 599_000
  assert.equal(await token(), original)
  net.time += 1000
  const fresh = await token()
  assert.notEqual(fresh, original)
  client.invalidate()
  net.time += 1000
  assert.notEqual(await token(), fresh)
})

test('v1 current and hourly observations normalize units, percentages, local times and condition codes', async () => {
  const net = network()
  net.hours.push({ forecastTime: '2026-03-21T09:00+08:00', temperature: { value: 19.5 },
    condition: { code: '301', text: '强阵雨' }, precipitationProbability: 1, precipitation: { amount: { value: 8 } },
    wind: { speed: { value: 14.5, unit: 'km/h' } }, cloudCover: 95.6 })
  const client = new qw.QWeatherClient(credentials, net)
  const { now, hourly24 } = await client.fetch(coord)
  assert.deepEqual(now, {
    weather35: '晴', rawText: '晴', icon: '100', tempC: 12, feelsLikeC: 8, humidityPct: 72, cloudPct: 6,
    windDir: '西南风', windScale: '3', windSpeedKmh: 17.1, visKm: 12.9, precipMm: .2,
    aqi: 30, aqiCategory: undefined, primaryPollutant: undefined, pm10: undefined, pm25: undefined,
  })
  assert.deepEqual(hourly24, [
    { fxTime: '2026-03-20T23:00+08:00', localHour: 23, tempC: 12, weather35: '晴', rawText: '晴',
      popPct: 0, precipMm: 0, windSpeedKmh: 7.6, cloudPct: 0 },
    { fxTime: '2026-03-21T08:00+08:00', localHour: 8, tempC: 19, weather35: '小雨', rawText: '零星小雨',
      popPct: 60, precipMm: 1.2, windSpeedKmh: 12.3, cloudPct: 92 },
    { fxTime: '2026-03-21T09:00+08:00', localHour: 9, tempC: 19.5, weather35: '大雨', rawText: '强阵雨',
      popPct: 100, precipMm: 8, windSpeedKmh: 14.5, cloudPct: 96 },
  ])
  net.current = { condition: { code: 101, text: '少云' }, humidity: 1, cloudCover: 1, visibility: { value: 970 },
    wind: { direction: { degree: 0 }, speed: { value: 9.3, unit: 'km/h' }, scale: 0 } }
  net.hours = Array.from({ length: 25 }, (_, i) => ({ ...net.hours[0], temperature: { value: i } }))
  const next = await client.fetch(coord, { forceRefresh: true })
  assert.deepEqual(next.hourly24.map(p => p.tempC), Array.from({ length: 24 }, (_, i) => i))
  assert.deepEqual([next.now.icon, next.now.rawText, next.now.weather35, next.now.feelsLikeC], ['101','少云','雾',12])
  assert.deepEqual([next.now.humidityPct, next.now.cloudPct, next.now.visKm], [100,100,1])
  assert.deepEqual([next.now.windDir, next.now.windScale, next.now.windSpeedKmh], ['0','0',9.3])
  net.current = { humidity: 0, visibility: { value: 8.75, unit: 'km' }, wind: { direction: { compass: 'NE' } } }
  const last = (await client.fetch(coord, { probe: true })).now
  assert.deepEqual([last.humidityPct, last.visKm, last.windDir], [0,8.75,'东北风'])
})

test('zero observations survive conversion and missing hourly sub-objects are optional', async () => {
  const net = network()
  net.temp = 0
  net.current = { humidity: 0, cloudCover: 0, wind: { speed: { value: 0 } },
    visibility: { value: 0 }, precipitation: { amount: { value: 0 } } }
  const hour = { forecastTime: net.hours[0].forecastTime, temperature: { value: 0 } }
  net.hours = [hour, { ...hour, precipitationProbability: 0 }, { ...hour, precipitationProbability: .42 },
    { ...hour, precipitationProbability: .8, precipitation: { probability: 0 } }]
  const { now, hourly24 } = await new qw.QWeatherClient(credentials, net).fetch(coord)
  assert.deepEqual([now.tempC, now.feelsLikeC, now.humidityPct, now.cloudPct, now.windSpeedKmh, now.visKm, now.precipMm],
    [0, 0, 0, 0, 0, 0, 0])
  assert.deepEqual(hourly24.map(row => row.popPct), [null, 0, 42, 0])
})

test('only 403 and 404 retry the affected v1 endpoint using the exact v7 URL', async () => {
  for (const endpoint of ['current', 'hourly']) {
    for (const status of [403,404,204,401,429,500]) {
      const net = network()
      net[endpoint + 'Status'] = status
      const request = new qw.QWeatherClient(credentials, net).fetch(coord)
      const current = endpoint === 'current'
      const paths = current ? [currentPath] : [currentPath, hourlyPath]
      if (status === 403 || status === 404) {
        const result = await request
        if (current) paths.push('/v7/weather/now' + query, hourlyPath)
        else paths.push('/v7/weather/24h' + query)
        assert.equal(result.now.tempC, 12)
        assert.equal(result.now.humidityPct, current ? undefined : 72)
        assert.equal(result.hourly24[1].weather35, '小雨')
        assert.equal(result.hourly24[1].popPct, 60)
        assert.equal(result.hourly24[1].precipMm, current ? 1.2 : 0)
      } else await assert.rejects(request, { status })
      assert.deepEqual(net.calls.map(c => c.url).filter(url => url.includes('/weather/')), urls(paths))
    }
  }
  for (const value of [undefined, null, '12', Infinity]) {
    const net = network()
    net.temp = value
    await assert.rejects(new qw.QWeatherClient(credentials, net).fetch(coord), /天气实况缺少温度/)
    assert.deepEqual(net.calls.map(c => c.url), urls([currentPath]))
  }
})

test('QWeather exact URLs, header authentication, independent cache lifetimes and alert fallback', async () => {
  const net = network()
  net.alertStatus = 403
  const client = new qw.QWeatherClient(credentials, net)
  const result = await client.fetch(coord)
  assert.equal(result.alertApiSupported, false)
  assert.equal(result.warnings[0].levelLabel, '橙色')
  const paths = [currentPath, hourlyPath, '/geo/v2/city/lookup' + query, alertPath, '/v7/warning/now' + query, airPath]
  assert.deepEqual(net.calls.map(c => c.url).sort(), urls(paths).sort())
  for (const call of net.calls) {
    assert.equal(call.headers.get('X-QW-Api-Key'), apiKey)
    assert.equal(call.redirect, 'error')
  }
  await client.fetch(qw.roundForWeatherApi(35.11,118.69))
  assert.equal(net.calls.length, 6)
  net.alertStatus = 200
  net.time += 1800_000
  await client.fetch(coord)
  assert.equal(net.calls.length, 8)
  assert.deepEqual(net.calls.slice(6).map(c => c.url).sort(), urls([currentPath, alertPath]).sort())
  net.time += 1800_000
  await client.fetch(coord)
  assert.equal(net.calls.length, 12)
  assert.deepEqual(net.calls.slice(8).map(c => c.url).sort(), urls([currentPath, alertPath, hourlyPath, airPath]).sort())
  net.status = 503
  net.time += 1800_000
  assert.ok((await client.fetch(coord)).stale)
  net.time += 3 * 3600_000
  await assert.rejects(client.fetch(coord))
  for (const status of [404,500]) {
    const fresh = network()
    fresh.alertStatus = status
    const probe = new qw.QWeatherClient(credentials, fresh).fetch(coord, { probe: true })
    if (status === 404) assert.equal((await probe).alertApiSupported, false)
    else await assert.rejects(probe)
    assert.equal(fresh.calls.length, status === 404 ? 3 : 2)
  }
})

test('429 pauses for 5, 15, 60 minutes and the daily request budget resets at UTC midnight', async () => {
  const net = network()
  const client = new qw.QWeatherClient({ ...credentials, dailyBudget: 50 }, net)
  net.status = 429
  for (const minutes of [5,15,60]) {
    const n = net.calls.length
    await assert.rejects(client.fetch(coord))
    net.time += minutes * 60000 - 1
    await assert.rejects(client.fetch(coord))
    assert.equal(net.calls.length, n + 1)
    net.time++
  }
  net.status = 200
  const probe = () => client.fetch(coord, { probe: true, forceRefresh: true })
  for (let i = 0; i < 23; i++) await probe()
  await assert.rejects(probe(), /上限/)
  assert.equal(net.calls.length, 50)
  net.time = Date.parse('2026-03-20T23:59:59.999Z')
  await assert.rejects(probe(), /上限/)
  assert.equal(net.calls.length, 50)
  net.time++
  await probe()
  assert.equal(net.calls.length, 52)
})

test('WMO rain, mixed precipitation, snow, thunder, dust and haze', async () => {
  const map = (weather_code, precipitation, snowfall, rain) =>
    om.mapOpenMeteoToWeather35({ weather_code, precipitation, snowfall, rain })
  for (const [name, codes] of Object.entries({
    晴: [0], 多云: [1,2], 阴: [3], 雾: [45,48], 小雨: [51,53,55,61], 冻雨: [56,57,66,67],
    中雨: [63], 大雨: [65], 阵雨: [80,81,82], 小雪: [71,77], 中雪: [73], 大雪: [75], 阵雪: [85,86],
    雷阵雨: [95], 雷阵雨伴有冰雹: [96,99],
  })) for (const code of codes) assert.equal(map(code), name)
  assert.deepEqual([15,25,40,55,75,100].map(mm => map(65, mm)),
    ['大到暴雨','暴雨','暴雨到大暴雨','大暴雨','大暴雨到特大暴雨','特大暴雨'])
  assert.deepEqual([map(61,2.5),map(63,6),map(82,25),map(71,0,.4),map(73,0,1.2),map(75,0,2.5),
    map(86,0,2),map(75,0,4.5),map(71,1,1,1)], ['小到中雨','中到大雨','暴雨','小到中雪','中到大雪','大到暴雪','大雪','暴雪','雨夹雪'])
  const now = { weather_code: 2, relative_humidity_2m: 70, wind_speed_10m: 35 }
  assert.deepEqual([100,180,400,800].map(dust => om.mapOpenMeteoToWeather35(now, { dust })),
    ['浮尘','扬沙','沙尘暴','强沙尘暴'])
  assert.equal(om.mapOpenMeteoToWeather35(now, { pm2_5: 115 }), '霾')
  for (const client of [new om.OpenMeteoClient(network()), new qw.QWeatherClient(credentials, network())]) {
    await assert.rejects(client.fetch(manualLocation), /粗化/)
  }
})

test('offline local-day sky after sunset, polar days and nights, invalid zone and eight phases', () => {
  const { computeAstronomy } = astronomy
  const sky = computeAstronomy(manualLocation.lat, manualLocation.lon, manualLocation.tz, time)
  assert.equal(sky.dateLocal, '2026-03-20')
  const t = sky.twilight
  assert.match(t.sunrise, /^06:1\d$/)
  assert.match(t.sunset, /^18:1\d$/)
  assert.match(sky.moonrise, /^06:[23]\d$/)
  assert.match(sky.moonset, /^19:[34]\d$/)
  assert.ok(t.daylightMinutes >= 720 && t.daylightMinutes <= 730)
  const ordered = [t.civilDawn,t.sunrise,t.goldenMorningEnd,t.goldenEveningStart,t.sunset,t.civilDusk]
  assert.deepEqual(ordered, [...ordered].sort())
  assert.ok(sky.sun.altDeg < 0 && Number.isFinite(sky.moon.leanRad))
  assert.equal(computeAstronomy(0, 0, 'Invalid/Zone', time).tz, Intl.DateTimeFormat().resolvedOptions().timeZone)
  for (const [lat, state, minutes] of [[85, 'polar-day', 1440], [-85, 'polar-night', 0]]) {
    const polar = computeAstronomy(lat, 0, 'UTC', Date.parse('2026-06-21')).twilight
    assert.equal(polar.polarState, state)
    assert.equal(polar.daylightMinutes, minutes)
    assert.equal(polar.sunrise, null)
  }
  const phases = new Set()
  for (let i = 0; i < 31; i++) {
    const s = computeAstronomy(0, 0, 'UTC', time + i * 86400_000)
    assert.equal(s.moonIlluminationPct5, Math.round(s.moonIllumination * 20) * 5)
    phases.add(s.moonPhaseName)
  }
  assert.deepEqual(phases, new Set('新月 蛾眉月 上弦月 盈凸月 满月 亏凸月 下弦月 残月'.split(' ')))
})

function fixture() {
  const dataDir = mkdtempSync(join(temp, 'fixture-'))
  const net = network(), memory = new Map(), routes = new Map()
  const ctx = { get: k => ctx[k], provide: (k,v) => { ctx[k] = v } }
  const host = {
    config: { dataDir }, ctx, log() {}, body: req => req.json(), load: (_, fallback) => fallback,
    route: (path, handlers, options) => routes.set(path, { ...handlers, options }),
  }
  const service = ambient.registerAmbientService(host, { ...net, credentialMemory: memory })
  appearance.registerAppearanceRoutes(host)
  const get = path => routes.get('/api/kin/' + path.split('?')[0]).GET(new Request('https://fixture.invalid/api/kin/' + path))
  const post = (path, body) => routes.get('/api/kin/' + path).POST(new Request('https://fixture.invalid/', { method: 'POST', body: JSON.stringify(body) }))
  const settings = body => post('weather/config', body)
  return { ctx, host, dataDir, service, net, memory, routes, get, post, settings }
}

test('legacy appearance, strict nested patch, local fallback and no invented location', async () => {
  const f = fixture()
  const defaults = await f.get('appearance')
  assert.deepEqual(defaults, appearance.DEFAULT_APPEARANCE)
  assert.ok(!('uiShell' in defaults) && !('livingGlass' in defaults))
  assert.deepEqual(f.routes.get('/api/kin/ambient').options, { allowBeforeReady: true })
  assert.deepEqual(await f.get('ambient'), {
    locationSource: 'phone_fallback_manual', ok: false, source: 'fallback', stale: false, fetchedAt: new Date(time).toISOString(), bucketedAt: '2026-03-20T15:00:00.000Z',
    location: null, now: null, hourly24: [], warnings: [], astronomy: null, promptSummary: '',
  })
  assert.equal(await f.service.backgroundItem(), null)
  assert.equal(await f.service.promptLine(), '')
  assert.equal(f.net.calls.length, 0)
  const patch = { uiShell: 'living-glass', livingGlass: { manualLocation, scene: 'spring-2', holdHour: null } }
  assert.deepEqual(await f.post('appearance', patch), { ...defaults, ...patch })
  const next = await f.post('appearance', { livingGlass: { motion: 'still' } })
  assert.deepEqual(next.livingGlass, { ...patch.livingGlass, motion: 'still' })
  for (const bad of [{ extra: true }, { livingGlass: { unknown: true } }, { livingGlass: { colourStrength: 141 } },
    { livingGlass: { manualLocation: { ...manualLocation, poi: '示例园区' } } }]) {
    await assert.rejects(f.post('appearance', bad), { status: 400 })
  }
  assert.equal((await f.get('ambient')).location.source, 'manual')
  assert.equal((await f.post('appearance', { livingGlass: null })).livingGlass, undefined)
  assert.equal((await f.get('ambient')).location, null)
})

function phone(f) {
  const fix = { ...manualLocation, ok: true, precision_mode: 'fine', street: '示例路88号', poi: '示例园区', accuracy_m: 10, age_sec: 60 }
  f.ctx.kinMcpBridges = {
    listReadOnlyBridges: async () => [{ id: 'demo', connected: true, tools: [{ name: 'phone_location' }] }],
    callReadOnlyTool: async (id, name, args) => {
      assert.deepEqual([id,name,args], ['demo','phone_location',{}])
      return { ok: true, text: JSON.stringify(fix) }
    },
  }
  return fix
}

test('hourly observations retain their local instant and replace the forecast for that hour', async () => {
  const f = fixture()
  phone(f)
  await f.settings({ qweather: credentials })
  f.net.time -= 3600_000
  await f.get('ambient')
  f.net.time += 3600_000
  f.net.temp = 16
  const today = ambient.timelineWeather(await f.get('ambient'), '2026-03-20')
  assert.deepEqual(today.map(p => [p.localHour, p.tempC, p.observed]), [[22, 12, true], [23, 16, true]])
  assert.equal(Date.parse(today[0].fxTime), Date.parse('2026-03-20T14:00Z'))
})

test('read-only phone fixes stay local across both providers, 429 falls back, coarse mode discards fine labels', async () => {
  assert.equal(bridges.isReadOnlyExternalToolName('phone_location', {}), true)
  assert.equal(bridges.isReadOnlyExternalToolName('phone_location', { denyTools: ['phone_location'] }), false)
  const f = fixture(), fix = phone(f)
  await f.settings({ qweather: credentials })
  const first = await f.get('ambient')
  assert.equal(first.source, 'qweather')
  assert.equal(first.location.lat, manualLocation.lat)
  assert.match(first.promptSummary, /测试城示例区示例路88号示例园区/)
  f.net.status = 429
  f.net.time += 4 * 3600_000
  const fallback = await f.get('ambient')
  assert.equal(fallback.source, 'open-meteo')
  assert.equal(fallback.location.poi, fix.poi)
  assert.equal(fallback.hourly24[0].weather35, '小雨')
  assert.equal(f.net.calls.length, 8)
  for (const { url, headers } of f.net.calls) {
    assert.doesNotMatch(decodeURI(url), /35\.123|118\.678|示例|测试城|street|poi/)
    if (url.includes('open-meteo.com')) {
      assert.match(url, /latitude=35\.12&longitude=118\.68&/)
      assert.equal(headers.has('X-QW-Api-Key'), false)
    } else assert.match(url, /location=118\.68,35\.12&|\/35\.12\/118\.68\?/)
  }
  fix.precision_mode = 'coarse'
  fix.age_sec = 10801
  const coarse = await f.service.snapshot()
  assert.equal(coarse.location.poi, undefined)
  assert.doesNotMatch(coarse.promptSummary, /示例路|园区/)
  assert.match(coarse.promptSummary, /（位置已超3小时未更新）$/)
  assert.equal((await f.get('weather/config')).usageToday.fallbackActive, true)
})

test('a failed forced refresh can be retried immediately even with a warm weather cache', async () => {
  const f = fixture()
  phone(f)
  await f.settings({ qweather: credentials })
  assert.equal((await f.get('ambient')).now.tempC, 12)
  f.net.status = 401
  assert.equal((await f.get('ambient?force=1')).stale, true)
  f.net.status = 200
  f.net.temp = 17
  assert.equal((await f.get('ambient?force=1')).now.tempC, 17)
})

test('scope hysteresis, stable astronomy, top two alerts, half-hour timestamp and force throttle', async () => {
  const f = fixture()
  phone(f)
  f.net.warnings = ['blue','red','orange','yellow'].map((code,i) => ({
    ...active, id: String(i), color: { code }, eventType: { name: ['低温','大风','暴雨','高温'][i] },
    expireTime: new Date(time + 3600_000).toISOString(),
  }))
  await f.settings({ qweather: credentials })
  const first = await f.service.promptLine('chat')
  assert.match(first, /晴 12°C，体感 8°C；明早转小雨 12–20°C；预警：大风红色预警、暴雨橙色预警/)
  assert.match(first, /今日日出 \d\d:\d\d · 日落 \d\d:\d\d；新月 5%/)
  assert.doesNotMatch(first, /15:12|低温|高温/)
  const item = await f.service.backgroundItem()
  assert.deepEqual(item, { bridge: 'ambient', label: '位置天色与预报', text: first, fetched_at: '2026-03-20T15:00:00.000Z' })
  f.net.temp = 14
  await f.get('ambient?force=1')
  assert.equal(await f.service.promptLine('chat'), first)
  assert.match(await f.service.promptLine('other'), /晴 14°C/)
  f.net.temp = 15
  assert.equal((await f.get('ambient?force=1')).now.tempC, 14)
  f.net.time += 29_999
  assert.equal((await f.get('ambient?force=1')).now.tempC, 14)
  assert.equal(f.net.calls.length, 10)
  f.net.time++
  assert.equal((await f.get('ambient?force=1')).now.tempC, 15)
  assert.match(await f.service.promptLine('chat'), /晴 16°C/)
  assert.equal(f.net.calls.length, 15)
})

test('redacted config, private file, key rotation, validation and non-persistent probe', async () => {
  const f = fixture()
  const path = join(f.dataDir, 'weather.json')
  const result = await f.settings({ provider: 'qweather', qweather: credentials })
  assert.equal(result.qweather.keySource, 'keychain')
  assert.equal(result.qweather.hasApiKey, true)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal((JSON.stringify(result) + readFileSync(path, 'utf8')).includes(apiKey), false)
  const old = [...f.memory.keys()][0]
  await f.settings({ qweather: { apiKey: '' } })
  assert.equal(f.memory.get(old), apiKey)
  await f.settings({ qweather: { apiKey: randomUUID() } })
  assert.equal(f.memory.has(old), false)
  assert.equal(f.memory.size, 1)
  for (const bad of [{ dailyBudget: 49 }, { dailyBudget: 2001 }, { qweather: { apiKeyRef: old } },
    { qweather: { ...jwt, privateKeyPem: 'invalid' } }, { qweather: { apiHost: 'localhost' } }]) {
    await assert.rejects(f.settings(bad), { status: 400 })
  }
  const before = readFileSync(path, 'utf8')
  const probe = await f.post('weather/test', { qweather: jwt })
  assert.deepEqual(probe, { ok: true, provider: 'qweather', ms: 0, weather35: '晴', rawText: '晴', tempC: 12, alertApiSupported: true })
  assert.equal(f.net.calls.length, 2)
  assert.equal(f.net.calls[0].url, 'https://' + apiHost + '/weather/v1/current/39.92/116.41?lang=zh&localTime=true')
  assert.match(f.net.calls[0].headers.get('authorization'), /^Bearer /)
  assert.equal(readFileSync(path, 'utf8'), before)
  assert.equal(f.memory.size, 1)
  assert.equal((await f.get('weather/config')).usageToday.qweatherCalls, 2)
  await f.settings({ qweather: jwt })
  assert.equal(readFileSync(path, 'utf8').includes('PRIVATE KEY'), false)
  const cleared = await f.settings({ qweather: { clearSecret: true } })
  assert.equal(cleared.qweather.keySource, 'none')
  assert.equal(f.memory.size, 0)
})

test('JWT issuer is read from host credentials, persisted across reloads and overridden only for the probe', async () => {
  const f = fixture()
  const iss = 'Q123456789', override = 'Q987654321'
  f.ctx.credentials = { resolve: async name => ({ value: name === 'QWEATHER_ISS' ? ' Q000000000 ' : undefined }) }
  assert.equal((await f.get('weather/config')).qweather.iss, 'Q000000000')
  const saved = await f.settings({ provider: 'qweather', qweather: { ...jwt, iss: ' ' + iss + ' ' } })
  assert.equal(saved.qweather.iss, iss)
  const path = join(f.dataDir, 'weather.json')
  const before = readFileSync(path, 'utf8')
  assert.equal(JSON.parse(before).qweather.iss, iss)
  ambient.registerAmbientService(f.host, { ...f.net, credentialMemory: f.memory })
  assert.equal((await f.get('weather/config')).qweather.iss, iss)
  const sec = Math.floor(time / 1000)
  for (const [body, expected] of [[{ qweather: { iss: override } }, override], [{}, iss], [{ qweather: { iss: '' } }, 'Q000000000']]) {
    const start = f.net.calls.length
    assert.equal((await f.post('weather/test', body)).ok, true)
    const calls = f.net.calls.slice(start)
    assert.equal(calls.length, 2)
    for (const { headers } of calls) {
      const payload = headers.get('authorization').split('.')[1]
      assert.deepEqual(JSON.parse(Buffer.from(payload, 'base64url')), { iss: expected, sub: jwt.sub, iat: sec - 30, exp: sec + 900 })
    }
  }
  assert.equal(readFileSync(path, 'utf8'), before)
  assert.equal((await f.get('weather/config')).qweather.iss, iss)
  const cleared = await f.settings({ qweather: { iss: '' } })
  assert.equal(cleared.qweather.iss, 'Q000000000')
  assert.equal(cleared.qweather.hasPrivateKey, true)
})

test('switching hosts cannot reuse saved API keys or signing keys', async () => {
  for (const qweather of [credentials, jwt]) {
    const f = fixture()
    await f.settings({ provider: 'qweather', qweather })
    assert.equal((await f.post('weather/test', {})).ok, true)
    const patch = { qweather: { apiHost: 'other.example' } }
    assert.equal((await f.post('weather/test', patch)).ok, false)
    assert.equal(f.net.calls.length, 2)
    assert.equal(f.memory.size, 1)
    const saved = await f.settings(patch)
    assert.equal(saved.qweather.apiHost, 'other.example')
    assert.equal(saved.qweather.keySource, 'none')
    assert.equal(f.memory.size, 0)
    assert.equal((await f.post('weather/test', {})).ok, false)
    assert.equal(f.net.calls.length, 2)
  }
})

const assets = join(root, 'assets')
const sceneRequest = (path, headers) => new Request('https://fixture.invalid/api/kin/scene/' + path, { headers })
const asset = (path, dir = assets) => scenes.resolveSceneAssetRequest(sceneRequest(path), dir)
const size = bytes => [bytes.readUInt16LE(26) & 16383, bytes.readUInt16LE(28) & 16383]

test('manifest hash covers every exported file, all six desktop/mobile scenes and one shared seed', async () => {
  const dir = join(assets, 'scenes')
  const manifest = await asset('manifest').json()
  const digest = createHash('sha256')
  const paths = readdirSync(dir, { recursive: true }).filter(path => statSync(join(dir, path)).isFile()).sort()
  assert.equal(paths.length, 78)
  for (const path of paths) {
    if (path === 'manifest.json') continue
    const bytes = readFileSync(join(dir, path))
    digest.update(path).update(hash('sha256', bytes))
    if (path.endsWith('.webp')) {
      const depth = path.endsWith('/D.webp')
      assert.deepEqual(size(bytes), path === 'shared/seeds.webp' ? [1536,768]
        : path.startsWith('mobile/') ? [1440,depth ? 2700 : 900] : [2160,depth ? 4050 : 1350])
    }
  }
  assert.equal(digest.digest('hex').slice(0,10), manifest.assetHash)
  assert.equal(manifest.mobileTier, true)
  assert.equal(manifest.thumbs.length, 6)
  assert.equal(Object.keys(manifest.scenes).length, 6)
  for (const [scene, row] of Object.entries(manifest.scenes)) {
    assert.deepEqual(await asset('plate/' + scene + '/meta.json').json(), row.meta)
    if (scene.startsWith('spring')) assert.equal(row.meta.seeds, 'shared/seeds.webp')
    assert.equal(row.files.length, scene === 'winter-1' ? 7 : 5)
  }
  assert.equal(manifest.scenes['autumn-1'].meta.shader.sun, 1.3)
})

test('exact DSH routes before ready, query aliases, versions, conditional GET, tier and invalid paths', async () => {
  const routes = new Map()
  scenes.registerSceneRoutes({ route(path, handlers, options) {
    assert.ok(options.allowBeforeReady)
    assert.doesNotMatch(path, /:/)
    routes.set(path, handlers.GET)
  } }, assets)
  const names = new Set(['fonts', 'fonts/local'].flatMap(dir => {
    const folder = join(assets, dir)
    return existsSync(folder) ? readdirSync(folder).filter(name => /^[a-z0-9-]+\.woff2$/.test(name)) : []
  }))
  assert.equal(routes.size, 49 + names.size)
  for (const name of ['wenkai-lite-r1.woff2', 'zcool-kuaile-r1.woff2']) {
    const path = 'font/' + name
    const res = await routes.get('/api/kin/scene/' + path)(sceneRequest(path))
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'font/woff2')
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), readFileSync(join(assets, 'fonts', name)))
  }
  for (const [path, get] of routes) {
    if (/\/(plate|thumb|font)$/.test(path)) continue
    const res = await get(new Request('https://fixture.invalid' + path))
    assert.equal(res.status, 200, path)
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  }
  const plate = routes.get('/api/kin/scene/plate')
  const thumb = routes.get('/api/kin/scene/thumb')
  const font = routes.get('/api/kin/scene/font')
  const manifest = await routes.get('/api/kin/scene/manifest')(sceneRequest('manifest'))
  assert.equal(manifest.headers.get('cache-control'), 'private, max-age=300')
  const { assetHash } = await manifest.json()
  const path = 'plate?scene=autumn-1&file=D.webp&tier=m&v=' + assetHash
  const res = await plate(sceneRequest(path))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable')
  assert.deepEqual(size(Buffer.from(await res.arrayBuffer())), [1440,2700])
  const headers = { 'If-None-Match': res.headers.get('etag') }
  assert.equal((await plate(sceneRequest(path, headers))).status, 304)
  assert.equal(scenes.resolveSceneAssetRequest(sceneRequest('plate/autumn-1/D.webp', headers), assets).status, 200)
  const preview = await thumb(sceneRequest('thumb?file=winter-1.jpg&v=wrong'))
  assert.equal(preview.status, 200)
  assert.equal(preview.headers.get('content-type'), 'image/jpeg')
  assert.equal(preview.headers.get('cache-control'), 'private, max-age=3600')
  assert.equal(asset('plate/winter-1/meta.json?tier=m').status, 200)
  for (const bad of ['plate/summer-2/L.webp','plate/spring-1/N.webp','plate?scene=../spring-2&file=A.webp',
    'plate?scene=spring-1&file=%2e%2e%2fA.webp','plate?scene=spring-1&file=A.webp&file=D.webp',
    'plate/spring-1/%2e%2e%2fD.webp','font?file=..%2Fdemo.woff2','thumb?file=bad.jpg','shared/N.webp',
    'thumb?file=spring-1.jpg%00','plate?scene=winter-1&file=Z.webp','font?file=ABC.woff2']) {
    const [key, query] = bad.split('?')
    const response = query ? await ({ plate, thumb, font })[key](sceneRequest(bad)) : asset(bad)
    assert.equal(response.status, 404, bad)
  }
})

test('local font routes follow the manifest and reject unsafe files', async () => {
  const dir = mkdtempSync(join(temp, 'local-'))
  const local = join(dir, 'fonts', 'local')
  mkdirSync(local, { recursive: true })
  mkdirSync(join(dir, 'scenes'))
  writeFileSync(join(dir, 'scenes', 'manifest.json'), '{"fonts":{"wenkai":"public.woff2"}}')
  const tag = asset('manifest', dir).headers.get('etag')
  const name = 'muyao-softbrush-r1.woff2'
  writeFileSync(join(local, name), 'fixture')
  const routes = new Map()
  scenes.registerSceneRoutes({ route: (path, handlers) => routes.set(path, handlers.GET) }, dir)
  const get = routes.get('/api/kin/scene/font/' + name)
  assert.equal(await (await get(sceneRequest('font/' + name))).text(), 'fixture')
  const manifest = asset('manifest', dir)
  assert.notEqual(manifest.headers.get('etag'), tag)
  assert.deepEqual((await manifest.json()).fonts, { wenkai: 'public.woff2', 'muyao-softbrush': name })
  assert.equal(asset('font?file=..%2Flocal%2F' + name, dir).status, 404)
  symlinkSync(name, join(local, 'link.woff2'))
  assert.equal(asset('font/link.woff2', dir).status, 404)
  linkSync(join(local, name), join(local, 'copy.woff2'))
  assert.equal(asset('font/' + name, dir).status, 404)
  assert.equal(asset('manifest', dir).headers.get('etag'), tag)
})

test('legacy appearance fonts normalize without accepting arbitrary family names', async () => {
  const f = fixture()
  appearance.registerAppearanceRoutes(f.host, { availableFonts: () => ({}) })
  const set = fontPack => f.post('appearance', { livingGlass: { fontPack } })
  assert.equal((await set('native')).livingGlass.fontPack, 'sunny')
  assert.equal((await set('source-han')).livingGlass.fontPack, 'wenkai')
  await assert.rejects(set('comic-sans'), { status: 400 })
})

test('asset resolver refuses symbolic and hard links and falls back to full size for absent mobile files', async () => {
  const dir = mkdtempSync(join(temp,'assets-')), fonts = join(dir, 'fonts')
  mkdirSync(fonts)
  writeFileSync(join(fonts, 'demo.woff2'), 'font')
  const routes = new Map()
  scenes.registerSceneRoutes({ route: (path, handlers) => routes.set(path, handlers.GET) }, dir)
  assert.ok(routes.has('/api/kin/scene/font/demo.woff2'))
  const font = await routes.get('/api/kin/scene/font')(sceneRequest('font?file=demo.woff2'))
  assert.equal(font.status, 200)
  assert.equal(font.headers.get('content-type'), 'font/woff2')
  assert.equal(await font.text(), 'font')
  symlinkSync('demo.woff2', join(fonts, 'link.woff2'))
  assert.equal(asset('font/link.woff2', dir).status, 404)
  linkSync(join(fonts,'demo.woff2'), join(fonts,'copy.woff2'))
  assert.equal(asset('font/demo.woff2', dir).status, 404)
  const scene = join(dir,'scenes','winter-1')
  mkdirSync(scene, { recursive: true })
  writeFileSync(join(scene,'A.webp'), 'full')
  assert.equal(await asset('plate/winter-1/A.webp?tier=m', dir).text(), 'full')
})

test('session event commits ambient hints, restart hydrates them, both exclusion hooks merge without changing system text', async () => {
  const session = createTestSession(SessionId('ambient-session'))
  let line = '测试城晴', excluded, health = '', astronomy = ''
  function mount(recipient = 'person:person_a', current = session) {
    const listeners = new Map(), sections = []
    const ctx = {
      kin: {
        mind: { async call(action, args) { if (action === 'memory-context') excluded = args.exclude_source_ids; return {} } },
        nameOf: () => '测试员', dimensions: () => ({}), persona: () => '固定设定',
        scopeOf: () => ({ channel: 'app', recipient_person_id: recipient }),
        phoneHealth: () => health,
        excludedSourcesOf: id => new Set([id + '-local', 'shared']),
        forget: async () => {}, seen: () => 0, restsOf: () => new Set(), timeline: { mark() {} },
        erased: new Map(), summaries: new Map(), lastSources: new Map(), stepNotes: new Map(),
      },
      systemPrompt: { variable: (_,fn) => sections.push(fn), section: s => sections.push(s.text), getSectionOrder: () => 1 },
      effect: fn => fn(), plugin() {}, tools: { register() {} }, logger: () => ({ warn() {} }),
      get: k => k === 'kinAmbient' ? {
        cachedPrompt(id, coarse) {
          assert.equal(id, current.id)
          return { weather: coarse ? '测试城；阴 16°C' : line, astronomy: coarse ? '' : astronomy }
        },
      } : undefined,
      on: (event, fn) => { if (!listeners.has(event)) listeners.set(event, fn) },
    }
    preset.apply(ctx, { extraExcludedSources: id => [id + '-extra', 'shared'] })
    const system = () => sections.map(s => typeof s === 'function' ? s() : s).join('\n')
    const initial = system()
    return async () => {
      const msg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '测试环境上下文' }] })
      const decision = await listeners.get('agent/pre-step')({ agent: { session: current }, step: 1, signal: new AbortController().signal },
        () => ({ kind: 'continue', messages: [msg] }))
      for (const message of decision.messages) {
        current.append('user/message', message, { surfaceOp: 'append' })
        listeners.get('session/event')(current, current.eventAt(Number(current.seq) - 1))
      }
      assert.equal(system(), initial)
      assert.equal(decision.messages.at(-1), msg)
      if (recipient !== 'person:person_a') assert.doesNotMatch(JSON.stringify(decision.messages), /甲区|乙街|示例楼|健康记录/)
      return decision.messages.find(m => m.source.kind === 'kin-context')?.source.ambient
    }
  }
  const run = mount()
  assert.equal(await run(), line)
  assert.deepEqual(excluded, [session.id + '-extra','shared',session.id + '-local'])
  assert.equal(await run(), undefined)
  const restarted = mount()
  assert.equal(await restarted(), undefined)
  line = '测试城阴'
  assert.equal(await restarted(), line)
  line = ''
  assert.equal(await restarted(), undefined)
  line = '测试城阴'
  assert.equal(await restarted(), line)
  line = '测试城甲区乙街示例楼'
  health = '健康记录合成样本'
  assert.equal(await restarted(), line + '\n' + health)
  astronomy = '日落 18:00'
  assert.equal(await restarted(), astronomy)
  health = '健康记录 73'
  assert.equal(await restarted(), health)
  assert.equal(await mount()(), undefined)
  for (const recipient of ['group:test', 'person:demo']) {
    const other = mount(recipient, createTestSession(SessionId('scope-' + recipient.split(':')[1])))
    assert.equal(await other(), '测试城；阴 16°C')
  }
})

test('draft facts follow calendar with unchanged system, exploration reserves first slot and preserves changes', async () => {
  const { host, ctx, dataDir } = fixture()
  const prompts = []
  let text = '测试城多云', run, external
  const item = { bridge: 'ambient', text, label: '位置天色与预报', fetched_at: '2026-03-20T15:00:00.000Z' }
  const bridge = { captured_at: new Date(time).toISOString(), changes: ['变化'], items: Array.from({ length: 11 }, (_,i) => ({ text: String(i) })) }
  Object.assign(ctx, {
    effect() {}, kin: { persona: () => '固定设定', dimensions: () => ({}), nameOf: () => '测试员' },
    kinCalendar: { current: () => '日程示例' },
    kinAmbient: { promptLine: async scope => scope === 'draft' ? text : '', backgroundItem: async () => item },
    kinMcpBridges: { backgroundSnapshot: async () => bridge, backgroundSummary: async () => '桥接示例' },
    llm: { async *stream(req) {
      prompts.push(req)
      yield { type: 'text-delta', index: 0, text: '{"action":"wait"}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } },
  })
  Object.assign(host, {
    heartbeat: { note() {}, every: (_,fn) => { run = fn }, nudge() {} }, bridge: { serve() {} },
    mind: { call: async () => ({}), async run(action, args) {
      if (action === 'prepare-exploration') return { state: 'ready', brief: '示例', desire: { id: 'demo', topic: '示例' } }
      external = args.external_context
      return { state: 'complete' }
    } },
  })
  const occasion = { wishes: [], who: '测试员', scope: { channel: 'app', recipient_person_id: 'person:person_a' } }
  await contact.draft(host, occasion)
  text = '测试城大雨'
  await contact.draft(host, occasion)
  assert.equal(prompts[0].system, prompts[1].system)
  assert.match(prompts[0].messages[0].content[0].text, /日程示例\n\n测试城多云.*[\s\S]*桥接示例/)
  assert.match(prompts[1].messages[0].content[0].text, /测试城大雨/)
  text = '测试城甲区乙街示例楼'
  ctx.kinAmbient.snapshot = async () => ({
    location: { city: '测试城', district: '甲区', street: '乙街', poi: '示例楼', lat: 31.2345, lon: 121.6789 },
    now: { weather35: '大雨', tempC: 20 }, warnings: [], promptSummary: text,
  })
  const modes = []
  ctx.kinMcpBridges.backgroundSummary = async coarse => { modes.push(coarse); return '桥接示例' }
  await contact.draft(host, occasion)
  await contact.draft(host, { ...occasion, group: ['天气如何'], scope: { channel: 'wechat', recipient_person_id: 'group:test' } })
  assert.deepEqual(modes, [false, true])
  assert.match(JSON.stringify(prompts[2].messages), /甲区乙街示例楼/)
  const group = JSON.stringify(prompts[3].messages)
  assert.match(group, /测试城；大雨 20°C/)
  assert.match(group, /桥接示例/)
  assert.doesNotMatch(group, /甲区|乙街|示例楼|31\.2345|121\.6789/)
  mkdirSync(join(dataDir,'state'))
  writeFileSync(join(dataDir,'state','mind-exploration-request.json'), '{}')
  explore.exploring(host, async () => ({}))
  await run()
  assert.deepEqual(external, { ...bridge, items: [item, ...bridge.items.slice(0,9)] })
  ctx.kinMcpBridges = undefined
  assert.deepEqual(await ambient.ambientExternalSnapshot(ctx), { captured_at: item.fetched_at, items: [item] })
})

test('host credentials rotate before cache reuse and a probe on another host cannot reuse the key', async () => {
  const f = fixture()
  phone(f)
  const values = new Map([['QWEATHER_API_HOST', apiHost], ['QWEATHER_API_KEY', apiKey]])
  f.ctx.credentials = { resolve: async name => ({ value: values.get(name) }) }
  const conf = await f.get('weather/config')
  assert.equal(conf.qweather.keySource, 'env')
  assert.equal(conf.qweather.hasApiKey, true)
  assert.ok(!JSON.stringify(conf).includes(apiKey))
  assert.equal((await f.get('ambient')).source, 'qweather')
  const next = randomUUID()
  values.set('QWEATHER_API_KEY', next)
  await f.get('ambient')
  assert.equal(f.net.calls.length, 10)
  assert.equal(f.net.calls.at(-1).headers.get('X-QW-Api-Key'), next)
  const probe = await f.post('weather/test', { provider: 'qweather', qweather: { apiHost: 'other.example' } })
  assert.equal(probe.ok, false)
  assert.equal(f.net.calls.length, 10)
  assert.equal(f.memory.size, 0)
})

test('open-meteo alone, stale conditions within three hours, offline astronomy and recovery', async () => {
  const f = fixture()
  await f.settings({ provider: 'open-meteo', qweather: credentials })
  await f.post('appearance', { livingGlass: { manualLocation } })
  const first = await f.get('ambient')
  assert.equal(first.source, 'open-meteo')
  assert.equal(f.net.calls.length, 2)
  assert.match(first.promptSummary, /明早转小雨/)
  f.net.time += 1800_000
  const second = await f.get('ambient')
  assert.equal(f.net.calls.length, 3)
  assert.ok(f.net.calls.every(c => new URL(c.url).hostname.endsWith('.open-meteo.com')))
  f.net.offline = true
  f.net.time += 3600_000
  const stale = await f.get('ambient')
  assert.equal(stale.stale, true)
  assert.equal(stale.fetchedAt, second.fetchedAt)
  f.net.time += 3 * 3600_000
  const offline = await f.get('ambient')
  assert.equal(offline.ok, false)
  assert.equal(offline.now, null)
  assert.ok(offline.astronomy)
  f.net.offline = false
  const attempts = f.net.calls.length
  assert.equal((await f.get('ambient')).ok, false)
  assert.equal(f.net.calls.length, attempts)
  assert.equal((await f.get('ambient?force=1')).ok, true)
})

test('duplicate regional weather warnings deduplicate across QWeather fetch, prompt summary, coarse ambient and overlapping street/poi label', async () => {
  const f = fixture()
  const fix = phone(f)
  fix.street = '示例路'
  fix.poi = '示例路88号示例园区'
  f.net.warnings = [
    { ...active, id: 'city-cold', color: { code: 'blue' }, eventType: { name: '寒潮' }, headline: '测试城发布全市寒潮蓝色预警', expireTime: new Date(time + 3600_000).toISOString() },
    { ...active, id: 'dist-cold', color: { code: 'blue' }, eventType: { name: '寒潮' }, headline: '测试城发布城区寒潮蓝色预警', expireTime: new Date(time + 7200_000).toISOString() },
    { ...active, id: 'city-wind', color: { code: 'blue' }, eventType: { name: '大风' }, headline: '测试城发布全市大风蓝色预警', expireTime: new Date(time + 3600_000).toISOString() },
    { ...active, id: 'dist-wind', color: { code: 'yellow' }, eventType: { name: '大风' }, headline: '测试城发布城区大风黄色预警', expireTime: new Date(time + 3600_000).toISOString() },
  ]
  await f.settings({ qweather: credentials })
  const snap = await f.get('ambient')
  assert.deepEqual(snap.warnings.map(w => w.typeName + w.levelLabel), ['大风黄色', '寒潮蓝色'])
  assert.equal(snap.warnings.find(w => w.typeName === '寒潮').id, 'dist-cold')
  assert.equal(snap.location.label, '测试城示例区示例路88号示例园区')
  assert.match(snap.promptSummary, /预警：大风黄色预警、寒潮蓝色预警/)
  assert.doesNotMatch(snap.promptSummary, /寒潮蓝色预警、寒潮蓝色预警|示例路示例路/)
  const dupSnap = { ...snap, warnings: [...snap.warnings, { ...snap.warnings[1], id: 'extra-cold' }] }
  assert.equal(ambient.coarseAmbient(dupSnap, time), '测试城；晴 12°C；大风黄色预警；寒潮蓝色预警')
})
