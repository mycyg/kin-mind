import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { build } from 'esbuild'

const dir = mkdtempSync(join(import.meta.dirname, '.test-r2-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'api.mjs')
const modules = ['ambient', 'appearance', 'weather-qweather', 'weather-openmeteo', 'phone-relay/index',
  'credential-store', 'channels/voice', 'contact/index', 'models', 'steward/orchestrator-config']
await build({ stdin: { loader: 'ts', resolveDir: join(import.meta.dirname, '../src'),
  contents: [...modules.map(m => "export * from './" + m + ".ts'"), "export {registerLivingRoutes, sleepPage} from './index.ts'"].join('\n') },
  bundle: true, platform: 'node', format: 'esm', packages: 'external', outfile })
const api = await import(outfile)
function fixture() {
  const dataDir = mkdtempSync(join(dir, 'case-'))
  const ctx = { get: k => ctx[k], provide: (k, v) => { ctx[k] = v } }
  const routes = {}
  const file = name => join(dataDir, name)
  return { ctx, file, routes, config: { dataDir }, log() {}, body: async b => b,
    load: (name, fallback) => existsSync(file(name)) ? JSON.parse(readFileSync(file(name))) : fallback,
    route: (name, handlers) => { routes[name.slice(9)] = handlers } }
}

test('cold chat reads immediately, shares a pending fix and respects all three location policies', async () => {
  const h = fixture()
  let count = 0, stale = false
  const gate = Promise.withResolvers()
  h.ctx.kinMcpBridges = { listReadOnlyBridges: async () => [{ id: 'phone', tools: [{ name: 'phone_location' }] }],
    async callReadOnlyTool() {
      count++
      await gate.promise
      return { ok: true, lat: 31, lon: 120, city: '手机城', precision_mode: 'coarse', stale }
    } }
  const service = api.registerAmbientService(h, { credentialMemory: new Map(), fetch: async () => Response.error() })
  api.registerAppearanceRoutes(h)
  const manualLocation = { lat: 10, lon: 20, city: '手动城', tz: 'UTC' }
  await h.routes.appearance.POST({ livingGlass: { manualLocation } })
  for (let i = 0; i < 10; i++) assert.equal(service.cachedPrompt('s', false).weather, '')
  await tick()
  assert.equal(count, 1)
  gate.resolve()
  assert.equal((await service.snapshot()).location.source, 'phone-bridge')
  assert.match(service.cachedPrompt('s', false).weather, /手机城/)
  assert.ok(service.cachedPrompt('s', false).astronomy)
  stale = true
  assert.equal((await service.snapshot()).location.city, '手动城')
  const calls = count
  assert.equal((await h.routes.ambient.POST({ locationSource: 'manual' })).location.city, '手动城')
  assert.equal(count, calls)
  assert.equal((await h.routes.appearance.GET()).locationSource, 'manual')
  h.ctx.kinMcpBridges = undefined
  await h.routes.appearance.POST({ locationSource: 'phone' })
  assert.equal((await service.snapshot()).location, null)
})

test('negative weather caches back off per provider, manual refresh and invalidation bypass them', async () => {
  for (const status of [401, 403, 404, 503, 0]) {
    let calls = 0, now = 1
    const deps = { now: () => now, fetch: async () => {
      calls++
      if (!status) throw Error('offline')
      return new Response(null, { status })
    } }
    const client = status && status < 500 ? new api.QWeatherClient({
      apiHost: 'abc.re.qweatherapi.com', authMode: 'apikey', apiKey: 'synthetic',
    }, deps) : new api.OpenMeteoClient(deps)
    const run = (forceRefresh = false) => assert.rejects(client.fetch(api.roundForWeatherApi(30, 120), { forceRefresh }))
    for (const minutes of [5, 15, 60]) {
      const before = calls
      await run()
      assert.ok(calls > before)
      const after = calls
      now += minutes * 60000 - 1
      await run()
      assert.equal(calls, after)
      now++
    }
    await run()
    const before = calls
    await run(true)
    assert.ok(calls > before)
    client.invalidate()
    const reset = calls
    await run()
    assert.ok(calls > reset)
  }
})

test('health cache refreshes once and owner-state passes structured metrics and tag, respecting pause', async () => {
  const h = fixture(), calls = []
  const health = { steps: 7, heartRate: { value: 71 }, sleep: { totalMinutes: 310 }, restingHeartRate: 82,
    oxygenSaturation: 97, activity: { activeMinutes: 6 } }
  let forwarded, paused = false
  h.mind = { call: async (_, input) => {
    if (input.phone) forwarded = input.phone
    if (input.action === 'opt-out-today') paused = input.enabled
    return { doNotReadToday: paused }
  } }
  h.ctx.kinMcpBridges = { statuses: () => [{ connected: true, id: 'phone', toolNames: ['phone_status', 'phone_health'] }],
    callReadOnlyTool: async (_, name) => {
      calls.push(name)
      const sample = name === 'phone_health' ? { payload: health } : { status: { context_tag: 'commute' }, telemetry_age_sec: 5 }
      return { ok: true, text: JSON.stringify(sample) }
    } }
  const read = api.registerLivingRoutes(h, {}).cached
  assert.equal(read(), '')
  assert.equal(read(), '')
  await tick()
  assert.match(read(), /71/)
  assert.deepEqual(calls, ['phone_health'])
  await h.routes['owner-state'].GET(new Request('https://host.invalid'))
  assert.deepEqual(forwarded.health, health)
  assert.equal(forwarded.context_tag, 'commute')
  h.body = async request => request.body
  await h.routes['owner-state'].POST({ method: 'POST', body: { action: 'opt-out-today', enabled: true } })
  assert.equal(read(), '')
})

test('relay migration exposes only the origin and pin, protects a host token and respects existing settings', async t => {
  const h = fixture(), memory = new Map()
  const store = new api.CredentialStore(h.ctx, memory)
  const row = { id: 'kin-phone', url: 'https://bridge.invalid/mcp/private?key=hidden', tlsPinSha256: 'ab'.repeat(32) }
  const load = h.load
  h.load = (name, fallback) => name === 'mcp-bridges.json' ? [row] : load(name, fallback)
  const env = process.env.BRIDGE_KIN_TOKEN
  delete process.env.BRIDGE_KIN_TOKEN
  t.after(() => { if (env !== undefined) process.env.BRIDGE_KIN_TOKEN = env })
  const relay = new api.PhoneRelay(h, store)
  row.background = { enabled: false }
  row.secret = 'unrelated-mcp-secret'
  row.headers = { Authorization: 'Bearer unrelated' }
  await relay.seedFromMcpBridge()
  assert.equal(existsSync(h.file('phone-relay.json')), false)
  assert.deepEqual(relay.status().prefillFromMcpBridge, { baseUrl: 'https://bridge.invalid', tlsPinSha256: row.tlsPinSha256 })
  row.hostToken = 'synthetic-host'
  await relay.seedFromMcpBridge()
  const config = load('phone-relay.json')
  assert.equal(config.enabled, true)
  assert.equal(await store.read(config.tokenRef), row.hostToken)
  assert.doesNotMatch(JSON.stringify([config, relay.status(), relay.view()]), /hidden|synthetic-host/)
  row.url = 'https://other.invalid/'
  const existing = new api.PhoneRelay(h, store)
  await existing.seedFromMcpBridge()
  assert.deepEqual(load('phone-relay.json'), config)
})

test('permanent model errors skip repeat calls and a turn spends at most six generations', async () => {
  const calls = []
  const routes = Array.from({ length: 8 }, (_, i) => ({ provider: 'test', model: String(i) }))
  const model = new api.KinModel({ llm: { async *stream({ model }) {
    calls.push(model)
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', status: [401, 403, 404][+model % 3], message: 'denied' } } }
  } } }, () => routes)
  const input = { model: 'task', messages: [], signal: new AbortController().signal }
  for (let i = 0; i < 2; i++) await Array.fromAsync(model.stream(input))
  assert.deepEqual(calls, ['0', '1', '2', '3', '4', '5'])
  routes.length = 3
  calls.length = 0
  input.signal = new AbortController().signal
  for (let i = 0; i < 2; i++) await Array.fromAsync(model.stream(input))
  assert.deepEqual(calls, ['0', '1', '2'])
  assert.equal(api.defaultOrchestratorConfig().kinApprovalPolicy, 'commander-full')
})

test('voice provider requests stop when their caller aborts', async t => {
  t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })))
  for (const [fn, input] of [[api.synthesizeDeepSeekWav, '测试'], [api.hearDeepSeek, Buffer.from('OggS')]]) {
    const cancel = new AbortController()
    const pending = fn(input, { apiKey: 'synthetic', signal: cancel.signal })
    cancel.abort()
    await assert.rejects(pending, { name: 'AbortError' })
  }
})


test('people route rejects stale writes and advances versions for legacy saves', async () => {
  const h = fixture()
  Object.assign(h.ctx, { on() {}, effect() {}, inject() {} })
  Object.assign(h, { introduce() {}, save() {}, conversations: () => ({}), heartbeat: { every() {} }, onForgot() {} })
  api.contact(h)
  const { GET, POST } = h.routes.people
  const { people, groups, configVersion } = await GET()
  const data = { people, groups }
  assert.equal((await POST({ ...data, expectedConfigVersion: configVersion })).configVersion, configVersion + 1)
  const stale = await POST({ ...data, expectedConfigVersion: configVersion })
  assert.equal(stale.status, 409)
  assert.equal((await stale.json()).code, 'config-version-conflict')
  assert.equal((await POST(data)).configVersion, configVersion + 2)
  assert.equal((await GET()).configVersion, configVersion + 2)
})

test('successful tool steps can continue on the fallback after a permanent failure', async () => {
  const calls = []
  const model = new api.KinModel({ llm: { async *stream({ model }) {
    calls.push(model)
    if (model === 'primary') throw Object.assign(new Error('denied'), { status: 403 })
    yield { type: 'block-end', block: { type: 'tool-call', id: 'call', name: 'read', arguments: '{}' } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  } } }, () => ['primary', 'backup'].map(model => ({ provider: 'test', model })))
  const input = { model: 'task', messages: [], signal: new AbortController().signal }
  for (let i = 0; i < 7; i++) {
    const output = await Array.fromAsync(model.stream(input))
    assert.equal(output.at(-1).reason.kind, 'tool-calls')
  }
  assert.deepEqual(calls, ['primary', ...Array(7).fill('backup')])
})

test('preview stays under 40 KB and advances by returned rows with raw or paginated input', () => {
  const archive_proposed = Array.from({length: 100}, (_, i) => ({original_id: String(i), content: '雨'.repeat(52000)}))
  const raw = { examined: 200, archive_proposed, kept_ids: Array(100).fill('sample') }
  const first = api.sleepPage(raw, 3, 90, 2000)
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 40000)
  assert.equal(first.kept_count, 100)
  assert.deepEqual(first.kept_ids, [])
  assert.equal(first.archive_proposed[0].original_id, '3')
  assert.ok(first.archive_proposed[0].content.endsWith('…'))
  assert.equal(first.has_more, true)
  const offset = 3 + first.archive_proposed.length
  const last = api.sleepPage({...raw, archive_proposed: archive_proposed.slice(offset), offset, archive_total: 100}, offset, 30, 280)
  assert.equal(last.archive_proposed[0].original_id, String(offset))
})

test('a single oversized source list survives preview paging without blocking the next row', () => {
  const source_ids = Array.from({length: 2500}, (_, i) => 'synthetic_source_' + i)
  const row = {content: '内部工具记录', original_id: 'm1', source_ids}
  const raw = {archive_proposed: [row, {original_id:'m2', content:'纸鹤'}]}
  const first = api.sleepPage(raw, 0, 2, 280)
  assert.deepEqual(first.archive_proposed, [row])
  assert.equal(first.has_more, true)
  assert.equal(api.sleepPage(raw, 1, 2, 280).archive_proposed[0].original_id, 'm2')
})

test('living reads share work, revalidate in background and respect refresh, date and writes', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: +new Date(2031, 0, 1, 12) })
  const h = fixture()
  h.body = async request => request.body
  let days = 0, reads = 0
  h.conversations = () => ({})
  h.mind = { call: async action => action === 'day-timeline'
    ? { snapshots: [], moments: [], as_of: ++days }
    : { doNotReadToday: false, revision: ++reads } }
  api.registerLivingRoutes(h, {})
  const get = (name, query = '') => h.routes[name].GET(new Request('https://host.invalid/' + name + query))
  await Promise.all([get('owner-state'), get('owner-state')])
  const before = reads
  assert.equal(before, 2) // One opt-out probe and one shared state read.
  await get('owner-state')
  assert.equal(reads, before)
  await get('owner-state', '?refresh=1')
  assert.equal(reads, before + 1)
  const day = () => get('day-timeline', '?date=2031-01-01')
  assert.equal((await day()).asOf, 1)
  t.mock.timers.tick(61000)
  assert.equal((await day()).asOf, 1)
  await tick()
  assert.equal((await day()).asOf, 2)
  await get('day-timeline', '?date=2031-01-02')
  assert.equal(days, 3)
  await h.routes['owner-state'].POST({method:'POST', body:{action:'clear-correction'}})
  assert.equal((await day()).asOf, 4)
  const other = fixture()
  other.conversations = h.conversations
  other.mind = h.mind
  api.registerLivingRoutes(other, {})
  const request = new Request('https://host.invalid/day-timeline?date=2031-01-01')
  assert.equal((await other.routes['day-timeline'].GET(request)).asOf, 5)
  t.mock.timers.setTime(+new Date(2031, 0, 1, 23, 59, 58))
  await get('owner-state')
  const yesterday = reads
  await day()
  t.mock.timers.tick(3000)
  await get('owner-state')
  assert.ok(reads > yesterday)
  assert.equal((await day()).asOf, 7)
})
