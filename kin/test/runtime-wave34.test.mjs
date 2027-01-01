import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import {
  ToolCallId, createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestSession as makeSession } from './helpers/session.mjs'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(realpathSync(tmpdir()), '.test-wave34-'))
const outDir = join(tempRoot, 'dist')
symlinkSync(join(kinRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'junction')

let calendarMod
let calendarToolsMod
let compactionMod
let healthMod
let heartbeatMod
let indexMod
let mindMod
let modelBudgetMod
let modelsMod
let renderMod
let replyContextMod
let stewardWorkMod

let talkMod, talkPresetMod, contactMod, deliveriesMod, SensitiveRefStore
before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/sensitive-refs.ts'),
      join(kinRoot, 'src/talk/index.ts'),
      join(kinRoot, 'src/talk/preset.ts'),
      join(kinRoot, 'src/contact/index.ts'),
      join(kinRoot, 'src/contact/deliveries.ts'),
      join(kinRoot, 'src/calendar.ts'),
      join(kinRoot, 'src/calendar-tools.ts'),
      join(kinRoot, 'src/compaction.ts'),
      join(kinRoot, 'src/health/index.ts'),
      join(kinRoot, 'src/health/checks.ts'),
      join(kinRoot, 'src/appearance.ts'),
      join(kinRoot, 'src/heartbeat.ts'),
      join(kinRoot, 'src/index.ts'),
      join(kinRoot, 'src/mind.ts'),
      join(kinRoot, 'src/model-budget.ts'),
      join(kinRoot, 'src/models.ts'),
      join(kinRoot, 'src/render.ts'),
      join(kinRoot, 'src/reply-context.ts'),
      join(kinRoot, 'src/steward/work.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    splitting: true,
    packages: 'external',
  })
  ;({ SensitiveRefStore } = await import(pathToFileURL(join(outDir, 'sensitive-refs.js')).href))
  talkMod = await import(pathToFileURL(join(outDir, 'talk/index.js')).href)
  talkPresetMod = await import(pathToFileURL(join(outDir, 'talk/preset.js')).href)
  contactMod = await import(pathToFileURL(join(outDir, 'contact/index.js')).href)
  deliveriesMod = await import(pathToFileURL(join(outDir, 'contact/deliveries.js')).href)
  calendarMod = await import(pathToFileURL(join(outDir, 'calendar.js')).href)
  calendarToolsMod = await import(pathToFileURL(join(outDir, 'calendar-tools.js')).href)
  compactionMod = await import(pathToFileURL(join(outDir, 'compaction.js')).href)
  healthMod = await import(pathToFileURL(join(outDir, 'health/index.js')).href)
  heartbeatMod = await import(pathToFileURL(join(outDir, 'heartbeat.js')).href)
  indexMod = await import(pathToFileURL(join(outDir, 'index.js')).href)
  mindMod = await import(pathToFileURL(join(outDir, 'mind.js')).href)
  modelBudgetMod = await import(pathToFileURL(join(outDir, 'model-budget.js')).href)
  modelsMod = await import(pathToFileURL(join(outDir, 'models.js')).href)
  renderMod = await import(pathToFileURL(join(outDir, 'render.js')).href)
  replyContextMod = await import(pathToFileURL(join(outDir, 'reply-context.js')).href)
  stewardWorkMod = await import(pathToFileURL(join(outDir, 'steward/work.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('Wave 3A: Single prioritized Mind worker & health thaw startup race fix', () => {
  it('uses a single resident worker where foreground chat actions preempt background UI polls and timeout error includes exited', async () => {
    const dir = mkdtempSync(join(tempRoot, 'mind-prio-'))
    const spawnLog = join(dir, 'spawns.log')
    const orderLog = join(dir, 'order.log')
    const fakePy = join(dir, 'fake-serve.mjs')
    writeFileSync(fakePy, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
appendFileSync(${JSON.stringify(spawnLog)}, process.pid + '\\n')
let q = Promise.resolve()
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  q = q.then(async () => {
    const req = JSON.parse(line)
    appendFileSync(${JSON.stringify(orderLog)}, req.action + '\\n')
    await new Promise((r) => setTimeout(r, req.args?.delay ?? 0))
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { action: req.action } }) + '\\n')
  })
})
`)
    chmodSync(fakePy, 0o755)

    const mind = new mindMod.Mind({ python: fakePy, coreSource: dir, dataDir: join(dir, 'data'), pace: 1, log() {} })
    try {
      // First call holds the single resident worker busy for 60ms while background polls and foreground turns queue behind it.
      const blocker = mind.call('read', { delay: 60 })
      const bg1 = mind.call('state-overview', {})
      const bg2 = mind.call('liveness-facts', {})
      const fg1 = mind.call('memory-context', { mode: 'light' })
      const fg2 = mind.call('ingest', {})
      await Promise.all([blocker, bg1, bg2, fg1, fg2])

      const spawns = readFileSync(spawnLog, 'utf8').trim().split('\n')
      assert.equal(spawns.length, 1, 'Mind must spawn only ONE resident serve worker')
      const order = readFileSync(orderLog, 'utf8').trim().split('\n')
      assert.deepEqual(
        order,
        ['read', 'memory-context', 'ingest', 'state-overview', 'liveness-facts'],
        'priority-0 foreground actions must preempt queued priority-1 UI polls while preserving FIFO within each tier',
      )

      // Timeout on stuck action rejects queued caller immediately with error matching both /worker timed out/ and /exited/.
      const settled = await Promise.allSettled([
        mind.call('stuck', { delay: 500 }, 60),
        mind.call('queued-write', {}, 500),
      ])
      assert.equal(settled[0].status, 'rejected')
      assert.match(settled[0].reason.message, /timeout/)
      assert.equal(settled[1].status, 'rejected')
      assert.match(settled[1].reason.message, /worker timed out/)
      assert.match(settled[1].reason.message, /exited/)
    } finally {
      mind.close()
    }
  })

  for (const failed of [false, true]) it(failed
    ? 'thaw returns an unfrozen view without a worker when startup rejects'
    : 'thaw waits for startup and immediately shows the first heartbeat and worker', async () => {
    const dir = mkdtempSync(join(tempRoot, 'health-thaw-'))
    writeFileSync(join(dir, 'health.json'), JSON.stringify({
      frozen: { since: new Date().toISOString() }, problems: {}, resolved: [], checked: {}, days: [],
    }))

    let workerStarted = false
    const fakeMind = {
      call: async () => ({ state: 'idle' }),
      run: async () => ({ state: 'complete' }),
      keepWorker: () => { workerStarted = true },
      restWorker: () => { workerStarted = false },
      get memoryWorker() { return { pid: workerStarted ? 4321 : undefined, ends: [] } },
    }
    const hb = new heartbeatMod.Heartbeat(fakeMind, () => false, () => {}, 1)
    const { promise: readyPromise, resolve: resolveReady, reject: rejectReady } = Promise.withResolvers()
    const routes = new Map()
    healthMod.health({
      ctx: {
        logger: () => ({ info() {}, warn() {}, error() {} }),
        effect: () => () => {},
        get: () => undefined,
      },
      heartbeat: hb,
      mind: fakeMind,
      ready: readyPromise,
      replying: () => false,
      timeline: { list: () => [] },
      load: (name, empty) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : empty),
      save: (name, val) => writeFileSync(join(dir, name), JSON.stringify(val)),
      route: (path, handlers) => routes.set(path, handlers),
      body: async (req) => req.json(),
      log: () => {},
      ms: (d) => d,
    })

    try {
      assert.equal(hb.frozen, true)
      assert.equal(hb.running, false)

      // Thaw arrives while startup recovery (`ready`) is still in flight.
      const thawPromise = routes.get('/api/kin/health/freeze').POST(
        new Request('http://127.0.0.1/api/kin/health/freeze', { method: 'POST', body: JSON.stringify({ frozen: false }) }),
      )
      if (failed) {
        rejectReady(new Error('startup failed'))
        const view = await thawPromise
        assert.equal(view.frozen, null)
        assert.equal(view.now.lastMinute, null)
        assert.equal(view.worker.pid, undefined)
        return
      }
      await new Promise(resolve => setImmediate(resolve))
      await hb.start()
      resolveReady()

      const view = await thawPromise
      assert.equal(view.frozen, null)
      assert.ok(view.now.lastMinute, 'thaw right after restart must arm heartbeat and set lastMinute before returning')
      assert.equal(view.worker.pid, 4321, 'thaw must start memory worker')
    } finally {
      hb.close()
    }
  })
})

describe('Wave 3B: BPE LRU cache, fast-path skip, turn IPC reduction & compaction framing', () => {
  it('treats local cancellation before note saving and after partial output as terminal without cooling the route', async () => {
    const routes = ['primary', 'fallback'].map(model => ({ provider: 'test', model }))
    for (const lane of ['chat', 'task']) {
      const calls = [], attempts = []
      const ctx = {
        kin: { scopeOf: () => ({}), mind: { call: () => assert.fail('cancelled note must not be saved') } },
        llm: {
          async resolveModelInfo(_, route, signal) { if (signal) attempts.push(route); return {} },
          async *stream(req) {
            calls.push(req.model)
            if (lane === 'chat') {
              model.replyTargets.delete('chat')
              const value = JSON.stringify({ private_note: 'note', action: 'send', bubbles: [{ text: 'answer' }] })
              yield { type: 'text-delta', index: 0, text: value }
              yield { type: 'block-end', index: 0, block: { type: 'text', text: value } }
            } else {
              yield { type: 'text-delta', index: 0, text: 'partial' }
              model.erased.set('src_task', Date.now())
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        },
      }
      const model = new modelsMod.KinModel(ctx, () => routes)
      model.replyTargets.set('chat', { sessionId: 'chat', id: 'note:chat:1:1' })
      const options = { provider: 'kin', model: lane, sessionId: lane, messages: [createUserMessage({
        content: [{ type: 'text', text: 'request' }], source: { kind: 'kin-context', rests: ['src_task'] },
      })] }
      const output = await Array.fromAsync(model.stream(options))
      assert.equal(output.at(-1).reason.kind, 'aborted')
      assert.equal(output.at(-1).reason.failure.code, 'ABORTED')
      assert.deepEqual(attempts, ['primary'])
      assert.deepEqual(calls, ['primary'])
      assert.equal(model.last[lane], undefined)
      ctx.llm.stream = async function* (req) {
        calls.push(req.model)
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
      await Array.fromAsync(model.stream({ provider: 'kin', model: lane, messages: [] }))
      assert.deepEqual(calls, ['primary', 'primary'])
      assert.deepEqual(model.last[lane].failed, [])
    }
  })

  it('skips multi-route BPE on small requests, reuses cached per-message BPE across routes/steps, and catches oversized inputs', async () => {
    modelBudgetMod.resetBpeTokenCache()
    const routes = [
      { provider: 'p1', model: 'm1', effort: 'off' },
      { provider: 'p2', model: 'm2', effort: 'off' },
      { provider: 'p3', model: 'm3', effort: 'off' },
    ]
    const kinModel = new modelsMod.KinModel(
      {
        llm: {
          resolveModelInfo: async (_p, _m) => ({
            provider: 'p1', id: 'm1', name: 'm1',
            context: { contextWindow: 128_000 }, defaultMaxTokens: 16_000,
          }),
          imageRequestPricing: () => undefined,
          fileRequestText: () => '',
          async *stream() {
            yield { type: 'text-delta', index: 0, text: 'ok' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        },
      },
      () => routes,
    )

    // Small request well below 65% of threshold -> ZERO BPE encodes!
    for await (const _ of kinModel.stream({
      provider: 'kin', model: 'task', sessionId: 's-small',
      messages: [{ role: 'user', content: [{ type: 'text', text: '短消息测试' }] }],
    })) {}
    assert.equal(modelBudgetMod.getBpeEncodeCount(), 0, 'small request must fast-path skip js-tiktoken BPE')

    // Large multi-message request near threshold -> encodes messages once and hits LRU cache across all 3 routes & next step!
    const historyMsgs = Array.from({ length: 12 }, (_, i) => ({
      role: 'user',
      content: [{ type: 'text', text: `第 ${i} 条历史上下文：` + '重复内容测试片段'.repeat(450) }],
    }))
    const beforeBig = modelBudgetMod.getBpeEncodeCount()
    for await (const _ of kinModel.stream({
      provider: 'kin', model: 'task', sessionId: 's-big',
      messages: historyMsgs,
    })) {}
    const afterFirstBig = modelBudgetMod.getBpeEncodeCount()
    const firstStepEncodes = afterFirstBig - beforeBig
    assert.ok(firstStepEncodes > 0, 'near-threshold request must run exact BPE')

    // Appending 1 new message must reuse all 12 prior messages from LRU cache (encoding only the 1 new message!).
    const step2Msgs = [...historyMsgs, { role: 'user', content: [{ type: 'text', text: '最新补充一句短话' }] }]
    for await (const _ of kinModel.stream({
      provider: 'kin', model: 'task', sessionId: 's-big',
      messages: step2Msgs,
    })) {}
    const secondStepEncodes = modelBudgetMod.getBpeEncodeCount() - afterFirstBig
    assert.ok(secondStepEncodes < firstStepEncodes, `second step should reuse cached message BPE (${secondStepEncodes} < ${firstStepEncodes})`)

    // Truly oversized request still triggers CONTEXT_WINDOW_EXCEEDED accurately!
    const hugeMsgs = Array.from({ length: 30 }, (_, i) => ({
      role: 'user',
      content: [{ type: 'text', text: `大段中文测试 ${i}：` + '中文字符验证上下文窗口边界溢出'.repeat(500) }],
    }))
    const chunks = []
    for await (const chunk of kinModel.stream({
      provider: 'kin', model: 'task', sessionId: 's-overflow',
      messages: hugeMsgs,
    })) chunks.push(chunk)
    const finish = chunks.find((c) => c.type === 'finish')
    assert.equal(finish?.reason?.kind, 'error')
    assert.equal(finish?.reason?.failure?.code, 'CONTEXT_WINDOW_EXCEEDED')
  })

  it('excludes STANDING ids from renderContext rests and skips private-notes IPC when prior step had empty private_note while staying fail-closed on cold sessions', async () => {
    const standingOnly = {
      rendered_text: [
        JSON.stringify({ id: 'affect', text: JSON.stringify({ affect_layers: { feeling: '平静' } }) }),
        JSON.stringify({ id: 'conversation-habits', text: JSON.stringify({ reply_choice: 'always' }) }),
        JSON.stringify({ id: 'self-traits', text: JSON.stringify({ established: ['细心'] }) }),
        JSON.stringify({ id: 'trait-corrections', text: JSON.stringify({ items: [] }) }),
        JSON.stringify({ id: 'expression', text: JSON.stringify(['温和']) }),
      ].join('\n'),
    }
    const renderedStanding = renderMod.renderContext(standingOnly, {}, (id) => id)
    assert.deepEqual(renderedStanding.rests, [], 'STANDING ids must never pollute rests and force unnecessary deleted-sources IPCs')

    const withMemory = {
      rendered_text: [
        JSON.stringify({ id: 'self-traits', text: JSON.stringify({ established: ['细心'] }), source_ids: ['src_trait_1'] }),
        JSON.stringify({ id: 'mem_42', text: '聊过喜欢雨天', source_ids: ['src_42'] }),
      ].join('\n'),
    }
    const renderedMem = renderMod.renderContext(withMemory, {}, (id) => id)
    assert.ok(!renderedMem.rests.includes('self-traits'))
    assert.ok(renderedMem.rests.includes('src_trait_1'), 'real source_ids on standing items must stay tracked for erasure')
    assert.ok(renderedMem.rests.includes('mem_42'))
    assert.ok(renderedMem.rests.includes('src_42'))

    // replyNoteContext: when live process observed empty private_note (knownStepNote === false), 0 Core IPC reads!
    const s = makeSession(SessionId('s-note-skip'))
    s.append('turn/start', { turn: 1 })
    s.append('step/start', { turn: 1, step: 1 })
    let reads = 0
    const skipped = await replyContextMod.replyNoteContext(
      s,
      async () => { reads++; return { notes: [] } },
      (stepId) => (stepId === 'note:s-note-skip:1:1' ? false : undefined),
    )
    assert.equal(skipped, undefined)
    assert.equal(reads, 0, 'known empty private_note step must pay 0 IPC reads')

    // Cold/restarted session (knownStepNote returns undefined): stays fail-closed and queries Core!
    await assert.rejects(
      replyContextMod.replyNoteContext(s, async () => { reads++; throw new Error('core down') }, () => undefined),
      /core down/,
    )
    assert.equal(reads, 1, 'cold session must remain fail-closed and query Core')
  })

  it('compaction strips leading system prompt and formats readable transcript without JSON double-escaping', async () => {
    const formatted = compactionMod.formatCompactionMessage({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'private thinking omitted' },
        { type: 'text', text: '第一行\n第二行 "引号"' },
        { type: 'tool-call', id: ToolCallId('tc_1'), name: 'kin_recall', arguments: '{"about":"天气"}' },
      ],
    })
    assert.ok(!formatted.includes('private thinking omitted'), 'reasoning blocks must be excluded')
    assert.ok(formatted.includes('第一行\n第二行 "引号"'), 'readable framing preserves newlines without JSON escaping')
    assert.ok(formatted.includes('[tool-call kin_recall (tc_1)]'))

    // Verify summarize() strips leading system message while preserving kin-context source metadata.
    let capturedRequest
    const cmpCtx = new Context()
    cmpCtx.sessionProjections = { register: () => Promise.resolve({ read: () => undefined }) }
    cmpCtx.llm = {
      async *stream(req) {
        capturedRequest = req
        const checkpoint = compactionMod.CHECKPOINT_SECTIONS.map((name) => `## ${name}\n- 测试要点`).join('\n\n')
        yield { type: 'text-delta', index: 0, text: checkpoint }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: checkpoint } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const engine = new compactionMod.default(cmpCtx, { auto: false, modelPolicies: [], summarizationProvider: 'kin', summarizationModel: 'task' })

    const s = makeSession(SessionId('s-cmp'))
    await engine.summarize({
      messages: [
        createSystemMessage('HUGE SYSTEM PERSONA PROMPT THAT MUST BE STRIPPED'),
        createUserMessage({
          source: { kind: 'kin-context', form: 'snapshot', sections: [], rests: ['src_keep'] },
          content: [{ type: 'text', text: '想起来的事：\n- 喜欢晴天' }],
        }),
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '今天天气不错' }] }),
      ],
    }, { session: s, options: { provider: 'kin', model: 'chat' } }, new AbortController().signal)

    const bodyText = JSON.stringify(capturedRequest.messages)
    assert.ok(!bodyText.includes('HUGE SYSTEM PERSONA PROMPT'), 'leading system message must be stripped from compaction transcript')
    assert.ok(capturedRequest.messages.some((m) => m.source?.kind === 'kin-context' && m.source?.rests?.includes('src_keep')),
      'kin-context source metadata must stay intact for erasure redaction')
  })

  it('estimateRequestTokens excludes non-wire message.source metadata such as large rests provenance arrays', () => {
    const hugeRests = Array.from({ length: 3500 }, (_, i) => `src_${String(i).padStart(6, '0')}_abcdef0123456789`)
    const text = '刚才心里记的（自己的心绪）：今天天气很舒服，记得提醒喝水。'
    const baseMsg = { role: 'user', content: [{ type: 'text', text }] }
    const bloatedMsg = {
      ...baseMsg,
      id: 'msg_internal_only_id_0001',
      source: {
        kind: 'kin-context',
        form: 'snapshot',
        sections: [{ name: 'private-notes', text }],
        noteIds: ['note:demo:1:1'],
        rests: hugeRests,
      },
    }
    const baseTokens = modelBudgetMod.estimateRequestTokens({ messages: [baseMsg] })
    const bloatedTokens = modelBudgetMod.estimateRequestTokens({ messages: [bloatedMsg] })
    assert.equal(bloatedTokens, baseTokens, 'non-wire message.source and id must not inflate request token estimates')
    assert.ok(bloatedTokens < 200, `expected small token count for short note, got ${bloatedTokens}`)

    // Tool wire metadata (toolCallId/toolName/isError) stays accounted for, while source is ignored.
    const toolWire = modelBudgetMod.estimateRequestTokens({
      messages: [{ role: 'tool', toolCallId: 'call_1', toolName: 'kin_recall', isError: false, content: [{ type: 'text', text: 'ok' }] }],
    })
    const toolWithSource = modelBudgetMod.estimateRequestTokens({
      messages: [{ role: 'tool', toolCallId: 'call_1', toolName: 'kin_recall', isError: false, source: { kind: 'tool', rests: hugeRests }, content: [{ type: 'text', text: 'ok' }] }],
    })
    assert.equal(toolWithSource, toolWire)
  })
})

describe('Wave 4A: kin_remind tool & Calendar routines + in-place edit APIs', () => {
  it('kin_remind creates/lists/removes tracked reminders with scope default recipient, and calendar API supports routines & in-place edit', async () => {
    const dir = mkdtempSync(join(tempRoot, 'cal-w4-'))
    const schedules = new Map()
    let nextSched = 1
    const fakeSchedule = {
      async create({ title, prompt, timing, target }) {
        const id = `sched-${nextSched++}`
        const scheduledAt = timing.kind === 'at'
          ? timing.at
          : new Date(Date.now() + 3_600_000).toISOString()
        const rec = {
          id,
          kind: timing.kind,
          title,
          prompt,
          ...(timing.kind === 'daily' ? { time: timing.daily.time, timeZone: timing.daily.time_zone } : {}),
          ...(timing.kind === 'weekly' ? { time: timing.weekly.time, timeZone: timing.weekly.time_zone, weekdays: timing.weekly.weekdays } : {}),
          scheduledAt,
          target,
          involvedSessionIds: target?.sessionId ? [target.sessionId] : [],
          status: 'active',
        }
        schedules.set(id, rec)
        return rec
      },
      async catalog() { return [...schedules.values()] },
      async view({ id }) { return schedules.get(id) ?? { id, code: 'schedule_not_found' } },
      async edit(req) {
        const existing = schedules.get(req.id)
        if (!existing) return { id: req.id, code: 'schedule_not_found' }
        if (req.action === 'delete') {
          schedules.delete(req.id)
          return { id: req.id, deleted: true }
        }
        const p = req.patch
        const updated = {
          ...existing,
          ...(p.title !== undefined ? { title: p.title } : {}),
          ...(p.prompt !== undefined ? { prompt: p.prompt } : {}),
          ...(p.active !== undefined ? { status: p.active ? 'active' : 'paused' } : {}),
          ...(p.timing?.kind === 'at' ? { kind: 'at', scheduledAt: p.timing.at, time: undefined, timeZone: undefined, weekdays: undefined } : {}),
          ...(p.timing?.kind === 'daily' ? { kind: 'daily', time: p.timing.daily.time, weekdays: undefined } : {}),
          ...(p.timing?.kind === 'weekly' ? { kind: 'weekly', time: p.timing.weekly.time, weekdays: p.timing.weekly.weekdays } : {}),
        }
        schedules.set(req.id, updated)
        return updated
      },
    }

    const routes = new Map()
    let kinCalendar
    const host = {
      ctx: {
        provide: (k, v) => { if (k === 'kinCalendar') kinCalendar = v },
        get: (k) => (k === 'schedule' ? fakeSchedule : k === 'kin' ? {
          nameOf: (id) => (id === 'person:person_a' ? '小光' : id),
          scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }),
        } : undefined),
      },
      mind: { call: async () => ({ entries: [], dreams: [], items: [], plans: [], activities: [], state: { desires: [], concerns: [] } }) },
      heartbeat: { frozen: false, nudge() {} },
      conversation: async (key) => ({ sessionId: `s-${key}`, channel: key }),
      conversations: () => ({ app: { sessionId: 's-app', channel: 'app' }, own: { sessionId: 's-own', channel: 'own' } }),
      route: (path, handlers) => routes.set(path, handlers),
      body: async (req) => req.json(),
      load: (name, empty) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : empty),
      save: (name, val) => writeFileSync(join(dir, name), JSON.stringify(val)),
      log: () => {},
    }
    calendarMod.calendar(host)

    // Register calendar tools and test kin_remind + updated descriptions.
    const tools = new Map()
    calendarToolsMod.apply({
      kinCalendar,
      tools: { register: (def) => tools.set(def.name, def) },
      get: (k) => (k === 'kin' ? { scopeOf: (sid) => ({ channel: sid === 's-own' ? 'own' : 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }) } : undefined),
    })
    assert.ok(tools.has('kin_remind'), 'kin_remind must be registered')
    for (const toolName of ['kin_daily_plan', 'kin_calendar_mark', 'kin_routine']) {
      assert.ok(!tools.get(toolName).description.includes('schedule_create'), `${toolName} prompt must direct Kin to kin_remind, not schedule_create`)
    }

    const futureIso = new Date(Date.now() + 2 * 3_600_000).toISOString()
    const addMsg = await tools.get('kin_remind').execute(
      { action: 'add', at: futureIso, text: '喝杯温水', remind_before_minutes: 10 },
      { agent: { session: { id: 's-app' } } },
    )
    assert.match(addMsg, /小光/)
    assert.match(addMsg, /提前 10 分钟/)
    const listMsg = await tools.get('kin_remind').execute({ action: 'list' }, {})
    assert.match(listMsg, /喝杯温水/)
    const { id: remId, scheduleId: remScheduleId } = kinCalendar.reminders()[0]
    assert.equal(schedules.get(remScheduleId).scheduledAt, new Date(Date.parse(futureIso) - 10 * 60_000).toISOString())

    // Parse routine rules cleanly (both human-friendly and iCalendar RRULE strings from Calendar.tsx).
    assert.deepEqual(calendarMod.parseRoutineRule('daily 09:00'), { time: '09:00', freq: 'DAILY', interval: 1, rule: 'daily 09:00' })
    assert.deepEqual(calendarMod.parseRoutineRule('weekly 1,3,5 21:30'), { time: '21:30', freq: 'WEEKLY', interval: 1, weekdays: [1, 3, 5], rule: 'weekly 1,3,5 21:30' })
    assert.deepEqual(calendarMod.parseRoutineRule('每周一、三 08:15'), { time: '08:15', freq: 'WEEKLY', interval: 1, weekdays: [1, 3], rule: 'weekly 1,3 08:15' })
    assert.deepEqual(calendarMod.parseRoutineRule('FREQ=DAILY;BYHOUR=9;BYMINUTE=0'), { time: '09:00', freq: 'DAILY', interval: 1, rule: 'daily 09:00' })
    assert.deepEqual(calendarMod.parseRoutineRule('RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=30'), {
      time: '09:30', freq: 'WEEKLY', interval: 1, weekdays: [1, 2, 3, 4, 5], rule: 'weekly 1,2,3,4,5 09:30',
    })
    assert.deepEqual(calendarMod.parseRoutineRule('FREQ=DAILY;BYHOUR=21'), { time: '21:00', freq: 'DAILY', interval: 1, rule: 'daily 21:00' })
    assert.throws(() => calendarMod.parseRoutineRule('FREQ=DAILY;BYHOUR=25;BYMINUTE=0'), (err) => err.status === 400)

    // HTTP POST routine create (using Calendar.tsx RRULE format) -> GET routines -> toggle -> update -> delete.
    const calPost = (body) => routes.get('/api/kin/calendar').POST(
      new Request('http://127.0.0.1/api/kin/calendar', { method: 'POST', body: JSON.stringify(body) }),
    )
    const createdRoutine = await calPost({ kind: 'routine', action: 'create', title: '早安问候', rule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=30', recipient: 'person:person_a' })
    assert.equal(createdRoutine.saved, true)
    assert.equal(createdRoutine.routine.active, true)
    assert.equal(createdRoutine.routine.recipient, 'person:person_a')
    assert.equal(createdRoutine.routine.rule, 'daily 08:30')

    const fromIso = new Date(Date.now() - 86_400_000).toISOString()
    const toIso = new Date(Date.now() + 7 * 86_400_000).toISOString()
    const getRes = await routes.get('/api/kin/calendar').GET(
      new Request(`http://127.0.0.1/api/kin/calendar?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}`),
    )
    assert.equal(getRes.routines.length, 1)
    assert.equal(getRes.routines[0].title, '早安问候')

    const toggled = await calPost({ kind: 'routine', action: 'toggle', id: createdRoutine.routine.id, active: false })
    assert.equal(toggled.routine.active, false)

    const updated = await calPost({ kind: 'routine', action: 'update', id: createdRoutine.routine.id, title: '工作日早安', rule: 'weekdays 09:00', active: true })
    assert.equal(updated.routine.title, '工作日早安')
    assert.equal(updated.routine.rule, 'weekly 1,2,3,4,5 09:00')
    assert.equal(updated.routine.active, true)

    // In-place edit for daily, reminder, and mark!
    const day = toIso.slice(0, 10)
    const dailyAdded = await kinCalendar.addDaily({ day, text: '旧打算', by: 'owner' })
    const editedDaily = await calPost({ kind: 'edit', entryKind: 'daily', id: dailyAdded.id, title: '新打算', at: '14:30', remindBeforeMinutes: 15 })
    assert.equal(editedDaily.daily.text, '新打算')
    assert.equal(editedDaily.daily.time, '14:30')
    assert.equal(editedDaily.daily.remindBeforeMinutes, 15)
    const dailyTask = schedules.get(editedDaily.daily.scheduleId)
    assert.equal(dailyTask.kind, 'at')
    assert.equal(dailyTask.scheduledAt, new Date(`${day}T14:15:00`).toISOString())

    const editedRem = await calPost({ kind: 'edit', entryKind: 'reminder', id: remId, title: '记得喝温水', remindBeforeMinutes: 5 })
    assert.equal(editedRem.reminder.id, remId, 'in-place reminder edit must keep original reminder id')
    assert.equal(editedRem.reminder.text, '记得喝温水')
    assert.equal(editedRem.reminder.remindBeforeMinutes, 5)
    assert.equal(editedRem.reminder.scheduleId, remScheduleId)
    assert.equal(schedules.get(remScheduleId).scheduledAt, new Date(Date.parse(futureIso) - 5 * 60_000).toISOString())

    const markAdded = kinCalendar.mark({ from: '2026-12-22', to: '2026-12-23', text: '旧日程', by: 'owner' })
    const editedMark = await calPost({ kind: 'edit', entryKind: 'mark', id: markAdded.id, title: '改后日程', date: '2026-12-24', to: '2026-12-25' })
    assert.equal(editedMark.mark.text, '改后日程')
    assert.equal(editedMark.mark.from, '2026-12-24')
    assert.equal(editedMark.mark.to, '2026-12-25')
    const long = kinCalendar.mark({ from: '2031-01-05', to: '2031-01-06', text: 'rain '.repeat(30).trim(), by: 'owner' })
    const markFor = async to => {
      const request = new Request('https://host.invalid/api/kin/calendar?from=2031-01-01&to=' + to)
      return (await routes.get('/api/kin/calendar').GET(request)).items.find(row => row.mark === long.id)
    }
    assert.equal((await markFor('2031-02-01')).title.length, 64)
    assert.equal((await markFor('2031-01-08')).title, long.text)
    assert.equal((await markFor('2031-02-01&compact=0')).title, long.text)

    const deletedRoutine = await calPost({ kind: 'routine', action: 'delete', id: createdRoutine.routine.id })
    assert.equal(deletedRoutine.removed, true)
    assert.equal(await tools.get('kin_remind').execute({ action: 'remove', id: remId }, {}), '取消了。')
    assert.equal(schedules.has(remScheduleId), false)
  })
})

describe('Wave 4B: World summary, window notes, memory actions, explore controls & work approvals/tell/file', () => {
  it('serves Wave 4 World, Window Notes, Memory Topics/Actions (with derived erasure), and Explore Controls APIs', async () => {
    const dir = mkdtempSync(join(tempRoot, 'host-w4-'))
    const dataDir = join(dir, 'home')
    mkdirSync(join(dataDir, 'memes'), { recursive: true })
    writeFileSync(join(dataDir, 'memes', 'index.json'), JSON.stringify({
      schema: 1,
      items: {
        m1: { id: 'm1', state: 'active', file: 'originals/a.png' },
        m2: { id: 'm2', state: 'active', file: 'originals/b.png' },
        m3: { id: 'm3', state: 'deleted', file: 'originals/c.png' },
      },
    }))

    const actionsLog = join(dir, 'actions.jsonl')
    const fakePy = join(dir, 'fake-py.mjs')
    writeFileSync(fakePy, `#!/usr/bin/env node
import { appendFileSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
const sleepRows = ['A'.repeat(6000), '{"text":null}', 'view_image', '雨后散步'].map((content, i) =>
        ({content, archive_id: 'a'+i, original_id: 'm'+i, source_ids: ['s'+i], restorable: i % 2 === 0, reason: 'duplicate'}))
if (args.includes('memory-sleep-preview')) {
  process.stdout.write(JSON.stringify({archive_proposed: sleepRows}))
} else if (args.includes('worker')) {
  setInterval(() => {}, 60000)
} else if (args.includes('serve')) {
  let habits = { exploration_paused: false, exploration_directions: ['音乐'], exploration_min_interval_minutes: 30 }
  createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return
    const req = JSON.parse(line)
    appendFileSync(${JSON.stringify(actionsLog)}, JSON.stringify(req) + '\\n')
    let result = { ok: true }
    if (req.action === 'ensure-initialized') mkdirSync(${JSON.stringify(join(dataDir, 'db'))}, { recursive: true })
    else if (req.action === 'read') result = {
      state: { dimensions: {}, desires: [], conversation_habits: { preferences: habits } },
      memory: { settings: { window_notes: true } },
      findings: [{ id: 'f1', title: 'Rain', result: { summary: 'A wet morning.' }, evaluated_sources: [1,2], web_observations: ['raw'], computer_observations: [] }],
    }
    else if (req.action === 'deleted-sources') result = { deleted: (req.args.source_ids || []).filter(id => id === 'gone') }
    else if (req.action === 'memory-config') result = { idle_min_minutes: 60, idle_max_minutes: 250, idle_quiet_minutes: 180,
      coalesce_delivery: true, enrichment_settle_minutes: 90, concern_stale_days: 30 }
    else if (req.action === 'diary') result = { total: 4, entries: [{ at: '2026-12-01T08:00:00Z', text: 'd' }] }
    else if (req.action === 'dreams') result = { total: 2, dreams: [{ at: '2026-12-01T02:00:00Z', text: 'dr' }] }
    else if (req.action === 'letters') result = {
      items: [
        { id: 'l1', state: 'opened', unlock_at: '2026-01-01T00:00:00Z' },
        { id: 'l2', state: 'sealed', unlock_at: '2026-01-02T00:00:00Z' },
        { id: 'l3', state: 'sealed', unlock_at: '2099-01-01T00:00:00Z' },
      ],
    }
    else if (req.action === 'graph') {
      const { cursor, limit, exclude_runtime_events, kind, hops } = req.args
      if (!exclude_runtime_events || kind !== 'event' || hops !== 0) throw Error('wrong event projection')
      const rows = [
        { id: 'noise', kind: 'event', title: '发送回执' },
        ...Array.from({length: 23}, (_, n) => ({ id: 'graph_' + n, kind: 'event', title: 'rain ' + n }))
      ]
      result = { nodes: rows.slice(cursor, cursor + limit), cursor: cursor + limit < rows.length ? cursor + limit : null }
    }
    else if (req.action === 'explorations') result = { total: 3, activities: [{ at: '2026-12-01T05:00:00Z', title: 'walk' }] }
    else if (req.action === 'creations') result = { creations: [{ id: 'c1', finished_at: new Date().toISOString() }] }
    else if (req.action === 'window-notes-list') result = {
      enabled: true, total: 1,
      notes: [{ id: 'wn_1', summary: '这一段聊得很开心', created_at: '2026-12-01T07:00:00Z', exchanges: 12 }],
    }
    else if (req.action === 'explore-controls') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { error: 'ValueError', kind: 'runtime', code: 'Unknown host action' } }) + '\\n')
      return
    }
    else if (req.action === 'owner-habit') {
      habits = { ...habits, ...(req.args?.preferences || {}) }
      result = { state: 'applied', revision: 2 }
    }
    else if (req.action === 'erase-memory') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: false, error: { error: 'ValueError', kind: 'runtime', code: 'Unknown host action' } }) + '\\n')
      return
    }
    else if (req.action === 'memory-sleep-archive') result = {items: sleepRows}
    else if (req.action === 'chat-tool') {
      const name = req.args?.name
      if (name === 'browse_topics') {
        if (!req.args.arguments.compact) throw Error('full topic records')
        result = { isError: false, content: [{ type: 'text', text: JSON.stringify({ items: [{ title: 'Topic' }, { id: 'fam_1', title: '咖啡与书', members: ['m1'], kind: 'family' }, {title: ' 咖啡与书 ', count: 1},
          {title: '[图片] /tmp/mock'}, {title: '甲：[文件]'}, {title: '12·14 晚飞书：咖啡与书', count:1}, {title: '探索笔记：咖啡与书', count:1},
          {title: '12·14 上午：咖啡与书', count:1}, {title: '18:43 咖啡与书', count:1}, {title: '2026-12-14 咖啡与书', count:1},
          {title: '12·14：雨'}, {title:'18:43 散步'}, {title:'12·14 上午：'}, {title:'12·14 晚飞书： ！'},
          {title:'2026年计划'}, {title:'讨论 /tmp/ 文件夹'}, {title:'12·14：view_image'}] }) }] }
      } else if (name === 'read_memory') {
        result = req.args?.arguments?.record_id === 'mem_missing'
          ? { isError: true, content: [{ type: 'text', text: 'missing' }] }
          : { isError: false, content: [{ type: 'text', text: 'ok' }] }
      } else if (name === 'delete_memory') {
        result = { isError: false, content: [{ type: 'text', text: JSON.stringify({ id: req.args?.arguments?.object_id, status: 'deleted', source_ids: ['src_deleted_9'] }) }] }
      } else if (name === 'set_memory_quiet' || name === 'mark_memorable') {
        result = { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
      } else {
        throw new Error('Unexpected chat-tool: ' + name)
      }
    } else if (req.action === 'ingest') {
      result = { source_id: 'src_owner_act' }
    }
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result }) + '\\n')
  })
} else {
  process.stdout.write(JSON.stringify({ ok: true, state: 'complete' }) + '\\n')
}
`)
    chmodSync(fakePy, 0o755)

    const routes = new Map()
    const cleanups = []
    const services = new Map()
    let adapter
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
      llm: { registerAdapter: (_p, m) => { adapter = m }, stream: async function* () {} },
      connection: { fetch: { register: (def) => { routes.set(def.path, def); return () => routes.delete(def.path) } } },
      workspaceRegistry: { create: async () => ({ id: 'ws-1' }) },
    }
    const dispatch = async (path, method = 'GET', body) => {
      const handler = routes.get(path)
      assert.ok(handler, `missing route ${path}`)
      const req = new Request(`http://127.0.0.1${path}`, {
        method,
        ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
      })
      const res = await handler.fetch(req)
      return { status: res.status, json: await res.json() }
    }

    try {
      indexMod.apply(fakeCtx, { dataDir, python: fakePy, coreSource: dir, pace: 1 })

      const sum = await dispatch('/api/kin/world/summary')
      assert.equal(sum.status, 200, JSON.stringify(sum.json))
      assert.equal(sum.json.diary.count, 4)
      assert.equal(sum.json.dreams.count, 2)
      assert.deepEqual(sum.json.letters, { pending: 1, ready: 1, opened: 1 })
      assert.equal(sum.json.wander.count, 3)
      assert.equal(sum.json.creations.count, 1)
      assert.equal(sum.json.creations.fresh, true)
      assert.deepEqual(sum.json.windowNotes, { count: 1, enabled: true })
      assert.deepEqual(sum.json.memes, { count: 2 })

      const creations = join(dataDir, 'KIN', 'creations')
      const folder = join(creations, 'samples')
      mkdirSync(folder, { recursive: true })
      const preview = name => routes.get('/api/kin/creations/file').fetch(
        new Request('http://localhost/api/kin/creations/file?path=' + encodeURIComponent(name)))
      const original = join(creations, 'sample.txt')
      writeFileSync(original, 'readable')
      symlinkSync(original, join(creations, 'alias.txt'))
      linkSync(original, join(creations, 'copy.txt'))
      assert.equal(await (await preview('alias.txt')).text(), 'readable')
      assert.equal(await (await preview('copy.txt')).text(), 'readable')
      const target = join(folder, 'withdrawn.txt')
      writeFileSync(target, 'private-sample')
      const refs = services.get('kin').sensitiveRefs
      refs.registerCreationDir(folder, ['gone'], 'sample', { sensitive: false })
      refs.registerCreationFile(folder, { absPath: target, relativePath: 'withdrawn.txt', sourceIds: ['gone'] })
      const hidden = await preview('samples/withdrawn.txt')
      assert.equal(hidden.ok, false)
      assert.doesNotMatch(await hidden.text(), /private-sample/)
      const rhythm = '/api/kin/rhythm'
      assert.equal((await dispatch(rhythm, 'POST', { preset: 'balanced' })).status, 200)
      assert.equal((await dispatch(rhythm)).json.preset, 'custom')
      for (const patch of [{ idleMinMinutes: 300 }, { idleMaxMinutes: -1 }, { idleQuietMinutes: 1.5 },
        { enrichmentSettleMinutes: 1441 }, { concernStaleDays: 0 }, { interactionSettleSeconds: null }]) {
        assert.equal((await dispatch(rhythm, 'POST', patch)).status, 400)
      }
      assert.equal((await dispatch(rhythm, 'POST', { concernStaleDays: null })).status, 200)
      assert.equal(JSON.parse(readFileSync(join(dataDir, 'rhythm.json'))).preset, 'custom')
      const workspace = await dispatch('/api/kin/explore/workspace')
      assert.equal(workspace.status, 200)
      assert.ok(!('activity' in workspace.json))
      const activity = await routes.get('/api/kin/explore/workspace').fetch(
        new Request('http://localhost/api/kin/explore/workspace?includeActivity=1'))
      assert.ok('activity' in await activity.json())
      const wn = await dispatch('/api/kin/window-notes')
      assert.equal(wn.status, 200)
      assert.equal(wn.json.enabled, true)
      assert.equal(wn.json.notes[0].summary, '这一段聊得很开心')

      for (const [path, key] of [['preview', 'archive_proposed'], ['archive', 'items']]) {
        const cards = (await dispatch('/api/kin/memory/sleep/' + path)).json[key]
        assert.deepEqual(cards.map(row => row.content), ['无效图片/编码缓存', '空白消息记录', '内部工具记录', '雨后散步'])
        cards.forEach(({content, ...fields}, i) => assert.deepEqual(fields, {
          archive_id: 'a'+i, original_id: 'm'+i, source_ids: ['s'+i], restorable: i % 2 === 0, reason: 'duplicate',
        }))
      }
      const topics = await dispatch('/api/kin/memories/topics')
      assert.equal(topics.status, 200)
      assert.equal(topics.json.total, 5)
      const events = (await dispatch('/api/kin/memories/events')).json
      assert.equal(events.events.length, 20)
      assert.equal(events.events[0].id, 'graph_0')
      assert.equal(events.next_offset, 21)
      assert.equal(events.has_more, true)
      const tail = await routes.get('/api/kin/memories/events').fetch(new Request('https://host.invalid/api/kin/memories/events?offset=' + events.next_offset))
      const last = await tail.json()
      assert.deepEqual([...events.events, ...last.events].map(row => row.id), Array.from({length:23}, (_, n) => 'graph_' + n))
      assert.equal(last.has_more, false)
      assert.deepEqual(topics.json.topics, [{ id: 'fam_1', title: '咖啡与书', count: 7, kind: 'family' },
        ...['雨', '散步', '2026年计划', '讨论 /tmp/ 文件夹'].map(title => ({ id:title, title }))])

      // Memory actions: missing target on quiet fails with 400 and does NOT ingest; valid quiet, memorable, and delete succeed; delete marks model.erased!
      const readActions = () => readFileSync(actionsLog, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      const start = readActions().length
      const quietMiss = await dispatch('/api/kin/memories/action', 'POST', { action: 'quiet', id: 'mem_missing' })
      assert.equal(quietMiss.status, 400)
      const missed = readActions().slice(start)
      assert.deepEqual(missed.map(({ action, args }) => [action, args.name, args.arguments?.record_id]),
        [['chat-tool', 'read_memory', 'mem_missing']])
      const quietOk = await dispatch('/api/kin/memories/action', 'POST', { action: 'quiet', id: 'mem_10' })
      assert.equal(quietOk.status, 200)
      assert.equal(quietOk.json.quiet, true)
      const memOk = await dispatch('/api/kin/memories/action', 'POST', { action: 'memorable', id: 'mem_10' })
      assert.equal(memOk.status, 200)
      const delOk = await dispatch('/api/kin/memories/action', 'POST', { action: 'delete', id: 'mem_9' })
      assert.equal(delOk.status, 200)
      assert.equal(delOk.json.deleted, true)
      assert.ok(adapter.erased.has('mem_9'), 'deleting a memory must immediately mark it erased in host model')
      assert.ok(adapter.erased.has('src_deleted_9'), 'returned source_ids must also be marked erased')
      const actions = readActions().slice(start + missed.length)
      const tools = actions.filter(req => req.action === 'chat-tool').map(req => req.args)
      assert.deepEqual(tools.map(tool => tool.name), ['read_memory', 'set_memory_quiet', 'mark_memorable', 'delete_memory'])
      assert.equal(tools[0].arguments.record_id, 'mem_10')
      assert.equal(actions.filter(req => req.action === 'ingest').length, 1)
      const quiet = tools[1].arguments.request
      assert.equal(quiet.item_id, 'mem_10')
      assert.equal(quiet.quiet, true)
      assert.deepEqual(quiet.evidence_ids, ['src_owner_act'])
      assert.deepEqual(tools[2].arguments.evidence_ids, ['mem_10'])
      assert.equal(tools[3].arguments.object_id, 'mem_9')

      // Explore controls: defaults frequency to 'normal', updates via owner-habit fallback, rejects invalid input with 400.
      const exp1 = await dispatch('/api/kin/explore')
      assert.equal(exp1.status, 200)
      assert.deepEqual(exp1.json.findings, [{ id: 'f1', title: 'Rain', result: { summary: 'A wet morning.' }, source_count: 2 }])
      const full = await routes.get('/api/kin/explore').fetch(new Request('https://host.invalid/api/kin/explore?full=1'))
      assert.deepEqual((await full.json()).findings[0].web_observations, ['raw'])
      assert.equal(exp1.json.controls.frequency, 'normal')
      assert.deepEqual(exp1.json.controls.directions, ['音乐'])
      const expBad = await dispatch('/api/kin/explore/controls', 'POST', { minIntervalMinutes: -5 })
      assert.equal(expBad.status, 400)
      const expUpdated = await dispatch('/api/kin/explore/controls', 'POST', { paused: true, directions: ['天文', '摄影'], minIntervalMinutes: 60 })
      assert.equal(expUpdated.status, 200)
      assert.equal(expUpdated.json.controls.paused, true)
      assert.deepEqual(expUpdated.json.controls.directions, ['天文', '摄影'])
      assert.equal(expUpdated.json.controls.minIntervalMinutes, 60)
    } finally {
      const errors = []
      for (const dispose of cleanups) {
        try { await dispose() } catch (error) { errors.push(error) }
      }
      if (errors.length) throw new AggregateError(errors, 'Host teardown failed')
    }
  })

  it('steward/work exposes files + pendingApproval, settles inline approvals immediately, supports tell, and hardens /api/kin/work/file', async () => {
    const dir = mkdtempSync(join(tempRoot, 'work-w4-'))
    const routes = new Map()
    const listeners = new Map()
    const agents = new Map()
    const sentMessages = []
    let providedSteward

    const host = {
      ctx: {
        on: (ev, fn) => {
          const list = listeners.get(ev) ?? []
          list.push(fn)
          listeners.set(ev, list)
          return () => {}
        },
        waterfall: async () => new Promise(() => {}), // stays pending until inline UI answers!
        effect: () => () => {},
        provide(k, v) { this[k] = v; providedSteward = v },
        get: (k) => {
          if (k === 'sessionController') return {
            create: async ({ cwd }) => {
              const id = 's-w4-worker'
              const s = makeSession(SessionId(id))
              agents.set(id, {
                session: s, status: 'running', cwd,
                send: (msg) => sentMessages.push(msg),
                followup: (msg) => sentMessages.push(msg),
                cancel() {},
                model: { select() {} },
              })
              return { sessionId: id }
            },
            rename: async () => {},
            resolveAgent: async (id) => ({ agent: agents.get(id) }),
          }
          if (k === 'agents') return agents
          if (k === 'sessions') return { flush: async () => {} }
          return undefined
        },
      },
      config: { dataDir: dir, pace: 1 },
      mind: { call: async () => ({}) },
      ready: Promise.resolve(),
      route: (path, handlers) => routes.set(path, handlers),
      body: async (req) => req.json(),
      file: (name) => join(dir, name),
      load: (name, empty) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : empty),
      save: (name, val) => writeFileSync(join(dir, name), JSON.stringify(val)),
      log: () => {},
      ms: (d) => d,
    }
    stewardWorkMod.work(host, () => {})

    const item = await providedSteward.background({ session: 's-main', label: '整理报告', task: '生成文件' })
    writeFileSync(join(item.folder, 'report.html'), '<h1>Hi</h1>')
    writeFileSync(join(dir, 'secret.txt'), 'outside')
    item.files = [join(item.folder, 'report.html')]

    // Simulate a waiting approval on the worker session.
    const worker = agents.get(item.id)
    worker.session.append('turn/start', { turn: 1 })
    worker.session.append('tool/call', { turn: 1, step: 1, callId: 'tc-run', name: 'bash', arguments: '{"cmd":"ls"}' })
    worker.session.append('approval/asked', { id: 'appr-inline-9999', toolName: 'bash', callId: 'tc-run', reason: 'list workspace' })
    const approvalHandler = listeners.get('approval/request')[0]
    const approvalOutcomePromise = approvalHandler.call(host.ctx, { agent: worker, toolName: 'bash', callId: 'tc-run' }, async () => 'unavailable')

    // GET /api/kin/work returns structured files with URLs and pendingApproval!
    const listRes = await routes.get('/api/kin/work').GET()
    const w = listRes.work.find((entry) => entry.id === item.id)
    assert.ok(w.pendingApproval, 'running work with open approval must expose pendingApproval')
    assert.equal(w.pendingApproval.id, 'appr-inline-9999')
    assert.equal(w.pendingApproval.detail, 'list workspace')
    assert.equal(w.files.length, 1)
    assert.equal(w.files[0].name, 'report.html')
    assert.match(w.files[0].url, /\/api\/kin\/work\/file\?id=s-w4-worker&file=report\.html/)

    // POST /api/kin/work/answer settles approval immediately (even before 20s grace period!)
    const ansRes = await routes.get('/api/kin/work/answer').POST(new Request('http://127.0.0.1/api/kin/work/answer', {
      method: 'POST', body: JSON.stringify({ id: item.id, approvalId: 'appr-inline-9999', allow: true }),
    }))
    assert.equal(ansRes.answered, true)
    assert.equal(await approvalOutcomePromise, 'allowed-once')

    // POST /api/kin/work/tell relays message to worker!
    const tellRes = await routes.get('/api/kin/work/tell').POST(new Request('http://127.0.0.1/api/kin/work/tell', {
      method: 'POST', body: JSON.stringify({ id: item.id, message: '重点加上结论' }),
    }))
    assert.equal(tellRes.sent, true)
    assert.ok(sentMessages.some((m) => m.content[0].text === '重点加上结论'))

    // GET /api/kin/work/file serves HTML with nosniff + sandbox CSP, and blocks path traversal!
    const fileResp = await routes.get('/api/kin/work/file').GET(
      new Request(`http://127.0.0.1/api/kin/work/file?id=${encodeURIComponent(item.id)}&file=report.html`),
    )
    assert.equal(fileResp.status, 200)
    assert.equal(fileResp.headers.get('x-content-type-options'), 'nosniff')
    assert.match(fileResp.headers.get('content-security-policy') ?? '', /sandbox allow-scripts/)
    assert.equal(await fileResp.text(), '<h1>Hi</h1>')

    await assert.rejects(
      routes.get('/api/kin/work/file').GET(
        new Request(`http://127.0.0.1/api/kin/work/file?id=${encodeURIComponent(item.id)}&file=../../secret.txt`),
      ),
      (err) => err.status === 400,
    )
  })
})

describe('Deferred replies and managed media after a deletion', () => {
  const past = new Date(Date.now() - 60000).toISOString()
  const held = key => ({
    inputId: 'input-' + key, sourceId: 'src_' + key, desireId: 'wish-' + key, sessionId: 'test-chat',
    text: 'same input', reason: 'same reason', at: past, due: past, reasonEvidenceIds: ['mem_' + key],
  })

  function fixture(dir = mkdtempSync(join(tempRoot, 'withdraw-')), session = makeSession(SessionId('test-chat'))) {
    const handlers = new Set(), services = new Map(), ticks = new Map(), routes = new Map()
    const sensitiveRefs = new SensitiveRefStore(dir)
    const file = name => join(dir, name)
    const load = (name, fallback) => existsSync(file(name)) ? JSON.parse(readFileSync(file(name), 'utf8')) : fallback
    const save = (name, value) => writeFileSync(file(name), JSON.stringify(value))
    const model = { erased: new Map(load('erased.json', [])), replyTargets: new Map(), sensitiveSourceIds: new Map() }
    sensitiveRefs.markErased(model.erased.keys())
    const messages = [], calls = []
    const agent = { session, followup: m => messages.push(m), whenIdle: async () => {}, runMaintenance: fn => fn() }
    const host = {
      ctx: {
        provide: (key, value) => services.set(key, value), get: key => services.get(key),
        inject() {}, effect: fn => fn(),
      },
      ready: Promise.resolve(), sensitiveRefs, model, file, load, save, config: { dataDir: dir },
      onForgot: fn => { handlers.add(fn); return () => handlers.delete(fn) },
      async forgot(ids) {
        for (const id of ids) model.erased.set(id, Date.now())
        save('erased.json', [...model.erased])
        sensitiveRefs.markErased(ids)
        await Promise.all([...handlers].map(fn => fn(ids)))
        sensitiveRefs.purgeBySources(ids)
      },
      heartbeat: { every: (name, fn) => ticks.set(name, fn), nudge() {} },
      conversations: () => ({ app: { sessionId: session.id, channel: 'app' } }),
      ms: n => n, log() {}, introduce() {}, route: (path, api) => routes.set(path, api),
      mind: { async call(action, args) {
        calls.push({ action, args })
        if (action === 'read') return { state: { agent_version: 'v', revision: 1,
          desires: ['a', 'b'].map(k => ({ id: 'wish-' + k, status: 'waiting' })) } }
        if (action === 'chat-tool') return { isError: false }
        return { items: [], plans: [], entries: [], activities: [], dreams: [] }
      } },
    }
    services.set('kin', { ...model, sensitiveRefs, mind: host.mind, onForgot: host.onForgot,
      scopeOf: () => ({ channel: 'app', conversation_key: 'app', recipient_person_id: 'person:person_a' }) })
    services.set('sessionController', { resolveAgent: async () => ({ agent }) })
    services.set('sessions', { flush: async () => {} })
    return { host, services, agent, ticks, routes, calls, messages, dir }
  }

  it('waits for recovery, rechecks after the due read, and only hands back the independent identical input', async () => {
    const { host, services, ticks, calls, messages } = fixture()
    const ready = Promise.withResolvers(), reading = Promise.withResolvers(), proceed = Promise.withResolvers()
    host.ready = ready.promise
    host.save('replies.json', [held('a'), held('b')])
    const call = host.mind.call
    host.mind.call = async (action, args) => {
      const result = call(action, args)
      if (action === 'read') { reading.resolve(); await proceed.promise }
      return result
    }
    talkMod.talk(host)
    const talk = services.get('kinTalk')
    assert.deepEqual(talk.ownerInputIds(), ['input-a', 'input-b'])
    assert.ok(talk.trackedSources().includes('mem_a'))
    const tick = ticks.get('replies')()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls.length, 0)
    ready.resolve()
    await reading.promise
    assert.deepEqual(calls.map(c => c.action), ['read'])
    await host.forgot(['mem_a'])
    talk.hold(held('a'))
    assert.deepEqual(talk.held(), [held('b')])
    proceed.resolve()
    await tick
    assert.equal(messages.length, 1)
    const text = messages[0].content[0].text
    assert.ok(!text.includes('@kin-ref:'))
    assert.equal(messages[0].source.sections[0].text, text)
    assert.deepEqual(messages[0].source.rests, ['src_b', 'input-b', 'mem_b'])
    assert.deepEqual(calls.filter(x => x.action === 'chat-tool').map(x => x.args.arguments.request.desire_id), ['wish-b'])
    assert.deepEqual(host.load('replies.json'), [])
  })

  it('keeps stale disk entries out of the calendar cache and retries a failed rewrite on reopen', async () => {
    const { host, services, dir, routes } = fixture()
    const ready = Promise.withResolvers()
    host.ready = ready.promise
    host.save('replies.json', [held('a'), held('b')])
    talkMod.talk(host)
    calendarMod.calendar(host)
    const from = new Date(Date.now() - 3600000), to = new Date(Date.now() + 3600000)
    const request = new Request('http://localhost/api/kin/calendar?ahead&from=' + from.toISOString() + '&to=' + to.toISOString())
    const calendar = async () => (await routes.get('/api/kin/calendar').GET(request)).items.filter(i => i.kind === 'held').map(i => i.id)
    const first = calendar()
    await host.forgot(['input-b'])
    ready.resolve()
    assert.deepEqual(await first, ['held:input-a'])
    const save = host.save
    host.save = (name, value) => {
      if (name === 'replies.json') throw new Error('disk unavailable')
      save(name, value)
    }
    await assert.rejects(host.forgot(['src_a']), /disk unavailable/)
    assert.deepEqual(services.get('kinTalk').held(), [])
    assert.deepEqual(host.load('replies.json'), [held('a')])
    assert.deepEqual(await calendar(), [])
    const reopened = fixture(dir)
    talkMod.talk(reopened.host)
    assert.deepEqual(reopened.host.load('replies.json'), [])
    await reopened.ticks.get('replies')()
    assert.deepEqual(reopened.messages, [])
  })

  it('revokes while resolving the agent or flushing, and retains handed across settlement retries', async () => {
    for (const phase of ['resolve', 'flush', 'retry']) {
      const { host, services, agent, ticks, messages, calls } = fixture()
      const reply = held('a')
      const forwarded = []
      if (phase === 'flush') {
        reply.reason = host.sensitiveRefs.put(reply.reason, ['src_a'], 'test')
        assert.equal(host.sensitiveRefs.get(reply.reason).text, 'same reason')
        host.ctx.llm = {
          resolveModelInfo: async () => ({}),
          async *stream(req) {
            forwarded.push(req.messages[0])
            yield { type: 'text-delta', index: 0, text: 'ok' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
        host.model = new modelsMod.KinModel(host.ctx, () => [{ provider: 'test', model: 'test' }], host.sensitiveRefs)
      }
      host.save('replies.json', [reply])
      services.get('sessionController').resolveAgent = async () => {
        if (phase === 'resolve') await host.forgot(['input-a'])
        return { agent }
      }
      let flushed = false
      services.get('sessions').flush = async () => {
        if (phase === 'flush') {
          const request = { provider: 'kin', model: 'chat', messages }
          await Array.fromAsync(host.model.stream(request))
          await host.forgot(['src_a'])
          await Array.fromAsync(host.model.stream(request))
        }
        if (phase === 'retry' && !flushed) { flushed = true; throw new Error('retry') }
      }
      talkMod.talk(host)
      const first = await ticks.get('replies')()
      if (phase === 'flush') assert.notEqual(first?.state, 'failed', first?.reason)
      if (phase === 'retry') assert.equal(host.load('replies.json')[0].handed, true)
      await ticks.get('replies')()
      assert.equal(messages.length, phase === 'resolve' ? 0 : 1)
      assert.equal(calls.filter(x => x.action === 'chat-tool').length, phase === 'retry' ? 1 : 0)
      if (phase === 'flush') {
        assert.deepEqual(messages[0].source.rests, ['src_a', 'input-a', 'mem_a'])
        assert.equal(host.sensitiveRefs.get(reply.reason), null)
        assert.equal(forwarded.length, 2)
        assert.match(forwarded[0].content[0].text, /same input.*same reason/)
        assert.match(forwarded[1].content[0].text, /已经撤下/)
        assert.doesNotMatch(JSON.stringify(forwarded[1]), /same input|same reason|@kin-ref:/)
      }
    }
  })

  it('freezes the step and nested reason evidence across a merge, and reconciles a late defer by its own wish', async () => {
    const { host, services, agent, calls } = fixture()
    const { session } = agent
    const tools = new Map(), listeners = new Map(), heldRows = []
    const append = id => session.append('user/message', createUserMessage({
      source: { kind: 'kin-channel', inputs: [id], speaker: 'person:person_a', channel: 'wechat', source: 'src_' + id },
      content: [{ type: 'text', text: 'same' }],
    }), { surfaceOp: 'append' })
    session.append('turn/start', { turn: 1 })
    append('a')
    const target = { id: 'note:step', inputId: 'a', sourceIds: ['mem_step'] }
    host.model.replyTargets.set(session.id, target)
    const reason = host.sensitiveRefs.put('later', ['mem_reason'], 'test', { sensitiveSourceIds: [] })
    const call = host.mind.call
    host.mind.call = async (action, args) => {
      if (action === 'reply-choice' && args.action === 'defer') {
        await host.forgot(['mem_step'])
        return { source_id: 'src_c', desire_id: 'wish-b', at: past, retry_at: past }
      }
      return call(action, args)
    }
    await talkPresetMod.apply({
      kin: services.get('kin'), kinTalk: { tools: Promise.resolve([]), hold: row => heldRows.push(row) },
      tools: { register: def => tools.set(def.name, def) }, logger: () => ({ warn() {} }),
      get: host.ctx.get, on: (name, fn) => listeners.set(name, fn),
    })
    const exec = { agent, callId: 'call-1', concludeTurn() {} }
    await tools.get('kin_reply').execute({ choice: 'merge', reason }, exec)
    append('b')
    await tools.get('kin_note').execute({ text: 'note' }, exec)
    const note = calls.find(c => c.action === 'private-note-save').args
    assert.equal(note.input_id, 'a')
    assert.equal(note.id, 'note:step:tool:call-1')
    assert.deepEqual(note.source_ids, ['mem_step'])
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    append('c')
    target.sourceIds.push('mem_next')
    target.inputId = 'c'
    listeners.get('agent/status')({ agent, status: 'idle' })
    const merged = calls.find(c => c.action === 'reply-choice').args
    assert.equal(merged.merged_into, 'c')
    assert.equal(merged.reason, 'later')
    assert.deepEqual(merged.reason_evidence_ids, ['a', 'mem_step', 'mem_reason'])
    await tools.get('kin_reply').execute({ choice: 'later', reason }, exec)
    assert.deepEqual(heldRows, [])
    const abandon = calls.find(c => c.action === 'chat-tool').args.arguments.request
    assert.equal(abandon.action, 'abandon')
    assert.equal(abandon.desire_id, 'wish-b')
  })

  function channel(dir, session) {
    const f = fixture(dir, session)
    const { host, services, agent } = f
    const sent = [], receipts = {}, deleted = new Set()
    let online = false
    const key = 'wechat:chat'
    host.ms = () => 0
    host.timeline = { landed() {} }
    host.conversations = () => ({ [key]: { sessionId: agent.session.id, channel: 'wechat', address: { chat: 'chat', kind: 'direct' } } })
    host.ctx.inject = (_, mount) => mount({ effect: host.ctx.effect, kinTransports: {
      onInbound() {}, get: () => ({
        status: () => ({ state: online ? 'connected' : 'offline' }),
        async send(_to, part) { sent.push(part.text); return { state: 'accepted' } },
      }),
    } })
    host.model = new modelsMod.KinModel(host.ctx, () => [], host.sensitiveRefs)
    host.mind.call = async (action, args) => {
      if (action !== 'deleted-sources') return {}
      const keys = args.assistant_output_ids ?? []
      return { deleted: [...args.source_ids, ...keys].filter(id => deleted.has(id)),
        assistant_source_ids: Object.fromEntries(keys.filter(k => receipts[k]).map(k => [k, receipts[k]])) }
    }
    const index = indexMod.sourceIndex(host, () => ({ sources: contact.trackedSources(), inputs: [] }))
    Object.assign(host, { forgot: index.forgot, onForgot: index.onForgot })
    Object.assign(services.get('kin'), index, { verifySources: index.verify })
    const contact = contactMod.contact(host)
    const api = services.get('kinContact')
    const settled = async () => { while (api.sending) await new Promise(resolve => setImmediate(resolve)) }
    const commit = async (step, live) => {
      const s = agent.session
      s.append('step/start', { turn: 1, step })
      if (live) {
        api.stream(s, { type: 'start', turn: 1, step, attemptId: 'attempt' })
        api.stream(s, { type: 'chunk', attemptId: 'attempt', chunk: { type: 'text-delta', index: 0, text: 'first\n\n' } })
        await settled()
      }
      const message = createAssistantMessage({ source: { provider: 'kin', model: 'chat' },
        content: [{ type: 'text', text: live ? 'first\n\nsecond' : 'ordinary' }] })
      const event = s.append('assistant/message', { turn: 1, step, message }, { surfaceOp: 'append' })
      api.event(s, event)
      await settled()
      const observation = s.id + ':' + event.seq
      return { messageId: message.id, observation, id: 'reply:' + (live ? s.id + ':live:' + event.seq : observation) }
    }
    const reconnect = async () => { online = true; await f.ticks.get('deliveries')(); await settled() }
    return { ...f, sent, receipts, deleted, index, commit, reconnect, settled }
  }

  it('binds live and ordinary replies to committed messages and late Core receipts before reconnect', async () => {
    const f = channel()
    const ordinary = await f.commit(1, false)
    const live = await f.commit(2, true)
    const queued = () => f.host.load('deliveries.json')
    for (const { messageId, observation, id } of [ordinary, live]) {
      assert.deepEqual(new Set(queued()[id].sourceIds), new Set([messageId, observation]))
      await f.index.observed(messageId, observation, 'src_' + id)
      assert.ok(queued()[id].sourceIds.includes('src_' + id))
    }
    assert.equal(queued()[live.id].parts.length, 2)
    assert.equal(queued()[live.id].written.known, true)
    await f.host.forgot(['src_' + ordinary.id, live.observation])
    await f.reconnect()
    assert.deepEqual(f.sent, [])
    const cancelled = queued()
    assert.deepEqual(new Set(Object.keys(cancelled)), new Set([ordinary.id, live.id]))
    assert.ok(Object.values(cancelled).every(d => d.erased && d.state === 'cancelled'))
  })

  it('recovers legacy queued replies past the forwarding cursor before a reconnect and checks each send', async () => {
    const f = channel()
    const plain = await f.commit(1, false)
    const live = await f.commit(2, true)
    const keep = await f.commit(3, false)
    const rows = f.host.load('deliveries.json')
    for (const row of Object.values(rows)) {
      delete row.sourceIds
      row.parts = row.parts.map(part => ({ text: f.host.sensitiveRefs.resolveText(part.text).text }))
    }
    f.host.save('deliveries.json', rows)
    f.host.save('message-sources.json', [])
    const reopened = channel(f.dir, f.agent.session)
    reopened.receipts[plain.observation] = 'src_plain'
    reopened.receipts[live.observation] = 'src_live'
    reopened.deleted.add(live.observation)
    await reopened.settled()
    const restored = reopened.host.load('deliveries.json')
    assert.deepEqual(new Set(restored[plain.id].sourceIds), new Set([plain.messageId, plain.observation, 'src_plain']))
    assert.ok(restored[live.id].erased)
    assert.ok(restored[keep.id].sourceIds.includes(keep.messageId))
    reopened.host.model.erased.set(plain.messageId, Date.now())
    await reopened.reconnect()
    assert.deepEqual(reopened.sent, ['ordinary'])
    assert.equal(reopened.host.load('deliveries.json')[plain.id].state, 'cancelled')
    assert.equal(reopened.host.load('deliveries.json')[keep.id].state, 'accepted')
  })

  it('checks withdrawal again before retrying an unconfirmed reply', async () => {
    const { host } = fixture()
    let attempts = 0
    const deliveries = new deliveriesMod.Deliveries(host, () => ({
      async send() { attempts++; return { state: 'unknown' } },
      async check() { host.model.erased.set('src_reply', Date.now()); return { state: 'unknown' } },
    }), async () => {})
    const d = deliveries.open({ id: 'reply:test:1', kind: 'reply', key: 'chat', recipient: 'test', transport: 'test',
      to: { chat: 'test', kind: 'direct' }, parts: [{ text: 'test' }], sourceIds: ['src_reply'] })
    await deliveries.send(d.id)
    deliveries.retryNow(d.id)
    await deliveries.tick(() => true)
    assert.equal(attempts, 1)
    assert.equal(d.state, 'cancelled')
  })

  it('rechecks Core on reconnect when no local deletion notification arrived', async () => {
    const f = channel()
    const reply = await f.commit(1, true)
    f.deleted.add(reply.observation)
    await f.reconnect()
    assert.deepEqual(f.sent, [])
    assert.equal(f.host.load('deliveries.json')[reply.id].state, 'cancelled')
  })

  it('keeps an older live reply queued until its session can be checked after restart', async () => {
    const f = channel()
    const reply = await f.commit(1, true)
    const rows = f.host.load('deliveries.json')
    delete rows[reply.id].sourceIds
    f.host.save('deliveries.json', rows)
    const reopened = channel(f.dir, f.agent.session)
    const controller = reopened.services.get('sessionController')
    const resolve = controller.resolveAgent
    controller.resolveAgent = async () => { throw Error('session unavailable') }
    await reopened.settled()
    await reopened.reconnect()
    assert.deepEqual(reopened.sent, [])
    controller.resolveAgent = resolve
    reopened.deleted.add(reply.observation)
    await reopened.reconnect()
    assert.deepEqual(reopened.sent, [])
    assert.equal(reopened.host.load('deliveries.json')[reply.id].state, 'cancelled')
  })

  it('binds a private desktop voice to the source returned by observe and removes its audio on deletion', async () => {
    const { host, services, agent } = fixture()
    agent.session.append('system/message', { message: createSystemMessage('test') }, { surfaceOp: 'append' })
    mkdirSync(host.file('voice'))
    const clip = host.file('voice/private.ogg')
    writeFileSync(clip, 'synthetic audio')
    host.ctx.inject = (_, mount) => mount({ effect: host.ctx.effect, kinTransports: { onInbound() {}, speak: async () => clip } })
    host.mind.call = async (action, args) => action === 'observe' && args.include_source_id ? { source_id: 'src_voice' } : {}
    contactMod.contact(host)
    const contact = services.get('kinContact')
    await contact.voice(agent.session.id, 'test', 'synthetic voice')
    while (contact.sending) await new Promise(resolve => setImmediate(resolve))
    assert.ok(host.load('delivery-media.json')[0].sourceIds.includes('src_voice'))
    await host.forgot(['src_voice'])
    assert.equal(existsSync(clip), false)
    assert.deepEqual(host.load('delivery-media.json'), [])
  })

  it('recovers the missing Core source for an older desktop voice with an existing media receipt', async () => {
    const { host, services, agent } = fixture()
    const session = agent.session
    const id = 'voice:test-chat:legacy'
    const file = 'voice/legacy.ogg'
    mkdirSync(host.file('voice'))
    writeFileSync(host.file(file), 'synthetic audio')
    const message = createUserMessage({ source: { kind: 'kin-said', id, text: 'sample', media: { kind: 'voice', file } },
      content: [{ type: 'text', text: 'sample' }] })
    const { seq } = session.append('user/message', message, { surfaceOp: 'append' })
    host.save('delivery-media.json', [{ id, file, part: 0, fileId: 'clip', sessionId: session.id,
      sourceIds: [], messageId: message.id, seq: String(seq) }])
    host.model = new modelsMod.KinModel(host.ctx, () => [], host.sensitiveRefs)
    host.mind.call = async (action, args) => {
      assert.equal(action, 'deleted-sources')
      return { deleted: [], assistant_source_ids: args.assistant_output_ids?.includes(id) ? { [id]: 'src_legacy' } : {} }
    }
    const index = indexMod.sourceIndex(host, () => ({ sources: [], inputs: [] }))
    Object.assign(host, { forgot: index.forgot, onForgot: index.onForgot })
    Object.assign(services.get('kin'), index, { verifySources: index.verify })
    contactMod.contact(host)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(host.load('delivery-media.json')[0].sourceIds, ['src_legacy'])
    await host.forgot(['src_legacy'])
    assert.equal(existsSync(host.file(file)), false)
  })

  it('keeps desktop file ownership through history pruning, retries, restart, and deletion of a single message', async () => {
    const { host, services, agent, dir, calls } = fixture()
    const session = agent.session
    session.append('system/message', { message: createSystemMessage('test') }, { surfaceOp: 'append' })
    const original = join(tempRoot, 'example.pdf')
    writeFileSync(original, 'synthetic file')
    const old = new Date(0).toISOString()
    host.save('deliveries.json', { old: { id: 'old', parts: [], state: 'accepted', remembered: true, at: old } })
    contactMod.contact(host)
    const contact = services.get('kinContact')
    const send = async key => {
      host.model.replyTargets.set(session.id, { inputId: key, sourceIds: ['src_' + key] })
      await contact.send(session.id, key, original, true)
      while (contact.sending) await new Promise(resolve => setImmediate(resolve))
    }
    await Promise.all([send('a'), send('a')])
    await send('b')
    assert.equal(Number(session.seq), 3)
    const first = session.eventAt(1).data, second = session.eventAt(2).data
    const fileA = host.file(first.source.attachment.file), fileB = host.file(second.source.attachment.file)
    assert.notEqual(fileA, fileB)
    assert.equal(readFileSync(fileA, 'utf8'), 'synthetic file')
    assert.equal(calls.find(c => c.action === 'runtime-event').args.message_id, first.id)
    await host.forgot(['unrelated'])
    assert.deepEqual(host.load('deliveries.json'), {})
    const reopened = fixture(dir, session)
    const owners = contactMod.contact(reopened.host)
    assert.ok(owners.trackedSources().includes(first.id))
    await reopened.host.forgot([first.id])
    assert.equal(existsSync(fileA), false)
    assert.equal(existsSync(fileB), true)
    await reopened.host.forgot(['src_b'])
    assert.equal(existsSync(fileB), false)
    assert.equal(readFileSync(original, 'utf8'), 'synthetic file')
  })

  it('recovers legacy media from the original event and leaves independent assets and replacement bytes alone', async () => {
    const { host, agent } = fixture()
    const session = agent.session
    session.append('system/message', { message: createSystemMessage('test') }, { surfaceOp: 'append' })
    const copies = ['shared/0123456789ab-legacy.png', 'shared/abcdef123456-replaced.png', 'memes/originals/library.png']
    const ids = []
    for (const [index, file] of copies.entries()) {
      mkdirSync(dirname(host.file(file)), { recursive: true })
      writeFileSync(host.file(file), 'synthetic')
      const message = createUserMessage({
        source: { kind: 'kin-said', id: 'file:test:' + index, text: 'copy', media: { kind: 'image', file } },
        content: [{ type: 'text', text: 'copy' }],
      })
      session.append('user/message', message, { surfaceOp: 'append' })
      ids.push(message.id)
    }
    const recovered = contactMod.contact(host)
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(recovered.trackedSources().includes(ids[0]))
    assert.ok(recovered.trackedSources().includes(ids[1]))
    writeFileSync(host.file(copies[1]), 'independent replacement')
    await host.forgot(ids)
    assert.equal(existsSync(host.file(copies[0])), false)
    assert.equal(readFileSync(host.file(copies[1]), 'utf8'), 'independent replacement')
    assert.equal(readFileSync(host.file(copies[2]), 'utf8'), 'synthetic')
  })

  it('cancels a desktop append inside maintenance without waiting for its own idle turn', async () => {
    const { host, services, agent, calls, routes } = fixture()
    const session = agent.session
    session.append('system/message', { message: createSystemMessage('test') }, { surfaceOp: 'append' })
    const entered = Promise.withResolvers(), proceed = Promise.withResolvers()
    agent.runMaintenance = async fn => { entered.resolve(); await proceed.promise; return fn() }
    contactMod.contact(host)
    const contact = services.get('kinContact')
    const original = join(tempRoot, 'other.pdf')
    writeFileSync(original, 'source')
    host.model.replyTargets.set(session.id, { inputId: 'a', sourceIds: ['src_a'] })
    await contact.send(session.id, 'wait', original, true)
    await entered.promise
    const copy = host.file(host.load('delivery-media.json')[0].file)
    await host.forgot(['src_a'])
    assert.equal(existsSync(copy), true)
    const path = host.load('delivery-media.json')[0].file
    const response = await routes.get('/api/kin/media').GET(new Request('http://localhost/api/kin/media?file=' + encodeURIComponent(path)))
    assert.equal(response.status, 404)
    proceed.resolve()
    while (contact.sending) await new Promise(resolve => setImmediate(resolve))
    assert.equal(existsSync(copy), false)
    assert.equal(existsSync(original), true)
    assert.equal(Number(session.seq), 1)
    assert.ok(!calls.some(c => c.action === 'runtime-event'))
  })

  it('keeps shared generated audio until the last independent reference and transport user exit', async () => {
    const { host } = fixture()
    mkdirSync(host.file('voice'))
    const clip = host.file('voice/test.ogg')
    writeFileSync(clip, 'synthetic audio')
    const sent = Promise.withResolvers()
    const deliveries = new deliveriesMod.Deliveries(host, () => ({ send: () => sent.promise }), async () => {})
    deliveries.stage('voice:a', 0, 'test-chat', clip, ['src_a'], false, true)
    deliveries.stage('voice:b', 0, 'test-chat', clip, ['src_b'], false, true)
    deliveries.open({ id: 'voice:a', kind: 'reply', key: 'chat', recipient: 'test', transport: 'test',
      to: { chat: 'test', kind: 'direct' }, parts: [{ kind: 'voice', file: clip }], sourceIds: ['src_a'] })
    const sending = deliveries.send('voice:a')
    await host.forgot(['src_a'])
    assert.equal(existsSync(clip), true)
    await host.forgot(['src_b'])
    assert.equal(existsSync(clip), true)
    sent.resolve({ state: 'accepted' })
    assert.equal((await sending).state, 'cancelled')
    assert.equal(existsSync(clip), false)
  })

  it('keeps plaintext notes and deliveries while still resolving legacy @kin-ref records and withdrawing on erasure', async () => {
    const { host, dir } = fixture()
    const refs = host.sensitiveRefs
    refs.track(['src_sensitive'])
    const note = replyContextMod.noteText({
      text: 'note', source_ids: ['src_sensitive'], evidence_ids: ['mem_plain'],
    }, refs)
    assert.equal(note, 'note')
    const legacyRef = refs.put('legacy-secret', ['src_sensitive'], 'legacy', { sensitiveSourceIds: ['src_sensitive'] })
    const deliveries = new deliveriesMod.Deliveries(host, () => undefined, async () => {})
    const delivery = deliveries.open({ id: 'mixed', kind: 'reply', key: 'app', recipient: 'test', transport: 'app',
      to: { chat: 'test', kind: 'direct' }, parts: [{ text: 'bubble ' + legacyRef }], sourceIds: ['src_plain'] })
    assert.equal(delivery.parts[0].text, 'bubble ' + legacyRef)
    assert.deepEqual(new Set(delivery.sourceIds), new Set(['src_plain', 'src_sensitive']))
    const reopened = new SensitiveRefStore(dir)
    assert.equal(reopened.resolveText(delivery.parts[0].text).text, 'bubble legacy-secret')
    assert.equal(reopened.isSensitive(['mem_plain', 'src_plain']), false)
    reopened.purgeBySources(['src_sensitive'])
    assert.equal(reopened.get(legacyRef), null)
    assert.equal(reopened.resolveText(delivery.parts[0].text).hadErased, true)
  })
})

it('merged proxy exclusions preserve both casings and local addresses', () => {
  const saved = [process.env.NO_PROXY, process.env.no_proxy]
  try {
    process.env.NO_PROXY = 'first.invalid'
    process.env.no_proxy = 'second.invalid, localhost, [::1]'
    const env = mindMod.Mind.prototype.env.call({ options: {} })
    assert.equal(env.NO_PROXY, env.no_proxy)
    assert.ok(!env.no_proxy.split(',').includes('[::1]'))
    for (const name of ['first.invalid', 'second.invalid', '127.0.0.1', 'localhost', '::1']) {
      assert.ok(env.no_proxy.split(',').includes(name))
    }
  } finally {
    for (const [i, name] of ['NO_PROXY', 'no_proxy'].entries()) {
      if (saved[i] === undefined) delete process.env[name]
      else process.env[name] = saved[i]
    }
  }
})

it('health checks continue after a missing volume and report unreadable MCP settings', async () => {
  const checks = await import(pathToFileURL(join(outDir, 'health/checks.js')).href)
  const host = {
    config: { dataDir: join(tempRoot, 'missing') }, model: { last: {} }, heartbeat: { frozen: true, beats: {}, rounds: [] },
    mind: { run: async () => ({ attempts: [] }), call: async () => null },
    ctx: { get: name => name === 'kinMcpBridges' ? { ready: async () => { throw Error('bad file') }, statuses: () => [] } : undefined },
  }
  const { found, reviews } = await checks.daily(host)
  assert.deepEqual(reviews, {})
  assert.ok(found.some(f => f.key === 'disk') && found.some(f => f.key === 'data-dir'))
  assert.ok((await checks.watch(host)).some(f => f.key === 'mcp-config' && f.level === 'error'))
})

it('appearance clears only custom colors and retains the wallpaper', async () => {
  const appearance = await import(pathToFileURL(join(outDir, 'appearance.js')).href)
  const dataDir = mkdtempSync(join(tempRoot, 'appearance-'))
  const version = crypto.randomUUID()
  const wallpaper = { version, file: 'wallpaper-' + version + '.png', mime: 'image/png' }
  const path = join(dataDir, 'appearance.json')
  writeFileSync(path, JSON.stringify({ ...appearance.DEFAULT_APPEARANCE, wallpaper,
    customColors: { accent: '#666666', secondary: '#888888', sky: '#cccccc' } }))
  const routes = new Map()
  appearance.registerAppearanceRoutes({ config: { dataDir }, route: (key, value) => routes.set(key, value), body: body => body })
  await routes.get('/api/kin/appearance').POST({ customColors: null })
  const saved = JSON.parse(readFileSync(path))
  assert.deepEqual(saved.wallpaper, wallpaper)
  assert.ok(!('customColors' in saved))
})

it('creation previews reject pending sensitive output and withdrawn files without blocking unrelated work', () => {
  const dir = mkdtempSync(join(tempRoot, 'creations-'))
  const refs = new SensitiveRefStore(dir)
  const folder = join(dir, 'plan', 'step')
  mkdirSync(folder, { recursive: true })
  const target = join(folder, 'demo.txt')
  writeFileSync(target, 'demo')
  refs.registerCreationDir(folder, ['sample-source'], 'run', { sensitive: false })
  refs.registerCreationFile(folder, { sourceIds: ['sample-source'], absPath: target, relativePath: 'demo.txt' })
  assert.deepEqual(refs.creationSources(target), ['sample-source'])
  refs.markErased(['sample-source'])
  assert.throws(() => refs.creationSources(target), /撤回/)
  const pending = join(dir, '.kin-sensitive', 'next', 'step')
  refs.registerCreationDir(pending, ['pending-source'], 'run', { begin: true, location: { root: dir, planId: 'next', stepId: 'step' } })
  assert.throws(() => refs.creationSources(join(pending, 'work.txt')))
  assert.deepEqual(refs.creationSources(join(dir, 'public.txt')), [])
})

it('daily lane distinguishes stale evidence, conflicts and validation from outages', async () => {
  const checks = await import(pathToFileURL(join(outDir, 'health/checks.js')).href)
  for (const [reason, hint] of [['evidence-not-current', '归档'], ['Conflict', '冲突'], ['ValidationError', '校验'], ['NetworkError', '网络']]) {
    const host = {
      config: { dataDir: tempRoot }, model: { last: {} },
      heartbeat: { frozen: true, beats: { daily: { failures: 3, reason } }, rounds: [] },
      mind: { run: async () => ({ attempts: [] }), call: async () => null }, ctx: { get: () => undefined },
    }
    const finding = (await checks.watch(host)).find(f => f.key === 'lane:daily')
    assert.ok(finding.todo.includes(hint))
    assert.equal(finding.todo.includes('模型'), hint === '网络')
  }
})

it('daily keeps its failure through review, retries on cadence and resolves the persisted finding on success', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const interval = 15 * 60_000
  let attempts = 0
  const mind = {
    memoryWorker: { pid: 1, ends: [] },
    call: async action => action === 'review-due' ? { daily: true } : null,
    async run(action) {
      if (action === 'lifecycle-status') return { digests: {} }
      assert.equal(action, 'daily')
      attempts++
      if (attempts <= 66) throw new mindMod.MindError('daily', { code: 'conflict' })
      if (attempts === 67) return { state: 'needs-review', error: 'Conflict', code: 'evidence-not-current' }
      return { state: 'complete' }
    },
  }
  const hb = new heartbeatMod.Heartbeat(mind, () => false, () => {}, 1)
  const routes = new Map()
  let saved
  healthMod.health({
    ctx: { logger: () => ({ info() {}, warn() {} }), effect() {}, get() {} },
    config: { dataDir: tempRoot }, model: { last: {} }, mind, heartbeat: hb,
    ready: new Promise(() => {}), timeline: { list: () => [] }, replying: () => false,
    load: (_, empty) => empty, save: (_, state) => { saved = structuredClone(state) },
    route: (path, handlers) => routes.set(path, handlers),
  })
  const check = routes.get('/api/kin/health/check').POST
  const minute = async () => { hb.minute(); await new Promise(resolve => setImmediate(resolve)) }
  try {
    await minute()
    t.mock.timers.tick(interval - 1)
    await minute()
    assert.equal(attempts, 1)
    t.mock.timers.tick(1)
    await minute()
    assert.equal(attempts, 2)
    for (let i = 2; i < 67; i++) {
      t.mock.timers.tick(interval)
      await minute()
    }
    assert.equal(attempts, 67)
    await check()
    const finding = saved.problems['lane:daily']
    assert.match(finding.title, /67/)
    assert.match(finding.todo, /归档/)
    assert.equal(finding.detail, 'evidence-not-current')
    t.mock.timers.tick(interval)
    await minute()
    assert.equal(attempts, 68)
    assert.equal(hb.beats.daily.state, 'complete')
    assert.ok(hb.beats.daily.done)
    assert.equal(hb.beats.daily.failures ?? 0, 0)
    await check()
    assert.equal(saved.problems['lane:daily'], undefined)
    assert.ok(saved.resolved.some(item => item.title === finding.title && item.since === finding.since))
  } finally { hb.close() }
})
