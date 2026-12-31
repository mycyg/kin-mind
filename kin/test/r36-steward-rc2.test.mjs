import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ToolsService, defineTool, assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createTestSession } from './helpers/session.mjs'

process.env.KIN_SWARM_DISABLE_CLI_DISCOVERY = '1'
process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC = '1'
const root = mkdtempSync(join(import.meta.dirname, '.steward-'))
after(() => rmSync(root, { recursive: true, force: true }))
const outfile = join(root, 'runtime.mjs')
await build({ stdin: { resolveDir: join(import.meta.dirname, '../src'), contents: [
  'steward/structured-output', 'steward/helpers', 'steward/work', 'steward/orchestrator',
  'phone-relay/chat-stream', 'client/lg/words/tools', 'sensitive-refs',
].map(path => "export * from './" + path + ".ts'").join('\n') }, outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
const kin = await import(outfile)
const signal = () => new AbortController().signal
const schema = { type: 'object', additionalProperties: false, required: ['artifacts', 'summary'], properties: {
  artifacts: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', minLength: 1 } },
  summary: { type: 'string', minLength: 2 },
} }
const payload = { artifacts: ['draft'], summary: 'ok' }
const toolName = 'structured_output'
function fixture(t) {
  const cwd = mkdtempSync(join(root, 'project-')), dataDir = mkdtempSync(join(root, 'data-'))
  writeFileSync(join(cwd, 'draft'), 'text')
  const hooks = {}, routes = {}, store = { 'orchestrator.json': { swarmEnabled: true, externalWorkRoot: mkdtempSync(join(root, 'external-')) } }
  const ctx = {
    get: name => ctx[name], provide(name, service) { ctx[name] = service },
    on(name, fn) { (hooks[name] ??= []).push(fn); return () => {} },
    effect(fn) { const release = fn(); if (release) t.after(release) },
    agents: new Map(), agentPresets: { resolve: async id => ({ id }), serviceFor() {} },
  }
  const host = { ctx, config: { dataDir }, sensitiveRefs: new kin.SensitiveRefStore(dataDir), model: { erased: new Map(), messageLinks: new Map() },
    ready: Promise.resolve(), ms: n => n, log() {}, mind: { call: async () => ({}) },
    load: (name, fallback) => store[name] ?? fallback, save(name, value) { store[name] = structuredClone(value) },
    file: name => join(dataDir, name), onForgot() {}, onSessionDeleted(fn) { return ctx.on('deleted', fn) }, body: request => request.json(),
    route(name, handlers) { routes[name] = handlers }, conversations: () => ({ app: { sessionId: 'app' } }) }
  const emit = (name, ...args) => hooks[name]?.forEach(fn => fn(...args))
  return { cwd, host, ctx, hooks, routes, store, emit }
}

test('RC2 declaration strips nested keywords while full validation enforces schema, bounds and canonical files', t => {
  const { cwd } = fixture(t)
  const declaration = kin.normalizeStructuredToolSchema(schema)
  assertObjectJsonSchema(declaration)
  assert.equal(declaration.properties.artifacts.maxItems, undefined)
  assert.equal(schema.properties.artifacts.maxItems, 3)
  const check = value => kin.validateStructuredOutput(value, { schema, cwd, checkFiles: true, artifactBounds: { min: 0, max: 2 } })
  assert.deepEqual(check(payload), { ok: true, value: payload })
  for (const value of [{ artifacts: ['draft'] }, { ...payload, summary: 1 }, { ...payload, summary: 'x' }, { ...payload, extra: true }])
    assert.equal(check(value).code, 'invalid-tool-call')
  for (const artifacts of [[], ['x', 'y', 'z']]) assert.equal(check({ ...payload, artifacts }).code, 'invalid-artifact-count')
  for (const other of ['draft', './draft']) assert.equal(check({ ...payload, artifacts: ['draft', other] }).code, 'duplicate-artifact-path')
  writeFileSync(join(cwd, 'empty'), '')
  symlinkSync(outfile, join(cwd, 'escape'))
  for (const file of ['', ' draft', 'draft ', 'd\0', '~/draft', '.', '../runtime.mjs', outfile, 'escape', 'missing', 'empty'])
    assert.equal(check({ ...payload, artifacts: [file] }).code, 'invalid-artifact', file)
})

test('submission waits for its matching result and rejects pending input, sibling calls, cancellation and stale executions', async t => {
  const { cwd } = fixture(t)
  let tool, section, last = 'other'
  const controller = new AbortController()
  const agent = { session: { seq: 1, eventAt: () => ({ type: 'assistant/message', data: { message: { content: [
    { type: 'tool-call', id: 'submit' }, { type: 'tool-call', id: last },
  ] } } }) }, inbox: { nextStep: [], nextTurn: [] }, ctx: {
    tools: { register(value) { tool = value; return () => { tool = undefined } } },
    systemPrompt: { section(value) { section = value; return () => { section = undefined } } },
  } }
  const handle = kin.attachStructuredOutput(agent, { schema, cwd, checkFiles: true, signal: controller.signal })
  assert.equal(section.order, 9900)
  assert.equal(section.name, 'tool:structured_output')
  const exec = { name: toolName, agent, callId: 'submit', token: {}, concludeTurn: t.mock.fn() }
  const submit = tool.execute
  await assert.rejects(submit(payload, exec), /not-last/)
  last = 'submit'
  await assert.rejects(submit(payload, { ...exec, agent: {} }), /inactive/)
  for (const queue of Object.values(agent.inbox)) {
    queue.push({})
    await assert.rejects(submit(payload, exec), /pending-input/)
    queue.pop()
  }
  await submit(payload, exec)
  assert.equal(exec.concludeTurn.mock.callCount(), 1)
  handle.onToolResult({ ...exec, token: {} }, {})
  assert.equal(handle.confirmed(), undefined)
  handle.onToolResult(exec, { isError: true })
  handle.onToolResult(exec, {})
  assert.equal(handle.confirmed(), undefined)
  exec.token = {}
  const value = structuredClone(payload)
  await submit(value, exec)
  value.summary = 'changed'
  handle.onToolResult(exec, {})
  assert.deepEqual(handle.confirmed(), payload)
  await assert.rejects(submit(payload, exec), /already-submitted/)
  handle.dispose()
  handle.onToolResult(exec, {})
  assert.deepEqual([handle.confirmed(), tool, section], [undefined, undefined, undefined])
  await assert.rejects(submit(payload, exec), /inactive/)
})

test('pre-bound native helpers isolate concurrent submissions and release tools on completion, timeout, abort and disposal', async t => {
  const { host, ctx, cwd, emit, hooks } = fixture(t)
  host.conversation = async () => ({ sessionId: 'parent' })
  ctx.sessionController = { resolveAgent: async () => ({ agent: { session: { id: 'parent' } } }) }
  const children = new Map()
  ctx.subagents = { async startActivation(req) {
    assert.equal(req.agentPreset, 'kin-crew')
    assert.ok(req.childId)
    assert.equal('outputSchema' in req, false)
    const tools = new Map()
    const agent = { session: { id: req.childId, header: { parentSession: 'parent' } }, ctx: { tools: {
      register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) },
      restrict({ deny }) { assert.deepEqual(new Set(deny), kin.EXPERIMENTAL_BLOCKED_TOOLS) },
    } } }
    emit('agent/created', { agent })
    assert.ok(tools.has(toolName))
    const result = Promise.withResolvers()
    const finish = (stopReason = 'completed') => result.resolve({ stopReason, output: [] })
    children.set(req.label, { tools, agent, finish })
    return { childId: req.childId, result: result.promise, async dispose() { finish('aborted') } }
  } }
  const run = kin.helpers(host, () => {})
  const start = (label, overrides) => run({ cwd, label, prompt: 'draft', timeoutMs: 3000, signal: signal(), outputSchema: schema, ...overrides })
  const a = start('a'), b = start('b')
  await tick()
  const { tools, agent, finish } = children.get('a')
  assert.notEqual(agent.session.id, children.get('b').agent.session.id)
  for (const name of kin.EXPERIMENTAL_BLOCKED_TOOLS)
    assert.equal((await hooks['tools/pre-execute'][0]({ name, agent }, () => 'allowed')).kind, 'deny')
  const exec = { name: toolName, agent, callId: 'call' }
  await tools.get(toolName).execute(payload, exec)
  emit('tools/result', exec, { isError: false })
  // RC2 finishDisposal releases the agent before resolving activation.result.
  emit('agent/disposed', { agent })
  finish()
  children.get('b').finish()
  assert.deepEqual((await a).structured, payload)
  const missing = await b
  assert.deepEqual([missing.state, missing.diagnostic, missing.structured], ['failed', 'structured-output-missing', undefined])
  const controller = new AbortController()
  const aborted = start('abort', { signal: controller.signal })
  await tick()
  const child = children.get('abort')
  await child.tools.get(toolName).execute(payload, { ...exec, agent: child.agent })
  controller.abort()
  emit('tools/result', { ...exec, agent: child.agent }, {})
  assert.equal((await aborted).structured, undefined)
  assert.equal((await start('timeout', { timeoutMs: 5 })).state, 'timed-out')
  const disposed = start('dispose')
  await tick()
  emit('agent/disposed', children.get('dispose'))
  children.get('dispose').finish()
  assert.equal((await disposed).state, 'failed')
  for (const child of children.values()) assert.equal(child.tools.size, 0)
})

test('UTF-8 head and tail retain entire characters, exact omissions and controlled summaries respect erasure', async t => {
  const original = '甲😀乙中间丙😀丁'
  const result = kin.retainHeadTailText(original, { headBytes: 6, tailBytes: 6 })
  assert.equal(result.omittedBytes, Buffer.byteLength(original) - 6)
  assert.match(result.text, /^甲.*已省略 20 字节.*丁$/s)
  assert.doesNotMatch(result.text, /�|[\uD800-\uDFFF]/u)
  assert.deepEqual(kin.retainItems([1, 2, 3], 2), { items: [1, 2], omitted: 1 })
  const { host } = fixture(t)
  const seen = []
  host.model.summarizeControlled = async opts => {
    seen.push(opts.purpose)
    return { text: '已核对', provider: 'deepseek', model: 'deepseek-flash', effort: 'max' }
  }
  const api = kin.createOrchestrator(host)
  const input = { text: original, sourceIds: ['src'] }
  assert.equal(await api.digestWorkStage(input), '已核对')
  assert.equal(await api.digestToolOutput(input), '已核对')
  host.model.erased.set('src', true)
  assert.equal(await api.digestToolOutput(input), undefined)
  assert.deepEqual(seen, ['stage-summary', 'tool-summary'])
  assert.equal(await kin.digestWorkStage(input), original)
  assert.equal(await kin.digestToolOutput({ ...input, digest: async () => { throw Error() } }), original)
  assert.equal(await kin.digestToolOutput({ ...input, digest: async () => { host.model.erased.set('later', true); return { text: 'late' } },
    erased: host.model.erased, sourceIds: ['later'] }), undefined)
  assert.equal(await kin.digestToolOutput({ text: original, digest: async () => { throw Object.assign(Error('erased'), { code: 'SOURCE_ERASED' }) } }), undefined)
})

function worker(t, { restored = [], legacy = false } = {}) {
  const f = fixture(t)
  const { host, ctx, store, emit, cwd } = f
  const events = [], created = [], sent = []
  let notify
  const jobs = { list: () => restored, kill: t.mock.fn(), events: { subscribe(_, fn) { notify = fn; return () => {} } } }
  const agent = { id: 'worker', status: 'running', model: { select() {} }, inbox: { nextStep: [], nextTurn: [] },
    session: { id: 'worker', header: {}, get seq() { return events.length }, eventAt: n => events[n] },
    ctx: { get: key => key === 'jobs' ? jobs : undefined }, async whenIdle() {}, cancel() { agent.status = 'idle' }, followup(m) { sent.push(m) } }
  ctx.agents.set('worker', agent)
  ctx.sessions = { flush: async () => true }
  ctx.sessionController = { create: async req => { created.push(req); return { sessionId: 'worker' } }, rename: async () => {},
    resolveAgent: async id => ({ agent: ctx.agents.get(id) ?? { session: {}, followup() {} } }) }
  ctx.agentTeams = { setEnabled: t.mock.fn(), listTasks: () => [{ subject: 'draft', status: 'pending' }] }
  if (legacy) {
    store['work.json'] = { worker: { id: 'worker', generation: 1, session: 'parent', folder: cwd, team: true,
      label: 'legacy', started: new Date().toISOString(), state: 'running' } }
    ctx.sessionProjections = { snapshot: () => ({ values: { subagentCatalog: [{ mode: 'continuable', id: 'peer' }] } }) }
    ctx.agents.set('peer', { status: 'running', cancel: t.mock.fn() })
  }
  const api = kin.createOrchestrator(host)
  api.registerMasterTools = () => () => {}
  kin.work(host, () => {}, undefined, api)
  return { ...f, agent, created, sent, jobs, steward: ctx.kinSteward, notify: event => notify(event),
    idle() {
      events.push({ type: 'turn/end', seq: 0, data: { reason: { kind: 'completed' } } })
      agent.status = 'idle'
      emit('agent/status', { agent, status: 'idle' })
    } }
}
const request = { session: 'parent', task: 'draft', label: 'draft', team: true }
test('legacy flags never enable teams or override single versus swarm selection, broken presets fail before launch', async t => {
  for (const swarm of [true, false]) {
    const f = worker(t)
    const preset = swarm ? 'kin-swarm-master' : 'kin-crew'
    const req = { ...request, swarm }
    f.ctx.agentPresets.resolve = async id => ({ id, broken: true })
    await assert.rejects(f.steward.background(req), /unsupported/)
    assert.equal(f.created.length, 0)
    f.ctx.agentPresets.resolve = async id => ({ id })
    const item = await f.steward.background(req)
    assert.equal(f.created[0].agentPreset, preset)
    assert.equal(item.swarm, swarm)
    assert.equal(item.team, undefined)
    assert.equal(f.ctx.agentTeams.setEnabled.mock.callCount(), 0)
    assert.doesNotMatch(JSON.stringify(f.sent), /这件活由你带队/)
    f.steward.stop(item.id)
    await tick()
  }
})
test('legacy roster and task board remain visible and a stop reaches teammates', async t => {
  const f = worker(t, { legacy: true })
  const item = f.steward.list()[0]
  assert.equal(item.team, true)
  assert.equal(item.crew.members.length, 2)
  assert.equal(item.crew.tasks[0].title, 'draft')
  f.steward.stop(item.id)
  assert.equal(f.ctx.agents.get('peer').cancel.mock.callCount(), 1)
  await tick()
})
test('detached live and restored registry jobs keep an idle session running until settlement', async t => {
  const job = { id: 'job', owner: 'worker', status: 'running', attached: false, kind: 'bash' }
  for (const restore of [false, true]) {
    const f = worker(t, { restored: restore ? [job] : [] })
    const item = await f.steward.background({ ...request, swarm: false })
    if (!restore) f.notify({ type: 'detached', job })
    f.idle()
    await tick()
    assert.equal(item.state, 'running')
    f.notify({ type: restore ? 'removed' : 'settled', job: { ...job, status: 'completed' } })
    await tick()
    assert.equal(item.state, 'done')
  }
})

test('bound and cold isolated RC2 scopes exclude experimental declarations, direct lookups, request tools and prompt sections', async t => {
  const { host, ctx, hooks, emit, cwd } = fixture(t)
  const api = kin.createOrchestrator(host)
  const services = new Context()
  services.provide('systemPrompt', { tools() {} })
  new ToolsService(services)
  services.tools.setRoot(new NativeToolRegistry())
  const names = [...kin.EXPERIMENTAL_BLOCKED_TOOLS]
  assert.equal(names.length, 10)
  const definition = name => defineTool({ name, description: name, parameters: {},
    output: { schema: { type: 'string' }, render: () => [] }, async execute() { return '' } })
  for (const name of ['read', ...names]) services.tools.register(definition(name))
  let guard
  ctx.tools = { include: registry => services.tools.include(registry), guard(fn) { guard = fn; return () => {} } }
  const b = { workId: 'work', generation: 1, signal: signal(), isCurrent: () => true, sourceIds: () => [],
    room: api.createRoom('work', 1), boundary: { workspaceRoot: cwd, dataDir: host.config.dataDir, readableRoots: [cwd], writableRoots: [cwd] } }
  ctx.agents.set('work', {})
  ctx.sandboxPolicy = { overrideOf: () => 'workspace-write' }
  ctx.approval = { overrideOf: () => 'ask' }
  t.after(api.registerMasterTools(ctx, id => id === 'work' ? b : undefined))
  const checked = []
  async function verify(id) {
    const session = createTestSession(id, undefined, { parentSession: 'work', agentPreset: 'kin-swarm-isolated' })
    const agent = { session }
    const scope = createScope(services, agent)
    agent.ctx = scope.ctx
    t.after(() => scope.dispose())
    emit('agent/created', { agent })
    for (const name of names) {
      agent.ctx.tools.register(definition(name))
      assert.equal(agent.ctx.tools.get(name, agent), undefined)
      const exec = { agent, name, arguments: {} }
      assert.equal(guard(exec), 'unsupported')
      assert.equal((await hooks['tools/pre-execute'][0](exec, () => 'allow')).reason, 'unsupported')
    }
    const visible = agent.ctx.tools.getAll(agent).map(tool => tool.name)
    assert.ok(visible.includes('read'))
    assert.ok(!visible.some(name => names.includes(name)))
    const req = await hooks['agent/request'][0]({ agent }, () => ({ tools: [...names, 'read'].map(name => ({ name })) }))
    assert.deepEqual(req.tools, [{ name: 'read' }])
    const assembly = await hooks['system-prompt/assemble'][0](null, { session }, () => ({
      sections: ['harness:identity', 'tool:pty', 'tool:pty-panel'].map(name => ({ name })), variables: {}, contexts: [],
    }))
    assert.deepEqual(assembly.sections, [{ name: 'harness:identity' }])
    checked.push(id)
  }
  await verify('cold')
  ctx.subagents = { async startActivation({ childId }) {
    await verify(childId)
    return { childId, result: Promise.resolve({ stopReason: 'completed', output: [] }), async dispose() {} }
  } }
  const result = await api.runSpecialistTool(b, { specialistId: 'task', prompt: 'check' })
  assert.equal(result.health, 'completed', result.stderr)
  assert.equal(checked.length, 2)
})

const user = (seq, rpcId) => ({ seq, type: 'user/message', data: { id: 'user' + seq, source: { kind: 'user', rpcId },
  content: [{ type: 'text', text: 'request' }] } })
const assistant = (seq, content) => ({ seq, type: 'assistant/message', data: { turn: 1, message: { id: 'reply' + seq, content } } })
const call = (seq, id, name) => ({ seq, type: 'tool/call', data: { turn: 1, callId: id, name, arguments: '{"pattern":"*.ts"}' } })
const result = (seq, id, text, isError = false) => ({ seq, type: 'tool/result', data: { turn: 1, message: {
  source: { callId: id }, id: 'result' + seq, isError, content: [{ type: 'text', text }],
} } })
const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
function phone(t) {
  const f = fixture(t)
  kin.chatStream(f.host)
  const controller = f.ctx.sessionController = {}
  async function send(afterSeq) {
    const body = JSON.stringify({ clientRequestId: 'phone', text: 'request', afterSeq })
    const response = await f.routes['/api/kin/app/chat/send'].POST(new Request('https://app.test', { method: 'POST', body }))
    return (await response.text()).trim().split('\n').map(line => JSON.parse(line))
  }
  return { ...f, controller, send }
}
test('events cut stays pinned across tool-only pages, paired calls update once and Android uses visible sequence numbers', async t => {
  const { host, controller } = phone(t)
  const events = [user(1, 'phone'), assistant(2, [{ type: 'tool-call', id: 'a', name: 'glob', arguments: '{}' }]),
    call(3, 'a', 'glob'), result(4, 'a', '["a.ts","b.ts"]'), call(5, 'b', 'grep'),
    result(6, 'b', 'failed <think>secret</think>', true), assistant(7, [{ type: 'text', text: 'done' }])]
  const cuts = []
  controller.events = async ({ throughSeq, beforeSeq = Infinity }) => {
    cuts.push(throughSeq)
    const rows = events.filter(e => e.seq < beforeSeq && e.seq <= (throughSeq ?? Infinity))
    if (cuts.length === 1) events.push(user(100, 'new'))
    return { records: rows.slice(-2).map(event => ({ event })), cursor: cuts.length === 1 ? 90 : 100, hasMore: rows.length > 2 }
  }
  const page = await kin.chatHistory(host, new URLSearchParams('limit=1'), signal())
  assert.deepEqual(cuts, [undefined, 90, 90, 90])
  assert.deepEqual([page.oldestSeq, page.newestSeq, page.hasMore], [7, 7, true])
  assert.equal(page.turns.length, 1)
  const [row] = page.turns
  assert.deepEqual(row.tools.map(step => [step.id, step.status, step.count]), [['a', 'done', 2], ['b', 'error', undefined]])
  assert.match(row.toolSummary, /2 个文件.*失败/)
  assert.equal(row.tools[1].detail, 'failed')
  assert.doesNotMatch(JSON.stringify(row), /secret/)
})
test('live NDJSON emits one update per callId and only completed searches count observed results', async t => {
  const { controller, emit, send } = phone(t)
  controller.prompt = async ({ requestId, sessionId }) => {
    for (const event of [user(1, requestId), call(2, 'a', 'grep'), call(3, 'b', 'glob'),
      result(4, 'b', 'denied', true), result(5, 'a', 'Found 7 matches'), end])
      emit('session/event', { id: sessionId }, { ...event, time: event.seq * 100 })
  }
  const wire = await send()
  assert.equal(wire.at(-1).toolSummary, '找到了 7 处匹配 · 检查项目文件失败')
  const frames = wire.filter(frame => frame.type === 'tool')
  assert.deepEqual(frames.map(f => [f.id, f.status, f.text, f.count]), [
    ['a', 'running', 'grep', undefined], ['b', 'running', 'glob', undefined], ['b', 'error', 'glob', undefined], ['a', 'done', 'grep', 7],
  ])
  assert.ok(frames.every(f => f.name === f.text && f.detail && f.summary))
  assert.match(frames[3].summary, /7 处匹配/)
  assert.equal(frames[2].durationMs, 100)
  assert.equal(frames[3].durationMs, 300)
  assert.equal(frames[2].detail, 'denied')
  assert.match(frames[2].summary, /失败/)
})
test('acknowledged cold retries find a prior turn beyond 40 messages without a second prompt', async t => {
  const { controller, send } = phone(t)
  const cuts = []
  controller.prompt = t.mock.fn()
  controller.events = async ({ throughSeq, beforeSeq, maxMessages }) => {
    cuts.push([throughSeq, beforeSeq, maxMessages])
    const events = beforeSeq ? [user(1, 'phone'), { ...end, seq: 2 }] : Array.from({ length: 40 }, (_, i) => user(i + 3, 'other'))
    return { cursor: 45, records: events.map(event => ({ event })), hasMore: !beforeSeq }
  }
  assert.deepEqual((await send(9)).map(frame => [frame.type, frame.seq]), [['ack', 10], ['done', 11]])
  assert.equal(controller.prompt.mock.callCount(), 0)
  assert.deepEqual(cuts, [[undefined, undefined, 40], [45, 3, 40]])
})
test('tool captions distinguish progress, results and failures, and group repeated file operations', () => {
  const steps = Array.from({ length: 5 }, (_, i) => ({ name: 'read', status: 'done', arguments: { path: 'file' + i } }))
  const { items, headline } = kin.summarizeToolSteps(steps)
  assert.equal(headline, '检查了 5 个项目文件')
  assert.equal(items[0].summary, '查看了 file0')
  assert.equal(kin.summarizeToolStep({ name: 'edit', status: 'running', arguments: { path: 'a' } }).summary, '正在修改 a')
  assert.equal(kin.summarizeToolStep({ name: 'bash', status: 'done', arguments: { description: '验证' } }).summary, '完成了：验证')
  for (const [name, resultText, count] of [['grep', 'Found 1 match', 1], ['grep', 'No matches found', 0],
    ['glob', 'a.ts\nb.ts\n\n(Showing 2 of 12 paths.)', 12], ['glob', 'No files found', 0]])
    assert.equal(kin.summarizeToolStep({ name, status: 'done', resultText }).count, count)
  assert.equal(kin.summarizeToolStep({ name: 'glob', status: 'running', resultText: '7 files' }).count, undefined)
  assert.equal(kin.summarizeToolStep({ name: 'glob', status: 'done', arguments: { count: 10 } }).count, undefined)
  assert.ok(kin.summarizeToolStep({ name: 'read', arguments: '😀'.repeat(300) }).arguments.length <= 512)
  const long = kin.summarizeToolStep({ name: 'write', arguments: { path: 'sample.md', content: '😀'.repeat(500) } })
  assert.deepEqual(JSON.parse(long.arguments), {path: 'sample.md'})
  assert.equal(kin.summarizeToolStep({ ...long, status: 'done' }).summary, '修改了 sample.md')
})

test('real RC2 pipeline confirms only a successful child result and concludes the batch', async t => {
  const { cwd } = fixture(t)
  const services = new Context()
  services.provide('systemPrompt', { tools() {} })
  new ToolsService(services)
  services.tools.setRoot(new NativeToolRegistry())
  const agent = { session: createTestSession('creator') }
  const scope = createScope(services, agent)
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  const handle = kin.attachStructuredOutput(agent, { schema, cwd, checkFiles: true })
  services.on('tools/result', handle.onToolResult)
  assert.equal(services.tools.get(toolName), undefined)
  const run = (id, value) => agent.ctx.tools.execute({ agent, signal: signal(),
    calls: [{ type: 'tool-call', id, name: toolName, arguments: JSON.stringify(value) }] })
  const invalid = await run('empty', { ...payload, artifacts: [] })
  assert.equal(invalid.concluded, false)
  assert.equal(handle.confirmed(), undefined)
  const unblock = services.on('tools/post-execute', async (_exec, result) => {
    assert.ok(!result.isError)
    return { kind: 'block', feedback: [{ type: 'text', text: 'blocked' }] }
  })
  const blocked = await run('blocked', payload)
  assert.equal(blocked.results[0].result.isError, true)
  assert.equal(blocked.concluded, false)
  assert.equal(handle.confirmed(), undefined)
  unblock()
  const sibling = { type: 'tool-call', id: 'bad', name: 'missing', arguments: '{}' }
  const submit = { type: 'tool-call', id: 'final', name: toolName, arguments: JSON.stringify(payload) }
  agent.session.append('assistant/message', { turn: 1, step: 1, message: { content: [sibling, submit] } }, { surfaceOp: "append" })
  const mixed = await agent.ctx.tools.execute({ agent, signal: signal(), calls: [sibling, submit], log: { turn: 1, step: 1 } })
  assert.equal(mixed.results[0].result.isError, true)
  assert.equal(mixed.concluded, false)
  assert.equal(handle.confirmed(), undefined)
  agent.session.append('assistant/message', { turn: 1, step: 2, message: { content: [submit] } }, { surfaceOp: "append" })
  const accepted = await run('final', payload)
  assert.equal(accepted.concluded, true, JSON.stringify(accepted))
  assert.deepEqual(handle.confirmed(), payload)
  handle.dispose()
  assert.equal(agent.ctx.tools.get(toolName, agent), undefined)
})

test('RC2 SessionController.events paginates a fixed observation and joins calls across the cut', async t => {
  const { SessionController } = await import('@deepseek-ai/dsh-api-session-controller')
  const { SessionDataService } = await import('@deepseek-ai/dsh-session-data')
  const { default: Projections } = await import('@deepseek-ai/dsh-session-projection')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionDataService).await()
  await ctx.plugin(Projections).await()
  const events = [user(0, 'phone'), assistant(1, [{ type: 'tool-call', id: 'a', name: 'grep', arguments: '{}' }]),
    call(2, 'a', 'grep'), result(3, 'a', 'Found 7 matches'),
    ...Array.from({ length: 39 }, (_, n) => assistant(n + 4, [{ type: 'reasoning', text: 'hidden' }])),
    assistant(43, [{ type: 'text', text: 'done' }]), { ...end, seq: 44 }]
  for (const e of events) if (['user/message', 'assistant/message', 'tool/result'].includes(e.type)) e.surfaceOp = 'append'
  let reads = 0
  ctx.provide('sessionQuery', { async observeSession() {
    const snapshot = events.slice()
    if (++reads === 1) events.push(user(45, 'next'))
    return { header: { cwd: root }, events: snapshot, cursor: snapshot.length - 1, [Symbol.dispose]() {} }
  } })
  ctx.provide('typert', { contexts: { configureHost() {} }, lookups: { configure() {} }, resources: { register() {} } })
  ctx.provide('fileUploads', { registerAgentResolver: () => () => {} })
  for (const key of SessionController.inject) if (!ctx.get(key)) ctx.provide(key, {})
  await ctx.plugin(SessionController).await()
  const { host } = fixture(t)
  host.ctx.sessionController = ctx.sessionController
  const page = await kin.chatHistory(host, new URLSearchParams('limit=1'), signal())
  assert.equal(reads, 2)
  assert.equal(page.newestSeq, 43)
  assert.equal(page.oldestSeq, 43)
  assert.equal(page.hasMore, true)
  assert.equal(page.turns[0].tools[0].count, 7)
})

test('history scopes reused call ids to a turn and suppresses erased result dependencies', async t => {
  const { host, controller } = phone(t)
  const events = [1, 2, 3].flatMap(turn => {
    const n = turn * 10
    return [call(n, 'repeat', 'grep'), result(n+1, 'repeat', 'Found ' + turn + ' matches'),
      assistant(n+2, [{type:'text', text:'ok'}])].map(event => ({
        ...event, data: { ...event.data, turn }, time: event.seq * 50,
      }))
  })
  host.model.messageLinks.set('result31', { rests: ['gone'] })
  host.model.erased.set('gone', 1)
  controller.events = async () => ({ records: events.map(event => ({event})), cursor: 50, hasMore: false })
  const { turns } = await kin.chatHistory(host, new URLSearchParams(), signal())
  assert.deepEqual(turns.map(row => row.tools[0]?.count), [1, 2, undefined])
  assert.equal(turns[1].tools[0].durationMs, 50)
  assert.doesNotMatch(JSON.stringify(turns), /Found 3/)
})

test('replay drops only the deleted session and does not resend an admitted request', async t => {
  const { controller, emit, send } = phone(t)
  controller.prompt = t.mock.fn(async ({ requestId, sessionId }) => {
    for (const event of [user(1, requestId), call(2, 'a', 'grep'), result(3, 'a', 'sample result'), end])
      emit('session/event', {id:sessionId}, event)
  })
  const wire = await send()
  assert.match(JSON.stringify(wire), /sample result/)
  emit('deleted', ['other'])
  assert.deepEqual(await send(), wire)
  emit('deleted', ['app'])
  assert.deepEqual((await send()).map(frame => frame.type), ['done'])
  assert.equal(controller.prompt.mock.callCount(), 1)
})

test('cold recovery finds an interrupted request beyond ten pages', async t => {
  const { controller, send } = phone(t)
  controller.prompt = t.mock.fn()
  controller.events = async ({ beforeSeq = 443, maxMessages }) => {
    const first = Math.max(1, beforeSeq - maxMessages)
    const records = Array.from({ length: beforeSeq - first }, (_, n) => {
      const seq = n + first
      return { event: seq === 2 ? { type: 'turn/end', seq, data: {reason: {kind:'aborted'}} } : user(seq, seq === 1 ? 'phone' : 'other') }
    })
    return { cursor: 442, records, hasMore: first > 1 }
  }
  assert.equal((await send(5)).at(-1).code, 'turn_interrupted')
  assert.equal(controller.prompt.mock.callCount(), 0)
})
