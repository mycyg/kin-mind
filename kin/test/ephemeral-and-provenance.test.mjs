import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'esbuild'

const root = realpathSync(mkdtempSync(join(import.meta.dirname, '.test-shutter-')))
after(() => rmSync(root, { recursive: true, force: true }))
const outfile = join(root, 'host.mjs')
await build({ stdin: { resolveDir: join(import.meta.dirname, '../src'), loader: 'ts',
  contents: ['ephemeral-chat', 'provenance', 'models', 'sensitive-refs'].map(m => "export * from './" + m + ".ts'").join('\n') },
  outfile, bundle: true, format: 'esm', platform: 'node', packages: 'external' })

const { ephemeralChat, ChatExclusionStore, provenance, SensitiveRefStore, KinModel, WITHDRAWN } = await import(outfile)

function fixture() {
  const dir = mkdtempSync(join(root, 'case-'))
  const routes = {}, forgotten = [], calls = [], requests = [], writes = []
  const file = name => join(dir, name)
  const sensitiveRefs = new SensitiveRefStore(dir)
  const kin = { persona: () => 'Kin', nameOf: () => '你', dimensions: () => ({}),
    rearview: { startChain: () => writes.push('rearview') } }
  const ctx = { kin, agents: new Map(), get: key => ctx[key], kinCalendar: { current: () => '日历背景' },
    kinAmbient: { promptLine: () => '天气背景' } }
  const model = new KinModel(ctx, () => [{ provider: 'sample', model: 'local', effort: 'low' }], sensitiveRefs)
  const provider = { async *stream() {
    for (const text of ['💭 隐藏\n\n公开', '<thi', 'nk>隐藏</think>', '<compaction_archives>内部', '</compaction_archives>结束'])
      yield { type: 'text-delta', index: 0, text }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } }
  ctx.llm = { stream(options) {
    requests.push(options)
    if (options.provider === 'kin') return model.stream(options)
    return provider.stream(options)
  } }
  const host = { ctx, model, sensitiveRefs, body: req => req.json(), route: (key, value) => { routes[key] = value },
    mind: { call: async (action, args) => { calls.push([action, args]); return { moment: '心情背景' } } },
    heartbeat: { nudge: () => writes.push('nudge') }, log: () => writes.push('log'),
    onForgot: fn => forgotten.push(fn), load: (name, empty) => existsSync(file(name)) ? JSON.parse(readFileSync(file(name))) : empty,
    save(name, data) { writes.push(name); writeFileSync(file(name), JSON.stringify(data)) } }
  const store = new ChatExclusionStore(host)
  host.excludedSourcesOf = store.excludedSourcesOf
  ephemeralChat(host)
  provenance(host, store, kin.nameOf)
  const post = (name, body, signal) => routes['/api/kin/chat/' + name].POST(new Request('https://example.test/', {
    method: 'POST', body: JSON.stringify(body), signal }))
  const get = (mode = 'lexical', id = 'reply') => routes['/api/kin/chat/provenance'].GET(new Request(
    'https://example.test/?sessionId=session&messageId=' + id + '&align=' + mode))
  return { host, ctx, model, provider, file, writes, requests, calls, post, get, forget: ids => forgotten.forEach(fn => fn(ids)) }
}

test('Shutter uses the actual Kin lane without session, ledger, tools, delivery or memory writes', async () => {
  const f = fixture()
  Object.defineProperty(f.ctx, 'sessionController', { get() { f.writes.push('session') } })
  const ref = f.host.sensitiveRefs.put('撤回前', ['src_old'], 'fixture')
  f.host.sensitiveRefs.markErased(['src_old'])
  f.model.erased.set('missing', 1)
  const response = await f.post('ephemeral', { text: '问题', history: [{ role: 'assistant', text: ref }, { role: 'user', text: '@kin-ref:missing' }] })
  assert.equal(response.headers.get('Cache-Control'), 'no-store, no-cache, must-revalidate')
  assert.match(response.headers.get('Content-Type'), /text\/event-stream/)
  const output = await response.text()
  assert.match(output, /^event: meta\ndata: {"ephemeral":true,"route":"sample\/local"}/)
  assert.match(output, /event: done\ndata: {"finishReason":"stop"/)
  assert.match(output, /event: delta\ndata: {"text":"公开"}/)
  assert.doesNotMatch(output, /隐藏|内部|think|kin-ref/)
  assert.deepEqual(f.calls.map(([name]) => name), ['memory-context'])
  assert.equal(f.calls[0][1].purpose, 'read')
  assert.equal(f.calls[0][1].record, false)
  assert.equal(f.calls[0][1].budget, 2400)
  assert.ok(!('session' in f.calls[0][1]))
  assert.equal(f.requests.length, 2)
  for (const req of f.requests) {
    assert.equal(req.tools, undefined)
    assert.equal(req.sessionId, undefined)
    assert.equal(req.purpose, 'ephemeral-chat')
    assert.deepEqual(req.messages.slice(1, 3).map(m => m.content[0].text), [WITHDRAWN, WITHDRAWN])
    assert.match(req.messages[0].content[0].text, /心情背景.*日历背景.*天气背景/s)
  }
  await (await f.post('ephemeral', { text: '另一句', includeMood: false })).text()
  assert.equal(f.requests[2].system, f.requests[0].system)
  assert.equal(f.calls.length, 1)
  assert.equal(f.model.messageLinks.size, 0)
  assert.equal(existsSync(f.file('message-sources.json')), false)
  f.host.sensitiveRefs.purgeBySources(['src_old'])
  f.host.mind.call = async () => ({ moment: ref, rendered_text: JSON.stringify({ id: 'mem_old', rests_on: ['missing'], text: '撤回前' }) })
  f.provider.stream = async function* () {
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '仅完整文本' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const single = await (await f.post('ephemeral', { text: ref })).text()
  assert.match(single, /仅完整文本/)
  assert.deepEqual(f.requests.at(-1).messages.map(m => m.content[0].text), [WITHDRAWN, WITHDRAWN])
  assert.deepEqual(f.host.sensitiveRefs.trackedSources(), [])
  assert.deepEqual(f.writes, [])
  await assert.rejects(f.post('ephemeral', { text: ' ', extra: 1 }), { status: 400 })
})

test('abort propagates to the upstream stream and provider errors never echo prompts', async () => {
  const f = fixture(), started = Promise.withResolvers()
  f.provider.stream = async function* (options) {
    started.resolve(options)
    await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
  }
  const abort = new AbortController()
  const res = await f.post('ephemeral', { text: 'test' }, abort.signal)
  const { provider, model, signal } = await started.promise
  assert.deepEqual(f.requests.map(r => r.provider), ['kin', 'sample'])
  assert.deepEqual([provider, model], ['sample', 'local'])
  assert.equal(signal.aborted, false)
  abort.abort()
  assert.equal(signal.aborted, true)
  assert.equal(await res.text(), '')

  const input = { text: 'prompt-marker', history: [{ role: 'user', text: 'history-marker' }] }
  let received
  f.provider.stream = async function* ({ messages }) {
    received = messages.slice(-2).map(m => m.content[0].text)
    throw Error('private input error-marker ' + received.join(' '))
  }
  const failed = await (await f.post('ephemeral', input)).text()
  assert.deepEqual(received, ['history-marker', 'prompt-marker'])
  assert.match(failed, /event: error/)
  assert.doesNotMatch(failed, /private input|prompt-marker|history-marker|error-marker/)
})

function prepare() {
  const f = fixture()
  const events = [{ type: 'user/message', data: { source: { kind: 'kin-context', rests: ['mem_previous'] } } },
    { type: 'turn/start' }, { type: 'user/message', data: { source: { kind: 'kin-context', rests: ['mem_topic', 'src_erased'] } } },
    { type: 'tool/result', data: { message: { source: { callId: 'recall' } } } },
    { type: 'assistant/message', data: { message: { id: 'reply', role: 'assistant', content: [{ type: 'text', text: '🌙，明天去看花。晚点再说' }] } } }]
  f.ctx.agents.set('session', { session: { seq: events.length, eventAt: n => events[n] } })
  f.model.messageLinks.set('recall', { rests: ['graph_sky'] })
  f.model.messageLinks.set('src_owner', { owner: true })
  f.model.messageLinks.set('reply', { rests: ['mem_topic', 'src_window', 'src_owner', 'src_hidden', 'src_dead'] })
  f.host.sensitiveRefs.markErased(['src_dead'])
  f.model.erased.set('src_erased', 1)
  f.host.mind.call = async (action, { ids }) => {
    assert.equal(action, 'provenance-resolve')
    assert.ok(!ids.includes('src_dead') && !ids.includes('src_erased'))
    return { redacted_ids: ['src_hidden'], items: ids.map(id => ({ id, kind: 'memory', speaker_person_id: 'platform:private',
      text: id === 'mem_topic' ? '明天去看花' : id === 'src_hidden' ? '已删的字' : '夜空' })) }
  }
  return f
}
test('Lit From separates turn and window, aligns UTF-16 spans, and purges stored exclusions', async () => {
  const f = prepare()
  const input = { sessionId: 'session', memoryId: 'mem_topic', exclude: true }
  await f.post('provenance/exclude', input)
  assert.deepEqual(f.host.excludedSourcesOf('session'), ['mem_topic'])
  assert.deepEqual(new ChatExclusionStore(f.host).excludedSourcesOf('session'), ['mem_topic'])
  const response = await f.get()
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json()
  assert.deepEqual(body.items.map(m => [m.id, m.tier]), [['mem_topic', 'direct'], ['graph_sky', 'direct'], ['src_window', 'window']])
  assert.equal(body.items[0].excludedInSession, true)
  assert.equal(body.redactedCount, 3)
  assert.doesNotMatch(JSON.stringify(body), /private|已删的字|src_hidden/)
  assert.deepEqual(body.spans.map(s => [s.start, s.end, s.method]), [[3, 8, 'lexical']])
  f.forget(['mem_topic'])
  assert.deepEqual(f.host.excludedSourcesOf('session'), [])
  assert.deepEqual(JSON.parse(readFileSync(f.file('chat-exclusions.json'))), {})
  f.ctx.agents.clear()
  const degraded = await (await f.get()).json()
  assert.deepEqual(degraded.items.map(m => [m.id, m.tier]), [['mem_topic', 'window'], ['src_window', 'window']])
  await assert.rejects(f.post('provenance/exclude', { ...input, memoryId: 'bad' }), { status: 400 })
})

test('on-demand semantic spans require exact quotes, hit RAM cache and reset on erasure', async () => {
  const f = prepare()
  let count = 0
  f.ctx.llm.stream = async function* (options) {
    count++
    assert.equal(options.model, 'task')
    assert.equal(options.maxTokens, 256)
    yield { type: 'text-delta', text: JSON.stringify({ spans: [{ quote: '晚点', memoryId: 'graph_sky' },
      { quote: '没说过', memoryId: 'graph_sky' }] }) }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  for (let n = 0; n < 2; n++) {
    const body = await (await f.get('semantic')).json()
    assert.deepEqual(body.spans.filter(s => s.method === 'semantic').map(s => [s.start, s.end]), [[9, 11]])
  }
  assert.equal(count, 1)
  f.forget(['src_old'])
  await f.get('semantic')
  assert.equal(count, 2)
  const reply = f.ctx.agents.get('session').session.eventAt(4).data.message
  for (let n = 0; n < 64; n++) {
    reply.id = 'reply' + n
    await f.get('semantic', reply.id)
  }
  reply.id = 'reply'
  await f.get('semantic')
  assert.equal(count, 67)
  f.model.erased.set('reply', 1)
  assert.deepEqual((await (await f.get('semantic')).json()).items, [])
  assert.deepEqual(f.writes, [])
})
