/**
 * Regression tests for autonomous creation quality, aesthetics, multi-file bounds,
 * workspace collection, DIY workbench pause/resume seeding, and upgraded creation briefs.
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = mkdtempSync(join(kinRoot, '.test-creation-upgrade-'))
const outDir = join(buildDir, 'dist')

let createMod
let ephemeralMod
let refsMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/steward/create.ts'),
      join(kinRoot, 'src/steward/ephemeral-runner.ts'),
      join(kinRoot, 'src/sensitive-refs.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  createMod = await import(pathToFileURL(join(outDir, 'steward/create.js')).href)
  ephemeralMod = await import(pathToFileURL(join(outDir, 'steward/ephemeral-runner.js')).href)
  refsMod = await import(pathToFileURL(join(outDir, 'sensitive-refs.js')).href)
})

after(() => {
  rmSync(buildDir, { recursive: true, force: true })
})

function recordPlanResults(calls) {
  return async (action, args) => {
    if (action !== 'plan-result') return { still_leased: [], resumable_reviews: [] }
    calls.push(args)
    const { result } = args
    return { state: result.state === 'produced' ? 'completed' : result.state, result }
  }
}

describe('Autonomous creation complexity, aesthetic craft & DIY workbench upgrades (steward/create.ts)', () => {
  it('raises bounded artifact limit to 48 and validates multi-file projects while rejecting 49', async (t) => {
    assert.deepEqual(createMod.artifactBounds, { min: 1, max: 48 })
    assert.equal(createMod.CREATION_EPHEMERAL_SCHEMA.properties.artifacts.maxItems, 48)

    const ws = realpathSync(mkdtempSync(join(tmpdir(), 'kin-create-48-')))
    t.after(() => rmSync(ws, { recursive: true, force: true }))
    mkdirSync(join(ws, 'src'), { recursive: true })
    const paths = []
    for (let i = 0; i < 32; i++) {
      const rel = i === 0 ? 'index.html' : `src/mod_${i}.js`
      writeFileSync(join(ws, rel), `// module ${i}\n`)
      paths.push(rel)
    }
    const ok = await createMod.inspectCreationOutputAsync(
      { summary: 'Rich modular web game', artifacts: paths, verification: ['node --check passed'], remaining: [] },
      ws, 'run-32', {},
    )
    assert.equal(ok.ok, true)
    assert.equal(ok.result.artifacts.length, 32)

    // 49 files exceeds the bounded cap.
    const tooMany = []
    for (let i = 0; i < 49; i++) {
      const rel = `src/extra_${i}.js`
      writeFileSync(join(ws, rel), `export const x = ${i}\n`)
      tooMany.push(rel)
    }
    const over = await createMod.inspectCreationOutputAsync(
      { summary: 'Too many files', artifacts: tooMany, verification: [], remaining: [] },
      ws, 'run-49', {},
    )
    assert.equal(over.ok, false)
    assert.equal(over.reason, 'invalid-result-shape')
  })

  it('collectWorkspaceFiles skips cache/dependency junk, prioritizes WORKBENCH.md/index.html/README.md, and traverses up to depth 6', (t) => {
    const ws = realpathSync(mkdtempSync(join(tmpdir(), 'kin-ws-collect-')))
    t.after(() => rmSync(ws, { recursive: true, force: true }))
    mkdirSync(join(ws, 'node_modules/pkg'), { recursive: true })
    mkdirSync(join(ws, '__pycache__'), { recursive: true })
    mkdirSync(join(ws, 'venv/bin'), { recursive: true })
    mkdirSync(join(ws, '.hidden'), { recursive: true })
    mkdirSync(join(ws, 'src/game/engine/physics/collision/shapes'), { recursive: true })
    mkdirSync(join(ws, 'assets/sprites'), { recursive: true })

    writeFileSync(join(ws, 'zeta.js'), 'console.log(1)\n')
    writeFileSync(join(ws, 'index.html'), '<!doctype html><html></html>\n')
    writeFileSync(join(ws, 'README.md'), '# Project\n')
    writeFileSync(join(ws, 'WORKBENCH.md'), '# Next sitting notes\n')
    writeFileSync(join(ws, 'empty.txt'), '')
    writeFileSync(join(ws, 'sensitive-creation-index.json'), '{}')
    writeFileSync(join(ws, 'helper.pyc'), 'bytecode')
    writeFileSync(join(ws, 'node_modules/pkg/index.js'), 'module.exports = {}\n')
    writeFileSync(join(ws, '__pycache__/mod.cpython-313.pyc'), 'bytecode')
    writeFileSync(join(ws, 'venv/bin/tool'), 'bin')
    writeFileSync(join(ws, '.hidden/secret.txt'), 'hidden')
    writeFileSync(join(ws, 'assets/sprites/hero.svg'), '<svg></svg>')
    writeFileSync(join(ws, 'src/game/engine/physics/collision/shapes/aabb.js'), 'export const hit = () => true\n')
    symlinkSync(join(ws, 'README.md'), join(ws, 'readme-link.md'))

    const files = createMod.collectWorkspaceFiles(ws, 48)
    assert.deepEqual(files.slice(0, 3), ['index.html', 'README.md', 'WORKBENCH.md'])
    assert.equal(files[3], 'zeta.js')
    assert.ok(files.includes('assets/sprites/hero.svg'))
    assert.ok(files.includes('src/game/engine/physics/collision/shapes/aabb.js'))
    assert.ok(!files.some(f => f.includes('node_modules') || f.includes('__pycache__') || f.includes('venv') || f.includes('.hidden')))
    assert.ok(!files.includes('empty.txt'))
    assert.ok(!files.includes('helper.pyc'))
    assert.ok(!files.includes('sensitive-creation-index.json'))
    assert.ok(!files.includes('readme-link.md'))

    // Under a tight maxFiles cap, priority entry & workbench files beat deep assets.
    const capped = createMod.collectWorkspaceFiles(ws, 3)
    assert.deepEqual(capped, ['index.html', 'README.md', 'WORKBENCH.md'])
  })

  it('upgrades briefFor, swarmBriefFor, and liveSwarmCreationBriefFor with aesthetics, DIY workbench pause/resume, self-testing, and voluntary lightness', () => {
    for (const owner of ['小光', '林星']) {
      const classic = createMod.briefFor(owner)
      const swarm = createMod.swarmBriefFor(owner)
      const live = createMod.liveSwarmCreationBriefFor(owner)

      for (const [name, text] of [['briefFor', classic], ['swarmBriefFor', swarm], ['liveSwarmCreationBriefFor', live]]) {
        assert.ok(text.includes(owner), `${name} must include dynamic owner`)
        assert.match(text, /多文件/, `${name} should encourage modular multi-file builds`)
        assert.match(text, /plan_steps/, `${name} should explain multi-step plan continuation`)
        assert.match(text, /WORKBENCH\.md/, `${name} should support workbench continuation notes`)
        assert.match(text, /配色|排版|动效/, `${name} should encourage aesthetic craft`)
        assert.match(text, /轻巧|随笔|小诗/, `${name} should keep light creative sketches voluntary`)
      }
      assert.match(classic, /node --check|自测/)
      assert.match(classic, /Web Audio|Canvas\/WebGL\/SVG/)
      assert.match(live, /总导演 Kin/)
      assert.match(live, /优先派给 Claude/)
      assert.match(live, /不必再拉 Codex 做正式复核/)
      assert.match(live, /断点续做/)
      assert.match(live, /node --check/)
      assert.match(live, /Web Audio|Canvas\/WebGL\/SVG/)
      assert.match(live, /buildCommand 仅用轻量脚本/)
    }
  })

  it('creationPrompt omits plan_steps for single-step plans and surfaces sanitized upstream outputs & seeded_from_steps for multi-step plans', () => {
    const single = createMod.creationPrompt({
      state: 'claimed',
      run: { id: 'r1', fence: 1 },
      plan: { id: 'p1', goal: 'Single step', steps: [{ id: 'only', actor: 'create', state: 'running', goal: 'do it' }] },
      step: { id: 'only', goal: 'do it' },
      brief: {},
    })
    assert.equal('plan_steps' in single, false)
    assert.equal('seeded_from_steps' in single, false)

    const multi = createMod.creationPrompt({
      state: 'claimed',
      run: { id: 'r2', fence: 1 },
      plan: {
        id: 'p_game',
        goal: 'Build multi-level puzzle game',
        steps: [
          {
            id: 'engine',
            actor: 'create',
            state: 'completed',
            goal: 'Core game engine and level parser',
            completion: 'Engine tests pass',
            depends_on: [],
            receipts: [{
              run_id: 'r1',
              state: 'completed',
              verified: true,
              summary: 'Built engine.js and level loader',
              checkpoint: '/synthetic/creations/p_game/s_engine',
              source_ids: ['src_should_be_stripped'],
              artifacts: [
                { artifact_id: 'a1', name: 'engine.js', path: '/synthetic/creations/p_game/s_engine/engine.js', bytes: 4200, source_ids: ['src_strip'] },
                { artifact_id: 'a_priv', name: 'priv.md', path: '/synthetic/creations/.kin-sensitive/p_game/s_engine/priv.md', bytes: 99, sensitive: true },
              ],
            }],
          },
          {
            id: 'audio_polish',
            actor: 'create',
            state: 'running',
            goal: 'Add Web Audio synth, levels and HUD',
            completion: 'Playable full game verified',
            depends_on: ['engine'],
          },
        ],
      },
      step: { id: 'audio_polish', goal: 'Add Web Audio synth, levels and HUD', depends_on: ['engine'] },
      brief: {},
    }, undefined, ['WORKBENCH.md', 'engine.js'], '小光', ['engine'])

    assert.ok(Array.isArray(multi.plan_steps))
    assert.equal(multi.plan_steps.length, 2)
    assert.deepEqual(multi.seeded_from_steps, ['engine'])
    assert.equal(multi.resuming_checkpoint, true)
    assert.deepEqual(multi.existing_workspace_files, ['WORKBENCH.md', 'engine.js'])
    const [upstream, current] = multi.plan_steps
    assert.equal(upstream.upstream_dependency, true)
    assert.equal(upstream.latest_receipt.summary, 'Built engine.js and level loader')
    assert.equal('source_ids' in upstream.latest_receipt, false)
    assert.equal(upstream.latest_receipt.artifacts.length, 1)
    assert.equal(upstream.latest_receipt.artifacts[0].name, 'engine.js')
    assert.equal('source_ids' in upstream.latest_receipt.artifacts[0], false)
    assert.equal(current.current, true)
  })

  it('classic creating() seeds empty downstream step workspace from completed upstream step without mutating upstream or overwriting existing edits', async (t) => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-multistep-classic-')))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    const creationsRoot = join(dataDir, 'KIN', 'creations')
    const planKey = 'p_' + Buffer.from('plan-multi', 'utf8').toString('hex')
    const step1Key = 's_' + Buffer.from('step-1', 'utf8').toString('hex')
    const step2Key = 's_' + Buffer.from('step-2', 'utf8').toString('hex')
    const step1Dir = join(creationsRoot, planKey, step1Key)
    const step2Dir = join(creationsRoot, planKey, step2Key)
    mkdirSync(join(step1Dir, 'src'), { recursive: true })
    writeFileSync(join(step1Dir, 'WORKBENCH.md'), '# Stage 1\n- Next: add warm lighting and tactile hover\n')
    writeFileSync(join(step1Dir, 'src/engine.js'), 'export const tick = () => 1\n')

    let beatFn
    const capturedTasks = []
    const planResults = []
    const host = {
      ctx: { effect: () => () => {}, get: () => undefined },
      config: { dataDir, pace: 1 },
      load: (_name, fallback) => structuredClone(fallback),
      save: () => {},
      log: () => {},
      model: { erased: new Set() },
      heartbeat: {
        every: (_name, fn) => { beatFn = fn },
        note: () => {},
        nudge: () => {},
      },
      mind: {
        call: async (action) => {
          if (action === 'plan-claim') {
            return {
              state: 'claimed',
              run: { id: 'run-step-2', fence: 1 },
              plan: {
                id: 'plan-multi',
                goal: 'Build multi-step web synth',
                steps: [
                  { id: 'step-1', actor: 'create', state: 'completed', goal: 'Build core', completion: 'Core built', receipts: [{ verified: true, summary: 'Core done' }] },
                  { id: 'step-2', actor: 'create', state: 'running', goal: 'Polish UI and audio', completion: 'UI done', depends_on: ['step-1'] },
                ],
              },
              step: { id: 'step-2', goal: 'Polish UI and audio', depends_on: ['step-1'] },
              brief: {},
            }
          }
          if (action === 'plan-renew') return { state: 'renewed' }
          return { ok: true }
        },
        run: recordPlanResults(planResults),
      },
    }

    let round = 0
    createMod.creating(host, async (task) => {
      round++
      capturedTasks.push(task)
      if (round === 1) {
        // Seeded files must already exist inside step-2 workspace!
        assert.equal(existsSync(join(task.cwd, 'WORKBENCH.md')), true)
        assert.equal(readFileSync(join(task.cwd, 'src/engine.js'), 'utf8'), 'export const tick = () => 1\n')
        // Edit step-2's copy in place; step-1 original must stay untouched.
        writeFileSync(join(task.cwd, 'src/engine.js'), 'export const tick = () => 2 // polished\n')
        writeFileSync(join(task.cwd, 'index.html'), '<!doctype html><html><body>synth</body></html>')
      }
      return {
        state: 'complete',
        session: `sess-step-2-${round}`,
        structured: { summary: 'Polished UI on top of step 1', artifacts: ['index.html', 'src/engine.js', 'WORKBENCH.md'], verification: ['ok'], remaining: [] },
      }
    })

    // Round 1: empty step-2 workspace gets seeded from step-1.
    const res1 = await beatFn()
    assert.equal(planResults.length, 1)
    assert.equal(planResults[0].result.state, 'produced', planResults[0].result.reason)
    assert.equal(res1.state, 'complete')
    assert.deepEqual(capturedTasks[0].readOnlyRoots, [step1Dir])
    assert.deepEqual(capturedTasks[0].exemptReadOnlyRoots, [step1Dir])
    assert.match(capturedTasks[0].prompt, /"seeded_from_steps":\["step-1"\]/)
    assert.match(capturedTasks[0].prompt, /"resuming_checkpoint":true/)
    assert.match(capturedTasks[0].prompt, /"plan_steps":/)
    assert.equal(readFileSync(join(step1Dir, 'src/engine.js'), 'utf8'), 'export const tick = () => 1\n')

    // Round 2: step-2 workspace already has polished edits -> MUST NOT overwrite them with step-1's older version!
    const res2 = await beatFn()
    assert.equal(planResults.length, 2)
    for (const [index, { run_id, result }] of planResults.entries()) {
      assert.equal(run_id, 'run-step-2')
      assert.equal(result.state, 'produced', result.reason)
      assert.equal(result.receipt.thread_id, 'sess-step-2-' + (index + 1))
      assert.equal(result.receipt.exit_code, 0)
      assert.equal(result.summary, 'Polished UI on top of step 1')
    }
    assert.equal(res2.state, 'complete')
    assert.equal(readFileSync(join(step2Dir, 'src/engine.js'), 'utf8'), 'export const tick = () => 2 // polished\n')
    assert.doesNotMatch(capturedTasks[1].prompt, /"seeded_from_steps":/)
  })

  it('4 GiB caps, collision-preserving upstream seeding, and visible copy error rollback (P1-07)', async (t) => {
    assert.equal(createMod.MAX_CREATION_TOTAL_BYTES, 4 * 1024 * 1024 * 1024)
    assert.equal(createMod.MAX_SEED_TOTAL_BYTES, 4 * 1024 * 1024 * 1024)

    const root = realpathSync(mkdtempSync(join(tmpdir(), 'kin-seed-collision-')))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const depA = join(root, 'depA')
    const depB = join(root, 'depB')
    const target = join(root, 'target')
    mkdirSync(depA, { recursive: true })
    mkdirSync(depB, { recursive: true })
    mkdirSync(target, { recursive: true })

    writeFileSync(join(depA, 'index.html'), '<h1>from A</h1>')
    writeFileSync(join(depA, 'WORKBENCH.md'), '# Notes A')
    writeFileSync(join(depB, 'index.html'), '<h1>from B</h1>')
    writeFileSync(join(depB, 'WORKBENCH.md'), '# Notes B')
    writeFileSync(join(depB, 'extra.js'), 'export const b = 2\n')

    const seeded = createMod.seedUpstreamWorkspace(
      [{ stepId: 'step-a', dir: depA }, { stepId: 'step-b', dir: depB }],
      target,
      48,
    )
    assert.deepEqual(seeded.seededSteps, ['step-a', 'step-b'])
    assert.equal(seeded.errors.length, 0)
    assert.equal(readFileSync(join(target, 'index.html'), 'utf8'), '<h1>from A</h1>')
    assert.equal(readFileSync(join(target, 'WORKBENCH.md'), 'utf8'), '# Notes A')
    assert.equal(readFileSync(join(target, '_upstream/step-b/index.html'), 'utf8'), '<h1>from B</h1>')
    assert.equal(readFileSync(join(target, '_upstream/step-b/WORKBENCH.md'), 'utf8'), '# Notes B')
    assert.equal(readFileSync(join(target, 'extra.js'), 'utf8'), 'export const b = 2\n')
    assert.equal(seeded.collisions.length, 2)
    const collected = createMod.collectWorkspaceFiles(target, 48)
    assert.ok(collected.includes('_upstream/step-b/index.html'))
    assert.ok(collected.includes('_upstream/step-b/WORKBENCH.md'))

    // Copy error must be logged, surfaced in errors, and NOT mark the dependency as seeded.
    const errTarget = join(root, 'err-target')
    mkdirSync(errTarget, { recursive: true })
    const logged = []
    let count = 0
    const failed = createMod.seedUpstreamWorkspace(
      [{ stepId: 'step-b', dir: depB }],
      errTarget,
      48,
      {
        onError: msg => logged.push(msg),
        copyFile: (src, dest) => {
          count++
          if (count === 2) throw Object.assign(new Error('disk error'), { code: 'EACCES' })
          writeFileSync(dest, readFileSync(src))
        },
      },
    )
    assert.deepEqual(failed.seededSteps, [])
    assert.equal(failed.errors.length, 1)
    assert.equal(failed.errors[0].code, 'EACCES')
    assert.equal(logged.length, 1)

    // Oversized file beyond maxBytes is recorded in skippedBytes and does not falsely mark step seeded.
    const budgetTarget = join(root, 'budget-target')
    mkdirSync(budgetTarget, { recursive: true })
    const overBudget = createMod.seedUpstreamWorkspace(
      [{ stepId: 'step-a', dir: depA }],
      budgetTarget,
      48,
      { maxBytes: 10 },
    )
    assert.deepEqual(overBudget.seededSteps, [])
    assert.ok(overBudget.skippedBytes.length >= 1)
  })

  it('tracks unchanged seeded upstream files in real SensitiveRefStore and purges them on upstream source deletion (P0-03)', async (t) => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-p0-03-erasure-')))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    const refs = new refsMod.SensitiveRefStore(dataDir)
    const creationsRoot = join(dataDir, 'KIN', 'creations')
    const planKey = 'p_' + Buffer.from('plan-p0-03', 'utf8').toString('hex')
    const step1Key = 's_' + Buffer.from('step-1', 'utf8').toString('hex')
    const step2Key = 's_' + Buffer.from('step-2', 'utf8').toString('hex')
    const step1Dir = join(creationsRoot, planKey, step1Key)
    const step2Dir = join(creationsRoot, planKey, step2Key)
    mkdirSync(step1Dir, { recursive: true })
    writeFileSync(join(step1Dir, 'WORKBENCH.md'), '# Unchanged inherited note\n')
    writeFileSync(join(step1Dir, 'data.json'), '{"seed":true}\n')
    writeFileSync(join(step1Dir, 'index.html'), '<h1>v1</h1>\n')

    const upstreamSource = 'src_upstream_alpha_0001'
    let beatFn
    const forgotHooks = []
    const planResults = []
    const host = {
      ctx: { effect: () => () => {}, get: () => undefined },
      config: { dataDir, pace: 1 },
      load: (_name, fallback) => structuredClone(fallback),
      save: () => {},
      log: () => {},
      model: { erased: new Set() },
      sensitiveRefs: refs,
      onForgot: fn => forgotHooks.push(fn),
      heartbeat: { every: (_name, fn) => { beatFn = fn }, note: () => {}, nudge: () => {} },
      mind: {
        call: async (action) => {
          if (action === 'plan-claim') {
            return {
              state: 'claimed',
              run: { id: 'run-p0-03', fence: 1 },
              plan: {
                id: 'plan-p0-03',
                goal: 'Staged DIY creation with erasure check',
                steps: [
                  { id: 'step-1', actor: 'create', state: 'completed', goal: 'Stage 1', completion: 'Done', receipts: [{ verified: true, summary: 'Stage 1 done' }] },
                  { id: 'step-2', actor: 'create', state: 'running', goal: 'Stage 2', completion: 'Done', depends_on: ['step-1'] },
                ],
              },
              step: { id: 'step-2', goal: 'Stage 2', depends_on: ['step-1'] },
              provenance: { input_source_ids: [upstreamSource] },
              brief: {},
            }
          }
          if (action === 'plan-renew') return { state: 'renewed' }
          return { ok: true }
        },
        run: recordPlanResults(planResults),
      },
    }

    createMod.creating(host, async (task) => {
      // Modify ONLY index.html; leave inherited WORKBENCH.md and data.json completely untouched!
      writeFileSync(join(task.cwd, 'index.html'), '<h1>v2 polished</h1>\n')
      return {
        state: 'complete',
        session: 'sess-p0-03',
        structured: {
          summary: 'Polished index.html',
          artifacts: ['index.html', 'WORKBENCH.md', 'data.json'],
          verification: ['ok'],
          remaining: [],
        },
      }
    })

    const res = await beatFn()
    assert.equal(planResults.length, 1)
    const [{ run_id, result }] = planResults
    assert.equal(run_id, 'run-p0-03')
    assert.equal(result.state, 'produced', result.reason)
    assert.equal(result.receipt.thread_id, 'sess-p0-03')
    assert.equal(result.receipt.exit_code, 0)
    assert.equal(result.summary, 'Polished index.html')
    assert.equal(res.state, 'complete')
    assert.equal(existsSync(join(step2Dir, 'WORKBENCH.md')), true)
    assert.equal(existsSync(join(step2Dir, 'data.json')), true)
    assert.equal(existsSync(join(step2Dir, 'index.html')), true)

    // Verify real SensitiveRefStore registered ALL files (including unchanged WORKBENCH.md & data.json).
    const entry = refs.listCreationEntries().find(d => d.dirPath === step2Dir)
    assert.ok(entry)
    assert.ok(entry.files['WORKBENCH.md']?.sourceIds.includes(upstreamSource))
    assert.ok(entry.files['data.json']?.sourceIds.includes(upstreamSource))
    assert.ok(entry.files['index.html']?.sourceIds.includes(upstreamSource))

    // Deleting upstreamSource MUST purge unchanged seeded files AND edited files from step-2 workspace!
    refs.purgeBySources([upstreamSource])
    assert.equal(existsSync(join(step2Dir, 'WORKBENCH.md')), false)
    assert.equal(existsSync(join(step2Dir, 'data.json')), false)
    assert.equal(existsSync(join(step2Dir, 'index.html')), false)
    assert.equal(existsSync(step2Dir), false)

    // Also verify: if executor throws immediately BEFORE writing anything after seeding, seeded files are still tracked & purged!
    const betaSource = 'src_upstream_beta_0002'
    const step3Key = 's_' + Buffer.from('step-3', 'utf8').toString('hex')
    const step3Dir = join(creationsRoot, planKey, step3Key)
    let beatAbort
    const abortHost = {
      ...host,
      heartbeat: { every: (_name, fn) => { beatAbort = fn }, note: () => {}, nudge: () => {} },
      mind: {
        ...host.mind,
        call: async (action) => {
          if (action === 'plan-claim') {
            return {
              state: 'claimed',
              run: { id: 'run-p0-03-abort', fence: 1 },
              plan: {
                id: 'plan-p0-03',
                goal: 'Abort before executor writes',
                steps: [
                  { id: 'step-1', actor: 'create', state: 'completed', goal: 'Stage 1', completion: 'Done', receipts: [{ verified: true, summary: 'Stage 1 done' }] },
                  { id: 'step-3', actor: 'create', state: 'running', goal: 'Stage 3', completion: 'Done', depends_on: ['step-1'] },
                ],
              },
              step: { id: 'step-3', goal: 'Stage 3', depends_on: ['step-1'] },
              provenance: { input_source_ids: [betaSource] },
              brief: {},
            }
          }
          if (action === 'plan-renew') return { state: 'renewed' }
          return { ok: true }
        },
      },
    }
    let executorCalls = 0
    createMod.creating(abortHost, async () => {
      executorCalls++
      throw Object.assign(new Error('executor-crashed-before-write'), { code: 'executor-crashed-before-write' })
    })
    const aborted = await beatAbort()
    assert.equal(executorCalls, 1)
    assert.equal(aborted.state, 'interrupted')
    assert.equal(aborted.reason, 'executor-crashed-before-write')
    assert.equal(planResults.length, 1, 'the interrupted step must not submit a result')
    assert.equal(existsSync(join(step3Dir, 'WORKBENCH.md')), true)
    refs.purgeBySources([betaSource])
    assert.equal(existsSync(join(step3Dir, 'WORKBENCH.md')), false)
    assert.equal(existsSync(step3Dir), false)
  })

  it('EphemeralSwarmRunner supports 24, 25, and 48 artifacts and rejects 49 (P1-06)', async (t) => {
    const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-ephemeral-48-')))
    t.after(() => rmSync(dataDir, { recursive: true, force: true }))
    const creationsDir = join(dataDir, 'KIN', 'creations')
    mkdirSync(creationsDir, { recursive: true })

    async function runCount(count, schema) {
      const runId = `run_ephem_${count}_${schema ? 'bounded' : 'default'}`
      const stepKey = `s_${count}_${schema ? 'b' : 'd'}`
      const ws = join(creationsDir, '.kin-sensitive', 'p_ephem', stepKey)
      mkdirSync(ws, { recursive: true })
      const names = Array.from({ length: count }, (_, i) => `f_${i}.txt`)
      let turn = 0
      const runner = new ephemeralMod.EphemeralSwarmRunner(dataDir, {
        stream() {
          turn++
          const blocks = turn === 1
            ? names.map((name, i) => ({
              type: 'tool-call', id: `w_${i}`, name: 'write',
              arguments: JSON.stringify({ path: name, content: `body-${i}` }),
            }))
            : [{
              type: 'tool-call', id: 'so_1', name: 'structured_output',
              arguments: JSON.stringify({ summary: 'done', artifacts: names, verification: ['ok'], remaining: [] }),
            }]
          return (async function* () {
            for (const block of blocks) yield { type: 'block-end', block }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
          })()
        },
      })
      return runner.run({
        runId,
        workId: runId,
        prompt: 'write files',
        sourceIds: ['src_ephem_1'],
        sensitiveSourceIds: ['src_ephem_1'],
        signal: new AbortController().signal,
        boundary: {
          dataDir, workspaceRoot: ws, writableRoots: [ws], readableRoots: [ws],
          exemptDirs: [ws], blockedDirs: [dataDir], strictIsolation: true,
          writeScope: 'strict-roots-only', allowShell: false, network: false,
          allowExternalEffects: false, tainted: 'wechat-sensitive', requireErasableStorage: true,
        },
        creation: {
          directory: creationsDir,
          planKey: 'p_ephem',
          stepKey,
          schema: schema ?? createMod.CREATION_SCHEMA,
        },
      })
    }

    for (const n of [24, 25, 48]) {
      const res = await runCount(n, createMod.CREATION_EPHEMERAL_SCHEMA)
      assert.equal(res.structured.artifacts.length, n)
    }
    await assert.rejects(runCount(2, { ...createMod.CREATION_SCHEMA, properties: {
      ...createMod.CREATION_SCHEMA.properties, summary: { type: 'string', minLength: 10 },
    } }), /invalid-tool-call/)
    // 49 fails with CREATION_EPHEMERAL_SCHEMA (maxItems=48) AND with CREATION_SCHEMA (default cap=48 in runner).
    await assert.rejects(runCount(49, createMod.CREATION_EPHEMERAL_SCHEMA), /invalid-tool-call|invalid-artifacts/)
    await assert.rejects(runCount(49, undefined), /invalid-artifacts/)
  })
})
