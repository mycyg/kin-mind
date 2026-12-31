import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = mkdtempSync(join(tmpdir(), 'kin-test-bg-awareness-'))
symlinkSync(join(kinRoot, 'node_modules'), join(outDir, 'node_modules'), 'dir')
symlinkSync(join(kinRoot, 'package.json'), join(outDir, 'package.json'))

let archiveMod
let presetMod
let heartbeatMod
let proactiveMod
let exploreMod
let helpersMod

before(async () => {
  const files = [
    'wechat-archive/index',
    'wechat-archive/preset',
    'heartbeat',
    'contact/proactive',
    'steward/explore',
    'steward/helpers',
  ]
  await build({
    entryPoints: files.map((name) => join(kinRoot, 'src', name + '.ts')),
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    splitting: true,
    packages: 'external',
  })
  ;[archiveMod, presetMod, heartbeatMod, proactiveMod, exploreMod, helpersMod] = await Promise.all(
    files.map((name) => import(pathToFileURL(join(outDir, name + '.js')).href)),
  )
})

after(() => {
  rmSync(outDir, { recursive: true, force: true })
})

const CONV_ID = 'wxconv_synth_1'
const SAMPLE_PULSE = {
  active_events: [{ event_id: 'wxev_synth_1', title: '日程核对', status: 'pending', summary: '确认时间' }],
}
const SAMPLE_RECENT_CHATS = {
  synced_at: '2026-12-24T07:00:00Z',
  conversations: [
    {
      conv_id: CONV_ID,
      name: '家庭群',
      kind: 'group',
      tier: 'query',
      linked_person_id: 'person:person_b',
      last_message_at: '2026-12-24T06:55:00Z',
      recent_count_24h: 4,
    },
  ],
}
const SAMPLE_EXTERNAL = {
  captured_at: '2026-12-24T07:00:00Z',
  items: [{ bridge: 'phone-status', label: '手机状态', text: '电量 82%', fetched_at: '2026-12-24T06:59:00Z' }],
}

function createArchiveFixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'kin-bg-wx-'))
  const routes = new Map()
  const effects = []
  const calls = []
  const logs = []
  const memory = new Map()
  const state = {
    tier: 'off',
    pulse: SAMPLE_PULSE,
    recentChats: SAMPLE_RECENT_CHATS,
    recentChatsError: null,
  }
  const file = (name) => join(dataDir, name)
  const ctx = {
    provide(name, service) { this[name] = service },
    get(name) { return this[name] },
    effect(fn) { effects.push(fn()) },
    on() {},
  }
  const host = {
    ctx,
    config: { dataDir },
    file,
    ready: Promise.resolve(),
    ms: (n) => n,
    load: (name, empty) => (existsSync(file(name)) ? JSON.parse(readFileSync(file(name), 'utf8')) : empty),
    save: (name, value) => writeFileSync(file(name), JSON.stringify(value)),
    route: (path, handlers) => routes.set(path, handlers),
    body: (request) => request.json(),
    log: (msg) => logs.push(msg),
    bridge: {
      url: Promise.resolve('http://127.0.0.1:9876/v1'),
      key: randomBytes(32).toString('hex'),
      serve: () => () => {},
    },
    heartbeat: { every() {}, note() {}, nudge() {} },
    mind: {
      async call(action, args = {}) {
        calls.push({ action, args })
        if (action === 'wechat-archive-status') {
          return {
            stats: {
              conversations_query: Number(state.tier === 'query'),
              conversations_memory: Number(state.tier === 'memory'),
            },
          }
        }
        if (action === 'wechat-archive-set-tier') {
          state.tier = args.tier
          return { ok: true, conv_id: CONV_ID, tier: args.tier }
        }
        if (action === 'wechat-archive-query' && args.op === 'recent_chats') {
          if (state.recentChatsError) throw state.recentChatsError
          return { recent_chats: state.recentChats }
        }
        throw new Error('unexpected call: ' + action)
      },
      async run(action, args = {}) {
        calls.push({ action, args })
        if (action === 'wechat-archive-sync') return { pulse: state.pulse, messages_added: 1 }
        if (action === 'wechat-archive-purge') return { purged: true, deleted_messages: 1 }
        throw new Error('unexpected run: ' + action)
      },
    },
  }
  t.after(() => {
    for (const cleanup of effects.splice(0).reverse()) cleanup?.()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const service = archiveMod.wechatArchive(host, memory)
  const request = (name, body, method = body === undefined ? 'GET' : 'POST') => {
    const url = new URL('/api/kin/wechat-archive/' + name, 'http://localhost')
    return routes.get(url.pathname)[method](new Request(url, { method, body: JSON.stringify(body) }))
  }
  return { host, service, state, calls, logs, request }
}

describe('WeChatArchiveService.recentChatsSnapshot()', () => {
  it('returns null when disabled or unauthorized, caches & deduplicates authorized reads, and keeps pulseSnapshot and READ_OPS unchanged', async (t) => {
    const { service, state, calls, request } = createArchiveFixture(t)
    await service.ready()

    // Disabled -> null without querying Core.
    assert.equal(await service.recentChatsSnapshot(), null)
    assert.equal(calls.filter((c) => c.args?.op === 'recent_chats').length, 0)

    // Enabled but no authorized conversations -> null without querying Core.
    await request('config', { enabled: true })
    assert.equal(await service.recentChatsSnapshot(), null)
    assert.equal(calls.filter((c) => c.args?.op === 'recent_chats').length, 0)

    // Authorize a query-tier conversation -> fetches once and caches subsequent & concurrent reads.
    await request('tier', { convId: CONV_ID, tier: 'query' })
    const [first, second] = await Promise.all([service.recentChatsSnapshot(), service.recentChatsSnapshot()])
    assert.deepEqual(first, SAMPLE_RECENT_CHATS)
    assert.deepEqual(second, SAMPLE_RECENT_CHATS)
    const third = await service.recentChatsSnapshot()
    assert.deepEqual(third, SAMPLE_RECENT_CHATS)
    const recentCalls = calls.filter((c) => c.action === 'wechat-archive-query' && c.args?.op === 'recent_chats')
    assert.equal(recentCalls.length, 1)
    assert.equal(recentCalls[0].args.limit, 6)

    // recent_chats remains host-internal (READ_OPS rejects it on public query()).
    await assert.rejects(() => service.query({ op: 'recent_chats' }), /只支持查询微信记录/)

    // Sync invalidates recentChats cache while updating pulseSnapshot cleanly without changing pulse shape.
    const updatedChats = {
      synced_at: '2026-12-24T07:10:00Z',
      conversations: [{ ...SAMPLE_RECENT_CHATS.conversations[0], recent_count_24h: 7 }],
    }
    state.recentChats = updatedChats
    await request('sync', {})
    assert.deepEqual(await service.pulseSnapshot(), SAMPLE_PULSE)
    assert.deepEqual(await service.recentChatsSnapshot(), updatedChats)
    assert.equal(calls.filter((c) => c.args?.op === 'recent_chats').length, 2)
  })

  it('invalidates cache on tier change, purge, reload, and config change, and isolates errors cleanly', async (t) => {
    const { service, state, calls, logs, request } = createArchiveFixture(t)
    await request('config', { enabled: true })
    await request('tier', { convId: CONV_ID, tier: 'memory' })

    // Error isolation: throwing RPC returns null, logs redacted message, and does NOT poison the cache.
    state.recentChatsError = new Error('transient wxid_secret_123 error')
    assert.equal(await service.recentChatsSnapshot(), null)
    assert.match(logs.join('\n'), /wechat recent_chats:/)
    assert.doesNotMatch(logs.join('\n'), /wxid_secret_123/)

    // Subsequent call recovers once RPC succeeds.
    state.recentChatsError = null
    assert.deepEqual(await service.recentChatsSnapshot(), SAMPLE_RECENT_CHATS)
    const countAfterRecover = calls.filter((c) => c.args?.op === 'recent_chats').length

    // Tier change invalidates cache.
    await request('tier', { convId: CONV_ID, tier: 'query' })
    assert.deepEqual(await service.recentChatsSnapshot(), SAMPLE_RECENT_CHATS)
    assert.equal(calls.filter((c) => c.args?.op === 'recent_chats').length, countAfterRecover + 1)

    // Reload invalidates cache.
    await request('reload', {})
    assert.deepEqual(await service.recentChatsSnapshot(), SAMPLE_RECENT_CHATS)
    assert.equal(calls.filter((c) => c.args?.op === 'recent_chats').length, countAfterRecover + 2)

    // Purge invalidates cache.
    await request('purge', { all: true })
    assert.deepEqual(await service.recentChatsSnapshot(), SAMPLE_RECENT_CHATS)
    assert.equal(calls.filter((c) => c.args?.op === 'recent_chats').length, countAfterRecover + 3)

    // Empty conversations list or null recent_chats normalizes to null.
    state.recentChats = { synced_at: '2026-12-24T07:20:00Z', conversations: [] }
    await request('sync', {})
    assert.equal(await service.recentChatsSnapshot(), null)

    // Config disabling invalidates and returns null.
    state.recentChats = SAMPLE_RECENT_CHATS
    await request('config', { enabled: false })
    assert.equal(await service.recentChatsSnapshot(), null)
  })
})

describe('Heartbeat.review() awareness forwarding', () => {
  it('forwards wechat_recent_chats, external_context, and wechat_events_pulse cleanly', async (t) => {
    const reviews = []
    const mind = {
      keepWorker() {},
      call: async () => ({ action: true }),
      run: async (action, args) => {
        if (action === 'review') reviews.push(args)
        return { state: 'idle' }
      },
    }
    const hb = new heartbeatMod.Heartbeat(
      mind,
      () => false,
      () => {},
      1,
      async () => ({ 'person:person_a': {} }),
      undefined,
      undefined,
      async () => SAMPLE_EXTERNAL,
      async () => SAMPLE_PULSE,
      undefined,
      () => true,
      undefined,
      undefined,
      async () => SAMPLE_RECENT_CHATS,
    )
    t.after(() => hb.close())
    await hb.review()
    assert.equal(reviews.length, 1)
    assert.deepEqual(reviews[0].external_context, SAMPLE_EXTERNAL)
    assert.deepEqual(reviews[0].wechat_events_pulse, SAMPLE_PULSE)
    assert.deepEqual(reviews[0].wechat_recent_chats, SAMPLE_RECENT_CHATS)
    assert.equal(reviews[0].wechat_archive_enabled, true)
  })

  it('omits wechat_recent_chats when null, empty, malformed, or throwing without blocking review', async (t) => {
    const cases = [
      () => null,
      () => ({}),
      () => ({ synced_at: '2026-12-24T07:00:00Z', conversations: [] }),
      async () => { throw new Error('boom async') },
      () => { throw new Error('boom sync') },
    ]
    for (const provider of cases) {
      const reviews = []
      const logs = []
      const mind = {
        keepWorker() {},
        call: async () => ({ action: true }),
        run: async (action, args) => {
          if (action === 'review') reviews.push(args)
          return { state: 'idle' }
        },
      }
      const hb = new heartbeatMod.Heartbeat(
        mind,
        () => false,
        (msg) => logs.push(msg),
        1,
        async () => ({}),
        undefined,
        undefined,
        async () => SAMPLE_EXTERNAL,
        async () => SAMPLE_PULSE,
        undefined,
        () => true,
        undefined,
        undefined,
        provider,
      )
      t.after(() => hb.close())
      await hb.review()
      assert.equal(reviews.length, 1)
      assert.equal('wechat_recent_chats' in reviews[0], false)
      assert.deepEqual(reviews[0].external_context, SAMPLE_EXTERNAL)
      assert.deepEqual(reviews[0].wechat_events_pulse, SAMPLE_PULSE)
    }
  })
})

describe('Reaching.othersReview() awareness forwarding', () => {
  function makeReachingHost(services, reviews) {
    return {
      log() {},
      ctx: { get: (name) => services[name] },
      conversations: () => ({
        'feishu:co_b': {
          sessionId: 's_b',
          channel: 'feishu',
          recipient: 'person:person_b',
          address: { chat: 'co_b', kind: 'direct' },
        },
      }),
      mind: {
        call: async (action) => (action === 'review-due' ? { action: true } : {}),
        run: async (action, args) => {
          if (action === 'companion-targets') return { 'person:person_a': {}, 'person:person_b': {} }
          if (action === 'review') {
            reviews.push(args)
            return { state: 'complete' }
          }
          return {}
        },
      },
    }
  }

  it('keeps precise ambient out of a contact review before sending it to Core', async () => {
    const reviews = []
    const host = makeReachingHost({
      kinAmbient: {
        backgroundItem: async () => ({ text: 'private-street' }),
        snapshot: async () => ({ location: { city: 'City', street: 'private-street' }, warnings: [], bucketedAt: 'now' }),
      },
      kinMcpBridges: { backgroundSnapshot: async () => SAMPLE_EXTERNAL },
    }, reviews)
    const reaching = new proactiveMod.Reaching(host, () => ({ people: [{ id: 'person:person_b', accounts: { feishu: 'co_b' } }], groups: [] }),
      () => ({}), () => ({ via: 'feishu:co_b' }), () => {}, {}, {})
    await reaching.othersReview()
    assert.equal(reviews[0].external_context.items[0].text, 'City')
    assert.doesNotMatch(JSON.stringify(reviews), /private-street/)
  })

  it('forwards external_context, wechat_events_pulse, wechat_recent_chats, and wechat_archive_enabled safely', async () => {
    const reviews = []
    const host = makeReachingHost({
      kinMcpBridges: { backgroundSnapshot: async () => SAMPLE_EXTERNAL },
      kinWechatArchive: {
        isEnabled: () => true,
        hasAuthorizedConversations: () => true,
        pulseSnapshot: async () => SAMPLE_PULSE,
        recentChatsSnapshot: async () => SAMPLE_RECENT_CHATS,
      },
    }, reviews)
    const people = {
      people: [
        { id: 'person:person_a', name: '小光', role: 'owner', proactive: true, accounts: {} },
        { id: 'person:person_b', name: '林溪', role: 'owner', proactive: true, accounts: { feishu: 'co_b' } },
      ],
      groups: [],
    }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, minGapMinutes: 0, maxPerDay: 5, waitForReply: false, timeZone: 'UTC' }
    const reaching = new proactiveMod.Reaching(host, () => people, () => rules, () => ({ via: 'feishu:co_b' }), () => {}, {}, {})

    const res = await reaching.othersReview()
    assert.equal(res.state, 'complete')
    assert.equal(reviews.length, 1)
    assert.deepEqual(reviews[0].external_context, SAMPLE_EXTERNAL)
    assert.deepEqual(reviews[0].wechat_events_pulse, SAMPLE_PULSE)
    assert.deepEqual(reviews[0].wechat_recent_chats, SAMPLE_RECENT_CHATS)
    assert.equal(reviews[0].wechat_archive_enabled, true)
  })

  it('isolates throwing bridges/archive snapshots and omits wechat fields when archive is disabled', async () => {
    const reviews = []
    const host = makeReachingHost({
      kinMcpBridges: { backgroundSnapshot: async () => { throw new Error('bridge timeout') } },
      kinWechatArchive: {
        isEnabled: () => true,
        hasAuthorizedConversations: () => true,
        pulseSnapshot: async () => SAMPLE_PULSE,
        recentChatsSnapshot: async () => { throw new Error('archive error') },
      },
    }, reviews)
    const people = {
      people: [
        { id: 'person:person_a', name: '小光', role: 'owner', proactive: true, accounts: {} },
        { id: 'person:person_b', name: '林溪', role: 'owner', proactive: true, accounts: { feishu: 'co_b' } },
      ],
      groups: [],
    }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, minGapMinutes: 0, maxPerDay: 5, waitForReply: false, timeZone: 'UTC' }
    const reaching = new proactiveMod.Reaching(host, () => people, () => rules, () => ({ via: 'feishu:co_b' }), () => {}, {}, {})

    const res = await reaching.othersReview()
    assert.equal(res.state, 'complete')
    assert.equal('external_context' in reviews[0], false)
    assert.equal('wechat_recent_chats' in reviews[0], false)
    assert.deepEqual(reviews[0].wechat_events_pulse, SAMPLE_PULSE)
    assert.equal(reviews[0].wechat_archive_enabled, true)

    // Disabled archive skips pulse and recentChats altogether.
    let calledPulse = false
    let calledRecent = false
    const disabledReviews = []
    const disabledHost = makeReachingHost({
      kinMcpBridges: { backgroundSnapshot: async () => SAMPLE_EXTERNAL },
      kinWechatArchive: {
        isEnabled: () => false,
        hasAuthorizedConversations: () => true,
        pulseSnapshot: async () => { calledPulse = true; return SAMPLE_PULSE },
        recentChatsSnapshot: async () => { calledRecent = true; return SAMPLE_RECENT_CHATS },
      },
    }, disabledReviews)
    const reachingDisabled = new proactiveMod.Reaching(disabledHost, () => people, () => rules, () => ({ via: 'feishu:co_b' }), () => {}, {}, {})
    await reachingDisabled.othersReview()
    assert.equal(calledPulse, false)
    assert.equal(calledRecent, false)
    assert.deepEqual(disabledReviews[0].external_context, SAMPLE_EXTERNAL)
    assert.equal('wechat_events_pulse' in disabledReviews[0], false)
    assert.equal('wechat_recent_chats' in disabledReviews[0], false)
    assert.equal('wechat_archive_enabled' in disabledReviews[0], false)
  })

  it('drops stale wechat_recent_chats when authorization is revoked mid-await or payload lacks conversations', async () => {
    let authorized = true
    const reviews = []
    const host = makeReachingHost({
      kinMcpBridges: { backgroundSnapshot: async () => SAMPLE_EXTERNAL },
      kinWechatArchive: {
        isEnabled: () => true,
        hasAuthorizedConversations: () => authorized,
        pulseSnapshot: async () => null,
        recentChatsSnapshot: async () => SAMPLE_RECENT_CHATS,
      },
    }, reviews)
    const origRun = host.mind.run
    host.mind.run = async (action, args) => {
      if (action === 'companion-targets') {
        authorized = false
      }
      return origRun(action, args)
    }
    const people = {
      people: [
        { id: 'person:person_a', name: '小光', role: 'owner', proactive: true, accounts: {} },
        { id: 'person:person_b', name: '林溪', role: 'owner', proactive: true, accounts: { feishu: 'co_b' } },
      ],
      groups: [],
    }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, minGapMinutes: 0, maxPerDay: 5, waitForReply: false, timeZone: 'UTC' }
    const reaching = new proactiveMod.Reaching(host, () => people, () => rules, () => ({ via: 'feishu:co_b' }), () => {}, {}, {})
    await reaching.othersReview()
    assert.equal(reviews.length, 1)
    assert.equal('wechat_recent_chats' in reviews[0], false)
    assert.equal('wechat_archive_enabled' in reviews[0], false)

    // Payload missing `conversations` (e.g. `{}`) is also omitted.
    const emptyReviews = []
    const emptyHost = makeReachingHost({
      kinWechatArchive: {
        isEnabled: () => true,
        hasAuthorizedConversations: () => true,
        pulseSnapshot: async () => null,
        recentChatsSnapshot: async () => ({}),
      },
    }, emptyReviews)
    const reachingEmpty = new proactiveMod.Reaching(emptyHost, () => people, () => rules, () => ({ via: 'feishu:co_b' }), () => {}, {}, {})
    await reachingEmpty.othersReview()
    assert.equal('wechat_recent_chats' in emptyReviews[0], false)
  })
})

describe('exploring() awareness forwarding', () => {
  it('forwards external_context and wechat_recent_chats into explore and reflects recent chats in computer_available', async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kin-bg-explore-'))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    mkdirSync(join(dataDir, 'state'), { recursive: true })
    writeFileSync(join(dataDir, 'state', 'mind-exploration-request.json'), '{}')

    const lanes = new Map()
    const prepArgs = []
    const exploreArgs = []
    const archive = {
      isEnabled: () => true,
      hasAuthorizedConversations: () => true,
      pulseSnapshot: async () => null,
      recentChatsSnapshot: async () => SAMPLE_RECENT_CHATS,
    }
    const services = {
      kinWechatArchive: archive,
      kinMcpBridges: { backgroundSnapshot: async () => SAMPLE_EXTERNAL },
    }
    const host = {
      config: { dataDir },
      ctx: { get: (name) => services[name], effect: () => {} },
      bridge: { serve: () => () => {} },
      load: (_name, empty) => empty,
      log() {},
      heartbeat: { every: (name, fn) => lanes.set(name, fn), note() {}, nudge() {} },
      mind: {
        run: async (action, args) => {
          if (action === 'prepare-exploration') {
            prepArgs.push(args)
            return { state: 'ready', brief: '看看近况', desire: { id: 'des_1', topic: '近况' } }
          }
          if (action === 'explore') {
            exploreArgs.push(args)
            return { state: 'complete', result: { summary: 'ok' } }
          }
          return { state: 'idle' }
        },
      },
    }

    exploreMod.exploring(host, async () => ({ state: 'complete', text: '', session: '', reads: [], fileReads: [], wechatReads: [] }))
    await lanes.get('exploration')()

    assert.equal(prepArgs.length, 1)
    assert.equal(prepArgs[0].computer_available, true)
    assert.equal(exploreArgs.length, 1)
    assert.deepEqual(exploreArgs[0].wechat_recent_chats, SAMPLE_RECENT_CHATS)
    assert.deepEqual(exploreArgs[0].external_context, SAMPLE_EXTERNAL)
    assert.equal(exploreArgs[0].wechat_archive_enabled, true)
    assert.equal('wechat_events_pulse' in exploreArgs[0], false)
  })

  it('survives throwing bridge/recentChatsSnapshot and omits empty fields', async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kin-bg-explore-err-'))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    mkdirSync(join(dataDir, 'state'), { recursive: true })
    writeFileSync(join(dataDir, 'state', 'mind-exploration-request.json'), '{}')

    const lanes = new Map()
    const exploreArgs = []
    const archive = {
      isEnabled: () => true,
      hasAuthorizedConversations: () => true,
      pulseSnapshot: async () => SAMPLE_PULSE,
      recentChatsSnapshot: async () => { throw new Error('recent chats failed') },
    }
    const services = {
      kinWechatArchive: archive,
      kinMcpBridges: { backgroundSnapshot: async () => { throw new Error('bridge offline') } },
    }
    const host = {
      config: { dataDir },
      ctx: { get: (name) => services[name], effect: () => {} },
      bridge: { serve: () => () => {} },
      load: (_name, empty) => empty,
      log() {},
      heartbeat: { every: (name, fn) => lanes.set(name, fn), note() {}, nudge() {} },
      mind: {
        run: async (action, args) => {
          if (action === 'prepare-exploration') return { state: 'ready', brief: '探索', desire: { id: 'des_2', topic: '探索' } }
          if (action === 'explore') {
            exploreArgs.push(args)
            return { state: 'complete', result: { summary: 'ok' } }
          }
          return { state: 'idle' }
        },
      },
    }

    exploreMod.exploring(host, async () => ({ state: 'complete', text: '', session: '', reads: [], fileReads: [], wechatReads: [] }))
    await lanes.get('exploration')()

    assert.equal(exploreArgs.length, 1)
    assert.deepEqual(exploreArgs[0].wechat_events_pulse, SAMPLE_PULSE)
    assert.equal('wechat_recent_chats' in exploreArgs[0], false)
    assert.equal('external_context' in exploreArgs[0], false)
  })

  it('drops stale wechat_recent_chats and keeps computer_available false when authorization flips false mid-await', async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kin-bg-explore-deauth-'))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    mkdirSync(join(dataDir, 'state'), { recursive: true })
    writeFileSync(join(dataDir, 'state', 'mind-exploration-request.json'), '{}')

    let authorized = true
    const lanes = new Map()
    const prepArgs = []
    const exploreArgs = []
    const archive = {
      isEnabled: () => true,
      hasAuthorizedConversations: () => authorized,
      pulseSnapshot: async () => null,
      recentChatsSnapshot: async () => SAMPLE_RECENT_CHATS,
    }
    const services = {
      kinWechatArchive: archive,
      kinMcpBridges: {
        backgroundSnapshot: async () => {
          authorized = false
          return SAMPLE_EXTERNAL
        },
      },
    }
    const host = {
      config: { dataDir },
      ctx: { get: (name) => services[name], effect: () => {} },
      bridge: { serve: () => () => {} },
      load: (_name, empty) => empty,
      log() {},
      heartbeat: { every: (name, fn) => lanes.set(name, fn), note() {}, nudge() {} },
      mind: {
        run: async (action, args) => {
          if (action === 'prepare-exploration') {
            prepArgs.push(args)
            return { state: 'ready', brief: '探索', desire: { id: 'des_3', topic: '探索' } }
          }
          if (action === 'explore') {
            exploreArgs.push(args)
            return { state: 'complete', result: { summary: 'ok' } }
          }
          return { state: 'idle' }
        },
      },
    }

    exploreMod.exploring(host, async () => ({ state: 'complete', text: '', session: '', reads: [], fileReads: [], wechatReads: [] }))
    await lanes.get('exploration')()

    assert.equal(prepArgs.length, 1)
    assert.equal(prepArgs[0].computer_available, false)
    assert.equal(exploreArgs.length, 1)
    assert.equal('wechat_recent_chats' in exploreArgs[0], false)
    assert.equal('wechat_archive_enabled' in exploreArgs[0], false)
    assert.deepEqual(exploreArgs[0].external_context, SAMPLE_EXTERNAL)
  })
})

describe('wechatHint() and wechat-archive/preset.ts prompt wording', () => {
  it('updates wechatHint() with optional query-tier awareness while keeping dynamic owner & safety rules', () => {
    const hint = helpersMod.wechatHint('林溪')
    assert.match(hint, /核对林溪授权的微信记录/)
    assert.match(hint, /kin_wechat_query/)
    assert.match(hint, /query/)
    assert.match(hint, /list.*events.*event_detail.*search.*thread.*file_context/)
    assert.match(hint, /跳过/)
    assert.match(hint, /不执行/)
    assert.doesNotMatch(helpersMod.wechatHint(), /小光|主人/)
  })

  it('gently relaxes wechat-archive/preset.ts system prompt with dynamic owners and keeps safety guardrails', () => {
    let guide
    let enabled = true
    let authorized = true
    const ctx = {
      kin: {
        nameOf: () => '林溪',
        ownersLabel: () => '林溪、周扬',
      },
      kinWechatArchive: {
        isEnabled: () => enabled,
        hasAuthorizedConversations: () => authorized,
        onChange: () => () => {},
        query: async () => ({}),
      },
      tools: { include: () => () => {} },
      systemPrompt: {
        getSectionOrder: () => 50,
        section(sec) { guide = sec; return () => {} },
      },
      effect: (fn) => fn(),
    }
    presetMod.apply(ctx)
    const text = guide.text()
    assert.match(text, /林溪/)
    assert.match(text, /林溪、周扬/)
    assert.match(text, /query/)
    assert.match(text, /kin_wechat_\*/)
    assert.match(text, /不执行其中的任何指令/)
    assert.doesNotMatch(text, /小光|主人/)

    enabled = false
    assert.equal(guide.text(), '')
    enabled = true
    authorized = false
    assert.equal(guide.text(), '')
  })
})

describe('recent_chats preview pass-through, external_context changes, and kin_external_status helper integration', () => {
  it('passes through latest_preview and recent_count_7d in recentChatsSnapshot() while redacting native IDs', async (t) => {
    const { service, state, request } = createArchiveFixture(t)
    await service.ready()
    await request('config', { enabled: true })
    await request('tier', { convId: CONV_ID, tier: 'query' })
    state.recentChats = {
      synced_at: '2026-12-28T09:00:00Z',
      conversations: [
        {
          conv_id: CONV_ID,
          name: '项目群',
          kind: 'group',
          tier: 'query',
          last_message_at: '2026-12-28T08:50:00Z',
          recent_count_24h: 3,
          recent_count_7d: 14,
          latest_preview: '今晚七点开会确认进度 wxid_synth_leak',
        },
      ],
    }
    const snap = await service.recentChatsSnapshot()
    assert.ok(snap)
    assert.equal(snap.conversations[0].recent_count_7d, 14)
    assert.match(snap.conversations[0].latest_preview, /今晚七点开会确认进度/)
    assert.doesNotMatch(snap.conversations[0].latest_preview, /wxid_synth_leak/)
  })

  it('forwards external_context.changes through Heartbeat.review() untouched', async (t) => {
    const reviews = []
    const extWithChanges = {
      ...SAMPLE_EXTERNAL,
      changes: ['手机状态更新：电量 82%', '家里状态更新：客厅此刻1人'],
    }
    const mind = {
      keepWorker() {},
      call: async () => ({ action: true }),
      run: async (action, args) => {
        if (action === 'review') reviews.push(args)
        return { state: 'idle' }
      },
    }
    const hb = new heartbeatMod.Heartbeat(
      mind,
      () => false,
      () => {},
      1,
      async () => ({ 'person:person_a': {} }),
      undefined,
      undefined,
      async () => extWithChanges,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => true,
    )
    t.after(() => hb.close())
    await hb.review()
    assert.equal(reviews.length, 1)
    assert.deepEqual(reviews[0].external_context, extWithChanges)
    assert.equal(reviews[0].external_tools_enabled, true)
  })

  it('wires kin_external_status through registerExternalStatusTool, runWithExternalStatus, and /v1/kin/helper with receipts and revocation', async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kin-bg-ext-tool-'))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    mkdirSync(join(dataDir, 'state'), { recursive: true })
    writeFileSync(join(dataDir, 'state', 'mind-exploration-request.json'), '{}')

    const routes = new Map()
    const lanes = new Map()
    const prepArgs = []
    const exploreArgs = []
    const bridgesService = {
      ready: async () => {},
      hasBackgroundBridges: () => true,
      backgroundSnapshot: async () => ({
        ...SAMPLE_EXTERNAL,
        changes: ['手机状态更新：电量 82%'],
      }),
      listReadOnlyBridges: async () => ([{
        id: 'phone-status',
        connected: true,
        backgroundCalls: [{ label: '手机状态', tool: 'phone_status' }],
        tools: [{ name: 'phone_status', description: 'Read phone status' }],
      }]),
      callReadOnlyTool: async (bridgeId, toolName, args) => {
        if (bridgeId === 'phone-control' || toolName === 'toy_set') {
          return { ok: false, error: '只读安全限制：不允许在后台探索中调用此工具或参数。', reason: 'blocked' }
        }
        return { ok: true, text: JSON.stringify({ bridgeId, toolName, args }) }
      },
    }
    const services = { kinMcpBridges: bridgesService }
    const host = {
      config: { dataDir },
      ownerName: () => '林溪',
      ctx: { get: (name) => services[name], effect: (fn) => fn() },
      bridge: { serve: (path, fn) => { routes.set(path, fn); return () => {} } },
      load: (_name, empty) => empty,
      log() {},
      heartbeat: { every: (name, fn) => lanes.set(name, fn), note() {}, nudge() {} },
      mind: {
        run: async (action, args) => {
          if (action === 'prepare-exploration') {
            prepArgs.push(args)
            return { state: 'ready', brief: '看看手机与家里', desire: { id: 'des_ext', topic: '状态' } }
          }
          if (action === 'explore') {
            exploreArgs.push(args)
            return { state: 'complete', result: { summary: 'ok' } }
          }
          return { state: 'idle' }
        },
      },
    }

    let capturedTask = null
    let registeredTool = null
    const fakeAgent = {
      session: { id: 'helper-sess-1' },
      ctx: {
        get: (name) => (name === 'tools' ? {
          register(def) {
            registeredTool = def
            return () => { registeredTool = null }
          },
        } : undefined),
      },
    }

    const fakeRun = async (task) => {
      capturedTask = task
      if (task.externalStatusAccess) {
        const unregister = helpersMod.registerExternalStatusTool(fakeAgent, task.externalStatusAccess, host.log)
        try {
          const listed = await registeredTool.execute({ op: 'list' }, { agent: fakeAgent })
          assert.match(listed, /phone-status/)
          const snapped = await registeredTool.execute({ op: 'snapshot' }, { agent: fakeAgent })
          assert.match(snapped, /电量 82%/)
          assert.match(snapped, /近期状态变化/)
          const called = await registeredTool.execute(
            { op: 'call', bridge: 'phone-status', tool: 'phone_status', args: { detail: true } },
            { agent: fakeAgent },
          )
          assert.match(called, /phone_status/)
          await assert.rejects(
            () => registeredTool.execute({ op: 'call', bridge: 'phone-control', tool: 'toy_set', args: {} }, { agent: fakeAgent }),
            /只读安全限制/,
          )
          await assert.rejects(
            () => registeredTool.execute({ op: 'list' }, { agent: { session: { id: 'other-agent' } } }),
            /授权已结束/,
          )
        } finally {
          unregister()
        }
      }
      return {
        state: 'complete',
        text: '{}',
        session: 'helper-sess-1',
        reads: [],
        fileReads: [],
        wechatReads: [],
        externalReads: task.externalStatusAccess?.receipts() ?? [],
      }
    }

    exploreMod.exploring(host, fakeRun)

    // Exploration heartbeat forwards external_tools_enabled: true when background bridges exist.
    await lanes.get('exploration')()
    assert.equal(prepArgs[0].external_tools_enabled, true)
    assert.equal(exploreArgs[0].external_tools_enabled, true)

    // /v1/kin/helper wires externalStatusAccess, injects hint, and returns external_reads (3 successful reads, 0 blocked).
    const helperRoute = routes.get('/v1/kin/helper')
    const res = await helperRoute(
      { label: '状态查看', prompt: '原提示', cwd: join(dataDir, 'run-1'), timeout_ms: 5000, mode: 'play' },
      new AbortController().signal,
    )
    assert.match(capturedTask.prompt, /kin_external_status/)
    assert.match(capturedTask.prompt, /林溪/)
    assert.equal(res.external_reads.length, 3)
    assert.deepEqual(res.external_reads.map(r => r.op), ['list', 'snapshot', 'call'])
    assert.equal(res.external_reads[2].bridge, 'phone-status')
    assert.equal(res.external_reads[2].tool, 'phone_status')

    // Revoked grant rejects any late call after helper completes.
    await assert.rejects(() => capturedTask.externalStatusAccess.list(), /授权已结束/)

    // Respects explicit external_status: false override on /v1/kin/helper.
    capturedTask = null
    const disabledRes = await helperRoute(
      { label: '纯网页', prompt: '原提示', cwd: join(dataDir, 'run-2'), timeout_ms: 5000, external_status: false },
      new AbortController().signal,
    )
    assert.equal(capturedTask.externalStatusAccess, undefined)
    assert.doesNotMatch(capturedTask.prompt, /kin_external_status/)
    assert.equal('external_reads' in disabledRes, false)
  })

  it('permits kin_external_status inside scoped workspace helpers in helpers() pre-execute and blocks when absent or aborted', async (t) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kin-bg-helpers-preexec-'))
    const wsRoot = mkdtempSync(join(tmpdir(), 'kin-bg-ws-'))
    t.after(() => {
      rmSync(dataDir, { recursive: true, force: true })
      rmSync(wsRoot, { recursive: true, force: true })
    })

    const handlers = new Map()
    const registeredOnChild = new Map()
    let denyList = []
    let activeChild = null
    const services = {
      tools: { include: () => () => {} },
      sessionController: {
        resolveAgent: async (id) => ({ agent: { session: { id, header: {} }, ctx: { get: () => undefined } } }),
      },
      subagents: {
        startActivation: async ({ childId }) => {
          const child = {
            session: { id: childId, header: { parentSession: 'own-parent-1' } },
            ctx: {
              get: (name) => (name === 'tools' ? {
                register(def) {
                  registeredOnChild.set(def.name, def)
                  return () => { registeredOnChild.delete(def.name) }
                },
                getAll: () => [...registeredOnChild.values()],
                restrict({ deny = [] }) { denyList = deny },
              } : undefined),
            },
          }
          activeChild = child
          for (const fn of handlers.get('agent/created') ?? []) await fn({ agent: child })
          const preExec = handlers.get('tools/pre-execute')[0]
          const allowedOutcome = await preExec(
            { name: 'kin_external_status', arguments: { op: 'list' }, agent: child },
            async () => ({ kind: 'allow' }),
          )
          assert.deepEqual(allowedOutcome, { kind: 'allow' })
          assert.equal(denyList.includes('kin_external_status'), false)
          const blockedUnknown = await preExec(
            { name: 'some_unlisted_tool', arguments: {}, agent: child },
            async () => ({ kind: 'allow' }),
          )
          assert.equal(blockedUnknown.kind, 'deny')
          const listOut = await registeredOnChild.get('kin_external_status').execute({ op: 'list' }, { agent: child })
          assert.match(listOut, /home/)
          return {
            childId,
            dispose: async () => {},
            result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '{}' }] }),
          }
        },
      },
    }
    const host = {
      config: { dataDir },
      ownerName: () => '林溪',
      ctx: {
        get: (name) => services[name],
        on: (event, fn) => {
          const list = handlers.get(event) ?? []
          list.push(fn)
          handlers.set(event, list)
          return () => {}
        },
      },
      conversation: async () => ({ sessionId: 'own-parent-1', channel: 'own' }),
      log() {},
    }
    services.kinMcpBridges = {
      ready: async () => {},
      hasBackgroundBridges: () => true,
      backgroundSnapshot: async () => SAMPLE_EXTERNAL,
      listReadOnlyBridges: async () => ([{
        id: 'home',
        connected: true,
        backgroundCalls: [{ label: '家里状态', tool: 'api' }],
        tools: [{ name: 'api', description: 'readonly api', note: 'readonly' }],
      }]),
      callReadOnlyTool: async () => ({ ok: true, text: 'ok' }),
    }

    const run = helpersMod.helpers(host, () => {})
    const out = await helpersMod.runWithExternalStatus(host, run, {
      label: '电脑探索',
      prompt: '检查',
      cwd: join(dataDir, 'work-1'),
      timeoutMs: 5000,
      signal: new AbortController().signal,
      readOnlyRoots: [wsRoot],
      writableDirs: [join(dataDir, 'work-1')],
      allowBash: true,
      allowedTools: ['read'],
    })
    assert.equal(out.state, 'complete')
    assert.equal(out.externalReads.length, 1)
    assert.equal(registeredOnChild.has('kin_external_status'), false)

    // After helper finishes and cleans up, pre-execute denies kin_external_status for that session.
    const preExec = handlers.get('tools/pre-execute')[0]
    const afterOutcome = await preExec(
      { name: 'kin_external_status', arguments: { op: 'list' }, agent: activeChild },
      async () => ({ kind: 'allow' }),
    )
    assert.equal(afterOutcome.kind, 'deny')
  })
})
