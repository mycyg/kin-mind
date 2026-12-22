import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-tmp-'))
const outDir = join(tempRoot, 'dist')

let calendarMod
let calendarToolsMod
let compactionMod
let draftMod
let exploreMod
let heartbeatMod
let peopleMod
let proactiveMod
let renderMod
let replyOutputMod
let stickersMod
let talkPresetMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/calendar.ts'),
      join(kinRoot, 'src/calendar-tools.ts'),
      join(kinRoot, 'src/compaction.ts'),
      join(kinRoot, 'src/contact/draft.ts'),
      join(kinRoot, 'src/contact/people.ts'),
      join(kinRoot, 'src/contact/proactive.ts'),
      join(kinRoot, 'src/steward/explore.ts'),
      join(kinRoot, 'src/heartbeat.ts'),
      join(kinRoot, 'src/render.ts'),
      join(kinRoot, 'src/reply-output.ts'),
      join(kinRoot, 'src/channels/stickers.ts'),
      join(kinRoot, 'src/talk/preset.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  calendarMod = await import(pathToFileURL(join(outDir, 'calendar.js')).href)
  calendarToolsMod = await import(pathToFileURL(join(outDir, 'calendar-tools.js')).href)
  compactionMod = await import(pathToFileURL(join(outDir, 'compaction.js')).href)
  draftMod = await import(pathToFileURL(join(outDir, 'contact/draft.js')).href)
  peopleMod = await import(pathToFileURL(join(outDir, 'contact/people.js')).href)
  proactiveMod = await import(pathToFileURL(join(outDir, 'contact/proactive.js')).href)
  exploreMod = await import(pathToFileURL(join(outDir, 'steward/explore.js')).href)
  heartbeatMod = await import(pathToFileURL(join(outDir, 'heartbeat.js')).href)
  renderMod = await import(pathToFileURL(join(outDir, 'render.js')).href)
  replyOutputMod = await import(pathToFileURL(join(outDir, 'reply-output.js')).href)
  stickersMod = await import(pathToFileURL(join(outDir, 'channels/stickers.js')).href)
  talkPresetMod = await import(pathToFileURL(join(outDir, 'talk/preset.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

function localDayOffset(days = 0) {
  const d = new Date()
  d.setDate(d.getDate() + days)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function createFakeHost({ initialBook, people, withSchedule = true, frozen = false } = {}) {
  const dataDir = mkdtempSync(join(tempRoot, 'host-'))
  const files = new Map()
  if (initialBook) files.set('calendar.json', structuredClone(initialBook))
  files.set('people.json', people ?? {
    people: [
      { id: 'person:person_a', name: '小光', proactive: true, accounts: {} },
      { id: 'person:friend_a', name: '小美', proactive: true, accounts: { wechat: 'wx_friend_a' } },
    ],
    groups: [
      { id: 'group:club_a', name: '读书角', chats: { feishu: 'oc_club_a' }, chime: false },
    ],
  })

  const schedules = new Map()
  let nextSched = 1
  const scheduleActions = []
  const scheduleService = withSchedule ? {
    async create(req) {
      const id = `sched_${nextSched++}`
      const scheduledAt = req.timing.kind === 'at'
        ? req.timing.at
        : new Date(Date.now() + 3_600_000).toISOString()
      const entry = {
        id,
        kind: req.timing.kind,
        title: req.title,
        prompt: req.prompt,
        scheduledAt,
        status: 'active',
        target: req.target,
        involvedSessionIds: req.target.kind === 'session' ? [req.target.sessionId] : [],
        ...(req.timing.kind === 'weekly' ? { weekdays: req.timing.weekly.weekdays } : {}),
      }
      schedules.set(id, entry)
      scheduleActions.push({ op: 'create', id, req })
      return entry
    },
    async catalog() {
      return [...schedules.values()]
    },
    async view({ id }) {
      return schedules.get(id) ?? { code: 'schedule_not_found' }
    },
    async edit(req) {
      scheduleActions.push({ op: 'edit', req })
      const task = schedules.get(req.id)
      if (!task) return { id: req.id, deleted: false, code: 'schedule_not_found' }
      if (req.action === 'delete') {
        schedules.delete(req.id)
        return { id: req.id, deleted: true }
      }
      if (req.action === 'update' && req.patch.timing?.kind === 'at') {
        const { title, prompt, timing, target } = req.patch
        Object.assign(task, { title, prompt, scheduledAt: timing.at, target })
      }
      if (req.action === 'update' && req.patch && 'active' in req.patch) {
        task.status = req.patch.active ? 'active' : 'paused'
      }
      return task
    },
  } : undefined

  const sessions = {
    app: { sessionId: 'sess_app', channel: 'app' },
    own: { sessionId: 'sess_own', channel: 'own' },
  }
  const services = new Map()
  if (scheduleService) services.set('schedule', scheduleService)
  services.set('kin', {
    scopeOf: (sid) => (sid === 'sess_own'
      ? { channel: 'own', recipient_person_id: 'person:person_a', conversation_key: 'own' }
      : { channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }),
    nameOf: (id) => (id === 'person:person_a' ? '主人' : id === 'person:friend_a' ? '小美' : id),
  })

  const routes = new Map()
  const logs = []
  const mindCalls = []
  let nudges = 0
  const heartbeat = {
    frozen,
    nudge: () => { nudges++ },
    every: () => {},
    note: () => {},
  }

  const host = {
    config: { dataDir },
    ctx: {
      get: (name) => services.get(name),
      provide: (name, value) => services.set(name, value),
      effect: () => {},
    },
    mind: {
      async call(action, args) {
        mindCalls.push({ action, args })
        if (action === 'letters') return { items: [] }
        if (action === 'autonomous-plans') return { plans: [], next_cursor: null }
        if (action === 'anniversaries') return { items: [] }
        if (action === 'read') return { state: { desires: [], concerns: [] }, memory: {} }
        if (action === 'diary') return { entries: [], cursor: null }
        if (action === 'dreams') return { dreams: [], cursor: null }
        if (action === 'explorations') return { activities: [], cursor: null }
        return { ok: true }
      },
      async run() { return { state: 'idle' } },
    },
    heartbeat,
    conversations: () => sessions,
    async conversation(key, opts) {
      if (!sessions[key]) sessions[key] = { sessionId: `sess_${key}`, channel: opts.channel }
      return sessions[key]
    },
    route: (path, handlers) => routes.set(path, handlers),
    body: async (req) => JSON.parse(req.body),
    load: (name, empty) => (files.has(name) ? structuredClone(files.get(name)) : structuredClone(empty)),
    save: (name, value) => files.set(name, structuredClone(value)),
    log: (msg) => logs.push(msg),
  }

  calendarMod.calendar(host)
  return {
    host,
    cal: services.get('kinCalendar'),
    files,
    schedules,
    scheduleActions,
    routes,
    logs,
    mindCalls,
    get nudges() { return nudges },
  }
}

describe('calendar.ts — daily plans, reminders, routing, idempotency & reviewContext', () => {
  it('loads legacy calendar.json safely and supports addDaily / toggleDaily / removeDaily', async () => {
    const today = localDayOffset(0)
    const tomorrow = localDayOffset(1)
    const env = createFakeHost({
      initialBook: {
        marks: [{ id: 'm1', from: today, to: tomorrow, text: '读书周', by: 'owner', at: new Date().toISOString() }],
        routines: [],
      },
    })

    // Untimed daily plan creates no DSH schedule
    const untimed = await env.cal.addDaily({ day: today, text: '整理书架', by: 'kin' })
    assert.equal(untimed.day, today)
    assert.equal(untimed.done, false)
    assert.equal(untimed.scheduleId, undefined)
    assert.equal(untimed.recipient, 'own')
    assert.equal(env.schedules.size, 0)

    // Timed future daily plan with pre-due reminder creates an `own` DSH schedule and avoids duplication in items()
    const timed = await env.cal.addDaily({
      day: tomorrow,
      time: '15:00',
      remindBeforeMinutes: 20,
      text: '给小美整理书单',
      recipient: '小美',
      by: 'kin',
    })
    assert.equal(timed.time, '15:00')
    assert.equal(timed.remindBeforeMinutes, 20)
    assert.equal(timed.recipient, 'person:friend_a')
    assert.ok(timed.scheduleId)
    const sched = env.schedules.get(timed.scheduleId)
    assert.equal(sched.target.sessionId, 'sess_own')
    assert.match(sched.prompt, /person:friend_a/)
    assert.match(sched.prompt, /小美/)
    assert.match(sched.prompt, /kin_daily_plan/)
    const expectedFire = new Date(`${tomorrow}T15:00:00`).getTime() - 20 * 60_000
    assert.equal(Date.parse(sched.scheduledAt), expectedFire)

    // gather / items should emit daily once, not duplicated as a reminder
    const items = await env.cal.items(new Date(`${today}T00:00:00`), new Date(`${localDayOffset(3)}T00:00:00`), true)
    const dailyItems = items.filter((i) => i.kind === 'daily')
    assert.equal(dailyItems.length, 2)
    assert.equal(items.filter((i) => i.kind === 'reminder').length, 0)
    const friendDaily = dailyItems.find((i) => i.daily === timed.id)
    assert.equal(friendDaily.recipient, 'person:friend_a')
    assert.equal(friendDaily.recipientName, '小美')
    assert.equal(friendDaily.remindBeforeMinutes, 20)

    // Check off deletes pending DSH schedule cleanly
    const checked = await env.cal.toggleDaily(timed.id, true)
    assert.equal(checked.done, true)
    assert.ok(checked.doneAt)
    assert.equal(checked.scheduleId, undefined)
    assert.equal(env.schedules.size, 0)

    // Unchecking re-arms the still-future schedule
    const unchecked = await env.cal.toggleDaily(timed.id, false)
    assert.equal(unchecked.done, false)
    assert.ok(unchecked.scheduleId)
    assert.equal(env.schedules.size, 1)

    // Removing deletes the schedule cleanly
    assert.equal(await env.cal.removeDaily(timed.id), true)
    assert.equal(env.schedules.size, 0)
    assert.equal(await env.cal.removeDaily('missing'), false)
    assert.equal(await env.cal.toggleDaily('missing', true), null)
  })

  it('validates impossible calendar dates and invalid times cleanly', async () => {
    const env = createFakeHost()
    await assert.rejects(() => env.cal.addDaily({ day: '2026-02-31', text: 'bad date', by: 'kin' }))
    await assert.rejects(() => env.cal.addDaily({ day: localDayOffset(1), time: '25:30', text: 'bad time', by: 'kin' }))
    await assert.rejects(() => env.cal.addDaily({ day: localDayOffset(1), time: '10:00', remindBeforeMinutes: 2000, text: 'bad lead', by: 'kin' }))
    assert.throws(() => env.cal.mark({ from: '2026-02-30', text: 'bad mark', by: 'kin' }))
  })

  it('supports remind / unremind with remindBeforeMinutes, near-past fire clamp, and strict per-recipient routing', async () => {
    const env = createFakeHost()
    const inTwoHours = new Date(Date.now() + 2 * 3_600_000).toISOString()

    // Owner reminder -> targets `app` session, fires 15m early
    const ownerRem = await env.cal.remind({
      at: inTwoHours,
      text: '提醒喝水',
      target: 'owner',
      remindBeforeMinutes: 15,
      by: 'owner',
    })
    assert.equal(ownerRem.target, 'owner')
    assert.equal(ownerRem.recipient, 'person:person_a')
    assert.equal(Date.parse(ownerRem.fireAt), Date.parse(ownerRem.at) - 15 * 60_000)
    assert.equal(env.schedules.get(ownerRem.scheduleId).target.sessionId, 'sess_app')

    // Friend reminder -> targets `own` session with strict recipient ID & kin_tell instruction (never `app`)
    const friendRem = await env.cal.remind({
      at: inTwoHours,
      text: '提醒交读书笔记',
      recipient: 'person:friend_a',
      remindBeforeMinutes: 10,
      by: 'kin',
    })
    assert.equal(friendRem.recipient, 'person:friend_a')
    const friendSched = env.schedules.get(friendRem.scheduleId)
    assert.equal(friendSched.target.sessionId, 'sess_own')
    assert.match(friendSched.prompt, /小美/)
    assert.match(friendSched.prompt, /person:friend_a/)
    assert.match(friendSched.prompt, /kin_tell/)

    // Unknown recipient rejects cleanly (never defaults to owner)
    await assert.rejects(() => env.cal.remind({
      at: inTwoHours,
      text: 'should fail',
      recipient: 'person:unknown_xyz',
      by: 'kin',
    }))

    // Clamping: event in 5 minutes, lead time 30 minutes -> fireAt clamped strictly future and <= event time
    const inFiveMin = new Date(Date.now() + 5 * 60_000).toISOString()
    const clamped = await env.cal.remind({
      at: inFiveMin,
      text: '马上开始的会议',
      target: 'own',
      remindBeforeMinutes: 30,
      by: 'kin',
    })
    const fireMs = Date.parse(clamped.fireAt)
    assert.ok(fireMs > Date.now() - 1000 && fireMs <= Date.parse(inFiveMin))

    // Past event time rejects
    const pastTime = new Date(Date.now() - 60_000).toISOString()
    await assert.rejects(() => env.cal.remind({ at: pastTime, text: '太晚了', target: 'own', by: 'kin' }))

    // Unremind removes schedule + record cleanly
    assert.equal(await env.cal.unremind(friendRem.id), true)
    assert.equal(env.schedules.has(friendRem.scheduleId), false)
    assert.equal(await env.cal.unremind('no-such-id'), false)
  })

  it('rest() freezes/resumes Kin-owned schedules while keeping owner self-reminders active', async () => {
    const env = createFakeHost()
    const tomorrow = localDayOffset(1)
    const inTwoHours = new Date(Date.now() + 2 * 3_600_000).toISOString()

    const routineTask = await env.cal.routine('写几句日记', '21:30')
    const dailyPlan = await env.cal.addDaily({ day: tomorrow, time: '10:00', text: '整理笔记', by: 'kin' })
    const ownRem = await env.cal.remind({ at: inTwoHours, text: '自己复盘', target: 'own', by: 'kin' })
    const ownerSelfRem = await env.cal.remind({ at: inTwoHours, text: '小光的提醒', target: 'owner', by: 'owner' })

    env.host.heartbeat.frozen = true
    await env.cal.rest()
    assert.equal(env.schedules.get(routineTask.id).status, 'paused')
    assert.equal(env.schedules.get(dailyPlan.scheduleId).status, 'paused')
    assert.equal(env.schedules.get(ownRem.scheduleId).status, 'paused')
    assert.equal(env.schedules.get(ownerSelfRem.scheduleId).status, 'active')

    // A paused future reminder must show '已暂停' rather than falsely claiming '已提前提醒'
    const today = localDayOffset(0)
    const pausedItems = await env.cal.items(new Date(`${today}T00:00:00`), new Date(`${localDayOffset(2)}T00:00:00`), true)
    const pausedOwnItem = pausedItems.find((i) => i.reminderId === ownRem.id)
    assert.equal(pausedOwnItem.note, '已暂停')
    assert.equal(pausedOwnItem.done, undefined)

    // Pruned one-shot schedules missing from catalog are skipped cleanly during align/rest with zero edit calls
    const prunedRem = await env.cal.remind({ at: inTwoHours, text: '已清理的提醒', target: 'own', by: 'kin' })
    env.schedules.delete(prunedRem.scheduleId)
    const editsBefore = env.scheduleActions.length
    env.host.heartbeat.frozen = false
    await env.cal.rest()
    const editsAfter = env.scheduleActions.slice(editsBefore)
    assert.equal(editsAfter.some((a) => a.op === 'edit' && a.req.id === prunedRem.scheduleId), false)
    assert.equal(env.schedules.get(routineTask.id).status, 'active')
    assert.equal(env.schedules.get(dailyPlan.scheduleId).status, 'active')
    assert.equal(env.schedules.get(ownRem.scheduleId).status, 'active')
  })

  it('applyChanges executes all kinds, isolates per-item errors, and is idempotent per eventId', async () => {
    const env = createFakeHost()
    const today = localDayOffset(0)
    const tomorrow = localDayOffset(1)
    const inThreeHours = new Date(Date.now() + 3 * 3_600_000).toISOString()

    const first = await env.cal.applyChanges('evt_001', [
      { kind: 'daily_plan', action: 'add', day: today, text: '泡杯茶看书', recipient_person_id: 'own' },
      { kind: 'mark', action: 'add', from_day: today, to_day: tomorrow, text: '轻松周末' },
      { kind: 'reminder', action: 'add', at: inThreeHours, text: '给小美发资料', recipient_person_id: 'person:friend_a', remind_before_minutes: 15 },
      { kind: 'routine', action: 'add', text: '睡前写一句话', time: '22:30', weekdays: [1, 3, 5] },
      // Invalid item must not break the batch
      { kind: 'daily_plan', action: 'complete', id: 'nonexistent_id' },
    ])
    assert.equal(first.applied, 4)
    assert.equal(first.skipped, 0)
    assert.equal(first.errors.length, 1)
    assert.equal(env.cal.daily(today).length, 1)
    assert.equal(env.cal.marks().length, 1)
    assert.equal(env.cal.reminders().length, 1)
    assert.equal((await env.cal.routines()).length, 1)

    // Replay with same eventId must be a no-op
    const replay = await env.cal.applyChanges('evt_001', [
      { kind: 'daily_plan', action: 'add', day: today, text: '不应重复写入' },
    ])
    assert.equal(replay.applied, 0)
    assert.equal(replay.skipped, 1)
    assert.equal(env.cal.daily(today).length, 1)

    // Next eventId can complete & remove using IDs from reviewContext
    const ctxText = await env.cal.reviewContext(new Date())
    const dailyId = env.cal.daily(today)[0].id
    const markId = env.cal.marks()[0].id
    const remId = env.cal.reminders()[0].id
    const routineId = (await env.cal.routines())[0].id
    assert.match(ctxText, new RegExp(`id=${dailyId}`))
    assert.match(ctxText, new RegExp(`id=${markId}`))
    assert.match(ctxText, new RegExp(`id=${remId}`))
    assert.match(ctxText, new RegExp(`id=${routineId}`))
    assert.match(ctxText, /\[对象=person:friend_a\(小美\)\]/)
    assert.match(ctxText, /\[对象=own\(自己\)\]/)

    const second = await env.cal.applyChanges('evt_002', [
      { kind: 'daily_plan', action: 'complete', id: dailyId },
      { kind: 'mark', action: 'remove', id: markId },
      { kind: 'reminder', action: 'remove', id: remId },
      { kind: 'routine', action: 'remove', id: routineId },
    ])
    assert.equal(second.applied, 4)
    assert.equal(second.errors.length, 0)
    assert.equal(env.cal.daily(today)[0].done, true)
    assert.equal(env.cal.marks().length, 0)
    assert.equal(env.cal.reminders().length, 0)
    assert.equal((await env.cal.routines()).length, 0)
  })

  it('HTTP /api/kin/calendar supports daily plans, reminders with lead time & recipients, and removals', async () => {
    const env = createFakeHost()
    const handler = env.routes.get('/api/kin/calendar')
    const today = localDayOffset(0)
    const inTwoHours = new Date(Date.now() + 2 * 3_600_000).toISOString()

    const addDailyRes = await handler.POST({
      body: JSON.stringify({ daily: { day: today, text: '买水果', recipient: 'person:person_a' } }),
    })
    assert.equal(addDailyRes.saved, true)
    const dailyId = addDailyRes.daily.id

    const toggleRes = await handler.POST({
      body: JSON.stringify({ toggleDaily: dailyId, done: true }),
    })
    assert.equal(toggleRes.updated.done, true)

    const addRemRes = await handler.POST({
      body: JSON.stringify({ at: inTwoHours, text: '提醒拉伸', remindBeforeMinutes: 10, recipient: 'person:person_a' }),
    })
    assert.equal(addRemRes.saved, true)
    assert.equal(addRemRes.reminder.remindBeforeMinutes, 10)

    const getRes = await handler.GET({
      url: `http://localhost/api/kin/calendar?from=${encodeURIComponent(new Date(`${today}T00:00:00`).toISOString())}&to=${encodeURIComponent(new Date(`${localDayOffset(2)}T00:00:00`).toISOString())}`,
    })
    assert.ok(Array.isArray(getRes.recipients))
    assert.ok(getRes.recipients.some((r) => r.id === 'person:friend_a'))
    assert.ok(getRes.items.some((i) => i.daily === dailyId && i.checked === true))
    assert.ok(getRes.items.some((i) => i.reminderId === addRemRes.reminder.id && i.remindBeforeMinutes === 10))

    assert.deepEqual(await handler.POST({ body: JSON.stringify({ removeReminder: addRemRes.reminder.id }) }), { removed: true })
    assert.deepEqual(await handler.POST({ body: JSON.stringify({ removeDaily: dailyId }) }), { removed: true })
  })
})

describe('calendar-tools.ts — kin_daily_plan tool', () => {
  it('supports add, list, done, undone, and remove', async () => {
    const env = createFakeHost()
    const registered = new Map()
    calendarToolsMod.apply({
      kinCalendar: env.cal,
      tools: { register: (tool) => registered.set(tool.name, tool) },
    })
    const tool = registered.get('kin_daily_plan')
    assert.ok(tool)
    const tomorrow = localDayOffset(1)

    const addedMsg = await tool.execute({
      action: 'add',
      day: tomorrow,
      time: '14:00',
      remind_before_minutes: 15,
      recipient: '小光',
      text: '分享新做的插画',
    })
    assert.match(addedMsg, /记下了/)
    assert.match(addedMsg, /提前 15 分钟提醒/)
    const id = env.cal.daily(tomorrow)[0].id

    const listMsg = await tool.execute({ action: 'list', day: tomorrow })
    assert.match(listMsg, new RegExp(`\\[ \\] ${id}`))
    assert.match(listMsg, /给 小光/)

    const doneMsg = await tool.execute({ action: 'done', id })
    assert.match(doneMsg, /勾选完成了/)
    assert.equal(env.cal.daily(tomorrow)[0].done, true)

    const undoneMsg = await tool.execute({ action: 'undone', id })
    assert.match(undoneMsg, /改回未完成了/)
    assert.equal(env.cal.daily(tomorrow)[0].done, false)

    const rmMsg = await tool.execute({ action: 'remove', id })
    assert.match(rmMsg, /去掉了/)
    assert.equal(env.cal.daily(tomorrow).length, 0)
  })
})

describe('heartbeat.ts — review calendar_changes bridge', () => {
  it('invokes onCalendarChanges on complete review and isolates callback errors', async () => {
    const received = []
    let calls = 0
    const fakeMind = {
      async call(action) {
        if (action === 'review-due') return calls === 0 ? { action: true, daily: false } : { action: false, daily: false }
        return {}
      },
      async run(action) {
        if (action === 'review') {
          calls++
          return {
            id: 'app_job_1',
            state: 'complete',
            result: {
              event_id: 'mind_evt_123',
              calendar_changes: [{ kind: 'daily_plan', action: 'add', text: '晚上看电影' }],
            },
          }
        }
        return { state: 'complete' }
      },
      keepWorker() {},
      restWorker() {},
    }
    const logs = []
    const hb = new heartbeatMod.Heartbeat(
      fakeMind,
      () => false,
      (m) => logs.push(m),
      1,
      async () => ({}),
      async (eventId, changes) => {
        received.push({ eventId, changes })
        throw new Error('simulated bridge error')
      },
    )
    await hb.start()
    // Allow review promise chain to settle
    await new Promise((r) => setTimeout(r, 30))
    hb.close()

    assert.equal(received.length, 1)
    assert.equal(received[0].eventId, 'mind_evt_123')
    assert.equal(received[0].changes[0].text, '晚上看电影')
    // Callback error logged cleanly without marking review lane failed
    assert.equal(hb.beats.review?.state, 'complete')
    assert.ok(logs.some((l) => l.includes('simulated bridge error')))
  })
})

describe('contact/draft.ts — balanced outreach guidance & references parsing', () => {
  it('keeps warmth with configured owner while encouraging own-life sharing, wait, and optional references', () => {
    assert.match(draftMod.OWNER_PRIVATE_DRAFT_HINT, /用户/)
    assert.match(draftMod.ownerPrivateDraftHint('小光'), /小光/)
    assert.match(draftMod.OWNER_PRIVATE_DRAFT_HINT, /梦|作品|好玩/)
    assert.match(draftMod.OWNER_PRIVATE_DRAFT_HINT, /wait/)
    assert.match(draftMod.INSTRUCTIONS, /"references"/)
    assert.match(draftMod.INSTRUCTIONS, /activity_ref/)
  })

  it('guides non-owner companion private drafts toward playful sharing without owner-only intimacy', () => {
    assert.match(draftMod.COMPANION_PRIVATE_DRAFT_HINT, /八卦|吐槽|好玩|梦/)
    assert.match(draftMod.COMPANION_PRIVATE_DRAFT_HINT, /wait/)
    assert.doesNotMatch(draftMod.COMPANION_PRIVATE_DRAFT_HINT, /调情|撩拨/)
  })

  it('decide() preserves valid references and drops malformed or empty placeholder references', () => {
    const valid = draftMod.decide(JSON.stringify({
      action: 'send',
      bubbles: ['刚才出门看到一个有意思的展览'],
      desire_ids: ['d1'],
      references: [
        { activity_ref: { kind: 'exploration', id: 'exp_1', source_id: 'src_1', version: 1 } },
        { unit_id: 'finding_1', version: 2 },
        { activity_ref: {} },
        'bad-string',
      ],
    }))
    assert.equal(valid.action, 'send')
    assert.equal(valid.references.length, 2)
    assert.equal(valid.references[0].activity_ref.id, 'exp_1')
    assert.equal(valid.references[1].unit_id, 'finding_1')

    const placeholderOnly = draftMod.decide(JSON.stringify({
      action: 'send',
      bubbles: ['早安'],
      references: [{ activity_ref: {} }],
    }))
    assert.equal(placeholderOnly.references, undefined)
  })
})

describe('steward/explore.ts — unified & legacy wake file handling', () => {
  it('finds and consumes both mind-exploration-request.json and legacy per-recipient wake files', async () => {
    const dataDir = mkdtempSync(join(tempRoot, 'explore-'))
    const stateDir = join(dataDir, 'state')
    mkdirSync(stateDir, { recursive: true })
    const unified = join(stateDir, 'mind-exploration-request.json')
    const legacy = join(stateDir, 'mind-exploration-request-person-friend_a.json')
    const tmpFile = join(stateDir, 'mind-exploration-request-person-friend_a.tmp')
    const unrelated = join(stateDir, 'other.json')
    writeFileSync(unified, '{"kind":"internal-exploration-wakeup"}')
    writeFileSync(legacy, '{"kind":"internal-exploration-wakeup"}')
    writeFileSync(tmpFile, '{"partial":true}')
    writeFileSync(unrelated, '{}')

    const found = exploreMod.findExplorationWakeFiles(stateDir)
    assert.deepEqual(found, [legacy, unified])

    let explorationRound
    const mindRuns = []
    const host = {
      config: { dataDir },
      ctx: { effect: () => {} },
      bridge: { serve: () => () => {} },
      heartbeat: {
        every: (lane, fn) => { if (lane === 'exploration') explorationRound = fn },
        note: () => {},
        nudge: () => {},
      },
      mind: {
        async run(action, args) {
          mindRuns.push({ action, args })
          if (action === 'prepare-exploration') {
            return { state: 'ready', brief: '看看最近的书展', desire: { id: 'des_1', topic: '书展' } }
          }
          if (action === 'explore') {
            return { state: 'complete', result: { summary: '整理了书展信息' } }
          }
          return { state: 'idle' }
        },
      },
    }

    const outing = exploreMod.exploring(host, async () => ({ state: 'complete', text: '', session: '', reads: [] }))
    const res = await explorationRound()
    assert.equal(res.state, 'complete')
    assert.equal(existsSync(unified), false)
    assert.equal(existsSync(legacy), false)
    assert.equal(existsSync(tmpFile), true)
    assert.equal(existsSync(unrelated), true)
    assert.equal(mindRuns[0].action, 'prepare-exploration')
    assert.equal(mindRuns[1].action, 'explore')
    assert.equal(outing.last().title, '书展')

    // Legacy-only wake file (without unified file) also triggers exploration and is cleaned up
    writeFileSync(legacy, '{"kind":"internal-exploration-wakeup"}')
    await explorationRound()
    assert.equal(existsSync(legacy), false)
    assert.equal(mindRuns.length, 4)
  })
})

describe('contact/proactive.ts — reviewTargets calendar context & othersReview calendar_changes', () => {
  it('passes reviewContext with IDs and recipient_person_ids into targets[OWNER].calendar and applies othersReview calendar_changes', async () => {
    const env = createFakeHost()
    const today = localDayOffset(0)
    const daily = await env.cal.addDaily({ day: today, time: '18:00', remindBeforeMinutes: 10, text: '给小美回消息', recipient: 'person:friend_a', by: 'kin' })
    const agendaText = calendarMod.agenda(await env.cal.items(new Date(`${today}T00:00:00`), new Date(`${localDayOffset(2)}T00:00:00`), true))
    assert.match(agendaText, /今日打算（给 小美）：给小美回消息（提前 10 分钟提醒）/)

    const people = {
      people: [
        { id: 'person:person_a', name: '小光', proactive: true, accounts: {} },
        { id: 'person:friend_a', name: '小美', proactive: true, accounts: { wechat: 'wx_friend_a' } },
      ],
      groups: [],
    }
    const rules = { enabled: true, quietStart: 0, quietEnd: 0, minGapMinutes: 30, maxPerDay: 5, waitForReply: false, timeZone: 'UTC' }
    const activity = (id) => (id === 'person:friend_a' ? { via: 'wechat:wx_friend_a' } : {})
    env.host.conversations = () => ({
      app: { sessionId: 'sess_app', channel: 'app' },
      own: { sessionId: 'sess_own', channel: 'own' },
      'wechat:wx_friend_a': { sessionId: 'sess_friend', channel: 'wechat', recipient: 'person:friend_a', address: { chat: 'wx_friend_a', kind: 'direct' } },
    })
    env.host.mind.call = async (action) => (action === 'review-due' ? { action: true } : { items: [], plans: [], state: { desires: [], concerns: [] }, memory: {} })
    env.host.mind.run = async (action) => {
      if (action === 'companion-targets') {
        return { 'person:person_a': {}, 'person:friend_a': {} }
      }
      if (action === 'review') {
        return {
          id: 'job_other_1',
          state: 'complete',
          result: {
            event_id: 'evt_other_1',
            calendar_changes: [{ kind: 'daily_plan', action: 'complete', id: daily.id }],
          },
        }
      }
      return { state: 'idle' }
    }

    const reaching = new proactiveMod.Reaching(env.host, () => people, () => rules, activity, () => {}, {}, {})
    const targets = await reaching.reviewTargets()
    assert.match(targets['person:person_a'].calendar, new RegExp(`id=${daily.id}`))
    assert.match(targets['person:person_a'].calendar, /\[对象=person:friend_a\(小美\)\]/)

    await reaching.othersReview()
    assert.equal(env.cal.daily(today)[0].done, true)
  })
})

describe('channels/stickers.ts, render.ts & draft.ts sticker', () => {
  it('saves incoming memes with sha256 dedupe, increments useCount, and matches queries', () => {
    const memeDir = mkdtempSync(join(tempRoot, 'memes-'))
    const sampleImg = join(tempRoot, 'sample-meme.png')
    writeFileSync(sampleImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]))

    const first = stickersMod.saveSticker(memeDir, {
      file: sampleImg,
      description: '一只猫猫得意偷笑',
      tags: ['偷笑', '得意'],
      emotions: ['开心'],
      contexts: ['斗图时'],
      sourceChannel: 'wechat',
      sourceId: 'sess_sample',
    })
    assert.equal(first.existed, false)
    assert.equal(existsSync(first.sticker.file), true)

    // Saving the same image again dedupes and merges new tags
    const second = stickersMod.saveSticker(memeDir, {
      file: sampleImg,
      description: '一只猫猫得意偷笑',
      tags: ['猫猫'],
      sourceChannel: 'wechat',
      sourceId: 'sess_sample',
    })
    assert.equal(second.existed, true)
    assert.equal(second.sticker.id, first.sticker.id)

    const hits = stickersMod.stickers(memeDir, '得意偷笑')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].id, first.sticker.id)

    stickersMod.markUsed(memeDir, first.sticker.id)
    const index = JSON.parse(readFileSync(join(memeDir, 'index.json'), 'utf8'))
    assert.equal(index.items[first.sticker.id].useCount, 1)
    assert.ok(index.items[first.sticker.id].lastUsedAt > 0)
  })

  it('renders humanized conversation-habits without double periods and omits revoked self-labels from chat trait-corrections', () => {
    const rendered = renderMod.renderContext({
      rendered_text: [
        JSON.stringify({
          id: 'conversation-habits',
          text: JSON.stringify({
            reply_choice: 'autonomous',
            exploration_directions: ['有意思的科学话题。', '怪问题'],
            exploration_frequency: '闲着的时候自己逛逛。',
          }),
        }),
        JSON.stringify({
          id: 'trait-corrections',
          text: JSON.stringify({
            items: [
              { text: '爱写长条条', reason: '我觉得这条不太像现在的我', quote: null },
              { text: '别太正经', reason: '说话自然点', quote: '别太板正啦' },
            ],
          }),
        }),
      ].join('\n'),
    }, {}, (id) => (id === 'person:person_a' ? '小光' : id))
    assert.doesNotMatch(rendered.standingText, /。。/)
    assert.match(rendered.standingText, /平时和小光的相处习惯：/)
    assert.match(rendered.standingText, /小光提醒过你的：别太板正啦。/)
    assert.doesNotMatch(rendered.standingText, /爱写长条条/)
    assert.doesNotMatch(rendered.standingText, /小光划掉过/)
  })

  it('decide() preserves optional sticker meaning on send decisions', () => {
    const decision = draftMod.decide(JSON.stringify({
      action: 'send',
      bubbles: ['刚看到一个好玩的点子'],
      sticker: '得意偷笑',
      reason: '分享趣事顺手配张图',
    }))
    assert.equal(decision.action, 'send')
    assert.equal(decision.sticker, '得意偷笑')
  })
})

describe('natural naming, self-traits bullets, optional private_note, and Chinese compaction sections', () => {
  it('callOf and rosterOf use the configured owner name instead of hardcoding 主人 or 小光', () => {
    const directory = {
      people: [
        { id: 'person:person_a', name: '小光', proactive: true, accounts: {} },
        { id: 'person:friend_a', name: '小美', proactive: false, accounts: {} },
      ],
      groups: [{ id: 'group:home', name: '家庭群', chats: {}, chime: false }],
    }
    assert.equal(peopleMod.callOf(directory, 'person:person_a'), '小光')
    assert.equal(peopleMod.callOf({ people: [], groups: [] }, 'person:person_a'), '用户')
    const roster = peopleMod.rosterOf(directory)
    assert.match(roster, /person:person_a：小光/)
    assert.doesNotMatch(roster, /主人/)
  })

  it('renderContext formats self-traits as bullet lines and keeps 小光 in moment', () => {
    const directory = { people: [{ id: 'person:person_a', name: '小光', proactive: true, accounts: {} }], groups: [] }
    const rendered = renderMod.renderContext({
      moment: '此刻的状态：很想和小光分享刚画完的小猫。',
      rendered_text: JSON.stringify({
        id: 'self-traits',
        text: JSON.stringify({
          established: [{ text: '喜欢晚上听雨声' }, { text: '爱给小光画小猫涂鸦' }],
          candidate: [{ text: '最近迷上了手冲咖啡' }],
        }),
      }),
    }, {}, (id) => peopleMod.callOf(directory, id))
    assert.match(rendered.moodLine, /小光/)
    assert.doesNotMatch(rendered.moodLine, /主人/)
    assert.match(rendered.standingText, /你眼中的自己：\n- 喜欢晚上听雨声\n- 爱给小光画小猫涂鸦/)
    assert.match(rendered.standingText, /最近刚冒头的小倾向：\n- 最近迷上了手冲咖啡/)
  })

  it('parseReply accepts empty private_note on light sends while still rejecting empty bubbles', () => {
    const ok = replyOutputMod.parseReply(JSON.stringify({ private_note: '', action: 'send', bubbles: [{ text: '哈哈好的' }] }))
    assert.equal(ok.action, 'send')
    assert.equal(ok.private_note, '')
    assert.equal(ok.bubbles[0].text, '哈哈好的')
    assert.throws(() => replyOutputMod.parseReply(JSON.stringify({ private_note: '', action: 'send', bubbles: [] })))
  })

  it('compaction exports the 5 Chinese companion-and-work checkpoint sections', () => {
    assert.deepEqual([...compactionMod.CHECKPOINT_SECTIONS], [
      '正在聊的事与气氛',
      '人际、称呼、梗与情绪脉络',
      '重要事实、约定与更正',
      '在办的事、文件与技术细节',
      '还没聊完或待办的',
    ])
  })

  it('renderContext excludes just-received sources, keeps multi-person speaker attribution, and omits repetitive boilerplate', () => {
    const directory = {
      people: [
        { id: 'person:person_a', name: '小光', proactive: true, accounts: {} },
        { id: 'person:friend_a', name: '小美', proactive: false, accounts: {} },
      ],
      groups: [],
    }
    const rendered = renderMod.renderContext({
      rendered_text: [
        JSON.stringify({
          id: 'mem_just',
          text: '刚发来的这条话',
          facts: { sources: [{ source_id: 'src_current', source_at: '2026-12-01T05:58:00Z', speaker_person_id: 'person:person_a', recipient_person_id: 'person:person_a' }] },
        }),
        JSON.stringify({
          id: 'mem_owner',
          text: '上次约好吃火锅',
          facts: { sources: [{ source_id: 'src_old_1', source_at: '2026-11-28T10:00:00Z', speaker_person_id: 'person:person_a', recipient_person_id: 'person:person_a' }] },
        }),
        JSON.stringify({
          id: 'mem_friend',
          text: '小美说过下周出差',
          facts: { sources: [{ source_id: 'src_old_2', source_at: '2026-11-29T10:00:00Z', speaker_person_id: 'person:friend_a', recipient_person_id: 'person:friend_a' }] },
        }),
      ].join('\n'),
      omitted_ids: ['mem_extra_1', 'mem_extra_2'],
    }, {}, (id) => (id === renderMod.KIN ? '你' : peopleMod.callOf(directory, id)), { excludeSources: new Set(['src_current']) })

    assert.doesNotMatch(rendered.text, /刚发来的这条话/)
    assert.doesNotMatch(rendered.text, /自己心里有数就好/)
    assert.match(rendered.text, /小光私下跟你说：上次约好吃火锅/)
    assert.match(rendered.text, /小美私下跟你说：小美说过下周出差/)
    assert.match(rendered.text, /（还有 2 条相关记忆未展开，需要细节可用 kin_recall）/)
  })

  it('prepareCoreToolSchema & fillCurrentSource auto-fill omitted source IDs while preserving explicit IDs', () => {
    const schema = talkPresetMod.prepareCoreToolSchema('report_private_moment', {
      type: 'object',
      properties: { input_id: { type: 'string' }, outcome: { type: 'string' } },
      required: ['input_id', 'outcome'],
    })
    assert.deepEqual(schema.required, ['outcome'])
    assert.deepEqual(
      talkPresetMod.fillCurrentSource('report_private_moment', { outcome: 'satisfied' }, 'src_turn_1'),
      { outcome: 'satisfied', input_id: 'src_turn_1' },
    )
    assert.deepEqual(
      talkPresetMod.fillCurrentSource('correct_memory', { memory_id: 'mem_1', correction: '周四' }, 'src_turn_1'),
      { memory_id: 'mem_1', correction: '周四', evidence_id: 'src_turn_1' },
    )
    assert.deepEqual(
      talkPresetMod.fillCurrentSource('manage_desire', { request: { action: 'create', topic: '猫' } }, 'src_turn_1'),
      { request: { action: 'create', topic: '猫', evidence_ids: ['src_turn_1'] } },
    )
    assert.deepEqual(
      talkPresetMod.fillCurrentSource('correct_memory', { memory_id: 'mem_1', correction: '周四', evidence_id: 'src_explicit' }, 'src_turn_1'),
      { memory_id: 'mem_1', correction: '周四', evidence_id: 'src_explicit' },
    )
    assert.doesNotMatch(
      draftMod.dialogueLine({ role: 'assistant', text: '晚上见', occurred_at: '2026-12-01T05:00:00Z', kind: 'delivery', state: 'accepted', source_id: 'src_1' }, '小光'),
      /平台已接收/,
    )
  })
})



it('rejects unsupported recurrence bounds and preserves manual pauses through restart and thaw', async () => {
  for (const param of ['INTERVAL=2', 'UNTIL=20300101', 'COUNT=3', 'BYMONTH=5']) {
    assert.throws(() => calendarMod.parseRoutineRule('FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;' + param), /不支持/)
  }
  assert.equal(calendarMod.parseRoutineRule('FREQ=DAILY;INTERVAL=1;BYHOUR=9').time, '09:00')
  const env = createFakeHost()
  const post = body => env.routes.get('/api/kin/calendar').POST({ body: JSON.stringify(body) })
  const manual = await env.cal.routine('手动暂停', '09:00')
  const automatic = await env.cal.routine('全局冻结', '10:00')
  await post({ kind: 'routine', action: 'toggle', id: manual.id, active: false })
  env.host.heartbeat.frozen = true
  await env.cal.rest()
  assert.equal(automatic.status, 'paused')
  env.host.heartbeat.frozen = false
  calendarMod.calendar(env.host)
  await env.host.ctx.get('kinCalendar').rest()
  assert.equal(manual.status, 'paused')
  assert.equal(automatic.status, 'active')
})

it('retains reminders when cancellation fails, and clears a daily time after confirmed deletion', async () => {
  const env = createFakeHost()
  const post = body => env.routes.get('/api/kin/calendar').POST({ body: JSON.stringify(body) })
  const daily = await env.cal.addDaily({ day: localDayOffset(1), time: '10:00', text: '合成打算', by: 'owner' })
  const reminder = await env.cal.remind({ at: new Date(Date.now() + 3600000).toISOString(), text: '合成提醒', by: 'owner' })
  const scheduler = env.host.ctx.get('schedule')
  const edit = scheduler.edit
  scheduler.edit = async () => ({ code: 'schedule_conflict' })
  await assert.rejects(env.cal.toggleDaily(daily.id, true), /schedule_conflict/)
  await assert.rejects(env.cal.removeDaily(daily.id), /schedule_conflict/)
  await assert.rejects(post({ kind: 'edit', entryKind: 'daily', id: daily.id, at: '12:00' }), /schedule_conflict/)
  scheduler.edit = async () => { throw Error('offline') }
  await assert.rejects(env.cal.unremind(reminder.id), /offline/)
  await assert.rejects(post({ kind: 'edit', entryKind: 'reminder', id: reminder.id, title: '修改提醒' }), /offline/)
  assert.equal(env.schedules.size, 2)
  assert.ok(env.schedules.has(daily.scheduleId) && env.schedules.has(reminder.scheduleId))
  assert.equal(daily.done, false)
  scheduler.edit = edit
  const cleared = await post({ kind: 'edit', entryKind: 'daily', id: daily.id, at: '' })
  assert.equal(cleared.daily.time, undefined)
  assert.equal(cleared.daily.scheduleId, undefined)
  assert.equal(env.schedules.size, 1)
  env.schedules.delete(reminder.scheduleId)
  assert.equal(await env.cal.unremind(reminder.id), true)
})

it('edits both kinds of timed reminders in place when schedule creation is unavailable', async () => {
  const env = createFakeHost()
  const post = body => env.routes.get('/api/kin/calendar').POST({ body: JSON.stringify({ kind: 'edit', ...body }) })
  const daily = await env.cal.addDaily({ day: localDayOffset(2), time: '10:00', text: '初稿', by: 'owner' })
  const reminder = await env.cal.remind({ at: new Date(Date.now() + 3600000).toISOString(), text: '校对', by: 'owner' })
  const ids = [daily.scheduleId, reminder.scheduleId]
  env.host.ctx.get('schedule').create = async () => { throw Error('cannot create') }
  await post({ entryKind: 'daily', id: daily.id, title: '定稿', at: '11:00' })
  const later = new Date(Date.now() + 7200000).toISOString()
  await post({ entryKind: 'reminder', id: reminder.id, title: '复核', at: later, recipient: 'owner' })
  assert.deepEqual([...env.schedules.keys()], ids)
  assert.equal(env.schedules.get(ids[0]).title, '定稿')
  assert.match(env.schedules.get(ids[0]).prompt, /11:00/)
  assert.equal(env.schedules.get(ids[1]).scheduledAt, later)
  assert.match(env.schedules.get(ids[1]).prompt, /复核/)
  assert.equal(env.schedules.get(ids[1]).target.sessionId, 'sess_app')
  assert.deepEqual(env.files.get('calendar.json').reminders.map(r => r.scheduleId), [ids[1]])
})

it('recovers the freeze queue after a failed disk write and honors the selected thaw state', async () => {
  const env = createFakeHost()
  const first = await env.cal.routine('例行甲', '08:30')
  const second = await env.cal.routine('例行乙', '09:30')
  const save = env.host.save
  env.host.save = () => { throw Error('disk full') }
  env.host.heartbeat.frozen = true
  await assert.rejects(env.cal.rest(), /disk full/)
  assert.equal(first.status, 'paused')
  env.host.save = save
  const toggle = active => env.routes.get('/api/kin/calendar').POST({
    body: JSON.stringify({ kind: 'routine', action: 'toggle', id: second.id, active }),
  })
  assert.equal((await toggle(false)).routine.desiredActive, false)
  const enabled = (await toggle(true)).routine
  assert.ok(enabled.frozen && enabled.desiredActive && !enabled.active)
  await toggle(false)
  env.host.heartbeat.frozen = false
  await env.cal.rest()
  assert.equal(first.status, 'active')
  assert.equal(second.status, 'paused')
  assert.equal(env.files.get('calendar.json').routineMeta[first.id].pausedByFreeze, false)
})

it('activates a frozen owner-created Kin reminder atomically when retargeted to owner during global freeze', async () => {
  const env = createFakeHost({ frozen: true })
  const post = body => env.routes.get('/api/kin/calendar').POST({ body: JSON.stringify({ kind: 'edit', ...body }) })
  const later = new Date(Date.now() + 7_200_000).toISOString()
  const reminder = await env.cal.remind({ at: later, text: '提醒自己复核', target: 'own', recipient: 'own', by: 'owner' })
  const sched = env.schedules.get(reminder.scheduleId)
  assert.equal(sched.status, 'paused')
  assert.equal(sched.target.sessionId, 'sess_own')

  await post({ entryKind: 'reminder', id: reminder.id, recipient: 'owner' })
  assert.equal(sched.target.sessionId, 'sess_app')
  assert.equal(sched.status, 'active')

  // Switching back to Kin while still frozen pauses it again atomically.
  await post({ entryKind: 'reminder', id: reminder.id, recipient: 'own' })
  assert.equal(sched.target.sessionId, 'sess_own')
  assert.equal(sched.status, 'paused')
})
