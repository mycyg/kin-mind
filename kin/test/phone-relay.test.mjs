import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'esbuild'

const root = realpathSync(mkdtempSync(join(import.meta.dirname, '.test-phone-')))
after(() => rmSync(root, { recursive: true, force: true }))
const outfile = join(root, 'host.mjs')
await build({ stdin: { resolveDir: join(import.meta.dirname, '../src'), loader: 'ts',
  contents: [
    ...['phone-relay/index', 'phone-relay/chat-stream', 'phone-relay/hot-screen', 'credential-store'].map(m => "export * from './" + m + ".ts'"),
    "export { registerLivingRoutes, recallMemories } from './index.ts'",
  ].join('\n') },
  outfile, bundle: true, format: 'esm', platform: 'node', packages: 'external' })

import { execFileSync } from 'node:child_process'
import { createServer, get } from 'node:https'
import tls from 'node:tls'
import { duplexPair } from 'node:stream'
import { syncBuiltinESMExports } from 'node:module'
import { X509Certificate, randomBytes } from 'node:crypto'
import { setImmediate as tick } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
const { CredentialStore, PhoneRelay, pinnedAgent, RelayDispatch, isRelayRouteAllowed,
  compileHotScreenBundle, HotScreenPublisher, chatStream, asTurn, registerLivingRoutes, recallMemories } = await import(outfile)

execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost',
  '-days', '1', '-keyout', 'test.key', '-out', 'test.crt'], { cwd: root, stdio: 'ignore' })
const cert = readFileSync(join(root, 'test.crt')), key = readFileSync(join(root, 'test.key'))
const pin = new X509Certificate(cert).fingerprint256

// Use a real local HTTPS server. A pair of byte streams replaces TCP when the sandbox forbids bind().
async function localServer(t, handler) {
  const server = createServer({ cert, key }, handler)
  const sockets = new Set()
  server.on('connection', socket => sockets.add(socket))
  t.after(() => {
    for (const s of sockets) s.destroy()
    server.close()
  })
  try {
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
    return { server, baseUrl: 'https://127.0.0.1:' + server.address().port }
  } catch (e) {
    if (e.code !== 'EPERM') throw e
    const connect = tls.connect
    const mock = t.mock.method(tls, 'connect', options => {
      const [socket, peer] = duplexPair()
      server.emit('connection', peer)
      return connect({ ...options, socket })
    })
    syncBuiltinESMExports()
    t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
    return { server, baseUrl: 'https://localhost' }
  }
}

test('pinned TLS accepts the leaf and rejects a wrong pin before Authorization', { timeout: 6000 }, async t => {
  const seen = []
  const { baseUrl } = await localServer(t, (req, res) => { seen.push(req.headers.authorization); res.end('ok') })
  const check = pin => new Promise((ok, fail) => {
    const agent = pinnedAgent(pin)
    t.after(() => agent.destroy())
    get(baseUrl, { agent, headers: { authorization: 'Bearer synthetic' } }, res => { res.resume(); res.on('end', ok) }).on('error', fail)
  })
  await assert.rejects(check('00'.repeat(32)), /pin mismatch/)
  assert.deepEqual(seen, [])
  await check(pin)
  assert.deepEqual(seen, ['Bearer synthetic'])
})

function hostFor(t) {
  const dir = mkdtempSync(join(root, 'case-'))
  const routes = {}, hooks = {}, records = [], forgotten = []
  const services = {
    sessionController: { events: async ({ beforeSeq }) => ({ cursor: records.at(-1)?.event.seq, hasMore: false, records: records.filter(r => beforeSeq == null || r.event.seq < beforeSeq) }) },
    kin: { linkMessage() {} },
  }
  const ctx = {
    get: name => name in services ? services[name] : ctx[name],
    on(name, cb) { hooks[name] = cb; return () => delete hooks[name] },
    get sessionController() { throw Error('cannot get property "sessionController" without inject') },
    get kin() { throw Error('cannot get property "kin" without inject') },
  }
  const host = { ctx, services, routes, hooks, records, forgotten, load: (_, fallback) => fallback, file: name => join(dir, name),
    dispatchRoute: async () => Response.json({}), route: (path, handlers) => { routes[path] = handlers },
    body: r => r.json(), conversations: () => ({ app: { sessionId: 'app-session' } }),
    onForgot: cb => forgotten.push(cb), model: { erased: new Map(), messageLinks: new Map() },
    sensitiveRefs: { isErased: () => false }, mind: { call: async () => ({ state: {} }) }, heartbeat: { beats: {} }, log() {} }
  return host
}

for (const poll of [false, true]) test(poll ? 'upgrade refusal falls back to poll/respond' : 'WSS multiplexes in-process requests',
  { timeout: 8000 }, async t => {
    const finished = Promise.withResolvers(), frames = []
    const frame = { type: 'req', id: 'request', method: 'GET', path: '/api/kin/home', query: 'page=3' }
    const events = []
    const pollPath = '/api/v1/relay/kin/poll?wait=25'
    let sent = false, upgradeCount = 0
    const capture = value => {
      frames.push(value)
      if (value.type === 'res_end') finished.resolve()
    }
    const { server, baseUrl } = await localServer(t, (req, res) => {
      if (req.headers.authorization !== 'Bearer synthetic') return res.writeHead(401).end()
      if (req.method === 'GET' && req.url === pollPath) {
        // Only the poll delivering this request counts. The next long poll stays open.
        if (sent) return
        sent = true
        events.push('poll')
        return res.end(JSON.stringify(frame))
      }
      if (req.method !== 'POST' || req.url !== '/api/v1/relay/kin/respond') return res.writeHead(404).end()
      let body = ''
      req.on('data', b => { body += b })
      req.on('end', () => {
        const value = JSON.parse(body)
        // The hello and background pushes also use /respond.
        if (value.id === frame.id && value.type === 'res_head') events.push('respond')
        res.end('{}')
        capture(value)
      })
    })
    const wss = new WebSocketServer({ noServer: true })
    server.on('upgrade', (req, socket, head) => {
      upgradeCount++
      events.push('upgrade')
      assert.equal(req.method, 'GET')
      assert.equal(req.headers.authorization, 'Bearer synthetic')
      assert.equal(req.url, '/api/v1/relay/kin')
      if (poll) {
        events.push('refused-405')
        return socket.end('HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n')
      }
      wss.handleUpgrade(req, socket, head, ws => {
        ws.on('message', data => {
          const value = JSON.parse(data.toString())
          capture(value)
          if (value.type === 'hello') ws.send(JSON.stringify({ type: 'ping' }))
          if (value.type === 'pong') ws.send(JSON.stringify(frame))
        })
      })
    })
    if (poll) {
      const agent = pinnedAgent(pin)
      t.after(() => agent.destroy())
      const status = (headers, path = pollPath) => new Promise((resolve, reject) => {
        get(baseUrl + path, { agent, headers }, res => {
          res.resume()
          resolve(res.statusCode)
        }).on('error', reject)
      })
      assert.equal(await status({}), 401)
      assert.equal(await status({ authorization: 'Bearer wrong' }), 401)
      const valid = { authorization: 'Bearer synthetic' }
      assert.equal(await status(valid, '/api/v1/relay/kin/respond'), 404)
      assert.equal(await status(valid, '/other/poll?wait=25'), 404)
    }
    const host = hostFor(t), secrets = new Map()
    host.dispatchRoute = async req => Response.json({ query: new URL(req.url).search })
    const relay = new PhoneRelay(host, new CredentialStore(host.ctx, secrets))
    t.after(() => { relay.stop(); wss.close() })
    await relay.configure({ baseUrl, enabled: true, token: 'synthetic', tlsPinSha256: pin })
    assert.equal(existsSync(host.file('phone-relay.json')), true)
    assert.doesNotMatch(readFileSync(host.file('phone-relay.json'), 'utf8'), /synthetic/)
    await finished.promise
    assert.equal(relay.status().state, poll ? 'poll' : 'wss')
    assert.equal(upgradeCount, 1)
    assert.deepEqual(events, poll ? ['upgrade', 'refused-405', 'poll', 'respond'] : ['upgrade'])
    assert.equal(frames[0].type, 'hello')
    assert.equal(frames[0].protocol, 1)
    assert.deepEqual(frames.filter(f => f.id === 'request').map(f => f.type), ['res_head', 'res_chunk', 'res_end'])
    assert.equal(frames.find(f => f.type === 'res_chunk').data, '{"query":"?page=3"}')
  })

test('route filtering, binary voice input and cancel propagate before a pending handler returns', async () => {
  const sent = [], controller = Promise.withResolvers()
  const relay = new RelayDispatch({ async dispatchRoute(request) {
    controller.resolve(request)
    await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }))
    return new Response('late')
  } }, async frame => sent.push(frame))
  for (const path of ['fs/pick', 'fs/reveal', 'wechat-archive/config', 'mcp-bridges', 'phone-relay/config', 'work/../fs/pick']) {
    await relay.receive({ type: 'req', method: 'POST', path: '/api/kin/' + path, id: path })
    assert.equal(sent.find(f => f.id === path && f.type === 'res_head').status, 403)
  }
  assert.equal(isRelayRouteAllowed('GET', '/api/kin/work/room'), true)
  const id = crypto.randomUUID()
  const active = relay.receive({ type: 'req', id, method: 'POST', path: '/api/kin/hear', stream: true })
  const request = await controller.promise
  await relay.receiveBinary(Buffer.concat([Buffer.from([1]), Buffer.from(id.replaceAll('-', ''), 'hex'), Buffer.alloc(4), Buffer.from('audio')]))
  await relay.receive({ type: 'req_end', id })
  assert.equal(await request.text(), 'audio')
  await relay.receive({ type: 'cancel', id })
  assert.ok(request.signal.aborted)
  await active
  assert.ok(!sent.some(f => f.id === id))
})

test('bridge subpaths use the same allowlist before URL parsing', () => {
  for (const path of ['home', 'day-timeline', 'chat/ephemeral', 'scene/plate/summer-1/A.webp']) {
    assert.ok(isRelayRouteAllowed('GET', path), path)
    assert.ok(isRelayRouteAllowed('GET', '/api/kin/' + path))
  }
  for (const path of ['fs/pick', 'mcp-bridges', '/home', '//home', 'work//room', 'work/../home',
    'work/%2e%2e/home', 'work/room\n', 'work/\0room', 'work/room?x', 'chat/evil.webp']) {
    assert.equal(isRelayRouteAllowed('POST', path), false, path)
  }
})

test('bridge POST without inline body accepts binary and poll chunks and preserves the wire UUID', async () => {
  for (const compact of [true, false]) {
    const id = compact ? crypto.randomUUID().replaceAll('-', '') : crypto.randomUUID()
    const raw = Buffer.from(id.replaceAll('-', ''), 'hex')
    const sent = []
    const relay = new RelayDispatch({ async dispatchRoute(request) {
      assert.equal(new URL(request.url).pathname, '/api/kin/chat/ephemeral')
      return new Response(Buffer.from(await request.text()))
    } }, async frame => sent.push(frame))
    const active = relay.receive({ type: 'req', id, method: 'POST', path: 'chat/ephemeral' })
    await relay.receiveBinary(Buffer.concat([Buffer.from([1]), raw, Buffer.alloc(4), Buffer.from('one')]))
    await relay.receive({ type: 'req_chunk', id, data_b64: Buffer.from('two').toString('base64') })
    await relay.receive({ type: 'req_chunk', id, data: Buffer.from('three').toString('base64') })
    await relay.receive({ type: 'req_end', id })
    await active
    assert.equal(sent[0].status, 200)
    assert.deepEqual(sent[1], Buffer.concat([Buffer.from([2]), raw, Buffer.alloc(4), Buffer.from('onetwothree')]))
    assert.deepEqual(sent[2], { type: 'res_end', id, ok: true })
  }
})

const message = (seq, text = 'text') => ({ event: { seq, time: 42, type: 'user/message',
  data: { id: 'msg-' + seq, source: { kind: 'user', rpcId: 'key' + seq }, content: [{ type: 'text', text }] } } })
test('chat replay joins the same turn and uses forward and backward session cursors', async t => {
  const host = hostFor(t)
  let sends = 0, cancels = 0
  host.services.sessionController.prompt = async ({ requestId, sessionId }) => {
    sends++
    await tick()
    const session = { id: sessionId }
    const emit = (type, data) => host.hooks['session/event'](session, { type, data })
    emit('user/message', { source: { kind: 'user', rpcId: requestId } })
    emit('tool/call', { name: 'sample' })
    host.hooks['agent/assistant-stream']({ agent: { session }, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'reply' } } })
    emit('turn/end', { reason: { kind: 'completed' } })
    return { accepted: true }
  }
  host.services.sessionController.cancel = () => { cancels++; return { accepted: true } }
  chatStream(host)
  const send = () => host.routes['/api/kin/app/chat/send'].POST(new Request('https://example.test', {
    method: 'POST', body: JSON.stringify({ text: 'hello', clientRequestId: 'request-key' }) })).then(r => r.text())
  const [a, b] = await Promise.all([send(), send()])
  assert.equal(a, b)
  assert.equal(await send(), a)
  assert.equal(sends, 1)
  assert.deepEqual(a.trim().split('\n').map(l => JSON.parse(l).type), ['ack', 'tool', 'delta', 'done'])
  await host.routes['/api/kin/app/chat/abort'].POST()
  assert.equal(cancels, 1)
  for (let i = 0; i < 7; i++) host.records.push(message(i))
  const history = async query => (await host.routes['/api/kin/app/chat/history'].GET(new Request('https://example.test/?limit=2&' + query))).json()
  assert.deepEqual((await history('beforeSeq=5')).turns.map(t => t.sessionSeq), [3, 4])
  assert.deepEqual((await history('sinceSeq=2')).turns.map(t => t.sessionSeq), [3, 4])
  assert.equal((await history('sinceSeq=4')).hasMore, false)
  assert.equal((await history('')).newestSeq, 6)
})

test('disconnecting duplicate readers keeps the active turn running until explicit scoped abort', async t => {
  const host = hostFor(t), cancelled = []
  host.services.sessionController.prompt = async ({ requestId, sessionId }) => {
    host.hooks['session/event']({ id: sessionId }, { type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } })
    return { accepted: true }
  }
  host.services.sessionController.cancel = ({ sessionId }) => { cancelled.push(sessionId); return { accepted: true } }
  chatStream(host)
  const send = signal => host.routes['/api/kin/app/chat/send'].POST(new Request('https://example.test', {
    method: 'POST', signal, body: JSON.stringify({ text: 'test', clientRequestId: 'pending' }) }))
  const a = new AbortController(), b = new AbortController()
  await send(a.signal)
  await send(b.signal)
  a.abort()
  assert.deepEqual(cancelled, [])
  b.abort()
  assert.deepEqual(cancelled, [])
  await host.routes['/api/kin/app/chat/abort'].POST(new Request('https://example.test', {
    method: 'POST', body: JSON.stringify({ clientRequestId: 'pending' }) }))
  assert.deepEqual(cancelled, ['app-session'])
})

test('hot screen is bounded even for incompressible turns and never resolves private data', async t => {
  const host = hostFor(t)
  host.ctx.kinAmbient = { snapshot: () => ({ location: { city: '测试城', poi: '@kin-ref:unresolved' } }) }
  for (let i = 0; i < 45; i++) host.records.push(message(i, randomBytes(5500).toString('base64')))
  host.dispatchRoute = async req => {
    if (req.url.includes('/work?')) return Response.json({ work: [
      { id: 'private', tainted: 'wechat-sensitive', label: 'SECRET', state: 'running', asks: [{ question: 'SECRET' }], files: ['SECRET'] },
      { id: 'normal', label: 'public', state: 'running', asks: [{ askId: 'q', kind: 'question' }] },
      { id: 'other', state: 'running', waiting: [{ id: 'a', tool: 'read' }] },
    ] })
    assert.doesNotMatch(req.url, /id=private/)
    return Response.json({ events: [{ message: '@kin-ref:hidden' }] })
  }
  const result = await compileHotScreenBundle(host)
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 128 * 1024)
  assert.equal(result.sessionId, 'app-session')
  assert.equal(result.ambient.location.city, '测试城')
  assert.ok(result.truncatedSections.includes('dialogueTail'))
  assert.doesNotMatch(JSON.stringify(result), /SECRET|@kin-ref:/)
  assert.deepEqual(result.studioActive[0], {
    id: 'private', generation: 1, tainted: true, state: 'running', needsApproval: true, pendingApprovalCount: 1,
  })
  assert.equal(result.studioActive[1].asks[0].id, 'q')
  assert.equal(result.studioActive[2].asks[0].toolName, 'read')
  const pushes = []
  await new HotScreenPublisher(host, async f => pushes.push(f)).alert('approval', 'private', true, 'SECRET')
  assert.deepEqual(pushes.map(f => [f.kind, f.targetId, f.tainted]), [['approval', 'private', true]])
  assert.doesNotMatch(JSON.stringify(pushes), /SECRET/)
})

test('new weather warnings publish a single alert using the ambient headline', async t => {
  const host = hostFor(t), logs = [], frames = []
  host.log = (...args) => logs.push(args)
  host.ctx.kinAmbient = { snapshot: () => ({ warnings: [{ id: 'w', headline: '大风预警' }] }) }
  const publisher = new HotScreenPublisher(host, async frame => { frames.push(frame) })
  await publisher.publish()
  assert.deepEqual(frames.map(f => f.type), ['hot_screen_push', 'alert_push'])
  await publisher.publish()
  assert.deepEqual(logs, [])
  const screens = frames.filter(f => f.type === 'hot_screen_push')
  const alerts = frames.filter(f => f.type === 'alert_push')
  assert.equal(screens.length, 1)
  assert.equal(screens[0].ambient.warnings[0].id, 'w')
  assert.equal(alerts.length, 1)
  assert.deepEqual(alerts.map(a => [a.kind, a.titleHint]), [['weather_warn', '大风预警']])
})

test('weather warnings dedupe city/district overlap, coalesce into one alert, and survive reconnects and restarts', async t => {
  const host = hostFor(t), frames = []
  const store = new Map()
  host.load = (name, fallback) => store.has(name) ? store.get(name) : fallback
  host.save = (name, value) => { store.set(name, value) }
  const expireTime = new Date(Date.now() + 6 * 3_600_000).toISOString()
  const warnings = [
    { id: 'w1', typeName: '寒潮', levelLabel: '蓝色', headline: '示例市发布中心城区寒潮蓝色预警', expireTime },
    { id: 'w2', typeName: '寒潮', levelLabel: '蓝色', headline: '示例市发布全市寒潮蓝色预警', expireTime },
    { id: 'w3', typeName: '大风', levelLabel: '蓝色', headline: '示例市发布中心城区大风蓝色预警', expireTime },
    { id: 'w4', typeName: '大风', levelLabel: '蓝色', headline: '示例市发布全市大风蓝色预警', expireTime },
  ]
  host.ctx.kinAmbient = { snapshot: () => ({ warnings }) }
  const first = new HotScreenPublisher(host, async frame => { frames.push(frame) })
  await first.publish()
  // Simulate WS reconnect / host restart creating a brand-new HotScreenPublisher against persisted state.
  const second = new HotScreenPublisher(host, async frame => { frames.push(frame) })
  await second.publish()
  // Simulate transient empty warnings followed by the same warnings returning.
  host.ctx.kinAmbient = { snapshot: () => ({ warnings: [] }) }
  await second.publish()
  host.ctx.kinAmbient = { snapshot: () => ({ warnings }) }
  await second.publish()
  const alerts = frames.filter(f => f.type === 'alert_push')
  assert.equal(alerts.length, 1)
  assert.deepEqual([alerts[0].kind, alerts[0].titleHint], ['weather_warn', '寒潮蓝色预警、大风蓝色预警'])
})

test('W1.4 chat stream omits empty text on normal done, preserves turnId/seq, and enriches asTurn metadata', async t => {
  const host = hostFor(t)
  host.services.sessionController.prompt = async ({ requestId, sessionId }) => {
    await tick()
    const session = { id: sessionId }
    const emit = (type, data) => host.hooks['session/event'](session, { type, data })
    emit('user/message', { source: { kind: 'user', rpcId: requestId } })
    emit('tool/call', { name: 'kin_recall' })
    host.hooks['agent/assistant-stream']({ agent: { session }, frame: { type: 'chunk', chunk: { type: 'text-delta', text: '第一段' } } })
    host.hooks['agent/assistant-stream']({ agent: { session }, frame: { type: 'chunk', chunk: { type: 'text-delta', text: '第二段' } } })
    emit('turn/end', { reason: { kind: 'completed' } })
    return { accepted: true }
  }
  chatStream(host)
  const raw = await host.routes['/api/kin/app/chat/send'].POST(new Request('https://example.test', {
    method: 'POST', body: JSON.stringify({ text: '你好', clientRequestId: 'turn-w14' }),
  })).then(r => r.text())
  const frames = raw.trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(frames.map(f => [f.type, f.seq, f.turnId]), [
    ['ack', 0, 'turn-w14'],
    ['tool', 1, 'turn-w14'],
    ['delta', 2, 'turn-w14'],
    ['delta', 3, 'turn-w14'],
    ['done', 4, 'turn-w14'],
  ])
  const doneFrame = frames.at(-1)
  assert.equal('text' in doneFrame, false, 'normal done frame must omit empty text')
  assert.equal('text' in frames[0], false, 'ack frame must omit empty text')
  assert.equal(frames[2].text + frames[3].text, '第一段第二段')

  // Interrupted turn emits error frame with string text/error/code.
  host.services.sessionController.prompt = async ({ requestId, sessionId }) => {
    await tick()
    const session = { id: sessionId }
    host.hooks['session/event'](session, { type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } })
    host.hooks['session/event'](session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } })
    return { accepted: true }
  }
  const errRaw = await host.routes['/api/kin/app/chat/send'].POST(new Request('https://example.test', {
    method: 'POST', body: JSON.stringify({ text: '中断', clientRequestId: 'turn-err' }),
  })).then(r => r.text())
  const errFrame = errRaw.trim().split('\n').map(l => JSON.parse(l)).at(-1)
  assert.equal(errFrame.type, 'error')
  assert.equal(errFrame.turnId, 'turn-err')
  assert.equal(typeof errFrame.error, 'string')
  assert.equal(errFrame.code, 'turn_interrupted')

  // asTurn / chatHistory enriches sessionId, kind, original blockIndex on text blocks, and sanitized tools.
  host.records.push(
    { event: { seq: 1, time: 100, type: 'user/message', data: { id: 'u1', source: { kind: 'user', rpcId: 'c1' }, content: [{ type: 'text', text: '看看温室' }] } } },
    { event: { seq: 2, time: 101, type: 'assistant/message', data: { turn: 1, step: 0, message: { id: 'a-tool', role: 'assistant', content: [
      { type: 'tool-call', id: 'tc1', name: 'kin_recall', arguments: '{"query":"温室","ref":"@kin-ref:secret123"}' },
    ] } } } },
    { event: { seq: 3, time: 102, type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'a1', role: 'assistant', content: [
      { type: 'reasoning', text: '先查一下' },
      { type: 'tool-call', id: 'tc2', name: 'read_sensor', arguments: '{"room":"greenhouse"}' },
      { type: 'text', text: '温室现在 22℃' },
      { type: 'text', text: '湿度正常' },
    ] } } } },
    { event: { seq: 4, time: 103, type: 'user/message', data: { id: 'ks1', source: { kind: 'kin-said', text: '晚安' }, content: [] } } },
    { event: { seq: 5, time: 104, type: 'user/message', data: { id: 'kc1', source: { kind: 'kin-channel', channel: 'wechat' }, content: [{ type: 'text', text: '微信发来的' }] } } },
  )
  const history = await (await host.routes['/api/kin/app/chat/history'].GET(new Request('https://example.test/?limit=10'))).json()
  assert.equal(history.sessionId, 'app-session')
  assert.deepEqual(history.turns.map(turn => [turn.sessionSeq, turn.kind, turn.role, turn.sessionId]), [
    [1, 'user', 'user', 'app-session'],
    [3, 'assistant', 'assistant', 'app-session'],
    [4, 'kin-said', 'assistant', 'app-session'],
    [5, 'user', 'user', 'app-session'],
  ])
  const assistantTurn = history.turns[1]
  assert.deepEqual(assistantTurn.blocks, [
    { blockIndex: 2, type: 'text', text: '温室现在 22℃' },
    { blockIndex: 3, type: 'text', text: '湿度正常' },
  ])
  assert.ok(assistantTurn.toolSummary)
  assert.deepEqual(assistantTurn.tools.map(t => [t.id, t.status]), [['tc1', 'running'], ['tc2', 'running']])
  assert.deepEqual(assistantTurn.tools, [
    { id: 'tc1', name: 'kin_recall', status: 'running', summary: '正在回想以前的事', detail: '温室', arguments: '{"query":"温室","ref":"（内容已撤回）"}' },
    { id: 'tc2', name: 'read_sensor', status: 'running', summary: '正在看文件', detail: '{"room":"greenhouse"}', arguments: '{"room":"greenhouse"}' },
  ])
  assert.deepEqual(history.turns[2].blocks, [], 'kin-said must not forge blockIndex')
  assert.equal(asTurn(host, host.records[0].event, 'app-session').kind, 'user')
  const split = asTurn(host, { type: 'assistant/message', seq: 6, data: { message: {
    id: 'a-split', role: 'assistant', content: [
      { type: 'text', text: '开始<think>hidden' }, { type: 'text', text: 'hidden too</think>结束' },
    ],
  } } })
  assert.deepEqual(split.blocks.map(b => b.text), ['开始', '结束'])
  assert.doesNotMatch(JSON.stringify(split), /hidden/)
})

test('W1.5 hot screen enforces 128 KiB UTF-8 parity (incl. exact boundary, repetitive & CJK), records truncatedSections, and redacts private/period data', async t => {
  const maxBytes = 128 * 1024

  // 1) Highly compressible repetitive text (gzip << 1 KiB, UTF-8 JSON > 180 KiB) MUST be trimmed to <= 128 KiB UTF-8.
  const repHost = hostFor(t)
  for (let i = 0; i < 30; i++) repHost.records.push(message(i, 'A'.repeat(6500)))
  const repBundle = await compileHotScreenBundle(repHost, 100)
  assert.ok(Buffer.byteLength(JSON.stringify(repBundle), 'utf8') <= maxBytes)
  assert.ok(repBundle.truncatedSections.includes('dialogueTail'))

  // 2) Exact UTF-8 byte boundary (131071, 131072, 131073) using multi-byte CJK + ASCII calibration.
  async function bundleWithPayloadBytes(targetBytes) {
    const h = hostFor(t)
    const kinSaid = text => ({ event: { seq: 1, time: 42, type: 'user/message', data: { id: 'ks-pad', source: { kind: 'kin-said', text }, content: [] } } })
    h.records.push(kinSaid('基准'))
    const base = await compileHotScreenBundle(h, 200)
    const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8')
    const delta = targetBytes - baseBytes
    assert.ok(delta > 0)
    // Add multi-byte Chinese characters (3 UTF-8 bytes each) + ASCII padding to hit the exact target byte length.
    const cjkCount = Math.floor(delta / 6)
    const rem = delta - cjkCount * 3
    h.records[0] = kinSaid('基准' + '中'.repeat(cjkCount) + 'a'.repeat(rem))
    return compileHotScreenBundle(h, 200)
  }
  const b131071 = await bundleWithPayloadBytes(131071)
  assert.equal(Buffer.byteLength(JSON.stringify(b131071), 'utf8'), 131071)
  assert.deepEqual(b131071.truncatedSections, [])

  const b131072 = await bundleWithPayloadBytes(131072)
  assert.equal(Buffer.byteLength(JSON.stringify(b131072), 'utf8'), 131072)
  assert.deepEqual(b131072.truncatedSections, [])

  const b131073 = await bundleWithPayloadBytes(131073)
  assert.ok(Buffer.byteLength(JSON.stringify(b131073), 'utf8') <= 131072)
  assert.deepEqual(b131073.truncatedSections, ['dialogueTail'])

  // 3) Tainted studio tasks preserve safe status fields and calendar7d propagates cycle fields while redacting period titles & kin_cycle directives.
  const privHost = hostFor(t)
  privHost.ctx.kinCalendar = {
    items: async () => [
      {
        id: 'cyc-period', kind: 'cycle', title: '小日子隐私名', at: '2027-01-09',
        cycleId: 'cyc_p1', cycleState: 'predicted', purpose: 'period', predictedFor: '2027-01-09', noteCode: 'predicted',
      },
      {
        id: 'rem-period', kind: 'reminder',
        title: '周期预告：小日子隐私名预计 2027-01-09 前后；实际日期确认后用 kin_cycle(action="log", id="cyc_p1", date="YYYY-MM-DD") 校准下轮',
        at: '2027-01-07T09:30:00Z', cycleId: 'cyc_p1', purpose: 'period', predictedFor: '2027-01-09', noteCode: 'advance',
      },
      {
        id: 'rem-other', kind: 'reminder',
        title: '周期预告：滤芯更换预计 2027-01-10 前后；实际日期确认后用 kin_cycle(action="log", id="cyc_o1", date="YYYY-MM-DD") 校准下轮',
        at: '2027-01-08T09:30:00Z', cycleId: 'cyc_o1', purpose: 'other', predictedFor: '2027-01-10', noteCode: 'advance',
      },
      { id: 'legacy', kind: 'reminder', cycleId: 'old', title: '例假预计日期', at: '2027-01-09' },
    ],
  }
  privHost.dispatchRoute = async req => {
    if (req.url.includes('/work?')) return Response.json({ work: [
      { id: 't-priv', tainted: true, label: 'TOP_SECRET_TITLE', state: 'running', generation: 4, pendingApprovalCount: 2, asks: [{ id: 'a1' }, { id: 'a2' }] },
    ] })
    assert.doesNotMatch(req.url, /id=t-priv/)
    return Response.json({ events: [] })
  }
  const privBundle = await compileHotScreenBundle(privHost, 300)
  const serialized = JSON.stringify(privBundle)
  assert.doesNotMatch(serialized, /TOP_SECRET_TITLE|小日子隐私名|例假预计日期|kin_cycle/)
  assert.deepEqual(privBundle.studioActive, [
    { id: 't-priv', generation: 4, tainted: true, state: 'running', needsApproval: true, pendingApprovalCount: 2 },
  ])
  assert.deepEqual(privBundle.studioRoomTails, {})
  assert.deepEqual(privBundle.calendar7d, [
    { id: 'cyc-period', kind: 'cycle', title: '周期事项', at: '2027-01-09', cycleState: 'predicted', cycleId: 'cyc_p1', purpose: 'period', predictedFor: '2027-01-09', noteCode: 'predicted' },
    { id: 'rem-period', kind: 'reminder', title: '周期提醒', at: '2027-01-07T09:30:00Z', cycleId: 'cyc_p1', purpose: 'period', predictedFor: '2027-01-09', noteCode: 'advance' },
    { id: 'rem-other', kind: 'reminder', title: '周期预告：滤芯更换预计 2027-01-10 前后', at: '2027-01-08T09:30:00Z', cycleId: 'cyc_o1', purpose: 'other', predictedFor: '2027-01-10', noteCode: 'advance' },
    { id: 'legacy', kind: 'reminder', cycleId: 'old', title: '周期提醒', at: '2027-01-09' },
  ])
})

test('W1.8 relay preserves HTTP status codes (403/413/409) with unified {error, code, retryable} envelope and separates host/phone tokens', async t => {
  // 1) Disallowed route (403) and inline body > max (413) emit string error + code (never numeric error).
  const sent = []
  const dispatch = new RelayDispatch({
    async dispatchRoute(request) {
      if (new URL(request.url).pathname === '/api/kin/media') return new Response('missing', { status: 404 })
      if (new URL(request.url).pathname === '/api/kin/desires/archive') {
        return Response.json({ error: '有计划未结束', holding: { d1: ['plan'] } }, { status: 409 })
      }
      if (new URL(request.url).pathname === '/api/kin/correct') {
        return Response.json({ error: 400 }, { status: 400 })
      }
      await request.text()
      return Response.json({ ok: true })
    },
  }, async frame => sent.push(frame))

  await dispatch.receive({ type: 'req', id: 'r-403', method: 'POST', path: '/api/kin/phone-relay/config' })
  const head403 = sent.find(f => f.id === 'r-403' && f.type === 'res_head')
  const body403 = JSON.parse(sent.find(f => f.id === 'r-403' && f.type === 'res_chunk').data)
  assert.equal(head403.status, 403)
  assert.equal(typeof body403.error, 'string')
  assert.equal(body403.code, 'route_not_allowed')
  assert.equal(body403.retryable, false)

  await dispatch.receive({ type: 'req', id: 'r-413-inline', method: 'POST', path: '/api/kin/recall', body: { query: 'x'.repeat(130 * 1024) } })
  const head413 = sent.find(f => f.id === 'r-413-inline' && f.type === 'res_head')
  const body413 = JSON.parse(sent.find(f => f.id === 'r-413-inline' && f.type === 'res_chunk').data)
  assert.equal(head413.status, 413)
  assert.equal(typeof body413.error, 'string')
  assert.equal(body413.code, 'payload_too_large')
  assert.equal(body413.retryable, false)

  // 2) Streaming chunk overflow preserves HTTP 413 via res_head + res_chunk + res_end (not bare res_err -> 502).
  const streamReq = dispatch.receive({ type: 'req', id: 'r-413-stream', method: 'POST', path: '/api/kin/recall', stream: true })
  await dispatch.receive({ type: 'req_chunk', id: 'r-413-stream', data: Buffer.alloc(130 * 1024, 97) })
  await streamReq
  const streamFrames = sent.filter(f => f.id === 'r-413-stream')
  assert.deepEqual(streamFrames.map(f => f.type), ['res_head', 'res_chunk', 'res_end'])
  assert.equal(streamFrames[0].status, 413)
  assert.deepEqual(JSON.parse(streamFrames[1].data), { error: '上传内容过大', code: 'payload_too_large', retryable: false })

  // 3) Upstream non-OK JSON responses preserve status & extra fields while normalizing string error + code.
  await dispatch.receive({ type: 'req', id: 'r-409', method: 'POST', path: '/api/kin/desires/archive', body: {} })
  const body409 = JSON.parse(sent.find(f => f.id === 'r-409' && f.type === 'res_chunk').data)
  assert.equal(sent.find(f => f.id === 'r-409' && f.type === 'res_head').status, 409)
  assert.deepEqual(body409, { error: '有计划未结束', code: 'conflict', retryable: false, holding: { d1: ['plan'] } })

  await dispatch.receive({ type: 'req', id: 'r-400', method: 'POST', path: '/api/kin/correct', body: {} })
  const body400 = JSON.parse(sent.find(f => f.id === 'r-400' && f.type === 'res_chunk').data)
  assert.equal(typeof body400.error, 'string')
  assert.equal(body400.code, 'bad_request')
  await dispatch.receive({ type: 'req', id: 'r-404', method: 'GET', path: '/api/kin/media' })
  const plain = sent.filter(f => f.id === 'r-404')
  assert.match(plain[0].headers['content-type'], /^application\/json/)
  assert.deepEqual(JSON.parse(plain[1].data), { error: 'missing', code: 'not_found', retryable: false })

  // 4) PhoneRelay config never leaks plaintext tokens, rejects reusing BRIDGE_PHONE_TOKEN, and blocks silent token reuse across origins.
  const prevPhoneEnv = process.env.BRIDGE_PHONE_TOKEN
  const prevKinEnv = process.env.BRIDGE_KIN_TOKEN
  t.after(() => {
    if (prevPhoneEnv === undefined) delete process.env.BRIDGE_PHONE_TOKEN
    else process.env.BRIDGE_PHONE_TOKEN = prevPhoneEnv
    if (prevKinEnv === undefined) delete process.env.BRIDGE_KIN_TOKEN
    else process.env.BRIDGE_KIN_TOKEN = prevKinEnv
  })
  delete process.env.BRIDGE_KIN_TOKEN
  process.env.BRIDGE_PHONE_TOKEN = 'synthetic-phone-token-24chars-only'

  const host = hostFor(t), secrets = new Map()
  const relay = new PhoneRelay(host, new CredentialStore(host.ctx, secrets))
  t.after(() => relay.stop())
  // Having only BRIDGE_PHONE_TOKEN in env must NOT report hasToken=true for host relay.
  assert.deepEqual(relay.view(), { enabled: false, baseUrl: '', tlsPinSha256: '', hasToken: false })
  await assert.rejects(
    relay.configure({ enabled: false, baseUrl: 'https://one.invalid/', tlsPinSha256: pin, token: process.env.BRIDGE_PHONE_TOKEN }),
    /不能与手机端凭据相同/,
  )
  const savedView = await relay.configure({ enabled: false, baseUrl: 'https://one.invalid/', tlsPinSha256: pin, token: 'synthetic-kin-host-token-24chars' })
  assert.deepEqual(savedView, { enabled: false, baseUrl: 'https://one.invalid/', tlsPinSha256: pin, hasToken: true })
  assert.doesNotMatch(JSON.stringify(savedView), /synthetic-kin-host-token|tokenRef|pairing|BRIDGE_PHONE_TOKEN/)
  // Changing origin while enabled without supplying a new host token must be rejected.
  await assert.rejects(
    relay.configure({ enabled: true, baseUrl: 'https://two.invalid/', tlsPinSha256: pin }),
    /重新输入主机连接凭据/,
  )

  // 5) HTTP 401 auth rejection on upgrade stops infinite reconnect and enters configuration-error.
  process.env.BRIDGE_KIN_TOKEN = 'synthetic-env-token-for-first-host'
  const moved = await relay.configure({ enabled: false, baseUrl: 'https://two.invalid/', tlsPinSha256: pin })
  assert.equal(moved.hasToken, false)
  await assert.rejects(relay.configure({ enabled: true, baseUrl: moved.baseUrl, tlsPinSha256: pin }), /重新输入主机连接凭据/)
  let upgradeAttempts = 0
  const rejected = Promise.withResolvers()
  const authHost = hostFor(t), authSecrets = new Map()
  const authRelay = new PhoneRelay(authHost, new CredentialStore(authHost.ctx, authSecrets))
  t.after(() => authRelay.stop())
  const { server: authServer, baseUrl: wsAuthUrl } = await localServer(t, (_req, res) => res.writeHead(401).end())
  authServer.on('upgrade', (_req, socket) => {
    upgradeAttempts++
    socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')
    rejected.resolve()
  })
  await authRelay.configure({ enabled: true, baseUrl: wsAuthUrl, tlsPinSha256: pin, token: 'synthetic-bad-token-24chars' })
  await rejected.promise
  for (let i = 0; i < 40 && authRelay.status().state !== 'configuration-error'; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  assert.equal(authRelay.status().state, 'configuration-error')
  assert.equal(upgradeAttempts, 1)
})

test('W1.3 owner-state parses structured {format:"json"} phone signals, logs distinct failures, exposes overriddenUntil, day-timeline cycle fields, and empty recall', async t => {
  const host = hostFor(t)
  const logs = []
  host.log = msg => logs.push(msg)
  const toolCalls = []
  let statusReply = {
    ok: true,
    text: JSON.stringify({
      telemetry_age_sec: 45,
      captured_at: '2026-12-30T10:00:00Z',
      received_at: '2026-12-30T10:00:01Z',
      status: { device: { battery_pct: 78, charging: false, screen_on: true, locked: false, dnd_active: false } },
      live_hr: { bpm: 71, age_sec: 20 },
    }),
  }
  let usageReply = {
    ok: true,
    text: JSON.stringify({
      telemetry_age_sec: 45,
      captured_at: '2026-12-30T10:00:00Z',
      usage: {
        date: '2026-12-30',
        usage_permission_granted: true,
        total_screen_time_min: 140,
        unlock_count_today: 28,
        late_night_minutes: 15,
        top_apps_today: [{ label: 'Notes', minutes: 40, category: 'work' }],
        recent_2h: [{ label: 'Notes', minutes: 20, last_used_at: '2026-12-30T09:50:00Z' }],
      },
    }),
  }
  host.ctx.kinMcpBridges = {
    statuses: () => [{ connected: true, id: 'phone-bridge', toolNames: ['phone_status', 'phone_usage'] }],
    callReadOnlyTool: async (bridgeId, toolName, args) => {
      toolCalls.push({ bridgeId, toolName, args })
      return toolName === 'phone_status' ? statusReply : usageReply
    },
  }
  host.ctx.kinCalendar = {
    items: async () => [{
      id: 'cyc-1', kind: 'cycle', title: '周期事项', at: '2030-01-01',
      cycleId: 'c1', purpose: 'period', predictedFor: '2030-01-01', noteCode: 'predicted',
    }],
  }
  const mindCalls = []
  let optedOut = false
  host.mind.call = async (action, args) => {
    mindCalls.push([action, args])
    if (action === 'owner-state') {
      if (args.action === 'opt-out-today') optedOut = args.enabled
      if (optedOut) {
        return {
          date: '2030-01-01', status: 'opted-out', doNotReadToday: true, updatedAt: '2030-01-01T10:00:00.000Z',
          axes: { energy: { value: null, band: null, confidence: 'none', baselineDelta: null, overriddenByOwner: false, signals: [] } },
        }
      }
      if (args.action === 'correct') {
        return {
          date: '2030-01-01', status: 'ready', doNotReadToday: false, updatedAt: '2030-01-01T10:00:00.000Z',
          axes: {
            energy: { value: 25, band: 'low', confidence: 'high', baselineDelta: null, overriddenByOwner: true, signals: [] },
            company: { value: 60, band: 'steady', confidence: 'medium', baselineDelta: null, overriddenByOwner: false, signals: [] },
          },
        }
      }
      return {
        date: '2030-01-01', status: 'ready', doNotReadToday: false, updatedAt: '2030-01-01T10:05:00.000Z',
        axes: {
          energy: { value: 25, band: 'low', confidence: 'high', baselineDelta: null, overriddenByOwner: true, overridden_until: '2030-01-01T16:00:00.000Z', signals: [] },
          company: { value: 60, band: 'steady', confidence: 'medium', baselineDelta: null, overriddenByOwner: false, signals: [] },
        },
      }
    }
    if (action === 'day-timeline') return { date: args.date, tz: args.timezone, is_today: false, as_of: '2030-01-01T10:00:00Z', snapshots: [], moments: [] }
    return {}
  }
  registerLivingRoutes(host, { verify: async () => [], deleted: async () => ({}), cleanup: async () => ({}), recover: async () => {} })

  // 1) Normal structured read passes { format: "json" } and forwards validated phone structure.
  const first = await host.routes['/api/kin/owner-state'].GET(new Request('https://example.test/api/kin/owner-state'))
  assert.deepEqual(toolCalls.map(c => [c.toolName, c.args]), [
    ['phone_status', { format: 'json' }],
    ['phone_usage', { format: 'json' }],
  ])
  const ownerReadArgs = mindCalls.findLast(([a]) => a === 'owner-state')[1]
  assert.equal(ownerReadArgs.phone.telemetry_age_sec, 45)
  assert.equal(ownerReadArgs.phone.status.device.battery_pct, 78)
  assert.equal(ownerReadArgs.phone.live_hr.bpm, 71)
  assert.equal(ownerReadArgs.phone.usage.total_screen_time_min, 140)
  assert.equal(first.axes.energy.overriddenUntil, '2030-01-01T16:00:00.000Z')
  assert.equal('overridden_until' in first.axes.energy, false)
  assert.equal(first.axes.company.overriddenUntil, null)

  // 2) Correct action computes exact 6h overriddenUntil when Core omits explicit field, and opt-out pauses phone calls.
  const corrected = await host.routes['/api/kin/owner-state'].POST(new Request('https://example.test/api/kin/owner-state', {
    method: 'POST', body: JSON.stringify({ action: 'correct', axis: 'energy', band: 'low' }),
  }))
  assert.equal(corrected.axes.energy.overriddenUntil, '2030-01-01T16:00:00.000Z')
  assert.equal(corrected.axes.company.overriddenUntil, null)

  // 3) Distinct error reasons: legacy Chinese prose, payload-too-large, missing usage permission, stale telemetry.
  logs.length = 0
  statusReply = { ok: true, text: '电量：80% · 未充电' }
  usageReply = { ok: false, error: 'too large', reason: 'payload-too-large' }
  await host.routes['/api/kin/owner-state'].GET(new Request('https://example.test/api/kin/owner-state'))
  assert.ok(logs.some(l => l.includes('phone_status 返回非 JSON 格式')))
  assert.ok(logs.some(l => l.includes('phone_usage 读取失败（payload-too-large）')))
  assert.equal(mindCalls.at(-1)[1].phone, undefined)

  logs.length = 0
  statusReply = { ok: true, text: JSON.stringify({ telemetry_age_sec: 50_000, status: { device: { battery_pct: 50 } } }) }
  usageReply = { ok: true, text: JSON.stringify({ telemetry_age_sec: 50_000, usage: { date: '2026-12-30', usage_permission_granted: false, total_screen_time_min: 0 } }) }
  await host.routes['/api/kin/owner-state'].GET(new Request('https://example.test/api/kin/owner-state?refresh=1'))
  assert.ok(logs.some(l => l.includes('手机数据已过期')))
  assert.ok(logs.some(l => l.includes('未授予使用情况权限')))
  assert.deepEqual(mindCalls.at(-1)[1].phone.usage, { usage_permission_granted: false, date: '2026-12-30' })

  // 4) day-timeline passes through cycle fields cleanly.
  const timeline = await host.routes['/api/kin/day-timeline'].GET(new Request('https://example.test/api/kin/day-timeline?date=2030-01-01'))
  assert.deepEqual(timeline.moments[0], {
    id: 'cyc-1', at: '2030-01-01', title: '周期事项', kind: 'cycle', done: undefined, localHour: null, until: undefined,
    cycleId: 'c1', purpose: 'period', predictedFor: '2030-01-01', noteCode: 'predicted',
  })

  // 5) Empty query recall returns recent active memories (newest-first, excluding erased/archived/needs_review).
  const fakeMind = {
    async call(action, args) {
      if (action === 'memory-context') {
        assert.equal(args.query, '')
        return {
          rendered_text: JSON.stringify({
            id: 'mem_recent', text: '昨晚泡了乌龙茶', basis: 'observed',
            facts: { created_at: '2030-01-02T12:00:00Z' },
          }),
        }
      }
      if (action === 'graph') {
        assert.equal(args.exclude_runtime_events, true)
        return {
          nodes: [
            { id: 'graph_receipt', operation: 'tool', kind: 'event', text: 'synthetic tool', occurred_at: '2030-01-06T08:00:00Z' },
            { id: 'graph_newest', kind: 'event', state: 'active', title: '去公园散步', text: '下午天气很好', revision: 2, occurred_at: '2030-01-03T08:00:00Z', basis: 'observed' },
            { id: 'graph_archived', kind: 'event', state: 'archived', title: '已归档', text: '不应出现', revision: 1, occurred_at: '2030-01-04T08:00:00Z' },
            { id: 'graph_erased', kind: 'event', state: 'active', title: '已撤回', text: '不应出现', revision: 1, occurred_at: '2030-01-04T09:00:00Z' },
            { id: 'graph_stale', kind: 'event', state: 'active', title: '待核验', text: '不应出现', revision: 1, occurred_at: '2030-01-04T10:00:00Z', needs_review: true },
          ],
        }
      }
      return {}
    },
  }
  const recent = await recallMemories(fakeMind, '   ', id => id, new Set(['graph_erased']))
  assert.deepEqual(recent.map(m => m.id), ['graph_newest', 'mem_recent'])
  assert.equal(recent[0].text, '去公园散步：下午天气很好')
})

test('pair uses saved host credentials over pinned TLS and only returns the short-lived code', async t => {
  const seen = []
  const { baseUrl } = await localServer(t, (req, res) => {
    seen.push([req.method, req.url, req.headers.authorization])
    res.end(JSON.stringify({ code: 'once', expiresIn: 300, kinToken: 'secret', phoneToken: 'private' }))
  })
  const host = hostFor(t)
  const signal = new AbortController().signal
  assert.equal((await new PhoneRelay(host).pair(signal)).status, 400)
  const config = { enabled: true, baseUrl, tlsPinSha256: pin, tokenRef: 'fixture' }
  host.load = () => config
  const relay = new PhoneRelay(host, { read: async ref => ref === 'fixture' ? 'synthetic' : null })
  const reply = await relay.pair(signal)
  assert.equal(reply.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await reply.json(), { url: baseUrl, code: 'once', expiresIn: 300, tlsPinSha256: pin })
  config.tlsPinSha256 = '00'.repeat(32)
  assert.equal((await relay.pair(signal)).status, 502)
  assert.deepEqual(seen, [['POST', '/api/v1/relay/kin/pair', 'Bearer synthetic']])
  assert.equal(isRelayRouteAllowed('POST', 'phone-relay/pair'), false)
})


test('screen bursts coalesce during a slow pass and forget interrupts it', async t => {
  const host = hostFor(t), pushes = [], gates = [], signals = []
  host.mind.call = () => new Promise(resolve => gates.push(() => resolve({ state: {} })))
  host.dispatchRoute = async req => { signals.push(req.signal); return Response.json({}) }
  const publisher = new HotScreenPublisher(host, async frame => pushes.push(frame))
  t.after(() => publisher.stop())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  publisher.changed(true)
  t.mock.timers.tick(1)
  for (let i = 0; i < 10; i++) publisher.changed(i % 2 === 0)
  t.mock.timers.tick(4000)
  assert.equal(gates.length, 1)
  assert.equal(signals[0].aborted, false)
  gates[0]()
  await tick()
  t.mock.timers.tick(1)
  assert.equal(gates.length, 2)
  publisher.revoked()
  assert.equal(signals.at(-1).aborted, true)
  t.mock.timers.tick(1)
  gates[1]()
  gates[2]()
  await tick()
  assert.equal(pushes.length, 2)
})

test('recent recall ranks conversations before batch findings and merges pairs by wording or evidence', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-05-21T00:00:00Z') })
  const at = '2030-05-20T09:10:00Z'
  const finding = { kind: 'finding', basis: 'documented', occurred_at_basis: 'unspecified', occurred_at: '2030-05-20T09:10:01Z' }
  const nodes = [
    { ...finding, id: 'cn', text: '记录于2030年2月3日的春季展览', source_occurred_at: at },
    { ...finding, id: 'iso', text: '2030-03-12 海边观测' },
    { ...finding, id: 'source', text: '早期的绘画', source_occurred_at: '2030-01-01T01:00:00Z' },
    { ...finding, id: 'unknown', text: '一份没有日期的记录' },
    { id: 'graph_event_1', kind: 'event', text: '给温室里的植物换花盆', occurred_at: at },
    { id: 'graph_event_2', kind: 'event', text: '风筝', source_ids: ['src_k'], occurred_at: at },
    { id: 'graph_event_3', kind: 'event', text: '练习打鼓', occurred_at: at },
  ]
  const lines = ['给温室里的植物换花盆，顺便浇水', '在草地上放飞纸鸢', 'view_image', 'image_genimagegen', 'A'.repeat(6000),
    'Ab12+/'.repeat(20), '{"message":null}', '{"content":null}', '{"text":""}', 'web_fetch', 'read_file']
    .map((text, i) => JSON.stringify({ id: 'mem_'+i, text, facts: { occurred_at: at }, source_ids: i === 1 ? ['src_k'] : [] }))
  const rows = await recallMemories({call: async action => action === 'graph' ? {nodes} : {rendered_text: lines.join('\n')}}, '', id => id)
  assert.deepEqual(rows.map(r => r.id), ['mem_0', 'mem_1', 'graph_event_3', 'unknown', 'iso', 'cn', 'source'])
  assert.deepEqual(rows.slice(-3).map(r => r.at.slice(0, 10)), ['2030-03-12', '2030-02-03', '2030-01-01'])
  assert.ok(rows.every(row => !('sourceIds' in row)))
})

test('a full page of older findings cannot displace the first eight recent events', async () => {
  const batch = Array.from({length: 24}, (_, i) => ({id: 'graph_finding_'+i, kind:'finding', basis:'documented',
    occurred_at_basis:'unspecified', text:'历史条目'+i, occurred_at:'2030-06-01T17:00:00Z'}))
  const events = Array.from({length: 8}, (_, i) => ({id:'graph_event_'+i, kind:'event', text:'演练场次'+i,
    occurred_at:'2030-06-01T0'+i+':00:00Z'}))
  const rows = await recallMemories({call: async (action, args) => action !== 'graph' ? {} :
    args.kind === 'event' ? {nodes:events} : {nodes:batch, cursor:24}}, '', id => id)
  assert.deepEqual(rows.slice(0, 8).map(r => r.id), events.map(e => e.id).reverse())
  assert.equal(rows.length, 16)
  assert.equal(new Set(rows.slice(8).map(r => r.id)).size, 8)
})


test('recent recall ignores invalid, partial and future calendar references', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-04-01T00:00:00Z') })
  const at = '2028-04-01T00:00:00Z'
  const titles = ['2025年2月30日的纸船', '2025-02-29 雨伞', '2027年计划', '2027-01-05 假期',
    '编号12024-01-016', '2024年2月29日看海', '2025-13-40 的记录', '2025-02-12 看展']
  const nodes = titles.map((text, i) => ({id:'graph_finding_'+i, kind:'finding', text, occurred_at: at,
    occurred_at_basis:'unspecified', source_occurred_at:'broken'}))
  const rows = await recallMemories({call: async action => action === 'graph' ? {nodes} : {}}, '', id => id)
  const times = new Map(rows.map(r => [r.text, r.at]))
  assert.deepEqual(titles.map(title => times.get(title)), [at, at, at, at, at, '2024-02-29T00:00:00.000Z', at, '2025-02-12T00:00:00.000Z'])
})

test('recent recall preserves different actions in the same conversation and unrelated shared evidence', async () => {
  const at = '2025-01-01T00:00:00Z'
  const lines = ['今天给温室里的植物浇水', '今天给温室里的植物施肥'].map((text, i) =>
    JSON.stringify({id:'mem_'+i, text, source_ids:['src_'+i], facts:{occurred_at:at}}))
  const nodes = [
    {id:'graph_event_1', text:'今天给温室里的植物换盆', source_ids:['src_2']},
    {id:'graph_event_2', text:'今天给温室里的植物修枝', source_ids:['src_2']},
    {id:'graph_event_3', text:'在草地上放风筝', source_ids:['src_1'], occurred_at:'2025-01-01T01:00:00Z'},
    {id:'graph_event_4', text:'今天给温室里的植物浇水，顺便开窗'},
  ].map(n => ({kind:'event', occurred_at:at, ...n}))
  const rows = await recallMemories({call: async action => action === 'graph' ? {nodes} : {rendered_text:lines.join('\n')}}, '', id => id)
  assert.deepEqual(rows.map(r => r.id).sort(), ['graph_event_1','graph_event_2','graph_event_3','mem_0','mem_1'])
})

test('quiet marks apply to the combined recent list but remain reversible in explicit search', async () => {
  const mind = {async call(action, args) {
    if (action === 'graph') return {nodes: [{id:'graph_event_hushed', kind:'event', text:'雨后的散步'}]}
    return {text: ['纸鹤', '花盆'].map((text, i) => JSON.stringify({id:'mem_'+i, text})).join('\n'),
      quiet_ids: args.include_quiet_ids ? ['mem_0', 'graph_event_hushed'] : []}
  }}
  assert.deepEqual((await recallMemories(mind, '', id => id)).map(row => row.id), ['mem_1'])
  assert.deepEqual((await recallMemories(mind, '纸鹤', id => id)).map(row => [row.id, !!row.quiet]),
    [['mem_0', true], ['mem_1', false]])
})

test('one source can describe two events and only the matching event collapses', async () => {
  const occurred_at = '2025-01-01T00:00:00Z'
  const source_ids = ['src_shared']
  const text = '温室里换花盆'
  const nodes = [text, '借书证续期'].map((text, i) => ({id:'graph_event_'+i, kind:'event', text, occurred_at, source_ids}))
  const context = {text: JSON.stringify({id:'mem_0', text, facts:{occurred_at}, source_ids})}
  const rows = await recallMemories({call:async action => action === 'graph' ? {nodes} : context}, '', id => id)
  assert.deepEqual(rows.map(row => row.id).sort(), ['graph_event_1','mem_0'])
})
