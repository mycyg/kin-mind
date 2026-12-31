import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, realpathSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { build } from 'esbuild'
import { SessionController } from '@deepseek-ai/dsh-api-session-controller'
import { FileUploads } from '@deepseek-ai/dsh-client-file-upload'

const dir = realpathSync(mkdtempSync(join(import.meta.dirname, '.wave-host-')))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'wave.mjs')
await build({ stdin: { resolveDir: join(import.meta.dirname, '../src'), loader: 'ts', contents: `
  export * from './phone-relay/chat-stream'
  export * from './phone-relay/hot-screen'
  export * from './operations'
  export { SessionCommandController } from '../node_modules/@deepseek-ai/dsh-api-session-controller/src/commands.ts'
  export { PhoneRelay, isRelayRouteAllowed } from './phone-relay/index'
  export { stageReceipts } from './steward/work'
  export { readInputsManifest, stageHostFile } from './steward/host-staging'
  export { registerLivingRoutes, ensureKinPreset } from './index'
  export { coarseAmbient } from './ambient'
  export { budget, DEFAULT_RULES } from './contact/rules'
  export { isReadOnlyExternalToolName } from './mcp-bridges/index'
` }, outfile, target: 'node22', bundle: true, format: 'esm', platform: 'node', packages: 'external' })
const api = await import(outfile)
const post = (path, body) => new Request('https://host.test' + path, { method: 'POST', body })
function fixture() {
  const routes = {}, services = { effect(fn) {
    let dispose = fn()
    const release = () => { const current = dispose; dispose = undefined; return current?.() }
    after(release)
    return release
  } }, hooks = {}
  const sessions = { app: { channel: 'app', sessionId: 'home' }, group: { channel: 'wechat', sessionId: 'group', recipient: 'group:g' },
    other: { channel: 'wechat', sessionId: 'other', recipient: 'person:b' } }
  const dataDir = mkdtempSync(join(dir, 'data-'))
  return {
    config: { dataDir }, routes, services, hooks, conversations: () => sessions,
    ctx: { get: key => services[key], on: (key, fn) => { hooks[key] = fn; return () => delete hooks[key] } },
    mind: { call: async () => ({ state: {} }) }, heartbeat: { beats: {} },
    model: { erased: new Map(), messageLinks: new Map() }, sensitiveRefs: { isErased: () => false },
    body: req => req.json(), route: (path, handlers) => { routes[path] = handlers }, onForgot() {},
    dispatchRoute: async () => Response.json({}), log: msg => assert.fail(msg),
    save: (key, value) => writeFileSync(join(dataDir, key), JSON.stringify(value)),
    load: (key, empty) => existsSync(join(dataDir, key)) ? JSON.parse(readFileSync(join(dataDir, key))) : empty,
  }
}

test('upload bounds, owner session, DSH receipt resolution, studio bytes, prompt and history', async () => {
  const h = fixture()
  api.chatStream(h)
  const path = '/api/kin/app/chat/upload'
  assert.ok(api.isRelayRouteAllowed('POST', path))
  const upload = (query, body = 'abc') => h.routes[path].POST(post(path + '?' + query, body))
  assert.equal((await upload('')).status, 400)
  assert.equal((await upload('session=other')).status, 403)
  assert.equal((await upload('session=home')).status, 503)
  assert.equal((await upload('session=home', new Uint8Array(4194305))).status, 413)
  const agent = { id: 'home', session: { id: 'home', header: { origin: 'ordinary' } } }
  const bytes = Buffer.from([0, 255, 128])
  const file = { attachmentId: 'a', name: 'demo.bin', bytes: 3 }
  const image = { attachmentId: 'b', name: 'demo.png', bytes: 3, mediaType: 'image/png' }
  const uploads = Object.assign(Object.create(FileUploads.prototype), {
    ctx: h.services, stagedFiles: new WeakMap(),
  })
  Object.assign(h.services, { fileUploads: uploads, agents: new Map([['home', agent]]),
    attachments: {
      imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 4194304, maxMessageImageBytes: 4194304 },
      async saveFileStream({ name, data }) {
        assert.equal(name, file.name)
        assert.deepEqual(Buffer.concat(await Array.fromAsync(data)), bytes)
        return file
      },
      async saveImages([{ data, mediaType }]) {
        assert.equal(mediaType, 'image/png')
        assert.equal(data.length, 4194304)
        return [image]
      },
      async *readFileStream(ref) { assert.equal(ref, file); yield bytes },
      readImage: ref => { assert.equal(ref, image); return { data: bytes } },
    } })
  const a = await upload('session=home&name=demo.bin&mime=application/octet-stream', bytes)
  const b = await upload('session=home&mime=image/png', Buffer.alloc(4194304))
  assert.deepEqual(a.file, file)
  assert.deepEqual(b.image, image)
  assert.equal(b.sessionId, 'home')
  const stage = { inputsDir: mkdtempSync(join(dir, 'inputs-')), workId: 'studio' }
  const old = { id: 'old', session: { id: 'home' } }
  h.services.agents.set('old', old)
  const foreign = uploads.stage(old, { type: 'file', attachment: file })
  await assert.rejects(api.stageReceipts(h, 'home', [foreign], stage), /回执/)
  h.conversations().app.recipient = 'person:b'
  await assert.rejects(api.stageReceipts(h, 'home', [a.receiptId], stage), /会话/)
  delete h.conversations().app.recipient
  await api.stageReceipts(h, 'home', [a.receiptId, b.receiptId], stage)
  assert.deepEqual(api.readInputsManifest(stage.inputsDir).entries.map(e => e.name), [file.name, image.name])
  for (const name of [file.name, image.name]) {
    assert.deepEqual(readFileSync(join(stage.inputsDir, name)), bytes)
    assert.equal(statSync(join(stage.inputsDir, name)).mode & 0o222, 0)
  }
  const mixed = { ...stage, inputsDir: mkdtempSync(join(dir, 'mixed-')) }
  const sourcePath = join(dir, file.name)
  writeFileSync(sourcePath, 'local')
  api.stageHostFile({ sourcePath }, { ...mixed, mode: 'workspace-watch', watchRoots: [dir], dataDir: h.config.dataDir })
  await api.stageReceipts(h, 'home', [a.receiptId], mixed)
  assert.equal(readFileSync(join(mixed.inputsDir, file.name), 'utf8'), 'local')
  assert.deepEqual(readFileSync(join(mixed.inputsDir, '2-' + file.name)), bytes)
  assert.equal(statSync(join(mixed.inputsDir, '2-' + file.name)).mode & 0o222, 0)
  let prompt
  const records = []
  // Use DSH's prompt admission and receipt binding. Only storage and the model inbox are local doubles.
  agent.session.seq = 0
  agent.model = { current: () => undefined }
  agent.followup = data => {
    const event = { type: 'user/message', seq: 77, time: 1, data }
    records.push({ event })
    h.hooks['session/event'](agent.session, event)
    h.hooks['session/event'](agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  }
  h.services.attachments.admitPromptContent = async parts => parts
  const commands = new api.SessionCommandController(h.services, {
    resolveAgent: async id => ({ agent: h.services.agents.get(id) }),
    serializeImageAdmission: (_, run) => run(),
  }, dir)
  h.services.sessionController = {
    ctx: h.services, commands, events: async () => ({ records, cursor: 77, hasMore: false }),
    prompt(req, signal) {
      prompt = req
      return SessionController.prototype.prompt.call(this, req, signal)
    },
  }
  const send = '/api/kin/app/chat/send'
  const bad = await h.routes[send].POST(post(send, JSON.stringify({ text: '', clientRequestId: 'foreign',
    attachments: [{ type: 'file', receiptId: foreign }] })))
  assert.match(await bad.text(), /send_failed/)
  assert.equal(records.length, 0)
  const response = await h.routes[send].POST(post(send, JSON.stringify({ text: 'hello', clientRequestId: 'key',
    attachments: [{ type: 'image', receiptId: b.receiptId }, { type: 'file', receiptId: a.receiptId }] })))
  assert.match(await response.text(), /"done"/)
  assert.deepEqual(prompt.content.slice(0, 2), [b, a].map(({ receiptId }) => ({ type: 'file', receiptId })))
  uploads.retirePrompt(agent, 'key')
  assert.equal(uploads.resolve(agent, b.receiptId), undefined)
  assert.equal(uploads.resolve(agent, a.receiptId), undefined)
  const [turn] = (await (await h.routes['/api/kin/app/chat/history'].GET(new Request('https://host.test'))).json()).turns
  assert.deepEqual(turn.attachments, [image, file])
  assert.equal(turn.sendKey, 'rkey')
  assert.equal(turn.blocks[0].blockIndex, 2)
  assert.equal(turn.sessionSeq, 77)
  assert.equal(turn.sessionId, 'home')
})

test('interrupted and hidden blocks cannot be selected or leak text', () => {
  const h = fixture()
  const event = { seq: 45, time: 7, type: 'assistant/message', data: { interrupted: true,
    message: { id: 'm', content: [{ type: 'reasoning' }, { type: 'text', text: 'masked', hidden: true }, { type: 'text', text: 'visible' }] } } }
  const turn = api.asTurn(h, event, 'home')
  assert.deepEqual(turn.blocks.map(b => [b.blockIndex, b.interrupted]), [[1, true], [2, true]])
  assert.doesNotMatch(JSON.stringify(turn), /masked/)
  const withdrawn = api.asTurn(h, { ...event, data: { ...event.data, withdrawn: true } }, 'home')
  assert.equal(withdrawn.withdrawn, true)
  assert.doesNotMatch(JSON.stringify(withdrawn), /visible/)
  h.model.erased.set('m', true)
  const erased = api.asTurn(h, event, 'home')
  assert.ok(erased.withdrawn)
  assert.deepEqual([erased.tools, erased.blocks, erased.attachments], [[], [], []])
  assert.doesNotMatch(JSON.stringify(erased), /visible/)
})

test('five operations detach, deduplicate by route and fields, and recover persisted running jobs', async () => {
  const h = fixture()
  const dispatch = api.operations(h)
  const ids = new Set()
  for (const route of ['impressions/refresh', 'traits/consolidate', 'memory/sleep/run', 'wechat-archive/sync', 'health/check']) {
    const path = '/api/kin/' + route
    let calls = 0
    const gate = Promise.withResolvers()
    const submit = (extra = {}) => dispatch(path, post(path, JSON.stringify({ requestId: 'same', async: true, ...extra })),
      async req => { calls++; assert.equal((await req.json()).requestId, 'same'); return gate.promise })
    assert.equal(await dispatch(path, post(path, '{}'), async () => 'sync'), 'sync')
    const first = await submit()
    assert.equal(first.status, 202)
    const ack = await first.json()
    const { operationId } = ack
    assert.ok(operationId)
    assert.deepEqual(ack, { accepted: true, operationId, state: 'queued' })
    ids.add(operationId)
    const url = '/api/kin/operations/' + operationId
    assert.ok(api.isRelayRouteAllowed('GET', url))
    const read = async () => (await h.routes[url].GET()).json()
    await tick()
    assert.equal((await read()).state, 'running')
    assert.equal((await (await submit()).json()).operationId, operationId)
    if (route === 'impressions/refresh') assert.notEqual((await (await submit({ personId: 'other' })).json()).operationId, operationId)
    if (route === 'health/check') gate.reject(Object.assign(new Error('failed'), { code: 'check' }))
    else gate.resolve({ hasMore: route === 'impressions/refresh', value: 4 })
    await tick()
    const result = await read()
    assert.equal(result.state, route === 'health/check' ? 'failed' : route === 'impressions/refresh' ? 'partial' : 'completed')
    if (result.state === 'failed') assert.equal(result.code, 'check')
    else assert.equal(result.result.value, 4)
    assert.equal((await (await submit()).json()).operationId, operationId)
    assert.equal((await (await submit()).json()).state, result.state)
    assert.equal(calls, route === 'impressions/refresh' ? 2 : 1)
  }
  assert.equal(ids.size, 5)
  const path = '/api/kin/memory/sleep/run'
  const request = () => post(path, JSON.stringify({ requestId: 'interrupted', async: true }))
  const gate = Promise.withResolvers()
  const { operationId } = await (await dispatch(path, request(), () => gate.promise)).json()
  const url = '/api/kin/operations/' + operationId
  // Freeze only the on-disk state at each crash point. No routes or promises survive.
  const queued = h.load('operations.json')
  await tick()
  const running = h.load('operations.json')
  gate.resolve({ ok: true })
  await tick()
  for (const [state, rows] of [['queued', queued], ['running', running]]) {
    assert.equal(rows.find(row => row.operationId === operationId)?.state, state)
    const restarted = fixture()
    restarted.save('operations.json', rows)
    const retry = api.operations(restarted)
    assert.deepEqual(await (await restarted.routes[url].GET()).json(),
      { operationId, state: 'failed', code: 'host_restarted', error: '主机重启，请核对结果' })
    assert.equal(restarted.load('operations.json').find(row => row.operationId === operationId).state, 'failed')
    let replays = 0
    const receipt = await retry(path, request(), async () => { replays++ })
    assert.deepEqual(await receipt.json(), { accepted: true, operationId, state: 'failed' })
    await tick()
    assert.equal(replays, 0)
  }
})

test('canonical screen dedup, TTL renewal, identity and revocation changes, private task alerts', async t => {
  const h = fixture(), frames = []
  const clock = t.mock.method(Date, 'now', () => 1_000_000)
  const publisher = new api.HotScreenPublisher(h, async frame => { frames.push(frame) })
  t.after(() => publisher.stop())
  assert.equal(api.hotContentHash({ rev: 4, capturedAt: 8, data: { b: 1, a: 2 } }),
    api.hotContentHash({ rev: 7, etag: 'next', data: { a: 2, b: 1 } }))
  let time = 1
  h.services.kinAmbient = { snapshot: async () => ({ location: { city: '示例市', updatedAt: time, ageSec: time },
    astronomy: { sun: { altitude: time } }, fetchedAt: time, now: { tempC: 20 } }) }
  await publisher.publish()
  time++
  await publisher.publish()
  assert.equal(frames.length, 1)
  clock.mock.mockImplementation(() => 1_000_000 + 46 * 60_000)
  await publisher.publish()
  assert.equal(frames.length, 2)
  assert.equal(frames[1].rev, frames[0].rev)
  h.conversations().app.sessionId = 'new'
  await publisher.publish()
  assert.ok(frames[2].rev > frames[1].rev)
  let tainted = false
  h.dispatchRoute = async req => Response.json(req.url.includes('/work?') ?
    { work: [{ id: 'work', state: 'done', label: 'private-title', tainted }] } : {})
  await publisher.publish()
  tainted = true
  await publisher.publish()
  assert.ok(frames[4].rev > frames[3].rev)
  assert.doesNotMatch(JSON.stringify(frames[4]), /private-title/)
  publisher.revoked()
  await publisher.publish()
  assert.ok(frames[5].rev > frames[4].rev)
  const relay = new api.PhoneRelay(h)
  relay.publisher = publisher
  relay.taskCompleted('work', true, 'private-title')
  const alert = frames.at(-1)
  assert.deepEqual([alert.kind, alert.tainted, alert.targetId], ['task_completed', true, 'work'])
  assert.doesNotMatch(JSON.stringify(alert), /private-title/)
})

test('a normal change cannot postpone a revocation or starve a scheduled push', async t => {
  const h = fixture(), frames = []
  const publisher = new api.HotScreenPublisher(h, async frame => frames.push(frame))
  t.after(() => publisher.stop())
  await publisher.publish()
  publisher.revoked()
  publisher.changed()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(frames.length, 2)
  assert.ok(frames[1].rev > frames[0].rev)
})

test('timeline derives scope from saved session and merges observed midnight with later forecast', async () => {
  const h = fixture()
  let args
  h.mind.call = async (action, request) => {
    assert.equal(action, 'day-timeline')
    args = request
    return { is_today: true, date: request.date, moments: [], snapshots: [] }
  }
  const point = (hour, tempC) => ({ fxTime: '2030-01-01T' + hour + ':00', tempC })
  h.services.kinAmbient = { snapshot: async () => ({
    observedHourly: [point('00', 12), point('01', 13)], hourly24: [point('01', 15), point('02', 16), { fxTime: '2030-01-02T00:00', tempC: 22 }],
  }) }
  api.registerLivingRoutes(h, {})
  h.conversations().legacy = { sessionId: 'legacy', channel: 'wechat', address: { kind: 'group' } }
  for (const id of ['home', 'other', 'group', 'legacy', 'missing']) {
    const day = await h.routes['/api/kin/day-timeline'].GET(new Request(
      'https://host.test/?date=2030-01-01&owner_private=true&recipient_person_id=person:person_a&sessionId=' + id))
    assert.equal(args.include_private, id === 'home')
    assert.equal(args.owner_private, id === 'home')
    if (id === 'group') assert.deepEqual([args.conversation_kind, args.recipient_person_id], ['group', 'group:g'])
    assert.deepEqual(day.hourlyWeather.map(p => p.tempC), [12, 13, 16])
  }
})

test('owner health follows opt-out, sparse metrics, coarse location and contact allowance', async () => {
  const h = fixture()
  const calls = []
  assert.ok(api.isReadOnlyExternalToolName('phone_health', {}))
  let opted = false, stale = false
  h.mind.call = async (_, args) => {
    if (args.action === 'opt-out-today') opted = args.enabled
    return { doNotReadToday: opted }
  }
  h.services.kinMcpBridges = {
    statuses: () => [{ id: 'bridge', connected: true, toolNames: ['phone_health'] }],
    callReadOnlyTool: async (...args) => {
      calls.push(args.slice(0, 3))
      return { ok: true, text: JSON.stringify({ ok: true, stale, payload: { steps: 0, stress: null, heartRate: { value: 72 }, raw: 'private' } }) }
    },
  }
  const health = api.registerLivingRoutes(h, {})
  const route = h.routes['/api/kin/owner-state']
  const state = await route.GET(new Request('https://host.test'))
  assert.deepEqual(state.phone_health, { steps: 0, heartRate: { value: 72 } })
  assert.deepEqual(calls, [['bridge', 'phone_health', { format: 'json' }]])
  assert.match(await health(), /72/)
  assert.deepEqual(calls[1], ['bridge', 'phone_health', { format: 'json' }])
  stale = true
  assert.equal(await health(), '')
  assert.equal((await route.GET(new Request('https://host.test'))).phone_health, undefined)
  stale = false
  await route.POST(post('/', JSON.stringify({ action: 'opt-out-today', enabled: true })))
  assert.equal(await health(), '')
  assert.equal(calls.length, 4)
  const coarse = api.coarseAmbient({ location: { city: '示例市', district: '一区', street: '示例路', poi: '示例楼', lat: 30, lon: 120 },
    now: { tempC: 20, weather35: '晴' }, warnings: [] })
  assert.equal(coarse, '示例市；晴 20°C')
  const now = new Date('2030-02-02T00:01Z')
  assert.equal(api.budget({ ...api.DEFAULT_RULES, timeZone: 'UTC' },
    { reached: ['2030-02-01T23:59Z', now.toISOString()] }, now).remaining, 2)
})

test('ensureKinPreset restores drifted blank sessions and rejects sessions locked to another preset', async () => {
  let preset = 'kin'
  let locked = false
  const selected = []
  const agent = { session: { id: 's1' }, ctx: {} }
  const ctx = {
    get: name => name === 'agentPresets'
      ? {
          presetForSession: () => preset,
          composedPreset: () => preset,
          select: async (_agent, target) => {
            if (locked) throw Error('agent-preset/locked')
            selected.push(target)
            preset = target
            return target
          },
        }
      : name === 'sessionController'
        ? { resolveAgent: async () => ({ agent }) }
        : undefined,
  }
  // Already on kin: no-op
  assert.equal(await api.ensureKinPreset(ctx, 's1'), 'ok')
  assert.deepEqual(selected, [])
  // Drifted to standard while blank: restored to kin
  preset = 'standard'
  assert.equal(await api.ensureKinPreset(ctx, 's1'), 'ok')
  assert.deepEqual(selected, ['kin'])
  assert.equal(preset, 'kin')
  // Locked under standard after an external turn: returns locked-other so conversation() mints a fresh kin session
  preset = 'standard'
  locked = true
  assert.equal(await api.ensureKinPreset(ctx, 's1'), 'locked-other')
})
