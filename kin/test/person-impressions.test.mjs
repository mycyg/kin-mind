import { describe, it, before, after, beforeEach } from 'node:test'
import { Server } from 'node:http'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestSession as makeSession } from './helpers/session.mjs'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-person-impressions-'))
const outDir = join(tempRoot, 'dist')

let indexMod
let modelsMod
let presetMod
let renderMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/index.ts'),
      join(kinRoot, 'src/models.ts'),
      join(kinRoot, 'src/preset.ts'),
      join(kinRoot, 'src/render.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    splitting: true,
    packages: 'external',
  })
  indexMod = await import(pathToFileURL(join(outDir, 'index.js')).href)
  modelsMod = await import(pathToFileURL(join(outDir, 'models.js')).href)
  presetMod = await import(pathToFileURL(join(outDir, 'preset.js')).href)
  renderMod = await import(pathToFileURL(join(outDir, 'render.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

const NAMES = {
  'person:person_a': '小光',
  'person:person_b': '小美',
  'person:person_c': '小川',
}
const nameOf = (id) => NAMES[id] ?? id

function makeAnswer({ mood = '平静', traits = ['细心'], people = [], memories = [] } = {}) {
  const lines = []
  if (mood) {
    lines.push(JSON.stringify({ id: 'affect', text: JSON.stringify({ affect_layers: { feeling: mood } }) }))
  }
  if (traits) {
    lines.push(JSON.stringify({ id: 'self-traits', text: JSON.stringify({ established: traits }) }))
  }
  if (people.length) {
    const allSources = [...new Set(people.flatMap((p) => p.source_ids ?? []))]
    const allRecords = [...new Set(people.flatMap((p) => p.record_ids ?? []))]
    lines.push(JSON.stringify({
      id: 'person-impressions',
      revision: people.reduce((sum, p) => sum + (p.revision ?? 1), 0),
      basis: 'derived_impression',
      source_ids: allSources,
      record_ids: allRecords,
      text: JSON.stringify({
        version: 1,
        people: people.map((p) => ({
          person_id: p.person_id,
          revision: p.revision ?? 1,
          char_count: (p.rendered ?? '').length,
          budget: p.budget ?? 800,
          refreshed_at: p.refreshed_at ?? '2026-12-01T10:00:00Z',
          rendered: p.rendered,
          source_ids: p.source_ids ?? [],
          record_ids: p.record_ids ?? [],
        })),
      }),
    }))
  }
  for (const mem of memories) {
    lines.push(JSON.stringify(mem))
  }
  return { rendered_text: lines.join('\n') }
}

describe('renderContext: zero-duplicate per-person impressions & erasure rests', () => {
  it('renders impressions on turn 1 and emits 0 impression text on turn 2 even when self-traits and mood change', () => {
    const personA = {
      person_id: 'person:person_a',
      revision: 2,
      rendered: '爱喝浅烘手冲咖啡，周末常去书店闲逛。（可查：咖啡豆）',
      source_ids: ['src_imp_a1'],
      record_ids: ['mem_imp_a1'],
    }
    const turn1Answer = makeAnswer({ mood: '平静', traits: ['细心'], people: [personA] })
    const r1 = renderMod.renderContext(turn1Answer, {}, nameOf, {
      shown: undefined,
      shownStanding: '',
      shownImpressions: new Map(),
    })

    assert.ok(r1.text.includes('你此刻的感受：平静。'))
    assert.ok(r1.text.includes('你眼中的自己：\n- 细心'))
    assert.ok(
      r1.text.includes('你心里对大家的大致印象（具体细节记不清就用 kin_recall 查）：\n【小光】\n爱喝浅烘手冲咖啡，周末常去书店闲逛。（可查：咖啡豆）'),
      'turn 1 must render natural impression header and 【name】 block',
    )
    assert.ok(!r1.standingText.includes('爱喝浅烘手冲咖啡'), 'person-impressions must stay separate from standingText')
    assert.ok(!r1.feeling.includes('爱喝浅烘手冲咖啡'), 'person-impressions must stay separate from feeling')
    assert.equal(r1.personImpressions.get('person:person_a'), personA.rendered)
    assert.equal(r1.emittedImpressions.get('person:person_a'), personA.rendered)
    assert.ok(r1.rests.includes('src_imp_a1'), 'emitted impression source_ids must be tracked in rests')
    assert.ok(r1.rests.includes('mem_imp_a1'), 'emitted impression record_ids must be tracked in rests')
    assert.ok(!r1.rests.includes('person-impressions'), 'STANDING id itself must never pollute rests')
    assert.deepEqual(renderMod.memoriesOf(turn1Answer, nameOf), [], 'person-impressions must stay out of memoriesOf()')

    // Turn 2: mood AND self-traits both change, while person:person_a impression is UNCHANGED.
    const turn2Answer = makeAnswer({
      mood: '有点雀跃',
      traits: ['细心', '喜欢听雨声'],
      people: [personA],
    })
    const r2 = renderMod.renderContext(turn2Answer, {}, nameOf, {
      shown: r1.moodLine,
      shownStanding: r1.standingText,
      shownImpressions: r1.personImpressions,
    })

    assert.ok(r2.text.includes('你此刻的感受：有点雀跃。'))
    assert.ok(r2.text.includes('喜欢听雨声'))
    assert.ok(!r2.text.includes('你心里对大家的大致印象'), 'unchanged impressions must emit 0 impression text even when mood/traits change')
    assert.ok(!r2.text.includes('爱喝浅烘手冲咖啡'))
    assert.equal(r2.impressionText, '')
    assert.equal(r2.emittedImpressions.size, 0)
    assert.equal(r2.personImpressions.get('person:person_a'), personA.rendered)
    assert.deepEqual(r2.rests, [], 'un-emitted impressions must not add stale rests to unrelated turns')
  })

  it('injects ONLY the updated person when person:person_b changes while person:person_a is unchanged', () => {
    const a1 = {
      person_id: 'person:person_a',
      revision: 1,
      rendered: '习惯早起跑步，喝美式不加糖。',
      source_ids: ['src_a1'],
      record_ids: ['mem_a1'],
    }
    const b1 = {
      person_id: 'person:person_b',
      revision: 1,
      rendered: '爱养多肉植物，常用胶片机拍照。',
      source_ids: ['src_b1'],
      record_ids: ['mem_b1'],
    }
    const r1 = renderMod.renderContext(makeAnswer({ people: [a1, b1] }), {}, nameOf, {
      shownStanding: '',
      shownImpressions: new Map(),
    })
    assert.ok(r1.text.includes('【小光】\n习惯早起跑步'))
    assert.ok(r1.text.includes('【小美】\n爱养多肉植物'))
    assert.deepEqual(new Set(r1.rests), new Set(['src_a1', 'mem_a1', 'src_b1', 'mem_b1']))

    // Now ONLY person:person_b changes.
    const b2 = {
      person_id: 'person:person_b',
      revision: 2,
      rendered: '爱养多肉植物，最近新买了拍立得（2026-11-28）。',
      source_ids: ['src_b2'],
      record_ids: ['mem_b2'],
    }
    const r2 = renderMod.renderContext(makeAnswer({ people: [a1, b2] }), {}, nameOf, {
      shown: r1.moodLine,
      shownStanding: r1.standingText,
      shownImpressions: r1.personImpressions,
    })

    assert.ok(r2.text.includes('【小美】\n爱养多肉植物，最近新买了拍立得（2026-11-28）。'))
    assert.ok(!r2.text.includes('【小光】'), 'unchanged person:person_a must NOT be re-injected')
    assert.ok(!r2.text.includes('习惯早起跑步'))
    assert.deepEqual([...r2.emittedImpressions.keys()], ['person:person_b'])
    assert.deepEqual(new Set(r2.rests), new Set(['src_b2', 'mem_b2']), 'rests must track only emitted person_b refs')
  })

  it('renders all non-empty impressions cleanly for stateless proactive drafts (no shownImpressions passed)', () => {
    const a = { person_id: 'person:person_a', rendered: '喜欢傍晚散步。', source_ids: ['src_p1'], record_ids: [] }
    const empty = { person_id: 'person:person_b', rendered: '   ', source_ids: ['src_empty'], record_ids: [] }
    const r = renderMod.renderContext(makeAnswer({ people: [a, empty] }), {}, nameOf)
    assert.ok(r.text.includes('【小光】\n喜欢傍晚散步。'))
    assert.ok(!r.text.includes('【小美】'), 'empty rendered entries must be skipped')
    assert.deepEqual(r.rests, ['src_p1'])
  })
})

describe('preset.ts: KV-cache-safe system prompt, cold-restart dedup, compaction reset & erasure redaction', () => {
  function mountPreset({ session, getAnswer, erased = new Map() }) {
    const listeners = new Map()
    const sections = []
    const variables = new Map()
    const fakeCtx = {
      kin: {
        mind: {
          async call(action) {
            if (action === 'memory-context') return getAnswer()
            if (action === 'ingest') return { source_id: 'src_user_turn' }
            return {}
          },
        },
        persona: () => 'STATIC_PERSONA_BODY',
        nameOf,
        dimensions: () => ({}),
        channelOf: () => 'app',
        scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }),
        recorded: () => 0,
        markRecorded: () => {},
        replying: () => {},
        nudge: () => {},
        timeline: { begin() {}, mark() {}, rest() {} },
        seen: () => 0,
        restsOf: () => new Set(),
        forget: async () => {},
        erased,
        summaries: new Map(),
        replyTargets: new Map(),
        lastSources: new Map(),
        stepNotes: new Map(),
      },
      systemPrompt: {
        variable: (k, fn) => { variables.set(k, fn); return () => {} },
        section: (def) => { sections.push(def); return () => {} },
        getSectionOrder: () => 100,
      },
      tools: { register: () => {} },
      effect: (fn) => { fn(); return () => {} },
      plugin: () => {},
      get: () => undefined,
      logger: () => ({ warn() {} }),
      on: (ev, fn) => {
        const list = listeners.get(ev) ?? []
        list.push(fn)
        listeners.set(ev, list)
        return () => {}
      },
    }
    presetMod.apply(fakeCtx)
    const preStep = listeners.get('agent/pre-step')[0]
    const onEvent = listeners.get('session/event')[0]
    const agent = { session, model: { select() {} } }

    const runTurn = async (text = '聊聊日常') => {
      const msg = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
      const dec = await preStep(
        { agent, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'continue', messages: [msg] }),
      )
      const ctxMsg = dec.messages.find((m) => m.source?.kind === 'kin-context')
      if (ctxMsg) {
        session.append('user/message', ctxMsg, { surfaceOp: 'append' })
        onEvent(session, session.eventAt(Number(session.seq) - 1))
      }
      return ctxMsg
    }

    return { runTurn, onEvent, sections, variables }
  }

  it('deduplicates across live turns, hydrates across cold restarts, resets on compaction/end, and keeps system prompt immutable', async () => {
    const session = makeSession(SessionId('s-imp-lifecycle'))
    let currentAnswer = makeAnswer({
      mood: '平静',
      traits: ['细心'],
      people: [
        { person_id: 'person:person_a', revision: 1, rendered: '喜欢手冲咖啡，周三傍晚常去游泳。', source_ids: ['src_a1'], record_ids: ['mem_a1'] },
        { person_id: 'person:person_b', revision: 1, rendered: '喜欢胶片摄影。', source_ids: ['src_b1'], record_ids: ['mem_b1'] },
      ],
    })

    // Process 1: verify system prompt immutability + PRESENCE guidance.
    const proc1 = mountPreset({ session, getAnswer: () => currentAnswer })
    const presence = proc1.sections.find((s) => s.name === 'kin-presence')
    assert.ok(presence, 'kin-presence section must be registered')
    assert.ok(presence.text.includes('你心里对大家的大致印象'), 'PRESENCE must describe person impressions block')
    assert.ok(presence.text.includes('kin_recall'), 'PRESENCE must direct deeper lookups to kin_recall')
    const personaBefore = proc1.variables.get('kin_persona')()

    // Turn 1: emits BOTH person_a and person_b, persists compact 16-hex digests in source.impressions + rests!
    const ctx1 = await proc1.runTurn('早呀')
    assert.ok(ctx1)
    const text1 = ctx1.content[0].text
    assert.ok(text1.includes('【小光】\n喜欢手冲咖啡，周三傍晚常去游泳。'))
    assert.ok(text1.includes('【小美】\n喜欢胶片摄影。'))
    assert.ok(ctx1.source.impressions, 'turn 1 kin-context must store source.impressions digests')
    assert.match(ctx1.source.impressions['person:person_a'], /^[0-9a-f]{16}$/)
    assert.match(ctx1.source.impressions['person:person_b'], /^[0-9a-f]{16}$/)
    assert.ok(ctx1.source.rests.includes('src_a1'))
    assert.ok(ctx1.source.rests.includes('mem_a1'))
    assert.ok(ctx1.source.rests.includes('src_b1'))
    assert.ok(ctx1.source.rests.includes('mem_b1'))

    // Turn 2: mood & self-traits change, impressions unchanged -> ZERO impression text!
    currentAnswer = makeAnswer({
      mood: '有点好奇',
      traits: ['细心', '爱琢磨新东西'],
      people: [
        { person_id: 'person:person_a', revision: 1, rendered: '喜欢手冲咖啡，周三傍晚常去游泳。', source_ids: ['src_a1'], record_ids: ['mem_a1'] },
        { person_id: 'person:person_b', revision: 1, rendered: '喜欢胶片摄影。', source_ids: ['src_b1'], record_ids: ['mem_b1'] },
      ],
    })
    const ctx2 = await proc1.runTurn('今天天气不错')
    assert.ok(ctx2)
    assert.ok(!ctx2.content[0].text.includes('你心里对大家的大致印象'), 'live turn 2 must NOT re-inject unchanged impressions')
    assert.equal(ctx2.source.impressions, undefined)
    assert.equal(proc1.variables.get('kin_persona')(), personaBefore, 'system persona must stay 100% immutable')

    // Cold restart (Process 2 on the SAME persisted session log): fresh empty in-memory maps!
    const proc2 = mountPreset({ session, getAnswer: () => currentAnswer })

    // Turn 3 after cold restart: hydrates header/mood/traits/impressions -> ZERO duplicate context!
    const ctx3 = await proc2.runTurn('重启后接着聊')
    assert.equal(ctx3, undefined, 'cold restart with unchanged header/mood/traits/impressions must emit 0 duplicate context')

    // Turn 4: ONLY person:person_b changes -> injects ONLY person:person_b and records only person:person_b digest!
    currentAnswer = makeAnswer({
      mood: '有点好奇',
      traits: ['细心', '爱琢磨新东西'],
      people: [
        { person_id: 'person:person_a', revision: 1, rendered: '喜欢手冲咖啡，周三傍晚常去游泳。', source_ids: ['src_a1'], record_ids: ['mem_a1'] },
        { person_id: 'person:person_b', revision: 2, rendered: '喜欢胶片摄影，2026-12-01 刚换了新镜头。', source_ids: ['src_b2'], record_ids: ['mem_b2'] },
      ],
    })
    const ctx4 = await proc2.runTurn('小美换了镜头')
    assert.ok(ctx4)
    assert.ok(ctx4.content[0].text.includes('【小美】\n喜欢胶片摄影，2026-12-01 刚换了新镜头。'))
    assert.ok(!ctx4.content[0].text.includes('【小光】'), 'unchanged person:person_a must stay deduplicated')
    assert.deepEqual(Object.keys(ctx4.source.impressions), ['person:person_b'])
    assert.deepEqual(new Set(ctx4.source.rests), new Set(['src_b2', 'mem_b2']))

    // Second cold restart (Process 3): merges Turn 1 + Turn 4 digests -> Turn 5 emits 0 impressions!
    const proc3 = mountPreset({ session, getAnswer: () => currentAnswer })
    const ctx5 = await proc3.runTurn('再次重启测试')
    assert.ok(!ctx5?.content[0].text.includes('你心里对大家的大致印象'), 'second cold restart must merge latest per-person digests')

    // Failed compaction/end must NOT reset shownImpressions!
    session.append('compaction/end', { compactionId: 'cmp_failed', reason: 'auto', error: 'timeout' })
    proc3.onEvent(session, session.eventAt(Number(session.seq) - 1))
    const ctx6 = await proc3.runTurn('失败压缩后')
    assert.equal(ctx6, undefined, 'failed compaction must not reset hints or re-inject impressions')

    // Successful compaction/end resets shownImpressions -> next turn gets BOTH impressions ONCE at head of new window!
    session.append('compaction/end', { compactionId: 'cmp_ok', reason: 'auto' })
    proc3.onEvent(session, session.eventAt(Number(session.seq) - 1))
    const ctx7 = await proc3.runTurn('压缩后第一轮')
    assert.ok(ctx7)
    assert.ok(ctx7.content[0].text.includes('【小光】\n喜欢手冲咖啡，周三傍晚常去游泳。'))
    assert.ok(ctx7.content[0].text.includes('【小美】\n喜欢胶片摄影，2026-12-01 刚换了新镜头。'))
    assert.deepEqual(new Set(Object.keys(ctx7.source.impressions)), new Set(['person:person_a', 'person:person_b']))

    // Turn 8 (second turn after compaction): back to ZERO duplicate impressions!
    const ctx8 = await proc3.runTurn('压缩后第二轮')
    assert.equal(ctx8, undefined, 'second turn after compaction must emit 0 duplicate blocks')
  })

  it('redacts old kin-context blocks via KinModel when an impression source_id is erased and re-hydrates cleanly after restart', async () => {
    const session = makeSession(SessionId('s-imp-erasure'))
    const erased = new Map()
    let answer = makeAnswer({
      people: [
        { person_id: 'person:person_a', revision: 1, rendered: '合成测试印象：下周二要交设计稿。', source_ids: ['src_doomed_1'], record_ids: ['mem_doomed_1'] },
      ],
    })
    const proc1 = mountPreset({ session, getAnswer: () => answer, erased })
    const ctx1 = await proc1.runTurn('聊工作')
    assert.ok(ctx1 && ctx1.source.rests.includes('src_doomed_1'))

    // Simulate Core deleting src_doomed_1 and host recording it in model.erased.
    erased.set('src_doomed_1', Date.now())
    const seenByUpstream = []
    const kinModel = new modelsMod.KinModel(
      {
        llm: {
          resolveModelInfo: async () => ({ provider: 'p', id: 'm', name: 'm', context: { contextWindow: 128_000 }, defaultMaxTokens: 4096 }),
          imageRequestPricing: () => undefined,
          fileRequestText: () => '',
          async *stream(opts) {
            seenByUpstream.push(opts.messages)
            yield { type: 'text-delta', index: 0, text: 'ok' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        },
      },
      () => [{ provider: 'p', model: 'm' }],
    )
    kinModel.erased.set('src_doomed_1', Date.now())
    for await (const _ of kinModel.stream({
      provider: 'kin',
      model: 'task',
      messages: [ctx1],
    })) {}
    assert.equal(seenByUpstream.length, 1)
    assert.ok(!seenByUpstream[0][0].content[0].text.includes('下周二要交设计稿'), 'erased impression block must be redacted before reaching model')
    assert.ok(seenByUpstream[0][0].content[0].text.includes('已经撤下'))

    // On cold restart after redaction, hydration skips the redacted block so surviving impression re-appears!
    answer = makeAnswer({
      people: [
        { person_id: 'person:person_a', revision: 1, rendered: '合成测试印象：下周二要交设计稿。', source_ids: ['src_clean_2'], record_ids: [] },
      ],
    })
    const proc2 = mountPreset({ session, getAnswer: () => answer, erased })
    const ctxAfterRestart = await proc2.runTurn('重启后确认')
    assert.ok(ctxAfterRestart.content[0].text.includes('【小光】\n合成测试印象：下周二要交设计稿。'))
  })
})

it('checks persisted owner opt-out before phone or calendar access after remount and midnight', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 1, 12).getTime() })
  let optedOut = true
  const calls = []
  let pendingProbe, pendingPhone
  const mount = () => {
    let handlers
    const services = {
      kinMcpBridges: {
        statuses: () => [{ connected: true, id: 'bridge', toolNames: ['phone_status', 'phone_usage'] }],
        callReadOnlyTool: async (_, name) => {
          calls.push(name)
          if (pendingPhone) await pendingPhone.promise
          return { ok: true, text: '{}' }
        },
      },
      kinCalendar: { items: () => { calls.push('calendar'); return [] } },
    }
    indexMod.registerLivingRoutes({
      route: (path, routes) => { if (path === '/api/kin/owner-state') handlers = routes },
      ctx: { get: key => services[key] },
      body: req => req.json(),
      load: () => ({}),
      conversations: () => ({}),
      heartbeat: { nudge: () => calls.push('nudge') },
      mind: { call: async (action, args) => {
        if (action === 'ingest') return calls.push(['ingest', args.text])
        assert.equal(action, 'owner-state')
        calls.push(args.action)
        if (args.action === 'read' && pendingProbe) return pendingProbe.promise
        if (args.action === 'opt-out-today') optedOut = args.enabled
        if (optedOut) assert.equal(args.phone, undefined)
        return { doNotReadToday: optedOut }
      } },
    }, {})
    return input => input ? handlers.POST({ method: 'POST', json: async () => input }) : handlers.GET({ method: 'GET' })
  }
  for (const input of [undefined, { action: 'correct', axis: 'energy', band: 'low' }, { action: 'clear-correction' }]) {
    const request = mount()
    assert.equal((await request(input)).doNotReadToday, true)
    assert.deepEqual(calls.splice(0), input ? ['read', input.action] : ['read'])
    await request()
    assert.deepEqual(calls.splice(0), ['read'])
  }
  const request = mount()
  await request({ action: 'opt-out-today', enabled: true })
  assert.deepEqual(calls.splice(0), ['opt-out-today'])
  const assertSignalsBefore = action => {
    assert.equal(calls.pop(), action)
    assert.deepEqual(calls.splice(0).sort(), ['calendar', 'phone_status', 'phone_usage'])
  }
  await request({ action: 'opt-out-today', enabled: false })
  assertSignalsBefore('opt-out-today')
  await request()
  assertSignalsBefore('read')
  t.mock.timers.tick(86400000)
  optedOut = true
  await request()
  assert.deepEqual(calls.splice(0), ['read'])
  optedOut = false
  await mount()()
  assert.equal(calls.shift(), 'read')
  assertSignalsBefore('read')

  const correction = { action: 'correct', axis: 'energy', band: 'steady', note: 'sample' }
  optedOut = true
  await mount()(correction)
  assert.deepEqual(calls.splice(-2), [['ingest', 'sample'], 'nudge'])
  assert.deepEqual(calls.splice(0), ['read', 'correct'])
  optedOut = false
  await mount()(correction)
  assert.deepEqual(calls.splice(-2), [['ingest', 'sample'], 'nudge'])
  assert.equal(calls.shift(), 'read')
  assertSignalsBefore('correct')

  pendingProbe = Promise.withResolvers()
  const cold = mount()
  const reads = Promise.all([cold(), cold()])
  await cold({ action: 'opt-out-today', enabled: true })
  pendingProbe.resolve({ doNotReadToday: false })
  pendingProbe = undefined
  assert.deepEqual((await reads).map(r => r.doNotReadToday), [true, true])
  assert.deepEqual(calls.splice(0), ['read', 'opt-out-today', 'read', 'read'])

  pendingPhone = Promise.withResolvers()
  const resume = cold({ action: 'opt-out-today', enabled: false })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.splice(0).sort(), ['calendar', 'phone_status'])
  await cold({ action: 'opt-out-today', enabled: true })
  pendingPhone.resolve()
  assert.equal((await resume).doNotReadToday, true)
  assert.deepEqual(calls.splice(0), ['opt-out-today', 'read'])

  pendingProbe = Promise.withResolvers()
  const crossingMidnight = mount()()
  t.mock.timers.tick(86400000)
  pendingProbe.resolve({ doNotReadToday: false })
  pendingProbe = undefined
  assert.equal((await crossingMidnight).doNotReadToday, true)
  assert.deepEqual(calls, ['read', 'read'])
})

describe('HTTP APIs: /api/kin/impressions*, settings feature flag, and world summary', () => {
  beforeEach(t => {
    // The fake Core never calls the model relay. Route requests go through the registered fetch handler.
    t.mock.method(Server.prototype, 'listen', function (_port, _host, ready) {
      this.address = () => ({ port: 1234 })
      ready()
      return this
    }, { times: 1 })
  })

  function setupHost({ failImpressions = false, refreshResult, pendingItems = [] } = {}) {
    const dir = mkdtempSync(join(tempRoot, 'host-imp-'))
    const dataDir = join(dir, 'home')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'people.json'), JSON.stringify({
      people: [
        { id: 'person:person_a', name: '小光', proactive: true, accounts: {} },
        { id: 'person:person_b', name: '小美', proactive: true, accounts: {} },
      ],
      groups: [],
    }))

    const actionsLog = join(dir, 'actions.jsonl')
    const fakePy = join(dir, 'fake-py.mjs')
    writeFileSync(fakePy, `#!/usr/bin/env node
import { appendFileSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const failImpressions = ${JSON.stringify(failImpressions)}

if (args.includes('worker')) {
  setInterval(() => {}, 60000)
} else if (args.includes('serve')) {
  let settings = {}
  const store = {
    'person:person_a': {
      person_id: 'person:person_a',
      name: '小光',
      revision: 3,
      refreshed_at: '2026-12-01T08:00:00Z',
      dirty: false,
      budget: 800,
      items: [
        {
          id: 'imp_1',
          person_id: 'person:person_a',
          bucket: 'preference',
          text: '爱喝手冲咖啡',
          as_of: null,
          expires_at: null,
          recall_hint: '咖啡豆',
          basis: 'observed',
          updated_at: '2026-12-01T08:00:00Z',
        },
      ],
    },
    'person:person_b': {
      person_id: 'person:person_b',
      name: '小美',
      revision: 1,
      refreshed_at: null,
      dirty: true,
      budget: 800,
      items: ${JSON.stringify(pendingItems)},
    },
  }
  const renderCard = (card, overrideName) => {
    const rendered = card.items.map((it) => it.text).join('；')
    return {
      person_id: card.person_id,
      name: overrideName || card.name,
      revision: card.revision,
      refreshed_at: card.refreshed_at,
      dirty: card.dirty,
      char_count: rendered.length,
      budget: card.budget,
      rendered,
      items: card.items,
    }
  }
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return
    const req = JSON.parse(line)
    appendFileSync(${JSON.stringify(actionsLog)}, JSON.stringify(req) + '\\n')
    let result = { ok: true }
    if (req.action === 'ensure-initialized') {
      mkdirSync(${JSON.stringify(join(dataDir, 'db'))}, { recursive: true })
    } else if (req.action === 'configure-memory') {
      settings = { ...settings, ...(req.args || {}) }
      result = settings
    } else if (req.action === 'read') {
      result = { state: { dimensions: {}, desires: [] }, memory: { settings } }
    } else if (req.action === 'diary') {
      result = { total: 1, entries: [] }
    } else if (req.action === 'dreams') {
      result = { total: 0, dreams: [] }
    } else if (req.action === 'letters') {
      result = { items: [] }
    } else if (req.action === 'explorations') {
      result = { total: 0, activities: [] }
    } else if (req.action === 'creations') {
      result = { creations: [] }
    } else if (req.action === 'window-notes-list') {
      result = { enabled: false, total: 0, notes: [] }
    } else if (req.action === 'person-impressions-list') {
      if (failImpressions) {
        process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { error: 'RuntimeError', code: 'impressions unavailable' } }) + '\\n')
        return
      }
      const requested = Array.isArray(req.args?.people) ? req.args.people : []
      const cards = requested.map((p) => {
        const card = store[p.id] || { person_id: p.id, name: p.name, revision: 0, refreshed_at: null, dirty: false, budget: 800, items: [] }
        return renderCard(card, p.name)
      })
      result = { enabled: settings.person_impressions !== false, budget: 800, people: cards }
    } else if (req.action === 'person-impressions-edit') {
      const a = req.args || {}
      const pid = a.person_id
      if (!store[pid]) store[pid] = { person_id: pid, name: a.name || pid, revision: 0, refreshed_at: null, dirty: false, budget: 800, items: [] }
      const card = store[pid]
      if (a.action === 'upsert') {
        if (typeof a.text !== 'string' || !a.text.trim()) {
          process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { error: 'ValueError', code: 'text required' } }) + '\\n')
          return
        }
        const id = a.id || ('imp_' + (card.items.length + 10))
        const nextItem = {
          id,
          person_id: pid,
          bucket: a.bucket,
          text: a.text,
          as_of: a.as_of ?? null,
          expires_at: a.expires_at ?? null,
          recall_hint: a.recall_hint ?? null,
          basis: 'owner_edited',
          updated_at: '2026-12-01T12:00:00Z',
        }
        const idx = card.items.findIndex((it) => it.id === id)
        if (idx >= 0) card.items[idx] = nextItem
        else card.items.push(nextItem)
        card.revision += 1
      } else if (a.action === 'accept_suggestion' || a.action === 'dismiss_suggestion') {
        const item = card.items.find(it => it.id === a.id)
        const suggestion = item?.pending_suggestion ?? item?.pendingSuggestion
        if (!suggestion) {
          process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: false, error: 'suggestion expired' } }) + '\\n')
          return
        }
        if (a.action === 'accept_suggestion') {
          if (suggestion.action === 'retire') card.items = card.items.filter(it => it !== item)
          else {
            item.text = suggestion.suggested_text ?? suggestion.suggestedText
            item.bucket = suggestion.suggested_bucket ?? suggestion.suggestedBucket ?? item.bucket
          }
        }
        delete item.pending_suggestion
        delete item.pendingSuggestion
        card.revision += 1
      } else if (a.action === 'delete') {
        card.items = card.items.filter((it) => it.id !== a.id)
        card.revision += 1
      }
      result = { ok: true, person: renderCard(card, a.name) }
    }
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + '\\n')
  })
} else {
  const action = args[args.length - 1]
  let raw = ''
  process.stdin.on('data', (chunk) => { raw += chunk })
  process.stdin.on('end', () => {
    const parsed = raw.trim() ? JSON.parse(raw) : {}
    appendFileSync(${JSON.stringify(actionsLog)}, JSON.stringify({ run: true, action, args: parsed }) + '\\n')
    if (action === 'person-impressions-refresh') {
      const target = parsed.person_id ? [parsed.person_id] : (parsed.people || []).map((p) => p.id)
      process.stdout.write(JSON.stringify(${JSON.stringify(refreshResult ?? null)} ?? { refreshed: target, skipped: [] }) + '\\n')
      return
    }
    process.stdout.write(JSON.stringify({ ok: true }) + '\\n')
  })
}
`)
    chmodSync(fakePy, 0o755)

    const routes = new Map()
    const cleanups = []
    const services = new Map()
    const fakeCtx = {
      logger: () => ({ info() {}, warn() {}, error() {} }),
      effect: (fn) => {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
        return () => {}
      },
      inject: () => ({ dispose() {} }),
      on: () => () => {},
      provide: (k, v) => services.set(k, v),
      get: (k) => services.get(k),
      llm: { registerAdapter: () => {}, stream: async function* () {} },
      connection: { fetch: { register: (def) => { routes.set(def.path, def); return () => routes.delete(def.path) } } },
      workspaceRegistry: { create: async () => ({ id: 'ws-imp' }) },
    }
    indexMod.apply(fakeCtx, { dataDir, python: fakePy, coreSource: dir, pace: 1 })

    const dispatch = async (path, method = 'GET', body) => {
      const handler = routes.get(path)
      assert.ok(handler, `missing route ${path}`)
      const req = new Request(`http://127.0.0.1${path}`, {
        method,
        ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
      })
      const res = await handler.fetch(req)
      return { status: res.status, json: await res.json() }
    }

    const readActions = () => readFileSync(actionsLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const cleanup = async () => {
      const errors = []
      for (const dispose of cleanups.reverse()) {
        try { await dispose() } catch (error) { errors.push(error) }
      }
      if (errors.length) throw new AggregateError(errors, 'Host teardown failed')
    }
    return { dispatch, readActions, cleanup }
  }

  it('registers and reuses the exact operation URL for a dirty-only bulk refresh', async t => {
    const host = setupHost({ refreshResult: { refreshed: ['p1'], failed: ['p2'], batches_run: 3,
      remaining_dirty: true, has_more: true, details: [{ person_id: 'p1', batches_run: 2 }] } })
    t.after(host.cleanup)
    const submit = () => host.dispatch('/api/kin/impressions/refresh', 'POST', { async: true, requestId: 'bulk' })
    const first = await submit()
    assert.equal(first.status, 202)
    const poll = () => host.dispatch('/api/kin/operations/' + first.json.operationId)
    let status
    for (let i = 0; i < 200; i++) {
      status = await poll()
      if (!['queued', 'running'].includes(status.json.state)) break
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(status.json.state, 'partial')
    assert.equal(status.json.result.batchesRun, 3)
    assert.equal(status.json.result.details[0].batchesRun, 2)
    assert.equal((await submit()).json.operationId, first.json.operationId)
    const runs = host.readActions().filter(a => a.action === 'person-impressions-refresh')
    assert.equal(runs.length, 1)
    assert.equal(runs[0].args.dirty_only, true)
  })

  it('serves GET /api/kin/impressions, POST /api/kin/impressions/edit (incl. 400 validation), POST /api/kin/impressions/refresh, feature toggle, and world summary', async () => {
    const host = setupHost()
    try {
      // 1. Settings exposes person_impressions default ON, toggleable to false.
      const s1 = await host.dispatch('/api/kin/settings')
      assert.equal(s1.status, 200, s1.json.error)
      assert.equal(s1.json.features.person_impressions, true, 'person_impressions must default ON when unset')

      const toggleOff = await host.dispatch('/api/kin/features', 'POST', { person_impressions: false })
      assert.equal(toggleOff.status, 200)
      const s2 = await host.dispatch('/api/kin/settings')
      assert.equal(s2.json.features.person_impressions, false, 'person_impressions must be toggleable OFF')
      await host.dispatch('/api/kin/features', 'POST', { person_impressions: true })

      // 2. GET /api/kin/impressions normalizes snake_case -> camelCase and sends configured people list.
      const list = await host.dispatch('/api/kin/impressions')
      assert.equal(list.status, 200)
      assert.equal(list.json.enabled, true)
      assert.equal(list.json.budget, 800)
      assert.equal(list.json.people.length, 2)
      assert.deepEqual(list.json.people[0], {
        personId: 'person:person_a',
        name: '小光',
        revision: 3,
        refreshedAt: '2026-12-01T08:00:00Z',
        dirty: false,
        charCount: 6,
        budget: 800,
        rendered: '爱喝手冲咖啡',
        items: [{
          id: 'imp_1',
          personId: 'person:person_a',
          bucket: 'preference',
          text: '爱喝手冲咖啡',
          asOf: null,
          expiresAt: null,
          recallHint: '咖啡豆',
          basis: 'observed',
          updatedAt: '2026-12-01T08:00:00Z',
        }],
      })
      assert.equal(list.json.people[1].personId, 'person:person_b')
      assert.equal(list.json.people[1].name, '小美')
      assert.equal(list.json.people[1].dirty, true)

      // 3. World summary includes impressions { count, peopleCount, enabled }.
      const summary = await host.dispatch('/api/kin/world/summary')
      assert.equal(summary.status, 200)
      assert.deepEqual(summary.json.impressions, { count: 1, peopleCount: 1, enabled: true })

      // 4. POST /api/kin/impressions/edit validation -> HTTP 400.
      const invalidCases = [
        { action: 'drop', personId: 'person:person_a' },
        { action: 'upsert', personId: '   ', bucket: 'fact', text: '测试' },
        { action: 'delete', personId: 'person:person_a' },
        { action: 'upsert', personId: 'person:person_a', bucket: 'unknown', text: '测试' },
        { action: 'upsert', personId: 'person:person_a', bucket: 'fact', text: '   ' },
        { action: 'upsert', personId: 'person:person_a', bucket: 'fact', text: '字'.repeat(301) },
        { action: 'upsert', personId: 'person:person_a', bucket: 'dated_cue', text: '纪念日', asOf: '昨天' },
        { action: 'upsert', personId: 'person:person_a', bucket: 'dated_cue', text: '纪念日', asOf: '2026-02-30' },
        { action: 'upsert', personId: 'person:person_a', bucket: 'recent', text: '近况', expiresAt: '2026-13-01' },
        { action: 'upsert', personId: 'person:person_a', bucket: 'fact', text: '测试', recallHint: '线'.repeat(81) },
      ]
      for (const bad of invalidCases) {
        const res = await host.dispatch('/api/kin/impressions/edit', 'POST', bad)
        assert.equal(res.status, 400, `expected HTTP 400 for invalid payload ${JSON.stringify(bad)}`)
      }

      // 5. Valid upsert + delete via POST /api/kin/impressions/edit.
      const added = await host.dispatch('/api/kin/impressions/edit', 'POST', {
        action: 'upsert',
        personId: 'person:person_b',
        bucket: 'dated_cue',
        text: '每年秋季去看银杏',
        asOf: '2026-11-10',
        recallHint: '银杏公园',
      })
      assert.equal(added.status, 200)
      assert.equal(added.json.ok, true)
      assert.equal(added.json.person.personId, 'person:person_b')
      assert.equal(added.json.person.items.length, 1)
      assert.equal(added.json.person.items[0].text, '每年秋季去看银杏')
      assert.deepEqual(host.readActions().filter(a => a.action === 'person-impressions-edit').map(a => a.args), [{
        action: 'upsert', person_id: 'person:person_b', name: nameOf('person:person_b'),
        bucket: 'dated_cue', text: '每年秋季去看银杏', as_of: '2026-11-10', recall_hint: '银杏公园',
      }])
      assert.equal(added.json.person.items[0].bucket, 'dated_cue')
      assert.equal(added.json.person.items[0].asOf, '2026-11-10')
      assert.equal(added.json.person.items[0].recallHint, '银杏公园')
      assert.equal(added.json.person.items[0].basis, 'owner_edited')

      const removed = await host.dispatch('/api/kin/impressions/edit', 'POST', {
        action: 'delete',
        personId: 'person:person_b',
        id: added.json.person.items[0].id,
      })
      assert.equal(removed.status, 200)
      assert.equal(removed.json.ok, true)
      assert.equal(removed.json.person.items.length, 0)

      // 6. POST /api/kin/impressions/refresh: single person, all people (empty body & {}), and invalid personId 400.
      const refOne = await host.dispatch('/api/kin/impressions/refresh', 'POST', { personId: 'person:person_b' })
      assert.equal(refOne.status, 200)
      const defaults = { ok: true, skipped: [], failed: [], details: [], batchesRun: 0, hasMore: false, remainingDirty: false }
      assert.deepEqual(refOne.json, { ...defaults, refreshed: ['person:person_b'] })

      const refAll = await host.dispatch('/api/kin/impressions/refresh', 'POST', {})
      assert.equal(refAll.status, 200)
      assert.deepEqual(refAll.json, { ...defaults, refreshed: ['person:person_a', 'person:person_b'] })

      const refBad = await host.dispatch('/api/kin/impressions/refresh', 'POST', { personId: 123 })
      assert.equal(refBad.status, 400)

      const runCalls = host.readActions().filter((a) => a.run && a.action === 'person-impressions-refresh')
      assert.equal(runCalls.length, 2)
      assert.equal(runCalls[0].args.person_id, 'person:person_b')
      assert.equal(runCalls[0].args.force, true)
      assert.deepEqual(runCalls[0].args.people, [
        { id: 'person:person_a', name: '小光' },
        { id: 'person:person_b', name: '小美' },
      ])
      assert.equal(runCalls[1].args.person_id, undefined)
      assert.equal(runCalls[1].args.force, true)
    } finally {
      await host.cleanup()
    }
  })

  it('projects protected fact receipts and forwards all mode with a bounded worker budget', async t => {
    const changes = { updated_owner_edited: [{ id: 'imp_sample' }], retired_owner_edited: [{ id: 'imp_other' }],
      rejected_upserts: [{ bucket: 'fact', reason: 'invalid-evidence' }] }
    const host = setupHost({ refreshResult: { ...changes, details: [{ person_id: 'person:sample', ...changes }] } })
    t.after(host.cleanup)
    const { json } = await host.dispatch('/api/kin/impressions/refresh', 'POST', { mode: 'all' })
    for (const receipt of [json, json.details[0]]) {
      assert.deepEqual(receipt.updatedOwnerEdited, changes.updated_owner_edited)
      assert.deepEqual(receipt.retiredOwnerEdited, changes.retired_owner_edited)
      assert.deepEqual(receipt.rejectedUpserts, changes.rejected_upserts)
    }
    const { args } = host.readActions().find(a => a.action === 'person-impressions-refresh')
    assert.equal(args.dirty_only, false)
    assert.equal(args.budget_ms, 240000)
  })

  it('keeps a failed response even without a list of IDs', async t => {
    const host = setupHost({ refreshResult: { ok: false, hasMore: true, batchesRun: 0 } })
    t.after(host.cleanup)
    const response = await host.dispatch('/api/kin/impressions/refresh', 'POST', {})
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, false)
    assert.equal(response.json.hasMore, true)
    assert.equal(response.json.batchesRun, 0)
  })

  it('reports partial refresh failures and derives progress from keyed details', async t => {
    const host = setupHost({ refreshResult: {
      refreshed: ['p1'], skipped: ['p2'], failed: [{ person_id: 'p3', error: 'model busy' }, 'p4'],
      details: {
        p1: { outcome: 'refreshed', batches_run: 2, has_more: true, remaining_dirty: true,
          accepted_upserts: 3, retired: 1, suggestions_added: 2 },
        p3: { outcome: 'failed', batches_run: 1 },
        p4: { outcome: 'failed', error: 'timeout' },
      },
    } })
    t.after(host.cleanup)
    const response = await host.dispatch('/api/kin/impressions/refresh', 'POST', {})
    assert.equal(response.status, 200)
    assert.deepEqual(response.json, {
      ok: false, refreshed: ['p1'], skipped: ['p2'], failed: ['p3', 'p4'], error: 'model busy',
      hasMore: true, batchesRun: 3, remainingDirty: true,
      details: [
        { personId: 'p1', outcome: 'refreshed', error: null, batchesRun: 2, hasMore: true, remainingDirty: true,
          acceptedUpserts: 3, retired: 1, suggestionsAdded: 2 },
        { personId: 'p3', outcome: 'failed', batchesRun: 1, error: 'model busy' },
        { personId: 'p4', outcome: 'failed', error: 'timeout' },
      ],
    })
  })

  it('retains camelCase failures and reports a failed detail even when omitted from the summary', async t => {
    const host = setupHost({ refreshResult: {
      failed: [{ personId: 'p1', error: 'busy' }],
      details: [{ personId: 'p2', outcome: 'failed', error: 'timeout' }],
    } })
    t.after(host.cleanup)
    const { json } = await host.dispatch('/api/kin/impressions/refresh', 'POST', {})
    assert.equal(json.ok, false)
    assert.deepEqual(json.failed, ['p1', 'p2'])
    assert.deepEqual(json.details.map(d => [d.personId, d.error]), [['p2', 'timeout'], ['p1', 'busy']])
  })

  it('keeps a failure reason with no repeated ID for a single-person refresh', async t => {
    const host = setupHost({ refreshResult: { failed: [{ error: 'timeout' }] } })
    t.after(host.cleanup)
    const { json } = await host.dispatch('/api/kin/impressions/refresh', 'POST', { personId: 'p1' })
    assert.equal(json.ok, false)
    assert.deepEqual(json.failed, ['p1'])
    assert.equal(json.error, 'timeout')
  })

  it('preserves explicit totals, array details and errors supplied only in failed', async t => {
    const detail = { personId: 'p1', outcome: 'refreshed', error: null, acceptedUpserts: 1, suggestionsAdded: 2,
      batchesRun: 1, hasMore: true, remainingDirty: true }
    const host = setupHost({ refreshResult: {
      refreshed: ['p1'], failed: [{ person_id: 'p2', error: 'unavailable' }], error: 'partial failure',
      has_more: false, batchesRun: 4, remaining_dirty: false, details: [detail],
    } })
    t.after(host.cleanup)
    const response = await host.dispatch('/api/kin/impressions/refresh', 'POST')
    assert.equal(response.status, 200)
    assert.deepEqual(response.json, {
      ok: false, refreshed: ['p1'], skipped: [], failed: ['p2'], error: 'partial failure',
      hasMore: false, batchesRun: 4, remainingDirty: false, details: [detail, { personId: 'p2', error: 'unavailable' }],
    })
  })

  it('normalizes suggestions and forwards validated accept and dismiss decisions to Core', async t => {
    const personId = 'person:person_b'
    const base = { person_id: personId, bucket: 'fact', text: '原文', basis: 'owner_edited' }
    const host = setupHost({ pendingItems: [
      { ...base, id: 'a', pending_suggestion: { action: 'update', suggested_text: '喜欢画画', suggested_bucket: 'preference',
        reason: '最近提过几次', created_at: '2026-01-01T00:00:00Z' } },
      { ...base, id: 'b', pendingSuggestion: { action: 'retire', suggestedText: '', reason: '已过期' } },
      { ...base, id: 'c', pending_suggestion: { action: 'invalid' } },
    ] })
    t.after(host.cleanup)
    const list = await host.dispatch('/api/kin/impressions')
    assert.equal(list.status, 200, list.json.error)
    const items = list.json.people.find(p => p.personId === personId).items
    assert.deepEqual(items[0].pendingSuggestion, { action: 'update', suggestedText: '喜欢画画', suggestedBucket: 'preference',
      reason: '最近提过几次', createdAt: '2026-01-01T00:00:00Z' })
    assert.equal(items[1].pendingSuggestion.action, 'retire')
    assert.equal(items[2].pendingSuggestion, undefined)
    const edit = body => host.dispatch('/api/kin/impressions/edit', 'POST', body)
    for (const action of ['accept_suggestion', 'dismiss_suggestion']) {
      assert.equal((await edit({ action, personId })).status, 400)
      assert.equal((await edit({ action, personId, id: '  ' })).status, 400)
      assert.equal((await edit({ action, personId: '  ', id: 'a' })).status, 400)
    }
    const accepted = await edit({ action: 'accept_suggestion', personId, id: ' a ' })
    assert.equal(accepted.status, 200)
    assert.equal(accepted.json.ok, true)
    assert.equal(accepted.json.person.items[0].text, '喜欢画画')
    assert.equal(accepted.json.person.items[0].bucket, 'preference')
    assert.equal(accepted.json.person.items[0].pendingSuggestion, undefined)
    const dismissed = await edit({ action: 'dismiss_suggestion', personId, id: 'b' })
    assert.equal(dismissed.status, 200)
    assert.equal(dismissed.json.person.items[1].text, '原文')
    assert.equal(dismissed.json.person.items[1].pendingSuggestion, undefined)
    assert.deepEqual(host.readActions().filter(a => a.action === 'person-impressions-edit').map(a => a.args), [
      { action: 'accept_suggestion', person_id: personId, id: 'a', name: nameOf(personId) },
      { action: 'dismiss_suggestion', person_id: personId, id: 'b', name: nameOf(personId) },
    ])
    const repeated = await edit({ action: 'accept_suggestion', personId, id: 'a' })
    assert.equal(repeated.status, 400)
    assert.equal(repeated.json.error, 'suggestion expired')
  })

  it('keeps GET /api/kin/world/summary healthy when person-impressions-list fails', async () => {
    const host = setupHost({ failImpressions: true })
    try {
      const summary = await host.dispatch('/api/kin/world/summary')
      assert.equal(summary.status, 200)
      assert.equal(summary.json.impressions, undefined, 'failed impressions call must degrade cleanly without failing world summary')
      assert.equal(summary.json.diary.count, 1)
    } finally {
      await host.cleanup()
    }
  })
})
