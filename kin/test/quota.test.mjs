import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, symlinkSync } from 'node:fs'
/**
 * Offline unit & integration tests for Swarm specialist subscription quota awareness
 * (quota.ts parsers/caching/TTL, orchestrator dynamic context/routes/config, and client helpers).
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = mkdtempSync(join(kinRoot, '.test-quota-'))
const outDir = join(buildDir, 'dist')

let quotaMod
let orchMod
let helpersMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/steward/quota.ts'),
      join(kinRoot, 'src/steward/orchestrator.ts'),
      join(kinRoot, 'src/client/steward/work-helpers.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  quotaMod = await import(pathToFileURL(join(outDir, 'steward/quota.js')).href)
  orchMod = await import(pathToFileURL(join(outDir, 'steward/orchestrator.js')).href)
  helpersMod = await import(pathToFileURL(join(outDir, 'client/steward/work-helpers.js')).href)
})

after(() => {
  rmSync(buildDir, { recursive: true, force: true })
})

describe('quota.ts parsers and model group mapping', () => {
  it('parses AGY usage JSON for both groups and maps model families cleanly without guessing unknown aliases', () => {
    const sample = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { window: 'weekly', remaining_fraction: 0.644, reset_time: '2026-12-28T01:04:31Z' },
                { window: '5h', remaining_fraction: 0.974, reset_time: '2026-12-22T14:24:44Z' },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                { window: 'weekly', remaining_fraction: 1 },
                { window: '5h', remaining_fraction: 0.18 },
              ],
            },
          ],
        },
      },
    })
    const groups = quotaMod.parseAgyUsageJson(sample, '2026-12-22T10:00:00Z')
    assert.equal(groups.size, 2)
    assert.equal(groups.get('Gemini Models').windows[0].remainingPercent, 64)
    assert.equal(groups.get('Gemini Models').windows[1].remainingPercent, 97)
    assert.equal(groups.get('Claude and GPT models').windows[1].remainingPercent, 18)

    assert.equal(quotaMod.agyGroupForModel('gemini-4-neon-xhigh'), 'Gemini Models')
    assert.equal(quotaMod.agyGroupForModel('claude-opus-5-5'), 'Claude and GPT models')
    assert.equal(quotaMod.agyGroupForModel('gpt-6.3-astra'), 'Claude and GPT models')
    assert.equal(quotaMod.agyGroupForModel('mystery-custom-alias'), undefined)
  })

  it('parses Codex stream & rollout rate_limits (100 - usedPercent) and never treats credits as subscription %', () => {
    const parseStream = event => {
      const profile = { backend: 'codex-cli', id: 'sample' }
      const tracker = quotaMod.createQuotaTracker({ now: () => Date.parse('2026-12-22T10:00:00Z') })
      tracker.observe(profile, event)
      const [quota] = tracker.snapshot([profile])
      return quota.state === 'unknown' ? undefined : quota
    }
    const stream = parseStream({
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent: 87, windowDurationMins: 10080, resetsAt: 1798322295 },
        secondary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797950000 },
        credits: { hasCredits: true, unlimited: false, balance: '5502.67' },
      },
    })
    assert.equal(stream.windows.length, 2)
    assert.deepEqual(
      stream.windows.map(w => [w.window, w.remainingPercent]),
      [['5h', 75], ['weekly', 13]],
    )

    // Rollout tail with only credits and no primary/secondary must return undefined (no fabricated %).
    const creditsOnly = parseStream({
      rateLimits: { limitId: 'codex', primary: null, secondary: null, credits: { hasCredits: true, balance: '500' } },
    })
    assert.equal(creditsOnly, undefined)

    const tail = JSON.stringify({
      timestamp: '2026-12-22T09:50:00Z',
      payload: { type: 'token_count', rate_limits: { limit_id: 'codex', primary: { used_percent: 63.0, window_minutes: 10080, resets_at: 1798322295 } } },
    })
    const local = quotaMod.parseCodexRolloutTail('partial-broken-line\n' + tail, '2026-12-22T10:00:00Z')
    assert.equal(local.windows[0].window, 'weekly')
    assert.equal(local.windows[0].remainingPercent, 37)
    assert.equal(local.windows[0].source, 'local-session')
  })

  it('parses passive Claude stream utilization and warning status', () => {
    const passive = quotaMod.parseClaudeRateLimitEvent({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.85, resetsAt: 1797955000 },
    }, '2026-12-22T10:05:00Z')
    assert.equal(passive.windows[0].window, '5h')
    assert.equal(passive.windows[0].remainingPercent, 15)
    assert.equal(passive.warning, true)

    // Warning without utilization must not fabricate a numeric percentage.
    const warnNoPct = quotaMod.parseClaudeRateLimitEvent({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour' },
    }, '2026-12-22T10:06:00Z')
    assert.equal(warnNoPct.windows.length, 0)
    assert.equal(warnNoPct.warning, true)
  })
})

describe('quota.ts caching, 30-min TTL, dedup, staleness, and offline guard', () => {
  const profiles = [
    { id: 'neon', enabled: true, backend: 'agy-cli', model: 'gemini-4-neon-xhigh', approvalMode: 'auto', strengths: '', weaknesses: '', notes: '' },
    { id: 'neon2', enabled: true, backend: 'agy-cli', model: 'claude-opus-5-5', approvalMode: 'auto', strengths: '', weaknesses: '', notes: '' },
    { id: 'astra', enabled: true, backend: 'codex-cli', model: 'gpt-6.3-astra', approvalMode: 'auto', strengths: '', weaknesses: '', notes: '' },
    { id: 'opus', enabled: true, backend: 'claude-cli', model: 'opus', approvalMode: 'auto', strengths: '', weaknesses: '', notes: '' },
    { id: 'task', enabled: true, backend: 'dsh-route', model: 'kin/task', approvalMode: 'auto', strengths: '', weaknesses: '', notes: '' },
  ]

  it('forced Claude and Codex refresh never executes Keychain, app-server, OAuth HTTP or retired probe hooks', async t => {
    const calls = []
    const trap = (...args) => { calls.push(args[0]); throw Error('unexpected active probe') }
    for (const key of ['spawn', 'execFile', 'execFileSync', 'spawnSync']) t.mock.method(childProcess, key, trap)
    t.mock.method(globalThis, 'fetch', trap)
    syncBuiltinESMExports()
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
    for (const options of [{}, { probeClaude: trap, probeCodex: trap, probeCodexLocal: trap }]) {
      let clock = Date.now()
      const tracker = quotaMod.createQuotaTracker({ ...options, now: () => clock })
      const targets = profiles.slice(2, 4)
      assert.equal(await tracker.refresh(targets, { force: true }), false)
      assert.deepEqual(tracker.snapshot(targets).map(q => q.state), ['unknown', 'unknown'])
      tracker.observe(targets[1], { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } })
      assert.equal(tracker.snapshot(targets)[1].state, 'limited')
      const observedAt = new Date(clock).toISOString()
      clock += quotaMod.MAX_STALE_AGE_MS + 1
      await tracker.refresh(targets, { force: true })
      const quota = tracker.snapshot(targets)[1]
      assert.equal(quota.state, 'unknown')
      assert.equal(quota.observedAt, observedAt)
    }
    assert.deepEqual(calls, [])
  })

  it('keeps model-specific weekly limits separate and applies the shared five-hour limit to both', () => {
    const tracker = quotaMod.createQuotaTracker()
    const opus = profiles[3], sonnet = { ...opus, id: 'sonnet', model: 'sonnet' }
    const observe = (rateLimitType, status) => tracker.observe(opus, {
      type: 'rate_limit_event', rate_limit_info: { rateLimitType, status, utilization: status === 'rejected' ? 1 : 0.2 },
    })
    const states = () => tracker.snapshot([opus, sonnet]).map(q => q.state)
    observe('seven_day_opus', 'rejected')
    assert.deepEqual(states(), ['limited', 'unknown'])
    observe('seven_day_opus', 'allowed')
    observe('five_hour', 'rejected')
    assert.deepEqual(states(), ['limited', 'limited'])
  })

  it('only reads the launched thread in the isolated home, rejecting linked files', () => {
    const dir = join(buildDir, 'sessions', '2026', '12', '22')
    mkdirSync(dir, { recursive: true })
    const thread = randomUUID()
    const other = randomUUID()
    const path = id => join(dir, 'rollout-sample-' + id + '.jsonl')
    const write = (id, used_percent) => writeFileSync(path(id), JSON.stringify({
      payload: { type: 'token_count', rate_limits: { primary: { used_percent, window_minutes: 300 } } },
    }))
    write(thread, 39)
    write(other, 100)
    const linked = randomUUID()
    symlinkSync(path(other), path(linked))
    assert.equal(quotaMod.readCodexRollout(buildDir, linked), undefined)
    assert.equal(quotaMod.readCodexRollout(buildDir, randomUUID()), undefined)
    const tracker = quotaMod.createQuotaTracker()
    tracker.observeRollout(profiles[2], quotaMod.readCodexRollout(buildDir, thread))
    assert.equal(tracker.snapshot(profiles)[2].remainingPercent, 61)
  })

  it('deduplicates concurrent probes, respects 30-min TTL, marks past-reset stale, and skips when offline', async () => {
    let clock = Date.parse('2026-12-22T10:00:00Z')
    let agyCalls = 0
    const tracker = quotaMod.createQuotaTracker({
      now: () => clock,
      probeAgy: async () => {
        agyCalls++
        await new Promise(r => setTimeout(r, 15))
        return quotaMod.parseAgyUsageJson(JSON.stringify({
          command: {
            data: {
              groups: [
                { name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-22T10:10:00Z' }, { window: 'weekly', remaining_fraction: 0.65 }] },
                { name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 0.15 }] },
              ],
            },
          },
        }), new Date(clock).toISOString())
      },
    })
    tracker.observe(profiles[2], { rate_limits: { primary: { used_percent: 60, window_minutes: 10080 } } })
    tracker.observe(profiles[3], { type: 'rate_limit_event', rate_limit_info: { utilization: 0.28, rateLimitType: 'seven_day_opus' } })

    // Overlapping refreshes share one probe per backend source (neon & neon2 share one agy probe!).
    await Promise.all([tracker.refresh(profiles), tracker.refresh(profiles)])
    assert.equal(agyCalls, 1)
    // Pure sync snapshot reflects all 3 backends + not-applicable for dsh-route.
    const snap1 = tracker.snapshot(profiles)
    assert.equal(snap1.find(s => s.specialistId === 'neon').remainingPercent, 65)
    assert.equal(snap1.find(s => s.specialistId === 'neon2').state, 'low')
    assert.equal(snap1.find(s => s.specialistId === 'astra').remainingPercent, 40)
    assert.equal(snap1.find(s => s.specialistId === 'opus').remainingPercent, 72)
    assert.equal(snap1.find(s => s.specialistId === 'task').state, 'not-applicable')

    // Within 30-min TTL, non-force refresh does not re-probe.
    clock += 15 * 60_000
    await tracker.refresh(profiles)
    assert.equal(agyCalls, 1)

    // 5h window resetAt (10:10Z) is now past -> stale=true, only weekly 65% remains active!
    const snap2 = tracker.snapshot([profiles[0]])[0]
    assert.equal(snap2.windows.find(w => w.window === '5h').stale, true)
    assert.equal(snap2.windows.find(w => w.window === 'weekly').stale, false)
    assert.equal(snap2.remainingPercent, 65)

    // After 30-min TTL passes, non-force refresh runs again.
    clock += 20 * 60_000
    await tracker.refresh(profiles)
    assert.equal(agyCalls, 2)

    // Offline mode runs zero probes.
    let offlineCalls = 0
    const offline = quotaMod.createQuotaTracker({
      isExternalExecDisabled: () => true,
      probeAgy: async () => { offlineCalls++; return undefined },
    })
    assert.equal(await offline.refresh(profiles, { force: true }), false)
    assert.equal(offlineCalls, 0)
    tracker.dispose()
    offline.dispose()
  })
})

describe('Orchestrator quota wiring & client restrained helpers', () => {
  it('exposes GET/POST quota routes, injects dynamic PromptContext, preserves legacy saveConfig, and formats UI badges cleanly', async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-orch-quota-')))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const routes = new Map()
    const promptContexts = []
    const files = {
      'orchestrator.json': {
        swarmEnabled: true,
        configVersion: 1,
        specialists: [
          { id: 'astra', enabled: true, approvalMode: 'auto', backend: 'codex-cli', model: 'gpt-6.3-astra', strengths: '严谨编码', weaknesses: '', notes: '' },
          { id: 'neon', enabled: true, approvalMode: 'auto', backend: 'agy-cli', model: 'gemini-4-neon-xhigh', strengths: '润色', weaknesses: '', notes: '' },
          { id: 'task', enabled: true, approvalMode: 'auto', backend: 'dsh-route', model: 'kin/task', strengths: '内部', weaknesses: '', notes: '' },
        ],
      },
    }
    const host = {
      config: { dataDir: dir },
      ctx: {
        get: (name) => {
          if (name === 'systemPrompt') return { context: (def) => { promptContexts.push(def); return () => {} } }
          if (name === 'tools') return { include: () => () => {}, guard: () => () => {} }
          return undefined
        },
        on: () => () => {},
      },
      sensitiveRefs: { resolveText: text => ({ text }), get: () => undefined, put: (x) => x, isSensitive: () => false, sourceIdsIn: () => [] },
      model: { erased: new Set(), routes: () => [], registerRouteProfile: () => {} },
      load: (k, d) => (k in files ? structuredClone(files[k]) : d),
      save: (k, v) => { files[k] = structuredClone(v) },
      log: () => {},
      route: (path, handlers) => routes.set(path, handlers),
      body: async (req) => req.json(),
    }

    const orch = orchMod.createOrchestrator(host, {
      synthetic: async req => {
        req.onCliEvent({ rate_limits: { primary: { used_percent: 81, window_minutes: 10080 } } })
        return { health: 'completed', code: 0, stdout: 'ok', stderr: '' }
      },
      quotaProbes: {
        isExternalExecDisabled: () => false,
        probeAgy: async () => new Map([
          ['Gemini Models', {
            group: 'Gemini Models',
            windows: [
              { window: '5h', windowMinutes: 300, remainingPercent: 84, observedAt: new Date().toISOString(), source: 'live-probe' },
              { window: 'weekly', windowMinutes: 10080, remainingPercent: 68, observedAt: new Date().toISOString(), source: 'live-probe' },
            ],
          }],
        ]),
      },
    })
    orch.registerRoutes(host)

    // Defaults ON for quotaAwareDispatch & showSpecialistQuota.
    assert.equal(orch.config().quotaAwareDispatch, true)
    assert.equal(orch.config().showSpecialistQuota, true)

    // Prompt includes concise quota principle when enabled.
    const promptOn = orch.buildMasterPrompt('做个小玩具', { workId: 'w1', folder: dir })
    assert.ok(promptOn.includes('余量宽裕'))

    // Trigger refresh via route and inspect GET snapshot.
    const postRes = await routes.get('/api/kin/orchestrator/quota/refresh').POST(new Request('http://localhost', { method: 'POST', body: '{}' }))
    assert.equal(postRes.accepted, true)
    await new Promise(r => setTimeout(r, 30))
    assert.equal(orch.quotaSnapshot().quotas.find(q => q.specialistId === 'astra').state, 'unknown')
    const dispatch = await orch.runSpecialistTool({
      workId: 'sample', generation: 1, room: orch.createRoom('sample', 1), isCurrent: () => true,
      sourceIds: () => [], signal: new AbortController().signal,
      boundary: { workspaceRoot: dir, dataDir: dir, readableRoots: [dir], writableRoots: [], writeScope: 'workspace-sandbox',
        strictIsolation: false, network: true, allowShell: false, allowExternalEffects: true },
    }, { specialistId: 'astra', prompt: 'inspect sample' })
    assert.equal(dispatch.health, 'completed')
    const snap = await routes.get('/api/kin/orchestrator/quota').GET()
    const astraQ = snap.quotas.find(q => q.specialistId === 'astra')
    const neonQ = snap.quotas.find(q => q.specialistId === 'neon')
    const taskQ = snap.quotas.find(q => q.specialistId === 'task')
    assert.equal(astraQ.remainingPercent, 19)
    assert.equal(astraQ.state, 'low')
    assert.equal(neonQ.remainingPercent, 68)
    assert.equal(taskQ.state, 'not-applicable')

    // Dynamic PromptContext serves live quotas for active non-sensitive work session only.
    const fakeBinding = {
      workId: 'w1', generation: 1, isCurrent: () => true,
      boundary: { workspaceRoot: dir, dataDir: dir, readableRoots: [dir], writableRoots: [], writeScope: 'workspace-sandbox', strictIsolation: false, network: true, allowShell: false, allowExternalEffects: true },
    }
    const dispose = orch.registerMasterTools(host.ctx, (sid) => sid === 'sess-1' ? fakeBinding : undefined)
    const quotaProvider = promptContexts.find(c => c.name === 'kin-swarm-quota')
    assert.ok(quotaProvider)
    const dynText = quotaProvider.text({ session: { id: 'sess-1' } })
    assert.ok(dynText.includes('astra：本周剩 19%'))
    assert.ok(dynText.includes('neon：5 小时剩 84%'))
    assert.ok(!dynText.includes('task：'))
    assert.equal(quotaProvider.text({ session: { id: 'unrelated-session' } }), '')

    // Toggling quotaAwareDispatch off hides both prompt principle & dynamic context without bumping seatRev.
    const revBefore = orch.seatStates({}).map(s => s.seatRev)
    const savedCfg = orch.saveConfig({ ...orch.config(), quotaAwareDispatch: false })
    assert.equal(savedCfg.quotaAwareDispatch, false)
    assert.equal(savedCfg.showSpecialistQuota, true)
    assert.deepEqual(orch.seatStates({}).map(s => s.seatRev), revBefore)
    assert.equal(quotaProvider.text({ session: { id: 'sess-1' } }), '')
    assert.ok(!orch.buildMasterPrompt('做个小玩具', { workId: 'w1', folder: dir }).includes('余量宽裕'))

    // Legacy client omitting quota flags preserves server values.
    const legacyPayload = { ...orch.config() }
    delete legacyPayload.quotaAwareDispatch
    delete legacyPayload.showSpecialistQuota
    const preserved = orch.saveConfig(legacyPayload)
    assert.equal(preserved.quotaAwareDispatch, false)
    assert.equal(preserved.showSpecialistQuota, true)
    dispose()

    // Client restrained UI helpers: <20% low warning, 20% normal, unknown/not-applicable hidden.
    assert.deepEqual(helpersMod.quotaBadge(astraQ), { text: '19%', low: true })
    assert.deepEqual(helpersMod.quotaBadge({ ...astraQ, state: 'available', remainingPercent: 20 }), { text: '20%', low: false })
    assert.equal(helpersMod.quotaBadge(taskQ), undefined)
    assert.equal(helpersMod.quotaInline(taskQ), '')
    assert.ok(helpersMod.quotaInline(neonQ).includes('5h 84%'))
    assert.ok(helpersMod.quotaTooltip('Gemini', neonQ).includes('每周剩余 68%'))
  })
})
