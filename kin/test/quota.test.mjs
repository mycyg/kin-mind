import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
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
    for (const options of [{}, { probeClaude: trap, probeCodex: trap }]) {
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

    // Pure read-only probeCodexLocal runs without spawning subprocesses or network fetches, while Claude stays passive.
    const codexHome = mkdtempSync(join(buildDir, 'codex-local-zero-proc-'))
    const dayDir = join(codexHome, 'sessions', '2026', '12', '22')
    mkdirSync(dayDir, { recursive: true })
    writeFileSync(join(dayDir, 'rollout-2026-12-22T09-55-00-sample.jsonl'), JSON.stringify({
      timestamp: '2026-12-22T09:55:00Z',
      payload: {
        type: 'token_count',
        rate_limits: { limit_id: 'codex', primary: { used_percent: 24, window_minutes: 300, resets_at: '2026-12-22T14:55:00Z' } },
      },
    }) + '\n')
    const localTracker = quotaMod.createQuotaTracker({
      now: () => Date.parse('2026-12-22T10:00:00Z'),
      probeCodexLocal: () => quotaMod.readLatestCodexRollout(codexHome),
    })
    assert.equal(await localTracker.refresh(profiles.slice(2, 4), { force: true }), true)
    const [codexSnap, claudeSnap] = localTracker.snapshot(profiles.slice(2, 4))
    assert.equal(codexSnap.state, 'available')
    assert.equal(codexSnap.remainingPercent, 76)
    assert.equal(codexSnap.windows[0].source, 'local-session')
    assert.equal(claudeSnap.state, 'unknown')
    localTracker.dispose()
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
      probeCodexLocal: () => { offlineCalls++; return undefined },
    })
    assert.equal(await offline.refresh(profiles, { force: true }), false)
    assert.equal(offlineCalls, 0)
    tracker.dispose()
    offline.dispose()
  })

  it('readLatestCodexRollout picks newest valid rollout, skips empty files, rejects symlinks/hardlinks, and handles missing dirs safely', t => {
    // Missing directory is safe.
    assert.equal(quotaMod.readLatestCodexRollout(join(buildDir, 'missing-codex-home')), undefined)

    // Symlinked sessions root is rejected.
    const symlinkHome = mkdtempSync(join(buildDir, 'codex-sym-root-'))
    const outsideSessions = mkdtempSync(join(buildDir, 'codex-outside-'))
    mkdirSync(join(outsideSessions, '2026', '12', '22'), { recursive: true })
    writeFileSync(join(outsideSessions, '2026', '12', '22', 'rollout-outside.jsonl'), JSON.stringify({
      timestamp: '2026-12-22T12:00:00Z',
      payload: { type: 'token_count', rate_limits: { primary: { used_percent: 5, window_minutes: 300 } } },
    }) + '\n')
    symlinkSync(outsideSessions, join(symlinkHome, 'sessions'))
    assert.equal(quotaMod.readLatestCodexRollout(symlinkHome), undefined)

    // Real sessions tree with multiple dates, empty newer rollout, symlinked file/dir, hardlink, and >64KiB tail.
    const home = mkdtempSync(join(buildDir, 'codex-latest-'))
    const dOld = join(home, 'sessions', '2026', '12', '20')
    const dNew = join(home, 'sessions', '2026', '12', '22')
    mkdirSync(dOld, { recursive: true })
    mkdirSync(dNew, { recursive: true })

    const oldFile = join(dOld, 'rollout-2026-12-20T08-00-00-a.jsonl')
    writeFileSync(oldFile, JSON.stringify({
      timestamp: '2026-12-20T08:00:00Z',
      payload: { type: 'token_count', rate_limits: { primary: { used_percent: 91, window_minutes: 300 } } },
    }) + '\n')
    utimesSync(oldFile, new Date('2026-12-20T08:00:00Z'), new Date('2026-12-20T08:00:00Z'))

    // > 64 KiB file: stale record at head, fresher record in tail.
    const latestFile = join(dNew, 'rollout-2026-12-22T09-30-00-b.jsonl')
    const headRecord = JSON.stringify({
      timestamp: '2026-12-22T07:00:00Z',
      payload: { type: 'token_count', rate_limits: { primary: { used_percent: 99, window_minutes: 300 } } },
    })
    const padding = '{"type":"noise","text":"' + 'x'.repeat(70 * 1024) + '"}'
    const tailRecord = JSON.stringify({
      timestamp: '2026-12-22T09:30:00Z',
      payload: {
        type: 'token_count',
        rate_limits: {
          limit_id: 'codex',
          primary: { used_percent: 22, window_minutes: 300, resets_at: '2026-12-22T14:30:00Z' },
          secondary: { used_percent: 45, window_minutes: 10080, resets_at: '2026-12-29T00:00:00Z' },
        },
      },
    })
    writeFileSync(latestFile, `${headRecord}\n${padding}\n${tailRecord}\n`)
    utimesSync(latestFile, new Date('2026-12-22T09:30:00Z'), new Date('2026-12-22T09:30:00Z'))

    // Newer rollout file with no rate_limits must be skipped cleanly.
    const emptyLimits = join(dNew, 'rollout-2026-12-22T09-59-00-c.jsonl')
    writeFileSync(emptyLimits, JSON.stringify({
      timestamp: '2026-12-22T09:59:00Z',
      payload: { type: 'token_count', rate_limits: { primary: null, secondary: null, credits: { hasCredits: true } } },
    }) + '\n')
    utimesSync(emptyLimits, new Date('2026-12-22T09:59:00Z'), new Date('2026-12-22T09:59:00Z'))

    // Symlinked rollout file and symlinked date dir with newer timestamps must be rejected.
    const evilExternal = join(buildDir, 'evil-rollout.jsonl')
    writeFileSync(evilExternal, JSON.stringify({
      timestamp: '2026-12-22T11:59:00Z',
      payload: { type: 'token_count', rate_limits: { primary: { used_percent: 1, window_minutes: 300 } } },
    }) + '\n')
    symlinkSync(evilExternal, join(dNew, 'rollout-2026-12-22T11-59-00-symlink.jsonl'))
    symlinkSync(join(outsideSessions, '2026', '12', '22'), join(home, 'sessions', '2026', '12', '25'))

    // Hardlinked rollout file (nlink > 1) with newer timestamp must be rejected.
    const hardlinkSrc = join(buildDir, 'hardlink-src.jsonl')
    writeFileSync(hardlinkSrc, JSON.stringify({
      timestamp: '2026-12-22T11:58:00Z',
      payload: { type: 'token_count', rate_limits: { primary: { used_percent: 2, window_minutes: 300 } } },
    }) + '\n')
    linkSync(hardlinkSrc, join(dNew, 'rollout-2026-12-22T11-58-00-hardlink.jsonl'))

    const obs = quotaMod.readLatestCodexRollout(home)
    assert.ok(obs)
    assert.equal(obs.windows.find(w => w.window === '5h').remainingPercent, 78)
    assert.equal(obs.windows.find(w => w.window === 'weekly').remainingPercent, 55)
    assert.equal(obs.windows[0].source, 'local-session')

    // CODEX_HOME env var is honored when argument is omitted.
    const oldCodexHome = process.env.CODEX_HOME
    t.after(() => { if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome })
    process.env.CODEX_HOME = home
    assert.equal(quotaMod.readLatestCodexRollout().windows.find(w => w.window === '5h').remainingPercent, 78)
  })

  it('probeCodexLocal respects LOCAL_ROLLOUT_TTL_MS (3m) and MANUAL_DEBOUNCE_MS (2s)', async () => {
    let clock = Date.parse('2026-12-22T10:00:00Z')
    let calls = 0
    const tracker = quotaMod.createQuotaTracker({
      now: () => clock,
      probeCodexLocal: () => {
        calls++
        return {
          group: 'codex',
          windows: [{
            window: '5h',
            windowMinutes: 300,
            remainingPercent: 80 - calls,
            resetAt: '2026-12-22T15:00:00Z',
            observedAt: new Date(clock).toISOString(),
            source: 'local-session',
          }],
        }
      },
    })
    assert.equal(await tracker.refresh([profiles[2]]), true)
    assert.equal(calls, 1)
    assert.equal(tracker.snapshot([profiles[2]])[0].remainingPercent, 79)

    // Within 3-minute TTL, non-force refresh skips.
    clock += quotaMod.LOCAL_ROLLOUT_TTL_MS - 1_000
    assert.equal(await tracker.refresh([profiles[2]]), false)
    assert.equal(calls, 1)

    // After 3-minute TTL, non-force refresh runs again.
    clock += 1_000
    assert.equal(await tracker.refresh([profiles[2]]), true)
    assert.equal(calls, 2)
    assert.equal(tracker.snapshot([profiles[2]])[0].remainingPercent, 78)

    // Immediate forced refresh within 2s debounce skips, then runs after 2s.
    clock += quotaMod.MANUAL_DEBOUNCE_MS - 100
    assert.equal(await tracker.refresh([profiles[2]], { force: true }), false)
    assert.equal(calls, 2)
    clock += 100
    assert.equal(await tracker.refresh([profiles[2]], { force: true }), true)
    assert.equal(calls, 3)
    tracker.dispose()
  })

  it('persists observed quotas across tracker restart with 0o600 permissions, drops past resetAt on load, and ignores corrupt cache', async () => {
    const cacheDir = mkdtempSync(join(buildDir, 'quota-cache-'))
    const cachePath = join(cacheDir, 'swarm-state', 'quota-cache.json')
    let clock = Date.parse('2026-12-22T10:00:00Z')

    const t1 = quotaMod.createQuotaTracker({
      cachePath,
      now: () => clock,
      resolveBinary: p => `/synthetic/private-bin/${p.backend}`,
      probeAgy: async () => quotaMod.parseAgyUsageJson(JSON.stringify({
        command: {
          data: {
            groups: [{
              name: 'Gemini Models',
              buckets: [
                { window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-22T11:00:00Z' },
                { window: 'weekly', remaining_fraction: 0.65, reset_time: '2026-12-28T00:00:00Z' },
              ],
            }],
          },
        },
      }), new Date(clock).toISOString()),
    })

    await t1.refresh([profiles[0]], { force: true })
    // Passive Claude events (both 5h and opus weekly) & Codex stream.
    t1.observe(profiles[3], {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.4, resetsAt: '2026-12-22T11:00:00Z' },
    })
    t1.observe(profiles[3], {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day_opus', utilization: 0.25, resetsAt: '2026-12-28T00:00:00Z' },
    })
    t1.observe(profiles[2], {
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: 30, window_minutes: 300, resets_at: '2026-12-22T11:00:00Z' },
        secondary: { used_percent: 18, window_minutes: 10080, resets_at: '2026-12-29T00:00:00Z' },
      },
    })
    // Transient rate-limit then completion must persist cleared rate-limit.
    t1.markLimited(profiles[2], { stderr: 'retry-after: 300s', reason: 'rate-limit' })
    assert.equal(t1.snapshot([profiles[2]])[0].state, 'limited')
    t1.observeCompleted(profiles[2])
    assert.equal(t1.snapshot([profiles[2]])[0].state, 'available')
    t1.dispose()

    // Cache file uses 0o600 permissions and stores zero binary paths or stderr text.
    assert.equal(statSync(cachePath).mode & 0o777, 0o600)
    const rawCache = readFileSync(cachePath, 'utf8')
    assert.ok(!rawCache.includes('/synthetic/private-bin'))
    assert.ok(!rawCache.includes('retry-after'))

    // Restart 2 hours later (past 5h reset at 11:00Z, well past 90m MAX_STALE_AGE_MS, before weekly reset).
    clock = Date.parse('2026-12-22T12:00:00Z')
    const t2 = quotaMod.createQuotaTracker({
      cachePath,
      now: () => clock,
      resolveBinary: p => `/different/bin/${p.backend}`,
    })
    const snaps = t2.snapshot(profiles)
    const agyQ = snaps.find(s => s.specialistId === 'neon')
    const codexQ = snaps.find(s => s.specialistId === 'astra')
    const claudeQ = snaps.find(s => s.specialistId === 'opus')

    // Past 5h windows were dropped on load; future weekly windows survive restart!
    assert.equal(agyQ.state, 'available')
    assert.equal(agyQ.remainingPercent, 65)
    assert.deepEqual(agyQ.windows.map(w => w.window), ['weekly'])

    assert.equal(codexQ.state, 'available')
    assert.equal(codexQ.remainingPercent, 82)
    assert.deepEqual(codexQ.windows.map(w => w.window), ['weekly'])

    assert.equal(claudeQ.state, 'available')
    assert.equal(claudeQ.remainingPercent, 75)
    assert.deepEqual(claudeQ.windows.map(w => w.window), ['weekly'])
    t2.dispose()

    // Corrupt JSON and symlink cache files are ignored gracefully.
    writeFileSync(cachePath, '{not valid json')
    const tCorrupt = quotaMod.createQuotaTracker({ cachePath, now: () => clock })
    assert.equal(tCorrupt.snapshot([profiles[3]])[0].state, 'unknown')
    tCorrupt.dispose()

    const symCache = join(cacheDir, 'symlink-cache.json')
    symlinkSync(cachePath, symCache)
    const tSym = quotaMod.createQuotaTracker({ cachePath: symCache, now: () => clock })
    assert.equal(tSym.snapshot([profiles[3]])[0].state, 'unknown')
    tSym.dispose()
  })

  it('keeps future resetAt windows active past 90m MAX_STALE_AGE_MS, expires them at resetAt, and applies 90m cap when resetAt is absent', () => {
    let clock = Date.parse('2026-12-22T10:00:00Z')
    const tracker = quotaMod.createQuotaTracker({ now: () => clock })
    // Codex with both 5h (resets in 4h) and weekly (resets in 3d).
    tracker.observe(profiles[2], {
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: 40, window_minutes: 300, resets_at: '2026-12-22T14:00:00Z' },
        secondary: { used_percent: 20, window_minutes: 10080, resets_at: '2026-12-25T10:00:00Z' },
      },
    })
    // Claude passive event with NO resetAt.
    tracker.observe(profiles[3], {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.3 },
    })

    // At +91m (past 90m MAX_STALE_AGE_MS): future resetAt windows stay active; no-resetAt window becomes stale!
    clock += quotaMod.MAX_STALE_AGE_MS + 60_000
    const [codex91, claude91] = tracker.snapshot([profiles[2], profiles[3]])
    assert.equal(codex91.state, 'available')
    assert.equal(codex91.stale, false)
    assert.equal(codex91.remainingPercent, 60)
    assert.deepEqual(codex91.windows.map(w => [w.window, w.stale]), [['5h', false], ['weekly', false]])
    assert.equal(claude91.state, 'unknown')
    assert.equal(claude91.stale, true)

    // At 14:00:01Z (past 5h reset, before weekly reset): 5h becomes stale, weekly stays active!
    clock = Date.parse('2026-12-22T14:00:01Z')
    const [codexAfter5h] = tracker.snapshot([profiles[2]])
    assert.equal(codexAfter5h.state, 'available')
    assert.equal(codexAfter5h.stale, false)
    assert.equal(codexAfter5h.remainingPercent, 80)
    assert.deepEqual(codexAfter5h.windows.map(w => [w.window, w.stale]), [['5h', true], ['weekly', false]])

    // At 2026-12-25T10:00:01Z (past weekly reset too): all windows stale -> unknown.
    clock = Date.parse('2026-12-25T10:00:01Z')
    const [codexExpired] = tracker.snapshot([profiles[2]])
    assert.equal(codexExpired.state, 'unknown')
    assert.equal(codexExpired.stale, true)
    tracker.dispose()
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
        probeCodexLocal: () => undefined,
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

  it('orchestrator wires default probeCodexLocal, persists swarm-state/quota-cache.json across restarts, and disposes via ctx.effect', async t => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-orch-quota-persist-')))
    const codexHome = realpathSync(mkdtempSync(join(tmpdir(), 'kin-codex-home-')))
    t.after(() => {
      rmSync(dir, { recursive: true, force: true })
      rmSync(codexHome, { recursive: true, force: true })
    })

    const oldCodexHome = process.env.CODEX_HOME
    t.after(() => { if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome })
    process.env.CODEX_HOME = codexHome

    const futureReset = new Date(Date.now() + 6 * 3600_000).toISOString()
    const dayDir = join(codexHome, 'sessions', '2026', '12', '31')
    mkdirSync(dayDir, { recursive: true })
    writeFileSync(join(dayDir, 'rollout-2026-12-31T09-00-00-sample.jsonl'), JSON.stringify({
      timestamp: new Date().toISOString(),
      payload: {
        type: 'token_count',
        rate_limits: { limit_id: 'codex', primary: { used_percent: 27, window_minutes: 300, resets_at: futureReset } },
      },
    }) + '\n')

    const files = {
      'orchestrator.json': {
        swarmEnabled: true,
        configVersion: 1,
        specialists: [
          { id: 'astra', enabled: true, approvalMode: 'auto', backend: 'codex-cli', model: 'gpt-6.3-astra', strengths: '编码', weaknesses: '', notes: '' },
          { id: 'opus', enabled: true, approvalMode: 'auto', backend: 'claude-cli', model: 'opus', strengths: '架构', weaknesses: '', notes: '' },
        ],
      },
    }
    const effectDisposers = []
    const makeHost = () => ({
      config: { dataDir: dir },
      ctx: {
        get: () => undefined,
        on: () => () => {},
        effect: fn => { const d = fn(); if (typeof d === 'function') effectDisposers.push(d) },
      },
      sensitiveRefs: { resolveText: text => ({ text }), get: () => undefined, put: x => x, isSensitive: () => false, sourceIdsIn: () => [] },
      model: { erased: new Set(), routes: () => [], registerRouteProfile: () => {} },
      load: (k, d) => (k in files ? structuredClone(files[k]) : d),
      save: (k, v) => { files[k] = structuredClone(v) },
      log: () => {},
      route: () => {},
      body: async req => req.json(),
    })

    const orch1 = orchMod.createOrchestrator(makeHost(), {
      quotaProbes: { isExternalExecDisabled: () => false, probeAgy: async () => undefined },
    })
    assert.equal((await orch1.refreshQuota({ force: true })).accepted, true)
    const snap1 = orch1.quotaSnapshot().quotas
    assert.equal(snap1.find(q => q.specialistId === 'astra').remainingPercent, 73)
    assert.equal(snap1.find(q => q.specialistId === 'opus').state, 'unknown')
    assert.equal(statSync(join(dir, 'swarm-state', 'quota-cache.json')).mode & 0o777, 0o600)

    // Dispose via ctx.effect cleanly stops tracker.
    for (const d of effectDisposers.splice(0)) d()

    // Restart orchestrator with missing CODEX_HOME: persisted Codex quota loads immediately from quota-cache.json!
    process.env.CODEX_HOME = join(codexHome, 'absent')
    const orch2 = orchMod.createOrchestrator(makeHost(), {
      quotaProbes: { isExternalExecDisabled: () => false, probeAgy: async () => undefined },
    })
    const snap2 = orch2.quotaSnapshot().quotas
    assert.equal(snap2.find(q => q.specialistId === 'astra').remainingPercent, 73)
    for (const d of effectDisposers.splice(0)) d()
  })
})
