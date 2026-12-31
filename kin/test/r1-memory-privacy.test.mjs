import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { build } from 'esbuild'

const dir = mkdtempSync(join(import.meta.dirname, '.memory-'))
after(() => rmSync(dir, { recursive: true, force: true }))
const outfile = join(dir, 'api.mjs')
await build({ stdin: { resolveDir: join(import.meta.dirname, '../src'), contents: `
  export { operations } from './operations'
  export { Mind, timeoutOf } from './mind'
  export { ensureKinPreset, refreshImpressions } from './index'
` }, outfile, platform: 'node', bundle: true, format: 'esm', packages: 'external' })
const { operations, Mind, timeoutOf, ensureKinPreset, refreshImpressions } = await import(outfile)

function fixture(initial = []) {
  let disk = initial, forget
  const routes = new Map()
  const dispatch = operations({
    load: () => structuredClone(disk),
    save: (_, rows) => { disk = structuredClone(rows) },
    route: (path, handlers) => routes.set(path, handlers),
    onForgot: callback => { forget = callback },
    log: assert.fail,
  })
  async function start(name, handler) {
    const path = '/api/kin/' + name
    const ack = await dispatch(path, new Request('https://example.invalid' + path,
      { method: 'POST', body: JSON.stringify({ async: true }) }), handler)
    const { operationId } = await ack.json()
    await tick()
    return async () => (await routes.get('/api/kin/operations/' + operationId).GET()).json()
  }
  return { start, disk: () => disk, forget, routes }
}

test('sleep keeps live content only until erasure and bounds terminal snapshots', async () => {
  const result = { run_id: 'run', archived: 1, synthesized: 0, skipped: 0, status: 'complete',
    archive_proposed: [{ archive_id: 'archive', content: 'private-sample' }], synthesis_proposed: [{ content: 'derived' }] }
  const f = fixture(Array.from({ length: 55 }, (_, i) => ({ operationId: String(i), state: 'completed', result })))
  const poll = await f.start('memory/sleep/run', async () => result)
  assert.deepEqual((await poll()).result, result)
  assert.equal(f.disk().length, 50)
  assert.equal(f.disk()[0].operationId, '6')
  assert.deepEqual(f.disk().at(-1).result.archive_ids, ['archive'])
  assert.doesNotMatch(JSON.stringify(f.disk()), /private-sample|derived|content/)
  const restarted = fixture(f.disk())
  const url = '/api/kin/operations/' + (await poll()).operationId
  const snapshot = await (await restarted.routes.get(url).GET()).json()
  assert.deepEqual(snapshot.result.archive_proposed, [{ archive_id: 'archive' }])
  assert.doesNotMatch(JSON.stringify(snapshot), /private-sample|derived|content/)
  const gate = Promise.withResolvers()
  const late = await f.start('impressions/refresh', () => gate.promise)
  f.forget(['src_sample'])
  gate.resolve({ updatedOwnerEdited: [{ previous_text: 'private-sample' }] })
  await tick()
  assert.equal((await poll()).result, undefined)
  assert.equal((await late()).result, undefined)
  assert.ok(f.disk().every(row => !row.result))
})

test('all review continues dirty pages within one budget and saves live progress', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const f = fixture()
  const first = Promise.withResolvers()
  const gate = Promise.withResolvers()
  const modes = []
  const mind = { run: async (action, args, timeout, signal, progress) => {
    assert.equal(action, 'person-impressions-refresh')
    assert.equal(args.budget_ms, modes.length ? 180000 : 240000)
    assert.ok(timeoutOf(action) > args.budget_ms)
    modes.push(args.dirty_only)
    if (modes.length === 1) {
      progress('person:sample', 1, 1)
      await first.promise
    }
    if (modes.length === 2) await gate.promise
    const more = modes.length === 1
    return { state: more ? 'partial' : 'complete', batches_run: 2, remaining_dirty: more,
      remaining_people: Number(more), refreshed: more ? ['person:sample'] : [], skipped: more ? [] : ['person:sample'],
      details: [{ person_id: 'person:sample', outcome: more ? 'refreshed' : 'skipped', batches_run: 2, remaining_dirty: more }],
      rejected_upserts: more ? [{ reason: 'invalid-text' }] : [] }
  } }
  const poll = await f.start('impressions/refresh', (_, progress) => refreshImpressions(mind, [], undefined, { mode: 'all' }, progress))
  assert.equal((await poll()).progress.doneBatches, 1)
  t.mock.timers.tick(60_000)
  first.resolve()
  await tick()
  assert.equal((await poll()).state, 'running')
  assert.deepEqual(f.disk()[0].progress, { doneBatches: 2, processedPeople: 1, remainingPeople: 1, remainingDirty: true })
  gate.resolve()
  await tick()
  assert.deepEqual(modes, [false, true])
  const end = await poll()
  assert.equal(end.state, 'completed')
  assert.equal(end.result.batches_run, 4)
  assert.deepEqual(end.result.skipped, [])
  assert.equal(end.result.details.length, 1)
  assert.equal(end.result.details[0].batches_run, 4)
  assert.equal(end.result.details[0].remaining_dirty, false)
  assert.equal(end.result.details[0].outcome, 'refreshed')
  assert.equal(end.result.rejected_upserts[0].reason, 'invalid-text')
})

test('preview coalesces worker scans and ingest invalidates the cache', async () => {
  const mind = Object.create(Mind.prototype)
  let scans = 0
  mind.run = async action => { assert.equal(action, 'memory-sleep-preview'); return ++scans }
  mind.pipe = { call: async action => assert.equal(action, 'ingest') }
  assert.deepEqual(await Promise.all([mind.previewSleep(), mind.previewSleep()]), [1, 1])
  await mind.call('ingest')
  assert.equal(await mind.previewSleep(), 2)
  const pending = Promise.withResolvers()
  mind.invalidateSleepPreview()
  mind.run = async () => ++scans === 3 ? pending.promise : 'fresh'
  const beforeErasure = mind.previewSleep()
  mind.invalidateSleepPreview()
  const afterErasure = mind.previewSleep()
  pending.resolve('stale')
  assert.deepEqual(await Promise.all([beforeErasure, afterErasure]), ['fresh', 'fresh'])
  assert.equal(scans, 4)
})

test('transient resolution and selection failures do not signal a locked session', async () => {
  const services = {}
  const check = () => ensureKinPreset({ get: name => services[name] }, 'sample')
  assert.equal(await check(), 'transient-error')
  const offline = async () => { throw Error('offline') }
  services.sessionController = { resolveAgent: offline }
  services.agentPresets = { presetForSession: () => 'standard', select: offline }
  assert.equal(await check(), 'transient-error')
  services.sessionController.resolveAgent = async () => ({ agent: {} })
  assert.equal(await check(), 'transient-error')
  services.agentPresets.select = async () => { throw Object.assign(Error('locked'), { code: 'agent-preset/locked' }) }
  assert.equal(await check(), 'locked-other')
  services.agentPresets.presetForSession = () => undefined
  services.agentPresets.composedPreset = () => undefined
  assert.equal(await check(), 'transient-error')
  const presets = ['standard', 'kin']
  services.agentPresets.presetForSession = () => presets.shift()
  assert.equal(await check(), 'ok')
})
