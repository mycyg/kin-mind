/**
 * Regression tests for Host business-flow unblocking fixes:
 * P0-01, P0-02, P0-03, P0-04, P1-06, P1-07, P1-10, P1-11, P1-12, P2-13, P2-16.
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = mkdtempSync(join(kinRoot, '.test-flow-unblock-'))
const outDir = join(buildDir, 'dist')

let Reaching
let Deliveries
let contact
let serveMedia
let isDesktopServableFile
let creating
let calendar
let createRetryable

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/contact/proactive.ts'),
      join(kinRoot, 'src/contact/deliveries.ts'),
      join(kinRoot, 'src/contact/conversations.ts'),
      join(kinRoot, 'src/contact/index.ts'),
      join(kinRoot, 'src/steward/create.ts'),
      join(kinRoot, 'src/calendar.ts'),
      join(kinRoot, 'src/heartbeat.ts'),
      join(kinRoot, 'src/contact/people.ts'),
      join(kinRoot, 'src/index.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  ;({ Reaching } = await import(pathToFileURL(join(outDir, 'contact/proactive.js')).href))
  ;({ Deliveries } = await import(pathToFileURL(join(outDir, 'contact/deliveries.js')).href))
  ;({ contact, serveMedia, isDesktopServableFile } = await import(pathToFileURL(join(outDir, 'contact/index.js')).href))
  ;({ creating } = await import(pathToFileURL(join(outDir, 'steward/create.js')).href))
  ;({ calendar } = await import(pathToFileURL(join(outDir, 'calendar.js')).href))
  ;({ createRetryable } = await import(pathToFileURL(join(outDir, 'index.js')).href))
})

after(() => {
  rmSync(buildDir, { recursive: true, force: true })
})

function fakeStream(payload) {
  return async function* () {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function makeHost(dataDir, { mindCall, llmStream, files = {}, conversations = {}, replying = () => false, services = {} } = {}) {
  const store = new Map(Object.entries(files).map(([k, v]) => [k, structuredClone(v)]))
  const routes = new Map()
  const beats = new Map()
  const forgotHooks = []
  const logs = []
  const mindRequests = []
  const recordMind = method => async (action, args) => {
    mindRequests.push({ method, action, args })
    return mindCall ? mindCall(action, args) : {}
  }
  const host = {
    ready: Promise.resolve(),
    swarmRecoveryReady: () => Promise.resolve(),
    config: { dataDir },
    file: (...parts) => join(dataDir, ...parts),
    load: (name, fallback) => (store.has(name) ? structuredClone(store.get(name)) : structuredClone(fallback)),
    save: (name, value) => store.set(name, structuredClone(value)),
    log: (m) => logs.push(m),
    ms: (n) => n,
    replying,
    conversations: () => conversations,
    conversation: async (key, meta) => {
      conversations[key] ??= { sessionId: `sess_${key}`, ...meta }
      return conversations[key]
    },
    route: (path, handlers) => routes.set(path, handlers),
    introduce: () => {},
    onForgot: (fn) => forgotHooks.push(fn),
    forgot: async (ids) => {
      ids.forEach((id) => host.model.erased.add(id))
      for (const fn of forgotHooks) await fn(ids)
    },
    model: { erased: new Set() },
    sensitiveRefs: {
      isErased: () => false,
      sourceIdsIn: () => [],
      listCreationEntries: () => [],
      listSensitiveCreationEntries: () => [],
      recoverCreationWrites: () => {},
      track: () => {},
      isSensitive: () => false,
      finishCreation: () => {},
    },
    mind: { call: recordMind('call'), run: recordMind('run') },
    _mindRequests: mindRequests,
    heartbeat: {
      every: (name, fn) => beats.set(name, fn),
      note: () => {},
      nudge: () => {},
      frozen: false,
    },
    bridge: { serve: () => () => {} },
    ctx: {
      ...services,
      effect: (fn) => fn(),
      set: (name, value) => { services[name] = value; host.ctx[name] = value },
      provide: (name, value) => { services[name] = value; host.ctx[name] = value },
      inject: (_deps, fn) => { if (typeof fn === 'function') fn(host.ctx) },
      get: (name) => services[name],
      llm: { stream: llmStream ?? fakeStream({ action: 'send', bubbles: ['你好呀'], reason: 'ok' }) },
    },
    _routes: routes,
    _beats: beats,
    _logs: logs,
  }
  return host
}

describe('P0-04 retryable startup recovery', () => {
  it('retries a failed recovery factory on next call and caches once succeeded', async () => {
    let calls = 0
    const retry = createRetryable(async () => {
      calls++
      if (calls === 1) throw new Error('transient-core-boot')
    })
    await assert.rejects(() => retry(), /transient-core-boot/)
    assert.equal(calls, 1)
    await retry()
    assert.equal(calls, 2)
    await retry()
    assert.equal(calls, 2)
  })
})

describe('P0-01 break proactive settled() ↔ Conversations.queue() ↔ say() deadlock', () => {
  it('defers conversations.say() out of active settled() so waiting on queue(key) does not deadlock', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-p0-01-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    let beatDone = false
    let releaseBeatDone
    const beatDonePromise = new Promise((r) => { releaseBeatDone = r })
    let appendedNote = ''
    let whenIdleCalled = false
    const sessionEvents = [{ seq: 0, type: 'system/message', data: { id: 'sys_0' } }]
    const fakeSession = {
      surface: { nodes: [0] },
      get seq() { return sessionEvents.length },
      eventAt: (seq) => sessionEvents[Number(seq)],
      append: (type, data) => {
        const ev = { seq: sessionEvents.length, type, data: { ...data, id: `ev_${sessionEvents.length}` } }
        sessionEvents.push(ev)
        appendedNote = data?.content?.[0]?.text ?? ''
        return ev
      },
    }

    const mindCalls = []
    const host = makeHost(dir, {
      conversations: {
        'feishu:co_b': { sessionId: 'sess_co_b', channel: 'feishu', recipient: 'person:person_b', address: { chat: 'co_b', kind: 'direct' } },
      },
      files: {
        'people.json': {
          people: [
            { id: 'person:person_a', name: '林星', proactive: true, accounts: {} },
            { id: 'person:person_b', name: '周扬', proactive: true, accounts: { feishu: 'co_b' } },
          ],
          groups: [],
        },
        'contact.json': { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 },
        'deliveries.json': {
          'att-deadlock-1': {
            id: 'att-deadlock-1',
            kind: 'contact',
            key: 'feishu:co_b',
            recipient: 'person:person_b',
            transport: 'feishu',
            to: { chat: 'co_b', kind: 'direct' },
            parts: [{ text: '刚做好一个小东西给你看' }],
            sent: [],
            state: 'pending',
            at: new Date().toISOString(),
            sourceIds: ['src_deadlock_01'],
          },
        },
      },
      mindCall: async (action, args) => {
        mindCalls.push({ action, args })
        return {}
      },
      services: {
        kin: { persona: () => '你是 Kin。', dimensions: () => ({}), nameOf: () => '周扬', linkMessage: () => {} },
        kinTransports: {
          get: () => ({ status: () => ({ state: 'connected' }), send: async () => ({ state: 'accepted', id: 'msg-1' }) }),
          onInbound: () => () => {},
          stickers: () => [],
          usedSticker: () => {},
        },
        sessions: { flush: async () => {} },
        sessionController: {
          resolveAgent: async () => ({
            agent: {
              session: fakeSession,
              // Simulates agent.whenIdle() blocked on an active tool (e.g. kin_send_file) waiting for Conversations.queue()!
              // If settled() awaited conversations.say() inside Conversations.queue(), beatDonePromise would NEVER resolve!
              whenIdle: async () => { whenIdleCalled = true; await beatDonePromise },
              runMaintenance: async (fn) => fn(),
            },
          }),
        },
      },
    })

    contact(host)
    let releaseQueue
    const finished = await Promise.race([
      host._beats.get('deliveries')().then(() => {
        beatDone = true
        releaseBeatDone()
        return 'done'
      }),
      new Promise((resolveTimeout) => {
        releaseQueue = setTimeout(() => resolveTimeout('deadlock'), 2000)
      }),
    ])
    clearTimeout(releaseQueue)
    assert.equal(finished, 'done')
    assert.equal(beatDone, true)

    // Give deferred say() a moment to run session.append() after queue released.
    for (let i = 0; i < 40 && !appendedNote; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(whenIdleCalled, true, `logs=${JSON.stringify(host._logs)}`)
    assert.ok(appendedNote.includes('刚做好一个小东西给你看'), `note=${appendedNote} logs=${JSON.stringify(host._logs)}`)

    // P1-07: settled() forwards delivery.sourceIds into runtime-event.input_source_ids!
    const rt = mindCalls.find((c) => c.action === 'runtime-event')
    assert.ok(rt)
    assert.deepEqual(rt.args.input_source_ids, ['src_deadlock_01'])
  })
})

describe('P0-03 cleanup on stage() failure, settle(pending) reconciliation, and orphaned Core pending', () => {
  it('cleans up staged media, cancels Core drafting, and cancels share reservation when stage() throws', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-p0-03a-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const creationDir = join(dir, 'KIN', 'creations', 'p_1', 's_1')
    mkdirSync(creationDir, { recursive: true })
    const file1 = join(creationDir, 'a.png')
    const file2 = join(creationDir, 'b.png')
    writeFileSync(file1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]))
    writeFileSync(file2, Buffer.from([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8]))

    const mindCalls = []
    const host = makeHost(dir, {
      conversations: { app: { sessionId: 'sess_app', channel: 'app', recipient: 'person:person_a' } },
      llmStream: fakeStream({
        action: 'send',
        bubbles: ['发两张图给你'],
        files: [file1, file2],
        references: [{ unit_id: 'u1', version: 1 }],
        reason: 'share',
      }),
      mindCall: async (action, args) => {
        mindCalls.push({ action, args })
        if (action === 'candidate') return { eligible: true }
        if (action === 'claim') return { id: 'att-stage-fail', state: 'drafting', desires: [{ id: 'w1', topic: '分享' }] }
        if (action === 'creations') {
          return {
            creations: [{
              id: 'run1',
              title: '双图测试',
              finished_at: new Date().toISOString(),
              source_ids: ['src_c1'],
              artifacts: [
                { path: 'p_1/s_1/a.png', abs_path: file1, name: 'a.png', bytes: 8, source_ids: ['src_a'] },
                { path: 'p_1/s_1/b.png', abs_path: file2, name: 'b.png', bytes: 8, source_ids: ['src_b'] },
              ],
            }],
          }
        }
        if (action === 'memory-context') return { recent_dialogue: [], items: [] }
        if (action === 'check') return { eligible: true }
        if (action === 'sharing-preflight') return { allow: true }
        return {}
      },
      services: {
        kin: { persona: () => '你是 Kin。', dimensions: () => ({}), nameOf: () => '林星' },
        kinTransports: { get: () => ({ status: () => ({ state: 'connected' }) }), stickers: () => [] },
      },
    })

    const people = { people: [{ id: 'person:person_a', name: '林星', proactive: true, accounts: {} }], groups: [] }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 }
    const deliveries = new Deliveries(host, () => undefined, async () => {})
    const origStage = deliveries.stage.bind(deliveries)
    let stageCalls = 0
    deliveries.stage = (...args) => {
      stageCalls++
      if (stageCalls === 2) throw new Error('disk-full')
      return origStage(...args)
    }

    const reaching = new Reaching(host, () => people, () => rules, () => ({ heard: '2026-01-01T00:00:00.000Z' }), () => {}, deliveries, { queue: (_k, fn) => fn() })
    const res = await reaching.round()
    assert.equal(res.state, 'failed')
    assert.equal(deliveries.list().length, 0)
    // First staged file was cleaned up!
    const sharedDir = join(dir, 'shared')
    const leftover = existsSync(sharedDir) ? readdirSync(sharedDir).filter((f) => f !== 'index.json') : []
    assert.deepEqual(leftover, [])
    // Core drafting was canceled cleanly and share reservation was released!
    assert.ok(mindCalls.some((c) => c.action === 'settle' && c.args.attempt_id === 'att-stage-fail' && c.args.state === 'canceled' && c.args.aborted_before_send === true))
    assert.ok(mindCalls.some((c) => c.action === 'share-cancel' && c.args.draft_id === 'att-stage-fail'))
  })

  it('keeps local delivery when settle(pending) times out after Core committed pending, and reconciles orphaned Core pending', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-p0-03b-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    let candidateCalls = 0
    let settlePendingThrew = false
    const mindCalls = []
    const host = makeHost(dir, {
      conversations: { app: { sessionId: 'sess_app', channel: 'app', recipient: 'person:person_a' } },
      mindCall: async (action, args) => {
        mindCalls.push({ action, args })
        if (action === 'candidate') {
          candidateCalls++
          if (candidateCalls === 1) return { state: 'pending', outbound: { id: 'orphan-att-0' } }
          if (candidateCalls === 2) return { eligible: true }
          // Probe after settle(pending) timeout confirms Core committed pending!
          return { state: 'pending', outbound: { id: 'att-committed-1' } }
        }
        if (action === 'claim') return { id: 'att-committed-1', state: 'drafting', desires: [{ id: 'w1', topic: '问候' }] }
        if (action === 'creations') return { creations: [] }
        if (action === 'memory-context') return { recent_dialogue: [], items: [] }
        if (action === 'check') return { eligible: true }
        if (action === 'settle' && args.state === 'pending' && !settlePendingThrew) {
          settlePendingThrew = true
          throw new Error('http-timeout')
        }
        return {}
      },
      services: {
        kin: { persona: () => '你是 Kin。', dimensions: () => ({}), nameOf: () => '林星' },
        kinTransports: { get: () => ({ status: () => ({ state: 'connected' }) }), stickers: () => [] },
      },
    })
    host.desktopDeliver = async () => ({ state: 'accepted', id: 'app-ok-1' })

    const people = { people: [{ id: 'person:person_a', name: '林星', proactive: true, accounts: {} }], groups: [] }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 }
    const deliveries = new Deliveries(host, () => ({
      send: async () => ({ state: 'accepted', id: 'app-ok-1' }),
    }), async () => {})
    const reaching = new Reaching(host, () => people, () => rules, () => ({ heard: '2026-01-01T00:00:00.000Z' }), () => {}, deliveries, { queue: (_k, fn) => fn() })

    // Round reconciles orphaned Core pending (`orphan-att-0`), then immediately claims `att-committed-1`,
    // survives `settle(pending)` timeout by probing Core `candidate`, keeps local delivery, and finishes send!
    const res = await reaching.round()
    assert.equal(res.state, 'complete')
    assert.ok(mindCalls.some((c) => c.action === 'settle' && c.args.attempt_id === 'orphan-att-0' && c.args.state === 'canceled' && c.args.aborted_before_send === true))
    assert.ok(mindCalls.some((c) => c.action === 'share-cancel' && c.args.draft_id === 'orphan-att-0'))
    assert.equal(deliveries.get('att-committed-1')?.state, 'accepted')
  })
})

describe('P0-02 & P1-11 group chat wishes, othersReview() round-robin rotation, and placeOf fallback', () => {
  it('delivers group wishes via candidate→claim→send, rotates othersReview across targets, skips busy, and uses placeOf fallback', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-p0-02-p1-11-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    const sentChats = []
    const reviewedRecipients = []
    const host = makeHost(dir, {
      conversations: {
        'feishu:co_b': { sessionId: 's_b', channel: 'feishu', recipient: 'person:person_b', address: { chat: 'co_b', kind: 'direct' } },
        'feishu:fr_c': { sessionId: 's_c', channel: 'feishu', recipient: 'person:friend_c', address: { chat: 'fr_c', kind: 'direct' } },
        'feishu:grp_w': { sessionId: 's_g', channel: 'feishu', recipient: 'group:weekend', address: { chat: 'grp_w', kind: 'group' } },
      },
      mindCall: async (action, args) => {
        const rid = args?.scope?.recipient_person_id ?? args?.recipient_person_id
        if (action === 'review-due') return { action: true }
        if (action === 'companion-targets') return {}
        if (action === 'review') {
          reviewedRecipients.push({ rid, key: args?.conversation_key })
          if (rid === 'person:person_b') return { state: 'busy' }
          return { state: 'complete' }
        }
        if (action === 'candidate') return { eligible: rid === 'group:weekend' }
        if (action === 'claim') return { id: `att-${rid}`, state: 'drafting', desires: [{ id: `w-${rid}`, topic: '群里聊聊' }] }
        if (action === 'creations') return { creations: [] }
        if (action === 'memory-context') return { recent_dialogue: [], items: [] }
        if (action === 'check') return { eligible: true }
        if (action === 'settle') return { state: args.state }
        return {}
      },
      services: {
        kin: {
          persona: () => '你是 Kin。',
          dimensions: () => ({}),
          nameOf: (id) => ({ 'person:person_a': '林星', 'person:person_b': '周扬', 'person:friend_c': '苏禾', 'group:weekend': '周末小群' }[id] ?? '对方'),
        },
        kinTransports: {
          get: () => ({
            status: () => ({ state: 'connected' }),
            send: async (to) => {
              sentChats.push(to.chat)
              return { state: 'accepted', id: `sent-${to.chat}` }
            },
          }),
          stickers: () => [],
        },
      },
    })

    const people = {
      people: [
        { id: 'person:person_a', name: '林星', proactive: true, accounts: {} },
        { id: 'person:person_b', name: '周扬', proactive: true, accounts: { feishu: 'co_b' } },
        // friend_c has NO activity.via yet — discovered via placeOf() fallback!
        { id: 'person:friend_c', name: '苏禾', proactive: true, accounts: { feishu: 'fr_c' } },
      ],
      groups: [
        // bound group with ready Core wish (tests P0-02!)
        { id: 'group:weekend', name: '周末小群', chime: true, chats: { feishu: 'grp_w' } },
      ],
    }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 }
    const deliveries = new Deliveries(host, () => ({
      status: () => ({ state: 'connected' }),
      send: async (to) => {
        sentChats.push(to.chat)
        return { state: 'accepted', id: `sent-${to.chat}` }
      },
    }), async () => {})
    const reaching = new Reaching(
      host,
      () => people,
      () => rules,
      (id) => (id === 'person:person_b' ? { via: 'feishu:co_b', heard: '2026-01-01T00:00:00.000Z' } : { heard: '2026-01-01T00:00:00.000Z' }),
      () => {},
      deliveries,
      { queue: (_k, fn) => fn() },
    )

    // P1-11 Tick 1: co_b returns busy -> continues in same tick and reviews friend_c via placeOf fallback (`feishu:fr_c`)!
    const r1 = await reaching.othersReview()
    assert.equal(r1.state, 'complete')
    assert.deepEqual(reviewedRecipients, [
      { rid: 'person:person_b', key: 'feishu:co_b' },
      { rid: 'person:friend_c', key: 'feishu:fr_c' },
    ])

    // P1-11 Tick 2: rotates to group:weekend via placeOf fallback (`feishu:grp_w`) instead of restarting at co_b!
    const r2 = await reaching.othersReview()
    assert.equal(r2.state, 'complete')
    assert.deepEqual(reviewedRecipients[2], { rid: 'group:weekend', key: 'feishu:grp_w' })

    // P0-02: round() reaches group:weekend and executes standard candidate→claim→draft→send for the group wish!
    await reaching.round()
    assert.deepEqual(sentChats, ['grp_w'])
    assert.deepEqual(new Set(host._mindRequests.map(({ method, action }) => method + ':' + action)), new Set([
      'call:review-due', 'run:companion-targets', 'run:review',
      'call:contact-gate', 'call:reconsider', 'call:candidate', 'call:claim', 'call:creations',
      'call:memory-context', 'call:check', 'call:settle',
    ]))
  })
})

describe('P1-06, P1-07, and P2-16 per-part dedup, canonical originPath dedup, shown_ids lineage, and Desktop media', () => {
  it('does not collide on preview.png basename, ignores failed parts, merges offeredSourceIds into shown_ids, and serves .json / >15MiB in shared/', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-p1-06-16-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const dir1 = join(dir, 'KIN', 'creations', 'p_1', 's_1')
    const dir2 = join(dir, 'KIN', 'creations', 'p_2', 's_2')
    mkdirSync(dir1, { recursive: true })
    mkdirSync(dir2, { recursive: true })
    const png1 = join(dir1, 'preview.png')
    const png2 = join(dir2, 'preview.png')
    const json2 = join(dir2, 'data.json')
    const bad2 = join(dir2, 'run.sh')
    writeFileSync(png1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 1, 1, 1]))
    writeFileSync(png2, Buffer.from([0x89, 0x50, 0x4e, 0x47, 2, 2, 2, 2]))
    writeFileSync(json2, '{"ok":true}')
    writeFileSync(bad2, '#!/bin/sh\necho hi')

    // P2-16: isDesktopServableFile allows .json and blocks .sh
    assert.equal(isDesktopServableFile(json2), true)
    assert.equal(isDesktopServableFile(bad2), false)

    // Prior delivery: png1 accepted, json2 FAILED in part 2 (should still be attachable!)
    const mindCalls = []
    const host = makeHost(dir, {
      conversations: { app: { sessionId: 'sess_app', channel: 'app', recipient: 'person:person_a' } },
      files: {
        'deliveries.json': {
          'prev-del': {
            id: 'prev-del',
            kind: 'contact',
            key: 'app',
            recipient: 'person:person_a',
            transport: 'app',
            parts: [
              { text: '看第一张图' },
              { file: png1, kind: 'image', label: 'preview.png' },
              { file: json2, kind: 'file', label: 'data.json' },
            ],
            sent: [
              { state: 'accepted', id: 'm0' },
              { state: 'accepted', id: 'm1' },
              { state: 'failed', reason: 'network' },
            ],
            state: 'accepted',
            at: new Date().toISOString(),
          },
        },
      },
      llmStream: fakeStream({
        action: 'send',
        bubbles: ['这次发第二张预览图和 JSON'],
        files: [png2, json2],
        reason: 'share second creation',
      }),
      mindCall: async (action, args) => {
        mindCalls.push({ action, args })
        if (action === 'candidate') return { eligible: true }
        if (action === 'claim') return { id: 'att-dedup-2', state: 'drafting', desires: [{ id: 'w2', topic: '分享手作' }] }
        if (action === 'creations') {
          return {
            creations: [
              {
                id: 'run1',
                title: '手作一',
                finished_at: new Date().toISOString(),
                source_ids: ['src_c1'],
                artifacts: [{ path: 'p_1/s_1/preview.png', abs_path: png1, name: 'preview.png', bytes: 8, source_ids: ['src_p1'] }],
              },
              {
                id: 'run2',
                title: '手作二',
                finished_at: new Date().toISOString(),
                source_ids: ['src_c2'],
                artifacts: [
                  { path: 'p_2/s_2/preview.png', abs_path: png2, name: 'preview.png', bytes: 8, source_ids: ['src_p2'] },
                  { path: 'p_2/s_2/data.json', abs_path: json2, name: 'data.json', bytes: 11, source_ids: ['src_j2'] },
                  { path: 'p_2/s_2/run.sh', abs_path: bad2, name: 'run.sh', bytes: 18, source_ids: ['src_s2'] },
                ],
              },
            ],
          }
        }
        if (action === 'memory-context') return { recent_dialogue: [], items: [] }
        if (action === 'check') return { eligible: true }
        if (action === 'settle') return { state: args.state }
        return {}
      },
      services: {
        kin: { persona: () => '你是 Kin。', dimensions: () => ({}), nameOf: () => '林星' },
        kinTransports: { get: () => ({ status: () => ({ state: 'connected' }) }), stickers: () => [] },
      },
    })
    const deliveredParts = []
    const people = { people: [{ id: 'person:person_a', name: '林星', proactive: true, accounts: {} }], groups: [] }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 }
    const deliveries = new Deliveries(host, () => ({
      send: async (_to, part) => {
        deliveredParts.push(part)
        return { state: 'accepted', id: `m_${deliveredParts.length}` }
      },
    }), async () => {})
    const reaching = new Reaching(host, () => people, () => rules, () => ({ heard: '2026-01-01T00:00:00.000Z' }), () => {}, deliveries, { queue: (_k, fn) => fn() })

    const res = await reaching.round()
    assert.equal(res.state, 'complete')
    // Both png2 (same basename as png1!) and json2 (previously failed!) were delivered!
    assert.equal(deliveredParts.filter((p) => 'file' in p).length, 2)
    // P1-07: shown_ids in settle(pending) includes offered creation source IDs!
    const settlePending = mindCalls.find((c) => c.action === 'settle' && c.args.state === 'pending')
    assert.ok(settlePending.args.shown_ids.includes('src_p2'))
    assert.ok(settlePending.args.shown_ids.includes('src_j2'))

    // P2-16: serveMedia serves staged .json safely with attachment + sandbox CSP, and serves >15MiB shared file!
    const stagedJson = deliveredParts.find((p) => 'file' in p && p.label === 'data.json')
    const relJson = stagedJson.file.slice(dir.length + 1)
    const jsonResp = serveMedia(new Request(`http://localhost/api/kin/media?path=${encodeURIComponent(relJson)}`), dir)
    assert.equal(jsonResp.status, 200)
    assert.match(jsonResp.headers.get('content-disposition') || '', /^attachment/)
    assert.match(jsonResp.headers.get('content-security-policy') || '', /sandbox/)

    const largeRel = 'shared/big-demo.json'
    mkdirSync(join(dir, 'shared'), { recursive: true })
    writeFileSync(join(dir, largeRel), Buffer.alloc(16 * 1024 * 1024, 0x20))
    const largeResp = serveMedia(new Request(`http://localhost/api/kin/media?path=${encodeURIComponent(largeRel)}`), dir)
    assert.equal(largeResp.status, 200)
  })
})

describe('P1-10 pending creation review backoff does not head-of-line block plan-claim', () => {
  it('backs off a failing review manifest and claims the next ready creation plan on the next tick', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-p1-10-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const creationRoot = join(dir, 'KIN', 'creations')
    const wsA = join(creationRoot, 'p_' + Buffer.from('plan_a').toString('hex'), 's_' + Buffer.from('step_a').toString('hex'))
    mkdirSync(wsA, { recursive: true })
    const artFile = join(wsA, 'note.md')
    writeFileSync(artFile, '# finished draft\n')
    const { createHash } = await import('node:crypto')
    const bytes = Buffer.from('# finished draft\n')
    const sha256 = createHash('sha256').update(bytes).digest('hex')

    mkdirSync(join(dir, 'swarm-state'), { recursive: true })
    writeFileSync(
      join(dir, 'swarm-state', 'pending-creation-reviews.json'),
      JSON.stringify([{
        runId: 'run_stuck_a',
        owner: 'old-owner',
        fence: 1,
        planId: 'plan_a',
        stepId: 'step_a',
        workspace: wsA,
        receipt: { executor: 'dsh-helper', model: 'kin/task', thread_id: 'th_a', run_id: 'run_stuck_a', workspace: wsA, exit_code: 0 },
        artifacts: [{
          artifact_id: 'run_stuck_a:artifact:0',
          path: artFile,
          relative: 'note.md',
          bytes: bytes.length,
          sha256,
          source_ids: [],
          per_artifact_provenance: false,
          sensitive: false,
        }],
        runtime_source_ids: [],
        produced_at: new Date().toISOString(),
        sensitive: false,
        summary: '已完成草稿',
        verification: ['ok'],
        remaining: [],
      }]),
    )

    let claims = 0
    let reviewAttempts = 0
    const host = makeHost(dir, {
      files: { 'mind-config.json': { creation_directory: creationRoot } },
      mindCall: async (action, args) => {
        if (action === 'plan-recover') {
          return { still_leased: [], resumable_reviews: [{ run_id: 'run_stuck_a', owner: 'fresh', fence: 2, plan_id: 'plan_a', step_id: 'step_a' }] }
        }
        if (action === 'plan-renew') return { state: 'renewed' }
        if (action === 'plan-result') {
          reviewAttempts++
          throw new Error('review-llm-transient-503')
        }
        if (action === 'plan-claim') {
          claims++
          return { state: 'waiting', reason: 'no-current-decision' }
        }
        return {}
      },
    })

    creating(host, async () => { throw new Error('unexpected') })
    const beat = host._beats.get('creation')

    // Tick 1: tries pending review once, fails, and puts run_stuck_a into backoff (does not claim yet).
    await beat()
    assert.equal(reviewAttempts, 1)
    assert.equal(claims, 0)

    // Tick 2: skips backed-off run_stuck_a and immediately proceeds to plan-claim!
    await beat()
    assert.equal(reviewAttempts, 1)
    assert.equal(claims, 1)
    assert.deepEqual(host._mindRequests.map(({ method, action }) => [method, action]), [
      ['run', 'plan-recover'], ['run', 'plan-result'], ['run', 'plan-recover'], ['call', 'plan-claim'],
    ])
  })
})

describe('P1-12 calendar.applyChanges partial failure replay without duplicates', () => {
  it('tracks succeeded item indices in partialEvents and replays only failed indices', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-p1-12-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const host = makeHost(dir, {
      files: { 'people.json': { people: [{ id: 'person:person_a', name: '林星', proactive: true, accounts: {} }], groups: [] } },
      services: {
        kinScheduler: { create: async () => ({ id: 'sched_1' }), remove: async () => true, update: async () => {} },
      },
    })
    calendar(host)
    const cal = host.ctx.get('kinCalendar')

    const r1 = await cal.applyChanges('ev-partial-1', [
      { kind: 'daily_plan', action: 'add', text: '早上喝温水', day: '2026-12-20' },
      { kind: 'daily_plan', action: 'add', text: '坏日期项', day: '2026-02-31' },
    ])
    assert.equal(r1.applied, 1)
    assert.equal(r1.errors.length, 1)
    const book1 = host.load('calendar.json', {})
    assert.equal((book1.appliedEvents || []).includes('ev-partial-1'), false)
    assert.deepEqual(book1.partialEvents['ev-partial-1'], [0])
    assert.equal(book1.daily.length, 1)

    // Replay with item 1 fixed -> item 0 is skipped (no duplicate!), item 1 succeeds, event marks complete!
    const r2 = await cal.applyChanges('ev-partial-1', [
      { kind: 'daily_plan', action: 'add', text: '早上喝温水', day: '2026-12-20' },
      { kind: 'daily_plan', action: 'add', text: '修好日期项', day: '2026-12-21' },
    ])
    assert.equal(r2.applied, 1)
    assert.equal(r2.errors.length, 0)
    const book2 = host.load('calendar.json', {})
    assert.equal(book2.daily.length, 2)
    assert.equal((book2.appliedEvents || []).includes('ev-partial-1'), true)
    assert.equal(book2.partialEvents?.['ev-partial-1'], undefined)
  })
})


describe('R2-01 Heartbeat.start retries when beforeMinute throws transiently', () => {
  it('arms retry timer when beforeMinute fails once and starts minute timer on retry', async () => {
    const { Heartbeat } = await import(pathToFileURL(join(outDir, 'heartbeat.js')).href)
    const calls = []
    let beforeMinuteCalls = 0
    const hb = new Heartbeat(
      { run: async (op, args) => { calls.push({ op, args }); return {} }, keepWorker: () => {} },
      () => false,
      () => {},
      0.01,
      async () => ({}),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => [{ run_id: 'run_saved_1', plan_id: 'p1', step_id: 's1', owner: 'o1', fence: 1, artifacts: [], runtime_source_ids: [] }],
    )
    const beforeMinute = async () => {
      beforeMinuteCalls++
      if (beforeMinuteCalls === 1) throw new Error('dimensions-read-timeout')
    }
    await assert.rejects(() => hb.start(beforeMinute), /dimensions-read-timeout/)
    assert.equal(hb.running, false)
    // P1-09: Heartbeat startup plan-recover carried pending_review_runs!
    const pr = calls.find((c) => c.op === 'plan-recover')
    assert.ok(pr && Array.isArray(pr.args.pending_review_runs) && pr.args.pending_review_runs.length === 1)
    // Retry succeeds and arms the minute timer!
    await hb.start(beforeMinute)
    assert.equal(hb.running, true)
    hb.close()
  })
})

describe('P0-03-A, P0-03-B, R2-02, R2-03, R2-04, R2-05 Host delivery & proactive invariants', () => {
  it('reconciles orphaned drafting (P0-03-A) and confirms pendingCore with Core before sending (P0-03-B)', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-r2-p0-03-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    // P0-03-A: orphaned drafting attempt in Core is canceled cleanly by reach()
    const mindCalls = []
    let candCalls = 0
    const hostA = makeHost(dir, {
      conversations: { app: { sessionId: 'sess_app', channel: 'app', recipient: 'person:person_a' } },
      mindCall: async (action, args) => {
        mindCalls.push({ action, args })
        if (action === 'candidate') {
          candCalls++
          return candCalls === 1
            ? { eligible: false, state: 'drafting', attempt_id: 'orphan-draft-1' }
            : { eligible: false, reason: 'no-actionable-desire' }
        }
        return {}
      },
      services: {
        kin: { persona: () => '你是 Kin。', dimensions: () => ({}), nameOf: () => '林星' },
        kinTransports: { get: () => ({ status: () => ({ state: 'connected' }) }), stickers: () => [] },
      },
    })
    const people = { people: [{ id: 'person:person_a', name: '林星', proactive: true, accounts: {} }], groups: [] }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 }
    const delA = new Deliveries(hostA, () => ({ send: async () => ({ state: 'accepted', id: 'm1' }) }), async () => {})
    const reaching = new Reaching(hostA, () => people, () => rules, () => ({ heard: '2026-01-01T00:00:00.000Z' }), () => {}, delA, { queue: (_k, fn) => fn() })
    await reaching.round()
    assert.ok(mindCalls.some((c) => c.action === 'settle' && c.args.attempt_id === 'orphan-draft-1' && c.args.state === 'canceled' && c.args.aborted_before_send === true))
    assert.ok(mindCalls.some((c) => c.action === 'share-cancel' && c.args.draft_id === 'orphan-draft-1'))

    // P0-03-B: delivery with pendingCore NEVER sends while Core is unreachable, and re-submits desire_ids=['w2'] before sending!
    const dirB = realpathSync(mkdtempSync(join(tmpdir(), 'kin-r2-p0-03b-')))
    t.after(() => rmSync(dirB, { recursive: true, force: true }))
    let coreUp = false
    const callsB = []
    let sentCount = 0
    const hostB = makeHost(dirB, {
      mindCall: async (action, args) => {
        callsB.push({ action, args })
        if (!coreUp) throw new Error('core-offline')
        if (action === 'candidate') return { eligible: false, state: 'drafting', attempt_id: 'att-w2' }
        if (action === 'settle' && args.state === 'pending') return { state: 'pending' }
        return {}
      },
    })
    const delB = new Deliveries(hostB, () => ({
      status: () => ({ state: 'connected' }),
      send: async () => { sentCount++; return { state: 'accepted', id: 'p-w2' } },
    }), async () => {})
    delB.open({
      id: 'att-w2', kind: 'contact', key: 'app', recipient: 'person:person_a', transport: 'app',
      to: { chat: 'app', kind: 'direct' }, parts: [{ text: '关于 B 的消息' }],
      pendingCore: { desire_ids: ['w2'], text: '关于 B 的消息', bubbles: ['关于 B 的消息'] },
    })
    await delB.send('att-w2')
    assert.equal(sentCount, 0) // Did NOT send while Core was offline!

    coreUp = true
    await delB.send('att-w2')
    assert.equal(sentCount, 1)
    const pendingCommit = callsB.find((c) => c.action === 'settle' && c.args.state === 'pending')
    assert.ok(pendingCommit)
    assert.deepEqual(pendingCommit.args.desire_ids, ['w2'])
  })

  it('marks settle partial=true when plan-required artifact is filtered (R2-02) and emits per-part runtime-events with references (P1-06, R2-05)', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-r2-02-05-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const artDir = join(dir, 'KIN', 'creations', 'p_r2', 's_1')
    mkdirSync(artDir, { recursive: true })
    const pdfPath = join(artDir, 'report.pdf')
    const png1 = join(artDir, 'a.png')
    const png2 = join(artDir, 'b.png')
    writeFileSync(pdfPath, '%PDF-1.4\nhello\n')
    writeFileSync(png1, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]))
    writeFileSync(png2, Buffer.from([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8]))

    const host = makeHost(dir, {
      conversations: {
        'wechat:fr_1': { sessionId: 's_wx', channel: 'wechat', recipient: 'person:friend_1', address: { chat: 'fr_1', kind: 'direct' } },
      },
      files: {
        'people.json': {
          people: [
            { id: 'person:person_a', name: '林星', proactive: true, accounts: {} },
            { id: 'person:friend_1', name: '苏禾', proactive: true, accounts: { wechat: 'fr_1' } },
          ],
          groups: [],
        },
        'contact.json': { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 },
        'deliveries.json': {
          // Delivery 1 (R2-02): plan required report.pdf, but only text went out on WeChat -> must settle partial=true!
          'att-missing-pdf': {
            id: 'att-missing-pdf', kind: 'contact', key: 'wechat:fr_1', recipient: 'person:friend_1',
            transport: 'wechat', to: { chat: 'fr_1', kind: 'direct' },
            parts: [{ text: '报告做好了' }], sent: [], state: 'pending', at: new Date().toISOString(),
            requiredFiles: [pdfPath],
          },
          // Delivery 2 (R2-05 + P1-06): 2 bubbles + 2 creation files + references -> 4 runtime-events with distinct bubble_ids!
          'att-multi-part': {
            id: 'att-multi-part', kind: 'contact', key: 'wechat:fr_1', recipient: 'person:friend_1',
            transport: 'wechat', to: { chat: 'fr_1', kind: 'direct' },
            parts: [
              { text: '第一段话' },
              { text: '第二段话' },
              { file: png1, kind: 'image', label: 'a.png' },
              { file: png2, kind: 'image', label: 'b.png' },
            ],
            sent: [], state: 'pending', at: new Date().toISOString(),
            references: [{ unit_id: 'finding_1', version: 1 }],
          },
        },
      },
      services: {
        kin: { persona: () => '你是 Kin。', dimensions: () => ({}), nameOf: () => '苏禾', linkMessage: () => {} },
        kinTransports: {
          get: () => ({ status: () => ({ state: 'connected' }), send: async (_to, _p, id) => ({ state: 'accepted', platformId: `wx_${id}` }) }),
          onInbound: () => () => {},
          stickers: () => [],
          usedSticker: () => {},
        },
      },
    })
    contact(host)
    await host._beats.get('deliveries')()

    const mindCalls = host._mindRequests
    // R2-02 check: missing required PDF -> partial: true!
    const settleMissing = mindCalls.find((c) => c.action === 'settle' && c.args.attempt_id === 'att-missing-pdf')
    assert.ok(settleMissing)
    assert.equal(settleMissing.args.state, 'accepted')
    assert.equal(settleMissing.args.partial, true)
    assert.equal(settleMissing.args.message_id, 'wx_att-missing-pdf:0')
    assert.deepEqual(settleMissing.args.message_ids, ['wx_att-missing-pdf:0'])
    const platformIds = [0, 1, 2, 3].map(i => `wx_att-multi-part:${i}`)
    const settleMulti = mindCalls.find(c => c.action === 'settle' && c.args.attempt_id === 'att-multi-part')
    assert.equal(settleMulti.args.message_id, platformIds[0])
    assert.deepEqual(settleMulti.args.message_ids, platformIds)

    // R2-05 + P1-06 check: 4 runtime-events, all with distinct bubble_ids, references on part 0, and BOTH png1 & png2 artifact paths!
    const multiEvents = mindCalls.filter((c) => c.action === 'runtime-event' && c.args.delivery_id === 'att-multi-part')
    assert.equal(multiEvents.length, 4)
    assert.deepEqual(multiEvents.map(e => e.args.message_id), platformIds)
    assert.deepEqual(multiEvents.map(e => e.args.message_ids), [platformIds, ...platformIds.slice(1).map(id => [id])])
    assert.equal(new Set(multiEvents.map((e) => e.args.bubble_id)).size, 4)
    assert.equal(multiEvents[0].args.draft_id, 'att-multi-part')
    assert.deepEqual(multiEvents[0].args.references, [{ unit_id: 'finding_1', version: 1 }])
    const artPaths = multiEvents.map((e) => e.args.artifact?.path).filter(Boolean)
    assert.deepEqual(artPaths, [png1, png2])
  })

  it('advances different conversation keys concurrently in tick() (R2-03) and settles unconfirmed contact on dismiss/confirm (R2-04)', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-r2-03-04-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))

    let releaseApp
    const appBlocked = new Promise((r) => { releaseApp = r })
    let feishuSent = false
    const hostA = makeHost(dir)
    const delA = new Deliveries(hostA, (name) => ({
      status: () => ({ state: 'connected' }),
      send: async () => {
        if (name === 'app') { await appBlocked; return { state: 'accepted', id: 'app-1' } }
        feishuSent = true
        return { state: 'accepted', id: 'fs-1' }
      },
    }), async () => {})
    delA.open({ id: 'd-app', kind: 'reply', key: 'app', recipient: 'person:person_a', transport: 'app', to: { chat: 'app', kind: 'direct' }, parts: [{ text: 'slow' }] })
    delA.open({ id: 'd-fs', kind: 'reply', key: 'feishu:b', recipient: 'person:person_b', transport: 'feishu', to: { chat: 'b', kind: 'direct' }, parts: [{ text: 'fast' }] })

    const tickPromise = delA.tick(() => true)
    for (let i = 0; i < 30 && !feishuSent; i++) await new Promise((r) => setTimeout(r, 5))
    assert.equal(feishuSent, true) // Feishu completed WHILE Desktop app was still blocked!
    releaseApp()
    await tickPromise

    // R2-04: dismissing a needs-review contact delivery settles Core as canceled + share-cancel!
    const dirB = realpathSync(mkdtempSync(join(tmpdir(), 'kin-r2-04-')))
    t.after(() => rmSync(dirB, { recursive: true, force: true }))
    const callsB = []
    const hostB = makeHost(dirB, {
      files: {
        'people.json': { people: [{ id: 'person:person_a', name: '林星', proactive: true, accounts: {} }], groups: [] },
        'contact.json': { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 },
        'deliveries.json': {
          'att-unconf-1': {
            id: 'att-unconf-1', kind: 'contact', key: 'feishu:a', recipient: 'person:person_a',
            transport: 'feishu', to: { chat: 'a', kind: 'direct' }, parts: [{ text: '不确定有没有发出去' }],
            sent: [{ state: 'unknown' }], state: 'needs-review', at: new Date().toISOString(), remembered: true,
          },
        },
      },
      mindCall: async (action, args) => { callsB.push({ action, args }); return {} },
      services: {
        kin: { persona: () => '你是 Kin。', dimensions: () => ({}), nameOf: () => '林星' },
        kinTransports: { get: () => ({ status: () => ({ state: 'connected' }) }), onInbound: () => () => {}, stickers: () => [] },
      },
    })
    hostB.body = async (req) => req.json()
    contact(hostB)
    const route = hostB._routes.get('/api/kin/contact/delivery')
    const resp = await route.POST(new Request('http://localhost/api/kin/contact/delivery', {
      method: 'POST', body: JSON.stringify({ action: 'dismiss', id: 'att-unconf-1' }),
    }))
    assert.equal(resp.ok, true)
    assert.ok(callsB.some((c) => c.action === 'settle' && c.args.attempt_id === 'att-unconf-1' && c.args.state === 'canceled'))
    assert.ok(callsB.some((c) => c.action === 'share-cancel' && c.args.draft_id === 'att-unconf-1'))
  })
})

describe('P1-11 error-resilient othersReview, P1-12 persisted calendar retries, R2-10 strict cycle lookup, and R2-12 people cap', () => {
  it('advances othersReview cursor when review-due throws on one target (P1-11)', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-r2-p1-11-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const reviewed = []
    const host = makeHost(dir, {
      conversations: {
        'feishu:b': { sessionId: 'sb', channel: 'feishu', recipient: 'person:person_b', address: { chat: 'b', kind: 'direct' } },
        'feishu:c': { sessionId: 'sc', channel: 'feishu', recipient: 'person:friend_c', address: { chat: 'c', kind: 'direct' } },
      },
      mindCall: async (action, args) => {
        if (action === 'review-due') {
          if (args.recipient_person_id === 'person:person_b') throw new Error('transient-b-error')
          return { action: true }
        }
        if (action === 'companion-targets') return {}
        if (action === 'review') { reviewed.push(args.recipient_person_id); return { state: 'complete' } }
        return {}
      },
      services: {
        kin: { persona: () => '你是 Kin。', dimensions: () => ({}), nameOf: () => '苏禾' },
        kinTransports: { get: () => ({ status: () => ({ state: 'connected' }) }), stickers: () => [] },
      },
    })
    const people = {
      people: [
        { id: 'person:person_a', name: '林星', proactive: true, accounts: {} },
        { id: 'person:person_b', name: '周扬', proactive: true, accounts: { feishu: 'b' } },
        { id: 'person:friend_c', name: '苏禾', proactive: true, accounts: { feishu: 'c' } },
      ],
      groups: [],
    }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, waitForReply: false, minGapMinutes: 0, maxPerDay: 10 }
    const deliveries = new Deliveries(host, () => undefined, async () => {})
    const reaching = new Reaching(host, () => people, () => rules, () => ({ heard: '2026-01-01T00:00:00.000Z' }), () => {}, deliveries, { queue: (_k, fn) => fn() })

    const res = await reaching.othersReview()
    assert.equal(res.state, 'complete')
    assert.deepEqual(reviewed, ['person:friend_c'])
    assert.deepEqual(host._mindRequests.map(({ method, action }) => [method, action]), [
      ['call', 'review-due'], ['call', 'review-due'], ['run', 'companion-targets'], ['run', 'review'],
    ])
  })

  it('persists incomplete calendar batches across restarts (P1-12) and scopes findCycle strictly to recipient (R2-10)', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-r2-cal-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    let failSecond = true
    const files = {
      'people.json': {
        people: [
          { id: 'person:person_a', name: '林星', proactive: true, accounts: {} },
          { id: 'person:person_b', name: '周扬', proactive: true, accounts: {} },
          { id: 'person:friend_c', name: '苏禾', proactive: true, accounts: {} },
        ],
        groups: [],
      },
    }
    let schedId = 0
    const makeCalHost = () => makeHost(dir, {
      files,
      services: {
        schedule: {
          create: async () => {
            if (failSecond) throw new Error('scheduler-busy')
            return { id: `sched_${++schedId}` }
          },
          delete: async () => true,
          update: async () => {},
          catalog: async () => [],
        },
      },
    })

    const host1 = makeCalHost()
    // Sync host1.save back into shared `files` map to simulate disk persistence across restart!
    const origSave1 = host1.save
    host1.save = (k, v) => { files[k] = structuredClone(v); origSave1(k, v) }
    calendar(host1)
    const cal1 = host1.ctx.get('kinCalendar')

    // R2-10: create cycle「校准」for person_b, then logging for friend_c MUST NOT update person_b!
    failSecond = false
    await cal1.addCycle({ title: '校准', recipient: 'person:person_b', lastStart: '2026-12-01', by: 'kin' })
    await assert.rejects(() => cal1.logCycle('校准', '2026-12-20', 'person:friend_c'), /找不到周期事项/)
    assert.deepEqual(cal1.cycles()[0].history, ['2026-12-01'])

    // P1-12: partial applyChanges persists pendingBatches in calendar.json!
    failSecond = true
    const tomorrow = new Date(Date.now() + 24 * 3600_000)
    const futureAt = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}T10:00`
    const r1 = await cal1.applyChanges('ev-restart-1', [
      { kind: 'daily_plan', action: 'add', text: '事项一', day: '2026-12-22' },
      { kind: 'reminder', action: 'add', text: '稍后提醒', at: futureAt },
    ])
    assert.equal(r1.applied, 1)
    assert.equal(r1.errors.length, 1)
    assert.ok(files['calendar.json'].pendingBatches['ev-restart-1'])

    // Simulate Host restart: fresh calendar instance automatically retries persisted pendingBatches without duplicating item 0!
    failSecond = false
    const host2 = makeCalHost()
    const origSave2 = host2.save
    host2.save = (k, v) => { files[k] = structuredClone(v); origSave2(k, v) }
    calendar(host2)
    const cal2 = host2.ctx.get('kinCalendar')
    // Wait for startup microtasks then ensure retryPendingChanges settles cleanly.
    await new Promise((r) => setTimeout(r, 20))
    await cal2.retryPendingChanges()
    assert.equal(files['calendar.json'].daily.length, 1)
    assert.equal(files['calendar.json'].reminders.filter((r) => r.text === '稍后提醒').length, 1)
    assert.equal(files['calendar.json'].pendingBatches, undefined)
  })

  it('caps peopleAliasesOf and peopleNamesOf at 128 while prioritizing owners (R2-12)', async () => {
    const { peopleAliasesOf, peopleNamesOf } = await import(pathToFileURL(join(outDir, 'contact/people.js')).href)
    const people = [
      { id: 'person:person_a', name: '林星', role: 'owner', proactive: true, accounts: {} },
      ...Array.from({ length: 135 }, (_, i) => ({
        id: `person:c${i}`, name: `联系人${i}`, role: 'contact', proactive: false, accounts: {},
      })),
      { id: 'person:co_owner', name: '周扬', role: 'owner', proactive: true, accounts: {} },
    ]
    const aliases = peopleAliasesOf({ people, groups: [] })
    const names = peopleNamesOf({ people, groups: [] })
    assert.equal(Object.keys(aliases).length, 128)
    assert.equal(Object.keys(names).length, 128)
    assert.ok(aliases['person:person_a'])
    assert.ok(aliases['person:co_owner'])
    assert.equal(names['person:co_owner'], '周扬')
  })
})

describe('Round 3 surgical fixes: R3-03, R3-05, R3-11, R3-12, R3-14', () => {
  it('resolveReview never fabricates accepted receipts for unattempted parts (R3-03) and confirmPendingCore avoids settle loops (R3-05)', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-r3-del-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const settledCalls = []
    const mindCalls = []
    let probeReply = { eligible: false, reason: 'contact-preference-needs-review' }
    const host = makeHost(dir, {
      files: {
        'deliveries.json': {
          'att-partial-rev': {
            id: 'att-partial-rev', kind: 'contact', key: 'feishu:a', recipient: 'person:person_a',
            transport: 'feishu', to: { chat: 'a', kind: 'direct' },
            parts: [{ text: '第一句' }, { file: join(dir, 'report.pdf'), kind: 'file', label: 'report.pdf' }],
            requiredFiles: [join(dir, 'report.pdf')],
            sent: [{ state: 'unknown' }],
            state: 'needs-review', at: new Date().toISOString(), remembered: false,
          },
        },
      },
      mindCall: async (action, args) => {
        mindCalls.push({ action, args })
        if (action === 'candidate') return probeReply
        return {}
      },
    })
    const deliveries = new Deliveries(host, () => ({ send: async () => ({ state: 'accepted', id: 'm1' }) }), async (d) => { settledCalls.push(d.id) })

    // R3-03: confirming delivered only upgrades actually attempted `unknown` part 0, NOT unattempted part 1!
    const resolved = await deliveries.resolveReview('att-partial-rev', true)
    assert.equal(resolved.sent.length, 1)
    assert.equal(resolved.sent[0].state, 'accepted')

    // R3-05a: preference-needs-review waits instead of canceling pendingCore!
    deliveries.open({
      id: 'att-wait-pref', kind: 'contact', key: 'feishu:a', recipient: 'person:person_a',
      transport: 'feishu', to: { chat: 'a', kind: 'direct' }, parts: [{ text: '等一等' }],
      pendingCore: { desire_ids: ['d1'], text: '等一等', bubbles: ['等一等'] },
    })
    await deliveries.send('att-wait-pref', () => true)
    assert.equal(deliveries.get('att-wait-pref').state, 'pending')
    assert.ok(deliveries.get('att-wait-pref').pendingCore)

    // R3-05b: when Core has already moved past the attempt, locally cancels with remembered=true without calling settled()!
    probeReply = { eligible: false, reason: 'no-actionable-desire' }
    settledCalls.length = 0
    await deliveries.send('att-wait-pref', () => true)
    assert.equal(deliveries.get('att-wait-pref').state, 'cancelled')
    assert.equal(deliveries.get('att-wait-pref').remembered, true)
    assert.deepEqual(settledCalls, [])
    assert.ok(mindCalls.some((c) => c.action === 'share-cancel' && c.args.draft_id === 'att-wait-pref'))
  })

  it('reuses directDesktop sayId/sessionId on retry to prevent duplicate messages (R3-11) and preserves concurrent pendingAttachments (R3-12)', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-r3-conv-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const { Conversations } = await import(pathToFileURL(join(outDir, 'contact/conversations.js')).href)
    let flushFails = true
    const makeAgent = events => {
      const session = {
        surface: { nodes: [0] },
        get seq() { return events.length },
        eventAt: (s) => events[Number(s)],
        append: (type, data) => {
          const ev = { type, data: { ...data, id: `ev-${events.length}` }, seq: events.length }
          events.push(ev)
          return ev
        },
      }
      return { session, whenIdle: async () => {}, runMaintenance: async fn => fn() }
    }
    const events = [{ type: 'system/message', seq: 0, data: {} }]
    const other = makeAgent([{ type: 'system/message', seq: 0, data: {} }])
    const otherAppend = t.mock.method(other.session, 'append')
    const agents = new Map([['sess-desktop', makeAgent(events)], ['sess_app', other]])
    const resolvedSessions = []
    let releaseRetryA
    const retryAStarted = new Promise((r) => { releaseRetryA = r })
    let finishRetryA
    const retryAGate = new Promise((r) => { finishRetryA = r })
    const saved = {}
    const host = makeHost(dir, {
      mindCall: async (action, args) => {
        if (action === 'runtime-event' && args.id === 'att-a') {
          releaseRetryA()
          await retryAGate
          return { source_id: 's-a' }
        }
        return {}
      },
      services: {
        sessionController: { resolveAgent: async sessionId => {
          resolvedSessions.push(sessionId)
          return { agent: agents.get(sessionId) }
        } },
        sessions: { flush: async () => { if (flushFails) throw new Error('disk-busy') } },
        kin: { nameOf: () => '林星', linkMessage: () => {} },
      },
    })
    const origSave = host.save
    host.save = (k, v) => { saved[k] = structuredClone(v); origSave(k, v) }
    let convs
    const delRef = new Deliveries(host, (name) => (name === 'app' ? convs.app : undefined), async () => {})
    convs = new Conversations(host, () => ({ people: [], groups: [] }), () => delRef, () => undefined, () => {}, () => ({ kind: 'reply' }))

    // R3-11: initial say() appends once, then flush fails; fallback Delivery carries directDesktop { sessionId, sayId }.
    await assert.rejects(() => convs.say('sess-desktop', 'msg-desk-1', '[图片：cat.png]', '你发的图片'), /disk-busy/)
    assert.equal(events.length, 2)
    flushFails = false
    delRef.open({
      id: 'msg-desk-1', kind: 'reply', key: 'app', recipient: 'person:person_a', transport: 'app',
      to: { chat: 'app', kind: 'direct' }, parts: [{ text: '[图片：cat.png]' }],
      directDesktop: { sessionId: 'sess-desktop', sayId: 'msg-desk-1' },
    })
    await delRef.send('msg-desk-1', () => true)
    assert.deepEqual(resolvedSessions, ['sess-desktop', 'sess-desktop'])
    assert.equal(otherAppend.mock.callCount(), 0)
    assert.equal(delRef.get('msg-desk-1').state, 'accepted')
    assert.equal(events.length, 2) // Deduplicated by exact sayId: zero duplicate bubble!

    // R3-12: queueing attachment B while attachment A is mid-retry must NOT lose B when A finishes!
    convs.inbox.pendingAttachments = [{ id: 'att-a', at: new Date().toISOString(), tries: 0, payload: { id: 'att-a', kind: 'artifact-observed' } }]
    const retryPromise = convs.retryPendingAttachments()
    await retryAStarted
    convs.inbox.pendingAttachments.push({ id: 'att-b', at: new Date().toISOString(), tries: 0, payload: { id: 'att-b', kind: 'artifact-observed' } })
    finishRetryA()
    await retryPromise
    assert.deepEqual(convs.inbox.pendingAttachments.map((x) => x.id), ['att-b'])
    convs.close()
  })

  it('rejects cycle lookup by ID when recipientHint points to another person (R3-14)', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-r3-cyc-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const host = makeHost(dir, {
      files: {
        'people.json': {
          people: [
            { id: 'person:person_a', name: '林星', proactive: true, accounts: {} },
            { id: 'person:person_b', name: '周扬', proactive: true, accounts: {} },
            { id: 'person:friend_c', name: '苏禾', proactive: true, accounts: {} },
          ],
          groups: [],
        },
      },
      services: { schedule: { create: async () => ({ id: 's1' }), delete: async () => true, update: async () => {}, catalog: async () => [] } },
    })
    calendar(host)
    const cal = host.ctx.get('kinCalendar')
    const created = await cal.addCycle({ title: '定期检查', recipient: 'person:person_b', lastStart: '2026-12-01', by: 'kin' })
    await assert.rejects(() => cal.logCycle(created.id, '2026-12-20', 'person:friend_c'), /找不到周期事项/)
    assert.deepEqual(cal.cycles()[0].history, ['2026-12-01'])
  })
})
