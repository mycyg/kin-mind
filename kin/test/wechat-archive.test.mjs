import { after, before, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const exec = promisify(execFile)
const root = resolve(import.meta.dirname, '..')
const output = mkdtempSync(join(root, '.test-wechat-'))
const savedKey = process.env.KIN_WECHAT_DB_KEY
let archive, preset, helpers, watch, explore, create, work, Heartbeat, Mind, timeoutOf
before(async () => {
  delete process.env.KIN_WECHAT_DB_KEY
  const files = ['wechat-archive/index', 'wechat-archive/preset', 'steward/helpers', 'steward/workspace-watch',
    'steward/explore', 'steward/create', 'steward/work', 'heartbeat', 'mind']
  await build({
    entryPoints: files.map((name) => join(root, 'src', name + '.ts')), outdir: output,
    format: 'esm', platform: 'node', bundle: true, splitting: true, packages: 'external',
  })
  ;[archive, preset, helpers, watch, explore, create, work, { Heartbeat }, { Mind, timeoutOf }] = await Promise.all(
    files.map((name) => import(pathToFileURL(join(output, name + '.js')).href)))
})
after(() => {
  if (savedKey !== undefined) process.env.KIN_WECHAT_DB_KEY = savedKey
  rmSync(output, { recursive: true, force: true })
})

const conv = 'wxconv_test'
const event = { event_id: 'wxev_1', title: '样张核对', status: 'pending', summary: '核对版次' }
const thread = [{ conv_id: conv, msg_id: 'm1', text: '样张甲' }, { conv_id: conv, msg_id: 'm2', text: '样张乙' }]
const pulse = { active_events: [event] }
function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'kin-wechat-'))
  const routes = new Map(), bridge = new Map(), lanes = new Map(), effects = [], events = new Map(), calls = []
  const file = (name) => join(dataDir, name)
  const state = { tier: 'off', pulse }
  const ctx = {
    provide(name, service) { this[name] = service },
    get(name) { return this[name] },
    effect(fn) { effects.push(fn()) },
    on(name, fn) { events.set(name, fn) },
  }
  const host = {
    ctx, config: { dataDir }, file, ready: Promise.resolve(), ms: (n) => n,
    load: (name, empty) => existsSync(file(name)) ? JSON.parse(readFileSync(file(name), 'utf8')) : empty,
    save: (name, value) => writeFileSync(file(name), JSON.stringify(value)),
    route: (path, handlers) => routes.set(path, handlers), body: (request) => request.json(), log() {},
    bridge: {
      url: Promise.resolve('http://127.0.0.1:9876/v1'), key: randomBytes(32).toString('hex'),
      serve(path, handler) { bridge.set(path, handler); return () => bridge.delete(path) },
    },
    heartbeat: {
      every: (name, fn, opts) => lanes.set(name, { fn, opts }), note() {}, nudge() {},
    },
    mind: {
      async call(action, args = {}) {
        calls.push({ action, args })
        const conversations = [{ conv_id: conv, tier: state.tier, display_name: '排版' }]
        switch (action) {
          case 'wechat-archive-status':
            return {
              stats: { conversations_query: Number(state.tier === 'query'), conversations_memory: Number(state.tier === 'memory') },
              keyHex: args.config.key_hex, nested: { key_hex: args.config.key_hex },
              last_error: args.config.key_hex ? '模拟异常 ' + args.config.key_hex : null,
            }
          case 'wechat-archive-discover': return { conversations }
          case 'wechat-archive-set-tier':
            state.tier = args.tier
            return { ok: true, conv_id: conv, tier: args.tier }
          case 'wechat-archive-query':
            if (args.op === 'list') return { conversations: args.include_off || state.tier !== 'off' ? conversations : [] }
            if (args.op === 'events') return { events: [event] }
            if (args.op === 'event_detail') return args.event_id === event.event_id ? { event } : {}
            if (args.op === 'thread') return { messages: thread }
            if (args.op === 'search') return { hits: args.query === '空' ? [] : [{ ...thread[0], wxid: 'wxid_test', sender_name: 'wxid_test',
              text: args.query === '长' ? '字'.repeat(26000) : '样张甲' }] }
            if (args.op === 'file_context') return { matches: [{ file: { conv_id: conv, msg_id: 'm2', file_name: '稿件.pdf' }, context: thread }] }
            break
          case 'wechat-archive-event-update':
            return { event: { ...event, title: args.title ?? event.title, status: args.status ?? event.status,
              summary: args.summary ?? event.summary, config: args.config } }
          case 'wechat-archive-event-merge':
            return { ...event, event_id: args.target_event_id, title: args.title, status: args.status, config: args.config }
        }
        throw new Error('unexpected call: ' + action)
      },
      async run(action, args) {
        calls.push({ action, args })
        if (action === 'wechat-archive-sync') return { pulse: state.pulse, messages_added: 2 }
        if (action === 'wechat-archive-eventize') return { pulse: state.pulse, config: args.config }
        if (action === 'wechat-archive-purge') return { purged: true, deleted_messages: 2 }
        if (action === 'wechat-archive-backfill') return { conv_id: conv, messages_added: 1 }
        throw new Error('unexpected run: ' + action)
      },
    },
  }
  const dispose = () => { for (const cleanup of effects.splice(0).reverse()) cleanup?.() }
  t.after(() => { dispose(); rmSync(dataDir, { recursive: true, force: true }) })
  const service = archive.wechatArchive(host)
  const request = (name, body, method = body === undefined ? 'GET' : 'POST') => {
    const url = new URL('/api/kin/wechat-archive/' + name, 'http://localhost')
    return routes.get(url.pathname)[method](new Request(url, { method, body: JSON.stringify(body) }))
  }
  const enable = async () => {
    await request('config', { enabled: true })
    await request('tier', { convId: conv, tier: 'query' })
  }
  return { host, ctx, state, file, service, request, enable, calls, lanes, bridge, events, dispose }
}

const post = (access, body, token = access.token) => fetch(access.url, {
  method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(body),
})
const cli = (access, ...args) => exec(process.execPath, [access.cliPath, ...args], {
  env: { KIN_WECHAT_URL: access.url, KIN_WECHAT_TOKEN: access.token },
})

it('normalizes partial settings, persists privately and never returns the stored or environment key', async (t) => {
  const { service, request, file, calls, host } = fixture(t)
  const defaults = (await request('config')).config
  assert.deepEqual([defaults.pollMinutes, defaults.backfillDays, defaults.multimodal.imageDailyLimit, defaults.hasKey], [5, 30, 30, false])
  host.save('explore-workspace.json', { enabled: true, roots: [file('docs')] })
  const secret = randomBytes(32).toString('hex')
  const saved = await request('config', {
    enabled: true, adapter: 'wxr_sqlite', dbPath: 'example.db', keyHex: secret, pollMinutes: 0, backfillDays: 999,
    multimodal: { voiceAsr: false, imageDailyLimit: -1 }, eventizeEnabled: false,
  })
  assert.equal(saved.saved, true)
  assert.equal(saved.config.hasKey, true)
  assert.equal('keyHex' in saved.config, false)
  assert.equal(saved.config.pollMinutes, 2)
  assert.equal(saved.config.backfillDays, 365)
  assert.equal(saved.config.multimodal.imageDailyLimit, 0)
  const updated = await request('config', { pollMinutes: 99, backfillDays: 0, multimodal: { imageDailyLimit: 300 } })
  assert.equal(updated.config.multimodal.voiceAsr, false)
  assert.equal(updated.config.multimodal.imageDailyLimit, 200)
  assert.deepEqual([updated.config.pollMinutes, updated.config.backfillDays], [60, 1])
  const configFile = file('wechat-archive.json')
  assert.equal(statSync(configFile).mode & 0o777, 0o600)
  assert.equal(JSON.parse(readFileSync(configFile)).keyHex, secret)
  const status = await request('status')
  for (const value of [saved, updated, await request('config'), status, service.publicConfig()]) {
    assert.doesNotMatch(JSON.stringify(value), /key_?hex/i)
    assert.ok(!JSON.stringify(value).includes(secret))
  }
  const core = calls.at(-1).args.config
  assert.equal(core.key_hex, secret)
  assert.equal(core.db_path, 'example.db')
  assert.equal(core.asr_endpoint, 'http://127.0.0.1:9876/v1/kin/asr')
  assert.equal(core.multimodal.voice_asr, false)
  assert.equal(core.eventize_enabled, false)
  assert.deepEqual(core.workspace_roots, [file('docs')])
  assert.equal((await request('config', { clearKey: true })).config.hasKey, false)
  assert.equal('keyHex' in JSON.parse(readFileSync(configFile)), false)
  process.env.KIN_WECHAT_DB_KEY = secret
  try {
    assert.equal(service.publicConfig().hasKey, true)
    assert.ok(!JSON.stringify(await request('status')).includes(secret))
    assert.equal(calls.at(-1).args.config.key_hex, secret)
    assert.ok(!readFileSync(configFile, 'utf8').includes(secret))
  } finally { delete process.env.KIN_WECHAT_DB_KEY }
})

it('passes a separate event cadence to Core and only forces eventization on an explicit sync request', async (t) => {
  const { service, request, enable, calls, lanes } = fixture(t)
  assert.equal(service.publicConfig().eventizeMinutes, 30)
  assert.equal((await request('config', { eventizeMinutes: 1 })).config.eventizeMinutes, 10)
  assert.equal((await request('config', { eventizeMinutes: 300 })).config.eventizeMinutes, 240)
  await request('config', { eventizeMinutes: 45 })
  await enable()
  await lanes.get('wechat-sync').fn()
  await request('sync', undefined, 'POST')
  await request('sync', { forceEventize: 'true' })
  await request('sync', { forceEventize: true })
  const syncs = calls.filter((call) => call.action === 'wechat-archive-sync')
  assert.deepEqual(syncs.map(({ args: { config, ...params } }) => {
    assert.equal(config.eventize_minutes, 45)
    assert.equal(config.poll_minutes, 5)
    return params
  }), [{}, {}, {}, { force_eventize: true }])
})

it('reads and edits an archive event, forwards only patch fields and invalidates the previous pulse', async (t) => {
  const { service, request, enable, calls } = fixture(t)
  await enable()
  await request('sync', {})
  const eventId = event.event_id
  const before = calls.length
  for (const name of ['event', 'event?eventId=%20']) await assert.rejects(request(name), { status: 400 })
  for (const patch of [{}, { eventId: ' ' }, { eventId, status: 'closed' }, { eventId, status: null }]) {
    await assert.rejects(request('event/update', patch), { status: 400 })
  }
  assert.equal(calls.length, before)
  assert.deepEqual(await request('event?eventId=missing'), { event: null })
  assert.deepEqual(await request('event?eventId=' + eventId), { event })
  assert.equal(calls.at(-1).args.op, 'event_detail')
  assert.equal(calls.at(-1).args.event_id, eventId)
  assert.deepEqual(service.pulseSnapshot(), pulse)
  const timeline = [{ at: '2026-01-01T12:00:00Z', note: '已校对' }]
  const edited = await request('event/update', {
    eventId: ' ' + eventId, title: '校对完成', status: 'resolved', summary: '已核对版次', keyDecisions: ['保留第二版'],
    openItems: [], relatedFiles: ['样张.pdf'], timeline, addProgress: { note: '已定稿' }, changeNote: '校对结果', all: true,
  })
  assert.deepEqual(edited, { ok: true, event: { ...event, title: '校对完成', status: 'resolved', summary: '已核对版次' } })
  assert.equal(service.pulseSnapshot(), null)
  assert.equal(calls.at(-1).action, 'wechat-archive-status')
  assert.equal(calls.at(-2).action, 'wechat-archive-event-update')
  const { config, ...patch } = calls.at(-2).args
  assert.equal(config.eventize_minutes, 30)
  assert.deepEqual(patch, {
    event_id: eventId, title: '校对完成', status: 'resolved', summary: '已核对版次', key_decisions: ['保留第二版'],
    open_items: [], related_files: ['样张.pdf'], timeline, add_progress: { note: '已定稿' }, change_note: '校对结果',
  })
  await request('event/update', { eventId, addProgress: { note: '已归档' } })
  const { config: _, ...progress } = calls.at(-2).args
  assert.deepEqual(progress, { event_id: eventId, add_progress: { note: '已归档' } })
})

it('rejects invalid merge sources before writing and clears the pulse after a successful merge', async (t) => {
  const { service, request, enable, calls } = fixture(t)
  await enable()
  await request('sync', {})
  const targetEventId = event.event_id
  const before = calls.length
  await assert.rejects(request('event/merge', { targetEventId: ' ', sourceEventIds: ['wxev_2'] }), { status: 400 })
  for (const sourceEventIds of [undefined, 'wxev_2', [], [' '], ['wxev_2', 3], ['wxev_2', 'wxev_2'], ['wxev_2', ' ' + targetEventId]]) {
    await assert.rejects(request('event/merge', { targetEventId, sourceEventIds }), { status: 400 })
  }
  assert.equal(calls.length, before)
  assert.deepEqual(service.pulseSnapshot(), pulse)
  const merged = await request('event/merge', {
    targetEventId, sourceEventIds: ['wxev_2 ', 'wxev_3'], title: '样张汇总', status: 'ongoing',
    summary: '两轮校对', progressNote: '合并同一稿件',
  })
  assert.deepEqual(merged, {
    ok: true, event: { ...event, title: '样张汇总', status: 'ongoing' }, mergedIds: ['wxev_2', 'wxev_3'],
  })
  assert.equal(service.pulseSnapshot(), null)
  assert.equal(calls.at(-1).action, 'wechat-archive-status')
  assert.equal(calls.at(-2).action, 'wechat-archive-event-merge')
  const { config, ...args } = calls.at(-2).args
  assert.equal(config.eventize_minutes, 30)
  assert.deepEqual(args, {
    target_event_id: targetEventId, source_event_ids: ['wxev_2', 'wxev_3'], title: '样张汇总',
    status: 'ongoing', summary: '两轮校对', progress_note: '合并同一稿件',
  })
})

it('runs manual eventization in a worker and refreshes only the pulse returned by Core', async (t) => {
  const { service, request, enable, calls, state } = fixture(t)
  assert.equal(timeoutOf('wechat-archive-eventize'), 360_000)
  await enable()
  assert.deepEqual(await request('eventize', undefined, 'POST'), { ok: true, report: { pulse } })
  assert.equal(calls.at(-1).action, 'wechat-archive-status')
  assert.equal(calls.at(-2).action, 'wechat-archive-eventize')
  assert.equal(calls.at(-2).args.consolidate, undefined)
  assert.equal(calls.at(-2).args.config.eventize_minutes, 30)
  assert.deepEqual(service.pulseSnapshot(), pulse)
  state.pulse = undefined
  await request('eventize', { consolidate: 'true' })
  assert.equal(calls.at(-2).args.consolidate, undefined)
  assert.deepEqual(service.pulseSnapshot(), pulse)
  await request('eventize', { consolidate: false })
  assert.equal(calls.at(-2).args.consolidate, false)
  state.pulse = null
  await request('eventize', { consolidate: true })
  assert.equal(calls.at(-2).args.consolidate, true)
  assert.equal(service.pulseSnapshot(), null)
})

it('isolates bearer grants, filters arguments, rejects writes and records only actual sources', async (t) => {
  const { host, service, enable, calls, request } = fixture(t)
  await enable()
  const a = await service.issueScopedAccess('one', { recordReceipts: true })
  const b = await service.issueScopedAccess('two')
  assert.match(a.url, /^http:\/\/127\.0\.0\.1:\d+\/query$/)
  assert.notEqual(a.token, b.token)
  assert.equal((await post(a, { op: 'list' }, host.bridge.key)).status, 401)
  assert.equal((await post(a, { op: 'list' }, 'invalid')).status, 401)
  for (const op of ['purge', 'sync', 'pulse', 'set-tier', 'backfill', 'event-update', 'event-merge', 'eventize']) {
    assert.equal((await post(a, { op })).status, 400, op)
  }
  assert.equal((await fetch(new URL('/v1/messages', a.url), { method: 'POST' })).status, 404)
  assert.equal((await post(a, { op: 'list', include_off: true, config: { enabled: false }, all: true })).status, 200)
  assert.deepEqual(Object.keys(calls.at(-1).args).sort(), ['config', 'op'])
  assert.equal(calls.at(-1).args.config.enabled, true)
  assert.equal((await post(a, { op: 'search', query: '空' })).status, 200)
  assert.equal(a.receipts().length, 0)
  const cases = [
    [{ op: 'event_detail', event_id: event.event_id }, 'wechat://event/wxev_1'],
    [{ op: 'events' }, 'wechat://event/wxev_1'],
    [{ op: 'search', query: '样张' }, 'wechat://thread/wxconv_test/m1'],
    [{ op: 'thread', conv_id: conv }, 'wechat://thread/wxconv_test/m1..m2'],
    [{ op: 'file_context', file_name: '稿件' }, 'wechat://file/wxconv_test/m2'],
  ]
  for (const [body, locator] of cases) {
    const response = await post(a, body)
    assert.equal(response.status, 200)
    const value = await response.json()
    assert.equal(value.locator, locator)
    assert.doesNotMatch(JSON.stringify(value), /wxid/i)
    const read = a.receipts().at(-1)
    assert.equal(read.locator, locator)
    assert.ok(read.call && read.title && read.text && Date.parse(read.at))
  }
  assert.equal(a.receipts().length, cases.length)
  a.revoke()
  assert.equal((await post(a, { op: 'list' })).status, 401)
  assert.equal((await post(b, { op: 'events' })).status, 200)
  assert.deepEqual(b.receipts(), [])
  await request('config', { enabled: false })
  assert.equal((await post(b, { op: 'events' })).status, 401)
})

it('runs all six CLI commands as real Node children with history, range, limits and revocation', async (t) => {
  const { enable, service, calls } = fixture(t)
  await enable()
  const access = await service.issueScopedAccess('child', { recordReceipts: true })
  assert.equal(realpathSync(access.cliPath), realpathSync(join(root, 'scripts/wechat-query.mjs')))
  for (const [args, expected] of [
    [['--list'], { op: 'list' }],
    [['--events', '--query', '样张', '--status', 'pending', '--limit', '3'], { op: 'events', query: '样张', status: 'pending', limit: 3 }],
    [['--event', 'wxev_1'], { op: 'event_detail', event_id: 'wxev_1' }],
    [['--search', '样张', '--conv', conv, '--from', '2026-01-01', '--to', '2026-01-30', '--sender', '甲', '--history'],
      { op: 'search', query: '样张', conv_id: conv, start: '2026-01-01', end: '2026-01-30', sender: '甲', include_history: true }],
    [['--thread', conv, '--around', 'm2'], { op: 'thread', conv_id: conv, around_msg_id: 'm2' }],
    [['--file', '稿件.pdf', '--limit', '1'], { op: 'file_context', file_name: '稿件.pdf', limit: 1 }],
  ]) {
    const { stdout, stderr } = await cli(access, ...args)
    assert.equal(stderr, '')
    assert.ok(Object.keys(JSON.parse(stdout)).length)
    assert.doesNotMatch(stdout, /wxid|key_hex|KIN_WECHAT_TOKEN/i)
    const { config, ...params } = calls.at(-1).args
    assert.deepEqual(params, expected)
  }
  const long = await cli(access, '--search', '长')
  assert.ok(long.stdout.length <= 24000)
  assert.match(long.stdout, /截断/)
  access.revoke()
  await assert.rejects(cli(access, '--list'), (e) => e.code !== 0 && /401/.test(e.stderr))
})

it('guards archive files, sidecars and shadow/vector directories even under allowed roots', (t) => {
  const { file } = fixture(t)
  const allowed = file('docs')
  mkdirSync(allowed)
  const opts = { dataDir: file('other'), readOnlyRoots: [allowed], writableDirs: [] }
  for (const name of ['wechat-archive.json', 'wechat-archive.sqlite3', 'wechat-archive.sqlite3-wal',
    'wechat-archive.sqlite-shm', 'wechat-shadow', 'wechat-vectors']) {
    const path = join(allowed, name)
    if (name.includes('.')) writeFileSync(path, 'synthetic')
    else {
      mkdirSync(path)
      writeFileSync(join(path, 'sample.md'), 'synthetic')
      assert.equal(watch.isSafeReadablePath(join(path, 'sample.md'), [path]).ok, false)
    }
    assert.equal(watch.isSafeReadablePath(path, [allowed]).ok, false, name)
    assert.equal(helpers.checkSafeBashCommand('cat "' + path + '"', opts).ok, false, name)
  }
  assert.deepEqual(watch.scanWorkspaceActivity({ enabled: true, roots: [allowed], windowHours: 24 }).recent_files, [])
  assert.equal(helpers.checkSafeBashCommand('node .kin-wechat-cli.mjs --events', opts).ok, true)
})

it('shows the four tools only for enabled, authorized sessions and switches live with tiers', async (t) => {
  const { ctx, request, calls, service } = fixture(t)
  let source, guide, changes = 0
  const unsubscribe = service.onChange(() => changes++)
  ctx.tools = { include(registry) { source = registry; return () => {} } }
  ctx.systemPrompt = { section(section) { guide = section; return () => {} }, getSectionOrder: () => 1 }
  await preset.apply(ctx)
  assert.equal(source.getAll().length, 0)
  assert.equal(guide.text(), '')
  await request('config', { enabled: true })
  assert.equal(source.getAll().length, 0)
  assert.equal(source.get('kin_wechat_search'), undefined)
  const change = await request('tier', { convId: conv, tier: 'memory', linkedPersonId: 'person:test' })
  assert.deepEqual(change, { ok: true, convId: conv, tier: 'memory' })
  assert.deepEqual(calls.find((c) => c.action.endsWith('set-tier')).args, { conv_id: conv, tier: 'memory', linked_person_id: 'person:test' })
  assert.deepEqual(source.getAll().map((tool) => tool.name).sort(),
    ['kin_wechat_events', 'kin_wechat_file_context', 'kin_wechat_search', 'kin_wechat_thread'])
  assert.match(guide.text(), /kin_wechat_/)
  const tool = source.get('kin_wechat_events')
  const result = await tool.execute({ event_id: 'wxev_1' }, {})
  assert.match(JSON.stringify(result), /样张核对/)
  assert.equal(calls.at(-1).args.op, 'event_detail')
  assert.ok(changes > 0)
  unsubscribe()
  const before = changes
  await request('tier', { convId: conv, tier: 'off' })
  assert.equal(changes, before)
  assert.equal(source.getAll().length, 0)
  await request('tier', { convId: conv, tier: 'query' })
  assert.equal(source.getAll().length, 4)
  await request('config', { enabled: false })
  assert.equal(source.getAll().length, 0)
  assert.equal(guide.text(), '')
})

it('routes settings reads and writes, reschedules polling live, and invalidates stale pulses on purge', async (t) => {
  const { service, calls, request, lanes, enable, state } = fixture(t)
  const lane = lanes.get('wechat-sync')
  assert.deepEqual(lane.opts, { everyMinutes: 1, whileReplying: false })
  await lane.fn()
  assert.equal(calls.length, 0)
  await enable()
  await request('conversations')
  assert.equal(calls.at(-1).args.include_off, true)
  await request('conversations?refresh=1')
  assert.equal(calls.at(-1).action, 'wechat-archive-discover')
  assert.deepEqual(await request('events?status=pending&query=proof&limit=4'), { events: [event] })
  const { config, ...filters } = calls.at(-1).args
  assert.deepEqual(filters, { op: 'events', status: 'pending', query: 'proof', limit: 4 })
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await lane.fn()
  assert.deepEqual(service.pulseSnapshot(), pulse)
  const syncs = () => calls.filter((c) => c.action === 'wechat-archive-sync').length
  now += 3 * 60000
  await lane.fn()
  assert.equal(syncs(), 1)
  await request('config', { pollMinutes: 2 })
  await lane.fn()
  assert.equal(syncs(), 2)
  const args = { convId: conv, start: '2026-03-01', end: '2026-03-02' }
  assert.equal((await request('backfill', args)).report.messages_added, 1)
  assert.equal(calls.at(-1).args.conv_id, conv)
  assert.equal((await request('purge', { eventId: event.event_id })).purged, true)
  assert.deepEqual(calls.find((c) => c.action.endsWith('purge')).args, { event_id: event.event_id })
  assert.equal(service.pulseSnapshot(), null)
  await assert.rejects(request('purge', {}))
  state.pulse = { active_events: [] }
  assert.equal((await request('sync', {})).synced, true)
  assert.equal(service.pulseSnapshot(), null)
})

it('looks beyond the recent window for older date searches and does not restore a purged pulse from a late sync', async (t) => {
  const { host, service, enable, request, calls } = fixture(t)
  await enable()
  await service.query({ op: 'search', query: '样张', end: '2001-01-01' })
  assert.equal(calls.at(-1).args.include_history, true)
  const pending = Promise.withResolvers()
  const original = host.mind.run
  host.mind.run = (action, args) => action === 'wechat-archive-sync' ? pending.promise : original(action, args)
  const sync = request('sync', {})
  await request('purge', { all: true })
  pending.resolve({ pulse })
  await sync
  assert.equal(service.pulseSnapshot(), null)
})

it('ASR reuses transports for regular temporary audio and rejects outside links, directories and oversize files', async (t) => {
  const { ctx, bridge, file } = fixture(t)
  const folder = file('wechat-tmp')
  mkdirSync(folder)
  const path = join(folder, 'audio.wav')
  writeFileSync(path, 'synthetic')
  const heard = []
  ctx.kinTransports = {
    hear: async () => { throw new Error('local ASR must never be called by archive route') },
    hearCloud: async (name) => { heard.push(name); return '识别结果' },
  }
  const asr = bridge.get('/v1/kin/asr')
  assert.deepEqual(await asr({ path }), { text: '识别结果' })
  assert.deepEqual(heard, [realpathSync(path)])
  ctx.kinTransports = {
    hearCloud: async () => { throw new Error('微信 SILK v3 语音解码失败 wxid_synth_err') },
  }
  const errRes = await asr({ path })
  assert.equal(errRes.text, '')
  assert.match(errRes.error, /SILK v3/)
  assert.doesNotMatch(errRes.error, /wxid_/)
  ctx.kinTransports = {
    hear: async () => { throw new Error('local ASR must never be called by archive route') },
    hearCloud: async (name) => { heard.push(name); return '识别结果' },
  }
  const link = join(folder, 'other.wav')
  symlinkSync(process.execPath, link)
  await assert.rejects(asr({ path: link }))
  await assert.rejects(asr({ path: folder }))
  truncateSync(path, 8 * 1024 * 1024 + 1)
  await assert.rejects(asr({ path }))
  assert.equal(heard.length, 1)
})

it('forwards the active pulse into review, exploration and creation without a chat preload', async (t) => {
  const { host, file, service, lanes, request, enable } = fixture(t)
  await enable()
  await request('sync', {})
  let review, exploration, creation
  const mind = {
    call: async () => ({ action: true }),
    run: async (action, args) => {
      if (action === 'review') review = args
      return { state: 'idle' }
    },
    keepWorker() {},
  }
  const heartbeat = new Heartbeat(mind, () => false, () => {}, 1, undefined, undefined, undefined, undefined, service.pulseSnapshot)
  t.after(() => heartbeat.close())
  await heartbeat.start()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(review.wechat_events_pulse, pulse)
  const release = []
  host.ctx.kinWechatArchive = {
    ...service, issueScopedAccess: async (id) => ({
      token: randomBytes(32).toString('hex'), cliPath: join(root, 'scripts/wechat-query.mjs'),
      url: 'http://127.0.0.1:1/query', revoke: () => release.push(id), receipts: () => [],
    }),
  }
  host.mind = {
    call: async () => ({ state: 'claimed', run: { id: 'run', fence: 1 }, plan: { id: 'plan', goal: '样张' }, step: { id: 'step' } }),
    run: async (action, args) => {
      if (action === 'prepare-exploration') return { state: 'ready', brief: '样张', desire: { id: 'test' } }
      if (action === 'explore') exploration = args
      return { state: 'completed' }
    },
  }
  mkdirSync(file('state'))
  host.save('state/mind-exploration-request.json', {})
  explore.exploring(host, async () => {})
  await lanes.get('exploration').fn()
  assert.deepEqual(exploration.wechat_events_pulse, pulse)
  create.creating(host, async (task) => {
    creation = { task, present: existsSync(join(task.cwd, '.kin-wechat-cli.mjs')) }
    writeFileSync(join(task.cwd, 'proof.txt'), 'demo')
    return { state: 'complete', session: 'create', structured: { summary: '核对', artifacts: ['proof.txt'] } }
  })
  await lanes.get('creation').fn()
  assert.ok(creation.present)
  assert.ok(creation.task.prompt.includes(JSON.stringify(pulse)))
  assert.equal(release.length, 1)
  assert.equal(existsSync(join(creation.task.cwd, '.kin-wechat-cli.mjs')), false)
})

it('returns helper receipts and cleans its script and token on both success and error', async (t) => {
  const { enable, host, file, bridge } = fixture(t)
  await enable()
  const cwd = file('helper')
  mkdirSync(cwd, { mode: 0o700 })
  let access
  const path = join(cwd, '.kin-wechat-cli.mjs')
  explore.exploring(host, async (task) => {
    access = task.wechatAccess
    assert.equal(statSync(path).mode & 0o777, 0o600)
    assert.ok(!readFileSync(path, 'utf8').includes(host.bridge.key))
    assert.ok(!task.prompt.includes(access.token))
    assert.match(task.prompt, /node \.kin-wechat-cli\.mjs --events/)
    const { stdout } = await exec(process.execPath, ['.kin-wechat-cli.mjs', '--events'], { cwd })
    assert.equal(JSON.parse(stdout).locator, 'wechat://event/wxev_1')
    if (task.prompt.startsWith('fail')) throw new Error('helper failed')
    return { state: 'complete', text: 'ok', reads: [], fileReads: [] }
  })
  const run = (prompt) => bridge.get('/v1/kin/helper')({ cwd, prompt }, new AbortController().signal)
  const result = await run('read')
  assert.equal(result.wechat_reads[0].locator, 'wechat://event/wxev_1')
  assert.equal(existsSync(path), false)
  assert.equal((await post(access, { op: 'list' })).status, 401)
  await assert.rejects(run('fail'), /helper failed/)
  assert.equal(existsSync(path), false)
  assert.equal((await post(access, { op: 'list' })).status, 401)
})

it('keeps worker credentials out of relays and owner folders and removes them on stop, idle and close', async (t) => {
  const { ctx, host, service, calls, events, enable, dispose, file } = fixture(t)
  await enable()
  const project = mkdtempSync(join(tmpdir(), 'kin-example-project-'))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const grants = []
  ctx.kinWechatArchive = {
    ...service,
    async issueScopedAccess(id) {
      const grant = {
        token: randomBytes(32).toString('hex'), url: 'http://127.0.0.1:1/query',
        cliPath: join(root, 'scripts/wechat-query.mjs'), revoked: false, revoke() { this.revoked = true },
      }
      grants.push(grant)
      return grant
    },
  }
  const notes = []
  ctx.agents = new Map()
  ctx.sessionController = {
    create: async () => {
      const id = 'worker-' + ctx.agents.size
      ctx.agents.set(id, {
        session: { id, seq: 0, header: {} }, status: 'running', cancel() {},
        followup: (msg) => notes.push(msg.content[0].text),
      })
      return { sessionId: id }
    },
    rename: async () => {},
    resolveAgent: async (id) => ({ agent: ctx.agents.get(id) }),
  }
  work.work(host, () => {})
  const steward = ctx.kinSteward
  const scripts = () => readdirSync(file('wechat-tmp'))
  const args = { session: 'source', task: '核对', label: '样张', wechatQuery: '稿件' }
  const scratch = await steward.background(args)
  assert.equal(calls.find((c) => c.args.op === 'events').args.query, '稿件')
  const context = join(scratch.folder, '.kin-context', 'wechat-context.md')
  assert.match(readFileSync(context, 'utf8'), /样张核对[\s\S]*稿件.pdf[\s\S]*样张乙/)
  assert.equal(scripts().length, 1)
  assert.equal(statSync(file('wechat-tmp/' + scripts()[0])).mode & 0o777, 0o600)
  assert.ok(!notes[0].includes(grants[0].token))
  steward.stop(scratch.id)
  assert.ok(grants[0].revoked)
  assert.deepEqual(scripts(), [])
  assert.equal(existsSync(context), false)
  const worker = await steward.delegate({ ...args, folder: project })
  assert.deepEqual(readdirSync(project), [])
  assert.match(notes.at(-1), /样张核对/)
  assert.ok(!notes.at(-1).includes(grants[1].token))
  events.get('agent/status')({ agent: ctx.agents.get(worker.id), status: 'idle' })
  assert.equal(grants[1].revoked, true)
  assert.deepEqual(scripts(), [])
  await steward.delegate({ ...args, folder: project })
  dispose()
  assert.equal(grants[2].revoked, true)
  assert.deepEqual(scripts(), [])
  assert.deepEqual(readdirSync(project), [])
})

it('runs end-to-end across Node host, real Python Mind resident/worker processes, SQLCipher 4 DB and CLI', async (t) => {
  const python = resolve(root, '../core/.venv/bin/python')
  const coreSource = resolve(root, '../core/src')
  if (!existsSync(python)) return t.skip('core venv not present')
  const dataDir = mkdtempSync(join(tmpdir(), 'kin-wechat-e2e-'))
  const cipherDir = join(dataDir, 'synthetic-source')
  const keyHex = randomBytes(32).toString('hex')
  const nowSec = Math.floor(Date.now() / 1000) - 3600
  const oldSec = nowSec - 120 * 86400
  await exec(python, ['-c', `
import hashlib, sqlite3, struct, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(coreSource)})
from kin_mind.wechat_archive.sqlcipher4 import encrypt_db_file
root = Path(${JSON.stringify(cipherDir)})
plain = root / 'plain'
(plain / 'session').mkdir(parents=True)
(plain / 'message').mkdir(parents=True)
def make_db(path, fn):
    with sqlite3.connect(path) as db:
        db.executescript('PRAGMA page_size=4096; VACUUM;')
    header = bytearray(path.read_bytes())
    header[20] = 80
    struct.pack_into('>H', header, 105, 4016)
    path.write_bytes(header)
    with sqlite3.connect(path) as db:
        fn(db)
room = '90909@chatroom'
tbl = 'Msg_' + hashlib.md5(room.encode()).hexdigest()
make_db(plain / 'session/session.db', lambda db: (
    db.execute('CREATE TABLE SessionTable(username TEXT, display_name TEXT, last_timestamp INTEGER)'),
    db.execute('INSERT INTO SessionTable VALUES(?,?,?)', (room, '端到端合成群', ${nowSec})),
))
make_db(plain / 'message/message_0.db', lambda db: (
    db.execute(f'CREATE TABLE {tbl}(local_id INTEGER, server_id INTEGER, create_time INTEGER, local_type INTEGER, message_content TEXT)'),
    db.execute(f'INSERT INTO {tbl} VALUES(1, 501, ${oldSec}, 1, ?)', ('远古合成记录 wxid_synth_hidden',)),
))
make_db(plain / 'message/message_1.db', lambda db: (
    db.execute(f'CREATE TABLE {tbl}(local_id INTEGER, server_id INTEGER, create_time INTEGER, local_type INTEGER, message_content TEXT)'),
    db.execute(f'INSERT INTO {tbl} VALUES(1, 601, ${nowSec}, 1, ?)', ('近期联调验证方案',)),
))
key = bytes.fromhex(${JSON.stringify(keyHex)})
for src in plain.rglob('*.db'):
    encrypt_db_file(src, root / 'cipher' / src.relative_to(plain), key)
`], { env: { ...process.env, PYTHONPATH: coreSource } })

  const mind = new Mind({
    python, coreSource, dataDir,
    tokenizerCache: resolve(root, '../.dev/tiktoken'),
    pace: 1, log() {},
  })
  const routes = new Map(), effects = []
  const file = (name) => join(dataDir, name)
  const ctx = {
    provide(name, service) { this[name] = service },
    get(name) { return this[name] },
    effect(fn) { effects.push(fn()) },
  }
  const host = {
    ctx, mind, config: { dataDir }, file, ready: Promise.resolve(), ms: (n) => n,
    load: (name, empty) => existsSync(file(name)) ? JSON.parse(readFileSync(file(name), 'utf8')) : empty,
    save: (name, value) => writeFileSync(file(name), JSON.stringify(value)),
    route: (path, handlers) => routes.set(path, handlers), body: (request) => request.json(), log() {},
    bridge: { url: Promise.resolve('http://127.0.0.1:9876/v1'), key: randomBytes(32).toString('hex'), serve: () => () => {} },
    heartbeat: { every() {}, note() {}, nudge() {} },
  }
  t.after(() => {
    for (const cleanup of effects.splice(0).reverse()) cleanup?.()
    mind.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const service = archive.wechatArchive(host)
  const req = (name, body) => {
    const url = new URL('/api/kin/wechat-archive/' + name, 'http://localhost')
    return routes.get(url.pathname)[body === undefined ? 'GET' : 'POST'](
      new Request(url, { method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body) }),
    )
  }

  await req('config', {
    enabled: true, adapter: 'wx4_sqlcipher', dbDir: join(cipherDir, 'cipher'), keyHex,
    eventizeEnabled: false, multimodal: { voiceAsr: false, imageVision: false },
  })
  const discovered = await req('conversations?refresh=1')
  assert.equal(discovered.conversations.length, 1)
  const convId = discovered.conversations[0].conv_id
  assert.match(convId, /^wxconv_[0-9a-f]{12}$/)
  await req('tier', { convId, tier: 'memory' })
  const synced = await req('sync', {})
  assert.equal(synced.report.messages_added, 1)
  assert.equal(existsSync(join(dataDir, 'wechat-archive.sqlite3')), true)

  const access = await service.issueScopedAccess('e2e-real', { recordReceipts: true })
  const recent = await cli(access, '--search', '联调验证')
  assert.match(recent.stdout, /近期联调验证方案/)
  assert.doesNotMatch(recent.stdout, /wxid_|@chatroom/)
  assert.ok(!recent.stdout.includes(keyHex))

  const ancient = await cli(access, '--search', '远古合成', '--history')
  const ancientParsed = JSON.parse(ancient.stdout)
  assert.equal(ancientParsed.history_scanned, true)
  assert.equal(ancientParsed.hits.length, 1)
  assert.doesNotMatch(ancient.stdout, /wxid_|@chatroom/)
  assert.equal(access.receipts().length, 2)
  access.revoke()

  const purged = await req('purge', { all: true })
  assert.equal(purged.purged, true)
  assert.equal(purged.deleted_messages, 1)
})
