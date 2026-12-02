import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-heartbeat-pacing-'))
const outDir = join(tempRoot, 'dist')

let Heartbeat
let Reaching

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/heartbeat.ts'),
      join(kinRoot, 'src/contact/proactive.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  ;({ Heartbeat } = await import(pathToFileURL(join(outDir, 'heartbeat.js')).href))
  ;({ Reaching } = await import(pathToFileURL(join(outDir, 'contact/proactive.js')).href))
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('Heartbeat pacing and shared review-due tick', () => {
  it('avoids duplicate review-due calls on quiet minutes and kicks enrich directly when due', async () => {
    const calls = []
    let enrichmentDue = false
    const mind = {
      keepWorker() {},
      call: async (action, args) => {
        calls.push({ kind: 'call', action, args })
        if (action === 'review-due') return { action: false, enrichment: enrichmentDue, daily: false }
        return {}
      },
      run: async (action) => {
        calls.push({ kind: 'run', action })
        return { state: 'complete' }
      },
    }
    const hb = new Heartbeat(mind, () => false, () => {}, 1)
    hb.minute()
    await new Promise(r => setTimeout(r, 20))
    assert.deepEqual(
      calls.filter(c => c.action === 'review-due').length,
      1,
      'idle minute should only poll review-due once instead of separately for review and enrich',
    )
    assert.equal(calls.filter(c => c.action === 'review-enrichment').length, 0)

    calls.length = 0
    enrichmentDue = true
    hb.minute()
    await new Promise(r => setTimeout(r, 20))
    assert.equal(calls.filter(c => c.action === 'review-due').length, 1)
    assert.equal(calls.filter(c => c.action === 'review-enrichment').length, 1)
    hb.close()
  })

  it('throttles slow lanes via everyMinutes at real pace (>= 1) while running every tick at fast dev pace (< 1)', async () => {
    const mind = {
      keepWorker() {},
      call: async () => ({ action: false, enrichment: false, daily: false }),
      run: async () => ({ state: 'complete' }),
    }
    let slowRuns = 0
    const hbReal = new Heartbeat(mind, () => false, () => {}, 1)
    hbReal.every('creation', async () => { slowRuns++ }, { everyMinutes: 2 })
    hbReal.minute() // tick 0 -> runs
    await new Promise(r => setTimeout(r, 10))
    hbReal.minute() // tick 1 -> skipped
    await new Promise(r => setTimeout(r, 10))
    hbReal.minute() // tick 2 -> runs
    await new Promise(r => setTimeout(r, 10))
    assert.equal(slowRuns, 2)
    hbReal.close()

    let fastRuns = 0
    const hbFast = new Heartbeat(mind, () => false, () => {}, 0.01)
    hbFast.every('creation', async () => { fastRuns++ }, { everyMinutes: 2 })
    hbFast.minute()
    await new Promise(r => setTimeout(r, 10))
    hbFast.minute()
    await new Promise(r => setTimeout(r, 10))
    assert.equal(fastRuns, 2)
    hbFast.close()
  })
})

describe('Reaching contact-gate deduplication', () => {
  it('skips identical contact-gate reports on consecutive ticks and reports again when gate changes', async () => {
    const gateCalls = []
    let reachedToday = [new Date().toISOString()]
    const host = {
      log() {},
      ctx: { get: () => undefined },
      conversations: () => ({}),
      mind: {
        call: async (action, facts) => {
          gateCalls.push({ action, facts })
          if (action === 'candidate') return { eligible: false, reason: 'nothing-ready' }
          return {}
        },
      },
    }
    const rules = {
      enabled: true, quietStart: 0, quietEnd: 0, minGapMinutes: 0, maxPerDay: 1, waitForReply: false, timeZone: 'UTC',
    }
    const reaching = new Reaching(
      host,
      () => ({ people: [{ id: 'person:person_a', name: 'Owner', proactive: true }], groups: [] }),
      () => rules,
      () => ({ heard: '2026-01-01T00:00:00Z', reached: reachedToday }),
      () => {},
      { send: async () => {} },
      {},
    )

    assert.equal((await reaching.round()).reason, 'enough-today')
    assert.equal((await reaching.round()).reason, 'enough-today')
    assert.equal(gateCalls.filter(c => c.action === 'contact-gate').length, 1, 'identical gate state should not spam Core every minute')

    reachedToday = []
    await reaching.round()
    const gates = gateCalls.filter(c => c.action === 'contact-gate')
    assert.equal(gates.length, 2, 'cleared gate must be reported to Core')
    assert.equal(gates[0].facts.reason, 'enough-today')
    assert.equal(gates[1].facts.reason, null)
  })
})
