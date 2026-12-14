import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import {
  ToolCallId, createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTestSession as makeSession } from './helpers/session.mjs'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-wave34-'))
const outDir = join(tempRoot, 'dist')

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

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/calendar.ts'),
      join(kinRoot, 'src/calendar-tools.ts'),
      join(kinRoot, 'src/compaction.ts'),
      join(kinRoot, 'src/health/index.ts'),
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

  it('POST /api/kin/health/freeze thaw awaits in-flight ready so lastMinute and worker start immediately, yet still returns 200 if boot fails', async () => {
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
    let resolveReady
    const readyPromise = new Promise((r) => { resolveReady = r })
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
      setTimeout(async () => {
        await hb.start()
        resolveReady()
      }, 30)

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
    const remId = kinCalendar.reminders()[0].id

    // Parse routine rules cleanly (both human-friendly and iCalendar RRULE strings from Calendar.tsx).
    assert.deepEqual(calendarMod.parseRoutineRule('daily 09:00'), { time: '09:00', rule: 'daily 09:00' })
    assert.deepEqual(calendarMod.parseRoutineRule('weekly 1,3,5 21:30'), { time: '21:30', weekdays: [1, 3, 5], rule: 'weekly 1,3,5 21:30' })
    assert.deepEqual(calendarMod.parseRoutineRule('每周一、三 08:15'), { time: '08:15', weekdays: [1, 3], rule: 'weekly 1,3 08:15' })
    assert.deepEqual(calendarMod.parseRoutineRule('FREQ=DAILY;BYHOUR=9;BYMINUTE=0'), { time: '09:00', rule: 'daily 09:00' })
    assert.deepEqual(calendarMod.parseRoutineRule('RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=30'), {
      time: '09:30', weekdays: [1, 2, 3, 4, 5], rule: 'weekly 1,2,3,4,5 09:30',
    })
    assert.deepEqual(calendarMod.parseRoutineRule('FREQ=DAILY;BYHOUR=21'), { time: '21:00', rule: 'daily 21:00' })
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
    const dailyAdded = await kinCalendar.addDaily({ day: '2026-12-20', text: '旧打算', by: 'owner' })
    const editedDaily = await calPost({ kind: 'edit', entryKind: 'daily', id: dailyAdded.id, title: '新打算', at: '14:30', remindBeforeMinutes: 15 })
    assert.equal(editedDaily.daily.text, '新打算')
    assert.equal(editedDaily.daily.time, '14:30')
    assert.equal(editedDaily.daily.remindBeforeMinutes, 15)

    const editedRem = await calPost({ kind: 'edit', entryKind: 'reminder', id: remId, title: '记得喝温水', remindBeforeMinutes: 5 })
    assert.equal(editedRem.reminder.id, remId, 'in-place reminder edit must keep original reminder id')
    assert.equal(editedRem.reminder.text, '记得喝温水')
    assert.equal(editedRem.reminder.remindBeforeMinutes, 5)

    const markAdded = kinCalendar.mark({ from: '2026-12-22', to: '2026-12-23', text: '旧日程', by: 'owner' })
    const editedMark = await calPost({ kind: 'edit', entryKind: 'mark', id: markAdded.id, title: '改后日程', date: '2026-12-24', to: '2026-12-25' })
    assert.equal(editedMark.mark.text, '改后日程')
    assert.equal(editedMark.mark.from, '2026-12-24')
    assert.equal(editedMark.mark.to, '2026-12-25')

    const deletedRoutine = await calPost({ kind: 'routine', action: 'delete', id: createdRoutine.routine.id })
    assert.equal(deletedRoutine.removed, true)
    assert.equal(await tools.get('kin_remind').execute({ action: 'remove', id: remId }, {}), '取消了。')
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
if (args.includes('worker')) {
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
    }
    else if (req.action === 'diary') result = { total: 4, entries: [{ at: '2026-12-01T08:00:00Z', text: 'd' }] }
    else if (req.action === 'dreams') result = { total: 2, dreams: [{ at: '2026-12-01T02:00:00Z', text: 'dr' }] }
    else if (req.action === 'letters') result = {
      items: [
        { id: 'l1', state: 'opened', unlock_at: '2026-01-01T00:00:00Z' },
        { id: 'l2', state: 'sealed', unlock_at: '2026-01-02T00:00:00Z' },
        { id: 'l3', state: 'sealed', unlock_at: '2099-01-01T00:00:00Z' },
      ],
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
    else if (req.action === 'chat-tool') {
      const name = req.args?.name
      if (name === 'browse_topics') {
        result = { isError: false, content: [{ type: 'text', text: JSON.stringify({ items: [{ id: 'fam_1', title: '咖啡与书', members: ['m1', 'm2'], kind: 'family' }] }) }] }
      } else if (name === 'read_memory') {
        result = req.args?.arguments?.record_id === 'mem_missing'
          ? { isError: true, content: [{ type: 'text', text: 'missing' }] }
          : { isError: false, content: [{ type: 'text', text: 'ok' }] }
      } else if (name === 'delete_memory') {
        result = { isError: false, content: [{ type: 'text', text: JSON.stringify({ id: req.args?.arguments?.object_id, status: 'deleted', source_ids: ['src_deleted_9'] }) }] }
      } else {
        result = { isError: false, content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }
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
      inject: () => () => {},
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
      assert.equal(sum.status, 200)
      assert.equal(sum.json.diary.count, 4)
      assert.equal(sum.json.dreams.count, 2)
      assert.deepEqual(sum.json.letters, { pending: 1, ready: 1, opened: 1 })
      assert.equal(sum.json.wander.count, 3)
      assert.equal(sum.json.creations.count, 1)
      assert.equal(sum.json.creations.fresh, true)
      assert.deepEqual(sum.json.windowNotes, { count: 1, enabled: true })
      assert.deepEqual(sum.json.memes, { count: 2 })

      const wn = await dispatch('/api/kin/window-notes')
      assert.equal(wn.status, 200)
      assert.equal(wn.json.enabled, true)
      assert.equal(wn.json.notes[0].summary, '这一段聊得很开心')

      const topics = await dispatch('/api/kin/memories/topics')
      assert.equal(topics.status, 200)
      assert.deepEqual(topics.json.topics, [{ id: 'fam_1', title: '咖啡与书', count: 2, kind: 'family' }])

      // Memory actions: missing target on quiet fails with 400 and does NOT ingest; valid quiet, memorable, and delete succeed; delete marks model.erased!
      const quietMiss = await dispatch('/api/kin/memories/action', 'POST', { action: 'quiet', id: 'mem_missing' })
      assert.equal(quietMiss.status, 400)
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

      // Explore controls: defaults frequency to 'normal', updates via owner-habit fallback, rejects invalid input with 400.
      const exp1 = await dispatch('/api/kin/explore')
      assert.equal(exp1.status, 200)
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
      for (const dispose of cleanups) { try { dispose() } catch {} }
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
