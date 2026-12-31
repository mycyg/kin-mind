import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'esbuild'

const root = realpathSync(mkdtempSync(join(import.meta.dirname, '.test-studio-')))
after(() => rmSync(root, { recursive: true, force: true }))
const outfile = join(root, 'host.mjs')
await build({ stdin: { resolveDir: join(import.meta.dirname, '../src'), loader: 'ts',
  contents: ['index','steward/work','steward/orchestrator','sensitive-refs','health/index','calendar','channels/index','channels/feishu','channels/wechat'].map(m => "export * from './" + m + ".ts'").join('\n') },
  outfile, bundle: true, format: 'esm', platform: 'node', packages: 'external' })

import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createTestSession } from './helpers/session.mjs'
import { setImmediate as tick } from 'node:timers/promises'

process.env.KIN_SWARM_DISABLE_CLI_DISCOVERY = '1'
process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC = '1'
const { createOrchestrator, work, SensitiveRefStore, health, calendar, channels, WeChat, Feishu,
  registerLivingRoutes, sourceIndex } = await import(outfile)

function fixture(t) {
  const dir = mkdtempSync(join(root, 'case-'))
  const data = { 'orchestrator.json': { swarmEnabled: true } }
  const file = name => join(dir, name)
  const routes = {}, hooks = {}, calls = [], logs = []
  const sessions = { app: { sessionId: 'session' }, own: { sessionId: 'own' } }
  const ctx = { get: key => ctx[key], provide(key, value) { ctx[key] = value }, logger: () => ({ info() {}, warn() {} }),
    on(name, fn) { (hooks[name] ??= []).push(fn); return () => {} },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') t.after(dispose) },
    waterfall() { return new Promise(() => {}) },
    kin: { scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:owner' }) } }
  const host = { ctx, ms: n => n, config: { dataDir: dir, coreSource: dir }, file, routes, data, hooks, calls, logs,
    heartbeat: { frozen: false, rounds: new Map(), freeze(v) { this.frozen = v }, nudge() { calls.push(['nudge']) },
      lastMinute: 1, running: true, ensureBeating() { calls.push(['beat']) } },
    timeline: { list: () => [] }, replying: () => false,
    ready: new Promise(() => {}), log: m => logs.push(m), model: { erased: new Map(), messageLinks: new Map(), forgetSources() {} },
    sensitiveRefs: new SensitiveRefStore(dir), load: (key, fallback) => data[key] ?? fallback,
    save(name, value) { data[name] = value; writeFileSync(file(name), JSON.stringify(value)) },
    route(name, handlers, options) { routes[name.slice('/api/kin/'.length)] = { ...handlers, options } },
    body: r => r.json(), conversation: async key => sessions[key], conversations: () => sessions,
    mind: { async call(name, args) {
      calls.push([name, args])
      return { state: { desires: [] }, items: [], plans: [], entries: [], dreams: [], activities: [] }
    } },
    post: (path, value) => routes[path].POST(new Request('https://example.test/', { method: 'POST', body: JSON.stringify(value) })),
    get: (path, query = '') => routes[path].GET(new Request('https://example.test/?' + query)),
  }
  return host
}
const identity = { id: 'task', expectedGeneration: 1 }
function studio(t, tainted = false) {
  const f = fixture(t)
  const item = { id: 'task', folder: root, started: new Date().toISOString(), session: 'session', state: 'running',
    generation: 1, swarm: true, label: 'label', ...(tainted && { tainted: 'wechat-sensitive', sourceIds: ['src_fixture'] }) }
  f.data['work.json'] = { task: item }
  const sources = sourceIndex(f, () => ({ sources: [], inputs: [] }))
  f.onForgot = sources.onForgot
  const api = createOrchestrator(f)
  api.registerRoutes(f)
  work(f, () => {}, undefined, api)
  const room = api.room('task')
  return { ...f, item, api, room, sources }
}
function seat(room, message) {
  room.appendBatch([{ batchId: 'batch', generation: 1, seatIndex: 0, seatTotal: 1, seatOutcome: 'ok',
    specialistId: 'reader', runId: 'run', message }], () => {}, true)
}

test('unseal is idempotent, private labels remain references, archive and run cancellation respect generation', async t => {
  const f = studio(t, true)
  const reference = f.sensitiveRefs.put('private evidence', ['src_fixture'])
  seat(f.room, reference)
  assert.notEqual(f.room.watch()[0].message, reference)
  const view = async () => (await f.get('work')).work[0]
  assert.equal((await view()).blindBatches[0].sealed, true)
  const input = { ...identity, batchId: 'batch' }
  const res = await f.post('work/unseal', input)
  assert.deepEqual(await f.post('work/unseal', input), res)
  assert.equal((await view()).blindBatches[0].sealed, false)
  assert.equal(f.room.watch()[0].message, reference)
  await assert.rejects(f.post('work/unseal', { ...input, batchId: 'absent' }), { status: 400 })
  await assert.rejects(f.post('work/rename', { ...identity, label: '@kin-ref:fake' }), { status: 400 })
  const staleRename = await f.post('work/rename', { ...identity, expectedGeneration: 2, label: 'new' })
  assert.equal(staleRename.status, 409)
  assert.equal((await staleRename.json()).code, 'generation_conflict')
  const renamed = await f.post('work/rename', { ...identity, label: 'private label' })
  assert.match(renamed.work.labelRef, /^@kin-ref:/)
  assert.doesNotMatch(readFileSync(f.file('work.json'), 'utf8'), /private label/)
  await assert.rejects(f.post('work/archive', { ...identity, archived: true }), { status: 409 })
  await assert.rejects(f.post('work/cancel-run', { ...identity, runId: 'ended' }), { status: 409 })
  const pool = f.api.liveRuns
  t.mock.method(pool, 'launch', ({ signal }, args, relay, run) => new Promise((resolve, reject) => {
    run.running()
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const run = pool.start({ workId: 'task', generation: 1, room: f.room, signal: new AbortController().signal },
    { specialistId: 'reader', prompt: 'sample' })
  const { runId } = run.identity()
  assert.equal(pool.find('task', 1, runId), run)
  assert.equal(pool.find('task', 2, runId), undefined)
  assert.equal(pool.find('other', 1, runId), undefined)
  assert.equal(pool.find('task', 1, 'absent'), undefined)
  assert.equal(run.state(), 'running')
  const staleCancel = await f.post('work/cancel-run', { ...identity, expectedGeneration: 2, runId })
  assert.equal(staleCancel.status, 409)
  assert.equal((await staleCancel.json()).code, 'generation_conflict')
  assert.equal(run.controller.signal.aborted, false)
  assert.deepEqual(await f.post('work/cancel-run', { ...identity, runId }),
    { ok: true, cancelled: true, runId, specialistId: 'reader' })
  assert.equal(run.controller.signal.aborted, true)
  assert.equal((await run.completion).health, 'work-stopped')
  assert.equal(run.state(), 'ended')
  assert.equal(pool.ordinaryLive('task', 1), 0)
  await assert.rejects(f.post('work/cancel-run', { ...identity, runId }), { status: 409 })
  assert.equal(f.item.state, 'running')
  f.item.state = 'done'
  await f.post('work/archive', { ...identity, archived: true })
  assert.equal(await view(), undefined)
  assert.equal((await f.get('work', 'state=archived')).work.length, 1)
  assert.equal((await f.get('work', 'includeArchived=1')).work.length, 1)
})

test('work_weave requires the real blind seat tuple, protects every text and retracts with the source', async t => {
  const f = studio(t)
  const { api, room, sources } = f
  // Give the seat reference and its run distinct sources so neither can mask the other.
  f.item.dependencies = { run: ['src_run'], recall_input: ['src_fixture'] }
  const services = new Context()
  services.provide('systemPrompt', { tools() {} })
  new ToolsService(services)
  services.tools.setRoot(new NativeToolRegistry())
  f.ctx.tools = services.tools
  seat(room, f.sensitiveRefs.put('private seat', ['src_fixture']))
  const binding = { workId: 'task', generation: 1, room, isCurrent: () => true, boundary: { workspaceRoot: root, tainted: 'wechat-sensitive' },
    sourceIds: () => ['src_input'], sourcesFor: id => f.item.dependencies[id], signal: new AbortController().signal }
  const agent = { session: createTestSession('task', undefined, { agentPreset: 'kin-swarm-master' }) }
  const layer = createScope(services, agent)
  agent.ctx = layer.ctx
  t.after(() => layer.dispose())
  t.after(api.registerMasterTools(f.ctx, () => binding))
  for (const hook of f.hooks['agent/created']) hook({ agent })
  const tool = agent.ctx.tools.get('work_weave', agent)
  const run = async overrides => {
    const ev = { specialistId: 'reader', runId: 'run', seatSeq: 1, quote: 'private……seat', ...overrides }
    const args = { batchId: 'batch', consensus: 'private consensus', unresolved: ['private gap'],
      claims: [{ id: 'c1', stance: 'agree', summary: 'private summary', seats: [ev.specialistId], ev: [ev] }] }
    return tool.execute(args, { agent, name: 'work_weave', callId: crypto.randomUUID(), arguments: args, signal: binding.signal })
  }
  await assert.rejects(run({}), /invalid-weave-evidence/)
  room.unseal('batch')
  for (const forged of [{ specialistId: 'fake' }, { runId: 'fake' }, { seatSeq: 3 }]) await assert.rejects(run(forged), /invalid-weave-evidence/)
  for (const quote of ['……', 'unrelated']) await assert.rejects(run({ quote }), /invalid-weave-evidence/)
  await run({})
  const row = room.watch()[1]
  // Room events persist references. Reopen their records to check the actual dependencies.
  const persisted = new SensitiveRefStore(f.config.dataDir)
  assert.equal(row.weave.claims[0].ev[0].seatSeq, 1)
  for (const ref of [row.message, row.weave.consensus, row.weave.claims[0].summary, row.weave.claims[0].ev[0].quote, row.weave.unresolved[0]]) {
    const record = persisted.get(ref)
    assert.equal(record.kind, 'weave')
    assert.deepEqual(record.sourceIds.sort(), ['run', 'src_fixture', 'src_input', 'src_run'])
  }
  assert.doesNotMatch(readFileSync(join(room.budget.dir, 'room.jsonl'), 'utf8'), /private/)
  await sources.forgot(['src_fixture'])
  assert.equal(f.item.dependencies.run, undefined)
  assert.deepEqual(room.watch().filter(e => e.retracted).map(e => e.seq), [1, 2])
  assert.equal(room.watch()[1].weave, undefined)
  assert.equal(room.watch()[1].retracted, true)
})

test('task approval is exact, revocable and generation scoped, with auditable room cursors', async t => {
  const f = studio(t)
  const events = []
  const session = { id: 'task', header: { cwd: root }, get seq() { return events.length }, eventAt: i => events[i] }
  const ask = (toolName, args) => {
    const callId = crypto.randomUUID(), id = crypto.randomUUID()
    events.push({ type: 'tool/call', data: { callId, name: toolName, arguments: JSON.stringify(args) } },
      { type: 'approval/asked', data: { id, callId, toolName } })
    const result = f.hooks['approval/request'][0]({ agent: { session }, toolName, callId }, () => assert.fail('unclaimed'))
    const answer = (scope = 'task') => f.post('work/answer', { id: 'task', expectedGeneration: f.item.generation, approvalId: id, allow: true, scope })
    return { result, answer }
  }
  for (const [name, args] of [['work_each', {}], ['work_run_gate', {}], ['write', { path: '../outside' }],
    ...['git push', 'rm -rf test', 'curl example.test', 'cat *'].map(command => ['bash', { command }])]) {
    const attempt = ask(name, args)
    await assert.rejects(attempt.answer(), { status: 400 })
    await attempt.answer('once')
    await attempt.result
  }
  const safe = () => ask('bash', { command: 'npm test' })
  const a = safe()
  await a.answer()
  assert.equal(await a.result, 'allowed-once')
  for (let i = 0; i < 3; i++) assert.equal(await safe().result, 'allowed-once')
  const other = ask('bash', { command: 'git status' })
  await other.answer('once')
  await other.result
  const before = await f.get('work/room', 'id=task&beforeSeq=3&limit=1')
  assert.deepEqual(before.events.map(e => e.seq), [2])
  assert.equal(before.hasMore, true)
  const since = await f.get('work/room', 'id=task&sinceSeq=1&limit=2')
  assert.deepEqual(since.events.map(e => e.seq), [2, 3])
  assert.match(since.events[0].message, /自动允许 bash/)
  assert.equal((await f.get('work/room', 'id=task')).messages.length, 3)
  await f.post('work/allow-rules/clear', identity)
  const b = safe()
  await b.answer()
  await b.result
  f.item.generation++
  const c = safe()
  await c.answer('once')
  await c.result
  f.item.tainted = 'wechat-sensitive'
  const d = safe()
  await assert.rejects(d.answer(), { status: 400 })
  await d.answer('once')
  await d.result
})

test('freeze validates bounds, cancels obsolete alarms, and thaws on time and at startup', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2030-01-01T00:00:00Z') })
  const f = fixture(t)
  f.ctx.kinCalendar = { rest: async () => f.calls.push(['rest']) }
  health(f)
  f.ready = Promise.resolve()
  assert.equal(f.routes['health/freeze'].options.allowBeforeReady, true)
  const freeze = ms => f.post('health/freeze', { frozen: true, until: new Date(Date.now() + ms).toISOString() })
  for (const ms of [100, 8 * 86400000]) await assert.rejects(freeze(ms), { status: 400 })
  await freeze(61000)
  await f.post('health/freeze', { frozen: false })
  t.mock.timers.tick(62000)
  assert.equal(f.logs.some(l => l.includes('auto-thawed')), false)
  await freeze(70000)
  t.mock.timers.tick(70001)
  await tick()
  assert.equal(f.data['health.json'].frozen, null)
  assert.ok(f.calls.some(([name]) => name === 'beat'))
  const restored = fixture(t)
  restored.data['health.json'] = { frozen: { since: '2028-01-01', until: '2029-01-01T00:00:00Z' } }
  health(restored)
  assert.equal(restored.heartbeat.frozen, false)
  assert.equal(JSON.parse(readFileSync(restored.file('health.json'))).frozen, null)
})

test('skip-next survives rest and thaw, expires once, and calendar spans retain one advance reminder', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2030-01-01T00:00:00Z') })
  const f = fixture(t)
  const at = new Date(Date.now() + 10000).toISOString()
  const routine = { id: 'r1', scheduledAt: at, title: 'read', status: 'active', kind: 'daily', involvedSessionIds: ['own'] }
  f.data['calendar.json'] = { routines: ['r1'] }
  const tasks = [routine]
  f.ctx.schedule = { catalog: async () => tasks, view: async () => routine,
    async edit({ patch }) {
      routine.status = patch.active ? 'active' : 'paused'
      if (patch.active && Date.parse(routine.scheduledAt) < Date.now()) routine.scheduledAt = new Date(Date.parse(at) + 86400000).toISOString()
      return routine
    },
    async create(req) {
      const task = { id: crypto.randomUUID(), kind: 'at', scheduledAt: req.timing.at,
        target: req.target, status: 'active', involvedSessionIds: [req.target.sessionId] }
      tasks.push(task)
      return task
    } }
  calendar(f)
  f.ready = Promise.resolve()
  const send = body => f.post('calendar', body)
  const skip = action => send({ kind: 'routine', id: 'r1', action })
  const result = await skip('skip-next')
  assert.equal(result.routine.skippedAt, Date.parse(at))
  assert.equal(result.routine.effectiveNextAt, Date.parse(at) + 86400000)
  assert.equal(routine.status, 'paused')
  await f.ctx.kinCalendar.rest()
  assert.equal(routine.status, 'paused')
  const items = () => f.ctx.kinCalendar.items(new Date('2029-12-31'), new Date('2030-01-09'), true)
  assert.ok((await items()).some(i => i.note === '已跳过本次'))
  await skip('unskip-next')
  assert.equal(routine.status, 'active')
  await skip('skip-next')
  t.mock.timers.tick(74999)
  assert.equal(routine.status, 'paused')
  t.mock.timers.tick(2)
  await tick()
  assert.equal(routine.status, 'active')
  assert.equal(f.data['calendar.json'].routineMeta.r1.skipOccurrenceAt, undefined)
  const reminder = { text: 'span', at: '2030-01-03T10:00:00Z', until: '2030-01-05', remindBeforeMinutes: 20 }
  await assert.rejects(send({ ...reminder, until: '2030-01-01' }), { status: 400 })
  await send(reminder)
  assert.ok((await items()).some(i => i.until === '2030-01-05'))
  assert.equal(tasks[1].scheduledAt, '2030-01-03T09:40:00.000Z')
  const { mark } = await send({ from: '2030-01-07', text: 'mark', remindBeforeMinutes: 30 })
  assert.equal(mark.scheduleId, tasks[2].id)
  assert.equal(new Date(tasks[2].scheduledAt).getHours(), 8)
})

test('channel probes use authentication and config only, with no real sending or cursor updates', async t => {
  const f = fixture(t)
  const wechat = { baseUrl: 'https://example.test', cdnBaseUrl: 'https://example.test' }
  f.data['channels.json'] = { wechat, feishu: { domain: 'https://example.test', appId: 'test', appSecret: 'fixture' } }
  const calls = []
  for (const Type of [WeChat, Feishu]) {
    t.mock.method(Type.prototype, 'start', async () => {})
    t.mock.method(Type.prototype, 'send', () => assert.fail('send not allowed'))
  }
  const auth = 'POST /open-apis/auth/v3/tenant_access_token/internal'
  const info = 'GET /open-apis/bot/v3/info'
  let issued = 'fixture-valid'
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const endpoint = (init.method ?? 'GET') + ' ' + new URL(url).pathname
    const bearer = new Headers(init.headers).get('authorization')
    calls.push([endpoint, bearer])
    switch (endpoint) {
      case auth:
        assert.deepEqual(JSON.parse(init.body), { app_id: 'test', app_secret: 'fixture' })
        return Response.json({ code: 0, tenant_access_token: issued })
      case info:
        if (bearer !== 'Bearer fixture-valid') return Response.json({ code: 401 }, { status: 401 })
        return Response.json({ code: 0, bot: { app_name: 'sample' } })
      case 'GET /ilink/bot/get_bot_qrcode':
        return Response.json({ qrcode: 'sample' })
      case 'POST /ilink/bot/getconfig':
        assert.equal(bearer, 'Bearer test')
        return Response.json({ errcode: -14 })
      default: assert.fail('Unexpected probe: ' + endpoint)
    }
  })
  channels(f)
  await tick()
  const probe = id => f.post('channels/test', { id })
  assert.equal((await probe('feishu')).botName, 'sample')
  issued = 'fixture-expired'
  const denied = await probe('feishu')
  assert.equal(denied.ok, false)
  assert.match(denied.error, /鉴权/)
  assert.equal(denied.botName, undefined)
  assert.equal((await probe('wechat')).reachable, true)
  wechat.token = 'test'
  assert.equal((await probe('wechat')).state, 'login-required')
  assert.deepEqual(calls, [[auth, null], [info, 'Bearer fixture-valid'], [auth, null], [info, 'Bearer fixture-expired'],
    ['GET /ilink/bot/get_bot_qrcode', null], ['POST /ilink/bot/getconfig', 'Bearer test']])
})

test('desire locks, owner corrections, day timeline and late message source erasure', async t => {
  const f = fixture(t)
  const correction = { action: 'correct', axis: 'energy', band: 'low', note: 'sample' }
  let optedOut = false, probes = 0
  f.ctx.kinMcpBridges = { statuses: () => [{ connected: true, id: 'bridge', toolNames: ['phone_status'] }],
    async callReadOnlyTool() { probes++; return { ok: true, text: '{"screen_on":true}' } } }
  f.mind.call = async (name, args) => {
    f.calls.push([name, args])
    if (name === 'owner-state') {
      if (args.action === 'opt-out-today') optedOut = args.enabled
      if (args.action === 'correct') {
        const { action, axis, band, note } = args
        assert.deepEqual({ action, axis, band, note }, correction)
        if (optedOut) assert.equal(args.phone, undefined)
        else assert.equal(args.phone.screen_on, true)
        return { doNotReadToday: optedOut, axes: { [axis]: { band, overriddenByOwner: true } } }
      }
      return { doNotReadToday: optedOut }
    }
    if (name === 'desire-archive') {
      if (args.desire_ids) assert.equal(args.apply, true)
      if (args.apply !== true) return { state: 'dry-run', moved: [], moved_count: 0, holding: {}, archived_total: 0 }
      return { state: 'archived', moved: args.desire_ids, moved_count: 1,
        holding: args.desire_ids?.[0] === 'held' ? { held: ['active_plan'] } : {}, archived_total: 1 }
    }
    if (name === 'day-timeline') return { date: args.date, tz: args.timezone, is_today: args.date === '2030-01-01',
      snapshots: [{ local_hour: 1 }], moments: [] }
    if (name === 'deleted-sources') {
      if (args.source_ids.includes('absent')) {
        assert.deepEqual(args.source_ids, ['absent'])
        assert.deepEqual(args.assistant_output_ids, [])
        return { deleted: [] }
      }
      assert.deepEqual(args.source_ids, ['message'])
      assert.deepEqual(args.assistant_output_ids, ['observation'])
      return { deleted: [], assistant_source_ids: { observation: 'src_root' } }
    }
    if (name === 'provenance-resolve') {
      assert.deepEqual(args.ids, ['src_root'])
      return { items: [{ id: 'src_root', record_id: 'mem_root' }] }
    }
    if (name === 'erase-memory') {
      assert.equal(args.id, 'mem_root')
      return { ok: true, cleanup: 'complete', source_ids: ['src_root'], record_ids: ['mem_child'] }
    }
    return {}
  }
  const sources = sourceIndex(f, () => ({ sources: [], inputs: [] }))
  registerLivingRoutes(f, sources)
  const archive = async id => {
    const result = await f.post('desires/archive', { id })
    assert.deepEqual(f.calls.at(-1), ['desire-archive', { apply: true, desire_ids: [id] }])
    return result
  }
  const preview = await f.post('desires/archive', { mode: 'retention', apply: false })
  assert.equal(preview.state, 'dry-run')
  assert.equal(preview.movedCount, 0)
  const archived = await archive('free')
  assert.equal(archived.state, 'archived')
  assert.equal(archived.movedCount, 1)
  assert.equal((await archive('held')).status, 409)

  const corrected = await f.post('owner-state', correction)
  assert.deepEqual(corrected, { doNotReadToday: false, axes: { energy: { band: 'low', overriddenByOwner: true } } })
  assert.ok(f.calls.some(([k, body]) => k === 'ingest' && body.text === 'sample'))
  const correctCall = f.calls.find(([k, body]) => k === 'owner-state' && body.action === 'correct')
  assert.equal(correctCall[1].phone.screen_on, true)
  await f.post('owner-state', { action: 'opt-out-today', enabled: true })
  assert.equal((await f.get('owner-state')).doNotReadToday, true)
  assert.equal(probes, 1)
  probes = 0
  // Either request can be the first one after restart. Only Core keeps the opt-out.
  for (const method of ['GET', 'POST']) {
    const cold = fixture(t)
    cold.mind = f.mind
    cold.ctx.kinMcpBridges = f.ctx.kinMcpBridges
    registerLivingRoutes(cold, sources)
    const result = method === 'GET' ? await cold.get('owner-state') : await cold.post('owner-state', correction)
    assert.equal(result.doNotReadToday, true)
    if (method === 'POST') assert.deepEqual(result.axes.energy, { band: 'low', overriddenByOwner: true })
    assert.equal(probes, 0)
  }

  await assert.rejects(f.get('day-timeline', 'date=2030-02-30'), { status: 400 })
  const forecast = { fxTime: '2030-01-01T01:00:00Z', localHour: 1, tempC: 15 }
  const snapshot = t.mock.fn(() => ({ hourly24: [forecast], astronomy: { dateLocal: '2030-01-01' } }))
  f.ctx.kinAmbient = { snapshot }
  const day = await f.get('day-timeline', 'date=2030-01-01')
  assert.equal(day.snapshots[0].localHour, 1)
  assert.equal(day.isToday, true)
  assert.deepEqual(day.hourlyWeather, [forecast])
  assert.deepEqual(day.astronomy, { dateLocal: '2030-01-01' })
  assert.equal(snapshot.mock.callCount(), 1)
  const past = await f.get('day-timeline', 'date=2029-12-31')
  assert.equal(past.date, '2029-12-31')
  assert.equal(past.isToday, false)
  assert.deepEqual(past.hourlyWeather, [])
  assert.equal(past.astronomy, null)
  assert.equal(snapshot.mock.callCount(), 1)

  const remove = messageId => f.post('chat/message-memory', { sessionId: 'session', messageId, action: 'delete' })
  assert.equal((await remove('absent')).status, 404)
  const ref = f.sensitiveRefs.put('sample', ['src_root'])
  assert.deepEqual(new SensitiveRefStore(f.config.dataDir).get(ref).sourceIds, ['src_root'])
  sources.linkMessage('message', { observation: 'observation' })
  sources.linkMessage('reply', { rests: ['message'] })
  const result = await remove('message')
  assert.equal(result.cleanup, 'complete')
  for (const id of ['src_root', 'mem_root', 'mem_child', 'message', 'reply']) assert.ok(f.model.erased.has(id))
  assert.equal(f.sensitiveRefs.get(ref), null)
  assert.equal(new SensitiveRefStore(f.config.dataDir).get(ref), null)
  assert.equal(f.calls.at(-1)[0], 'nudge')
})

test('incremental room reads include the task and collect ordered, unique agreements beyond the page', async t => {
  const f = studio(t)
  const actor = id => ({ specialistId: id, runId: id, generation: 1, purpose: 'ordinary' })
  const first = f.room.speak(actor('reader'), 'first')
  const second = f.room.speak(actor('writer'), 'second')
  const ev = [first, second].map(({ specialistId, runId, seq, message }) => ({ specialistId, runId, seatSeq: seq, quote: message }))
  f.room.speak(actor('master'), 'summary', [], 'speech', undefined, {
    batchId: 'batch', generatedAt: new Date().toISOString(), consensus: 'summary', claims: [
      { id: 'c1', stance: 'agree', seats: ['writer', 'reader'], summary: 'one', ev },
      { id: 'c2', stance: 'diverge', seats: ['other'], summary: 'two', ev },
      { id: 'c3', stance: 'agree', seats: ['reader', 'third'], summary: 'three', ev: [ev[1], ev[1]] },
    ],
  })
  const page = await f.get('work/room', 'id=task&sinceSeq=0&limit=2')
  assert.equal(page.task.id, 'task')
  assert.deepEqual(page.events.map(row => row.agrees), [['writer'], ['reader', 'third']])
  const tail = await f.get('work/room', 'id=task&sinceSeq=3')
  assert.deepEqual(tail.events, [])
  assert.equal(tail.task.generation, 1)
})
