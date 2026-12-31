import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { AssistantStreamAccumulator, createUserMessage, createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createTestSession } from './helpers/session.mjs'

const root = dirname(import.meta.dirname)
const tmp = mkdtempSync(join(root, '.test-rc2-'))
after(() => rmSync(tmp, { recursive: true, force: true }))
await build({
  absWorkingDir: root, entryPoints: ['index', 'models', 'compaction', 'compaction-archive', 'dsh/request-finish',
    'preset', 'reply-output', 'sensitive-refs', 'provenance', 'health/rearview', 'steward/output-retention'].map(name => 'src/' + name + '.ts'),
  format: 'esm', bundle: true, splitting: true, platform: 'node', packages: 'external', outdir: join(tmp, 'dist'),
})
const load = name => import(join(tmp, 'dist', name + '.js'))
const { KinModel } = await load('models')
const { default: Engine, CHECKPOINT_SECTIONS } = await load('compaction')
const { CompactionArchiveStore } = await load('compaction-archive')
const { guardRequestFinish, guardReplyNoteSaveFailure } = await load('dsh/request-finish')
const { replyOutput } = await load('reply-output')
const { RearviewLedger } = await load('health/rearview')
const { SensitiveRefStore } = await load('sensitive-refs')
const { ChatExclusionStore } = await load('provenance')
const { registerSessionDeletion } = await load('index')
const preset = await load('preset')
const text = text => ({ type: 'text', text })
const user = value => createUserMessage({ source: { kind: 'user' }, content: [text(value)] })
const append = { surfaceOp: 'append' }
const stop = { kind: 'stop' }
const usage = { inputTokens: 120, outputTokens: 17, reasoningTokens: 5, cacheReadTokens: 32 }
const checkpoint = CHECKPOINT_SECTIONS.map(name => '## ' + name + '\n- 合成测试记录').join('\n')
async function* chunks(value, reason = stop, tokens) {
  yield { type: 'block-start', blockType: 'text', index: 0 }
  yield { type: 'text-delta', index: 0, text: value }
  yield { type: 'block-end', index: 0, block: text(value) }
  if (tokens) yield { type: 'usage', usage: tokens }
  yield { type: 'finish', reason }
}
const routes = lane => [{ provider: 'fixture', model: lane + '-primary', effort: 'high' }]
function harness(t, retainTail) {
  const dir = mkdtempSync(join(tmp, 'history-'))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const session = createTestSession('history')
  const agent = { session, options: { provider: 'kin', model: 'chat' }, status: 'idle',
    runMaintenance: fn => fn(new AbortController().signal) }
  const calls = []
  const kin = { compactionArchives: new CompactionArchiveStore(dir), rearview: new RearviewLedger(join(dir, 'ledger')),
    forget: async () => {} }
  const model = new KinModel({ kin, llm: {
    isModelInCatalog: async p => p === 'deepseek-official',
    resolveModelInfo: async () => ({ context: { contextWindow: 128000 }, reasoning: { efforts: [{ id: 'max' }] } }),
    async *stream(options) { calls.push(options); yield* chunks(checkpoint, stop, usage) },
  } }, routes)
  kin.erased = model.erased
  kin.messageSources = message => model.messageSources(message)
  ctx.provide('kin', kin)
  ctx.tokenMeter = new TokenMeter(ctx)
  ctx.sessionProjections = { register: async () => ({ read: () => undefined }) }
  ctx.sessions = { flush: async () => true }
  ctx.llm = { stream: options => model.stream(options), resolveModelInfo: (...args) => model.resolveModel(...args) }
  const engine = new Engine(ctx, { auto: true, idleCompactMs: 0, summarizationProvider: 'kin', summarizationModel: 'summary',
    retainTail, retainTokens: 20000, maxSummaryOmissions: 0, maxTokens: 4096 })
  return { ctx, session, agent, engine, calls, model, kin, index: () => JSON.parse(readFileSync(join(dir, 'index.json'))) }
}

for (const retainTail of [false, true]) test('RC2 recent quotes ' + (retainTail ? 'exclude' : 'reintroduce') + ' erased assistant text', async t => {
  const { session, agent, engine, calls, model, kin, index } = harness(t, retainTail)
  const marker = 'REVOKED_ASSISTANT_MARKER_928'
  session.append('turn/start', { turn: 1 })
  session.append('user/message', user('long historical input '.repeat(2500)), append)
  session.append('step/start', { turn: 1, step: 1 })
  const message = createAssistantMessage({ source: { provider: 'kin', model: 'chat' }, content: [text(marker)] })
  const stream = new AssistantStreamAccumulator()
  for await (const chunk of chunks(marker)) stream.push({ time: Date.now(), chunk })
  session.append('assistant/message', { turn: 1, step: 1, message, stream: stream.snapshot() }, append)
  session.append('step/end', { turn: 1, step: 1, reason: 'completed' })
  session.append('turn/end', { turn: 1, reason: 'completed' })
  model.messageLinks.set(message.id, { sourceId: 'withdrawn' })
  model.erased.set('withdrawn', Date.now() - 1000)
  assert.ok(await engine.compactNow(agent, new AbortController().signal))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].model, 'deepseek-flash')
  assert.equal(calls[0].reasoningEffort, 'max')
  assert.equal(model.summaryUsage[0].purpose, 'compaction')
  assert.equal(kin.rearview.recent().length, 1)
  assert.deepEqual(kin.rearview.recent()[0].tokenUsage, usage)
  assert.match(JSON.stringify(calls[0].messages), /已经撤下/)
  assert.ok(!JSON.stringify(calls[0]).includes(marker))
  const [path] = Object.keys(index())
  assert.ok(!readFileSync(path, 'utf8').includes(marker))
  const replayed = createTestSession(session.id, JSON.parse(JSON.stringify(session.snapshotEvents())), session.header)
  const event = replayed.eventAt(replayed.surface.nodes[0])
  assert.equal(event.data.source.kind, 'compact-checkpoint')
  assert.equal(JSON.stringify(event.data.content).includes(marker), !retainTail)
  await Array.fromAsync(model.stream({ provider: 'kin', model: 'task', messages: [event.data, user('next')] }))
  assert.equal(calls.length, 2)
  assert.match(JSON.stringify(calls[1].messages), /合成测试记录/)
  assert.equal(JSON.stringify(calls[1].messages).includes(marker), !retainTail)
})

test('request-only note and shortened tool input stay separate from full archive even without a ref store', async t => {
  const { engine, session, agent, calls, index } = harness(t, true)
  const full = createToolResultMessage({ callId: 'lookup', isError: false, content: [text('full historical body')] })
  session.append('tool/result', { turn: 1, step: 1, message: full }, append)
  const result = await engine.summarize({ messages: [
    { role: 'user', content: [text('OMISSION_NOTE')] }, { ...full, content: [text('short lookup')] },
  ] }, agent)
  assert.deepEqual(result.usage, usage)
  const sent = JSON.stringify(calls[0].messages)
  assert.match(sent, /OMISSION_NOTE/)
  assert.match(sent, /short lookup/)
  assert.doesNotMatch(sent, /full historical body/)
  const [[path, entry]] = Object.entries(index())
  assert.deepEqual(entry.sourceIds, [full.id])
  const archived = readFileSync(path, 'utf8')
  assert.match(archived, /full historical body/)
  assert.doesNotMatch(archived, /OMISSION_NOTE|short lookup/)
})

test('request-finish blocks visible retries and requires actual progress on dynamic truncation', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const agent = { session: createTestSession('attempts') }
  guardRequestFinish(ctx)
  let attempts = 0
  const run = async (chunk, kind, beforeResend, code = 'NETWORK') => {
    const attemptId = 'attempt-' + ++attempts
    for (const type of ['start', 'chunk', 'end']) ctx.emit('agent/assistant-stream', { agent, frame: { type, attemptId, chunk } })
    const reason = ['error', 'aborted'].includes(kind) ? { kind, failure: { code } } : { kind }
    return ctx.waterfall('agent/request-finish', {
      agent, turn: 1, step: 1, attemptId, reason, signal: new AbortController().signal,
    }, async () => ({ kind: 'retry', beforeResend }))
  }
  const thought = { type: 'reasoning-delta', text: 'thinking' }
  for (const kind of ['error', 'aborted', 'max-tokens']) {
    for (const chunk of [{ type: 'text-delta', text: 'sent' }, { type: 'block-end', block: text('sent') },
      { type: 'block-end', block: { type: 'tool-call', id: 'call', arguments: '{}' } }])
      assert.equal(await run(chunk, kind), undefined)
    assert.equal((await run(thought, kind)).kind, 'retry')
    assert.equal((await run({ type: 'tool-call-delta', argumentsDelta: '{' }, kind)).kind, 'retry')
  }
  assert.equal(await run(thought, 'error', undefined, 'REPLY_NOTE_SAVE_FAILED'), undefined)
  await assert.rejects((await run(thought, 'max-tokens', async () => {})).beforeResend(), { code: 'MAX_TOKENS_NO_PROGRESS' })
  const input = agent.session.append('user/message', user('before'), append)
  await (await run(thought, 'max-tokens', async () => {
    agent.session.append('user/message', user('after'), {
      surfaceOp: { op: 'replace', startSeq: input.seq, endSeq: input.seq }, sourceEventSeqs: [input.seq],
    })
  })).beforeResend()
  guardReplyNoteSaveFailure(ctx)
  assert.equal(await run(thought, 'aborted', undefined, 'REPLY_NOTE_SAVE_FAILED'), undefined)
  for (const kind of ['stop', 'tool-calls']) assert.equal((await run(text('ok'), kind)).kind, 'retry')
})

test('the RC2 engine cannot resend an unchanged current turn after its own recovery callback', async t => {
  const { ctx, session, agent, calls } = harness(t, true)
  session.append('request/header', { header: { config: agent.options }, reason: 'initial' })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', user('current request '.repeat(500)), append)
  session.append('step/start', { turn: 1, step: 1 })
  session.append('assistant/message', { turn: 1, step: 1,
    message: createAssistantMessage({ source: agent.options, content: [text('current step')] }) }, append)
  session.append('step/end', { turn: 1, step: 1, reason: 'completed' })
  session.append('step/start', { turn: 1, step: 2 })
  const action = await ctx.waterfall('agent/request-finish', {
    agent, turn: 1, step: 2, attemptId: 'cut', reason: { kind: 'max-tokens', maxTokens: 32 },
    signal: new AbortController().signal,
  }, async () => undefined)
  assert.equal(action?.kind, 'retry')
  await assert.rejects(action.beforeResend(), { code: 'MAX_TOKENS_NO_PROGRESS' })
  assert.equal(calls.length, 0)
})

test('durable recovery checks only the current step, and cancellation stops invisible retries', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  guardRequestFinish(ctx)
  const session = createTestSession('durable')
  const controller = new AbortController()
  const finish = () => ctx.waterfall('agent/request-finish', {
    agent: { session }, turn: 1, step: 1, reason: { kind: 'error', failure: { code: 'NETWORK' } },
    signal: controller.signal, attemptId: 'durable',
  }, async () => ({ kind: 'retry' }))
  session.append('assistant/attempt', { turn: 1, step: 1,
    stream: [{ type: 'chunk', time: Date.now(), chunk: { type: 'block-end', index: 0, block: text('visible') } }],
  })
  assert.equal(await finish(), undefined)
  session.append('step/start', { turn: 1, step: 1 })
  assert.equal((await finish()).kind, 'retry')
  controller.abort()
  assert.equal(await finish(), undefined)
})

test('dynamic cap passes a single finish through both envelope and route without repair or backup', async () => {
  const reason = { kind: 'max-tokens', maxTokens: 12 }
  const partial = '{"private_note":"unfinished'
  let calls = 0
  const output = await Array.fromAsync(replyOutput(chunks(partial, reason), { save: assert.fail, accepted: assert.fail }))
  assert.deepEqual(output, [{ type: 'finish', reason }])
  await assert.rejects(Array.fromAsync(replyOutput(chunks(partial, { kind: 'max-tokens' }), {})), { code: 'INVALID_REPLY_ENVELOPE' })
  const model = new KinModel({ llm: { async *stream() { calls++; yield* chunks(partial, reason) },
    resolveModelInfo: async () => ({}) } }, () => [...routes('chat'), ...routes('backup')])
  model.replyTargets.set('c', { sessionId: 'c', id: 'note' })
  assert.deepEqual(await Array.fromAsync(model.stream({ model: 'chat', messages: [], sessionId: 'c' })), output)
  assert.equal(calls, 1)
  assert.equal(model.stepNotes.size, 0)
})

test('global experimental tools and PTY prompts remain available only outside foreground Kin', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('kin', { nameOf: () => '小光', persona: () => 'Kin' })
  ctx.provide('agents', {})
  ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => undefined }) })
  await ctx.plugin(SystemPrompt).await()
  await ctx.plugin(ToolsService).await()
  ctx.tools.setRoot(new NativeToolRegistry())
  const names = ['terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close',
    'terminal_list', 'user_terminal_list', 'user_terminal_read', 'enter_worktree', 'exit_worktree']
  for (const name of names) ctx.tools.register(defineTool({
    name, description: name, parameters: {}, execute: async () => 'ok',
    output: { schema: { type: 'string' }, render: (_, result) => [text(result)] },
  }))
  const sections = ['tool:pty', 'tool:pty-panel']
  for (const name of sections) ctx.systemPrompt.section({ name, order: 1300, text: name })
  for (const id of ['kin', 'standard', 'kin-crew', 'kin-swarm-master']) {
    const parent = Symbol(id)
    const scope = Symbol('agent')
    const mount = createScope(ctx, parent)
    if (id === 'kin') await mount.ctx.plugin({ inject: preset.inject, apply(c) {
      preset.apply(new Proxy(c, { get(target, prop) {
        if (prop === 'plugin') return () => {}
        const value = Reflect.get(target, prop)
        return typeof value === 'function' ? value.bind(target) : value
      } }))
    } }).await()
    createScope(ctx, scope, { parent })
    const all = ctx.tools.getAll(scope).map(tool => tool.name)
    const prompt = await ctx.systemPrompt.assemble({ scope })
    for (const name of names) {
      assert.equal(Boolean(ctx.tools.get(name, scope)), id !== 'kin', id + ' get ' + name)
      assert.equal(all.includes(name), id !== 'kin', id + ' list ' + name)
    }
    for (const name of sections) assert.equal(prompt.sections.some(s => s.name === name), id !== 'kin', id + ' ' + name)
    if (id === 'kin') assert.ok(prompt.sections.some(s => s.name === 'kin-reply-envelope'))
  }
})

function summaryFixture(overrides = {}, configured = routes) {
  const dir = mkdtempSync(join(tmp, 'model-'))
  const rearview = new RearviewLedger(join(dir, 'ledger'))
  const store = new SensitiveRefStore(dir)
  const calls = []
  const llm = {
    isModelInCatalog: async provider => provider === 'deepseek-official',
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'high' }, { id: 'max' }] } }),
    async *stream(options) { calls.push(options); yield* chunks('summary answer', stop, usage) },
    ...overrides,
  }
  const model = new KinModel({ kin: { rearview }, llm }, configured, store)
  return { model, rearview, store, calls, llm, dir }
}

test('title and controlled summary use Flash max once each, with real usage and isolated frozen routes', async () => {
  const { model, calls, rearview, store } = summaryFixture()
  const info = await model.resolveModel('kin', 'summary')
  assert.equal(info.id, 'summary')
  assert.equal(info.reasoning, undefined)
  const ref = store.put('resolved test value', ['src_test'], 'test')
  await Array.fromAsync(model.stream({ model: 'kin/summary', purpose: 'session-title', messages: [user(ref)], sessionId: 'title' }))
  assert.match(JSON.stringify(calls[0].messages), /resolved test value/)
  const result = await model.summarizeControlled({ purpose: 'tool-summary', prompt: 'input', sourceIds: ['src_test'], sessionId: 'stage' })
  assert.equal(result.text, 'summary answer')
  assert.deepEqual(result.blocks, [text(result.text)])
  assert.deepEqual(result.usage, usage)
  assert.equal(result.record, model.summaryUsage[1])
  assert.equal(calls.length, 2)
  assert.deepEqual(model.summaryUsage.map(record => record.purpose), ['session-title', 'tool-summary'])
  assert.deepEqual(rearview.recent().map(entry => entry.tokenUsage), [usage, usage])
  assert.deepEqual(rearview.recent().map(entry => [entry.chain, entry.receipt]), [['model', '✓'], ['model', '✓']])
  for (const [i, call] of calls.entries()) {
    assert.deepEqual([call.provider, call.model, call.reasoningEffort], ['deepseek-official', 'deepseek-flash', 'max'])
    const record = model.summaryUsage[i]
    assert.deepEqual([record.provider, record.model, record.effort], [call.provider, call.model, call.reasoningEffort])
    assert.deepEqual(record.usage, usage)
    assert.equal(record.attempts, 1)
    assert.equal(record.outcome, 'ok')
    assert.ok(record.durationMs >= 0)
    assert.ok(record.sourceIds.includes('src_test'))
  }
  model.forgetSources(['src_test'])
  assert.ok(model.summaryUsage.every(record => !record.sourceIds?.includes('src_test')))
  const frozenModel = model.registerRouteProfile(routes('snapshot'), 'snapshot')
  for (const name of ['chat', 'task', frozenModel]) await Array.fromAsync(model.stream({ model: name, messages: [] }))
  assert.deepEqual(calls.slice(2).map(call => call.model), ['chat-primary', 'task-primary', 'snapshot-primary'])
  assert.equal(model.summaryUsage.length, 2)
  const frozen = await model.summarizeControlled({ purpose: 'stage-summary', frozenModel, prompt: 'stage' })
  assert.equal(frozen.model, 'snapshot-primary')
  assert.equal(frozen.effort, 'high')
  assert.equal(model.summaryUsage.length, 3)
})

test('Flash uses model default without max, and missing usage stays unknown', async () => {
  for (const info of [{}, { reasoning: { efforts: [{ id: 'low' }] } }]) {
    const { model, rearview } = summaryFixture({
      resolveModelInfo: async () => info,
      async *stream(options) {
        assert.equal(options.reasoningEffort, undefined)
        yield* chunks('answer')
      },
    })
    const result = await model.summarizeControlled({ purpose: 'output-distill', prompt: 'trace' })
    assert.equal(result.effort, undefined)
    assert.equal(result.model, 'deepseek-flash')
    assert.equal(result.record.usage, 'unknown')
    assert.equal(Object.hasOwn(rearview.recent()[0], 'tokenUsage'), false)
    assert.equal(result.usage, undefined)
  }
})

test('configured Flash takes priority and unavailable catalogs fall back to the task lane', async () => {
  const { model } = summaryFixture({ isModelInCatalog: async () => { throw Error('catalog offline') } })
  const result = await model.summarizeControlled({ purpose: 'stage-summary', prompt: 'input' })
  assert.equal(result.model, 'task-primary')
  assert.equal(result.effort, 'high')
  const custom = summaryFixture({ resolveModelInfo: undefined }, lane =>
    lane === 'chat' ? [{ provider: 'configured', model: 'deepseek-flash', effort: 'low' }] : routes(lane))
  const preferred = await custom.model.summarizeControlled({ purpose: 'stage-summary', prompt: 'input' })
  assert.equal(preferred.provider, 'configured')
  assert.equal(preferred.effort, 'max')
})

test('summary blocks erased sources before dispatch and rejects revocation during streaming', async () => {
  const { model, calls, store, llm } = summaryFixture()
  const ref = store.put('test content', ['revoked'], 'test')
  store.markErased(['revoked'])
  for (const options of [{ sourceIds: ['revoked'] }, { prompt: ref }, { messages: [user(ref)] }]) {
    await assert.rejects(model.summarizeControlled({ purpose: 'tool-summary', ...options }), { code: 'SOURCE_ERASED' })
  }
  assert.equal(calls.length, 0)
  llm.stream = async function* (request) {
    calls.push(request)
    yield { type: 'block-start', blockType: 'text', index: 0 }
    model.erased.set('during', Date.now())
    yield { type: 'text-delta', index: 0, text: 'withdrawn' }
  }
  await assert.rejects(model.summarizeControlled({ purpose: 'tool-summary', sourceIds: ['during'], prompt: 'input' }),
    { code: 'SOURCE_ERASED' })
  assert.equal(calls.length, 1)
  assert.equal(model.summaryUsage.at(-1).outcome, 'fail')
  assert.ok(!JSON.stringify(model.summaryUsage).includes('during'))
})

test('workspace deletion removes only confirmed sessions, including derived files and local references', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { model, rearview, dir } = summaryFixture()
  const archiveDir = join(dir, 'archives')
  const compactionArchives = new CompactionArchiveStore(archiveDir)
  const read = name => JSON.parse(readFileSync(join(dir, name), 'utf8'))
  const writes = []
  const save = (name, value) => { writes.push(name); writeFileSync(join(dir, name), JSON.stringify(value)) }
  const exclusions = new ChatExclusionStore({ save, load: (_, value) => value, onForgot: () => {} })
  const sessions = {}, recorded = {}, refs = {}
  const opening = new Map(), replying = new Set(), pendingCompactionResume = new Map()
  const maps = [pendingCompactionResume, model.replyTargets, model.lastSources, model.lastSilentNote, model.sensitiveSourceIds]
  for (const id of ['gone', 'kept']) {
    sessions['key-' + id] = { sessionId: id }
    recorded[id] = 7
    opening.set('key-' + id, Promise.resolve(sessions['key-' + id]))
    replying.add(id)
    exclusions.update(id, 'src_shared', true)
    refs[id] = compactionArchives.writeArchive({ sessionId: id, compactionId: 'cp', sourceIds: ['src_shared'],
      messages: [{ id: 'item', role: 'user', text: 'shared input' }] })
    await model.summarizeControlled({ purpose: 'session-title', prompt: 'title', sessionId: id, sourceIds: ['src_shared'] })
    for (const map of maps) map.set(id, 'value-' + id)
  }
  save('sessions.json', sessions)
  save('recorded.json', recorded)
  const warnings = [], notified = []
  const subscribe = registerSessionDeletion(ctx, { sessions, recorded, opening, replying, pendingCompactionResume, model,
    rearview, compactionArchives, exclusions, save, logWarn: message => warnings.push(message) })
  subscribe(() => { throw Error('subscriber failure') })
  subscribe(async ids => { notified.push(ids) })
  const before = readFileSync(refs.kept.path, 'utf8')
  await ctx.parallel('workspace/session-deleted', { sessionIds: ['gone', 'gone'] })
  assert.deepEqual(notified, [['gone']])
  assert.equal(warnings.length, 1)
  assert.deepEqual(read('sessions.json'), { 'key-kept': { sessionId: 'kept' } })
  assert.deepEqual(read('recorded.json'), { kept: 7 })
  assert.deepEqual(read('chat-exclusions.json'), { kept: ['src_shared'] })
  assert.deepEqual([...opening.keys()], ['key-kept'])
  assert.deepEqual([...replying], ['kept'])
  for (const map of maps) assert.deepEqual([...map], [['kept', 'value-kept']])
  assert.equal(existsSync(dirname(refs.gone.path)), false)
  assert.deepEqual(Object.keys(read('archives/index.json')), [refs.kept.path])
  assert.equal(readFileSync(refs.kept.path, 'utf8'), before)
  assert.deepEqual(rearview.recent().map(e => e.local), [{ sessionId: 'kept' }, {}])
  assert.ok(!JSON.stringify(model.summaryUsage).includes('gone'))
  assert.deepEqual(model.summaryUsage.find(r => r.sessionId === 'kept').sourceIds, ['src_shared'])
  assert.equal(model.erased.size, 0)
  writes.length = 0
  await ctx.parallel('workspace/session-deleted', { sessionIds: [] })
  await ctx.parallel('workspace/session-deleted', { sessionIds: ['gone'] })
  assert.deepEqual(writes, [])
})

test('RC2 prepared session titles recover original provenance before reaching the physical adapter', async t => {
  const { executeSessionTitleLlm } = await import('@deepseek-ai/dsh-session-title-llm')
  const { LlmRuntime, LlmAdapter } = await import('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const session = createTestSession('title-session')
  const message = user('synthetic title input')
  const { seq } = session.append('user/message', message, append)
  ctx.provide('sessions', { get: id => id === session.id ? session : undefined })
  ctx.provide('kin', {})
  const llm = new LlmRuntime(ctx)
  const model = new KinModel(ctx, () => [{ provider: 'fixture', model: 'deepseek-flash' }])
  const calls = []
  class Fixture extends LlmAdapter {
    providerInfo() { return { id: 'fixture', name: 'Fixture' } }
    async listModels() { return [{ id: 'deepseek-flash', name: 'Flash' }] }
    async resolveModel(provider, id) {
      return { provider, id, name: 'Flash', inputModalities: ['text'], reasoning: { efforts: [{ id: 'max', name: 'Max' }] } }
    }
    async *stream(options) { calls.push(options); yield* chunks('title', stop, usage) }
  }
  llm.registerAdapter(['kin'], model)
  llm.registerAdapter(['fixture'], new Fixture())
  const generate = () => executeSessionTitleLlm(ctx, { maxInputBytes: 4096, maxOutputTokens: 64, timeoutMs: 5000 },
    { session, signal: new AbortController().signal }, 'fixture', {
      input: 'synthetic title input', system: 'generate title', messageSeqs: [seq],
      slot: { resolve: async () => ({ route: { provider: 'kin', model: 'summary' } }) },
    })
  assert.deepEqual((await generate()).blocks, [text('title')])
  assert.equal(calls[0].reasoningEffort, 'max')
  assert.deepEqual(model.summaryUsage[0].sourceIds, [message.id])
  assert.deepEqual(model.summaryUsage[0].usage, usage)
  model.erased.set(message.id, Date.now())
  await assert.rejects(generate(), /撤回/)
  assert.equal(calls.length, 1)
})

test('RC2 AgentLoop sees only projected output and never repeats visible or completed calls', async t => {
  const { ArraySessionData, SessionDataService } = await import('@deepseek-ai/dsh-session-data')
  const { buildSessionHeader, checkSessionLog } = await import('@deepseek-ai/dsh-session')
  const { LlmAdapter } = await import('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionDataService).await()
  for (const id of ['session-store', 'session-projection', 'agent', 'llm', 'system-prompt', 'tools', 'agent-loop'])
    await ctx.plugin((await import('@deepseek-ai/dsh-' + id)).default).await()
  ctx.tools.setRoot(new NativeToolRegistry())
  ctx.provide('kin', {})
  let calls = 0, retries = 0
  const cap = { kind: 'max-tokens', maxTokens: 12 }
  class Fixture extends LlmAdapter {
    providerInfo() { return { id: 'fixture', name: 'Fixture' } }
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'] } }
    async *stream({ model }) {
      calls++
      if (model === 'tool') {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'a', name: 'read', arguments: '{}' } }
        yield { type: 'finish', reason: cap }
      } else yield* chunks(model === 'chat' ? '{"private_note":"unfinished' : 'published', cap)
    }
  }
  ctx.llm.registerAdapter(['fixture'], new Fixture())
  const model = new KinModel(ctx, lane => [{ provider: 'fixture', model: lane }])
  ctx.llm.registerAdapter(['kin'], model)
  guardRequestFinish(ctx)
  ctx.on('agent/request-finish', async () => ++retries === 1 ? { kind: 'retry', beforeResend: async () => {} } : undefined)
  for (const id of ['visible', 'tool', 'chat']) {
    calls = retries = 0
    const data = new ArraySessionData(checkSessionLog(id, buildSessionHeader(id), [], 0, 'snapshot'), ctx.sessionData)
    const handle = await ctx.agents.createFromData(data, { agentOptions: { provider: id === 'chat' ? 'kin' : 'fixture', model: id } })
    try {
      model.replyTargets.set(id, { sessionId: id, id: 'note' })
      const { agent } = handle
      agent.followup(user('input'))
      await agent.whenIdle()
      const events = agent.session.snapshotEvents()
      assert.equal(calls, 1, id)
      assert.equal(retries, id === 'chat' ? 1 : 0, id)
      if (id === 'chat') {
        assert.doesNotMatch(JSON.stringify(events), /private_note/)
        assert.equal(events.at(-1).data.reason.kind, 'error')
        assert.match(JSON.stringify(events), /MAX_TOKENS_NO_PROGRESS|no compaction progress/)
      } else assert.equal(events.at(-1).data.reason.kind, 'max-tokens')
    } finally { await handle.dispose() }
  }
})

test('an advertised effort rejected by a compatible endpoint retries once without it', async () => {
  const seen = []
  const { model } = summaryFixture({ async *stream(options) {
    seen.push(options.reasoningEffort)
    if (options.reasoningEffort) yield { type: 'finish', reason: { kind: 'error',
      failure: { status: 400, code: 'BAD_REQUEST', message: 'Unsupported reasoning_effort' } } }
    else yield* chunks('answer', stop, usage)
  } })
  const answer = await model.summarizeControlled({ purpose: 'stage-summary', prompt: 'input' })
  assert.deepEqual(seen, ['max', undefined])
  assert.equal(answer.model, 'deepseek-flash')
  assert.equal(answer.record.attempts, 2)
  assert.deepEqual(answer.record.usage, usage)
  assert.deepEqual(model.last, {})
})

test('Kin title registration resolves the RC2 slot without persisting a duplicate prompt', async t => {
  const { registerKinTitles } = await load('models')
  const { AuxiliaryModel } = await import('@deepseek-ai/dsh-auxiliary-model')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const session = createTestSession('controlled-title')
  const original = user('synthetic first input')
  const { seq } = session.append('user/message', original, append)
  const { model, calls, llm } = summaryFixture()
  ctx.provide('llm', llm)
  let provider
  ctx.provide('sessionTitle', { register(value) { provider = value } })
  await ctx.plugin(AuxiliaryModel).await()
  ctx.auxiliaryModel.registerPreference('session-title', () => ({ model: { provider: 'kin', model: 'summary' } }))
  registerKinTitles(ctx, model)
  const generate = () => provider.generate({ session, messages: [{ seq, text: original.content[0].text }],
    route: { provider: 'fixture', model: 'primary' }, signal: new AbortController().signal })
  assert.deepEqual(await generate(), { title: 'summary answer', messageSeqs: [seq], model: { provider: 'kin', model: 'summary' } })
  assert.equal(calls[0].reasoningEffort, 'max')
  model.erased.set(original.id, Date.now())
  await assert.rejects(generate(), { code: 'SOURCE_ERASED' })
  assert.equal(calls.length, 1)
  assert.deepEqual(session.snapshotEvents().map(e => e.type), ['user/message'])
})

test('summary usage counts each physical attempt once across repeated cumulative usage frames', async () => {
  const { model, rearview } = summaryFixture({ async *stream(options) {
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    if (options.reasoningEffort) {
      yield { type: 'usage', usage: { inputTokens: 4, outputTokens: 2 } }
      yield { type: 'finish', reason: { kind: 'error', failure: { status: 400, message: 'Unsupported reasoning_effort' } } }
    } else yield* chunks('answer', stop, usage)
  } })
  await model.summarizeControlled({ purpose: 'stage-summary', prompt: 'input' })
  assert.deepEqual(rearview.recent().map(row => row.tokenUsage), [{inputTokens: 124, outputTokens: 19}])
})

test('RC2 title service retracts both fallback and model titles without touching manual renames', async t => {
  const { registerKinTitles } = await load('models')
  const { Session, SessionStore } = await import('@deepseek-ai/dsh-session-store')
  const { ArraySessionData, SessionDataService } = await import('@deepseek-ai/dsh-session-data')
  const { buildSessionHeader, checkSessionLog } = await import('@deepseek-ai/dsh-session')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SessionDataService).await()
  await ctx.plugin(SessionStore).await()
  await ctx.plugin((await import('@deepseek-ai/dsh-session-projection')).default).await()
  const { model, calls, llm } = summaryFixture()
  ctx.provide('llm', llm)
  ctx.provide('agents', new Map())
  let forget
  ctx.provide('kin', { onForgot(fn) { forget = fn; return () => {} } })
  await ctx.plugin((await import('@deepseek-ai/dsh-session-title')).default,
    { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 }).await()
  await ctx.plugin((await import('@deepseek-ai/dsh-auxiliary-model')).AuxiliaryModel).await()
  ctx.auxiliaryModel.registerPreference('session-title', () => ({ model: { provider: 'kin', model: 'summary' } }))
  registerKinTitles(ctx, model)
  for (const id of ['automatic', 'manual', 'fallback']) {
    const data = new ArraySessionData(checkSessionLog(id, buildSessionHeader(id), [], 0, 'snapshot'), ctx.sessionData)
    const session = Session.fromData(data, {mode:'create'})
    const detach = ctx.sessions.enter(session)
    try {
      ctx.sessions.announce(session)
      const original = user('sample subject')
      session.append('user/message', original, append)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(ctx.sessionTitle.get(session).source.kind, 'fallback')
      if (id === 'automatic') assert.equal((await ctx.sessionTitle.refresh(session)).title, 'summary answer')
      if (id === 'manual') ctx.sessionTitle.rename(session, 'manual title')
      model.erased.set(original.id, Date.now())
      await forget([original.id])
      assert.equal(ctx.sessionTitle.get(session).title, id === 'manual' ? 'manual title' : '新会话')
      assert.ok(!session.snapshotEvents().some(event => event.type === 'session/title-llm-request'))
    } finally { detach() }
  }
  assert.deepEqual(calls.map(call => call.reasoningEffort), ['max'])
})

test('unverified or erased sources never reach a provider or the raw digest fallback', async () => {
  const { digestToolOutput } = await load('steward/output-retention')
  for (const verifySources of [async () => ['gone'], async () => { throw Error('offline') }]) {
    const { llm, calls } = summaryFixture()
    const model = new KinModel({ kin: { verifySources }, llm }, routes)
    assert.equal(await digestToolOutput({ model, sourceIds: ['gone'], text: 'synthetic output' }), undefined)
    assert.deepEqual(calls, [])
  }
})
