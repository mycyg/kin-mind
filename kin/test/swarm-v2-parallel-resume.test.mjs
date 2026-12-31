import { homedir } from 'node:os'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createTestSession } from './helpers/session.mjs'

process.env.KIN_SWARM_DISABLE_CLI_DISCOVERY = '1'
process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC = '1'
const root = resolve(import.meta.dirname, '..')
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'hive-')))
after(() => rmSync(tmp, { recursive: true, force: true }))
symlinkSync(join(root, 'node_modules'), join(tmp, 'node_modules'), 'dir')
const outfile = join(tmp, 'runtime.mjs')
await build({ stdin: { resolveDir: join(root, 'src'), loader: 'ts',
  contents: ['steward/live-runs', 'steward/backends', 'steward/cli-observer', 'steward/specialist-sessions', 'steward/orchestrator', 'steward/work', 'sensitive-refs']
    .map(m => "export * from './" + m + ".ts'").join('\n') },
  outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
const { cliArguments, CliObserver, createOrchestrator, SpecialistSessions, SensitiveRefStore, work } = await import(outfile)
const signal = () => new AbortController().signal
const scope = { workId: 'work', generation: 1 }
const finish = response => ({ health: 'completed', code: 0, stdout: response, stderr: '', response })
function runtime(t, synthetic, config = {}, deps = {}) {
  const data = mkdtempSync(join(tmp, 'data-')), ws = mkdtempSync(join(tmp, 'project-'))
  const externalWorkRoot = join(homedir(), 'Library', 'Caches', 'kin-swarm-test-' + crypto.randomUUID())
  t.after(() => rmSync(externalWorkRoot, { recursive: true, force: true }))
  const handlers = {}, routes = {}
  const ctx = { provide(name, value) { ctx[name] = value }, get: name => ctx[name], on(name, fn) { (handlers[name] ??= []).push(fn); return () => {} },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') t.after(dispose) } }
  const refs = new SensitiveRefStore(data)
  const host = { ctx, ms: n => n, mind: { call: async () => ({}) }, config: { dataDir: data }, sensitiveRefs: refs, model: { erased: new Map() },
    load: (name, fallback) => name === 'orchestrator.json' ? { swarmEnabled: true, externalWorkRoot, ...config } : fallback,
    file: path => join(data, path), route(path, handler) { routes[path] = handler }, log() {}, save() {}, ready: Promise.resolve() }
  const api = createOrchestrator(host, { synthetic, ...deps })
  const b = { ...scope, signal: signal(), sourceIds: () => [], isCurrent: () => true,
    room: api.createRoom('work', 1), boundary: { workspaceRoot: ws, dataDir: data, writableRoots: [ws], readableRoots: [ws] } }
  const services = new Context()
  services.provide('systemPrompt', { tools() {} })
  new ToolsService(services)
  services.tools.setRoot(new NativeToolRegistry())
  ctx.tools = services.tools
  const agent = { session: createTestSession('work', undefined, { agentPreset: 'kin-swarm-master' }) }
  const layer = createScope(services, agent)
  agent.ctx = layer.ctx
  t.after(() => layer.dispose())
  const unmount = api.registerMasterTools(ctx, id => id === 'work' ? b : undefined)
  t.after(unmount)
  for (const hook of handlers['agent/created']) hook({ agent })
  function tool(name, args, extra = {}) {
    const exec = { name, agent, arguments: args, callId: crypto.randomUUID(), signal: signal(), ...extra }
    return { exec, pre: (next = () => ({ kind: 'allow' })) => handlers['tools/pre-execute'][0](exec, next),
      run: async () => JSON.parse(await agent.ctx.tools.get(name, agent).execute(args, exec)) }
  }
  return { api, b, tool, host, handlers, routes, agent, refs, unmount, services }
}

test('batch returns before any completion, overlaps seats, deduplicates and delivers once', async t => {
  const gate = Promise.withResolvers(), starts = [], ends = [], roots = []
  const f = runtime(t, async req => {
    starts.push(performance.now())
    roots.push(req.boundary.workspaceRoot)
    await gate.promise
    const dir = join(req.boundary.workspaceRoot, 'out')
    mkdirSync(dir)
    writeFileSync(join(dir, 'same.md'), req.profile.id)
    ends.push(performance.now())
    return finish(req.profile.id)
  })
  f.b.scratch = true
  const config = f.api.config()
  config.specialists.push({ ...config.specialists.find(p => p.id === 'astra'), id: 'other', model: 'other' })
  f.api.saveConfig(config)
  const jobs = ['astra', 'neon', 'task', 'other'].map((specialistId, i) => ({ specialistId, prompt: 'draft', write: true,
    ...(i === 0 ? { candidatePaths: ['out/'] } : { candidateDirectories: ['out'] }) }))
  const launch = () => f.tool('work_call_specialists', { requestId: 'first', jobs }).run()
  const { batchId, runs } = await launch()
  await tick()
  assert.equal(starts.length, 4)
  assert.equal(new Set(roots).size, 4)
  assert.equal((await launch()).batchId, batchId)
  assert.equal(ends.length, 0)
  const pool = f.api.liveRuns
  const steering = pool.awaitAny('work', 1, batchId, signal())
  pool.steer('work', 1)
  assert.equal(await steering, undefined)
  assert.equal(ends.length, 0)
  const pending = pool.awaitAny('work', 1, batchId, signal())
  gate.resolve()
  const claimed = await pending
  assert.equal(claimed.kind, 'completed')
  pool.settleTool(claimed, false)
  const results = await Promise.all(jobs.map(() => f.tool('work_await_any', { batchId }).run()))
  assert.equal(ends.length, jobs.length)
  assert.deepEqual(results.map(r => r.runId).sort(), runs.map(r => r.runId).sort())
  assert.ok(Math.max(...starts) < Math.min(...ends))
  assert.equal(pool.hasPendingDelivery('work', 1), false)
  assert.equal(pool.hasUndelivered('work', 1), false)
  for (const r of results) {
    assert.equal(r.health, 'completed', r.reason)
    assert.deepEqual(r.changedPaths, [join(f.b.boundary.workspaceRoot, 'slots', r.specialistId, 'out', 'same.md')])
    assert.equal(readFileSync(r.changedPaths[0], 'utf8'), r.specialistId)
  }
})

test('a seat revision change between batch preflight and execution cancels the whole launch', async t => {
  const calls = []
  const f = runtime(t, async req => { calls.push(req); return finish('done') })
  f.b.seatRevs = { neon: 1 }
  const jobs = ['astra', 'neon'].map(specialistId => ({ specialistId, prompt: 'inspect', write: false }))
  const batch = f.tool('work_call_specialists', { requestId: 'drift', jobs }, { token: Symbol() })
  assert.equal((await batch.pre()).kind, 'allow')
  f.b.seatRevs.neon++
  await assert.rejects(batch.run(), /config-changed/)
  assert.equal(f.api.liveRuns.of('work', 1).length, 0)
  assert.deepEqual(calls, [])
})

test('await_any commits only the recorded tool result and rolls back an interrupted receipt', async t => {
  const f = runtime(t, async req => finish(req.profile.id))
  const pool = f.api.liveRuns
  const jobs = ['neon', 'astra'].map(specialistId => ({ specialistId, write: false, prompt: 'inspect' }))
  const launch = () => f.tool('work_call_specialists', { requestId: 'pair', jobs }).run()
  const { batchId, runs } = await launch()
  const claim = () => f.tool('work_await_any', { batchId }, { token: Symbol() })
  const first = claim(), second = claim()
  const [a, b] = await Promise.all([first.run(), second.run()])
  assert.notEqual(a.runId, b.runId)
  assert.equal(pool.hasPendingDelivery('work', 1), true)
  const event = (type, data) => {
    const { session } = f.agent
    const seq = Number(session.seq)
    session.append(type, data, type === 'tool/result' ? { surfaceOp: 'append' } : undefined)
    for (const hook of f.handlers['session/event']) hook(session, session.eventAt(seq))
  }
  event('tool/result', { message: { toolCallId: first.exec.callId, content: [{ type: 'text', text: JSON.stringify(a) }] } })
  event('tool/result', { message: { toolCallId: second.exec.callId, isError: true, content: [] } })
  assert.equal(pool.hasPendingDelivery('work', 1), false)
  assert.equal((await claim().run()).runId, b.runId)
  assert.equal(pool.hasPendingDelivery('work', 1), true)
  event('step/end', {})
  assert.equal(pool.hasPendingDelivery('work', 1), false)
  assert.equal((await f.tool('work_await_any', { batchId }).run()).runId, b.runId)
  assert.equal(pool.of('work', 1).length, 0)
  assert.deepEqual((await launch()).runs.map(r => r.runId), runs.map(r => r.runId))
  assert.equal(pool.of('work', 1).length, 0)
})

test('all failed sealed seats leave a recoverable batch without any readable answer', async t => {
  const { api, b } = runtime(t, async () => { throw Error('unavailable') })
  b.allowedSpecialists = ['neon']
  b.seatModes = { neon: 'human-approve' }
  b.approvePrivate = async () => false
  const batchId = await api.startBlind(b, 'inspect')
  const row = b.room.watch().find(e => e.batchId === batchId)
  assert.equal(row.sealed, true)
  assert.equal(row.seatOutcome, 'failed')
  assert.deepEqual(api.outputs.recover(['work']).problems, [])
  assert.throws(() => api.readRun(scope, row.runId), /output-unavailable/)
})

const nativeId = '12345678-1234-4123-8123-123456789abc'
const denied = { health: 'permission-denied', nativeId, stdout: '', stderr: '', code: 1 }
for (const [seat, flag] of [['neon', '--resume'], ['astra', 'resume'], ['task', '--session-id'], ['opus', '--resume']]) {
  test(seat + ' permission hold resumes exact session and logical run', async t => {
    const calls = [], decision = Promise.withResolvers()
    const f = runtime(t, async req => {
      calls.push(req)
      return calls.length === 1 ? { ...denied, stderr: 'EACCES: open plan.md' } : { ...finish('done'), nativeId }
    })
    f.b.waitForHuman = () => decision.promise
    const run = f.api.liveRuns.start(f.b, { specialistId: seat, prompt: 'inspect' })
    const parked = await run.nextEvent(signal())
    assert.equal(parked.kind, 'parked', parked.result?.stderr)
    assert.equal(parked.waits[0].kind, 'permission')
    assert.equal(parked.waits[0].nativeSessionId, nativeId)
    const saved = () => new SpecialistSessions(f.host.config.dataDir).find('work', 1, seat)
    assert.equal(saved().state, 'waiting-permission')
    assert.match(parked.waits[0].plain, /open plan\.md/)
    const restarted = createOrchestrator(f.host, { synthetic: async () => assert.fail('unexpected launch') })
    assert.deepEqual(restarted.resumeSeats(f.b), [{ specialistId: seat, runId: saved().runId }])
    const diagnostic = f.api.readRun(scope, run.handle)
    assert.equal(diagnostic.diagnostics[0].health, 'permission-denied')
    f.api.liveRuns.settleTool(parked, true)
    decision.resolve(true)
    const result = await run.completion
    assert.equal(result.health, 'completed', result.stderr)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].runId, calls[0].runId)
    assert.equal(calls[1].generation, 1)
    assert.equal(calls[1].write, true)
    assert.equal(calls[1].resume, nativeId)
    const argv = cliArguments(calls[1])
    assert.ok(argv.includes(flag))
    assert.equal(argv[argv.indexOf(flag) + 1], nativeId)
    assert.equal(saved().state, 'ready')
    if (seat === 'neon') {
      const first = cliArguments(calls[0])
      assert.equal(first[first.indexOf('--mode') + 1], 'auto')
      assert.equal(first.includes('--dangerously-skip-permissions'), false)
      assert.equal(argv[argv.indexOf('--mode') + 1], 'auto')
      assert.equal(argv.includes('--dangerously-skip-permissions'), false)
    }
    if (seat === 'opus') {
      assert.notEqual(calls[1].boundary.workspaceRoot, f.b.boundary.workspaceRoot)
      assert.ok(saved().claude.ledgerRevision > 0)
    }
  })
}

test('stale permission cannot launch another process', async t => {
  let count = 0
  const f = runtime(t, async () => { count++; return denied })
  f.b.seatRevs = {}
  f.b.waitForHuman = async () => { f.b.seatRevs.neon = 1; return true }
  const result = await f.api.runSpecialistTool(f.b, { specialistId: 'neon', prompt: 'draft' })
  assert.notEqual(result.health, 'completed')
  assert.equal(count, 1)
})

test('commander review approves an isolated write and checks the returned id', async t => {
  let count = 0
  const f = runtime(t, async () => ++count === 1 ? denied : { ...finish('invalid'), nativeId: 'different' },
    { kinApprovalPolicy: 'commander-full' }, { reviewApproval: async () => ({ decision: 'allow', reason: 'slot only' }) })
  f.b.scratch = true
  const result = await f.api.runSpecialistTool(f.b, { specialistId: 'neon', prompt: 'draft' })
  assert.equal(count, 2)
  assert.equal(result.stderr, 'native-session-mismatch')
  assert.notEqual(result.health, 'completed')
})

test('incremental observer distinguishes an active tool from stagnant heartbeats', () => {
  const events = []
  const observer = new CliObserver(e => events.push(e))
  observer.push('{"type":"tool_')
  assert.equal(events.length, 0)
  observer.push('start","callId":"a"}\n')
  assert.equal(observer.state(10, 20, observer.last + 40), 'quiet')
  observer.push('{"type":"tool_end","callId":"a"}\n')
  observer.last = observer.progress + 22
  assert.equal(observer.state(10, 20, observer.last), 'stalled')
})

function studio(t, synthetic, existing) {
  const f = runtime(t, synthetic)
  const { host, api, routes } = f
  f.unmount()
  let lookup
  api.registerMasterTools = (_, get) => { lookup = get }
  api.registerRoutes(host)
  const sent = []
  const agent = { id: 'work', session: { id: 'work', seq: 0, header: {} }, status: 'running',
    inbox: { nextTurn: [], nextStep: [] }, model: { select() {} }, cancel() {},
    followup(m) { sent.push(m) }, steer(m) { sent.push(m) }, send(m) { sent.push(m) } }
  Object.assign(host.ctx, { agents: new Map([['work', agent]]),
    sessionController: { create: async () => ({ sessionId: 'work' }), rename: async () => {}, resolveAgent: async () => ({ agent }) } })
  host.body = r => r.json()
  host.conversation = async () => ({ sessionId: 'parent' })
  const store = {}
  if (existing) store['work.json'] = { work: existing }
  const load = host.load
  host.load = (name, fallback) => store[name] ?? load(name, fallback)
  host.save = (name, value) => { store[name] = value }
  work(host, () => {}, undefined, api)
  const post = (name, body) => routes['/api/kin/work/' + name].POST(new Request('https://example.test/', {
    method: 'POST', body: JSON.stringify(body) }))
  const get = (name = '') => routes['/api/kin/work' + name].GET(new Request('https://example.test/?id=work'))
  return { ...f, post, get, store, sent, binding: () => lookup('work') }
}
const identity = { id: 'work', expectedGeneration: 1 }
test('generation conflicts return structured HTTP 409 and authenticated host stream carries only changes', async t => {
  const f = studio(t, undefined, { id: 'work', session: 'parent', label: 'test', folder: tmp, state: 'running',
    swarm: true, generation: 2, started: new Date().toISOString() })
  for (const [route, data] of Object.entries({
    answer: { approvalId: 'approve', allow: true }, reply: { askId: 'ask', requestId: 'req', text: 'yes' },
    stop: {}, resume: {}, output: { runId: 'run' }, unseal: { batchId: 'batch' }, archive: { archived: true },
    notice: { eventId: 'event', windowId: 'window', action: 'claim' }, 'allow-rules/clear': {},
    tell: { text: 'more' }, seat: { specialistId: 'astra', mode: 'auto', expectedSeatRev: 0, configVersion: 1, requestId: 'req' },
  })) {
    const response = await f.post(route, { ...identity, ...data })
    assert.equal(response.status, 409)
    assert.equal((await response.json()).code, 'generation_conflict')
  }
  assert.deepEqual(f.sent, [])
  assert.equal(f.store['work.json'].work.state, 'running')
  assert.equal(f.store['work.json'].work.generation, 2)
  const path = '/api/kin/work/events'
  new ConnectionAuthentication(f.services)
  const connection = new HostConnectionService(f.services, [])
  const dispose = connection.fetch.register({ path, methods: ['GET'], fetch: f.routes[path].GET })
  t.after(dispose)
  const transport = connection.createSharedFetchHandler('/api')
  const request = new Request('https://example.test' + path + '?workId=work')
  assert.equal((await transport.fetch(request, { principal: { kind: 'guest' } })).status, 403)
  await assert.rejects(f.routes[path].GET(new Request('https://example.test' + path + '?id=')), { status: 400 })
  f.store['work.json'].other = { ...f.store['work.json'].work, id: 'other' }
  const stream = await transport.fetch(request, { principal: { kind: 'owner' } })
  assert.match(stream.headers.get('content-type'), /text\/event-stream/)
  const reader = stream.body.getReader()
  const receive = async () => JSON.parse(new TextDecoder().decode((await reader.read()).value).slice(6))
  const initial = await receive()
  assert.equal(initial.workId, 'work')
  assert.equal(initial.generation, 2)
  f.api.room('work').speak({ generation: 2, specialistId: 'owner', purpose: 'ordinary', runId: 'first' }, 'example')
  const change = await receive()
  assert.equal(change.workId, 'work')
  assert.equal(change.latestSeq, 1)
  assert.ok(change.revision > initial.revision)
  assert.equal(JSON.stringify(change).includes('example'), false)
  await reader.cancel()
})

test('apart launch enforces seat permissions before first process and seals room and full output', async t => {
  const seen = []
  const f = studio(t, async req => { seen.push(req.profile.id); return finish('private answer ' + req.profile.id) })
  const input = { task: 'review', scratch: true, requestId: 'launch', allowedSpecialists: ['neon', 'astra'],
    seatModes: { neon: 'human-approve' }, defaultSeatMode: 'auto', round: 'apart', expectedConfigVersion: 1 }
  const launched = await f.post('launch', input)
  assert.equal(launched.work.seatStates.find(s => s.specialistId === 'neon').mode, 'human-approve')
  await tick()
  assert.deepEqual(seen, ['astra'])
  assert.equal(f.sent.length, 0)
  const waiting = (await f.get()).work[0].waiting
  assert.equal(waiting[0].specialistId, 'neon')
  await f.post('answer', { ...identity, approvalId: waiting[0].id, allow: true })
  await tick()
  assert.deepEqual(seen, ['astra', 'neon'])
  const events = (await f.get('/room')).events
  assert.equal(events[0].specialistId, 'owner')
  assert.equal(events[0].message, 'review')
  assert.equal(JSON.stringify(events).includes('private answer'), false)
  const sealed = events.filter(e => e.batchId && e.runId)
  assert.deepEqual(sealed.map(e => e.specialistId).sort(), ['astra', 'neon'])
  const read = runId => f.post('output', { ...identity, runId })
  for (const { runId } of sealed) {
    assert.throws(() => f.api.readRun(scope, runId), /output-not-revealed/)
    await assert.rejects(read(runId), /output-not-revealed/)
  }
  const { batchId } = sealed[0]
  assert.equal((await f.post('unseal', { id: 'work', expectedGeneration: 2, batchId })).status, 409)
  assert.doesNotMatch(JSON.stringify([await f.get(), await f.get('/room'), f.sent]), /private answer/)
  await f.post('unseal', { ...identity, batchId })
  for (const { runId, specialistId } of sealed) {
    assert.equal(f.api.readRun(scope, runId).text, 'private answer ' + specialistId)
    assert.equal((await read(runId)).text, 'private answer ' + specialistId)
  }
  assert.equal(f.sent.length, 1)
  await assert.rejects(f.post('launch', { ...input, round: 'together' }), { status: 409 })
})

test('tell keeps active seats, completed artifacts and generation and queues a broadcast', async t => {
  const gate = Promise.withResolvers(), seen = []
  const f = studio(t, async req => {
    seen.push(req.profile.id)
    if (seen.length === 1) await gate.promise
    return { ...finish('done'), nativeId }
  })
  await f.post('launch', { task: 'draft', scratch: true, requestId: 'launch', allowedSpecialists: ['astra', 'neon'] })
  const item = f.store['work.json'].work
  const file = join(item.folder, 'prior.md')
  writeFileSync(file, 'prior')
  item.files = [file]
  item.artifacts = [{ path: file, bytes: 5 }]
  const first = f.api.liveRuns.start(f.binding(), { specialistId: 'astra', prompt: 'prepare' })
  await tick()
  await f.post('tell', { ...identity, requestId: 'tell', text: 'clarify', structuredTarget: true, target: 'all' })
  await tick()
  assert.equal(item.generation, 1)
  assert.equal(first.controller.signal.aborted, false)
  assert.deepEqual(item.files, [file])
  assert.equal(item.artifacts[0].path, file)
  assert.deepEqual(seen, ['astra', 'neon'])
  gate.resolve()
  await first.completion
  await tick()
  assert.deepEqual(seen, ['astra', 'neon', 'astra'])
})

test('completed tell and resumable work retain prior files and native seat identity', async t => {
  const calls = []
  const f = studio(t, async req => { calls.push(req); return { ...finish('done'), nativeId } })
  await f.post('launch', { task: 'draft', scratch: true, allowedSpecialists: ['astra'] })
  const item = f.store['work.json'].work
  const prior = await f.api.runSpecialistTool(f.binding(), { specialistId: 'astra', prompt: 'prepare' })
  assert.equal(prior.health, 'completed', prior.stderr)
  const file = join(item.folder, 'draft.md')
  writeFileSync(file, 'first')
  item.files = [file]
  item.artifacts = [{ path: file, bytes: 5 }]
  item.state = 'done'
  await f.post('tell', { ...identity, target: 'astra', structuredTarget: true, text: 'expand it' })
  await tick()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].resume, nativeId)
  assert.equal(item.state, 'running')
  item.state = 'interrupted'
  const resumed = await f.post('resume', identity)
  assert.equal(resumed.work.state, 'running')
  assert.equal(item.generation, 1)
  assert.deepEqual(item.files, [file])
  assert.equal(item.artifacts[0].path, file)
})

test('observer reads appended JSONL once, including split UTF-8 and rotated files', () => {
  const file = join(tmp, 'events.jsonl')
  const events = []
  const observer = new CliObserver(event => events.push(event))
  const first = Buffer.from(JSON.stringify({ type: 'session', sessionId: nativeId, text: '草稿' }) + '\n')
  writeFileSync(file, first.subarray(0, -5))
  observer.read(file)
  assert.equal(events.length, 0)
  writeFileSync(file, first.subarray(-5), { flag: 'a' })
  observer.read(file)
  observer.read(file)
  assert.equal(observer.nativeId, nativeId)
  assert.deepEqual(events.map(e => e.text), ['草稿'])
  writeFileSync(file, '{"type":"final"}\n')
  observer.read(file)
  assert.equal(events[1].type, 'final')
})
