import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { createTestSession } from './helpers/session.mjs'

process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC = '1'
process.env.KIN_SWARM_DISABLE_CLI_DISCOVERY = '1'
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'opinion-')))
after(() => rmSync(tmp, { recursive: true, force: true }))
const root = resolve(import.meta.dirname, '..')
symlinkSync(join(root, 'node_modules'), join(tmp, 'node_modules'), 'dir')
const outfile = join(tmp, 'runtime.mjs')
await build({ stdin: { resolveDir: join(root, 'src'), loader: 'ts', contents: `
  export { sourceIndex, memoryAction } from './index.ts'
  export { apply as preset } from './preset.ts'
  export { secondOpinion } from './steward/second-opinion.ts'
  export { createOrchestrator } from './steward/orchestrator.ts'
  export { KinModel } from './models.ts'
  export { SensitiveRefStore } from './sensitive-refs.ts'
  export { default as Engine, CHECKPOINT_SECTIONS } from './compaction.ts'
` }, outfile, bundle: true, platform: 'node', format: 'esm', packages: 'external' })
const { sourceIndex, memoryAction, secondOpinion, createOrchestrator, KinModel, SensitiveRefStore,
  Engine, CHECKPOINT_SECTIONS, preset } = await import(outfile)
const text = text => ({ type: 'text', text })
const stop = { type: 'finish', reason: { kind: 'stop' } }
function* chunks(value) {
  yield { type: 'text-delta', index: 0, text: value }
  yield { type: 'block-end', index: 0, block: text(value) }
  yield stop
}
const user = (value, source = { kind: 'user' }) => createUserMessage({ source, content: [text(value)] })
const recall = (value, rests) => user(value, { kind: 'kin-context', form: 'snapshot', sections: [], rests })
const append = (s, m) => s.append('user/message', m, { surfaceOp: 'append' })
const sessionId = 'app-session'
const answer = '🦋'.repeat(3999) + '🌿末页'
const request = data => new Request('http://localhost/api/kin/chat/second-opinion', { method: 'POST', body: JSON.stringify(data) })
const body = req => req.json()
function fixture(t, options = {}) {
  const { approval = false, disk = new Map(), session = createTestSession(sessionId), dataDir = mkdtempSync(join(tmp, 'data-')) } = options
  const calls = [], prompts = [], sent = [], logs = [], events = {}, routes = {}
  const emit = (name, data) => { for (const fn of events[name] ?? []) fn(data) }
  const inbox = { nextTurn: [], nextStep: [], remove(id) {
    for (const queue of [this.nextTurn, this.nextStep]) {
      const i = queue.findIndex(m => m.id === id)
      if (i >= 0) return queue.splice(i, 1)[0]
    }
  } }
  const agent = { session, inbox, status: 'idle', whenIdle: async () => {},
    followup(msg) { sent.push(msg); append(session, msg) }, steer(msg) { this.followup(msg) } }
  const ctx = {
    get: name => ctx[name], on(name, fn) { (events[name] ??= []).push(fn) },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') t.after(dispose) },
    agents: new Map([[sessionId, agent]]), sessionController: { resolveAgent: async id => ({ agent: ctx.agents.get(id) }) },
    sessions: { flush: async s => s === session },
    llm: { async *stream(req) { prompts.push(req); yield* chunks(answer) }, resolveModelInfo: async () => ({}) },
  }
  const refs = new SensitiveRefStore(dataDir)
  const model = new KinModel(ctx, () => [{ provider: 'local', model: 'synthetic' }], refs)
  const host = {
    onSessionDeleted(fn) { ctx.on('deleted', fn); return () => {} },
    ctx, model, config: { dataDir }, sensitiveRefs: refs, ready: Promise.resolve(), swarmRecoveryReady: async () => {},
    conversations: () => ({ app: { sessionId, channel: 'app' } }), body, route(path, handlers) { routes[path] = handlers },
    file: name => join(dataDir, name), log: line => logs.push(line), ms: n => n,
    save(name, value) { disk.set(name, JSON.parse(JSON.stringify(value))) },
    load(name, fallback) {
      if (name === 'orchestrator.json') return { swarmEnabled: true, specialists: [{ enabled: true, backend: 'dsh-route',
        id: 'reader', model: 'local/synthetic', approvalMode: approval ? 'human-approve' : 'auto',
        strengths: '', weaknesses: '', notes: '' }] }
      return structuredClone(disk.get(name) ?? fallback)
    },
    mind: { async call(name, args) {
      calls.push({ name, args })
      if (name === 'deleted-sources') return { deleted: [] }
      if (name === 'private-note-save') return { state: 'saved' }
      return { cleanup: 'complete', job_ids: [] }
    } },
  }
  const index = sourceIndex(host, () => ({ sources: service.trackedSources(), inputs: service.ownerInputIds() }))
  Object.assign(host, { forgot: index.forgot, onForgot: index.onForgot })
  ctx.kin = { ...index, mind: host.mind, verifySources: index.verify, erased: model.erased, sensitiveRefs: refs,
    summaries: model.summaries, replyTargets: model.replyTargets, messageSources: m => model.messageSources(m), scopeOf: () => ({}) }
  const orch = createOrchestrator(host)
  const service = secondOpinion(host, orch)
  const post = data => routes['/api/kin/chat/second-opinion'].POST(request(data))
  const act = (action, extra = {}) => post({ sessionId, requestId: 'one', action, ...extra })
  const start = (selection, extra = {}) => post({ selection, specialistId: 'reader', requestId: 'one', ...extra })
  const status = async (requestId = 'one') => {
    for (let n = 0; n < 30; n++) {
      const row = await act('status', { requestId })
      if (row.state !== 'running' || row.approval) return row
      await tick()
    }
    assert.fail('review did not settle ' + logs.join(', '))
  }
  return { agent, ctx, disk, dataDir, session, index, refs, model, calls, prompts, sent, logs, events, emit,
    host, orch, start, act, status, service }
}
function bubble(f, interrupted = false) {
  const s = f.session
  s.append('turn/start', { turn: 1 })
  append(s, recall('回忆', ['mem_a']))
  const input = user('输入')
  append(s, input)
  const message = createAssistantMessage({ source: { provider: 'kin', model: 'chat' },
    content: [text('第一段'), { type: 'tool-call', id: 'tool', name: 'kin_recall', arguments: '{}' },
      text('💭 隐藏\n\n  选中段 ')] })
  const { seq } = s.append('assistant/message', { turn: 1, step: 1, message, interrupted }, { surfaceOp: 'append' })
  return { selection: { sessionId, kind: 'assistant', seq, blockIndex: 2, messageId: message.id }, input }
}

test('only the settled selected block and selected attachment reach the private seat, with replay and exact Unicode pages', async t => {
  const f = fixture(t)
  const file = (key, name) => ({ type: 'file', attachment: { attachmentId: key, bytes: 3, name } })
  append(f.session, createUserMessage({ source: { kind: 'user' }, content: [file('f1', 'a.txt'), file('f2', 'b.txt')] }))
  f.ctx.attachments = { async *readFileStream(ref) { assert.equal(ref.attachmentId, 'f2'); yield Buffer.from('xyz') } }
  const { selection } = bubble(f)
  for (const change of [{ seq: -1 }, { seq: 0.5 }, { seq: Number.MAX_SAFE_INTEGER }, { messageId: 'wrong' },
    { blockIndex: 1 }, { blockIndex: 3 }, { sessionId: 'other' }]) {
    await assert.rejects(f.start({ ...selection, ...change }), e => [400, 410].includes(e.status))
  }
  await assert.rejects(f.start(selection, { materialIds: ['missing'] }), { status: 400 })
  const submit = () => f.start(selection, { materialIds: ['f2'] })
  await Promise.all([submit(), submit()])
  const result = await f.status()
  assert.equal(result.state, 'completed', f.logs.join())
  assert.equal(f.prompts.length, 1)
  const sent = f.prompts[0].messages[0].content.map(b => b.text).join('')
  assert.match(sent, /选中段/)
  assert.match(sent, /xyz/)
  assert.doesNotMatch(sent, /第一段|隐藏|kin_recall|输入|回忆|a\.txt/)
  assert.deepEqual(f.prompts[0].tools, [])
  assert.equal(result.summary, Array.from(answer).slice(0, 4000).join(''))
  assert.equal(result.codePoints, 4002)
  assert.deepEqual(await submit(), { requestId: 'one', state: 'completed' })
  await assert.rejects(f.start(selection), { status: 409 })
  const first = await f.act('output')
  assert.equal(first.nextOffset, 4000)
  assert.equal(first.runId, result.runId)
  assert.equal(first.text + (await f.act('output', { offset: first.nextOffset })).text, answer)
  assert.equal((await f.act('output', { offset: 4002 })).text, '')
  await assert.rejects(f.act('output', { offset: 4003 }), { status: 400 })
  await assert.rejects(f.act('output', { sessionId: 'other' }), { status: 410 })
  await assert.rejects(f.start(bubble(f, true).selection, { requestId: 'stream' }), { status: 410 })
  assert.equal(f.prompts.length, 1)
})

test('kin-said uses source text and delivery identity, list restores approval, cancellation never writes chat', async t => {
  const f = fixture(t, { approval: true })
  const m = user('说明文字', { kind: 'kin-said', id: 'sent-1', text: '主动发话' })
  const { seq } = append(f.session, m)
  const selection = { kind: 'kin-said', sessionId, messageId: m.id, seq }
  await f.start(selection)
  const { requests } = await f.act('list', { selection })
  const { approvalId } = requests[0].approval
  assert.equal((await f.status()).approval.approvalId, approvalId)
  await assert.rejects(f.act('approve', { approvalId: 'other', allow: true }), { status: 409 })
  await assert.rejects(f.act('approve', { approvalId, allow: 'true' }), { status: 400 })
  await f.act('approve', { approvalId, allow: true })
  assert.equal((await f.status()).state, 'completed')
  assert.match(f.prompts[0].messages[0].content[0].text, /主动发话/)
  assert.doesNotMatch(f.prompts[0].messages[0].content[0].text, /说明文字/)
  await f.start(selection, { requestId: 'two' })
  assert.ok((await f.status('two')).approval)
  assert.equal((await f.act('cancel', { requestId: 'two' })).state, 'cancelled')
  await f.index.forgot(['sent-1'])
  assert.deepEqual(await f.act('list', { selection }), { requests: [] })
  assert.equal(f.prompts.length, 1)
  assert.equal(f.sent.length, 0)
})

test('tell persists one reference first and reconciles an already consumed message across a lost receipt and restart', async t => {
  const f = fixture(t)
  const { selection, input } = bubble(f)
  await f.start(selection)
  const { runId } = await f.status()
  let beforeReceipt
  f.agent.followup = msg => {
    beforeReceipt = structuredClone(f.disk)
    assert.deepEqual(beforeReceipt.get('second-opinions.json')[0].followup, msg)
    f.sent.push(msg)
    append(f.session, msg)
  }
  const [a, b] = await Promise.all([f.act('tell'), f.act('tell')])
  assert.deepEqual(a, b)
  assert.equal(f.sent.length, 1)
  const msg = f.sent[0]
  assert.equal(a.messageId, msg.id)
  assert.deepEqual(msg.source, { kind: 'second-opinion-followup', messageId: selection.messageId, requestId: 'one' })
  const ref = msg.content[0].text
  assert.match(ref, /^@kin-ref:/)
  assert.ok(f.refs.get(ref).text.includes(answer))
  assert.ok(f.refs.get(ref).sourceIds.includes(input.id))
  assert.equal(f.refs.isSensitive(['mem_a', input.id]), false)
  assert.ok(!JSON.stringify([...beforeReceipt]).includes('选中段'))
  const reopened = fixture(t, { disk: beforeReceipt, session: f.session, dataDir: f.dataDir })
  assert.deepEqual(await reopened.act('tell'), a)
  assert.equal(reopened.sent.length, 0)
  assert.equal(reopened.prompts.length, 0)
  await reopened.index.observed(selection.messageId, sessionId + ':' + selection.seq, 'src_reply')
  await reopened.index.forgot(['src_reply'])
  assert.equal(reopened.model.erased.has(input.id), false)
  assert.equal(reopened.refs.get(ref), null)
  assert.throws(() => reopened.orch.outputs.readRunOutput({ scope: { sessionId, requestId: 'one' }, runId }))
  await assert.rejects(reopened.act('tell'), { status: 410 })
  assert.deepEqual(await reopened.act('list', { selection }), { requests: [] })
})

test('a late receipt after forgetting the reply cannot publish a pending review', async t => {
  const f = fixture(t)
  const { selection } = bubble(f)
  const gate = Promise.withResolvers()
  f.ctx.llm.stream = async function* () { await gate.promise; yield* chunks(answer) }
  await f.start(selection)
  await tick()
  await f.index.forgot(['src_late'])
  const revoked = f.index.observed(selection.messageId, sessionId + ':' + selection.seq, 'src_late')
  gate.resolve()
  await revoked
  await tick()
  assert.equal(f.model.erased.has(selection.messageId), true)
  assert.deepEqual(await f.act('list', { selection }), { requests: [] })
  assert.equal(f.orch.outputs.trackedSources().length, 0)
})

test('an active turn claims steer from nextStep and a failed flush cannot serve as delivery', async t => {
  const f = fixture(t)
  const { selection } = bubble(f)
  await f.start(selection)
  await f.status()
  const idle = Promise.withResolvers()
  f.agent.status = 'running'
  f.agent.whenIdle = () => idle.promise
  const claimed = Promise.withResolvers()
  f.agent.steer = msg => {
    f.sent.push(msg)
    f.agent.inbox.nextStep.push(msg)
    setImmediate(() => {
      f.agent.inbox.nextStep.shift()
      f.emit('agent/inbox/claimed', { agent: f.agent, message: msg, turn: 2 })
      claimed.resolve(msg)
    })
  }
  const sending = f.act('tell')
  const msg = await claimed.promise
  const duplicate = f.act('tell')
  await tick()
  assert.equal(f.sent.length, 1)
  append(f.session, msg)
  f.agent.status = 'idle'
  f.ctx.sessions.flush = async () => false
  idle.resolve()
  await Promise.all([sending, duplicate].map(p => assert.rejects(p, { status: 409 })))
  f.ctx.sessions.flush = async () => true
  assert.equal((await f.act('tell')).messageId, msg.id)
  assert.equal(f.sent.length, 1)
})

test('the actual frozen chat request supplies 2001 recalls, input, checkpoint and hydrated refs before the first chunk', async t => {
  const f = fixture(t)
  const { ctx, model, refs } = f
  Object.assign(ctx, { plugin() {}, logger: () => ({ warn() {} }), tools: { register() {} },
    systemPrompt: { variable() {}, section() {}, getSectionOrder() { return 0 } } })
  ctx.kin.restsOf = () => new Set(['mem_absent'])
  preset(ctx)
  const signal = new AbortController().signal
  const prepare = step => f.events['agent/request'][0]({ agent: f.agent, turn: 1, step, signal }, async () => ({}))
  await prepare(1)
  const target = model.replyTargets.get(sessionId)
  assert.equal(target.sourceIds, undefined)
  const ids = Array.from({ length: 2001 }, (_, i) => 'src_' + i)
  const ref = refs.put('普通引用', ['mem_ref'], 'context', { sensitiveSourceIds: [] })
  model.summaries.set('cp', { at: 1, rests: new Set(['mem_cp']) })
  model.summaries.set('old', { at: 1, rests: new Set(['mem_bad', 'mem_other']) })
  model.erased.set('mem_bad', 2)
  const input = user('本步输入')
  const messages = Object.freeze([recall('首次召回', ids), user('前摘要', { kind: 'compact-checkpoint', compactionId: 'cp' }),
    user('已撤回摘要', { kind: 'compact-checkpoint', compactionId: 'old' }), recall(ref, []), input])
  const envelope = JSON.stringify({ private_note: '记录', action: 'send', bubbles: [{ text: '答复' }] })
  ctx.llm.stream = async function* (req) {
    assert.ok(!JSON.stringify(req.messages).includes('已撤回摘要'))
    yield* chunks(envelope)
  }
  const stream = messages => model.stream({ provider: 'kin', model: 'chat', signal, sessionId, messages })
  const expected = new Set([...ids, 'mem_ref', 'mem_cp', input.id])
  const out = []
  for await (const chunk of stream(messages)) {
    assert.equal(model.replyTargets.get(sessionId), target)
    assert.equal(target.inputId, input.id)
    assert.deepEqual(new Set(target.sourceIds), expected)
    out.push(chunk)
  }
  assert.equal(out.at(-1).reason.kind, 'stop')
  assert.deepEqual(new Set(f.calls.find(c => c.name === 'private-note-save').args.source_ids), expected)
  assert.equal(model.sensitiveSourceIds.has(sessionId), false)
  assert.equal(refs.isSensitive(ids), false)
  const retry = user('压缩后的输入')
  await Array.fromAsync(stream([retry]))
  assert.deepEqual(target.sourceIds, [retry.id])
  assert.equal(target.inputId, retry.id)
  const late = Promise.withResolvers()
  ctx.llm.stream = async function* () { await late.promise; yield* chunks(envelope) }
  const previous = Array.fromAsync(stream(messages))
  await tick()
  await prepare(2)
  late.resolve()
  const previousChunks = await previous
  const terminal = previousChunks.at(-1)
  assert.equal(terminal?.type, 'finish')
  assert.equal(terminal.reason.kind, 'aborted')
  assert.equal(terminal.reason.failure.code, 'ABORTED')
  const next = model.replyTargets.get(sessionId)
  assert.notEqual(next, target)
  assert.equal(next.sourceIds, undefined)
  assert.equal(next.inputId, undefined)
  assert.equal(f.calls.filter(c => c.name === 'private-note-save').length, 2)
})

test('ordinary private notes remain shared through recall and disappear from tool results and checkpoints on deletion', async t => {
  const f = fixture(t)
  const tools = new Map()
  Object.assign(f.ctx, { plugin() {}, logger: () => ({ warn() {} }), tools: { register: def => tools.set(def.name, def) },
    systemPrompt: { variable() {}, section() {}, getSectionOrder() { return 0 } } })
  Object.assign(f.ctx.kin, { dimensions: () => ({}), nameOf: id => id })
  const note = { id: 'note:other:1:1', at: new Date().toISOString(), text: 'synthetic note body',
    source_ids: ['src_plain'], evidence_ids: ['mem_plain'], rests_on: ['src_plain', 'mem_rest'] }
  const call = f.host.mind.call
  f.host.mind.call = async (name, args) => name === 'private-notes' ? { notes: [note] }
    : name === 'memory-context' ? { rendered_text: '' } : call(name, args)
  preset(f.ctx)
  const value = await tools.get('kin_recall').execute({ about: 'ordinary note' }, { agent: f.agent })
  assert.ok(value.includes(note.text))
  assert.ok(!value.includes('@kin-ref:'))
  const message = createToolResultMessage({ callId: 'recall', isError: false, content: [text(value)] })
  const ctx = new Context()
  ctx.sessionProjections = { register: () => Promise.resolve({ read: () => undefined }) }
  ctx.provide('kin', f.ctx.kin)
  const prompts = []
  const summary = CHECKPOINT_SECTIONS.map(name => '## ' + name + '\n- 合成摘要').join('\n')
  ctx.llm = { async *stream(req) { prompts.push(JSON.stringify(req.messages)); yield* chunks(summary) } }
  const engine = new Engine(ctx, { auto: false, modelPolicies: [], summarizationProvider: 'kin', summarizationModel: 'task' })
  const summarize = () => engine.summarize({ messages: [message] }, { session: f.session, options: { provider: 'kin', model: 'chat' } })
  const result = await summarize()
  assert.ok(prompts[0].includes(note.text))
  assert.equal(result.summary[0].text, summary)
  assert.ok(!result.summary[0].text.includes('@kin-ref:'))
})

test('checkpoint outputs readable summary, resolves legacy @kin-ref inputs, skips erased history and aborts mid-compaction erasure', async t => {
  const f = fixture(t)
  const ctx = new Context()
  ctx.sessionProjections = { register: () => Promise.resolve({ read: () => undefined }) }
  ctx.provide('kin', f.ctx.kin)
  const calls = []
  const summary = CHECKPOINT_SECTIONS.map(name => '## ' + name + '\n- 摘要内容').join('\n')
  ctx.llm = { async *stream(req) { calls.push(req); yield* chunks(summary) } }
  const engine = new Engine(ctx, { auto: false, modelPolicies: [], summarizationProvider: 'kin', summarizationModel: 'task' })
  const input = user('独立输入')
  const reply = createAssistantMessage({ source: { provider: 'kin', model: 'chat' }, content: [text('独立回复')] })
  f.index.linkMessage(reply.id, { observation: 'obs', sourceId: 'src_reply' })
  f.model.summaries.set('old', { at: 1, rests: new Set(['src_prior']) })
  const ref = f.refs.put('引用内容', ['src_ordinary', 'src_protected'], 'reply', { sensitiveSourceIds: ['src_protected'] })
  const messages = [recall('已删词', ['mem_recall']), input, reply,
    user('前次摘要', { kind: 'compact-checkpoint', compactionId: 'old' }), recall(ref, [])]
  const summarize = () => engine.summarize({ messages }, { session: f.session, options: { provider: 'kin', model: 'chat' } })
  const result = await summarize()
  assert.deepEqual(result.summary, result.rawOutput)
  assert.equal(result.summary[0].text, summary)
  assert.ok(!result.summary[0].text.includes('@kin-ref:'))
  assert.ok(JSON.stringify(calls.at(-1)).includes('引用内容'))
  await f.index.forgot(['mem_recall'])
  const clean = await summarize()
  assert.ok(!JSON.stringify(calls.at(-1)).includes('已删词'))
  assert.equal(clean.summary[0].text, summary)
  ctx.llm.stream = async function* () { await f.index.forgot(['src_prior']); yield* chunks(summary) }
  await assert.rejects(summarize(), /撤回/)
})

test('chat stream preserves native replayState and readable text even when history holds a legacy @kin-ref', async t => {
  const f = fixture(t)
  const { ctx, model, refs } = f
  const legacyRef = refs.put('旧微信查出的正文', ['src_wx_legacy'], 'wechat', { sensitiveSourceIds: ['src_wx_legacy'] })
  const sig = { response: { kind: 'pi-ai', version: 2, provider: 'kin-gemini-backup', model: 'gemini-4-neon' }, blocks: [{ type: 'reasoning', thinkingSignature: 'sig-abc' }, { type: 'text' }] }
  let seenPrompt = ''
  ctx.llm.stream = async function* (req) {
    seenPrompt = JSON.stringify(req.messages)
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 0, text: '正常思考' }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '正常思考' } }
    yield { type: 'block-start', index: 1, blockType: 'text' }
    yield { type: 'text-delta', index: 1, text: '正常回复正文' }
    yield { type: 'block-end', index: 1, block: { type: 'text', text: '正常回复正文' } }
    yield { type: 'finish', reason: { kind: 'stop' }, replayState: sig }
  }
  const chunksOut = []
  for await (const chunk of model.stream({ provider: 'kin', model: 'task', messages: [user(legacyRef)] })) chunksOut.push(chunk)
  assert.ok(seenPrompt.includes('旧微信查出的正文'))
  assert.ok(!JSON.stringify(chunksOut).includes('@kin-ref:'))
  assert.ok(JSON.stringify(chunksOut).includes('正常回复正文'))
  const finish = chunksOut.at(-1)
  assert.equal(finish.type, 'finish')
  assert.deepEqual(finish.replayState.blocks, sig.blocks)
})

test('cleanup-status accepts no memory id, reconciles jobs, preserves partial failure and retries local cleanup', async t => {
  const f = fixture(t)
  const queries = []
  let complete = false, failing = true
  f.host.mind.call = async (name, args) => {
    if (name === 'deleted-sources') return { deleted: [] }
    assert.equal(name, 'cleanup-status')
    queries.push(args)
    return complete ? { cleanup: 'complete', job_ids: [] } : { cleanup: 'pending', job_ids: ['job-a'], files: 1 }
  }
  const calls = []
  f.index.onForgot(ids => {
    assert.ok(ids.every(id => f.model.erased.has(id) && f.refs.isErased([id])))
    calls.push(ids)
    if (failing) throw Error('清理失败')
  })
  const route = memoryAction(body, f.index, ({ id }) => f.index.deleted(id, {
    record_ids: ['mem_1'], source_ids: ['src_1'], job_ids: ['job-a'], deleted_count: 2, cleanup: 'pending',
  }))
  const check = options => route(request({ action: 'cleanup-status', ...options }))
  await assert.rejects(route(request({ action: 'delete' })), { status: 400 })
  await assert.rejects(check({ job_ids: [1] }), { status: 400 })
  assert.equal((await check()).cleanup, 'pending')
  assert.deepEqual(queries[0], {})
  const receipt = await route(request({ action: 'delete', id: 'graph_a' }))
  assert.equal(receipt.deleted_count, 2)
  assert.equal(receipt.deleted, true)
  assert.match(receipt.cleanup_error, /清理失败/)
  assert.deepEqual(calls[0], ['graph_a', 'mem_1', 'src_1'])
  complete = true
  assert.equal((await check({ job_id: 'job-a' })).cleanup, 'pending')
  assert.deepEqual(queries.at(-1), { job_ids: ['job-a'], ids: calls[0] })
  failing = false
  assert.equal((await check({ job_ids: ['job-a'] })).cleanup, 'complete')
  assert.equal((await check()).cleanup, 'complete')
  const partial = await f.index.deleted('not-committed', { ok: false, source_ids: ['committed'], cleanup_error: 'partial' })
  assert.equal(partial.deleted, false)
  assert.equal(f.model.erased.has('committed'), true)
  assert.equal(f.model.erased.has('not-committed'), false)
})

test('startup replays both input and observation tombstones, including an old reply without a receipt', async t => {
  const f = fixture(t)
  const { selection, input } = bubble(f)
  const key = sessionId + ':' + selection.seq
  await f.start(selection)
  await f.status()
  const persisted = structuredClone(f.disk)
  const reopened = fixture(t, { disk: persisted, session: f.session, dataDir: f.dataDir })
  const queries = []
  reopened.host.mind.call = async (action, args) => {
    assert.equal(action, 'deleted-sources')
    queries.push(args)
    return { deleted: [key] }
  }
  await reopened.index.recover(true)
  assert.ok(queries[0].source_ids.includes('mem_a'))
  assert.ok(queries[0].owner_input_ids.includes(input.id))
  assert.ok(queries[0].assistant_output_ids.includes(key))
  assert.ok(reopened.model.erased.has(selection.messageId))
  assert.ok(!reopened.model.erased.has(input.id))
  assert.deepEqual(await reopened.act('list', { selection }), { requests: [] })
  const other = fixture(t)
  const second = bubble(other)
  other.host.mind.call = async (_, args) => ({ deleted: args.owner_input_ids.includes(second.input.id) ? [second.input.id] : [] })
  await assert.rejects(other.start(second.selection), { status: 410 })
  assert.equal(other.prompts.length, 0)
})

test('release preserves a valid result, an actual surface replacement withdraws it and removes only its own queued followup', async t => {
  const f = fixture(t)
  const { selection } = bubble(f)
  await f.start(selection)
  const { runId } = await f.status()
  f.emit('agent/disposed', { agent: f.agent })
  const next = { ...f.agent }
  f.ctx.agents.set(sessionId, next)
  assert.equal((await f.act('output')).runId, runId)
  const posted = Promise.withResolvers()
  const idle = Promise.withResolvers()
  const unrelated = user('独立消息')
  next.inbox.nextTurn.push(unrelated)
  next.whenIdle = () => idle.promise
  next.followup = msg => {
    next.status = 'running'
    next.inbox.nextTurn.push(msg)
    posted.resolve(msg)
  }
  const delivery = f.act('tell')
  const msg = await posted.promise
  const { seq } = selection
  const replacement = f.session.append('user/message', user('替换摘要', { kind: 'compact-checkpoint', compactionId: 'replaced' }),
    { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] })
  for (const handle of f.events['session/event']) handle(f.session, replacement)
  idle.resolve()
  await assert.rejects(delivery, { status: 410 })
  assert.deepEqual(next.inbox.nextTurn, [unrelated])
  assert.equal(f.refs.get(msg.content[0].text), null)
  assert.deepEqual(await f.act('list', { selection }), { requests: [] })
  await assert.rejects(f.act('output'), { status: 410 })
})

test('an unsent followup is recovered with its original ID and content after restart', async t => {
  const f = fixture(t)
  const { selection } = bubble(f)
  await f.start(selection)
  await f.status()
  f.agent.followup = () => { throw Error('interrupted') }
  await assert.rejects(f.act('tell'), /interrupted/)
  const saved = f.disk.get('second-opinions.json')[0].followup
  const recovered = fixture(t, { disk: f.disk, session: f.session, dataDir: f.dataDir })
  const receipt = await recovered.act('tell')
  assert.equal(receipt.messageId, saved.id)
  assert.deepEqual(recovered.sent, [saved])
  assert.equal(recovered.prompts.length, 0)
})

test('legacy @kin-ref checkpoint expands token measurement so readable compaction passes shrink check', async t => {
  const f = fixture(t)
  const ctx = new Context()
  const estimate = msg => Math.max(1, Math.ceil(JSON.stringify(msg.content).length / 4))
  const baseMeter = {
    estimateMessage: estimate,
    measure(session) {
      const nodes = session.surface.nodes.map(seq => {
        const event = session.eventAt(seq)
        const raw = event?.type === 'user/message' ? event.data : event?.data?.message
        const tokens = raw ? estimate(raw) : 1
        return { seq, tokens, heuristicTokens: tokens }
      })
      const sum = nodes.reduce((acc, n) => acc + n.tokens, 0)
      return { logRevision: session.seq, baseline: { kind: 'estimated', tokens: sum }, surfaceDeltaTokens: 0, totalTokens: sum, surfaceTokens: sum, nodes }
    },
  }
  ctx.tokenMeter = baseMeter
  ctx.sessionProjections = { register: () => Promise.resolve({ read: () => undefined }) }
  ctx.sessions = { flush: async () => true }
  ctx.provide('kin', f.ctx.kin)
  const largeText = '这是一段此前被占位符包裹的历史长摘要内容，包含重要约定、人际细节与后续跟进事项。'.repeat(120)
  const legacyRef = f.refs.put(largeText, ['src_legacy_cp'], 'checkpoint', { sensitiveSourceIds: ['src_legacy_cp'] })
  const rawUser = append(f.session, user('早期历史消息'))
  const cpEvent = f.session.append('user/message', user(legacyRef, { kind: 'compact-checkpoint', compactionId: 'legacy-1' }),
    { surfaceOp: { op: 'replace', startSeq: rawUser.seq, endSeq: rawUser.seq }, sourceEventSeqs: [rawUser.seq] })
  append(f.session, user('接着聊的新消息'))
  const rawMeasurement = baseMeter.measure(f.session)
  assert.ok(rawMeasurement.totalTokens < 60, 'unwrapped meter sees only the 41-char placeholder')
  const summary = CHECKPOINT_SECTIONS.map(name => '## ' + name + '\n- 精简后的明文中文摘要要点').join('\n')
  ctx.llm = { async *stream() { yield* chunks(summary) } }
  const engine = new Engine(ctx, { auto: false, modelPolicies: [], summarizationProvider: 'kin', summarizationModel: 'task' })
  const expanded = ctx.tokenMeter.measure(f.session)
  assert.ok(expanded.totalTokens > 800, 'wrapped meter reflects expanded @kin-ref token count')
  assert.equal(expanded.nodes[0].heuristicTokens, rawMeasurement.nodes[0].heuristicTokens, 'heuristicTokens stays unchanged for DSH surface fold')
  const agent = {
    session: f.session, status: 'idle', options: { provider: 'kin', model: 'chat' },
    runMaintenance: fn => fn(new AbortController().signal),
  }
  assert.equal(await engine.compactNow(agent, new AbortController().signal), null, 'unanswered input stays on the surface')
  f.session.append('assistant/message', {
    turn: 1, step: 1, message: createAssistantMessage({ source: { provider: 'kin', model: 'chat' }, content: [text('已完成')] }),
  }, { surfaceOp: 'append' })
  const compacted = await engine.compactNow(agent, new AbortController().signal)
  assert.ok(compacted.compactionId)
  const replaced = f.session.eventAt(f.session.surface.nodes[0]).data
  const replacedText = replaced.content.map(b => b.text ?? '').join('\n')
  assert.ok(replacedText.includes('精简后的明文中文摘要要点'))
  assert.ok(!replacedText.includes('@kin-ref:'))
})

test('plaintext tool results linked by callId track deletion lineage in KinModel and KinCompactionEngine', async t => {
  const f = fixture(t)
  const ctx = new Context()
  ctx.sessionProjections = { register: () => Promise.resolve({ read: () => undefined }) }
  ctx.provide('kin', f.ctx.kin)
  f.index.linkMessage('call_wx_1', { rests: ['src_wx_del'] })
  const toolMsg = { role: 'tool', id: 'msg_tool_1', toolCallId: 'call_wx_1', toolName: 'kin_wechat_thread', content: [text('明文微信记录：明天十点开会')] }
  assert.deepEqual(f.model.messageSources(toolMsg), ['src_wx_del'])
  const prompts = []
  const summary = CHECKPOINT_SECTIONS.map(name => '## ' + name + '\n- 保留其他记录').join('\n')
  ctx.llm = { async *stream(req) { prompts.push(JSON.stringify(req.messages)); yield* chunks(summary) } }
  const engine = new Engine(ctx, { auto: false, modelPolicies: [], summarizationProvider: 'kin', summarizationModel: 'task' })
  await engine.summarize({ messages: [user('你好'), toolMsg] }, { session: f.session, options: { provider: 'kin', model: 'chat' } })
  assert.ok(prompts.at(-1).includes('明文微信记录：明天十点开会'))
  await f.index.forgot(['src_wx_del'])
  await engine.summarize({ messages: [user('你好'), toolMsg] }, { session: f.session, options: { provider: 'kin', model: 'chat' } })
  assert.ok(!prompts.at(-1).includes('明文微信记录：明天十点开会'))
})

test('session deletion withdraws only reviews selected from the deleted session', async t => {
  const f = fixture(t)
  const { selection } = bubble(f)
  await f.start(selection)
  const { runId } = await f.status()
  const deleted = async id => Promise.all(f.events.deleted.map(fn => fn([id])))
  await deleted('unrelated')
  assert.equal((await f.act('output')).runId, runId)
  await deleted(sessionId)
  await assert.rejects(f.act('output'), { status: 410 })
  assert.throws(() => f.orch.outputs.readRunOutput({scope: {sessionId, requestId: 'one'}, runId}), /unavailable/)
})
