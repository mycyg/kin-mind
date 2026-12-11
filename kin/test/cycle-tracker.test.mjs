/** Unit tests for deterministic adaptive cycle estimation, missed-cycle filtering, and calendar auto-relay. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let tmpDir
let cycleMod
let calendarMod

function createFakeHost() {
  const store = new Map()
  const schedules = new Map()
  const routes = new Map()
  let providedCal
  let seq = 0

  store.set('people.json', {
    people: [
      { id: 'person:person_a', name: 'OwnerA', proactive: true, accounts: {} },
      { id: 'person:friend_b', name: 'FriendB', nicknames: ['BuddyB'], proactive: true, accounts: { feishu: 'u_friend_b' } },
    ],
    groups: [],
  })

  const scheduleSvc = {
    async create(spec) {
      const id = `sched-${++seq}`
      const entry = {
        id,
        kind: spec.timing.kind,
        title: spec.title,
        prompt: spec.prompt,
        scheduledAt: spec.timing.at ?? new Date(Date.now() + 86_400_000).toISOString(),
        status: 'active',
        target: spec.target,
      }
      schedules.set(id, entry)
      return entry
    },
    async catalog() {
      return [...schedules.values()]
    },
    async view({ id }) {
      return schedules.get(id) ?? { code: 'not_found' }
    },
    async edit({ id, action, patch }) {
      const cur = schedules.get(id)
      if (!cur) return { code: 'not_found' }
      if (action === 'delete') {
        schedules.delete(id)
        return { deleted: true }
      }
      if (patch && typeof patch.active === 'boolean') cur.status = patch.active ? 'active' : 'paused'
      return cur
    },
  }

  const host = {
    mind: {
      async call(action) {
        if (action === 'autonomous-plans') return { plans: [] }
        if (action === 'anniversaries') return { items: [] }
        if (action === 'read') return { state: { desires: [], concerns: [] }, memory: {} }
        return { items: [] }
      },
    },
    heartbeat: { frozen: false, nudge() {} },
    load(name, fallback) {
      return store.has(name) ? structuredClone(store.get(name)) : fallback
    },
    save(name, value) {
      store.set(name, structuredClone(value))
    },
    log() {},
    conversations() {
      return { app: { sessionId: 'sess-app' }, own: { sessionId: 'sess-own' } }
    },
    async conversation(key) {
      return { sessionId: `sess-${key}` }
    },
    route(path, handlers) {
      routes.set(path, handlers)
    },
    async body(req) {
      return typeof req.body === 'string' ? JSON.parse(req.body) : req.body
    },
    ctx: {
      get(key) {
        if (key === 'schedule') return scheduleSvc
        if (key === 'kin') return { scopeOf: () => ({ channel: 'app', recipient_person_id: 'person:person_a', conversation_key: 'app' }), nameOf: (id) => id }
        return undefined
      },
      provide(key, val) {
        if (key === 'kinCalendar') providedCal = val
      },
    },
  }

  calendarMod.calendar(host)
  return { host, cal: providedCal, schedules, routes }
}

describe('cycle.ts & calendar.ts — adaptive cycle calibration and auto-relay reminders', () => {
  before(async () => {
    tmpDir = mkdtempSync(join(kinRoot, '.test-cycle-'))
    const bundle = async (entry, out) => {
      await build({
        entryPoints: [join(kinRoot, 'src', entry)],
        outfile: join(tmpDir, out),
        bundle: true,
        format: 'esm',
        platform: 'node',
        packages: 'external',
      })
      return import(join(tmpDir, out))
    }
    cycleMod = await bundle('cycle.ts', 'cycle.mjs')
    calendarMod = await bundle('calendar.ts', 'calendar.mjs')
  })

  after(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
  })

  it('cold-starts from prior, adapts via Bayesian/EWMA, and ignores missed-cycle or duplicate gaps', () => {
    const cold = cycleMod.estimateCycle({ history: ['2026-11-06'], priorDays: 28 })
    assert.equal(cold.estimatedDays, 28)
    assert.equal(cold.nextPredicted, '2026-12-04')
    assert.equal(cold.validIntervals, 0)
    assert.ok(cold.leadDays >= 2 && cold.leadDays <= 4)

    // Consistently longer 31-day observations smoothly calibrate upward toward 31d
    const adapted = cycleMod.estimateCycle({
      history: ['2026-08-01', '2026-09-01', '2026-10-02', '2026-11-02', '2026-12-03'],
      priorDays: 28,
    })
    assert.equal(adapted.validIntervals, 4)
    assert.equal(adapted.skippedGaps, 0)
    assert.ok(adapted.estimatedDays > 29.8 && adapted.estimatedDays <= 31.0, `got ${adapted.estimatedDays}`)
    assert.ok(adapted.stdDays < cold.stdDays)

    // Missed cycle (+56d) and short duplicate (+2d) do not drag mean away from ~28d
    const missed = cycleMod.estimateCycle({
      history: ['2026-01-01', '2026-01-03', '2026-01-29', '2026-03-26', '2026-04-23'],
      priorDays: 28,
    })
    assert.equal(missed.skippedGaps, 2)
    assert.equal(missed.validIntervals, 2) // 01-03..01-29 (26d) and 03-26..04-23 (28d)
    assert.ok(missed.estimatedDays >= 26.5 && missed.estimatedDays <= 28.5, `got ${missed.estimatedDays}`)
  })

  it('resolves recipient by nickname, transitions overdue cycles to due_unconfirmed without spamming, and relays on logCycle', async () => {
    const env = createFakeHost()
    const todayIso = new Date().toISOString().slice(0, 10)
    const pastStart = cycleMod.addDays(todayIso, -35) // 35 days ago with 28d prior -> 7 days overdue

    // Creating by nickname resolves cleanly to person:friend_b
    const created = await env.cal.addCycle({
      title: '定期健康周期',
      recipient: 'BuddyB',
      lastStart: pastStart,
      priorDays: 28,
      note: '提前备物资',
      by: 'kin',
    })
    assert.equal(created.recipient, 'person:friend_b')
    assert.equal(created.state, 'due_unconfirmed')
    assert.equal(created.reminderKind, 'followup')
    const followupId = created.reminderId
    assert.ok(followupId)
    assert.equal(env.cal.reminders().length, 1)

    // Repeated syncCycles while still overdue must NOT spam duplicate followup reminders
    await env.cal.syncCycles(new Date())
    assert.equal(env.cal.reminders().length, 1)
    assert.equal(env.cal.cycles()[0].reminderId, followupId)

    // reviewContext includes the overdue cycle with its ID
    const ctx = await env.cal.reviewContext(new Date())
    assert.match(ctx, new RegExp(`id=${created.id}`))
    assert.match(ctx, /已过推算日待确认/)

    // Logging a confirmed actual start date (yesterday) recalibrates and auto-arms next advance reminder
    const yesterday = cycleMod.addDays(todayIso, -1)
    const logged = await env.cal.logCycle(created.id, yesterday)
    assert.equal(logged.cycle.state, 'predicted')
    assert.equal(logged.cycle.reminderKind, 'advance')
    assert.notEqual(logged.cycle.reminderId, followupId)
    assert.equal(env.cal.reminders().length, 1)
    assert.ok(logged.cycle.nextPredicted > todayIso)

    // applyChanges supports kind='cycle' log idempotently
    const tomorrow = cycleMod.addDays(todayIso, 30)
    const applied = await env.cal.applyChanges('evt-cycle-1', [
      { kind: 'cycle', action: 'log', id: created.id, day: tomorrow },
    ])
    assert.equal(applied.applied, 1)
    assert.equal(applied.errors.length, 0)
    assert.ok(env.cal.cycles()[0].history.includes(tomorrow))
  })
})
