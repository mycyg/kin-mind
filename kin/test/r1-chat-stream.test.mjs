import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { build } from 'esbuild'

const dir = mkdtempSync(join(import.meta.dirname, '.r1-chat-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'chat.mjs')
await build({ stdin: { resolveDir: join(import.meta.dirname, '../src'), contents: `
  export { chatStream } from './phone-relay/chat-stream'
  export { useSending } from './client/lg/views/dialogue/sending'
` }, outfile, bundle: true, format: 'esm', platform: 'node', packages: 'external',
  plugins: [{ name: 'single-render', setup(b) {
    b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'hooks' }))
    b.onLoad({ filter: /.*/, namespace: 'hooks' }, () => ({ contents: `
      export const useCallback = fn => fn, useEffect = () => {}, useRef = current => ({ current }),
        useState = initial => [initial, () => {}]
    ` }))
  } }] })
const { chatStream, useSending } = await import(outfile)
const message = (seq, rpcId = 'm' + seq) => ({ seq, type: 'user/message',
  data: { id: 'm' + seq, source: { kind: 'user', rpcId }, content: [{ type: 'text', text: 'hello' }] } })
const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
const frames = async response => (await response.text()).split('\n').filter(Boolean).map(s => JSON.parse(s))
const types = async response => (await frames(response)).map(f => f.type)

function fixture(events = []) {
  const routes = {}, listeners = {}, signals = [], cancelled = [], removed = [], pages = []
  const session = { id: 'home', get seq() { return events.length }, eventAt: i => events[i] }
  const agent = { session, status: 'running', inbox: { nextTurn: [], nextStep: [] } }
  const fire = (name, ...args) => listeners[name]?.forEach(fn => fn(...args))
  const emit = event => fire('session/event', session, event)
  const services = {
    agents: new Map([[session.id, agent]]),
    sessionController: {
      async prompt({ requestId }, signal) {
        signals.push(signal)
        if (!events.length && !agent.inbox.nextTurn.length) emit(message(1, requestId))
        return { accepted: true }
      },
      cancel({ sessionId }) { cancelled.push(sessionId); emit(end); return { accepted: true } },
      async updateQueue(req) { removed.push(req) },
      async events({ beforeSeq }) {
        pages.push(beforeSeq)
        const rows = events.filter(e => beforeSeq == null || e.seq < beforeSeq)
        return { cursor: events.at(-1)?.seq, records: rows.slice(-2).map(event => ({ event })), hasMore: rows.length > 2 }
      },
    },
  }
  const model = { erased: new Map(), messageLinks: new Map() }
  let forgot
  chatStream({ ctx: { get: name => services[name], on(name, fn) {
    const set = listeners[name] ??= new Set()
    set.add(fn)
    return () => set.delete(fn)
  } }, model, sensitiveRefs: { isErased: () => false }, onForgot(fn) { forgot = fn },
  conversations: () => ({ app: { sessionId: session.id } }), body: req => req.json(),
  route(path, handlers) { routes[path.split('/').at(-1)] = handlers } })
  const post = (name, body, signal) => routes[name].POST(new Request('https://example.test', {
    method: 'POST', body: JSON.stringify(body), signal,
  }))
  return { agent, emit, signals, cancelled, removed, pages, services, model, forgot,
    discard: message => fire('agent/inbox/discarded', { agent, message }),
    send: (afterSeq, signal) => post('send', { text: 'hello', clientRequestId: 'phone', afterSeq }, signal),
    abort: key => post('abort', key ? { clientRequestId: key } : undefined),
    delta: text => fire('agent/assistant-stream', { agent, frame: { type: 'chunk', chunk: { type: 'text-delta', text } } }),
    history: async query => (await routes.history.GET(new Request('https://example.test/?limit=2&' + query))).json(),
  }
}

test('last disconnect and reader cancellation preserve generation and cursor replay', async () => {
  const f = fixture(), network = new AbortController()
  const first = await f.send(undefined, network.signal)
  f.delta('one')
  network.abort()
  assert.deepEqual(await types(first), ['ack', 'delta'])
  await (await f.send()).body.cancel()
  assert.equal(f.signals[0].aborted, false)
  assert.deepEqual(f.cancelled, [])
  f.delta('two')
  const resumed = await f.send(1)
  f.delta('three')
  f.emit(end)
  assert.deepEqual((await frames(resumed)).map(x => [x.seq, x.text]), [[2, 'two'], [3, 'three'], [4, undefined]])
  assert.deepEqual(await types(await f.send(3)), ['done'])
  assert.deepEqual(await types(await f.send(4)), [])
  assert.equal(f.signals.length, 1)
  await assert.rejects(f.send(-1))
})

test('only a matching active abort cancels DSH, even with synchronous turn/end', async () => {
  const f = fixture(), response = await f.send()
  assert.deepEqual(await f.abort('other'), { ok: true, cancelled: false, scoped: true })
  assert.deepEqual(await f.abort('phone'), { ok: true, cancelled: true })
  assert.equal(f.signals[0].aborted, true)
  assert.equal((await frames(response)).at(-1).code, 'request_cancelled')
  assert.equal((await f.abort('phone')).cancelled, false)
  assert.deepEqual(f.cancelled, ['home'])
  assert.equal((await f.abort()).cancelled, true)
  assert.equal(f.cancelled.length, 2)
})

test('stopping queued phone input removes only its item while PC is running', async () => {
  const f = fixture([message(0, 'pc')])
  f.agent.inbox.nextTurn.push(message(1, 'phone').data)
  const response = await f.send()
  f.delta('pc reply')
  assert.deepEqual(await f.abort('phone'), { ok: true, cancelled: false, scoped: true })
  assert.deepEqual(f.removed, [{ sessionId: 'home', itemId: 'm1', action: { kind: 'remove' } }])
  assert.deepEqual(f.cancelled, [])
  assert.equal(f.signals[0].aborted, true)
  assert.deepEqual(await types(response), ['ack', 'error'])
})

test('cold retries finish above the previous cursor without taking over a later turn', async () => {
  const f = fixture([message(0, 'phone'), end, message(2, 'pc')])
  assert.deepEqual((await frames(await f.send(9))).map(x => [x.type, x.seq]), [['ack', 10], ['done', 11]])
  assert.equal((await f.abort('phone')).cancelled, false)
  const pageOnly = fixture([message(0, 'phone'), { ...end, seq: 1 }])
  delete pageOnly.services.agents
  assert.deepEqual(await types(await pageOnly.send()), ['ack', 'done'])
})

test('cold retry attaches to a still-running phone turn', async () => {
  const f = fixture([{ type: 'turn/start' }, message(1, 'phone')])
  const response = await f.send()
  f.delta('continued')
  f.emit(end)
  assert.deepEqual(await types(response), ['ack', 'delta', 'done'])
})

test('a cold retry preserves the interrupted outcome even after a successful PC turn', async () => {
  const interrupted = { ...end, seq: 1, data: { reason: { kind: 'aborted' } } }
  for (const live of [true, false]) {
    const events = [message(0, 'phone'), interrupted]
    const f = fixture(events)
    if (live) events.push({ type: 'turn/start' }, message(3, 'pc'), end)
    else delete f.services.agents
    const result = await frames(await f.send(5))
    assert.deepEqual(result.map(frame => frame.seq), [6, 7])
    assert.equal(result[1].code, 'turn_interrupted')
    assert.deepEqual(f.cancelled, [])
  }
})

test('a phone request removed from the desktop queue settles without a user/message', async () => {
  const f = fixture([message(0, 'pc')])
  f.agent.inbox.nextTurn.push(message(1, 'phone').data)
  const response = await f.send()
  f.discard(f.agent.inbox.nextTurn.pop())
  assert.equal((await frames(response)).at(-1).code, 'request_cancelled')
  assert.deepEqual(f.cancelled, [])
})

test('latest stops at exactly limit and delta reports erasures before its cursor', async () => {
  const f = fixture([1, 2, 3, 4, 5, 6].map(n => message(n)))
  for (const query of ['', 'latest=1']) {
    const page = await f.history(query)
    assert.deepEqual(page.turns.map(t => t.sessionSeq), [5, 6])
    assert.equal(page.hasMore, true)
    assert.deepEqual(f.pages.splice(0), [undefined])
  }
  f.model.erased.set('m1', 1)
  f.forgot(['m1'])
  const delta = await f.history('sinceSeq=5')
  assert.deepEqual(delta.turns.map(t => t.sessionSeq), [6])
  assert.deepEqual(delta.retractedSeqs, [1])
  f.pages.length = 0
  assert.deepEqual((await f.history('sinceSeq=6')).retractedSeqs, [1])
  assert.equal(f.pages.length, 1)
  const older = await f.history('beforeSeq=3')
  assert.equal(older.turns[0].withdrawn, true)
  assert.deepEqual(older.retractedSeqs, [1])
})

test('blank PC submission waits for the preset check and tolerates offline failure', async t => {
  const calls = [], check = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', url => { calls.push(url); return check.promise })
  const session = { beginSubmission: () => ({ requestId: 'pc' }), prompt: () => calls.push('prompt') }
  const send = entries => useSending({}, { session }, false, entries).send('hello')
  send([])
  await tick()
  assert.deepEqual(calls, ['api/kin/chat'])
  check.reject(Error('offline'))
  await tick()
  send([message(1)])
  await tick()
  assert.deepEqual(calls, ['api/kin/chat', 'prompt', 'prompt'])
})

test('replay expires five minutes after completion, never during a long turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events = [], f = fixture(events)
  const first = await f.send()
  t.mock.timers.tick(600_000)
  const joined = await f.send()
  f.delta('answer')
  events.push(message(0, 'phone'), end)
  f.emit(end)
  assert.deepEqual(await frames(joined), await frames(first))
  t.mock.timers.tick(299_999)
  assert.deepEqual(await types(await f.send()), ['ack', 'delta', 'done'])
  assert.equal(f.signals.length, 1)
  t.mock.timers.tick(1)
  assert.deepEqual(await types(await f.send()), ['ack', 'done'])
  assert.equal(f.signals.length, 2)
})

test('missing history and no live event cannot leave a deduplicated stream open forever', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = fixture([message(0, 'pc')])
  delete f.services.agents
  const response = await f.send()
  await tick()
  t.mock.timers.tick(60_000)
  assert.deepEqual(await types(response), ['ack', 'done'])
  assert.deepEqual(f.cancelled, [])
})
