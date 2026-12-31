import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  ToolCallId, createAssistantMessage, createToolResultMessage, createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestSession as makeSession } from './helpers/session.mjs'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(realpathSync(tmpdir()), '.test-wave2-'))
const outDir = join(tempRoot, 'dist')
symlinkSync(join(kinRoot, 'node_modules'), join(tempRoot, 'node_modules'), 'junction')

let bridgeMod
let calendarMod
let createMod
let exploreMod
let heartbeatMod
let helpersMod
let indexMod
let logMod
let modelBudgetMod
let modelHistoryMod
let modelOutputMod
let modelsMod
let permissionMod
let presetMod
let replyOutputMod
let stewardPresetMod
let stewardWorkMod
let talkIndexMod
let talkPresetMod
let toolArgsMod

let SensitiveRefStore
before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/sensitive-refs.ts'),
      join(kinRoot, 'src/bridge.ts'),
      join(kinRoot, 'src/calendar.ts'),
      join(kinRoot, 'src/steward/create.ts'),
      join(kinRoot, 'src/steward/explore.ts'),
      join(kinRoot, 'src/heartbeat.ts'),
      join(kinRoot, 'src/steward/helpers.ts'),
      join(kinRoot, 'src/index.ts'),
      join(kinRoot, 'src/log.ts'),
      join(kinRoot, 'src/model-budget.ts'),
      join(kinRoot, 'src/model-history.ts'),
      join(kinRoot, 'src/model-output.ts'),
      join(kinRoot, 'src/models.ts'),
      join(kinRoot, 'src/steward/permission.ts'),
      join(kinRoot, 'src/preset.ts'),
      join(kinRoot, 'src/reply-output.ts'),
      join(kinRoot, 'src/steward/preset.ts'),
      join(kinRoot, 'src/steward/work.ts'),
      join(kinRoot, 'src/talk/index.ts'),
      join(kinRoot, 'src/talk/preset.ts'),
      join(kinRoot, 'src/tool-arguments.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  ;({ SensitiveRefStore } = await import(pathToFileURL(join(outDir, 'sensitive-refs.js')).href))
  bridgeMod = await import(pathToFileURL(join(outDir, 'bridge.js')).href)
  calendarMod = await import(pathToFileURL(join(outDir, 'calendar.js')).href)
  createMod = await import(pathToFileURL(join(outDir, 'steward/create.js')).href)
  exploreMod = await import(pathToFileURL(join(outDir, 'steward/explore.js')).href)
  heartbeatMod = await import(pathToFileURL(join(outDir, 'heartbeat.js')).href)
  helpersMod = await import(pathToFileURL(join(outDir, 'steward/helpers.js')).href)
  indexMod = await import(pathToFileURL(join(outDir, 'index.js')).href)
  logMod = await import(pathToFileURL(join(outDir, 'log.js')).href)
  modelBudgetMod = await import(pathToFileURL(join(outDir, 'model-budget.js')).href)
  modelHistoryMod = await import(pathToFileURL(join(outDir, 'model-history.js')).href)
  modelOutputMod = await import(pathToFileURL(join(outDir, 'model-output.js')).href)
  modelsMod = await import(pathToFileURL(join(outDir, 'models.js')).href)
  permissionMod = await import(pathToFileURL(join(outDir, 'steward/permission.js')).href)
  presetMod = await import(pathToFileURL(join(outDir, 'preset.js')).href)
  replyOutputMod = await import(pathToFileURL(join(outDir, 'reply-output.js')).href)
  stewardPresetMod = await import(pathToFileURL(join(outDir, 'steward/preset.js')).href)
  stewardWorkMod = await import(pathToFileURL(join(outDir, 'steward/work.js')).href)
  talkIndexMod = await import(pathToFileURL(join(outDir, 'talk/index.js')).href)
  talkPresetMod = await import(pathToFileURL(join(outDir, 'talk/preset.js')).href)
  toolArgsMod = await import(pathToFileURL(join(outDir, 'tool-arguments.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('Wave 2.1: model routing, output, relay prefixes, Ajv cache & bridge security', () => {
  it('does not cool down routes on caller abort, always emits aborted finish, and never flags backup routes behind primary', async () => {
    let resolveCount = 0
    let failPrimary = false
    const ctx = {
      llm: {
        async resolveModelInfo(_p, model) {
          resolveCount++
          if (resolveCount === 1) throw new Error('transient catalog error')
          return { provider: 'p', id: model, name: model, reasoning: { efforts: [{ id: 'low' }] } }
        },
        async *stream(options) {
          if (options.model === 'primary' && failPrimary) {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NET', message: 'down' } } }
            return
          }
          if (options.model === 'backup') {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'NET', message: 'backup down' } } }
            return
          }
          yield { type: 'text-delta', index: 0, text: 'hello' }
          if (options.signal?.aborted) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'cancelled' } } }
            return
          }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    }
    const routes = [
      { provider: 'p1', model: 'primary' },
      { provider: 'p2', model: 'backup' },
    ]
    const model = new modelsMod.KinModel(ctx, () => routes)

    // Pre-aborted call emits an explicit aborted finish chunk and leaves last/cooling untouched.
    const ac = new AbortController()
    ac.abort()
    const abortedChunks = []
    for await (const chunk of model.stream({ provider: 'kin', model: 'task', messages: [], signal: ac.signal })) {
      abortedChunks.push(chunk)
    }
    assert.equal(abortedChunks.at(-1)?.type, 'finish')
    assert.equal(abortedChunks.at(-1)?.reason.kind, 'aborted')
    assert.equal(model.last.task, undefined, 'abort must not record a route failure')

    // Put backup into cooling by failing both routes once, then recover primary.
    failPrimary = true
    for await (const _c of model.stream({ provider: 'kin', model: 'task', messages: [] })) { /* drain */ }
    assert.equal(model.last.task.answered, null)

    failPrimary = false
    for await (const _c of model.stream({ provider: 'kin', model: 'task', messages: [] })) { /* drain */ }
    assert.equal(model.last.task.answered.model, 'primary')
    assert.deepEqual(model.last.task.failed, [], 'healthy primary must NOT report cooled backup route as earlier failure')

    // Rejected effortOf() is not permanently memoized: second chat call retries resolveModelInfo and resolves 'low'.
    let seenEffort
    const effortCtx = {
      llm: {
        async resolveModelInfo() {
          resolveCount++
          if (resolveCount <= 2) throw new Error('temporary failure')
          return { provider: 'p1', id: 'primary', name: 'primary', reasoning: { efforts: [{ id: 'low' }] } }
        },
        async *stream(options) {
          seenEffort = options.reasoningEffort
          yield { type: 'text-delta', index: 0, text: 'ok' }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    }
    resolveCount = 1
    const effortModel = new modelsMod.KinModel(effortCtx, () => [{ provider: 'p1', model: 'primary' }])
    for await (const _c of effortModel.stream({ provider: 'kin', model: 'chat', messages: [] })) { /* drain */ }
    assert.equal(seenEffort, undefined)
    for await (const _c of effortModel.stream({ provider: 'kin', model: 'chat', messages: [] })) { /* drain */ }
    assert.equal(seenEffort, 'low', 'effortOf() must retry after transient resolveModelInfo rejection')
  })

  it('matches prefixed relay names for Claude, Gemini, and third-party DeepSeek routes', () => {
    const foreignToolMsgs = [
      createAssistantMessage({
        content: [{ type: 'tool-call', id: ToolCallId('call_with_bad_id!'), name: 'read_doc', arguments: '{}' }],
        source: { provider: 'openai', model: 'gpt-5' },
      }),
      createToolResultMessage({ callId: ToolCallId('call_with_bad_id!'), isError: false, content: [{ type: 'text', text: 'ok' }] }),
    ]

    // Prefixed Claude relay remaps non-Anthropic tool IDs.
    const claudeReq = modelHistoryMod.modelRequest(
      { provider: 'openrouter', model: 'anthropic/claude-sonnet-4-5', messages: foreignToolMsgs },
      { provider: 'openrouter', model: 'anthropic/claude-sonnet-4-5' },
    )
    assert.match(claudeReq.messages[0].content[0].id, /^toolu_/)

    // Prefixed Gemini relay lifts null out of anyOf unions.
    const geminiReq = modelHistoryMod.modelRequest(
      {
        provider: 'openrouter',
        model: 'google/gemini-2.5-pro',
        messages: [],
        tools: [{ name: 't', description: '', parameters: { type: 'object', properties: { x: { anyOf: [{ type: 'string' }, { type: 'null' }] } } } }],
      },
      { provider: 'openrouter', model: 'google/gemini-2.5-pro' },
    )
    assert.equal(geminiReq.tools[0].parameters.properties.x.nullable, true)

    // Third-party relay serving DeepSeek still projects completed foreign tool exchanges.
    const dsRelayReq = modelHistoryMod.modelRequest(
      { provider: 'openrouter', model: 'deepseek/deepseek-r1', messages: foreignToolMsgs },
      { provider: 'openrouter', model: 'deepseek/deepseek-r1' },
    )
    assert.match(JSON.stringify(dsRelayReq.messages), /Historical tool execution record/)

    // Gemini projects foreign and unsigned (protectOutput-stripped) completed tool calls so Google never rejects missing thought_signature.
    const unsignedSensitiveMsgs = [
      createAssistantMessage({
        content: [
          { type: 'reasoning', text: 'internal private reasoning' },
          { type: 'tool-call', id: ToolCallId('call_unsigned_1'), name: 'kin_wechat_thread', arguments: '{}' },
        ],
        source: { provider: 'kin', model: 'chat' },
      }),
      createToolResultMessage({ callId: ToolCallId('call_unsigned_1'), isError: true, content: [{ type: 'text', text: 'tool error' }] }),
    ]
    const geminiUnsigned = modelHistoryMod.modelRequest(
      { provider: 'kin-gemini-backup', model: 'gemini-4-neon', messages: unsignedSensitiveMsgs },
      { provider: 'kin-gemini-backup', model: 'gemini-4-neon' },
    )
    assert.match(JSON.stringify(geminiUnsigned.messages), /Historical tool execution record/)
    assert.doesNotMatch(JSON.stringify(geminiUnsigned.messages), /internal private reasoning/)

    // Claude with thinking enabled also projects unsigned (protectOutput-stripped) tool-call turns without disturbing signed foreign relays.
    const claudeUnsigned = modelHistoryMod.modelRequest(
      { provider: 'kin-tree-claude', model: 'claude-opus-5-5', messages: unsignedSensitiveMsgs, reasoningEffort: 'medium' },
      { provider: 'kin-tree-claude', model: 'claude-opus-5-5' },
    )
    assert.match(JSON.stringify(claudeUnsigned.messages), /Historical tool execution record/)
    assert.doesNotMatch(JSON.stringify(claudeUnsigned.messages), /internal private reasoning/)
  })

  it('keeps task-lane prose starting with 💭 lacking double newline while keeping chat-lane strict', async () => {
    const line = '💭 今天突然想到一个新点子'
    assert.equal(modelOutputMod.answerText(line), '', 'chat-lane default still strips unclosed 💭')
    assert.equal(modelOutputMod.answerText(line, { keepUnclosedThought: true }), line, 'task-lane preserves prose starting with 💭')
    assert.equal(
      modelOutputMod.answerText('💭 hidden reasoning\n\nvisible answer', { keepUnclosedThought: true }),
      'visible answer',
      'task-lane still strips explicit 💭 ...\\n\\n relay envelope',
    )
    assert.equal(
      modelOutputMod.answerText('🧠\nunfinished reasoning', { keepUnclosedThought: true }),
      '',
      'unfinished 🧠 envelope stays hidden even on task lane',
    )

    async function* streamProse() {
      yield { type: 'text-delta', index: 0, text: '💭 今天' }
      yield { type: 'text-delta', index: 0, text: '突然想到' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '💭 今天突然想到' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const chunks = []
    for await (const chunk of modelOutputMod.modelOutput(streamProse(), { keepUnclosedThought: true })) chunks.push(chunk)
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '💭 今天突然想到')
    assert.equal(chunks.find((c) => c.type === 'block-end').block.text, '💭 今天突然想到')
  })

  it('caches compiled Ajv validators per schema with strict: false', () => {
    const schema = {
      type: 'object',
      properties: { text: { type: 'string', example: 'non-strict-keyword-ok' } },
      required: ['text'],
    }
    const fn1 = toolArgsMod.compileToolSchema(schema)
    const fn2 = toolArgsMod.compileToolSchema(schema)
    const fn3 = toolArgsMod.compileToolSchema(structuredClone(schema))
    assert.equal(fn1, fn2, 'same schema object reuses cached compiled validator')
    assert.equal(fn1, fn3, 'equal cloned schema reuses cached compiled validator')
  })

  it('writeModelFile enforces 0o600 on existing kin-bridge.env and bridge rejects streams without finish', async () => {
    const dir = mkdtempSync(join(tempRoot, 'bridge-perm-'))
    const envPath = join(dir, 'credentials', 'kin-bridge.env')
    mkdirSync(join(dir, 'credentials'), { recursive: true, mode: 0o755 })
    writeFileSync(envPath, 'OLD=1\n', { mode: 0o644 })
    bridgeMod.writeModelFile(join(dir, 'model-config.json'), 'http://127.0.0.1:1/v1', 'secret-test-key')
    assert.equal(statSync(envPath).mode & 0o777, 0o600)

    // Stream that exits silently without finish chunk must return 502, never 200 empty content.
    const bridge = bridgeMod.startBridge({ llm: { async *stream() { /* returns without finish */ } } }, () => {})
    try {
      const url = await bridge.url
      const res = await fetch(`${url}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': bridge.key },
        body: JSON.stringify({ model: 'task', messages: [{ role: 'user', content: 'hi' }] }),
      })
      assert.equal(res.status, 502)
    } finally {
      bridge.close()
    }
  })
})

describe('Wave 2.2: reply-output abort safety, heartbeat daily backoff & nudge debounce', () => {
  it('replyOutput never persists phantom private_note when aborted before save', async () => {
    const ac = new AbortController()
    let saved = 0
    const payload = JSON.stringify({ private_note: 'should never save', action: 'send', bubbles: [{ text: 'hi' }] })
    async function* stream() {
      yield { type: 'text-delta', index: 0, text: payload }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: payload } }
      ac.abort()
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    await assert.rejects(async () => {
      for await (const _c of replyOutputMod.replyOutput(stream(), {
        signal: ac.signal,
        async save() { saved++ },
        accepted() {},
      })) { /* drain */ }
    }, (err) => err.code === 'ABORTED')
    assert.equal(saved, 0, 'aborted turn must not persist private_note')
  })

  it('heartbeat respects dailyRetryAt and APPRAISAL_WAITS instead of thrashing daily every 60s, and debounces nudge()', async () => {
    let dailyRuns = 0
    let dailyResult = { state: 'waiting', reason: 'need-personality-proposal' }
    let reviewCalls = 0
    const mind = {
      async call(action) {
        if (action === 'review-due') return { state: 'idle', action: false, daily: true }
        return {}
      },
      async run(action) {
        if (action === 'daily') {
          dailyRuns++
          return dailyResult
        }
        if (action === 'review') {
          reviewCalls++
          return { state: 'complete', result: { already_integrated: false } }
        }
        return { state: 'complete' }
      },
      keepWorker() {},
      restWorker() {},
    }
    const hb = new heartbeatMod.Heartbeat(mind, () => false, () => {}, 1)
    try {
      // First review-due sees daily:true -> runs daily once -> returns APPRAISAL_WAITS reason.
      await hb.review()
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(dailyRuns, 1)

      // Subsequent review-due still says daily:true -> MUST stay suppressed while awaiting new appraisal!
      await hb.review()
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(dailyRuns, 1, 'APPRAISAL_WAITS must suppress repeated daily runs until a new appraisal integrates')

      // Test non-appraisal wait backoff: simulate daily returning a generic wait reason.
      hb.dailyWaitingForAppraisal = false
      dailyResult = { state: 'waiting', reason: 'too-soon' }
      await hb.review()
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(dailyRuns, 2)
      await hb.review()
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(dailyRuns, 2, 'dailyRetryAt backoff must not be defeated by review-due')

      // Test nudge() debouncing: multiple rapid nudges collapse into one review call after quiet window.
      let reviewDueCount = 0
      const nudgeHb = new heartbeatMod.Heartbeat({
        async call(action) { if (action === 'review-due') reviewDueCount++; return { state: 'idle', action: false } },
        async run() { return { state: 'complete' } },
        keepWorker() {},
        restWorker() {},
      }, () => false, () => {}, 1)
      await nudgeHb.start()
      const baseline = reviewDueCount
      nudgeHb.nudge(40)
      nudgeHb.nudge(40)
      nudgeHb.nudge(40)
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(reviewDueCount, baseline, 'debounced nudge should not fire immediately')
      await new Promise((r) => setTimeout(r, 60))
      assert.equal(reviewDueCount, baseline + 1, 'rapid nudges should coalesce into a single review check')
      nudgeHb.close()
    } finally {
      hb.close()
    }
  })
})

describe('Wave 2.3: calendar freeze/thaw, RRULE, range validation, cache & pruning', () => {
  it('handles single-line RRULE, INTERVAL=0, and positional BYDAY without crashing or infinite looping', () => {
    assert.deepEqual(
      calendarMod.repeatOf({ kind: 'rrule', rrule: 'RRULE:FREQ=DAILY;INTERVAL=2' }),
      { words: '每 2 天', days: 2 },
    )
    assert.deepEqual(
      calendarMod.repeatOf({ kind: 'rrule', rrule: 'RRULE:FREQ=DAILY;INTERVAL=0' }),
      { words: '重复' },
    )
    assert.deepEqual(
      calendarMod.repeatOf({ kind: 'rrule', rrule: 'DTSTART:20260101T090000\nRRULE:FREQ=WEEKLY;BYDAY=1MO' }),
      { words: '重复' },
    )
  })

  it('expires past-due one-shots on thaw, validates GET ranges (400), preserves toggleDaily on error, and retries all-failed applyChanges', async () => {
    const dir = mkdtempSync(join(tempRoot, 'cal-wave2-'))
    const schedules = new Map()
    const routes = new Map()
    let failNextCreate = false
    let nextId = 1
    let frozen = true
    const pastIso = new Date(Date.now() - 3600_000).toISOString()
    const futureIso = new Date(Date.now() + 3600_000).toISOString()

    // Seed an expired paused reminder, a future missing-from-catalog reminder, and a 120-day-old completed daily plan.
    const localDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const oldDay = localDay(new Date(Date.now() - 120 * 24 * 3600_000))
    const today = localDay(new Date(Date.now() + 120_000))
    schedules.set('sched-expired', {
      id: 'sched-expired', kind: 'at', status: 'paused', title: 'expired reminder',
      scheduledAt: pastIso, involvedSessionIds: ['s-own'], target: { kind: 'session', sessionId: 's-own' },
    })
    writeFileSync(join(dir, 'calendar.json'), JSON.stringify({
      marks: [],
      routines: [],
      daily: [
        { id: 'old-done', day: oldDay, text: 'aged completed item', done: true, by: 'kin', at: pastIso },
        { id: 'keep-open', day: today, time: '23:59', text: 'future daily', done: true, by: 'kin', at: pastIso },
      ],
      reminders: [
        { id: 'rem-exp', at: pastIso, fireAt: pastIso, text: 'missed during freeze', target: 'own', recipient: 'own', scheduleId: 'sched-expired', by: 'kin', createdAt: pastIso },
        { id: 'rem-orphan', at: futureIso, fireAt: futureIso, text: 'missing catalog task', target: 'own', recipient: 'own', scheduleId: 'sched-gone', by: 'kin', createdAt: pastIso },
      ],
      appliedEvents: [],
    }))

    const scheduleSvc = {
      async catalog() { return [...schedules.values()] },
      async create(spec) {
        if (failNextCreate) throw new Error('scheduler unavailable')
        const id = 'sched-' + nextId++
        const task = { id, kind: spec.timing.kind, status: 'active', title: spec.title, scheduledAt: spec.timing.at ?? futureIso, involvedSessionIds: [spec.target.sessionId], target: spec.target }
        schedules.set(id, task)
        return task
      },
      async edit(req) {
        if (req.action === 'delete') { schedules.delete(req.id); return }
        const task = schedules.get(req.id)
        if (!task) throw new Error('not found')
        if (req.patch.active && Date.parse(task.scheduledAt) <= Date.now()) {
          throw Object.assign(new Error('scheduled time is in the past'), { code: 'not_future' })
        }
        task.status = req.patch.active ? 'active' : 'paused'
      },
    }

    let providedCal
    const host = {
      ctx: {
        get: (k) => (k === 'schedule' ? scheduleSvc : undefined),
        provide: (_k, v) => { providedCal = v },
      },
      mind: {
        async call(action) {
          if (action === 'read') return { state: { desires: [], concerns: [] }, memory: {} }
          if (action === 'letters' || action === 'anniversaries') return { items: [] }
          if (action === 'autonomous-plans') return { plans: [] }
          return {}
        },
      },
      heartbeat: { get frozen() { return frozen }, nudge() {} },
      conversations: () => ({ own: { sessionId: 's-own', channel: 'own' } }),
      conversation: async () => ({ sessionId: 's-own', channel: 'own' }),
      route: (path, handlers) => routes.set(path, handlers),
      body: async (req) => req.json(),
      load: (name, empty) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : empty),
      save: (name, val) => writeFileSync(join(dir, name), JSON.stringify(val)),
      log: () => {},
    }
    calendarMod.calendar(host)

    // Thaw -> past-due paused one-shot is deleted & unmarked instead of sticking "已暂停".
    frozen = false
    await providedCal.rest()
    assert.equal(schedules.has('sched-expired'), false, 'past-due paused schedule should be deleted on thaw')

    // Gather shows expired reminder as ended (NOT "已暂停"), and shows future missing-catalog reminder clearly.
    const items = await providedCal.items(new Date(Date.now() - 2 * 3600_000), new Date(Date.now() + 2 * 3600_000))
    const expItem = items.find((i) => i.reminderId === 'rem-exp')
    assert.ok(expItem)
    assert.notEqual(expItem.note, '已暂停')
    assert.equal(expItem.done, true)
    const orphanItem = items.find((i) => i.reminderId === 'rem-orphan')
    assert.ok(orphanItem, 'future reminder missing from DSH catalog must not silently disappear')
    assert.equal(orphanItem.note, '提醒任务已失效')

    // Auto-pruned aged completed item once keep() ran.
    const savedBook = JSON.parse(readFileSync(join(dir, 'calendar.json'), 'utf8'))
    assert.ok(!savedBook.daily.some((d) => d.id === 'old-done'), '120-day-old completed daily plan should be pruned')

    // GET /api/kin/calendar rejects NaN or excessive range with 400.
    const getHandler = routes.get('/api/kin/calendar').GET
    await assert.rejects(
      () => getHandler(new Request('http://localhost/api/kin/calendar?from=bad&to=bad')),
      (err) => err.status === 400,
    )
    await assert.rejects(
      () => getHandler(new Request('http://localhost/api/kin/calendar?from=2020-01-01T00:00:00Z&to=2030-01-01T00:00:00Z')),
      (err) => err.status === 400,
    )

    // toggleDaily does NOT mutate entry.done when armDailySchedule throws.
    failNextCreate = true
    await assert.rejects(() => providedCal.toggleDaily('keep-open', false))
    assert.equal(providedCal.daily(today).find((d) => d.id === 'keep-open').done, true, 'failed armDailySchedule must leave entry.done intact')
    failNextCreate = false

    // applyChanges does NOT burn eventId when all items fail.
    const r1 = await providedCal.applyChanges('evt-fail-all', [{ kind: 'mark', action: 'add', from_day: 'invalid-date', text: 'x' }])
    assert.equal(r1.applied, 0)
    assert.equal(r1.errors.length, 1)
    const r2 = await providedCal.applyChanges('evt-fail-all', [{ kind: 'mark', action: 'add', from_day: today, text: 'valid retry' }])
    assert.equal(r2.applied, 1, 'eventId must remain retryable when all changes failed on first attempt')
  })
})

describe('Wave 2.4: steward work, preset, explore, helpers, create, permission & talk', () => {
  it('steward/work persists scratch dir under <dataDir>/works, routes teammate approvals, clears asking on settle, and reconciles dead stop()', async () => {
    const dir = mkdtempSync(join(tempRoot, 'steward-work-'))
    const listeners = new Map()
    const agents = new Map()
    let flushed = 0
    const followups = []
    const mainSession = makeSession(SessionId('s-main'))
    agents.set('s-main', {
      session: mainSession,
      status: 'idle',
      followup: (msg) => followups.push(msg),
    })

    let nextWorkNum = 1
    let providedSteward
    const host = {
      ctx: {
        on: (event, fn) => {
          const list = listeners.get(event) ?? []
          list.push(fn)
          listeners.set(event, list)
          return () => {}
        },
        effect: () => () => {},
        provide: (_k, v) => { providedSteward = v },
        get: (k) => {
          if (k === 'sessionController') return {
            create: async ({ cwd }) => {
              const id = `s-work-${nextWorkNum++}`
              const s = makeSession(SessionId(id))
              agents.set(id, {
                session: s, status: 'running', cwd,
                followup() {}, send() {}, cancel() {}, model: { select() {} },
              })
              return { sessionId: id }
            },
            rename: async () => {},
            resolveAgent: async (id) => ({ agent: agents.get(id) }),
          }
          if (k === 'agents') return agents
          if (k === 'sessions') return { flush: async () => { flushed++ } }
          return undefined
        },
      },
      config: { dataDir: dir, pace: 1 },
      mind: { call: async () => ({}) },
      ready: Promise.resolve(),
      route: () => {},
      body: async (r) => r.json(),
      file: (name) => join(dir, name),
      load: (name, empty) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : empty),
      save: (name, val) => writeFileSync(join(dir, name), JSON.stringify(val)),
      log: () => {},
      ms: () => 25, // fast grace window for test
    }
    stewardWorkMod.work(host, () => {})

    // Background scratch task creates workspace under <dataDir>/works/<uuid>, NOT /tmp/kin-bg.
    const item = await providedSteward.background({ session: 's-main', label: 'research', task: 'check facts' })
    assert.ok(item.folder.startsWith(join(dir, 'works')), 'scratch workspace must live under <dataDir>/works')
    writeFileSync(join(item.folder, 'notes.md'), 'hello output')

    // Simulate a descendant teammate session emitting approval/asked, routed to lead Work item!
    const teammateSession = makeSession(SessionId('s-teammate-1'), undefined, {
      version: 4, id: SessionId('s-teammate-1'), createdAt: Date.now(), cwd: item.folder, parentSession: SessionId(item.id), isSeeded: false,
    })
    teammateSession.append('approval/asked', { id: 'appr-team-1234', toolName: 'bash', reason: 'run script' })
    for (const fn of listeners.get('session/event') ?? []) {
      fn(teammateSession, teammateSession.eventAt(0))
    }
    await new Promise((r) => setTimeout(r, 60))
    assert.ok(followups.some((m) => m.content[0].text.includes('appr-tea')), 'descendant teammate approval must be routed to lead work notice')
    assert.ok(flushed >= 1, 'tellHer must flush session')

    // Stop an already-idle/dead work item -> reconciles cleanly to 'stopped' and preserves scratch folder for kin_work_tell!
    agents.get(item.id).status = 'idle'
    providedSteward.stop(item.id)
    const stopped = providedSteward.list().find((w) => w.id === item.id)
    assert.equal(stopped.state, 'stopped', 'stop() on idle/dead worker must reconcile state immediately')
    assert.ok(existsSync(item.folder), 'scratch folder must remain intact after settle for kin_work_tell')
    await providedSteward.tell(item.id, 'continue with part 2')
    assert.equal(providedSteward.list().find((w) => w.id === item.id).state, 'running')
  })

  it('steward/preset avoids concluding turn prematurely when parallel handoff calls exist', () => {
    const s1 = makeSession(SessionId('s-single'))
    s1.append('step/start', { turn: 1, step: 1 })
    s1.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({
        content: [
          { type: 'text', text: '我先去查一下' },
          { type: 'tool-call', id: ToolCallId('c1'), name: 'kin_background', arguments: '{}' },
        ],
        source: { provider: 'kin', model: 'chat' },
      }),
    }, { surfaceOp: 'append' })
    assert.equal(stewardPresetMod.spokeOnlyAsyncHandoff({ session: s1 }), true)

    const s2 = makeSession(SessionId('s-parallel'))
    s2.append('step/start', { turn: 1, step: 1 })
    s2.append('assistant/message', {
      turn: 1, step: 1,
      message: createAssistantMessage({
        content: [
          { type: 'text', text: '我交出去两个活' },
          { type: 'tool-call', id: ToolCallId('c1'), name: 'kin_background', arguments: '{}' },
          { type: 'tool-call', id: ToolCallId('c2'), name: 'kin_delegate', arguments: '{}' },
        ],
        source: { provider: 'kin', model: 'chat' },
      }),
    }, { surfaceOp: 'append' })
    assert.equal(stewardPresetMod.spokeOnlyAsyncHandoff({ session: s2 }), false, 'multiple parallel calls must not concludeTurn prematurely')
  })

  it('steward/explore clamps budget across clock jumps/sleep and steward/helpers collects grandchild web_fetch receipts', async () => {
    assert.equal(exploreMod.computeExploreBudgetSeconds(100_000, 90_000), 1200, 'backward clock jump clamps to max budget')
    assert.equal(exploreMod.computeExploreBudgetSeconds(100_000, 100_000 + 1300_000), 0, 'sleep past budget returns 0')
    assert.equal(exploreMod.computeExploreBudgetSeconds(100_000, 100_000 + 10_000), 1190)

    let toolResultHandler
    const agents = new Map()
    const ownSession = makeSession(SessionId('s-own'))
    const childSession = makeSession(SessionId('s-helper-1'), undefined, {
      version: 4, id: SessionId('s-helper-1'), createdAt: Date.now(), cwd: tempRoot, parentSession: SessionId('s-own'), isSeeded: false,
    })
    const grandSession = makeSession(SessionId('s-grand-1'), undefined, {
      version: 4, id: SessionId('s-grand-1'), createdAt: Date.now(), cwd: tempRoot, parentSession: SessionId('s-helper-1'), isSeeded: false,
    })
    agents.set('s-own', { session: ownSession })
    agents.set('s-helper-1', { session: childSession })
    agents.set('s-grand-1', { session: grandSession })

    let resolveRun
    const runHelper = helpersMod.helpers({
      ctx: {
        on: (ev, fn) => { if (ev === 'tools/result') toolResultHandler = fn },
        get: (k) => {
          if (k === 'sessionController') return { resolveAgent: async (id) => ({ agent: agents.get(id) }) }
          if (k === 'agents') return agents
          if (k === 'subagents') return {
            startActivation: async () => ({
              childId: 's-helper-1',
              dispose: async () => {},
              result: new Promise((r) => { resolveRun = r }),
            }),
          }
          return undefined
        },
      },
      conversation: async () => ({ sessionId: 's-own', channel: 'own' }),
    }, () => {})

    const pending = runHelper({ label: 'test', prompt: 'p', cwd: tempRoot, timeoutMs: 5000, signal: new AbortController().signal })
    await new Promise((r) => setTimeout(r, 15))
    // Grandchild executes web_fetch!
    toolResultHandler(
      { name: 'web_fetch', callId: 'wf-1', arguments: { url: 'https://example.test/doc' }, agent: { session: grandSession } },
      { isError: false, value: { url: 'https://example.test/doc', statusCode: 200 }, content: [{ type: 'text', text: 'doc body' }] },
    )
    resolveRun({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] })
    const res = await pending
    assert.equal(res.reads.length, 1, 'grandchild web_fetch receipt must be attributed to helper run')
    assert.equal(res.reads[0].url, 'https://example.test/doc')
  })

  it('steward/create defaults workspace under <dataDir>/KIN/creations, streams SHA-256 asynchronously, and steward/permission guards missing service', async () => {
    const ws = mkdtempSync(join(tempRoot, 'create-stream-'))
    writeFileSync(join(ws, 'out.txt'), 'synthetic creation artifact content')
    const asyncChecked = await createMod.inspectCreationOutputAsync(
      { summary: 'ok', artifacts: ['out.txt'], verification: [], remaining: [] },
      ws, 'run-1', {},
    )
    const syncChecked = createMod.inspectCreationOutput(
      { summary: 'ok', artifacts: ['out.txt'], verification: [], remaining: [] },
      ws, 'run-1', {},
    )
    assert.equal(asyncChecked.ok, true)
    assert.equal(syncChecked.ok, true)
    assert.equal(asyncChecked.result.artifacts[0].sha256, syncChecked.result.artifacts[0].sha256)

    // creating() falls back to <dataDir>/KIN/creations when creation_directory is unset (never CWD).
    const createDir = mkdtempSync(join(tempRoot, 'create-root-'))
    let creationRound
    let helperCwd = ''
    let planResultPayload
    createMod.creating({
      ctx: { effect: () => () => {} },
      config: { dataDir: createDir, pace: 1 },
      mind: {
        async call(action) {
          if (action === 'plan-claim') {
            return {
              state: 'claimed',
              run: { id: 'lease-1', fence: 1 },
              plan: { id: 'plan-1', goal: 'write a poem' },
              step: { id: 'step-1', goal: 'draft poem' },
              brief: {},
            }
          }
          return { state: 'ok' }
        },
        async run(action, args) {
          if (action === 'plan-result') {
            planResultPayload = args
            return { state: 'completed', result: { summary: 'done' } }
          }
          return { state: 'ok' }
        },
      },
      heartbeat: {
        every: (lane, fn) => { if (lane === 'creation') creationRound = fn },
        note: () => {},
        nudge: () => {},
      },
      load: () => ({}),
      log: () => {},
    }, async ({ cwd }) => {
      helperCwd = cwd
      writeFileSync(join(cwd, 'poem.md'), 'synthetic poem')
      return { state: 'complete', session: 's-helper-c', structured: { summary: 'done', artifacts: ['poem.md'], verification: [], remaining: [] }, reads: [] }
    })
    const out = await creationRound()
    assert.equal(out.state, 'complete')
    assert.ok(helperCwd.startsWith(join(createDir, 'KIN', 'creations')), 'default creation root must live under <dataDir>/KIN/creations')
    assert.ok(planResultPayload.result.artifacts[0].path.endsWith('/poem.md'))

    // permission() must NOT throw when permissionPresets service is absent.
    const permit = permissionMod.permission({
      ctx: { get: () => undefined },
      load: () => ({}),
      save: () => {},
      route: () => {},
      body: async (r) => r.json(),
    })
    assert.doesNotThrow(() => permit(makeSession(SessionId('s-perm')), 'workspace-write'))
  })

  it('talk/index re-reads projected state per due reply and talk/preset holds reply before merge & guards kin_note target', async () => {
    const dir = mkdtempSync(join(tempRoot, 'talk-wave2-'))
    const past = new Date(Date.now() - 60_000).toISOString()
    writeFileSync(join(dir, 'replies.json'), JSON.stringify([
      { inputId: 'in-1', sessionId: 's-1', text: 'msg 1', sourceId: 'src_1', desireId: 'd1', reason: 'busy', at: past, due: past },
      { inputId: 'in-2', sessionId: 's-1', text: 'msg 2', sourceId: 'src_2', desireId: 'd2', reason: 'busy', at: past, due: past },
    ]))

    let revision = 10
    const readArgs = []
    const expectedRevs = []
    const handlers = new Set()
    let repliesRound
    const host = {
      ready: Promise.resolve(),
      onForgot: fn => { handlers.add(fn); return () => handlers.delete(fn) },
      model: { erased: new Map() },
      sensitiveRefs: new SensitiveRefStore(dir),
      ctx: {
        provide: () => {},
        get: (k) => {
          if (k === 'sessionController') return { resolveAgent: async () => ({ agent: { session: makeSession(SessionId('s-1')), followup() {} } }) }
          if (k === 'sessions') return { flush: async () => {} }
          return undefined
        },
      },
      mind: {
        async call(action, args) {
          if (action === 'read') {
            readArgs.push(args)
            return { state: { agent_version: 'v1', revision, desires: [{ id: 'd1', status: 'wanted' }, { id: 'd2', status: 'wanted' }] } }
          }
          if (action === 'chat-tool' && args.name === 'manage_desire') {
            expectedRevs.push(args.arguments.request.expected_revision)
            assert.equal(args.arguments.request.expected_revision, revision, 'must use fresh revision per due reply')
            revision++
            return { isError: false, content: [] }
          }
          return {}
        },
      },
      heartbeat: { every: (lane, fn) => { if (lane === 'replies') repliesRound = fn } },
      load: (name, empty) => (existsSync(join(dir, name)) ? JSON.parse(readFileSync(join(dir, name), 'utf8')) : empty),
      save: (name, val) => writeFileSync(join(dir, name), JSON.stringify(val)),
      persona: () => '',
      savePersona: async () => {},
      route: () => {},
      body: async (r) => r.json(),
      log: () => {},
      ms: (d) => d,
    }
    talkIndexMod.talk(host)
    const outcome = await repliesRound()
    assert.equal(outcome.state, 'complete')
    assert.deepEqual(expectedRevs, [10, 11], 'each due reply must fetch updated revision after previous settles')
    assert.ok(readArgs.every((a) => a?.projection === 'page'), 'due reply loop must use lightweight page projection')

    // talk/preset: kin_note works without crashing even when replyTargets has no entry for session,
    // and kin_reply(later) still persists hold() even if merging an earlier input fails.
    const tools = new Map()
    const held = []
    let savedNote = null
    const s = makeSession(SessionId('s-talk'))
    s.append('turn/start', { turn: 1 })
    s.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] }), { surfaceOp: 'append' })
    s.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] }), { surfaceOp: 'append' })
    await talkPresetMod.apply({
      kin: {
        mind: {
          async call(action, args) {
            if (action === 'reply-choice' && args.action === 'defer') {
              return { source_id: 'src_2', desire_id: 'des_2', at: past, retry_at: past }
            }
            if (action === 'reply-choice' && args.action === 'merged') {
              throw new Error('transient merge failure')
            }
            if (action === 'private-note-save') {
              savedNote = args
              return { state: 'saved' }
            }
            return {}
          },
        },
        scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }),
        lastSources: new Map(),
        replyTargets: new Map(), // intentionally empty!
      },
      kinTalk: {
        tools: Promise.resolve([]),
        hold: (entry) => held.push(entry),
        readPersona: () => '',
        savePersona: async () => {},
      },
      tools: { register: (def) => tools.set(def.name, def) },
      logger: () => ({ warn() {} }),
      on: () => () => {},
    })

    await tools.get('kin_note').execute({ text: 'quiet note' }, { agent: { session: s }, callId: 'call_n1' })
    assert.ok(savedNote && savedNote.id.includes('call_n1'), 'kin_note must succeed without replyTargets entry')

    let concluded = false
    const replyRes = await tools.get('kin_reply').execute(
      { choice: 'later', reason: 'later', minutes: 10 },
      { agent: { session: s }, concludeTurn: () => { concluded = true } },
    )
    assert.match(replyRes, /晚点再回/)
    assert.equal(held.length, 1, 'deferred reply must be held even when merging earlier input fails')
    assert.equal(concluded, true)
  })
})

describe('Wave 2.5: preset serialization, host HTTP 400 / pre-validation & rotating kin.log', () => {
  it('preset serializes concurrent record() calls and avoids resetting hints twice on compaction/end replay', async () => {
    const listeners = new Map()
    const ingestCalls = []
    let recordedSeq = 0
    const s = makeSession(SessionId('s-preset-w2'))
    const msg1 = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] })
    s.append('turn/start', { turn: 1 })
    s.append('user/message', msg1, { surfaceOp: 'append' })

    const fakeCtx = {
      kin: {
        mind: {
          async call(action, args) {
            if (action === 'ingest') {
              ingestCalls.push(args.id)
              await new Promise((r) => setTimeout(r, 20))
              return { source_id: 'src_u1' }
            }
            if (action === 'memory-context') {
              return {
                feeling: { state: 'calm' },
                dimensions: {},
                recent_dialogue: [],
                memories: [],
                standing: [],
              }
            }
            return {}
          },
        },
        persona: () => 'persona',
        nameOf: () => '小光',
        dimensions: () => ({}),
        channelOf: () => 'app',
        scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:owner', conversation_key: 'app' }),
        recorded: () => recordedSeq,
        markRecorded: (_sid, seq) => { if (seq > recordedSeq) recordedSeq = seq },
        replying: () => {},
        nudge: () => {},
        timeline: { begin() {}, mark() {}, rest() {} },
        seen: () => 0,
        restsOf: () => new Set(),
        forget: async () => {},
        erased: new Map(),
        summaries: new Map(),
        replyTargets: new Map(),
        lastSources: new Map(),
      },
      promptVariables: { register: () => () => {} },
      systemPrompt: { section: () => () => {}, getSectionOrder: () => 100 },
      tools: { register: () => {} },
      effect: () => () => {},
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

    const agent = { session: s, model: { select() {} } }
    // Fire two concurrent idle notifications -> enqueueRecord must serialize so msg1 is ingested ONCE!
    for (const fn of listeners.get('agent/status') ?? []) fn({ agent, status: 'idle' })
    for (const fn of listeners.get('agent/status') ?? []) fn({ agent, status: 'idle' })
    await new Promise((r) => setTimeout(r, 80))
    assert.deepEqual(ingestCalls, [msg1.id], 'concurrent idle transitions must not double-ingest the same user message')

    // A rejected ingest must leave this same event available to the next idle turn.
    const msg2 = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'second' }] })
    s.append('user/message', msg2, { surfaceOp: 'append' })
    const original = fakeCtx.kin.mind.call
    const failed = Promise.withResolvers()
    fakeCtx.kin.mind.call = async () => { failed.resolve(); throw Error('temporary failure') }
    for (const fn of listeners.get('agent/status')) fn({ agent, status: 'idle' })
    await failed.promise
    await new Promise(resolve => setImmediate(resolve))
    fakeCtx.kin.mind.call = original
    const resumed = Promise.withResolvers()
    fakeCtx.kin.nudge = resumed.resolve
    for (const fn of listeners.get('agent/status')) fn({ agent, status: 'idle' })
    await resumed.promise
    assert.deepEqual(ingestCalls, [msg1.id, msg2.id])

    // Now test compaction/end single hint reset:
    const preStep = listeners.get('agent/pre-step')[0]
    const onEvent = listeners.get('session/event')[0]
    const runPreStep = async () => {
      const m = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })
      const dec = await preStep({ agent, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'continue', messages: [m] }))
      const ctxMsg = dec.messages.find((x) => x.source?.kind === 'kin-context')
      if (ctxMsg) {
        s.append('user/message', ctxMsg, { surfaceOp: 'append' })
        onEvent(s, s.eventAt(Number(s.seq) - 1))
      }
      return ctxMsg
    }

    // Step 1 shows current conversation header and records shownHere.
    const ctx1 = await runPreStep()
    assert.ok(ctx1 && ctx1.content[0].text.includes('当前对话'))

    // Live compaction/end resets hints once.
    s.append('compaction/end', { compactionId: 'cmp_once', reason: 'auto' })
    onEvent(s, s.eventAt(Number(s.seq) - 1))

    // Post-compaction step 1 re-emits current conversation header and re-records shownHere.
    const ctx2 = await runPreStep()
    assert.ok(ctx2 && ctx2.content[0].text.includes('当前对话'), 'live compaction/end must reset hints once')

    // Now idle record() replays compaction/end ('cmp_once'): it must NOT reset hints a second time!
    for (const fn of listeners.get('agent/status') ?? []) fn({ agent, status: 'idle' })
    await new Promise((r) => setTimeout(r, 50))
    const ctx3 = await runPreStep()
    assert.equal(ctx3, undefined, 'replaying already-handled compaction/end in record() must not wipe post-compaction hints')
  })

  it('index.ts enforces 0o700 dataDir, kin.log, HTTP 400 on bad JSON, pre-validates revoke/correct without orphan ingest, and clears cooling on models POST', async () => {
    const dir = mkdtempSync(join(tempRoot, 'index-host-'))
    const dataDir = join(dir, 'home')
    const actionsLog = join(dir, 'actions.jsonl')
    const fakePy = join(dir, 'fake-python.mjs')
    writeFileSync(fakePy, `#!/usr/bin/env node
import { appendFileSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
const args = process.argv.slice(2)
if (args.includes('worker')) {
  setInterval(() => {}, 60000)
} else if (args.includes('serve')) {
  const rl = createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    if (!line.trim()) return
    const req = JSON.parse(line)
    appendFileSync(${JSON.stringify(actionsLog)}, JSON.stringify(req) + '\\n')
    let result = { ok: true }
    if (req.action === 'ensure-initialized') mkdirSync(${JSON.stringify(join(dataDir, 'db'))}, { recursive: true })
    else if (req.action === 'read') result = { state: { dimensions: {}, desires: [] }, memory: { settings: {} } }
    else if (req.action === 'traits') {
      const id = req.args?.identifier
      if (id === 'tr_missing') result = { trait: null }
      else if (id === 'tr_revoked') result = { trait: { id, status: 'revoked', revision: 2 } }
      else if (id === 'tr_stale') result = { trait: { id, status: 'active', revision: 5 } }
      else result = { trait: { id, status: 'active', revision: 1 } }
    } else if (req.action === 'chat-tool' && req.args?.name === 'read_memory') {
      result = req.args?.arguments?.record_id === 'mem_missing'
        ? { isError: true, content: [{ type: 'text', text: 'memory not found' }] }
        : { isError: false, content: [{ type: 'text', text: 'ok' }] }
    } else if (req.action === 'ingest') {
      result = { source_id: 'src_new' }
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
      llm: {
        registerAdapter: (_providers, model) => { adapter = model },
        stream: async function* () {},
      },
      connection: {
        fetch: {
          register: (def) => {
            routes.set(def.path, def)
            return () => routes.delete(def.path)
          },
        },
      },
      workspaceRegistry: { create: async () => ({ id: 'ws-1' }) },
    }

    const dispatch = async (path, method, rawBody) => {
      const handler = routes.get(path)
      assert.ok(handler, `route ${path} must exist`)
      const req = new Request(`http://127.0.0.1${path}`, {
        method,
        ...(rawBody !== undefined ? { body: typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody), headers: { 'content-type': 'application/json' } } : {}),
      })
      const res = await handler.fetch(req)
      return { status: res.status, json: await res.json() }
    }

    try {
      indexMod.apply(fakeCtx, { dataDir, python: fakePy, coreSource: dir, pace: 1 })
      // Wait for startup ready via a simple route call (or persona 400 check).
      assert.equal(statSync(dataDir).mode & 0o777, 0o700, 'dataDir must be created with 0o700')
      assert.ok(existsSync(join(dataDir, 'kin.log')), 'kin.log must be written on boot')
      assert.equal(statSync(join(dataDir, 'kin.log')).mode & 0o777, 0o600, 'kin.log must be 0o600')

      // Malformed JSON and non-object JSON -> HTTP 400 (never 500)
      const badJson = await dispatch('/api/kin/persona', 'POST', '{bad-json')
      assert.equal(badJson.status, 400, JSON.stringify(badJson.json))
      const arrayJson = await dispatch('/api/kin/persona', 'POST', '[]')
      assert.equal(arrayJson.status, 400)

      // Pre-validation on /api/kin/traits/revoke prevents orphan ingest calls!
      const revMissing = await dispatch('/api/kin/traits/revoke', 'POST', { id: 'tr_missing' })
      assert.equal(revMissing.status, 400)
      const revAlready = await dispatch('/api/kin/traits/revoke', 'POST', { id: 'tr_revoked' })
      assert.equal(revAlready.status, 200)
      assert.equal(revAlready.json.state, 'already-revoked')
      const revConflict = await dispatch('/api/kin/traits/revoke', 'POST', { id: 'tr_stale', revision: 1 })
      assert.equal(revConflict.status, 409)

      // Pre-validation on /api/kin/correct prevents orphan ingest calls!
      const corBadId = await dispatch('/api/kin/correct', 'POST', { id: 'bad_id', text: 'fix' })
      assert.equal(corBadId.status, 400)
      const corMissing = await dispatch('/api/kin/correct', 'POST', { id: 'mem_missing', text: 'fix' })
      assert.equal(corMissing.status, 400)

      const logged = readFileSync(actionsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      assert.equal(logged.filter((r) => r.action === 'ingest').length, 0, 'failed revoke/correct validations must NOT call ingest')

      // POST /api/kin/models clears route cooldowns immediately!
      adapter.cooling.set('p1/m1', { until: Date.now() + 60_000, reason: '429' })
      const modelsRes = await dispatch('/api/kin/models', 'POST', { lane: 'chat', routes: [{ provider: 'p1', model: 'm1' }] })
      assert.equal(modelsRes.status, 200)
      assert.equal(adapter.cooling.size, 0, 'POST /api/kin/models must clear model cooldowns')

      // GET /api/kin/settings exposes idle compaction thresholds dynamically from model-budget.ts
      const settingsRes = await dispatch('/api/kin/settings', 'GET')
      assert.equal(settingsRes.status, 200)
      assert.equal(settingsRes.json.models.budget.idleCompactAt, modelBudgetMod.IDLE_COMPACT_TOKENS)
      assert.equal(settingsRes.json.models.budget.idleCompactMs, modelBudgetMod.IDLE_COMPACT_MS)
    } finally {
      const errors = []
      for (const dispose of cleanups) {
        try { await dispose() } catch (error) { errors.push(error) }
      }
      if (errors.length) throw new AggregateError(errors, 'Host teardown failed')
    }
  })

  it('writes formatted lines with 0o600 permissions and rotates cleanly when exceeding maxBytes', () => {
    const dir = mkdtempSync(join(tempRoot, 'rot-log-'))
    const logPath = join(dir, 'kin.log')
    const logger = logMod.createRotatingLog(logPath, 200, 2)
    logger.write('INFO', 'first line payload '.repeat(3))
    logger.write('WARN', 'second line payload '.repeat(3))
    logger.write('ERROR', 'third line after rotation')

    assert.ok(existsSync(logPath), 'active kin.log must exist')
    assert.ok(existsSync(`${logPath}.1`), 'rotated kin.log.1 must exist')
    assert.equal(statSync(logPath).mode & 0o777, 0o600)
    assert.match(readFileSync(logPath, 'utf8'), /\[ERROR\] third line after rotation/)
    const rotated = readFileSync(`${logPath}.1`, 'utf8')
    assert.match(rotated, /\[INFO\] first line payload/)
    assert.match(rotated, /\[WARN\] second line payload/)

    // Trigger another rotation and confirm strictly bounded at maxFiles = 2 (no .2 file).
    logger.write('INFO', 'fourth line '.repeat(14))
    assert.equal(existsSync(`${logPath}.2`), false, 'maxFiles = 2 must not create kin.log.2')
  })
})
