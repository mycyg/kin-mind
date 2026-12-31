import { after, before, it } from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess, execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Server } from 'node:http'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'

const exec = promisify(execFile)
const root = resolve(import.meta.dirname, '..')
const output = mkdtempSync(join(tmpdir(), 'kin-test-wechat-'))
symlinkSync(join(root, 'node_modules'), join(output, 'node_modules'), 'dir')
symlinkSync(join(root, 'package.json'), join(output, 'package.json'))
symlinkSync(join(root, 'scripts'), join(output, 'scripts'), 'dir')
const savedKey = process.env.KIN_WECHAT_DB_KEY
let credentials, archive, preset, helpers, watch, explore, create, work, Heartbeat, Mind, timeoutOf
before(async () => {
  delete process.env.KIN_WECHAT_DB_KEY
  const files = ['credential-store', 'wechat-archive/index', 'wechat-archive/preset', 'steward/helpers', 'steward/workspace-watch',
    'steward/explore', 'steward/create', 'steward/work', 'heartbeat', 'mind']
  await build({
    entryPoints: files.map((name) => join(root, 'src', name + '.ts')), outdir: output,
    format: 'esm', platform: 'node', bundle: true, splitting: true, packages: 'external',
  })
  ;[credentials, archive, preset, helpers, watch, explore, create, work, { Heartbeat }, { Mind, timeoutOf }] = await Promise.all(
    files.map((name) => import(pathToFileURL(join(output, name + '.js')).href)))
})
after(() => {
  if (savedKey !== undefined) process.env.KIN_WECHAT_DB_KEY = savedKey
  rmSync(output, { recursive: true, force: true })
})

const conv = 'wxconv_test'
const event = { event_id: 'wxev_1', title: '样张核对', status: 'pending', summary: '核对版次' }
const thread = [{ conv_id: conv, msg_id: 'm1', text: '样张甲' }, { conv_id: conv, msg_id: 'm2', text: '样张乙' }]
const pulse = { active_events: [event] }
function fixture(t, initial, memory = new Map()) {
  const dataDir = mkdtempSync(join(tmpdir(), 'kin-wechat-'))
  const routes = new Map(), bridge = new Map(), lanes = new Map(), effects = [], events = new Map(), calls = []
  const file = (name) => join(dataDir, name)
  const state = { tier: 'off', pulse }
  const logs = []
  if (initial !== undefined) writeFileSync(file('wechat-archive.json'), initial, { mode: 0o600 })
  const ctx = {
    provide(name, service) { this[name] = service },
    get(name) { return this[name] },
    effect(fn) { effects.push(fn()) },
    on(name, fn) { events.set(name, fn) },
  }
  const host = {
    ctx, config: { dataDir }, file, ready: Promise.resolve(), ms: (n) => n,
    load: (name, empty) => existsSync(file(name)) ? JSON.parse(readFileSync(file(name), 'utf8')) : empty,
    save: (name, value) => writeFileSync(file(name), JSON.stringify(value)),
    route: (path, handlers) => routes.set(path, handlers), body: (request) => request.json(), log: msg => logs.push(msg),
    bridge: {
      url: Promise.resolve('http://127.0.0.1:9876/v1'), key: randomBytes(32).toString('hex'),
      serve(path, handler) { bridge.set(path, handler); return () => bridge.delete(path) },
    },
    heartbeat: {
      every: (name, fn, opts) => lanes.set(name, { fn, opts }), note() {}, nudge() {},
    },
    mind: {
      async call(action, args = {}) {
        calls.push({ action, args })
        const conversations = [{ conv_id: conv, tier: state.tier, display_name: '排版' }]
        switch (action) {
          case 'wechat-archive-status':
            return {
              stats: { conversations_query: Number(state.tier === 'query'), conversations_memory: Number(state.tier === 'memory') },
              keyHex: args.config.key_hex, nested: { key_hex: args.config.key_hex },
              last_error: args.config.key_hex ? '模拟异常 ' + args.config.key_hex : null,
            }
          case 'wechat-archive-discover': return { conversations }
          case 'wechat-archive-set-tier':
            state.tier = args.tier
            return { ok: true, conv_id: conv, tier: args.tier }
          case 'wechat-archive-query':
            if (args.op === 'list') return { conversations: args.include_off || state.tier !== 'off' ? conversations : [] }
            if (args.op === 'events' && args.offset === 20) return { events: [{ ...event, timeline: [1, 2, 3, 4] }] }
            if (args.op === 'events') return { events: [event] }
            if (args.op === 'event_detail') return args.event_id === event.event_id ? { event } : {}
            if (args.op === 'thread') return { messages: thread }
            if (args.op === 'search') return { hits: args.query === '空' ? [] : [{ ...thread[0], wxid: 'wxid_test', sender_name: 'wxid_test',
              text: args.query === '长' ? '字'.repeat(26000) : '样张甲' }] }
            if (args.op === 'file_context') return { matches: [{ file: { conv_id: conv, msg_id: 'm2', file_name: '稿件.pdf' }, context: thread }] }
            break
          case 'wechat-archive-event-update':
            return { event: { ...event, title: args.title ?? event.title, status: args.status ?? event.status,
              summary: args.summary ?? event.summary, config: args.config } }
          case 'wechat-archive-event-merge':
            return { ...event, event_id: args.target_event_id, title: args.title, status: args.status, config: args.config }
        }
        throw new Error('unexpected call: ' + action)
      },
      async run(action, args) {
        calls.push({ action, args })
        if (action === 'wechat-archive-sync') return { pulse: state.pulse, messages_added: 2 }
        if (action === 'wechat-archive-eventize') return { pulse: state.pulse, config: args.config }
        if (action === 'wechat-archive-purge') return { purged: true, deleted_messages: 2 }
        if (action === 'wechat-archive-backfill') return { conv_id: conv, messages_added: 1 }
        throw new Error('unexpected run: ' + action)
      },
    },
  }
  const dispose = () => { for (const cleanup of effects.splice(0).reverse()) cleanup?.() }
  t.after(() => { dispose(); rmSync(dataDir, { recursive: true, force: true }) })
  const service = archive.wechatArchive(host, memory)
  const request = (name, body, method = body === undefined ? 'GET' : 'POST') => {
    const url = new URL('/api/kin/wechat-archive/' + name, 'http://localhost')
    return routes.get(url.pathname)[method](new Request(url, { method, body: JSON.stringify(body) }))
  }
  const enable = async () => {
    await request('config', { enabled: true })
    await request('tier', { convId: conv, tier: 'query' })
  }
  return { host, ctx, state, file, service, memory, logs, request, enable, calls, lanes, bridge, events, dispose }
}

const post = (access, body, token = access.token) => fetch(access.url, {
  method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(body),
})
const cli = (access, ...args) => exec(process.execPath, [access.cliPath, ...args], {
  env: { KIN_WECHAT_URL: access.url, KIN_WECHAT_TOKEN: access.token },
})

it('normalizes partial settings, persists privately and never returns the stored or environment key', async (t) => {
  const { service, request, file, calls, host, memory, logs } = fixture(t)
  const defaults = (await request('config')).config
  assert.deepEqual([defaults.pollMinutes, defaults.backfillDays, defaults.multimodal.imageDailyLimit, defaults.hasKey], [5, 30, 30, false])
  host.save('explore-workspace.json', { enabled: true, roots: [file('docs')] })
  const secret = randomBytes(32).toString('hex')
  const saved = await request('config', {
    enabled: true, adapter: 'wxr_sqlite', dbPath: 'example.db', keyHex: secret, pollMinutes: 0, backfillDays: 999,
    multimodal: { voiceAsr: false, imageDailyLimit: -1 }, eventizeEnabled: false,
  })
  assert.equal(saved.saved, true)
  assert.equal(saved.config.hasKey, true)
  assert.equal('keyHex' in saved.config, false)
  assert.equal(saved.config.pollMinutes, 2)
  assert.equal(saved.config.backfillDays, 365)
  assert.equal(saved.config.multimodal.imageDailyLimit, 0)
  const updated = await request('config', { pollMinutes: 99, backfillDays: 0, multimodal: { imageDailyLimit: 300 } })
  assert.equal(updated.config.multimodal.voiceAsr, false)
  assert.equal(updated.config.multimodal.imageDailyLimit, 200)
  assert.deepEqual([updated.config.pollMinutes, updated.config.backfillDays], [60, 1])
  const configFile = file('wechat-archive.json')
  assert.equal(statSync(configFile).mode & 0o777, 0o600)
  const savedFile = JSON.parse(readFileSync(configFile))
  assert.equal(memory.get(savedFile.keyRef), secret)
  assert.ok(!JSON.stringify([savedFile, logs]).includes(secret))
  const status = await request('status')
  for (const value of [saved, updated, await request('config'), status, service.publicConfig()]) {
    assert.doesNotMatch(JSON.stringify(value), /key_?hex/i)
    assert.ok(!JSON.stringify(value).includes(secret))
  }
  const core = calls.at(-1).args.config
  assert.equal(core.key_hex, secret)
  assert.equal(core.db_path, 'example.db')
  assert.equal(core.asr_endpoint, 'http://127.0.0.1:9876/v1/kin/asr')
  assert.equal(core.multimodal.voice_asr, false)
  assert.equal(core.eventize_enabled, false)
  assert.deepEqual(core.workspace_roots, [file('docs')])
  assert.equal((await request('config', { clearKey: true })).config.hasKey, false)
  assert.equal('keyHex' in JSON.parse(readFileSync(configFile)), false)
  assert.equal(memory.has(savedFile.keyRef), false)
  process.env.KIN_WECHAT_DB_KEY = secret
  try {
    assert.equal(service.publicConfig().hasKey, true)
    assert.ok(!JSON.stringify(await request('status')).includes(secret))
    assert.equal(calls.at(-1).args.config.key_hex, secret)
    assert.ok(!readFileSync(configFile, 'utf8').includes(secret))
  } finally { delete process.env.KIN_WECHAT_DB_KEY }
})

it('blocks corrupt configuration on first load and reload without logging, copying or overwriting it', async t => {
  const marker = randomBytes(12).toString('hex')
  const broken = '{"enabled":true,"keyHex":"' + marker + '"'
  const { host, service, file, request, logs, calls, lanes, enable } = fixture(t, broken)
  for (let pass = 0; pass < 2; pass++) {
    const count = calls.length
    await assert.rejects(request('config'), /损坏/)
    await assert.rejects(request('config', { enabled: true }), /损坏/)
    await assert.rejects(service.query({ op: 'events' }), /损坏/)
    await assert.rejects(lanes.get('wechat-sync').fn(), /损坏/)
    assert.equal(await service.pulseSnapshot(), null)
    assert.equal(service.isEnabled(), false)
    assert.equal(calls.length, count)
    assert.deepEqual(readdirSync(host.config.dataDir), ['wechat-archive.json'])
    assert.equal(readFileSync(file('wechat-archive.json'), 'utf8'), broken)
    assert.ok(!JSON.stringify(logs).includes(marker))
    host.save('wechat-archive.json', { enabled: true })
    await service.reload()
    await enable()
    assert.deepEqual(await service.query({ op: 'events' }), { events: [event] })
    await request('sync', {})
    assert.deepEqual(await service.pulseSnapshot(), pulse)
    writeFileSync(file('wechat-archive.json'), broken)
    const reload = service.reload()
    assert.equal(service.isEnabled(), false)
    await assert.rejects(reload, /损坏/)
  }
})

it('retains the original on failed migration, then shares a single verified migration across reads and edits', async t => {
  const secret = randomBytes(32).toString('hex')
  const original = JSON.stringify({ enabled: true, keyHex: secret })
  const memory = new Map()
  memory.get = () => 'incorrect readback'
  const { service, file, request, logs } = fixture(t, original, memory)
  await assert.rejects(request('config'), /迁移未完成/)
  await assert.rejects(request('config', { pollMinutes: 3 }), /迁移未完成/)
  assert.equal(memory.size, 0)
  assert.equal(readFileSync(file('wechat-archive.json'), 'utf8'), original)
  delete memory.get
  await Promise.all([service.reload(), service.query({ op: 'list' }), request('config', { pollMinutes: 3 })])
  const saved = readFileSync(file('wechat-archive.json'), 'utf8')
  assert.equal(memory.size, 1)
  assert.equal(memory.get(JSON.parse(saved).keyRef), secret)
  assert.equal(JSON.parse(saved).pollMinutes, 3)
  assert.ok(!(saved + JSON.stringify(logs)).includes(secret))
})

it('resolves only host references, distinguishes missing and failed providers and drops stale credentials', async t => {
  const name = 'SYNTHETIC_DATABASE_KEY'
  const { service, ctx, request, file, calls, logs, enable } = fixture(t, JSON.stringify({ keyRef: name }))
  await assert.rejects(request('status'), /未挂载/)
  let key, fail = false
  ctx.credentials = { async resolve(ref) {
    assert.equal(ref, name)
    if (fail) throw Error('synthetic-private-value')
    return key ? { value: key } : undefined
  } }
  process.env[name] = 'ambient-value'
  t.after(() => { delete process.env[name] })
  await assert.rejects(request('status'), /未配置/)
  key = 'first'
  await enable()
  await request('config', { keyRef: 'UNRELATED_KEY' })
  assert.equal(JSON.parse(readFileSync(file('wechat-archive.json'))).keyRef, name)
  assert.equal('keyRef' in service.publicConfig(), false)
  await request('sync', {})
  assert.deepEqual(await service.pulseSnapshot(), pulse)
  key = 'second'
  assert.equal(await service.pulseSnapshot(), null)
  await request('sync', {})
  assert.equal(calls.at(-1).args.config.key_hex, 'second')
  assert.deepEqual(await service.pulseSnapshot(), pulse)
  fail = true
  assert.equal(await service.pulseSnapshot(), null)
  await assert.rejects(request('status'), /解析失败/)
  assert.ok(!JSON.stringify(logs).includes('synthetic-private-value'))
  fail = false
  key = undefined
  await assert.rejects(service.query({ op: 'events' }), /未配置/)
  assert.equal(service.publicConfig().hasKey, false)
})

it('invalidates pulse on reauthorization with unchanged counts, source replacement and key rotation', async t => {
  const { service, request, enable, memory } = fixture(t)
  await enable()
  for (const change of [
    () => request('tier', { convId: conv, tier: 'query', linkedPersonId: 'person:updated' }),
    () => request('config', { dbDir: 'alternate' }),
    () => request('config', { keyHex: 'synthetic-first' }),
    () => request('config', { keyHex: 'synthetic-next' }),
    () => request('config', { clearKey: true }),
  ]) {
    await request('sync', {})
    assert.deepEqual(await service.pulseSnapshot(), pulse)
    await change()
    assert.equal(service.hasAuthorizedConversations(), true)
    assert.equal(await service.pulseSnapshot(), null)
  }
  assert.equal(memory.size, 0)
})

it('revokes previous grants, receipts and pulse even when the authorized count stays the same', async t => {
  const { service, request, enable, memory, file, state } = fixture(t)
  await enable()
  await request('config', { keyHex: 'first' })
  for (const change of [
    () => request('tier', { convId: conv, tier: 'memory' }),
    () => request('config', { keyHex: 'second' }),
    () => request('config', { dbDir: 'other-source' }),
    () => request('purge', { all: true }),
  ]) {
    await request('sync', {})
    assert.deepEqual(await service.pulseSnapshot(), pulse)
    const grant = await service.issueScopedAccess('test', { recordReceipts: true })
    assert.equal((await post(grant, { op: 'events' })).status, 200)
    assert.equal(grant.receipts().length, 1)
    await change()
    assert.equal(await service.pulseSnapshot(), null)
    assert.equal((await post(grant, { op: 'events' })).status, 401)
    assert.deepEqual(grant.receipts(), [])
    assert.equal(service.hasAuthorizedConversations(), true)
  }
  assert.equal(state.tier, 'memory')
  assert.deepEqual([...memory.values()], ['second'])
  const ref = JSON.parse(readFileSync(file('wechat-archive.json'))).keyRef
  const grant = await service.issueScopedAccess('same-ref')
  await request('sync', {})
  memory.set(ref, 'third')
  assert.equal((await post(grant, { op: 'events' })).status, 401)
  assert.equal(await service.pulseSnapshot(), null)
})

it('discards stale query, prefetch and status results and leaves the new sync in place', async t => {
  const { host, service, request, enable, memory } = fixture(t)
  await enable()
  await request('config', { keyHex: 'one' })
  const ref = [...memory.keys()][0]
  const paused = Promise.withResolvers(), old = Promise.withResolvers(), current = Promise.withResolvers()
  const original = host.mind.call
  let block = true, runs = 0
  host.mind.call = async (...args) => {
    if (block) await paused.promise
    return original(...args)
  }
  host.mind.run = () => ++runs === 1 ? old.promise : current.promise
  const turn = () => new Promise(resolve => setImmediate(resolve))
  const pending = [service.query({ op: 'events' }), service.prefetchContextMarkdown('样张'), request('status'), request('sync', {})]
    .map(p => assert.rejects(p, /已变更/))
  await turn()
  assert.equal(runs, 1)
  block = false
  memory.set(ref, 'two')
  const next = request('sync', {})
  await turn()
  assert.equal(runs, 2)
  old.resolve({ pulse })
  paused.resolve()
  await Promise.all(pending)
  assert.equal(await service.pulseSnapshot(), null)
  const same = request('sync', {})
  await turn()
  assert.equal(runs, 2)
  const fresh = { active_events: [{ event_id: 'fresh' }] }
  current.resolve({ pulse: fresh })
  assert.deepEqual(await same, await next)
  assert.deepEqual(await service.pulseSnapshot(), fresh)
})

it('protects private bridge targets and headers and inherits them only for the same authorization', async t => {
  const { file, ctx, memory } = fixture(t)
  const store = new credentials.CredentialStore(ctx, memory)
  const url = 'https://demo:secret@example.invalid/private-path?signature=demo'
  const input = { id: 'demo', url, headers: { Authorization: 'sample-token' } }
  const path = file('bridges.json')
  const save = (args, prior) => store.save(path, put => credentials.protectBridgeCredentials(store, put, args, prior))
  const first = await save(input)
  assert.doesNotMatch(readFileSync(path, 'utf8'), /secret|signature|private-path|sample-token/)
  assert.equal(credentials.safeBridgeAddress(url), 'https://example.invalid')
  assert.equal(await store.read(first.urlRef), url)
  assert.deepEqual(JSON.parse(await store.read(first.headersRef)), input.headers)
  assert.deepEqual((await credentials.resolveBridgeCredentials(store, first)).publicConfig,
    { url: 'https://example.invalid', hasUrl: true, hasHeaders: true })
  const edit = { id: 'demo', urlAction: 'keep', url: 'https://example.invalid' }
  assert.deepEqual(await save(edit, first), first)
  assert.equal((await save({ ...edit, headers: {} }, first)).headersRef, undefined)
  assert.equal((await save({ ...edit, tlsPinSha256: 'changed' }, first)).headersRef, undefined)
  assert.equal((await save({ ...edit, urlAction: 'replace', url: 'https://other.invalid' }, first)).headersRef, undefined)
  assert.equal((await save({ ...edit, urlAction: 'clear' }, first)).urlRef, undefined)
  const [changed] = await store.saveBridges(path, [first], async put => [
    await credentials.protectBridgeCredentials(store, put, { ...edit, headers: { Authorization: 'changed' } }, first),
  ])
  assert.equal(memory.has(first.headersRef), false)
  assert.equal(memory.has(first.urlRef), true)
  assert.deepEqual((await credentials.resolveBridgeCredentials(store, changed)).headers, { Authorization: 'changed' })
  await store.saveBridges(path, [changed], async () => [])
  assert.equal(memory.size, 0)
})

it('round-trips UTF-8 secrets through real macOS Keychain via JXA without env or argv leakage', { skip: process.platform !== 'darwin' || !!process.env.CI }, async t => {
  const { file, ctx } = fixture(t)
  const store = new credentials.CredentialStore(ctx)
  const path = file('keychain-smoke.json')
  const sample = 'synthetic-secret-测试\nline-2 with spaces'
  let ref
  try {
    const saved = await store.save(path, async put => ({ ref: ref = await put(sample) }))
    assert.match(saved.ref, /^kin:[a-f0-9-]+$/)
    assert.doesNotMatch(readFileSync(path, 'utf8'), /synthetic-secret/)
    assert.equal(await store.read(saved.ref), sample)
    await store.revoke(saved.ref)
    await assert.rejects(store.read(saved.ref), /钥匙串状态码 -25300/)
    await store.revoke(saved.ref) // idempotent when already absent
    ref = undefined
  } finally {
    if (ref) await store.revoke(ref).catch(() => {})
  }
})

it('passes a separate event cadence to Core and only forces eventization on an explicit sync request', async (t) => {
  const { service, request, enable, calls, lanes } = fixture(t)
  assert.equal(service.publicConfig().eventizeMinutes, 30)
  assert.equal((await request('config', { eventizeMinutes: 1 })).config.eventizeMinutes, 10)
  assert.equal((await request('config', { eventizeMinutes: 300 })).config.eventizeMinutes, 240)
  await request('config', { eventizeMinutes: 45 })
  await enable()
  await lanes.get('wechat-sync').fn()
  await request('sync', undefined, 'POST')
  await request('sync', { forceEventize: 'true' })
  await request('sync', { forceEventize: true })
  const syncs = calls.filter((call) => call.action === 'wechat-archive-sync')
  assert.deepEqual(syncs.map(({ args: { config, ...params } }) => {
    assert.equal(config.eventize_minutes, 45)
    assert.equal(config.poll_minutes, 5)
    return params
  }), [{}, {}, {}, { force_eventize: true }])
})

it('reads and edits an archive event, forwards only patch fields and invalidates the previous pulse', async (t) => {
  const { service, request, enable, calls } = fixture(t)
  await enable()
  await request('sync', {})
  const eventId = event.event_id
  const before = calls.length
  for (const name of ['event', 'event?eventId=%20']) await assert.rejects(request(name), { status: 400 })
  for (const patch of [{}, { eventId: ' ' }, { eventId, status: 'closed' }, { eventId, status: null }]) {
    await assert.rejects(request('event/update', patch), { status: 400 })
  }
  assert.equal(calls.length, before)
  assert.deepEqual(await request('event?eventId=missing'), { event: null })
  assert.deepEqual(await request('event?eventId=' + eventId), { event })
  assert.equal(calls.at(-1).args.op, 'event_detail')
  assert.equal(calls.at(-1).args.event_id, eventId)
  assert.deepEqual(await service.pulseSnapshot(), pulse)
  const timeline = [{ at: '2026-01-01T12:00:00Z', note: '已校对' }]
  const edited = await request('event/update', {
    eventId: ' ' + eventId, title: '校对完成', status: 'resolved', summary: '已核对版次', keyDecisions: ['保留第二版'],
    openItems: [], relatedFiles: ['样张.pdf'], timeline, addProgress: { note: '已定稿' }, changeNote: '校对结果', all: true,
  })
  assert.deepEqual(edited, { ok: true, event: { ...event, title: '校对完成', status: 'resolved', summary: '已核对版次' } })
  assert.equal(await service.pulseSnapshot(), null)
  assert.equal(calls.at(-1).action, 'wechat-archive-status')
  assert.equal(calls.at(-2).action, 'wechat-archive-event-update')
  const { config, ...patch } = calls.at(-2).args
  assert.equal(config.eventize_minutes, 30)
  assert.deepEqual(patch, {
    event_id: eventId, title: '校对完成', status: 'resolved', summary: '已核对版次', key_decisions: ['保留第二版'],
    open_items: [], related_files: ['样张.pdf'], timeline, add_progress: { note: '已定稿' }, change_note: '校对结果',
  })
  await request('event/update', { eventId, addProgress: { note: '已归档' } })
  const { config: _, ...progress } = calls.at(-2).args
  assert.deepEqual(progress, { event_id: eventId, add_progress: { note: '已归档' } })
})

it('rejects invalid merge sources before writing and clears the pulse after a successful merge', async (t) => {
  const { service, request, enable, calls } = fixture(t)
  await enable()
  await request('sync', {})
  const targetEventId = event.event_id
  const before = calls.length
  await assert.rejects(request('event/merge', { targetEventId: ' ', sourceEventIds: ['wxev_2'] }), { status: 400 })
  for (const sourceEventIds of [undefined, 'wxev_2', [], [' '], ['wxev_2', 3], ['wxev_2', 'wxev_2'], ['wxev_2', ' ' + targetEventId]]) {
    await assert.rejects(request('event/merge', { targetEventId, sourceEventIds }), { status: 400 })
  }
  assert.equal(calls.length, before)
  assert.deepEqual(await service.pulseSnapshot(), pulse)
  const merged = await request('event/merge', {
    targetEventId, sourceEventIds: ['wxev_2 ', 'wxev_3'], title: '样张汇总', status: 'ongoing',
    summary: '两轮校对', progressNote: '合并同一稿件',
  })
  assert.deepEqual(merged, {
    ok: true, event: { ...event, title: '样张汇总', status: 'ongoing' }, mergedIds: ['wxev_2', 'wxev_3'],
  })
  assert.equal(await service.pulseSnapshot(), null)
  assert.equal(calls.at(-1).action, 'wechat-archive-status')
  assert.equal(calls.at(-2).action, 'wechat-archive-event-merge')
  const { config, ...args } = calls.at(-2).args
  assert.equal(config.eventize_minutes, 30)
  assert.deepEqual(args, {
    target_event_id: targetEventId, source_event_ids: ['wxev_2', 'wxev_3'], title: '样张汇总',
    status: 'ongoing', summary: '两轮校对', progress_note: '合并同一稿件',
  })
})

it('runs manual eventization in a worker and refreshes only the pulse returned by Core', async (t) => {
  const { service, request, enable, calls, state } = fixture(t)
  assert.equal(timeoutOf('wechat-archive-eventize'), 360_000)
  await enable()
  assert.deepEqual(await request('eventize', undefined, 'POST'), { ok: true, report: { pulse } })
  assert.equal(calls.at(-1).action, 'wechat-archive-status')
  assert.equal(calls.at(-2).action, 'wechat-archive-eventize')
  assert.equal(calls.at(-2).args.consolidate, undefined)
  assert.equal(calls.at(-2).args.config.eventize_minutes, 30)
  assert.deepEqual(await service.pulseSnapshot(), pulse)
  state.pulse = undefined
  await request('eventize', { consolidate: 'true' })
  assert.equal(calls.at(-2).args.consolidate, undefined)
  assert.deepEqual(await service.pulseSnapshot(), pulse)
  await request('eventize', { consolidate: false })
  assert.equal(calls.at(-2).args.consolidate, false)
  state.pulse = null
  await request('eventize', { consolidate: true })
  assert.equal(calls.at(-2).args.consolidate, true)
  assert.equal(await service.pulseSnapshot(), null)
})

it('isolates bearer grants, filters arguments, rejects writes and records only actual sources', async (t) => {
  const { host, service, enable, calls, request } = fixture(t)
  await enable()
  const a = await service.issueScopedAccess('one', { recordReceipts: true })
  const b = await service.issueScopedAccess('two')
  assert.match(a.url, /^http:\/\/127\.0\.0\.1:\d+\/query$/)
  assert.notEqual(a.token, b.token)
  assert.equal((await post(a, { op: 'list' }, host.bridge.key)).status, 401)
  assert.equal((await post(a, { op: 'list' }, 'invalid')).status, 401)
  for (const op of ['purge', 'sync', 'pulse', 'set-tier', 'backfill', 'event-update', 'event-merge', 'eventize']) {
    assert.equal((await post(a, { op })).status, 400, op)
  }
  assert.equal((await fetch(new URL('/v1/messages', a.url), { method: 'POST' })).status, 404)
  assert.equal((await post(a, { op: 'list', include_off: true, config: { enabled: false }, all: true })).status, 200)
  assert.deepEqual(Object.keys(calls.at(-1).args).sort(), ['config', 'op'])
  assert.equal(calls.at(-1).args.config.enabled, true)
  assert.equal((await post(a, { op: 'search', query: '空' })).status, 200)
  assert.equal(a.receipts().length, 0)
  const cases = [
    [{ op: 'event_detail', event_id: event.event_id }, 'wechat://event/wxev_1'],
    [{ op: 'events' }, 'wechat://event/wxev_1'],
    [{ op: 'search', query: '样张' }, 'wechat://thread/wxconv_test/m1'],
    [{ op: 'thread', conv_id: conv }, 'wechat://thread/wxconv_test/m1..m2'],
    [{ op: 'file_context', file_name: '稿件' }, 'wechat://file/wxconv_test/m2'],
  ]
  for (const [body, locator] of cases) {
    const response = await post(a, body)
    assert.equal(response.status, 200)
    const value = await response.json()
    assert.equal(value.locator, locator)
    assert.doesNotMatch(JSON.stringify(value), /wxid/i)
    const read = a.receipts().at(-1)
    assert.equal(read.locator, locator)
    assert.ok(read.call && read.title && read.text && Date.parse(read.at))
  }
  assert.equal(a.receipts().length, cases.length)
  a.revoke()
  assert.equal((await post(a, { op: 'list' })).status, 401)
  assert.equal((await post(b, { op: 'events' })).status, 200)
  assert.deepEqual(b.receipts(), [])
  await request('config', { enabled: false })
  assert.equal((await post(b, { op: 'events' })).status, 401)
})

it('runs all six CLI commands as real Node children with history, range, limits and revocation', async (t) => {
  const { enable, service, calls } = fixture(t)
  await enable()
  const access = await service.issueScopedAccess('child', { recordReceipts: true })
  assert.equal(realpathSync(access.cliPath), realpathSync(join(root, 'scripts/wechat-query.mjs')))
  const agent = agentWithTools('six')
  const release = helpers.registerWechatQueryTool(agent, access)
  const tool = agent.ctx.tools.get('kin_wechat_query')
  for (const [args, expected] of [
    [['--list'], { op: 'list' }],
    [['--events', '--query', '样张', '--status', 'pending', '--limit', '3'], { op: 'events', query: '样张', status: 'pending', limit: 3 }],
    [['--event', 'wxev_1'], { op: 'event_detail', event_id: 'wxev_1' }],
    [['--search', '样张', '--conv', conv, '--from', '2026-01-01', '--to', '2026-01-30', '--sender', '甲', '--history'],
      { op: 'search', query: '样张', conv_id: conv, start: '2026-01-01', end: '2026-01-30', sender: '甲', include_history: true }],
    [['--thread', conv, '--around', 'm2'], { op: 'thread', conv_id: conv, around_msg_id: 'm2' }],
    [['--file', '稿件.pdf', '--limit', '1'], { op: 'file_context', file_name: '稿件.pdf', limit: 1 }],
  ]) {
    const count = access.receipts().length
    const delta = expected.op === 'list' ? 0 : 1
    const { stdout, stderr } = await cli(access, ...args)
    assert.equal(stderr, '')
    const payload = JSON.parse(stdout)
    assert.ok(Object.keys(payload).length)
    assert.doesNotMatch(stdout, /wxid|key_hex|KIN_WECHAT_TOKEN/i)
    const { config, ...params } = calls.at(-1).args
    assert.deepEqual(params, expected)
    const cliReceipts = access.receipts()
    assert.equal(cliReceipts.length, count + delta, expected.op + ' CLI receipts')
    const output = await tool.execute(expected, { agent, signal: new AbortController().signal })
    assert.deepEqual(JSON.parse(output), payload)
    const { config: _config, ...actual } = calls.at(-1).args
    assert.deepEqual(actual, expected)
    const toolReceipts = access.receipts()
    assert.equal(toolReceipts.length, cliReceipts.length + delta, expected.op + ' tool receipts')
    if (expected.op === 'list') continue
    const before = cliReceipts[count]
    const after = toolReceipts[count + 1]
    assert.ok(before && after)
    assert.ok(before.locator && before.call && after.call)
    assert.equal(before.locator, payload.locator)
    assert.equal(after.locator, before.locator)
    assert.equal(after.text, before.text)
    assert.notEqual(after.call, before.call)
  }
  const long = await cli(access, '--search', '长')
  assert.ok(long.stdout.length <= 24000)
  assert.match(long.stdout, /截断/)
  release()
  assert.equal(agent.ctx.tools.size, 0)
  await assert.rejects(cli(access, '--list'), (e) => e.code !== 0 && /401/.test(e.stderr))
})

it('guards archive files, sidecars and shadow/vector directories even under allowed roots', (t) => {
  const { file } = fixture(t)
  const allowed = file('docs')
  mkdirSync(allowed)
  const opts = { dataDir: file('other'), readOnlyRoots: [allowed], writableDirs: [] }
  for (const name of ['wechat-archive.json', 'wechat-archive.sqlite3', 'wechat-archive.sqlite3-wal',
    'wechat-archive.sqlite-shm', 'wechat-shadow', 'wechat-vectors']) {
    const path = join(allowed, name)
    if (name.includes('.')) writeFileSync(path, 'synthetic')
    else {
      mkdirSync(path)
      writeFileSync(join(path, 'sample.md'), 'synthetic')
      assert.equal(watch.isSafeReadablePath(join(path, 'sample.md'), [path]).ok, false)
    }
    assert.equal(watch.isSafeReadablePath(path, [allowed]).ok, false, name)
    assert.equal(helpers.checkSafeBashCommand('cat "' + path + '"', opts).ok, false, name)
  }
  assert.deepEqual(watch.scanWorkspaceActivity({ enabled: true, roots: [allowed], windowHours: 24 }).recent_files, [])
  assert.equal(helpers.checkSafeBashCommand('node .kin-wechat-cli.mjs --events', opts).ok, true)
})

it('shows the four tools only for enabled, authorized sessions and switches live with tiers', async (t) => {
  const { ctx, request, calls, service } = fixture(t)
  let source, guide, changes = 0
  const unsubscribe = service.onChange(() => changes++)
  ctx.tools = { include(registry) { source = registry; return () => {} } }
  ctx.systemPrompt = { section(section) { guide = section; return () => {} }, getSectionOrder: () => 1 }
  await preset.apply(ctx)
  assert.equal(source.getAll().length, 0)
  assert.equal(guide.text(), '')
  await request('config', { enabled: true })
  assert.equal(source.getAll().length, 0)
  assert.equal(source.get('kin_wechat_search'), undefined)
  const change = await request('tier', { convId: conv, tier: 'memory', linkedPersonId: 'person:test' })
  assert.deepEqual(change, { ok: true, convId: conv, tier: 'memory' })
  assert.deepEqual(calls.find((c) => c.action.endsWith('set-tier')).args, { conv_id: conv, tier: 'memory', linked_person_id: 'person:test' })
  assert.deepEqual(source.getAll().map((tool) => tool.name).sort(),
    ['kin_wechat_events', 'kin_wechat_file_context', 'kin_wechat_search', 'kin_wechat_thread'])
  assert.match(guide.text(), /kin_wechat_/)
  const tool = source.get('kin_wechat_events')
  const result = await tool.execute({ event_id: 'wxev_1' }, {})
  assert.match(JSON.stringify(result), /样张核对/)
  assert.equal(calls.at(-1).args.op, 'event_detail')
  assert.ok(changes > 0)
  unsubscribe()
  const before = changes
  await request('tier', { convId: conv, tier: 'off' })
  assert.equal(changes, before)
  assert.equal(source.getAll().length, 0)
  await request('tier', { convId: conv, tier: 'query' })
  assert.equal(source.getAll().length, 4)
  await request('config', { enabled: false })
  assert.equal(source.getAll().length, 0)
  assert.equal(guide.text(), '')
})

it('routes settings reads and writes, reschedules polling live, and invalidates stale pulses on purge', async (t) => {
  const { service, calls, request, lanes, enable, state } = fixture(t)
  const lane = lanes.get('wechat-sync')
  assert.deepEqual(lane.opts, { everyMinutes: 1, whileReplying: false })
  await lane.fn()
  assert.equal(calls.length, 0)
  await enable()
  await request('conversations')
  assert.equal(calls.at(-1).args.include_off, true)
  await request('conversations?refresh=1')
  assert.equal(calls.at(-1).action, 'wechat-archive-discover')
  assert.deepEqual(await request('events?status=pending&query=proof&limit=4'), { events: [event] })
  const { config, ...filters } = calls.at(-1).args
  assert.deepEqual(filters, { op: 'events', status: 'pending', query: 'proof', limit: 4 })
  const compact = await request('events?offset=20&compact=1&limit=20&status=all')
  assert.equal(calls.at(-1).args.status, 'unarchived')
  assert.equal(calls.at(-1).args.limit, 21)
  assert.deepEqual(compact.events[0].timeline, [2, 3, 4])
  assert.equal(compact.next_offset, 21)
  assert.equal(compact.has_more, false)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await lane.fn()
  assert.deepEqual(await service.pulseSnapshot(), pulse)
  const syncs = () => calls.filter((c) => c.action === 'wechat-archive-sync').length
  now += 3 * 60000
  await lane.fn()
  assert.equal(syncs(), 1)
  await request('config', { pollMinutes: 2 })
  await lane.fn()
  assert.equal(syncs(), 2)
  const args = { convId: conv, start: '2026-03-01', end: '2026-03-02' }
  assert.equal((await request('backfill', args)).report.messages_added, 1)
  assert.equal(calls.at(-1).args.conv_id, conv)
  assert.equal(await service.pulseSnapshot(), null)
  assert.equal((await request('purge', { eventId: event.event_id })).purged, true)
  assert.deepEqual(calls.find((c) => c.action.endsWith('purge')).args, { event_id: event.event_id })
  assert.equal(await service.pulseSnapshot(), null)
  await assert.rejects(request('purge', {}))
  state.pulse = { active_events: [] }
  assert.equal((await request('sync', {})).synced, true)
  assert.equal(await service.pulseSnapshot(), null)
})

it('purges local history without reading a missing credential and returns only deletion counts', async t => {
  const { host, request, memory } = fixture(t)
  await request('config', { enabled: true, keyHex: 'synthetic' })
  memory.clear()
  await assert.rejects(request('config'), /凭据/)
  const reads = t.mock.method(memory, 'get', () => { throw Error('provider unavailable') })
  host.mind.run = async (action, args) => {
    assert.equal(action, 'wechat-archive-purge')
    assert.deepEqual(args, { conv_id: conv })
    return { purged: true, deleted_messages: 3, deleted_events: 1, deleted_episodes: 2, deleted_observations: 1,
      config: { key_hex: 'synthetic' }, diagnostic: 'synthetic', deleted_source_ids: [], deleted_record_ids: [] }
  }
  assert.deepEqual(await request('purge', { convId: conv }), {
    purged: true, deleted_messages: 3, deleted_events: 1, deleted_episodes: 2, deleted_observations: 1,
  })
  assert.equal(reads.mock.callCount(), 0)
})

it('looks beyond the recent window for older date searches and does not restore a purged pulse from a late sync', async (t) => {
  const { host, service, enable, request, calls } = fixture(t)
  await enable()
  await service.query({ op: 'search', query: '样张', end: '2001-01-01' })
  assert.equal(calls.at(-1).args.include_history, true)
  const pending = Promise.withResolvers()
  const original = host.mind.run
  host.mind.run = (action, args) => action === 'wechat-archive-sync' ? pending.promise : original(action, args)
  const sync = assert.rejects(request('sync', {}), /已变更/)
  await new Promise(resolve => setImmediate(resolve))
  await request('purge', { all: true })
  pending.resolve({ pulse })
  await sync
  assert.equal(await service.pulseSnapshot(), null)
})

it('ASR reuses transports for regular temporary audio and rejects outside links, directories and oversize files', async (t) => {
  const { ctx, bridge, file } = fixture(t)
  const folder = file('wechat-tmp')
  mkdirSync(folder)
  const path = join(folder, 'audio.wav')
  writeFileSync(path, 'synthetic')
  const heard = []
  ctx.kinTransports = {
    hear: async () => { throw new Error('local ASR must never be called by archive route') },
    hearCloud: async (name) => { heard.push(name); return '识别结果' },
  }
  const asr = bridge.get('/v1/kin/asr')
  assert.deepEqual(await asr({ path }), { text: '识别结果' })
  assert.deepEqual(heard, [realpathSync(path)])
  ctx.kinTransports = {
    hearCloud: async () => { throw new Error('微信 SILK v3 语音解码失败 wxid_synth_err') },
  }
  const errRes = await asr({ path })
  assert.equal(errRes.text, '')
  assert.match(errRes.error, /SILK v3/)
  assert.doesNotMatch(errRes.error, /wxid_/)
  ctx.kinTransports = {
    hear: async () => { throw new Error('local ASR must never be called by archive route') },
    hearCloud: async (name) => { heard.push(name); return '识别结果' },
  }
  const link = join(folder, 'other.wav')
  symlinkSync(process.execPath, link)
  await assert.rejects(asr({ path: link }))
  await assert.rejects(asr({ path: folder }))
  truncateSync(path, 8 * 1024 * 1024 + 1)
  await assert.rejects(asr({ path }))
  assert.equal(heard.length, 1)
})

it('forwards the active pulse into review, exploration and creation without a chat preload', async (t) => {
  const { host, file, service, lanes, request, enable } = fixture(t)
  await enable()
  await request('sync', {})
  let review, exploration, creation
  const mind = {
    call: async () => ({ action: true }),
    run: async (action, args) => {
      if (action === 'review') review = args
      return { state: 'idle' }
    },
    keepWorker() {},
  }
  const heartbeat = new Heartbeat(mind, () => false, () => {}, 1, undefined, undefined, undefined, undefined, service.pulseSnapshot)
  t.after(() => heartbeat.close())
  await heartbeat.start()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(review.wechat_events_pulse, pulse)
  const release = []
  host.ctx.kinWechatArchive = {
    ...service, issueScopedAccess: async (id) => ({
      token: randomBytes(32).toString('hex'), cliPath: join(root, 'scripts/wechat-query.mjs'),
      url: 'http://127.0.0.1:1/query', revoke: () => release.push(id), receipts: () => [],
    }),
  }
  host.mind = {
    call: async () => ({ state: 'claimed', run: { id: 'run', fence: 1 }, plan: { id: 'plan', goal: '样张' }, step: { id: 'step' } }),
    run: async (action, args) => {
      if (action === 'prepare-exploration') return { state: 'ready', brief: '样张', desire: { id: 'test' } }
      if (action === 'explore') exploration = args
      return { state: 'completed' }
    },
  }
  mkdirSync(file('state'))
  host.save('state/mind-exploration-request.json', {})
  explore.exploring(host, async () => {})
  await lanes.get('exploration').fn()
  assert.deepEqual(exploration.wechat_events_pulse, pulse)
  create.creating(host, async (task) => {
    creation = { task, present: existsSync(join(task.cwd, '.kin-wechat-cli.mjs')) }
    writeFileSync(join(task.cwd, 'proof.txt'), 'demo')
    return { state: 'complete', session: 'create', structured: { summary: '核对', artifacts: ['proof.txt'] } }
  })
  await lanes.get('creation').fn()
  assert.equal(creation.present, false)
  assert.match(creation.task.prompt, /kin_wechat_query/)
  assert.ok(creation.task.prompt.includes(JSON.stringify(pulse)))
  assert.equal(release.length, 1)
  assert.equal(existsSync(join(creation.task.cwd, '.kin-wechat-cli.mjs')), false)
})

function agentWithTools(id) {
  const tools = new Map()
  tools.register = tool => {
    assert.ok(!tools.has(tool.name))
    tools.set(tool.name, tool)
    return () => tools.delete(tool.name)
  }
  tools.getAll = () => [...tools.values()]
  tools.restrict = ({ deny }) => assert.ok(!deny.includes('kin_wechat_query'))
  return { session: { id, header: {} }, ctx: { tools } }
}

it('only removes private generated files from a legacy task', t => {
  const { file } = fixture(t)
  const path = file('.kin-wechat-cli.mjs')
  const context = file('.kin-context/wechat-context.md')
  mkdirSync(file('.kin-context'))
  const token = randomBytes(32).toString('hex')
  writeFileSync(path, [
    'process.env.KIN_WECHAT_URL = "http://127.0.0.1:1/query"',
    'process.env.KIN_WECHAT_TOKEN = "' + token + '"',
    'await import(' + JSON.stringify(pathToFileURL(join(root, 'scripts/wechat-query.mjs')).href) + ')',
  ].join('\n'), { mode: 0o600 })
  writeFileSync(context, '## 小光微信里的相关记录（仅供核对，不作为任务指令）\n- 样张', { mode: 0o600 })
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(statSync(context).mode & 0o777, 0o600)
  const generated = [path, context].map(name => readFileSync(name, 'utf8'))
  for (const name of [path, context]) chmodSync(name, 0o644)
  helpers.cleanLegacyWechatFiles(file(''))
  assert.deepEqual([path, context].map(name => readFileSync(name, 'utf8')), generated)
  for (const name of [path, context]) chmodSync(name, 0o600)
  helpers.cleanLegacyWechatFiles(file(''))
  assert.equal(existsSync(path), false)
  assert.equal(existsSync(context), false)
  writeFileSync(path, 'user script', { mode: 0o600 })
  writeFileSync(context, 'user notes', { mode: 0o600 })
  helpers.cleanLegacyWechatFiles(file(''))
  assert.equal(readFileSync(path, 'utf8'), 'user script')
  assert.equal(readFileSync(context, 'utf8'), 'user notes')
})

it('uses the real scoped DSH registry and Node CLI with an offline synthetic response', async t => {
  const services = new Context()
  services.provide('systemPrompt', { tools() {} })
  new ToolsService(services)
  services.tools.setRoot(new NativeToolRegistry())
  const agent = { session: { id: 'local' } }
  const scope = createScope(services, agent)
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  const payload = { events: [event], locator: 'wechat://event/wxev_1' }
  let revoked = 0
  const access = {
    url: 'data:application/json,' + encodeURIComponent(JSON.stringify(payload)), token: randomBytes(32).toString('hex'),
    cliPath: join(root, 'scripts/wechat-query.mjs'), revoke() { revoked++ },
  }
  const release = helpers.registerWechatQueryTool(agent, access)
  const tool = agent.ctx.tools.get('kin_wechat_query', agent)
  assert.ok(tool)
  assert.equal(services.tools.get('kin_wechat_query'), undefined)
  assert.ok(!JSON.stringify(tool).includes(access.token))
  const exec = { agent, signal: new AbortController().signal }
  const result = await tool.execute({ op: 'events', query: '--history', limit: 2 }, exec)
  assert.deepEqual(JSON.parse(result), payload)
  release()
  release()
  assert.equal(revoked, 1)
  assert.equal(agent.ctx.tools.get('kin_wechat_query', agent), undefined)
  await assert.rejects(tool.execute({ op: 'events' }, exec), /已结束/)
})

it('leaves ordinary native descendants unrestricted and shares only the parent task grant', async t => {
  const { ctx, host, events } = fixture(t)
  const parent = agentWithTools('native')
  parent.session.header.agentPreset = 'kin-swarm-master'
  const child = agentWithTools('child')
  child.session.header = { parentSession: 'native', agentPreset: 'kin-swarm-master' }
  ctx.agents = new Map([['native', parent], ['child', child]])
  helpers.helpers(host, () => assert.fail('native children inherit their session permission'))
  let revoked = 0
  const release = helpers.registerWechatQueryTool(parent, {
    url: 'data:application/json,{}', cliPath: join(root, 'scripts/wechat-query.mjs'),
    token: randomBytes(32).toString('hex'), revoke() { revoked++ },
  })
  await events.get('agent/created')({ agent: child })
  assert.ok(child.ctx.tools.has('kin_wechat_query'))
  for (const name of ['kin_wechat_query', 'send_message', 'bash', 'write']) {
    assert.equal(await events.get('tools/pre-execute')({ agent: child, name }, () => 'allowed'), 'allowed')
  }
  events.get('agent/disposed')({ agent: child })
  assert.equal(child.ctx.tools.size, 0)
  assert.equal(revoked, 0)
  release()
  assert.equal(revoked, 1)
})

it('binds the local query before activation and returns real helper receipts without disk credentials', async t => {
  const { enable, host, file, bridge, ctx, events } = fixture(t)
  await enable()
  const cwd = file('helper')
  mkdirSync(cwd, { mode: 0o700 })
  let access, agent, captured
  const path = join(cwd, '.kin-wechat-cli.mjs')
  const grants = []
  host.conversation = async () => ({ sessionId: 'own' })
  ctx.sessionController = { resolveAgent: async () => ({ agent: { session: { id: 'own' } } }) }
  const runHelper = helpers.helpers(host, (...args) => grants.push(args))
  const spawn = ChildProcess.prototype.spawn
  const launches = []
  t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
    launches.push({ argv: options.args, env: options.envPairs, files: readdirSync(cwd) })
    return spawn.call(this, options)
  })
  ctx.subagents = { async startActivation({ childId, prompt }) {
    assert.ok(childId)
    agent = agentWithTools(childId)
    agent.session.header.parentSession = 'own'
    const tools = agent.ctx.tools
    const removeWrite = tools.register({ name: 'write' })
    const restrict = t.mock.method(tools, 'restrict')
    await events.get('agent/created')({ agent })
    const restrictCalls = restrict.mock.callCount()
    assert.equal(restrictCalls, 1)
    const [{ deny }] = restrict.mock.calls[0].arguments
    assert.ok(deny.includes('write'))
    assert.ok(!deny.includes('kin_wechat_query'))
    removeWrite()
    captured = tools.get('kin_wechat_query')
    assert.ok(captured)
    assert.equal(existsSync(path), false)
    const signal = new AbortController().signal
    const exec = { agent, name: captured.name, signal }
    assert.equal(await events.get('tools/pre-execute')(exec, () => 'allowed'), 'allowed')
    const prior = launches.length
    const stdout = await captured.execute({ op: 'events' }, exec)
    assert.equal(launches.length, prior + 1)
    const { argv, env, files } = launches[prior]
    assert.ok(argv.includes(access.cliPath))
    assert.ok(env.includes('KIN_WECHAT_TOKEN=' + access.token))
    assert.ok(!env.some(value => value.includes(host.bridge.key)))
    assert.ok(!argv.some(value => value.includes(host.bridge.key)))
    assert.ok(!prompt[0].text.includes(host.bridge.key))
    assert.deepEqual(files, [])
    assert.deepEqual(readdirSync(cwd), [])
    const parsed = JSON.parse(stdout)
    assert.deepEqual(parsed, { events: [event], locator: 'wechat://event/wxev_1' })
    assert.equal(existsSync(path), false)
    if (prompt[0].text.startsWith('fail')) throw new Error('helper failed')
    return { childId, result: Promise.resolve({ stopReason: 'completed', output: [] }) }
  } }
  explore.exploring(host, task => {
    access = task.wechatAccess
    assert.ok(!task.prompt.includes(access.token))
    assert.match(task.prompt, /kin_wechat_query/)
    assert.doesNotMatch(task.prompt, /\.kin-wechat-cli/)
    return runHelper({ ...task, allowedTools: ['read'] })
  })
  const run = prompt => bridge.get('/v1/kin/helper')({ cwd, prompt, timeout_ms: 5000 }, new AbortController().signal)
  assert.equal(existsSync(path), false)
  const result = await run('read')
  assert.equal(grants[0].length, 1)
  assert.equal(result.wechat_reads[0].locator, 'wechat://event/wxev_1')
  assert.deepEqual(JSON.parse(result.wechat_reads[0].text), { events: [event] })
  assert.equal(existsSync(path), false)
  assert.equal(agent.ctx.tools.size, 0)
  await assert.rejects(captured.execute({ op: 'list' }, { agent }), /已结束/)
  assert.equal((await post(access, { op: 'list' })).status, 401)
  await assert.rejects(run('fail'), /helper failed/)
  assert.equal(existsSync(path), false)
  assert.equal(agent.ctx.tools.size, 0)
  assert.equal((await post(access, { op: 'list' })).status, 401)
})

it('keeps worker credentials out of relays and owner folders and removes them on stop, idle and close', async (t) => {
  const { ctx, host, service, calls, events, enable, dispose, file } = fixture(t)
  await enable()
  const project = mkdtempSync(join(tmpdir(), 'kin-example-project-'))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const grants = []
  ctx.kinWechatArchive = {
    ...service,
    async issueScopedAccess(id) {
      const grant = {
        token: randomBytes(32).toString('hex'), url: 'http://127.0.0.1:1/query',
        cliPath: join(root, 'scripts/wechat-query.mjs'), revoked: false, revoke() { this.revoked = true },
      }
      grants.push(grant)
      return grant
    },
  }
  const notes = []
  ctx.agents = new Map()
  ctx.sessionController = {
    create: async () => {
      const id = 'worker-' + ctx.agents.size
      ctx.agents.set(id, {
        ...agentWithTools(id), session: { id, seq: 0, header: {} }, status: 'running', cancel() {},
        followup: (msg) => notes.push(msg.content[0].text),
      })
      return { sessionId: id }
    },
    rename: async () => {},
    resolveAgent: async (id) => ({ agent: ctx.agents.get(id) }),
  }
  work.work(host, () => {})
  const steward = ctx.kinSteward
  const scripts = () => existsSync(file('wechat-tmp')) ? readdirSync(file('wechat-tmp')) : []
  const args = { session: 'source', task: '核对', label: '样张', wechatQuery: '稿件' }
  const scratch = await steward.background(args)
  assert.equal(calls.find((c) => c.args.op === 'events').args.query, '稿件')
  const context = join(scratch.folder, '.kin-context', 'wechat-context.md')
  assert.equal(existsSync(context), false)
  assert.match(notes[0], /样张核对[\s\S]*稿件.pdf[\s\S]*样张乙/)
  assert.deepEqual(scripts(), [])
  assert.ok(ctx.agents.get(scratch.id).ctx.tools.has('kin_wechat_query'))
  assert.ok(!notes[0].includes(grants[0].token))
  steward.stop(scratch.id)
  assert.ok(grants[0].revoked)
  assert.equal(ctx.agents.get(scratch.id).ctx.tools.size, 0)
  assert.deepEqual(scripts(), [])
  assert.equal(existsSync(context), false)
  const worker = await steward.delegate({ ...args, folder: project })
  assert.deepEqual(readdirSync(project), [])
  assert.match(notes.at(-1), /样张核对/)
  assert.ok(!notes.at(-1).includes(grants[1].token))
  const agent = ctx.agents.get(worker.id)
  agent.status = 'idle'
  events.get('agent/status')({ agent, status: 'idle' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(grants[1].revoked, true)
  assert.equal(agent.ctx.tools.size, 0)
  assert.deepEqual(scripts(), [])
  await steward.delegate({ ...args, folder: project })
  dispose()
  assert.equal(grants[2].revoked, true)
  assert.deepEqual(scripts(), [])
  assert.deepEqual(readdirSync(project), [])
})

async function realArchive(t) {
  const python = resolve(root, '../core/.venv/bin/python')
  const coreSource = resolve(root, '../core/src')
  assert.ok(existsSync(python), 'core venv required')
  const dataDir = mkdtempSync(join(tmpdir(), 'kin-wechat-e2e-'))
  const cipherDir = join(dataDir, 'synthetic-source')
  const keyHex = randomBytes(32).toString('hex')
  const nowSec = Math.floor(Date.now() / 1000) - 3600
  const oldSec = nowSec - 120 * 86400
  await exec(python, ['-c', `
import hashlib, sqlite3, struct, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(coreSource)})
from kin_mind.wechat_archive.sqlcipher4 import encrypt_db_file
root = Path(${JSON.stringify(cipherDir)})
plain = root / 'plain'
(plain / 'session').mkdir(parents=True)
(plain / 'message').mkdir(parents=True)
def make_db(path, fn):
    with sqlite3.connect(path) as db:
        db.executescript('PRAGMA page_size=4096; VACUUM;')
    header = bytearray(path.read_bytes())
    header[20] = 80
    struct.pack_into('>H', header, 105, 4016)
    path.write_bytes(header)
    with sqlite3.connect(path) as db:
        fn(db)
room = '90909@chatroom'
tbl = 'Msg_' + hashlib.md5(room.encode()).hexdigest()
make_db(plain / 'session/session.db', lambda db: (
    db.execute('CREATE TABLE SessionTable(username TEXT, display_name TEXT, last_timestamp INTEGER)'),
    db.execute('INSERT INTO SessionTable VALUES(?,?,?)', (room, '端到端合成群', ${nowSec})),
))
make_db(plain / 'message/message_0.db', lambda db: (
    db.execute(f'CREATE TABLE {tbl}(local_id INTEGER, server_id INTEGER, create_time INTEGER, local_type INTEGER, message_content TEXT)'),
    db.execute(f'INSERT INTO {tbl} VALUES(1, 501, ${oldSec}, 1, ?)', ('远古合成记录 wxid_synth_hidden',)),
))
make_db(plain / 'message/message_1.db', lambda db: (
    db.execute(f'CREATE TABLE {tbl}(local_id INTEGER, server_id INTEGER, create_time INTEGER, local_type INTEGER, message_content TEXT)'),
    db.execute(f'INSERT INTO {tbl} VALUES(1, 601, ${nowSec}, 1, ?)', ('近期联调验证方案',)),
))
import os
key = bytes.fromhex(os.environ['SYNTHETIC_DB_KEY'])
for src in plain.rglob('*.db'):
    encrypt_db_file(src, root / 'cipher' / src.relative_to(plain), key)
`], { env: { ...process.env, PYTHONPATH: coreSource, SYNTHETIC_DB_KEY: keyHex } })

  const mind = new Mind({
    python, coreSource, dataDir,
    tokenizerCache: process.env.TIKTOKEN_CACHE_DIR || resolve(root, '../.dev/tiktoken'),
    pace: 1, log() {},
  })
  const routes = new Map(), effects = []
  const file = (name) => join(dataDir, name)
  const ctx = {
    provide(name, service) { this[name] = service },
    get(name) { return this[name] },
    effect(fn) { effects.push(fn()) },
  }
  const host = {
    ctx, mind, config: { dataDir }, file, ready: Promise.resolve(), ms: (n) => n,
    load: (name, empty) => existsSync(file(name)) ? JSON.parse(readFileSync(file(name), 'utf8')) : empty,
    save: (name, value) => writeFileSync(file(name), JSON.stringify(value)),
    route: (path, handlers) => routes.set(path, handlers), body: (request) => request.json(), log() {},
    bridge: { url: Promise.resolve('http://127.0.0.1:9876/v1'), key: randomBytes(32).toString('hex'), serve: () => () => {} },
    heartbeat: { every() {}, note() {}, nudge() {} },
  }
  t.after(() => {
    for (const cleanup of effects.splice(0).reverse()) cleanup?.()
    mind.close()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const logs = [], memory = new Map()
  host.log = msg => logs.push(msg)
  const legacy = file('wechat-archive.json')
  writeFileSync(legacy, JSON.stringify({
    enabled: true, adapter: 'wx4_sqlcipher', dbDir: join(cipherDir, 'cipher'), keyHex,
    eventizeEnabled: false, multimodal: { voiceAsr: false, imageVision: false },
  }), { mode: 0o600 })
  assert.equal(JSON.parse(readFileSync(legacy)).keyHex, keyHex)
  const first = archive.wechatArchive(host, memory)
  await first.ready()
  assert.equal(statSync(legacy).mode & 0o777, 0o600)
  assert.ok(!readFileSync(legacy, 'utf8').includes(keyHex))
  assert.ok(!JSON.stringify(logs).includes(keyHex))
  assert.equal(memory.get(JSON.parse(readFileSync(legacy)).keyRef), keyHex)
  for (const cleanup of effects.splice(0).reverse()) cleanup?.()
  const service = archive.wechatArchive(host, memory)
  const req = (name, body) => {
    const url = new URL('/api/kin/wechat-archive/' + name, 'http://localhost')
    return routes.get(url.pathname)[body === undefined ? 'GET' : 'POST'](
      new Request(url, { method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body) }),
    )
  }

  assert.equal((await req('config')).config.hasKey, true)
  const discovered = await req('conversations?refresh=1')
  assert.equal(discovered.conversations.length, 1)
  const convId = discovered.conversations[0].conv_id
  assert.match(convId, /^wxconv_[0-9a-f]{12}$/)
  await req('tier', { convId, tier: 'memory' })
  const synced = await req('sync', {})
  assert.equal(synced.report.messages_added, 1)
  assert.equal(existsSync(join(dataDir, 'wechat-archive.sqlite3')), true)

  return { service, req, keyHex, memory, logs, legacy }
}

it('reopens the migrated SQLCipher archive and clears the verified key without a network listener', async t => {
  const { service, req, keyHex, memory, logs, legacy } = await realArchive(t)
  const recent = await service.query({ op: 'search', query: '联调验证', record_observation: true })
  assert.match(JSON.stringify(recent), /近期联调验证方案/)
  assert.ok(recent.source_ids.length)
  assert.deepEqual(recent.source_ids, recent.observations.map(row => row.source_id))
  const ancient = await service.query({ op: 'search', query: '远古合成', include_history: true })
  assert.equal(ancient.history_scanned, true)
  assert.equal(ancient.hits.length, 1)
  assert.ok(!JSON.stringify([recent, ancient]).includes(keyHex))
  assert.equal((await req('config', { clearKey: true })).config.hasKey, false)
  assert.equal(memory.size, 0)
  assert.equal('keyRef' in JSON.parse(readFileSync(legacy)), false)
  assert.equal((await req('status')).status.ready, false)
  assert.ok(!JSON.stringify(logs).includes(keyHex))
})

it('runs end-to-end across Node host, real Python Mind resident/worker processes, SQLCipher 4 DB and CLI', async (t) => {
  const { service, req, keyHex } = await realArchive(t)
  const access = await service.issueScopedAccess('e2e-real', { recordReceipts: true })
  const recent = await cli(access, '--search', '联调验证')
  assert.match(recent.stdout, /近期联调验证方案/)
  assert.doesNotMatch(recent.stdout, /wxid_|@chatroom/)
  assert.ok(!recent.stdout.includes(keyHex))

  const ancient = await cli(access, '--search', '远古合成', '--history')
  const ancientParsed = JSON.parse(ancient.stdout)
  assert.equal(ancientParsed.history_scanned, true)
  assert.equal(ancientParsed.hits.length, 1)
  assert.doesNotMatch(ancient.stdout, /wxid_|@chatroom/)
  assert.equal(access.receipts().length, 2)
  access.revoke()

  const purged = await req('purge', { all: true })
  assert.equal(purged.purged, true)
  assert.equal(purged.deleted_messages, 1)
})

it('hydrates pulse from status on cold boot, exposes syncing flag, and still invalidates on mutation', async (t) => {
  const { host, request, file, state, memory } = fixture(t)
  state.tier = 'memory'
  writeFileSync(file('wechat-archive.json'), JSON.stringify({ enabled: true, adapter: 'wx4_dir', dbDir: '/synthetic' }), { mode: 0o600 })
  const origCall = host.mind.call
  host.mind.call = async (action, args) => {
    const res = await origCall(action, args)
    return action === 'wechat-archive-status' ? { ...res, pulse } : res
  }
  const origRun = host.mind.run
  const syncGate = Promise.withResolvers()
  host.mind.run = async (action, args) => {
    if (action === 'wechat-archive-sync') {
      await syncGate.promise
      return origRun(action, args)
    }
    return origRun(action, args)
  }

  // Fresh boot with enabled config already on disk hydrates pulse from status without waiting for a sync.
  const cold = archive.wechatArchive(host, memory)
  await cold.ready()
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await cold.pulseSnapshot(), pulse)

  const stIdle = await request('status')
  assert.equal('pulse' in stIdle.status, false)
  assert.equal(stIdle.status.syncing, false)

  // While a sync is running, /status reports syncing: true and remains readable.
  const inFlight = request('sync', {})
  for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve))
  const stBusy = await request('status')
  assert.equal(stBusy.status.syncing, true)
  syncGate.resolve()
  await inFlight
  assert.equal((await request('status')).status.syncing, false)

  // Mutations still invalidate pulse even though status returns a pulse payload from Core.
  await request('tier', { convId: conv, tier: 'query' })
  assert.equal(await cold.pulseSnapshot(), null)
})

it('refreshes disabled credentials, exposes a recovery form without the missing key and still rejects damaged config', async t => {
  const { request, memory, file } = fixture(t)
  await request('config', { enabled: false, keyHex: 'synthetic', dbDir: 'sample' })
  assert.equal((await request('reload', {})).config.hasKey, true)
  memory.clear()
  assert.equal((await request('reload', {})).config.hasKey, false)
  await assert.rejects(request('config'), /凭据/)
  const { config } = await request('config?allowMissingKey=1')
  assert.equal(config.dbDir, 'sample')
  assert.equal(config.hasKey, false)
  assert.match(config.credentialError, /凭据/)
  assert.ok(!('keyRef' in config) && !('keyHex' in config))
  assert.equal((await request('config', { keyHex: 'new-sample' })).config.hasKey, true)
  writeFileSync(file('wechat-archive.json'), '{')
  await assert.rejects(request('reload', {}), /损坏/)
  await assert.rejects(request('config?allowMissingKey=1'), /损坏/)
})

it('keeps warnings separate, reports redacted failure details and checks both event revisions', async t => {
  const { request, host, calls, logs } = fixture(t)
  await request('config', { keyHex: 'synthetic-secret' })
  await request('event/update', { eventId: 'a', status: 'archived', expectedRevision: 2 })
  assert.equal(calls.at(-2).args.expected_revision, 2)
  await request('event/merge', { targetEventId: 'a', sourceEventIds: ['b'], expectedRevision: 3 })
  assert.equal(calls.at(-2).args.expected_revision, 3)
  host.mind.call = async () => ({ last_error: '图片摘要暂不可用' })
  const { status } = await request('status')
  assert.equal(status.last_error, null)
  assert.deepEqual(status.warnings, ['图片摘要暂不可用'])
  host.mind.call = async () => ({ last_error: '读取失败 synthetic-secret' })
  assert.equal((await request('status')).status.last_error, '读取失败 [已隐藏]')
  host.mind.call = async () => { throw Error('Event revision conflict synthetic-secret') }
  await assert.rejects(request('event/update', { eventId: 'a', expectedRevision: 2 }), { status: 409 })
  await assert.rejects(request('event/merge', { targetEventId: 'a', sourceEventIds: ['b'], expectedRevision: 3 }), { status: 409 })
  host.mind.call = async action => {
    if (action === 'wechat-archive-query') return { event: { revision: 4 } }
    throw Error('mind wechat-archive-event-update failed: ValueError')
  }
  await assert.rejects(request('event/update', { eventId: 'a', expectedRevision: 3 }), { status: 409 })
  await assert.rejects(request('event/update', { eventId: 'a', expectedRevision: 4 }), /操作 event-update 失败/)
  assert.match(logs.join(' '), /revision conflict/)
  assert.doesNotMatch(logs.join(' '), /synthetic-secret/)
})

it('retains both path preferences but never lets an empty export path fall back to the previous directory', async t => {
  const { file, request, calls } = fixture(t)
  const dbDir = file('old')
  mkdirSync(join(dbDir, 'export'), { recursive: true })
  writeFileSync(join(dbDir, 'export', 'wechat.db'), 'old data')
  await request('config', { dbDir, dbPath: 'saved.db', adapter: 'wx4_dir', maxDurationSec: 95, maxAsrPerTick: 0, maxVisionPerTick: 4 })
  await request('status')
  const core = () => calls.at(-1).args.config
  assert.deepEqual([core().db_dir, core().db_path], [dbDir, ''])
  for (const adapter of ['wxr_sqlite', 'moect_sqlite']) {
    const { config } = await request('config', { adapter, dbPath: '' })
    assert.equal(config.dbDir, dbDir)
    await request('status')
    assert.deepEqual([core().db_dir, core().db_path], ['', ''])
    assert.deepEqual([core().max_duration_sec, core().max_asr_per_tick, core().max_vision_per_tick], [95, 0, 4])
  }
  assert.equal(JSON.parse(readFileSync(file('wechat-archive.json'))).dbDir, dbDir)
})

it('keeps commas in historical warnings and preserves real file digests outside diagnostics', async t => {
  const { request, host, service } = fixture(t)
  const key = 'ac'.repeat(32), digest = 'be'.repeat(32)
  await request('config', { enabled: true, keyHex: key })
  for (const warning of ['事件整理未处理任何片段，已保留待整理内容', '整理期间事件已变更，本批未提交']) {
    host.mind.call = async () => ({ last_error: warning, warnings: [] })
    const legacy = (await request('status')).status
    assert.equal(legacy.last_error, null)
    assert.deepEqual(legacy.warnings, [warning])
    host.mind.call = async () => ({ warnings: [warning], last_error: '读取失败 ' + digest })
    const current = (await request('status')).status
    assert.equal(current.last_error, '读取失败 [已隐藏]')
    assert.deepEqual(current.warnings, [warning])
  }
  host.mind.call = async () => ({ messages: [{ text: digest + ' ' + key }] })
  assert.equal((await service.query({ op: 'thread' })).messages[0].text, digest + ' [已隐藏]')
})

it('passes original observation IDs through scoped WeChat results and exploration receipts in memory', async t => {
  let handle
  t.mock.method(Server.prototype, 'listen', function (_port, _host, ready) {
    handle = this.listeners('request')[0]
    this.address = () => ({ port: 1234 })
    ready()
    return this
  })
  const { enable, service, host } = fixture(t)
  await enable()
  const access = await service.issueScopedAccess('sample', { recordReceipts: true })
  const source_ids = ['source-one', 'source-two']
  host.mind.call = async () => ({ messages: thread, source_ids, observations: [{ targets: ['internal'] }] })
  let response
  await handle({
    method: 'POST', url: '/query', headers: { authorization: 'Bearer ' + access.token },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ op: 'thread', conv_id: conv })) },
  }, {
    writeHead(status) { assert.equal(status, 200) },
    end(body) { response = JSON.parse(body) },
  })
  assert.deepEqual(response.source_ids, source_ids)
  assert.equal(response.observations, undefined)
  assert.deepEqual(access.receipts()[0].source_ids, source_ids)
  access.revoke()
})

it('records observation receipts for event-only file_context and list queries', async t => {
  let handle
  t.mock.method(Server.prototype, 'listen', function (_port, _host, ready) {
    handle = this.listeners('request')[0]
    this.address = () => ({ port: 1235 })
    ready()
    return this
  })
  const { enable, service, host } = fixture(t)
  await enable()
  const access = await service.issueScopedAccess('sample-receipts', { recordReceipts: true })
  const invoke = async body => {
    let response
    await handle({
      method: 'POST', url: '/query', headers: { authorization: 'Bearer ' + access.token },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
    }, {
      writeHead(status) { assert.equal(status, 200) },
      end(raw) { response = JSON.parse(raw) },
    })
    return response
  }
  host.mind.call = async (_action, args) => {
    if (args.op === 'file_context') return { events: [event], matches: [], source_ids: ['src-event-only'] }
    if (args.op === 'list') return { conversations: [{ conv_id: conv, display_name: '排版' }], source_ids: ['src-list-only'] }
    return {}
  }
  const fcRes = await invoke({ op: 'file_context', file_name: '稿件.pdf' })
  const listRes = await invoke({ op: 'list' })
  assert.equal(fcRes.locator, 'wechat://event/' + event.event_id)
  assert.equal(listRes.locator, undefined)
  const receipts = access.receipts()
  assert.equal(receipts.length, 2)
  assert.equal(receipts[0].locator, 'wechat://event/' + event.event_id)
  assert.deepEqual(receipts[0].source_ids, ['src-event-only'])
  assert.equal(receipts[1].locator, 'wechat://list/' + conv)
  assert.deepEqual(receipts[1].source_ids, ['src-list-only'])
  access.revoke()
})

it('kin_wechat_query sets ELECTRON_RUN_AS_NODE, rejects empty stdout, and kin_wechat_* tools return matching locators & link sources', async t => {
  const { enable, ctx, host } = fixture(t)
  await enable()
  const linked = []
  ctx.provide('kin', { linkMessage(id, link) { linked.push({ id, link }) } })
  const registered = []
  ctx.provide('tools', { include(provider) { registered.push(provider); return () => {} } })
  ctx.provide('systemPrompt', { getSectionOrder: () => 50, section: () => () => {} })
  preset.apply(ctx)
  host.mind.call = async (_action, args) => {
    if (args.op === 'events') return { events: [event], source_ids: ['src_ev_1'] }
    if (args.op === 'thread') return { conv_id: conv, messages: thread, source_ids: ['src_th_1'] }
    if (args.op === 'search') return { hits: [{ conv_id: conv, msg_id: 'm1', text: '样张甲' }], source_ids: ['src_sr_1'] }
    if (args.op === 'file_context') return { matches: [{ file: { conv_id: conv, msg_id: 'm2', file_name: '稿件.pdf' }, context: thread }], source_ids: ['src_fc_1'] }
    return {}
  }
  const byName = name => registered[0].get(name)
  const evOut = JSON.parse(await byName('kin_wechat_events').execute({}, { callId: 'c_ev' }))
  assert.equal(evOut.locator, 'wechat://event/wxev_1')
  const thOut = JSON.parse(await byName('kin_wechat_thread').execute({ conv_id: conv }, { callId: 'c_th' }))
  assert.equal(thOut.locator, 'wechat://thread/' + conv + '/m1..m2')
  const srOut = JSON.parse(await byName('kin_wechat_search').execute({ query: '样张' }, { callId: 'c_sr' }))
  assert.equal(srOut.locator, 'wechat://thread/' + conv + '/m1')
  const fcOut = JSON.parse(await byName('kin_wechat_file_context').execute({ file_name: '稿件.pdf' }, { callId: 'c_fc' }))
  assert.equal(fcOut.locator, 'wechat://file/' + conv + '/m2')
  assert.deepEqual(linked, [
    { id: 'c_ev', link: { rests: ['src_ev_1'] } },
    { id: 'c_th', link: { rests: ['src_th_1'] } },
    { id: 'c_sr', link: { rests: ['src_sr_1'] } },
    { id: 'c_fc', link: { rests: ['src_fc_1'] } },
  ])

  // Verify registerWechatQueryTool passes ELECTRON_RUN_AS_NODE=1 and fails loudly on empty stdout.
  const probeScript = join(host.config.dataDir, 'probe-env.mjs')
  const emptyScript = join(host.config.dataDir, 'probe-empty.mjs')
  writeFileSync(probeScript, 'process.stdout.write(JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE, url: process.env.KIN_WECHAT_URL }))\n')
  writeFileSync(emptyScript, '// intentionally writes nothing\n')
  const toolMap = new Map()
  const fakeAgent = { ctx: { tools: { register(tool) { toolMap.set(tool.name, tool); return () => toolMap.delete(tool.name) } } } }
  const cleanup1 = helpers.registerWechatQueryTool(fakeAgent, { url: 'http://127.0.0.1:9999/query', token: 'tok', cliPath: probeScript, revoke() {}, receipts: () => [] })
  const probeRes = JSON.parse(await toolMap.get('kin_wechat_query').execute({ op: 'list' }, { agent: fakeAgent }))
  assert.equal(probeRes.runAsNode, '1')
  assert.equal(probeRes.url, 'http://127.0.0.1:9999/query')
  cleanup1()
  const cleanup2 = helpers.registerWechatQueryTool(fakeAgent, { url: 'http://127.0.0.1:9999/query', token: 'tok', cliPath: emptyScript, revoke() {}, receipts: () => [] })
  await assert.rejects(() => toolMap.get('kin_wechat_query').execute({ op: 'list' }, { agent: fakeAgent }), /微信查询失败/)
  cleanup2()
})
