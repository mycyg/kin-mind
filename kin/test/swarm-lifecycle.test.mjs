import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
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
  contents: ['steward/live-runs', 'steward/blind', 'steward/orchestrator', 'steward/work', 'sensitive-refs']
    .map(m => "export * from './" + m + ".ts'").join('\n') },
  outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
const { RunPool, BlindRound, createOrchestrator, extractCliActivity, SensitiveRefStore, work } = await import(outfile)
const signal = () => new AbortController().signal
const scope = { workId: 'work', generation: 1 }
const ask = (r, key) => r.ask({ kind: 'ask_kin', question: key, idempotencyKey: key }, signal(), Date.now() + 30000)
const finish = response => ({ health: 'completed', code: 0, stdout: response, stderr: '', response })
function runtime(t, synthetic, config = {}, deps = {}) {
  const data = mkdtempSync(join(tmp, 'data-')), ws = mkdtempSync(join(tmp, 'project-'))
  const handlers = {}, routes = {}
  const ctx = { provide(name, value) { ctx[name] = value }, get: name => ctx[name], on(name, fn) { (handlers[name] ??= []).push(fn); return () => {} },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') t.after(dispose) } }
  const refs = new SensitiveRefStore(data)
  const host = { ctx, ms: n => n, mind: { call: async () => ({}) }, config: { dataDir: data }, sensitiveRefs: refs, model: { erased: new Map() },
    load: (name, fallback) => name === 'orchestrator.json' ? { swarmEnabled: true, ...config } : fallback,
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

test('E/B/D: one parked slot releases all affected callers, each incremental wait has a single owner', async t => {
  const exit = Promise.withResolvers(), failed = []
  const p = new RunPool(async () => exit.promise, () => {}, () => true, (_, reason) => failed.push(reason))
  const start = (workId = 'work') => p.start({ ...scope, workId, signal: signal() }, { specialistId: 'task' })
  const a = start(), local = start(), other = start('another'), running = start()
  t.after(() => { a.cancel(); exit.resolve(finish('done')) })
  local.queued(); other.queued(); running.starting(); running.running(); a.starting()
  const attached = [a, local, other, running].map(r => r.nextEvent(signal()))
  const marks = []
  a.onLockControl({ park: id => marks.push(id), unpark: () => marks.push('free') })
  const one = ask(a, 'first')
  a.running()
  a.onParkControl({ setParked: flag => marks.push(flag) })
  const [e, q, remote, active] = await Promise.all(attached)
  assert.equal(a.state(), 'parked')
  assert.deepEqual(q, { ...local.identity(), kind: 'queued', phase: 'waiting-slot', blockedBy: [a.handle], parkedElsewhere: 0 })
  assert.deepEqual(remote, { ...other.identity(), kind: 'queued', phase: 'waiting-slot', blockedBy: [], parkedElsewhere: 1 })
  assert.equal(active.phase, 'running-detached')
  assert.deepEqual(await other.nextEvent(signal()), remote)
  assert.equal(e.waits.length, 1)
  assert.equal((await a.nextEvent(signal())).owner, 'attached')
  assert.equal(p.beginDelivery('work', 1, () => ({})), undefined)
  const two = ask(a, 'second')
  p.settleTool(e, true)
  const batch = p.beginDelivery('work', 1, (_, id) => ({ id }))
  assert.deepEqual(batch.events.map(v => v.waits.map(w => w.requestId)), [['second']])
  assert.equal((await a.nextEvent(signal())).owner, 'delivering')
  assert.equal(p.beginDelivery('work', 1, () => ({})), undefined)
  p.rollbackDelivery(batch.token)
  const second = await a.nextEvent(signal())
  assert.equal(second.waits[0].requestId, 'second')
  p.settleTool(second, true)
  assert.equal(a.answer(e.waits[0].waitId, 'one', 'kin'), 'delivered')
  assert.equal(a.answer(e.waits[0].waitId, 'one', 'kin'), 'duplicate')
  assert.deepEqual(marks, [a.handle, true])
  a.answer(second.waits[0].waitId, 'two', 'kin')
  assert.deepEqual(await Promise.all([one, two]), [{ answer: 'one' }, { answer: 'two' }])
  assert.deepEqual(marks, [a.handle, true, false, 'free'])
  assert.equal(a.state(), 'running')
  const reply = { id: 'work', expectedGeneration: 1, askId: 'ask', requestId: 'owner', text: 'ok' }
  p.enqueueReply(reply); p.enqueueReply(reply)
  assert.throws(() => p.beginDelivery('work', 1, () => { throw Error('save') }), /save/)
  const retry = p.beginDelivery('work', 1, () => ({}))
  assert.deepEqual(retry.events, [{ kind: 'owner-reply', reply }])
  p.failDelivery(retry.token, 'returned'); p.failDelivery(retry.token, 'returned')
  assert.deepEqual(failed, ['returned'])
  exit.resolve(finish('done'))
  await Promise.all([a, local, other, running].map(r => r.completion))
  assert.equal(p.ordinaryLive('work', 1), 0)
  const finals = p.beginDelivery('work', 1, () => ({}))
  assert.equal(finals.events.length, 3)
  p.commitDelivery(finals.token)
  assert.equal(p.find('work', 1, a.handle), undefined)
})

test('live answers never reacquire a slot, replay #4 before the limit and refuse #5 and stale wait IDs', async t => {
  let calls = 0, r
  const { api, tool } = runtime(t, async req => {
    calls++
    r = api.liveRuns.find('work', 1, req.runId)
    const a = ask(r, 'a'), b = ask(r, 'b')
    await Promise.all([a, b])
    await ask(r, 'c')
    const fourth = ask(r, 'd')
    assert.equal(ask(r, 'd'), fourth)
    assert.throws(() => ask(r, 'e'), /needLoopLimitReached/)
    await fourth
    assert.deepEqual(await ask(r, 'd'), { answer: 'yes' })
    return { ...finish('done'), nativeId: 'native' }
  })
  const slot = t.mock.method(api.slots, 'acquire')
  const call = args => tool('work_call_specialist', { specialistId: 'neon', prompt: 'yes', ...args }).run()
  const first = await call({})
  assert.equal(first.kind, 'parked')
  const resume = first.runId
  await assert.rejects(call({ resume }), /wait-id-required/)
  const batch = api.liveRuns.beginDelivery('work', 1, () => ({}))
  const id = batch.events[0].waits[0].waitId
  api.liveRuns.commitDelivery(batch.token)
  const ack = await call({ resume, waitId: first.waits[0].waitId })
  assert.equal(ack.kind, 'answered')
  assert.deepEqual(ack.remainingWaitIds, [id])
  const third = await call({ resume, waitId: id })
  const fourth = await call({ resume, waitId: third.waits[0].waitId })
  assert.equal(fourth.needLoops, 4)
  assert.equal((await call({ resume, waitId: fourth.waits[0].waitId })).response, 'done')
  await assert.rejects(call({ resume, waitId: id }), /expired/)
  assert.equal(slot.mock.callCount(), 1)
  assert.equal(calls, 1)
})

test('continueFrom reuses the task on a new launch exactly once without native resume', async t => {
  const calls = []
  const { tool } = runtime(t, async req => {
    calls.push(req)
    return finish(calls.length === 1 ? 'draft [NEED_FROM_KIN]{"questions":["which?"]}[/NEED_FROM_KIN]' : 'finished')
  })
  const call = args => tool('work_call_specialist', { specialistId: 'task', ...args }).run()
  const result = await call({ prompt: 'original' })
  assert.equal(result.continuation, 'redispatch')
  const next = { continueFrom: result.runId, prompt: 'supplement' }
  assert.equal((await call(next)).response, 'finished')
  assert.match(calls[1].prompt, /original.*draft.*which.*supplement/s)
  assert.equal(calls[1].resume, undefined)
  await assert.rejects(call(next), /expired/)
  assert.equal(calls.length, 2)
})

test('blind seats stay private until the single ordered reveal, with neutral absence and exact Unicode pages', async t => {
  const { api, b } = runtime(t)
  const seats = ['astra', 'task', 'neon']
  const round = new BlindRound(b, seats, api.outputs)
  const a = Promise.withResolvers(), received = []
  const append = t.mock.method(b.room, 'appendBatch')
  const body = '🍃'.repeat(4000) + '尾'
  const input = { ...b, materials: { sourceIds: [], files: [] } }
  const result = round.run({ async runPrivate(dispatch, input) {
    received.push([dispatch.kind, dispatch.seatIndex, input.specialistId])
    if (!dispatch.seatIndex) await a.promise
    if (dispatch.seatIndex === 1) throw Error('seat failed privately')
    return { ...finish(dispatch.seatIndex === 2 ? body : 'first'), runId: 'id' + dispatch.seatIndex }
  } }, input, 10000)
  await tick()
  assert.deepEqual(round.status(), { completed: 2, total: 3 })
  assert.deepEqual(b.room.watch(), [])
  assert.throws(() => api.readRun(b, 'id2'))
  a.resolve()
  const out = await result
  assert.deepEqual(received, seats.map((id, index) => ['blind', index, id]))
  assert.deepEqual(out.seats.map(s => s.status), ['ok', 'failed', 'ok'])
  assert.equal(out.seats[1].reason, 'seat failed privately')
  assert.equal(append.mock.callCount(), 1)
  assert.deepEqual(b.room.watch().map(e => e.kind), ['speech', 'status', 'speech'])
  assert.equal(b.room.watch()[1].message.includes('privately'), false)
  assert.equal(Array.from(out.seats[2].summary).length, 4000)
  assert.equal(api.readRun(b, 'id2').text + api.readRun(b, 'id2', 4000).text, body)
  const before = b.room.watch()
  await new BlindRound(b, seats, api.outputs).run({ async runPrivate() { throw Error('failed') } }, input, 1000)
  assert.deepEqual(b.room.watch(), before)
  assert.equal(append.mock.callCount(), 1)
})

test('blind cancellation wins while timeout waits for the last seat to actually exit', async t => {
  const { api, b } = runtime(t)
  const round = new BlindRound(b, ['task', 'astra'], api.outputs)
  const timeout = Promise.withResolvers(), exit = Promise.withResolvers()
  const pending = round.run({ async runPrivate({ seatIndex }, { signal }) {
    if (seatIndex) { signal.addEventListener('abort', () => timeout.resolve()); await exit.promise }
    return { ...finish('answer'), runId: 'id' + seatIndex }
  } }, { ...b, materials: { sourceIds: [] } }, 5)
  const rejected = assert.rejects(pending, /blind-cancelled/)
  await timeout.promise
  const cancelled = round.abortRound()
  exit.resolve()
  await Promise.all([cancelled, rejected])
  assert.deepEqual(b.room.watch(), [])
  assert.throws(() => api.readRun(b, 'id0'))
})

test('preflight holds the dispatch intent until denial, cancellation or native receipt, including partial replacement', async t => {
  const { b, api, tool, handlers, agent, refs } = runtime(t, async () => finish('answer "A"'))
  const call = extra => tool('work_call_specialist', { specialistId: 'task', prompt: 'test' }, extra)
  const each = () => tool('work_each', { seats: ['task'], prompt: 'test' })
  const reject = Promise.withResolvers()
  const refused = call({ token: Symbol() }).pre(() => reject.promise)
  assert.equal(api.ordinaryLive(b), 1)
  assert.equal((await each().pre()).kind, 'deny')
  reject.resolve({ kind: 'deny', reason: 'refused' })
  assert.equal((await refused).kind, 'deny')
  assert.equal(api.ordinaryLive(b), 0)
  const cancel = new AbortController()
  assert.equal((await call({ token: Symbol(), signal: cancel.signal }).pre()).kind, 'allow')
  cancel.abort()
  assert.equal(api.ordinaryLive(b), 0)
  const a = call({ token: Symbol() }), other = call({ token: Symbol() })
  await Promise.all([a.pre(), other.pre()])
  const [one, two] = await Promise.all([a.run(), other.run()])
  assert.equal(one.health, 'completed')
  assert.equal(refs.get(one.response).text, 'answer "A"')
  assert.equal(api.liveRuns.hasUndelivered('work', 1), false)
  assert.equal(api.liveRuns.hasPendingDelivery('work', 1), true)
  const sessionEvent = (type, data) => {
    const seq = Number(agent.session.seq)
    agent.session.append(type, data, type === 'tool/result' ? { surfaceOp: 'append' } : undefined)
    for (const fn of handlers['session/event']) fn(agent.session, agent.session.eventAt(seq))
  }
  sessionEvent('tool/result', { message: { toolCallId: a.exec.callId, content: [{ type: 'text', text: JSON.stringify(one) }] } })
  sessionEvent('tool/result', { message: { toolCallId: other.exec.callId, isError: true, content: [] } })
  sessionEvent('step/end', {})
  const batch = api.liveRuns.beginDelivery('work', 1, () => ({}))
  assert.deepEqual(batch.events.map(e => e.result.runId), [two.runId])
  api.liveRuns.commitDelivery(batch.token)
  assert.equal(api.liveRuns.hasPendingDelivery('work', 1), false)
})

async function tree(t, synthetic, config = {}, deps = {}) {
  const f = runtime(t, synthetic, { maxGlobalSlots: 1, maxSlotsPerWork: 1, ...config }, deps)
  const { host, handlers } = f
  const { ctx } = host
  const sent = [], pending = new Map(), killed = []
  const hook = (name, ...args) => handlers[name].map(fn => fn(...args))
  const agent = (id, parentSession) => {
    const events = []
    const a = { id, status: 'running', inbox: { nextStep: [], nextTurn: [] }, model: { select() {} },
      session: { id, header: { parentSession }, get seq() { return events.length }, eventAt: i => events[i] },
      emit(type, data) { const event = { type, data, seq: events.length }; events.push(event); hook('session/event', a.session, event) },
      cancel() { a.status = 'idle' }, async whenIdle() {}, async runMaintenance(job) { await job(signal()) },
      followup(msg) { sent.push(msg) }, steer(msg) { sent.push(msg) } }
    ctx.agents.set(id, a)
    return a
  }
  ctx.agents = new Map()
  const lead = agent('work')
  ctx.sessions = { flush: async () => true }
  ctx.sessionController = { create: async () => ({ sessionId: lead.id }), rename: async () => {},
    resolveAgent: async id => ({ agent: ctx.agents.get(id) ?? { followup() {} } }) }
  ctx.subagents = {
    rootOf: () => lead, waitForTreeWork: async () => false,
    async startActivation({ parent, childId }) {
      const a = agent(childId, parent.id)
      const runId = crypto.randomUUID()
      const done = Promise.withResolvers()
      pending.set(childId, { a, done })
      hook('subagent/start', { id: childId, parentSessionId: parent.id, runId })
      return { childId, result: done.promise, async dispose() { done.resolve() } }
    },
  }
  const jobs = { list: () => [], events: { subscribe: () => () => {} }, kill: (id, owner) => killed.push([id, owner]) }
  lead.ctx = { get: name => name === 'jobs' ? jobs : undefined }
  f.unmount()
  work(host, () => {}, undefined, f.api)
  const item = await ctx.kinSteward.background({ session: 'parent', task: 'task', label: 'label', swarm: false })
  sent.length = 0
  const idle = () => {
    lead.emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
    lead.status = 'idle'
    hook('agent/status', { agent: lead, status: 'idle' })
  }
  const start = async (parent, childId, delivery = 'parent') => {
    await ctx.subagents.startActivation({ parent, childId, signal: signal(), delivery })
    return pending.get(childId)
  }
  return { ...f, ctx, lead, item, hook, start, sent, idle, killed }
}

test('one slot: a detached child question reaches the root while it waits for the tree', { timeout: 2000 }, async t => {
  const waiting = Promise.withResolvers(), exit = Promise.withResolvers()
  let receivedAnswer
  const f = await tree(t, async req => {
    const run = f.api.liveRuns.find('work', 1, req.runId)
    receivedAnswer = await ask(run, 'from child')
    return finish('child done')
  })
  f.ctx.subagents.waitForTreeWork = async () => { waiting.resolve(); await exit.promise; return false }
  f.idle()
  await waiting.promise
  const run = f.api.liveRuns.start(f.b, { specialistId: 'task', prompt: 'inspect' })
  await tick()
  assert.equal(f.sent.length, 1)
  assert.equal(f.item.state, 'running')
  const msg = f.sent.shift()
  const { waits } = JSON.parse(f.refs.get(msg.content[0].text).text)
  assert.equal(waits[0].requestId, 'from child')
  f.lead.emit('user/message', msg)
  run.answer(waits[0].waitId, 'yes', 'kin')
  const result = await run.completion
  assert.equal(result.health, 'completed')
  assert.equal(result.response, 'child done')
  assert.deepEqual(receivedAnswer, { answer: 'yes' })
  await tick()
  assert.equal(f.sent.length, 1)
  f.lead.emit('user/message', f.sent.shift())
  exit.resolve()
  await tick()
  assert.equal(f.item.state, 'done')
})

test('grandchild result blocks parent turn, idle and maintenance until actual receipt or failed return', async t => {
  const f = await tree(t)
  const middle = await f.start(f.lead, 'middle', 'caller')
  const parent = middle.a
  const inner = await f.start(parent, 'inner')
  let stopped = false, idle = false
  const turn = Promise.all(f.hook('agent/turn-stopping', { agent: parent, signal: signal() })).then(() => { stopped = true })
  const end = parent.whenIdle().then(() => { idle = true })
  await tick()
  assert.throws(() => parent.runMaintenance(async () => {}), /child-busy/)
  assert.equal(stopped, false)
  assert.equal(idle, false)
  const msg = { id: 'notice', source: { kind: 'subagent-settled', senderSessionId: 'inner' }, content: [] }
  parent.emit('agent/inbox/spliced', { inserted: [msg] })
  inner.done.resolve()
  await tick()
  assert.equal(idle, false)
  f.hook('agent/inbox/claimed', { agent: parent, message: msg, turn: 1 })
  parent.inbox.nextTurn.push(msg)
  parent.inbox.remove = id => { assert.equal(id, msg.id); parent.inbox.nextTurn.shift(); return true }
  parent.emit('turn/end', { turn: 1, reason: { kind: 'error' } })
  middle.done.resolve()
  await Promise.all([turn, end])
  await tick()
  assert.equal(f.item.state, 'failed')
  assert.equal(f.item.held.at(-1).message.id, msg.id)
  assert.equal(f.item.held.at(-1).failed, true)
  assert.deepEqual(parent.inbox.nextTurn, [])
})

test('owned finite native jobs block settlement and stop waits for the matching producer', async t => {
  const f = await tree(t)
  const data = { jobId: 'job', kind: 'bash', owner: 'work', toolCall: { rootCallId: 'root', callId: 'nested' } }
  f.lead.emit('tool/call', { callId: 'root' })
  f.lead.emit('job/registered', { ...data, jobId: 'other', owner: 'other' })
  f.lead.emit('job/registered', { ...data, jobId: 'pty', kind: 'pty-send' })
  f.lead.emit('job/registered', { ...data, jobId: 'unbound', toolCall: undefined })
  f.lead.emit('job/registered', data)
  f.idle()
  await tick()
  assert.equal(f.item.state, 'running')
  f.ctx.kinSteward.stop('work')
  await tick()
  assert.deepEqual(f.killed, [['job', 'work']])
  assert.equal(f.item.state, 'running')
  f.lead.emit('job/settled', { ...data, producerReported: true })
  await tick()
  assert.equal(f.item.state, 'stopped')
})

test('DSH registers only local collaboration tools and disabling MCP resolves parked questions synchronously', async t => {
  const { host: { ctx }, services, api, agent: parent, handlers, tool } =
    runtime(t, undefined, { specialistMcp: true, specialistPeerAsk: 'via-kin' })
  let agent, names, asked
  const localNames = () => agent.ctx.tools.getAll(agent).map(t => t.name).sort()
  Object.assign(ctx, { agents: new Map([['work', parent]]), agentPresets: { resolve: async id => ({ id }) },
    sandboxPolicy: { overrideOf: () => 'workspace-write' }, approval: { overrideOf: () => 'ask' },
    subagents: { async startActivation({ childId, agentPreset }) {
      agent = { session: createTestSession(childId, undefined, { parentSession: 'work', agentPreset }) }
      const scope = createScope(services, agent)
      agent.ctx = scope.ctx
      for (const hook of handlers['agent/created']) hook({ agent })
      names = localNames()
      const exec = { agent, signal: signal(), callId: 'ask' }
      const ask = agent.ctx.tools.get('ask_kin', agent)
      asked = ask.execute({ question: 'which file?' }, exec)
      return { result: asked.then(text => ({ stopReason: 'completed', output: [{ type: 'text', text }] })),
        dispose: () => scope.dispose() }
    } } })
  const parked = await tool('work_call_specialist', { specialistId: 'task', prompt: 'test', ephemeral: true }).run()
  assert.deepEqual(names, ['ask_kin', 'peer_ask', 'read_output', 'report_step', 'work_search_files'])
  assert.equal(parked.kind, 'parked')
  const run = api.liveRuns.find('work', 1, parked.runId)
  api.saveConfig({ ...api.config(), specialistMcp: false })
  assert.deepEqual(localNames(), ['work_search_files'])
  assert.deepEqual(run.openWaits(), [])
  assert.deepEqual(JSON.parse(await asked), { cancelled: true })
  await run.completion
})

test('work_each holds exclusivity during a private model review and exposes the full answer only after reveal', async t => {
  const { host, api, b, tool, agent } = runtime(t)
  const all = agent.ctx.tools.getAll(agent).map(t => t.name).filter(name => name.startsWith('work_'))
  assert.equal(new Set(all.filter(name => name !== 'work_weave')).size, 20)
  for (const name of ['work_call_specialists', 'work_await_any']) assert.equal(all.filter(n => n === name).length, 1)
  assert.equal(all.filter(name => name === 'work_weave').length, 1)
  const release = Promise.withResolvers(), received = Promise.withResolvers()
  host.model.stream = async function* (options) {
    received.resolve(options)
    await release.promise
    yield { type: 'block-end', block: { type: 'text', text: 'review' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const each = tool('work_each', { seats: ['task'], prompt: 'evaluate' })
  assert.equal((await each.pre()).kind, 'allow')
  const finished = each.run()
  const req = await received.promise
  assert.deepEqual(req.tools, [])
  assert.equal(req.provider, 'kin')
  assert.equal(req.model, 'task')
  assert.deepEqual(api.blindStatus(b), { total: 1, completed: 0 })
  assert.deepEqual(b.room.watch(), [])
  assert.equal((await tool('work_call_specialist', { specialistId: 'neon', prompt: 'test' }).pre()).kind, 'deny')
  assert.equal((await tool('work_run_gate', {}).pre()).kind, 'deny')
  release.resolve()
  const { seats } = await finished
  assert.equal(api.exclusive(b), false)
  assert.equal(seats[0].summary, 'review')
  assert.equal(seats[0].seatSeq, b.room.watch()[0].seq)
  assert.equal((await tool('work_read_run', { runId: seats[0].runId, offset: 0 }).run()).text, 'review')
  assert.equal(b.room.watch().length, 1)
})

test('CLI preparation sends credentials only in the child environment and the shared MCP chain rejects a fifth question', async t => {
  const replies = []
  let launchError
  const { tool, api } = runtime(t, async req => {
    const grant = await req.prepareLaunch({ argv: ['codex', 'exec', '-'], backend: req.profile.backend })
      .catch(error => { launchError = error; throw error })
    const { KIN_SWARM_MCP_URL: url, KIN_SWARM_MCP_TOKEN: token } = grant.env
    assert.ok(url && token)
    assert.match(grant.argv.join(' '), /mcp_servers.kin_swarm/)
    assert.ok(!grant.argv.join(' ').includes(token))
    const ask = async n => {
      const res = await fetch(url + '/ask', { method: 'POST', headers: { Authorization: 'Bearer ' + token },
        body: JSON.stringify({ kind: 'ask_kin', question: 'question ' + n, request_id: 'q' + n }) })
      return { code: res.status, body: await res.json() }
    }
    for (const i of [1, 2, 3, 4, 4, 5]) replies.push(await ask(i))
    grant.revoke()
    return finish('done')
  }, { specialistMcp: true })
  const call = extra => tool('work_call_specialist', { specialistId: 'astra', prompt: 'ok', ...extra }).run()
  let result = await call({})
  if (launchError) throw launchError
  for (let n = 1; n <= 4; n++) {
    assert.equal(result.kind, 'parked', result.health)
    assert.equal(result.needLoops, n)
    result = await call({ resume: result.runId, waitId: result.waits[0].waitId })
  }
  assert.equal(result.response, 'done')
  assert.deepEqual(replies.map(r => r.code), [200, 200, 200, 200, 200, 409])
  assert.deepEqual(replies[4], replies[3])
  assert.match(JSON.stringify(replies[5].body), /needLoopLimitReached/)
  assert.equal(api.ordinaryLive(scope), 0)
})

test('idle retries reuse the durable batch and missing receipts exhaust only the prescribed delays', async t => {
  const f = await tree(t)
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  f.lead.status = 'idle'
  f.api.liveRuns.enqueueReply({ id: 'work', expectedGeneration: 1, askId: 'ask', requestId: 'reply', text: 'answer' })
  await tick()
  const original = structuredClone(f.item.pendingDelivery)
  assert.deepEqual(f.sent, [original.msg])
  for (const delay of [300, 1000, 3000, 3000, 3000]) {
    const count = f.sent.length
    t.mock.timers.tick(delay - 1)
    await tick()
    assert.equal(f.sent.length, count)
    t.mock.timers.tick(1)
    await tick()
    assert.equal(f.sent.length, count + 1)
    assert.deepEqual(f.sent.at(-1), original.msg)
  }
  assert.equal(f.item.state, 'failed')
  assert.equal(f.item.pendingDelivery, undefined)
  assert.equal(f.api.liveRuns.hasPendingDelivery('work', 1), false)
})

test('an attach preflight pins the old run and cannot turn into native resume when that run exits', async t => {
  const exit = Promise.withResolvers()
  let launches = 0
  const f = runtime(t, async () => { launches++; await exit.promise; return { ...finish('done'), nativeId: 'native' } })
  const run = f.api.liveRuns.start(f.b, { specialistId: 'neon', prompt: 'test' })
  const attach = f.tool('work_call_specialist', { specialistId: 'neon', resume: run.handle, prompt: 'new' }, { token: Symbol() })
  assert.equal((await attach.pre()).kind, 'allow')
  exit.resolve()
  await run.completion
  const batch = f.api.liveRuns.beginDelivery('work', 1, () => ({}))
  f.api.liveRuns.commitDelivery(batch.token)
  await assert.rejects(attach.run(), /expired/)
  assert.equal(launches, 1)
})

test('stop waits for a directly dispatched specialist outside LiveRuns even when the lead is idle', async t => {
  const started = Promise.withResolvers(), exit = Promise.withResolvers()
  const f = await tree(t, async req => {
    started.resolve(req)
    await exit.promise
    return finish('late')
  })
  const result = f.api.runSpecialistTool(f.b, { specialistId: 'task', prompt: 'review' })
  const req = await started.promise
  f.lead.status = 'idle'
  assert.equal(f.api.liveRuns.of('work', 1).length, 0)
  assert.equal(f.api.ordinaryLive(scope), 1)
  f.ctx.kinSteward.stop('work')
  await tick()
  assert.equal(req.signal.aborted, true)
  assert.equal(f.item.state, 'running')
  assert.equal(f.item.ended, undefined)
  exit.resolve()
  await result
  await tick()
  assert.equal(f.item.state, 'stopped')
  assert.equal(f.api.ordinaryLive(scope), 0)
})

test('kin_swarm MCP injects ELECTRON_RUN_AS_NODE=1 for codex-cli and claude-cli under Electron', async t => {
  const prevElectron = Object.getOwnPropertyDescriptor(process.versions, 'electron')
  Object.defineProperty(process.versions, 'electron', { value: '35.0.0', configurable: true, enumerable: true })
  t.after(() => {
    if (prevElectron) Object.defineProperty(process.versions, 'electron', prevElectron)
    else delete process.versions.electron
  })
  const captured = {}
  const { tool } = runtime(t, async req => {
    const argv = req.profile.backend === 'codex-cli' ? ['codex', 'exec', '-'] : ['claude', '--print', '--tools', 'Read']
    const grant = await req.prepareLaunch({ argv, backend: req.profile.backend })
    captured[req.profile.backend] = { argv: [...grant.argv], env: { ...grant.env } }
    grant.revoke()
    return finish('ok')
  }, { specialistMcp: true })
  await tool('work_call_specialist', { specialistId: 'astra', prompt: 'check codex' }).run()
  await tool('work_call_specialist', { specialistId: 'opus', prompt: 'check claude' }).run()
  assert.equal(captured['codex-cli'].env.ELECTRON_RUN_AS_NODE, '1')
  assert.match(captured['codex-cli'].argv.join(' '), /ELECTRON_RUN_AS_NODE/)
  assert.equal(captured['claude-cli'].env.ELECTRON_RUN_AS_NODE, '1')
  const mcpIdx = captured['claude-cli'].argv.indexOf('--mcp-config')
  assert.ok(mcpIdx >= 0)
  const mcpCfg = JSON.parse(captured['claude-cli'].argv[mcpIdx + 1])
  assert.equal(mcpCfg.mcpServers.kin_swarm.env.ELECTRON_RUN_AS_NODE, '1')
})

test('extractCliActivity maps streaming CLI events cleanly across claude, codex and agy without leaking details', () => {
  assert.equal(extractCliActivity('claude-cli', { type: 'system', subtype: 'init' }), '已启动会话')
  assert.equal(extractCliActivity('claude-cli', { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/tmp/secret.ts' } }] } }), '编辑文件')
  assert.equal(extractCliActivity('claude-cli', { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__kin_swarm__report_step' }] } }), undefined)
  assert.equal(extractCliActivity('claude-cli', { type: 'content_block_start', content_block: { type: 'thinking' } }), '深度思考中')
  assert.equal(extractCliActivity('codex-cli', { type: 'turn.started' }), '开始分析任务')
  assert.equal(extractCliActivity('codex-cli', { type: 'item.started', item: { type: 'command_execution' } }), '运行命令检查')
  assert.equal(extractCliActivity('codex-cli', { type: 'item.completed', item: { type: 'file_change' } }), '修改工作区文件')
  assert.equal(extractCliActivity('codex-cli', { type: 'item.started', item: { type: 'mcp_tool_call', tool: 'report_step' } }), undefined)
  assert.equal(extractCliActivity('agy-cli', { event: 'init' }), '已启动会话')
  assert.equal(extractCliActivity('agy-cli', { event: 'step_update', step_update: { step_type: 'tool', tool_info: { name: 'read_file' } } }), '读取文件')
  assert.equal(extractCliActivity('agy-cli', { event: 'step_update', step_update: { step_type: 'thinking' } }), '深度思考中')
  assert.equal(extractCliActivity('agy-cli', { event: 'step_update', step_update: { step_type: 'agent_response' } }), '正在整理回复')
})

test('activeRuns and /api/kin/work immediately publish live running state, CLI stream progress, explicit report_step precedence, and clear on completion', async t => {
  const entered = Promise.withResolvers(), exit = Promise.withResolvers()
  const f = await tree(t, async req => {
    entered.resolve(req)
    await exit.promise
    return finish('done')
  })
  f.item.swarm = true
  const b = { ...scope, signal: signal(), sourceIds: () => [], isCurrent: () => true,
    room: f.api.createRoom('work', 1), boundary: { workspaceRoot: f.item.folder, dataDir: f.host.config.dataDir, writableRoots: [f.item.folder], readableRoots: [f.item.folder] } }
  const liveRun = f.api.liveRuns.start(b, { specialistId: 'astra', prompt: 'inspect files' })
  const req = await entered.promise

  // Immediately visible while in flight via activeRunsOf and /api/kin/work
  const midRuns = f.api.activeRunsOf('work')
  assert.equal(midRuns.length, 1)
  assert.equal(midRuns[0].specialistId, 'astra')
  assert.equal(midRuns[0].state, 'running')
  assert.ok(midRuns[0].startedAt)
  assert.ok(midRuns[0].lastActivityAt)

  // Streaming CLI event updates live progress immediately
  req.onCliEvent?.({ type: 'item.started', item: { type: 'file_change' } })
  const snap1 = await f.routes['/api/kin/work'].GET({ url: '/api/kin/work?id=work' })
  const view1 = snap1.work[0]
  assert.equal(view1.activeRuns[0].progress?.text, '修改工作区文件')
  assert.equal(view1.doing[0].progress?.text, '修改工作区文件')
  assert.equal(view1.doing[0].role, 'work')
  assert.ok(view1.doing[0].startedAt)
  assert.ok(view1.doing[0].lastActivityAt)
  assert.equal(view1.still.running, true)
  assert.equal(view1.still.leadActive, true)
  assert.ok(view1.still.lastActivityAt)

  // Explicit report_step takes precedence over subsequent passive CLI events while running
  liveRun.report('正在核对核心指标')
  req.onCliEvent?.({ type: 'item.started', item: { type: 'reasoning' } })
  const snap2 = await f.routes['/api/kin/work'].GET({ url: '/api/kin/work?id=work' })
  assert.equal(snap2.work[0].doing[0].progress?.text, '正在核对核心指标')
  assert.equal(snap2.work[0].activeRuns[0].progress?.text, '正在核对核心指标')

  exit.resolve()
  await liveRun.completion
  assert.deepEqual(f.api.activeRunsOf('work'), [])
})

test('claude pre-send review and direct runSpecialistTool publish live state immediately and clean up on completion', async t => {
  const reviewEntered = Promise.withResolvers(), reviewRelease = Promise.withResolvers()
  const directEntered = Promise.withResolvers(), directRelease = Promise.withResolvers()
  const { api, b, tool } = runtime(t, async req => {
    directEntered.resolve(req)
    await directRelease.promise
    return finish('audited')
  }, { claudeCnDesensitize: true }, {
    reviewClaudePayload: async req => {
      reviewEntered.resolve(req)
      await reviewRelease.promise
      return { allowed: true, modified: true, text: 'sanitized task', replacements: [] }
    },
  })

  // 1. Claude pre-send review publishes a preflight active run while DeepSeek-Flash review is in flight.
  const previewCall = tool('work_call_specialist', { specialistId: 'opus', prompt: 'review draft' }).run()
  await reviewEntered.promise
  const duringPreview = api.activeRunsOf('work')
  assert.equal(duringPreview.length, 1)
  assert.equal(duringPreview[0].specialistId, 'opus')
  assert.equal(duringPreview[0].state, 'preflight')
  assert.match(duringPreview[0].progress?.text ?? '', /脱敏预检/)
  reviewRelease.resolve()
  const previewOut = await previewCall
  assert.equal(previewOut.kind, 'claude_pre_send_review')
  assert.deepEqual(api.activeRunsOf('work'), [], 'temporary preview activeRun must be removed after review returns')

  // 2. Direct runSpecialistTool (outside LiveRuns, e.g. audit/polish/tell) also publishes live state & progress.
  const directCall = api.runSpecialistTool(b, { specialistId: 'astra', prompt: 'audit changes', purpose: 'gate-audit', auditMode: 'independent-session' })
  const directReq = await directEntered.promise
  directReq.onCliEvent?.({ type: 'item.started', item: { type: 'command_execution' } })
  const duringDirect = api.activeRunsOf('work')
  assert.equal(duringDirect.length, 1)
  assert.equal(duringDirect[0].specialistId, 'astra')
  assert.equal(duringDirect[0].role, 'audit')
  assert.equal(duringDirect[0].auditMode, 'independent-session')
  assert.equal(duringDirect[0].state, 'running')
  assert.equal(duringDirect[0].progress?.text, '运行命令检查')
  directRelease.resolve()
  await directCall
  assert.deepEqual(api.activeRunsOf('work'), [])
})

test('human approval escalates displayState to parked without faking RunPool park, and queued clears stale approval progress', async t => {
  const neonEntered = Promise.withResolvers(), neonExit = Promise.withResolvers()
  const astraEntered = Promise.withResolvers(), astraExit = Promise.withResolvers()
  const humanEntered = Promise.withResolvers(), humanGate = Promise.withResolvers()
  const f = await tree(t, async req => {
    if (req.profile.id === 'neon') {
      neonEntered.resolve(req)
      await neonExit.promise
      return finish('neon-done')
    }
    astraEntered.resolve(req)
    await astraExit.promise
    return finish('astra-done')
  }, { maxGlobalSlots: 1, maxSlotsPerWork: 1, kinApprovalPolicy: 'safe-auto' }, {
    reviewApproval: async () => ({ decision: 'escalate', allow: false, reason: 'needs human confirmation' }),
  })
  f.item.swarm = true
  const room = f.api.createRoom('work', 1)
  const baseBinding = {
    ...scope,
    signal: signal(),
    sourceIds: () => [],
    isCurrent: () => true,
    room,
    boundary: { workspaceRoot: f.item.folder, dataDir: f.host.config.dataDir, writableRoots: [f.item.folder], readableRoots: [f.item.folder] },
  }

  // Occupy the single global slot with neon so astra must queue after human approval.
  const neonRun = f.api.liveRuns.start(baseBinding, { specialistId: 'neon', prompt: 'hold slot' })
  await neonEntered.promise

  const astraRun = f.api.liveRuns.start({
    ...baseBinding,
    seatModes: { astra: 'kin-approve' },
    waitForHuman: async () => {
      humanEntered.resolve()
      return await humanGate.promise
    },
  }, { specialistId: 'astra', prompt: 'needs confirmation' })
  await humanEntered.promise

  // 1. During human approval: displayState is 'parked' with '等待人工确认', while RunPool state() stays 'preflight'.
  assert.equal(astraRun.state(), 'preflight')
  assert.equal(astraRun.displayState(), 'parked')
  const duringApprovalActive = f.api.activeRunsOf('work').find(r => r.runId === astraRun.key.runId)
  assert.equal(duringApprovalActive?.state, 'parked')
  assert.equal(duringApprovalActive?.progress?.text, '等待人工确认')
  const snapApproval = (await f.routes['/api/kin/work'].GET({ url: '/api/kin/work?id=work' })).work[0]
  const approvalDoing = snapApproval.doing.find(r => r.runId === astraRun.key.runId)
  const approvalActive = snapApproval.activeRuns.find(r => r.runId === astraRun.key.runId)
  assert.equal(approvalDoing?.state, 'parked')
  assert.equal(approvalDoing?.progress?.text, '等待人工确认')
  assert.equal(approvalActive?.state, 'parked')
  assert.equal(approvalActive?.progress?.text, '等待人工确认')

  // 2. After human approves, astra blocks on the single slot: state becomes 'queued' and stale approval progress clears.
  humanGate.resolve(true)
  await tick()
  await tick()
  assert.equal(astraRun.state(), 'queued')
  assert.equal(astraRun.displayState(), 'queued')
  const queuedActive = f.api.activeRunsOf('work').find(r => r.runId === astraRun.key.runId)
  assert.equal(queuedActive?.state, 'queued')
  assert.equal(queuedActive?.progress, undefined)
  const snapQueued = (await f.routes['/api/kin/work'].GET({ url: '/api/kin/work?id=work' })).work[0]
  const queuedDoing = snapQueued.doing.find(r => r.runId === astraRun.key.runId)
  assert.equal(queuedDoing?.state, 'queued')
  assert.equal(queuedDoing?.progress, undefined)
  assert.equal(snapQueued.activeRuns.find(r => r.runId === astraRun.key.runId)?.progress, undefined)

  // 3. Releasing neon unblocks astra into 'running' cleanly.
  neonExit.resolve()
  await neonRun.completion
  await astraEntered.promise
  assert.equal(astraRun.displayState(), 'running')
  const snapRunning = (await f.routes['/api/kin/work'].GET({ url: '/api/kin/work?id=work' })).work[0]
  assert.equal(snapRunning.doing.find(r => r.runId === astraRun.key.runId)?.state, 'running')
  assert.equal(snapRunning.doing.find(r => r.runId === astraRun.key.runId)?.progress, undefined)

  astraExit.resolve()
  await astraRun.completion
  assert.deepEqual(f.api.activeRunsOf('work'), [])
})
