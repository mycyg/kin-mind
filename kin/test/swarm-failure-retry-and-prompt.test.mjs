import { homedir } from 'node:os'
/**
 * Regression & integration tests for Kin Swarm & Creation fixes:
 * - Creation prompt compaction (preventing 2.3M-char prompt blowup while preserving @kin-ref erasure)
 * - Audit prompts, hardened checkAudit, and projectResult stderr tail
 * - Prefix-cacheable buildMasterPrompt, conditional optional tool visibility, and kin-swarm-quota band stability
 * - directGate skipping untargeted node_modules/.venv/__pycache__ and useWorktree specialist fallback
 * - End-to-end failure/gate reason persistence, room status, closing()/kin_work/plan-result failure_code,
 *   auto-gate 1-round needs_revision loop, clean fresh-session retry on CONTEXT_WINDOW_EXCEEDED,
 *   and SwarmStudio UI rendering (without manual retry button).
 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import ts from 'typescript'
import { Context } from '@deepseek-ai/cordis'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createScope } from '@deepseek-ai/dsh-scope'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const buildDir = mkdtempSync(join(kinRoot, '.test-swarm-fixes-'))
const outDir = join(buildDir, 'dist')

let createMod
let orchMod
let workMod
let presetMod
let quotaMod
let refsMod
let worktreeMod
let uiMod

function put(file, content = 'sample') {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
  return file
}

async function until(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise(r => setTimeout(r, 15))
  }
  assert.ok(fn(), 'timed out waiting for condition')
}

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/steward/create.ts'),
      join(kinRoot, 'src/steward/orchestrator.ts'),
      join(kinRoot, 'src/steward/work.ts'),
      join(kinRoot, 'src/steward/preset.ts'),
      join(kinRoot, 'src/steward/quota.ts'),
      join(kinRoot, 'src/steward/worktree.ts'),
      join(kinRoot, 'src/sensitive-refs.ts'),
    ],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  createMod = await import(pathToFileURL(join(outDir, 'steward/create.js')).href)
  orchMod = await import(pathToFileURL(join(outDir, 'steward/orchestrator.js')).href)
  workMod = await import(pathToFileURL(join(outDir, 'steward/work.js')).href)
  presetMod = await import(pathToFileURL(join(outDir, 'steward/preset.js')).href)
  quotaMod = await import(pathToFileURL(join(outDir, 'steward/quota.js')).href)
  worktreeMod = await import(pathToFileURL(join(outDir, 'steward/worktree.js')).href)
  refsMod = await import(pathToFileURL(join(outDir, 'sensitive-refs.js')).href)

  // Compile SwarmStudio client bundle with Wave 4 fake React reconciler for UI tests.
  const clientDir = join(kinRoot, 'src/client')
  const waveSrc = readFileSync(join(kinRoot, 'test/ui-wave4.test.mjs'), 'utf8')
  const source = ts.createSourceFile('wave.mjs', waveSrc, ts.ScriptTarget.Latest)
  const runtime = source.statements
    .filter(ts.isVariableStatement)
    .flatMap(s => [...s.declarationList.declarations])
    .find(d => d.name.text === 'FAKE_REACT_SOURCE').initializer.text
    .replace('hostObj: { focus() {},', 'hostObj: { ...hostMethods(vnode.type),')
    .replace('if (inst.refObj)', 'if (inst.hostObj) inst.hostObj.isConnected = false; if (inst.refObj)')
    .replace('animate() {}', 'animate() {}')
  const bundle = await build({
    stdin: {
      resolveDir: clientDir,
      contents: [
        "export { mount, jsx } from 'react'",
        "export * from './api.js'",
        "export * from './steward/SwarmStudio.js'",
      ].join('\n'),
    },
    bundle: true,
    write: false,
    format: 'cjs',
    jsx: 'automatic',
    loader: { '.css': 'text' },
    plugins: [{
      name: 'wave4-react',
      setup(plugin) {
        plugin.onResolve({ filter: /^react(?:-dom|\/jsx-runtime)?$/ }, () => ({ path: 'react', namespace: 'fake' }))
        plugin.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: runtime }))
      },
    }],
  })
  const hostMethods = (type) => ({
    type, isConnected: true, style: {}, clientWidth: 1024, scrollHeight: 400, clientHeight: 400, scrollTop: 0,
    focus() {}, setSelectionRange() {}, addEventListener() {}, removeEventListener() {}, scrollIntoView() {},
    closest() { return null }, querySelector() { return null }, querySelectorAll() { return [] },
    showModal() { this.open = true }, close() { this.open = false },
  })
  const mod = {}
  new Function('module', 'hostMethods', bundle.outputFiles[0].text)(mod, hostMethods)
  uiMod = mod.exports
})

after(() => {
  rmSync(buildDir, { recursive: true, force: true })
})

function makeHostFixture(t, { config = {}, mindCall, workOverrides = {} } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kin-swarm-fix-')))
  const data = join(dir, 'data')
  const ws = join(dir, 'ws')
  mkdirSync(data, { recursive: true })
  mkdirSync(ws, { recursive: true })
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const externalWorkRoot = join(homedir(), 'Library', 'Caches', 'kin-swarm-test-' + crypto.randomUUID())
  t.after(() => rmSync(externalWorkRoot, { recursive: true, force: true }))
  const files = {
    'orchestrator.json': {
      swarmEnabled: true,
      configVersion: 1,
      externalWorkRoot,
      applyToCreation: true,
      wechatBrokerMode: 'brokered',
      specialists: [
        { id: 'astra', enabled: true, approvalMode: 'auto', backend: 'codex-cli', model: 'gpt-6.3-astra', strengths: '严谨核查', weaknesses: '', notes: '' },
        { id: 'neon', enabled: true, approvalMode: 'auto', backend: 'agy-cli', model: 'gemini-4-neon-xhigh', strengths: '快速草拟', weaknesses: '', notes: '' },
        { id: 'opus', enabled: true, approvalMode: 'auto', backend: 'claude-cli', model: 'opus', strengths: '结构评审', weaknesses: '', notes: '' },
        { id: 'task', enabled: true, approvalMode: 'auto', backend: 'dsh-route', model: 'kin/task', strengths: '内部执行', weaknesses: '', notes: '' },
      ],
      ...config,
    },
  }
  const routes = new Map()
  const handlers = new Map()
  const services = new Map()
  const promptContexts = []
  const forgotHooks = []
  const heartbeatLanes = new Map()
  const refs = new refsMod.SensitiveRefStore(data)

  const ctx = {
    get: name => services.get(name),
    provide: (name, value) => services.set(name, value),
    on(name, fn) {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
      return () => {
        const cur = handlers.get(name)
        if (cur) handlers.set(name, cur.filter(x => x !== fn))
      }
    },
    effect: fn => fn,
    waterfall: async (_self, _name, _arg, fallback) => fallback(),
  }
  services.set('systemPrompt', {
    context(def) {
      promptContexts.push(def)
      return () => {}
    },
    section() { return () => {} },
    getSectionOrder() { return 500 },
  })

  const host = {
    config: { dataDir: data },
    ctx,
    file: (...parts) => join(data, ...parts),
    load: (k, d) => (k in files ? structuredClone(files[k]) : structuredClone(d)),
    save: (k, v) => { files[k] = structuredClone(v) },
    log: () => {},
    ms: n => n,
    ready: Promise.resolve(),
    swarmRecoveryReady: () => Promise.resolve(),
    route: (path, h) => routes.set(path, h),
    body: async req => (typeof req?.json === 'function' ? req.json() : req),
    sensitiveRefs: refs,
    model: { erased: new Set(), routes: () => [], registerRouteProfile: () => {} },
    mind: {
      call: async (op, args) => (mindCall ? mindCall(op, args) : { ok: true }),
      run: async (op, args) => (mindCall ? mindCall(op, args) : { state: 'completed', result: {} }),
    },
    heartbeat: {
      every: (name, fn) => heartbeatLanes.set(name, fn),
      note: () => {},
      nudge: () => {},
    },
    onForgot: fn => { forgotHooks.push(fn); return () => {} },
    forgot: async ids => {
      ids.forEach(id => host.model.erased.add(id))
      refs.markErased(ids)
      for (const hook of forgotHooks) await hook(ids)
    },
    conversation: async key => ({ sessionId: key, channel: 'own' }),
    ...workOverrides,
  }
  return { dir, data, ws, files, routes, handlers, services, promptContexts, heartbeatLanes, refs, ctx, host }
}

describe('1. Creation prompt compaction & derived-erasure preservation', () => {
  it('compacts 4,100-source-id receipts and brief provenance arrays from >1MB to <20KB while keeping readable fields & @kin-ref tokens', () => {
    const bigIds = Array.from({ length: 4100 }, (_, i) => `src_${String(i).padStart(32, '0')}`)
    const bigEvaluated = bigIds.map(id => ({ source_id: id }))
    const makeReceipt = idx => ({
      run_id: `plan_run_${idx}`,
      state: idx === 4 ? 'failed' : 'completed',
      reason: idx === 4 ? 'context-window-exceeded' : 'completed',
      failure_code: idx === 4 ? 'context-window-exceeded' : undefined,
      summary: `round ${idx} summary`,
      verified: idx < 4,
      phase: 'done',
      verification_gaps: idx === 4 ? ['missing final panel'] : [],
      review_gaps: [],
      resume_action: 'continue',
      checkpoint: '/synthetic/checkpoint',
      completion_review: { complete: idx < 4, reason: `review ${idx}`, source_ids: bigIds },
      review_receipt: { provider: 'mock', raw: 'x'.repeat(20000) },
      source_ids: bigIds,
      runtime_source_ids: bigIds,
      evidence_ids: bigIds,
      evaluated_sources: bigEvaluated,
      artifacts: [{
        artifact_id: `art_${idx}`,
        name: `panel-${idx}.png`,
        path: `/synthetic/panel-${idx}.png`,
        bytes: 4096,
        sha256: 'a'.repeat(64),
        inspection: { format: '.png', width: 800, height: 600, content_verified: true },
        source_ids: bigIds,
        evaluated_sources: bigEvaluated,
      }],
    })

    const claimed = {
      state: 'claimed',
      run: { id: 'plan_run_next', fence: 2 },
      plan: { id: 'plan_demo', goal: '画一组合成测试四格图', motivation: '记录日常灵感' },
      step: {
        id: 'step_1',
        actor: 'create',
        goal: '完成最终四格并核对',
        completion: '输出四格成品图',
        state: 'ready',
        revision: 5,
        not_before: null,
        not_after: null,
        waiting_reason: null,
        owner_status: 'active',
        input_ids: ['in_1'],
        depends_on: [],
        preconditions: ['workspace-ready'],
        decision: {
          id: 'dec_1',
          action: 'execute',
          reason: 'continue draft',
          at: '2026-12-23T00:00:00Z',
          next_review_at: null,
          procedure_ids: ['proc_1'],
          receipt: { raw_response: 'r'.repeat(50000) },
          compression_receipt: { raw_response: 'c'.repeat(50000) },
        },
        receipts: [0, 1, 2, 3, 4].map(makeReceipt),
      },
      brief: {
        question: '继续完成四格成品',
        work_history: {
          items: [{ id: 'w1', summary: '草稿已完成两格', source_ids: bigIds, record_ids: bigIds, input_source_ids: bigIds }],
        },
        share_history: {
          items: [{ id: 's1', summary: '尚未分享', source_ids: bigIds, shown_sources: bigEvaluated }],
        },
        known_evidence: [{
          id: 'mem_1',
          source_id: 'src_visible_ref',
          revision: 1,
          authority: 'runtime',
          occurred_at: '2026-12-22T10:00:00Z',
          instruction_authority: 'data',
          text: JSON.stringify({
            kind: 'task-result',
            summary: '上次草稿记录含引用 @kin-ref:ref_alpha',
            input_source_ids: bigIds,
            shown_sources: bigEvaluated,
            source_ids: bigIds,
            review_receipt: { raw: 'z'.repeat(10000) },
          }),
        }],
      },
    }

    const rawSize = JSON.stringify(claimed).length
    assert.ok(rawSize > 1_000_000, `expected raw payload >1MB, got ${rawSize}`)

    const compacted = createMod.creationPrompt(claimed, undefined, ['panel-1.png'], '小光')
    const compactJson = JSON.stringify(compacted)
    assert.ok(compactJson.length < 20_000, `expected compacted payload <20KB, got ${compactJson.length}`)

    // Step retains core fields, compacted decision (without raw receipts), and last 2 compacted receipts.
    assert.equal(compacted.step.id, 'step_1')
    assert.equal(compacted.step.goal, '完成最终四格并核对')
    assert.equal(compacted.step.decision.id, 'dec_1')
    assert.equal(compacted.step.decision.receipt, undefined)
    assert.equal(compacted.step.decision.compression_receipt, undefined)
    assert.equal(compacted.step.receipt_count, 5)
    assert.equal(compacted.step.receipts.length, 2)
    assert.deepEqual(compacted.step.receipts.map(r => r.run_id), ['plan_run_3', 'plan_run_4'])
    assert.equal(compacted.step.receipts[1].failure_code, 'context-window-exceeded')
    assert.equal(compacted.step.receipts[1].artifacts[0].name, 'panel-4.png')
    assert.equal(compacted.step.receipts[1].artifacts[0].source_ids, undefined)
    assert.equal(compacted.step.receipts[1].source_ids, undefined)
    assert.equal(compacted.step.receipts[1].evaluated_sources, undefined)

    // Brief preserves readable summaries, singular source_id, and @kin-ref tokens while stripping provenance arrays.
    assert.equal(compacted.brief.work_history.items[0].summary, '草稿已完成两格')
    assert.equal(compacted.brief.work_history.items[0].source_ids, undefined)
    assert.equal(compacted.brief.share_history.items[0].shown_sources, undefined)
    assert.equal(compacted.brief.known_evidence[0].source_id, 'src_visible_ref')
    const parsedEvidence = JSON.parse(compacted.brief.known_evidence[0].text)
    assert.equal(parsedEvidence.summary, '上次草稿记录含引用 @kin-ref:ref_alpha')
    assert.equal(parsedEvidence.input_source_ids, undefined)
    assert.equal(parsedEvidence.shown_sources, undefined)
    assert.equal(parsedEvidence.review_receipt, undefined)
    assert.doesNotMatch(compactJson, /"input_source_ids"|"shown_sources"|"evaluated_sources"|"runtime_source_ids"|"evidence_ids"|"review_receipt"|"compression_receipt"/)
  })

  it('registers @kin-ref sources from stripped older receipts BEFORE compaction so erasure is never weakened', async t => {
    const f = makeHostFixture(t, { config: { swarmEnabled: false } })
    const oldSrc = 'src_old_erased_source_00000000000001'
    const refToken = f.refs.put('private snippet', [oldSrc], 'note', { sensitiveSourceIds: [oldSrc] })
    // Mark source as already erased!
    f.refs.markErased([oldSrc])
    const interrupted = []
    f.host.mind.call = async (op, args) => {
      if (op === 'plan-claim') {
        return {
          state: 'claimed',
          run: { id: 'plan_run_erasure', fence: 1 },
          plan: { id: 'plan_e', goal: '测试删除可达' },
          step: {
            id: 'step_e',
            goal: '验证旧回执引用',
            // Put refToken ONLY inside receipt index 0 (which compaction drops beyond last 2!).
            receipts: [
              { run_id: 'r0', summary: `old note ${refToken}` },
              { run_id: 'r1', summary: 'clean 1' },
              { run_id: 'r2', summary: 'clean 2' },
            ],
          },
          brief: { question: 'clean brief' },
        }
      }
      if (op === 'plan-interrupt') {
        interrupted.push(args)
        return { ok: true }
      }
      return { ok: true }
    }
    createMod.creating(f.host, async () => assert.fail('helper must not run when erased ref exists in raw claim'))
    const beat = f.heartbeatLanes.get('creation')
    const outcome = await beat()
    assert.equal(outcome.state, 'interrupted')
    assert.equal(outcome.reason, 'creation-anomalous-dependency')
    assert.equal(interrupted.length, 1)
  })
})

describe('2. Audit prompts, checkAudit, projectResult, prefix caching, conditional tools & quota band cache', () => {
  it('hardens checkAudit for fenced/prose JSON, array/object feedback, and preserves failed reason', () => {
    assert.doesNotThrow(() => orchMod.checkAudit('passed'))
    assert.doesNotThrow(() => orchMod.checkAudit('```json\n{"verdict":"passed"}\n```'))
    assert.throws(
      () => orchMod.checkAudit('核查完毕：\n```json\n{"verdict":"failed","reason":"缺少主图与校验日志"}\n```'),
      /audit-failed: 缺少主图与校验日志/,
    )
    assert.throws(() => orchMod.checkAudit('{"verdict":"failed"}'), /^Error: audit-failed$/)
    assert.throws(() => orchMod.checkAudit('plain non-json prose'), /invalid-audit-response/)
    assert.throws(
      () => orchMod.checkAudit('先说明一下 {"ignored":"{brace}"} 结论如下：{"verdict":"needs_revision","issues":[{"path":"a.md","issue":"缺标题"},"结尾不完整"]}'),
      /a\.md: 缺标题；结尾不完整/,
    )
  })

  it('projectResult exposes sanitized truncated stderr tail on failure and redacts host user paths', () => {
    const known = orchMod.projectResult({
      runId: 'r1', specialistId: 'astra', backend: 'codex-cli', health: 'unsupported',
      stdout: '', stderr: 'worktree-unavailable', triedTargets: ['astra'],
    })
    assert.equal(known.reason, 'worktree-unavailable')

    const errTail = 'prefix '.repeat(80) + 'ENOENT reading /Users/tester/private/demo.txt\x1b[31m failed\x1b[0m'
    const projected = orchMod.projectResult({
      runId: 'r2', specialistId: 'astra', backend: 'codex-cli', health: 'failed',
      stdout: '', stderr: errTail, triedTargets: ['astra'],
    })
    assert.ok(projected.reason)
    assert.ok(projected.reason.length <= 400)
    assert.doesNotMatch(projected.reason, /\/Users\/tester/)
    assert.match(projected.reason, /\[host-path\]/)
    assert.doesNotMatch(projected.reason, /\x1b\[/)

    const okRes = orchMod.projectResult({
      runId: 'r3', specialistId: 'astra', backend: 'codex-cli', health: 'completed',
      stdout: '', stderr: 'some warning', triedTargets: ['astra'],
    })
    assert.equal(okRes.reason, undefined)
  })

  it('places static rules first in buildMasterPrompt for prefix caching, hides disabled optional tools in getAll, and stabilizes kin-swarm-quota across 1% ticks', async t => {
    let curPct = 84
    let curReset = '2026-12-28T10:02:00Z'
    let nowMs = Date.parse('2026-12-23T08:00:00Z')
    const f = makeHostFixture(t, {
      config: { kinHostReadAccess: 'off', kinMasterMemoryRecall: false },
    })
    const services = new Context()
    services.provide('systemPrompt', { tools() {} })
    new ToolsService(services)
    services.tools.setRoot(new NativeToolRegistry())
    f.services.set('tools', services.tools)

    const orch = orchMod.createOrchestrator(f.host, {
      quotaProbes: { now: () => nowMs, isExternalExecDisabled: () => false },
      synthetic: async req => {
        req.onCliEvent({ rate_limits: { primary: { used_percent: 100 - curPct, window_minutes: 10080, resets_at: curReset } } })
        return { health: 'completed', code: 0, stdout: 'ok', stderr: '' }
      },
    })

    const promptA = orch.buildMasterPrompt('任务甲', { workId: 'w_alpha', folder: '/tmp/dir-a' })
    const promptB = orch.buildMasterPrompt('任务乙', { workId: 'w_beta', folder: '/tmp/dir-b' })
    const workIdxA = promptA.indexOf('w_alpha')
    const taskIdxA = promptA.indexOf('任务甲')
    assert.ok(workIdxA > 200, 'static rules must precede dynamic workId')
    assert.ok(taskIdxA > workIdxA, 'dynamic task must be placed at the end')
    assert.equal(promptA.slice(0, workIdxA), promptB.slice(0, promptB.indexOf('w_beta')), 'identical static prefix across works')

    // Conditional tool visibility: disabled optional tools excluded from getAll(agent) until enabled.
    const agent = { session: { id: 'w_alpha', header: { agentPreset: 'kin-swarm-master' }, seq: 0, eventAt: () => undefined } }
    const scope = createScope(services, agent)
    agent.ctx = scope.ctx
    t.after(() => scope.dispose())
    const fakeBinding = {
      workId: 'w_alpha', generation: 1, isCurrent: () => true,
      boundary: { workspaceRoot: f.ws, dataDir: f.data, readableRoots: [f.ws], writableRoots: [f.ws], writeScope: 'workspace-sandbox', strictIsolation: false, network: true, allowShell: false, allowExternalEffects: true },
    }
    const disposeTools = orch.registerMasterTools(f.ctx, sid => sid === 'w_alpha' ? fakeBinding : undefined)
    t.after(disposeTools)
    for (const hook of f.handlers.get('agent/created') ?? []) hook({ agent })

    const initialTools = new Map(agent.ctx.tools.getAll(agent).map(tool => [tool.name, tool]))
    assert.equal(initialTools.get('work_call_specialist')?.deferLoading, undefined)
    for (const opt of ['work_host_find', 'work_host_read', 'work_stage_file', 'work_recall_memory', 'work_read_wechat_context']) {
      assert.equal(initialTools.get(opt)?.deferLoading, true, `${opt} should be deferred when disabled`)
      assert.equal(agent.ctx.tools.get(opt, agent), initialTools.get(opt), `${opt} get() and getAll() must return same reference`)
    }
    const promptDisabled = orch.buildMasterPrompt('任务甲', { workId: 'w_alpha', folder: '/tmp/dir-a' })
    const toolLineDisabled = promptDisabled.split('\n').find(line => line.startsWith('可用工具 '))
    assert.ok(toolLineDisabled && !toolLineDisabled.includes('work_host_find') && !toolLineDisabled.includes('work_recall_memory'))

    orch.saveConfig({ ...orch.config(), kinHostReadAccess: 'workspace-watch', kinMasterMemoryRecall: true })
    const enabledTools = new Map(agent.ctx.tools.getAll(agent).map(tool => [tool.name, tool]))
    for (const opt of ['work_host_find', 'work_host_read', 'work_stage_file', 'work_recall_memory']) {
      assert.equal(enabledTools.get(opt)?.deferLoading, undefined, `${opt} should be active once enabled`)
    }
    assert.equal(enabledTools.get('work_read_wechat_context')?.deferLoading, true)
    const promptEnabled = orch.buildMasterPrompt('任务甲', { workId: 'w_alpha', folder: '/tmp/dir-a' })
    const toolLineEnabled = promptEnabled.split('\n').find(line => line.startsWith('可用工具 '))
    assert.ok(toolLineEnabled && toolLineEnabled.includes('work_host_find') && toolLineEnabled.includes('work_recall_memory'))

    // kin-swarm-quota band cache: 1% tick inside 80-89% band & small reset jitter reuse exact text; crossing band refreshes!
    const quotaProvider = f.promptContexts.find(c => c.name === 'kin-swarm-quota')
    assert.ok(quotaProvider)
    const binding = { ...fakeBinding, room: orch.createRoom('w_alpha', 1), sourceIds: () => [], signal: new AbortController().signal }
    const observe = async () => {
      const result = await orch.runSpecialistTool(binding, { specialistId: 'astra', prompt: 'Inspect sample' })
      assert.equal(result.health, 'completed')
    }
    await observe()
    await until(() => quotaProvider.text({ session: { id: 'w_alpha' } }).includes('astra'))
    const firstText = quotaProvider.text({ session: { id: 'w_alpha' } })
    assert.match(firstText, /84%/)

    curPct = 82
    curReset = '2026-12-28T10:05:00Z'
    nowMs += 60_000
    await observe()
    await until(() => orch.quotaSnapshot().quotas.find(q => q.specialistId === 'astra')?.remainingPercent === 82)
    const sameBandText = quotaProvider.text({ session: { id: 'w_alpha' } })
    assert.equal(sameBandText, firstText, '1% tick in same 10% band must not churn prompt context')

    curPct = 78
    nowMs += 60_000
    await observe()
    await until(() => orch.quotaSnapshot().quotas.find(q => q.specialistId === 'astra')?.remainingPercent === 78)
    const crossedBandText = quotaProvider.text({ session: { id: 'w_alpha' } })
    assert.notEqual(crossedBandText, firstText)
    assert.match(crossedBandText, /78%/)
  })
})

describe('3. directGate heavy-dir skipping, audit prompt reason schema, and useWorktree fallback', () => {
  it('skips untargeted node_modules/.venv/__pycache__ in directGate and includes reason schema in audit prompts', async t => {
    const f = makeHostFixture(t)
    put(join(f.ws, 'app.md'), 'hello')
    put(join(f.ws, 'node_modules/pkg/big.js'), 'module.exports = 1')
    put(join(f.ws, '.venv/lib.py'), 'x = 1')
    put(join(f.ws, '__pycache__/a.pyc'), 'pyc')

    const seenStages = []
    const seenAuditPrompts = []
    const orch = orchMod.createOrchestrator(f.host, {
      synthetic: async req => {
        if (req.purpose === 'gate-audit') {
          const stage = req.boundary.workspaceRoot
          const big = join(stage, 'node_modules/pkg/big.js')
          seenStages.push({
            root: stage, candidates: req.candidatePaths,
            app: readFileSync(join(stage, 'app.md'), 'utf8'),
            big: existsSync(big) ? readFileSync(big, 'utf8') : undefined,
            dirs: ['node_modules', '.venv', '__pycache__'].filter(dir => existsSync(join(stage, dir))),
          })
          seenAuditPrompts.push({ id: req.profile.id, prompt: req.prompt })
          return { health: 'completed', code: 0, stdout: '', stderr: '', response: '{"verdict":"passed"}' }
        }
        return { health: 'completed', code: 0, stdout: '', stderr: '', response: 'ok' }
      },
    })
    await orch.recover()

    const boundary = {
      workspaceRoot: f.ws, dataDir: f.data, readableRoots: [f.ws], writableRoots: [f.ws],
      writeScope: 'workspace-sandbox', strictIsolation: false, network: true, allowShell: false, allowExternalEffects: true,
    }
    const baseInput = {
      workId: 'w_gate', generation: 1, boundary, signal: AbortSignal.timeout(10_000),
      isCurrent: () => true, candidatePaths: ['app.md'],
    }
    for (const auditSpecialistId of ['opus', 'astra', 'neon']) {
      const res = await orch.runTransactionalGate({ ...baseInput, auditSpecialistId })
      assert.equal(res.verdict, 'passed', res.reason)
    }
    assert.equal(seenStages.length, 3)
    for (const stage of seenStages) {
      assert.deepEqual(stage.candidates, ['app.md'])
      assert.equal(stage.app, 'hello')
      assert.deepEqual(stage.dirs, [])
    }
    for (const { prompt } of seenAuditPrompts) {
      assert.match(prompt, /"verdict":"failed","reason":/)
    }

    // Explicitly targeting node_modules/pkg/big.js still includes it.
    const targeted = await orch.runTransactionalGate({
      ...baseInput, candidatePaths: ['node_modules/pkg/big.js'], auditSpecialistId: 'astra',
    })
    assert.equal(targeted.verdict, 'passed', targeted.reason)
    assert.equal(seenStages.length, 4)
    const stage = seenStages[3]
    assert.notEqual(stage.root, f.ws)
    assert.deepEqual(stage.candidates, ['node_modules/pkg/big.js'])
    assert.deepEqual(stage.dirs, ['node_modules'])
    assert.equal(stage.app, 'hello')
    assert.equal(stage.big, 'module.exports = 1')
  })

  it('allows specialist fallback on useWorktree=true when failed worktree is cleanly discarded without touching main workspace', async t => {
    const f = makeHostFixture(t, {
      config: {
        enableGitWorktrees: true,
        specialists: [
          { id: 'first', enabled: true, approvalMode: 'auto', backend: 'dsh-route', model: 'kin/task', strengths: 'a', weaknesses: '', notes: '' },
          { id: 'second', enabled: true, approvalMode: 'auto', backend: 'dsh-route', model: 'kin/task', strengths: 'b', weaknesses: '', notes: '' },
        ],
      },
    })
    const git = (...args) => execFileSync('git', ['-C', f.ws, ...args], { encoding: 'utf8' })
    git('init', '-b', 'main')
    git('config', 'user.email', 'test@example.invalid')
    git('config', 'user.name', 'Test User')
    put(join(f.ws, 'draft.md'), 'base\n')
    git('add', '.')
    git('commit', '-m', 'init')

    const attempts = []
    const orch = orchMod.createOrchestrator(f.host, {
      startIsolated: async req => {
        attempts.push({ id: req.profile.id, cwd: req.boundary.workspaceRoot })
        if (req.profile.id === 'first') {
          put(join(req.boundary.workspaceRoot, 'draft.md'), 'broken-first\n')
          return {
            result: Promise.resolve({ health: 'rate-limited', code: 1, stdout: '', stderr: '429 rate limited' }),
            dispose: () => {},
          }
        }
        put(join(req.boundary.workspaceRoot, 'draft.md'), 'good-second\n')
        return {
          result: Promise.resolve({ health: 'completed', code: 0, stdout: '', stderr: '', response: 'updated draft.md' }),
          dispose: () => {},
        }
      },
    })
    await orch.recover()

    const binding = {
      workId: 'w_wt', generation: 1,
      boundary: {
        workspaceRoot: f.ws, dataDir: f.data, readableRoots: [f.ws], writableRoots: [f.ws],
        writeScope: 'workspace-sandbox', strictIsolation: false, network: true, allowShell: false, allowExternalEffects: true,
      },
      signal: AbortSignal.timeout(10_000), isCurrent: () => true,
      room: orch.createRoom('w_wt', 1), sourceIds: () => [],
    }
    const res = await orch.runSpecialistTool(binding, {
      specialistId: 'first', fallbackIds: ['second'], write: true, useWorktree: true,
      candidatePaths: ['draft.md'], prompt: 'update draft.md',
    })
    assert.equal(res.health, 'completed', res.stderr)
    assert.equal(res.specialistId, 'second')
    assert.deepEqual(res.triedTargets, ['first', 'second'])
    assert.equal(attempts.length, 2)
    assert.notEqual(attempts[0].cwd, f.ws)
    assert.notEqual(attempts[1].cwd, f.ws)
    assert.notEqual(attempts[0].cwd, attempts[1].cwd)
    assert.equal(readFileSync(join(f.ws, 'draft.md'), 'utf8'), 'base\n', 'main workspace untouched')
    assert.ok(res.worktreeRunId)
    await orch.worktrees.remove(res.worktreeRunId)
  })
})

describe('4. Failure/gate visibility, auto-gate needs_revision loop, clean CONTEXT_WINDOW_EXCEEDED retry, and UI rendering', () => {
  it('surfaces CONTEXT_WINDOW_EXCEEDED across Work, room.jsonl, kin_work, plan-result, guards tell(), and creates a fresh session in runCreation()', async t => {
    const f = makeHostFixture(t, { config: { applyToCreation: true, wechatBrokerMode: 'brokered' } })
    const agents = new Map()
    const presets = new Map()
    const statusHandlers = []
    const origOn = f.ctx.on.bind(f.ctx)
    f.ctx.on = (name, fn) => {
      if (name === 'agent/status') statusHandlers.push(fn)
      return origOn(name, fn)
    }
    f.services.set('agents', agents)
    f.services.set('permissionPresets', { names: ['workspace-write', 'auto', 'danger-full-access'], set: (s, p) => presets.set(s.id, p) })
    f.services.set('agentPresets', { resolve: async id => ({ id, broken: false }), composedPreset: () => 'kin-swarm-master', serviceFor: () => undefined })
    f.services.set('sessions', { flush: async () => true })

    let createdCount = 0
    let round = 0
    const createdIds = []
    let latestAgent
    f.services.set('sessionController', {
      async create({ cwd, agentPreset }) {
        createdCount++
        const id = `creation_s_${createdCount}_${randomUUID().slice(0, 6)}`
        createdIds.push(id)
        const events = []
        const session = { id, cwd, header: { agentPreset }, get seq() { return events.length }, eventAt: i => events[i] }
        const agent = {
          id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
          model: { select() {} },
          followup() {
            round++
            agent.status = 'running'
            events.push({ type: 'turn/start', data: {} })
            if (round === 1) {
              put(join(cwd, 'draft.md'), 'partial draft v1')
              events.push({
                type: 'turn/end',
                data: { reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt exceeded 200k window' } } },
              })
            } else {
              put(join(cwd, 'draft.md'), 'completed draft v2')
              events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '续作完成 draft.md。' }] } } })
              events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
            }
          },
          cancel() {},
        }
        agents.set(id, agent)
        latestAgent = agent
        return { sessionId: id }
      },
      async rename() {},
      async resolveAgent(id) { return { agent: agents.get(id) } },
    })

    const planResults = []
    f.host.mind.call = async (op, args) => {
      if (op === 'plan-claim') {
        return {
          state: 'claimed',
          run: { id: `plan_run_cw_${planResults.length + 1}`, fence: 1 },
          plan: { id: 'plan_cw', goal: '上下文超限恢复测试' },
          step: { id: 'step_cw', goal: '完成 draft.md' },
          brief: { question: '完成 draft.md' },
        }
      }
      if (op === 'plan-renew') return { state: 'renewed' }
      return { ok: true }
    }
    f.host.mind.run = async (op, args) => {
      if (op === 'plan-result') {
        planResults.push(args)
        return { state: args.result.state === 'produced' ? 'completed' : 'failed', result: args.result }
      }
      return { still_leased: [], resumable_reviews: [] }
    }

    const orch = orchMod.createOrchestrator(f.host, { synthetic: async () => ({ health: 'completed', code: 0, stdout: '', stderr: '', response: '{"verdict":"passed"}' }) })
    await orch.recover()
    const works = workMod.work(f.host, (s, p = 'danger-full-access') => presets.set(s.id, p), undefined, orch)
    createMod.creating(f.host, async () => assert.fail('liveSwarm expected'), undefined, orch, works.runCreation)

    // Register kin_work tool to inspect Kin's tool view of the failure.
    const registeredTools = new Map()
    presetMod.apply({
      kinSteward: f.services.get('kinSteward'),
      tools: { register: tDef => registeredTools.set(tDef.name, tDef) },
      systemPrompt: f.services.get('systemPrompt'),
      effect: fn => fn,
      on: () => () => {},
      get: name => f.services.get(name),
    })

    // Round 1 fails with CONTEXT_WINDOW_EXCEEDED.
    const beat = f.heartbeatLanes.get('creation')
    const beat1 = beat()
    await until(() => round === 1)
    const poisonedAgent = latestAgent
    poisonedAgent.status = 'idle'
    for (const fn of statusHandlers) fn({ agent: poisonedAgent, status: 'idle' })
    const out1 = await beat1
    assert.equal(out1.state, 'failed')
    assert.equal(createdCount, 1)

    // Verify Work view, room.jsonl status, kin_work output, and plan-result failure_code.
    const page1 = await f.routes.get('/api/kin/work').GET(new Request('http://localhost/api/kin/work?id=' + encodeURIComponent(createdIds[0])))
    const failedWork = page1.work[0]
    assert.equal(failedWork.state, 'failed')
    assert.equal(failedWork.failureCode, 'context-window-exceeded')
    assert.match(failedWork.failureReason, /CONTEXT_WINDOW_EXCEEDED/)

    const roomEvents = orch.room(createdIds[0]).watch()
    assert.ok(roomEvents.some(e => e.kind === 'status' && e.message.includes('CONTEXT_WINDOW_EXCEEDED')))

    const kinWorkText = await registeredTools.get('kin_work').execute({}, {})
    assert.match(kinWorkText, /原因：.*CONTEXT_WINDOW_EXCEEDED/)

    assert.equal(planResults[0].result.failure_code, 'context-window-exceeded')
    assert.equal(planResults[0].result.reason, 'context-window-exceeded')

    // Calling tell() on the poisoned session must refuse cleanly with actionable guidance.
    await assert.rejects(f.services.get('kinSteward').tell(createdIds[0], '继续做'), /窗口上限|新任务/)

    // Also test legacy poisoned session detection: strip failureCode from ledger so only session events remain.
    const savedLedger = f.host.load('work.json', {})
    delete savedLedger[createdIds[0]].failureCode
    f.host.save('work.json', savedLedger)

    // Round 2 on the SAME workspace MUST create a fresh DSH session instead of reusing the poisoned session!
    const beat2 = beat()
    await until(() => round === 2)
    assert.equal(createdCount, 2, 'must spawn fresh session instead of reusing poisoned CONTEXT_WINDOW_EXCEEDED session')
    assert.notEqual(createdIds[1], createdIds[0])
    latestAgent.status = 'idle'
    for (const fn of statusHandlers) fn({ agent: latestAgent, status: 'idle' })
    const out2 = await beat2
    assert.equal(out2.state, 'complete', out2.reason)
  })

  it('informs Kin via closing() on non-creation failure and runs bounded 1-round auto-gate needs_revision feedback', async t => {
    const f = makeHostFixture(t)
    const agents = new Map()
    const statusHandlers = []
    const origOn = f.ctx.on.bind(f.ctx)
    f.ctx.on = (name, fn) => {
      if (name === 'agent/status') statusHandlers.push(fn)
      return origOn(name, fn)
    }
    f.services.set('agents', agents)
    f.services.set('permissionPresets', { names: ['workspace-write', 'auto', 'danger-full-access'], set() {} })
    f.services.set('agentPresets', { resolve: async id => ({ id, broken: false }), composedPreset: () => 'kin-swarm-master', serviceFor: () => undefined })
    f.services.set('sessions', { flush: async () => true })

    const kinNotices = []
    const parentSession = { id: 'chat_parent', header: {}, get seq() { return 0 }, eventAt: () => undefined }
    const parentAgent = {
      id: 'chat_parent', session: parentSession, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
      followup: msg => kinNotices.push(msg.content[0].text),
    }
    agents.set('chat_parent', parentAgent)

    let mode = 'ctx-fail'
    let workerTurn = 0
    let auditCalls = 0
    let currentWorker
    const followupsReceived = []
    f.services.set('sessionController', {
      async create({ cwd, agentPreset }) {
        const id = 'worker_' + randomUUID().slice(0, 8)
        const events = []
        const session = { id, cwd, header: { agentPreset }, get seq() { return events.length }, eventAt: i => events[i] }
        const agent = {
          id, session, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
          model: { select() {} },
          followup(msg) {
            workerTurn++
            followupsReceived.push(msg.content[0].text)
            agent.status = 'running'
            events.push({ type: 'turn/start', data: {} })
            if (mode === 'ctx-fail') {
              events.push({
                type: 'turn/end',
                data: { reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'over limit' } } },
              })
            } else {
              put(join(cwd, 'note.md'), workerTurn === 1 ? 'draft v1' : 'revised v2')
              events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `写好了第 ${workerTurn} 版` }] } } })
              events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
            }
          },
          cancel() {},
        }
        agents.set(id, agent)
        currentWorker = agent
        return { sessionId: id }
      },
      async rename() {},
      async resolveAgent(id) { return { agent: agents.get(id) } },
    })

    const orch = orchMod.createOrchestrator(f.host, {
      synthetic: async req => {
        if (req.purpose === 'gate-audit') {
          auditCalls++
          if (auditCalls === 1) {
            return { health: 'completed', code: 0, stdout: '', stderr: '', response: '{"verdict":"needs_revision","feedback":"请补上结尾结论段"}' }
          }
          return { health: 'completed', code: 0, stdout: '', stderr: '', response: '{"verdict":"passed"}' }
        }
        return { health: 'completed', code: 0, stdout: '', stderr: '', response: 'ok' }
      },
    })
    await orch.recover()
    workMod.work(f.host, () => {}, undefined, orch)
    const steward = f.services.get('kinSteward')

    // Part A: CONTEXT_WINDOW_EXCEEDED closing() tells Kin the exact cause and fresh-worker retry hint.
    await steward.background({ session: 'chat_parent', label: '测试失败汇报', task: '做个小任务', swarm: true })
    currentWorker.status = 'idle'
    for (const fn of statusHandlers) fn({ agent: currentWorker, status: 'idle' })
    await until(() => kinNotices.length === 1)
    assert.match(kinNotices[0], /CONTEXT_WINDOW_EXCEEDED/)
    assert.match(kinNotices[0], /kin_background|kin_delegate/)
    assert.doesNotMatch(kinNotices[0], /它没留下话/)

    // Part B: Auto-gate needs_revision feeds audit feedback back to Kin Master once, then passes on round 2.
    mode = 'auto-gate-revise'
    workerTurn = 0
    followupsReceived.length = 0
    const work2 = await steward.background({ session: 'chat_parent', label: '自动复核修正', task: '写 note.md', swarm: true })
    currentWorker.status = 'idle'
    for (const fn of statusHandlers) fn({ agent: currentWorker, status: 'idle' })
    await until(() => workerTurn === 2)
    assert.match(followupsReceived[1], /请补上结尾结论段/)
    assert.equal(steward.list().find(w => w.id === work2.id)?.gateReason, undefined, 'gateReason must be cleared when entering revision round')
    currentWorker.status = 'idle'
    for (const fn of statusHandlers) fn({ agent: currentWorker, status: 'idle' })
    await until(() => steward.list().find(w => w.id === work2.id)?.state === 'done')
    const settled = steward.list().find(w => w.id === work2.id)
    assert.equal(settled.gateVerdict, 'passed')
    assert.equal(settled.gateReason, undefined)
    assert.equal(auditCalls, 2)

    // Part C: If auto-gate STILL returns needs_revision after the 1 bounded revision round, it settles failed with gateReason!
    mode = 'auto-gate-always-revise'
    workerTurn = 0
    auditCalls = 0
    const orch2 = orchMod.createOrchestrator(f.host, {
      synthetic: async req => {
        if (req.purpose === 'gate-audit') {
          auditCalls++
          return { health: 'completed', code: 0, stdout: '', stderr: '', response: '{"verdict":"needs_revision","feedback":"仍有未补全段落"}' }
        }
        return { health: 'completed', code: 0, stdout: '', stderr: '', response: 'ok' }
      },
    })
    await orch2.recover()
    workMod.work(f.host, () => {}, undefined, orch2)
    const steward2 = f.services.get('kinSteward')
    const work3 = await steward2.background({ session: 'chat_parent', label: '自动复核上限测试', task: '写 note.md', swarm: true })
    currentWorker.status = 'idle'
    for (const fn of statusHandlers) fn({ agent: currentWorker, status: 'idle' })
    await until(() => workerTurn === 2)
    currentWorker.status = 'idle'
    for (const fn of statusHandlers) fn({ agent: currentWorker, status: 'idle' })
    await until(() => steward2.list().find(w => w.id === work3.id)?.state === 'failed')
    const settledFailed = steward2.list().find(w => w.id === work3.id)
    assert.equal(auditCalls, 2, 'must cap auto-gate revision feedback at 1 round (2 total audits)')
    assert.equal(settledFailed.gateVerdict, 'needs_revision')
    assert.equal(settledFailed.failureCode, 'audit-needs-revision')
    assert.match(settledFailed.gateReason, /仍有未补全段落/)
    assert.match(settledFailed.failureReason, /仍有未补全段落/)
  })

  it('SwarmStudio displays failureReason and gateReason on card, header, room callout, and details dialog with NO manual retry button', async t => {
    uiMod.invalidateApi()
    const failedTask = {
      id: 'w_ui_fail',
      label: '合成失败任务',
      folder: '/fixture/work',
      state: 'failed',
      swarm: true,
      generation: 1,
      started: '2026-12-23T08:00:00Z',
      ended: '2026-12-23T08:02:00Z',
      gateVerdict: 'failed',
      gateReason: 'audit-failed: 缺少最终校验产物',
      failureCode: 'audit-failed',
      failureReason: '复核未通过：audit-failed: 缺少最终校验产物',
      files: [],
    }
    const prevFetch = globalThis.fetch
    const prevWindow = globalThis.window
    const prevDocument = globalThis.document
    const prevSetInterval = globalThis.setInterval
    const prevClearInterval = globalThis.clearInterval
    globalThis.setInterval = () => 1
    globalThis.clearInterval = () => {}
    globalThis.window = Object.assign(new EventTarget(), {
      setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval,
      setTimeout: fn => { queueMicrotask(fn); return 1 }, clearTimeout: () => {},
      innerWidth: 1280, matchMedia: () => ({ matches: true }),
    })
    globalThis.document = Object.assign(new EventTarget(), { hidden: false })
    globalThis.fetch = async url => {
      const route = String(url)
      if (route.startsWith('api/kin/orchestrator/config')) return Response.json({ swarmEnabled: true, specialists: [] })
      if (route.startsWith('api/kin/orchestrator/quota')) return Response.json({ configVersion: 1, refreshing: false, quotas: [] })
      if (route.startsWith('api/kin/work/room')) return Response.json({ workId: failedTask.id, generation: 1, messages: [] })
      if (route.startsWith('api/kin/work')) return Response.json({ work: [failedTask], total: 1, hasMore: false, summary: { running: 0, waiting: 0, issue: 1, attention: 1, total: 1, priorityWorkId: failedTask.id } })
      return Response.json({})
    }
    let app
    t.after(() => {
      try { app?.unmount() } finally {
        globalThis.fetch = prevFetch
        globalThis.window = prevWindow
        globalThis.document = prevDocument
        globalThis.setInterval = prevSetInterval
        globalThis.clearInterval = prevClearInterval
      }
    })

    app = uiMod.mount(() => uiMod.jsx(uiMod.SwarmStudio, { initialWorkId: failedTask.id }))
    await app.flush(4)

    const collect = (root, pred = () => true) => {
      const out = []
      const visit = n => {
        if (!n) return
        if (pred(n)) out.push(n)
        if (n.child) visit(n.child)
        n.children?.forEach(visit)
      }
      visit(root)
      return out
    }
    const textOf = n => collect(n, x => x.kind === 'text').map(x => x.text).join('')
    const byClass = (root, cls) => collect(root, n => n.kind === 'host' && n.props?.className?.split(/\s+/).includes(cls))

    // Task card, room header, and room feed callout all show the failure/gate reason.
    const cardText = textOf(byClass(app.tree, 'ks-task')[0])
    assert.match(cardText, /缺少最终校验产物/)
    const headText = textOf(byClass(app.tree, 'ks-head')[0])
    assert.match(headText, /缺少最终校验产物/)
    const callouts = byClass(app.tree, 'ks-issue-callout')
    assert.equal(callouts.length, 1)
    assert.match(textOf(callouts[0]), /缺少最终校验产物/)

    // Confirm NO manual retry button exists in Swarm Studio UI.
    const buttons = collect(app.tree, n => n.kind === 'host' && n.type === 'button').map(textOf)
    assert.ok(!buttons.some(label => /重试本轮/.test(label)), 'Swarm Studio must not render a manual retry button')

    // Open Details dialog and verify failure reason + error code are displayed.
    const detailBtn = collect(app.tree, n => n.kind === 'host' && n.type === 'button' && n.props?.['aria-label'] === '任务详情与刷新')[0]
    detailBtn.props.onClick({ preventDefault() {}, stopPropagation() {} })
    await app.flush(3)
    const dialog = collect(app.tree, n => n.kind === 'host' && n.props?.['aria-label'] === '任务详情')[0]
    assert.ok(dialog)
    assert.match(textOf(dialog), /缺少最终校验产物/)
    assert.match(textOf(dialog), /错误码：audit-failed/)
  })
})

describe('5. Swarm CLI 5-min silence timeout, Kin approval routing, and clean auth-required handling', () => {
  it('uses 5-min silenceMs (300_000) and 10-min stallMs (600_000) for specialist runs', async t => {
    assert.deepEqual(orchMod.SWARM_CLI_LIMITS, { silenceMs: 300_000, stallMs: 600_000 })
    assert.ok(orchMod.SWARM_CLI_LIMITS.stallMs > orchMod.SWARM_CLI_LIMITS.silenceMs)

    const f = makeHostFixture(t)
    const seen = []
    const orch = orchMod.createOrchestrator(f.host, {
      synthetic: async req => {
        seen.push({ silenceMs: req.silenceMs, stallMs: req.stallMs })
        return { health: 'completed', code: 0, stdout: '', stderr: '', response: 'done' }
      },
    })
    await orch.recover()
    const binding = {
      workId: 'w_limits', generation: 1,
      boundary: {
        workspaceRoot: f.ws, dataDir: f.data, readableRoots: [f.ws], writableRoots: [f.ws],
        writeScope: 'workspace-sandbox', strictIsolation: false, network: true, allowShell: true, allowExternalEffects: true,
      },
      signal: AbortSignal.timeout(10_000), isCurrent: () => true,
      room: orch.createRoom('w_limits', 1), sourceIds: () => [],
    }
    const res = await orch.runSpecialistTool(binding, { specialistId: 'neon', prompt: 'draft docs', write: true })
    assert.equal(res.health, 'completed')
    assert.deepEqual(seen, [{ silenceMs: 300_000, stallMs: 600_000 }])
  })

  it('routes kin-approve policy, safe-auto escalation, work_room_relay workspaceAsk, and commander prompt guidance cleanly', async t => {
    const f = makeHostFixture(t, {
      config: {
        kinApprovalPolicy: 'commander-full',
        specialists: [
          { id: 'neon', enabled: true, approvalMode: 'kin-approve', backend: 'agy-cli', model: 'gemini-4-neon-xhigh', strengths: '文案', weaknesses: '', notes: '' },
          { id: 'astra', enabled: true, approvalMode: 'auto', backend: 'codex-cli', model: 'gpt-6.3-astra', strengths: '编码', weaknesses: '', notes: '' },
        ],
      },
    })
    const promptsSent = []
    f.host.model.stream = async function* (opts) {
      promptsSent.push(opts.messages[0].content[0].text)
      yield { type: 'block-end', block: { type: 'text', text: '{"decision":"allow","reason":"in-boundary"}' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
    const orch = orchMod.createOrchestrator(f.host, {
      synthetic: async () => ({ health: 'completed', code: 0, stdout: '', stderr: '', response: 'ok' }),
    })
    await orch.recover()

    // Prompt reflects workspace auto execution + commander-full confirmation guidance.
    const commanderPrompt = orch.buildMasterPrompt('整理文档', { workId: 'w_cmd', folder: f.ws })
    assert.match(commanderPrompt, /auto 在工作区沙箱内自动执行/)
    assert.match(commanderPrompt, /总指挥全权代批/)
    assert.match(commanderPrompt, /auth-required/)

    const room = orch.createRoom('w_cmd', 1)
    let humanAsked = 0
    let humanAnswer = true
    const binding = {
      workId: 'w_cmd', generation: 1,
      boundary: {
        workspaceRoot: f.ws, dataDir: f.data, readableRoots: [f.ws], writableRoots: [f.ws],
        writeScope: 'workspace-sandbox', strictIsolation: false, network: true, allowShell: true, allowExternalEffects: true,
      },
      signal: AbortSignal.timeout(10_000), isCurrent: () => true,
      room, sourceIds: () => [],
      waitForHuman: async () => { humanAsked++; return humanAnswer },
    }

    // 1. commander-full passes policy to defaultReviewApproval and approves cleanly.
    const res1 = await orch.runSpecialistTool(binding, { specialistId: 'neon', prompt: 'edit readme.md', write: true })
    assert.equal(res1.health, 'completed')
    assert.equal(humanAsked, 0)
    assert.match(promptsSent[0], /总指挥全权代批模式/)

    // 2. safe-auto high-risk kin-approve escalates cleanly to waitForHuman (allow -> completes; deny -> human-approval-denied).
    orch.saveConfig({ ...orch.config(), kinApprovalPolicy: 'safe-auto' })
    const safePrompt = orch.buildMasterPrompt('整理文档', { workId: 'w_cmd', folder: f.ws })
    assert.match(safePrompt, /审批与确认分工.*常规工作区内确认/)
    const res2 = await orch.runSpecialistTool(binding, { specialistId: 'neon', prompt: 'rm -rf ./cache', write: true })
    assert.equal(res2.health, 'completed')
    assert.equal(humanAsked, 1)
    assert.equal(room.watch().filter(e => e.approval?.reviewer === 'kin-approver').at(-1).approval.decision, 'escalate')

    humanAnswer = false
    const res3 = await orch.runSpecialistTool(binding, { specialistId: 'neon', prompt: 'rm -rf ./cache', write: true })
    assert.equal(res3.health, 'permission-denied')
    assert.equal(res3.stderr, 'human-approval-denied')
    assert.equal(humanAsked, 2)

    // 3. work_room_relay under workspace-write routes through delegatedReview when kinApprovalPolicy !== 'off'.
    const services = new Context()
    services.provide('systemPrompt', { tools() {} })
    new ToolsService(services)
    services.tools.setRoot(new NativeToolRegistry())
    f.services.set('tools', services.tools)
    f.services.set('permissionPresets', { current: () => 'workspace-write' })
    const agent = { session: { id: 'w_cmd', header: { agentPreset: 'kin-swarm-master' }, seq: 0, eventAt: () => undefined } }
    const scope = createScope(services, agent)
    agent.ctx = scope.ctx
    t.after(() => scope.dispose())
    const dispose = orch.registerMasterTools(f.ctx, id => id === 'w_cmd' ? binding : undefined)
    t.after(dispose)
    const seq = room.speak({ runId: 'r_seed', generation: 1, specialistId: 'astra', purpose: 'ordinary' }, 'draft ready').seq
    const preHandlers = f.handlers.get('tools/pre-execute') ?? []
    const relayExec = {
      agent, name: 'work_room_relay', callId: 'relay-1', signal: AbortSignal.timeout(5000),
      arguments: { source_seq: seq, target: 'astra', message: 'polish wording' },
    }
    const preDecision = await preHandlers.reduceRight(
      (next, hook) => () => hook(relayExec, next),
      async () => ({ kind: 'allow' }),
    )()
    assert.equal(preDecision.kind, 'allow')
    assert.equal(room.watch().at(-1).approval?.action, 'work_room_relay')
    assert.equal(room.watch().at(-1).approval?.decision, 'allow')
  })

  it('reports auth-required clearly without permission-denied confusion or wasted retries', async t => {
    const f = makeHostFixture(t, { config: { claudeCnDesensitize: true } })
    let attempts = 0
    const orch = orchMod.createOrchestrator(f.host, {
      synthetic: async () => {
        attempts++
        return {
          health: 'auth-required',
          code: 1,
          nativeId: 'sess-auth-1',
          stdout: '{"type":"result","is_error":true,"result":"Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue."}',
          stderr: 'EPERM: operation not permitted',
        }
      },
    })
    await orch.recover()

    const room = orch.createRoom('w_auth', 1)
    const binding = {
      workId: 'w_auth', generation: 1,
      boundary: {
        workspaceRoot: f.ws, dataDir: f.data, readableRoots: [f.ws], writableRoots: [f.ws],
        writeScope: 'workspace-sandbox', strictIsolation: false, network: true, allowShell: false, allowExternalEffects: true,
      },
      signal: AbortSignal.timeout(10_000), isCurrent: () => true,
      room, sourceIds: () => [],
    }
    const res = await orch.runSpecialistTool(binding, {
      specialistId: 'opus', fallbackIds: ['astra'], prompt: 'review plan',
    })
    assert.equal(res.health, 'auth-required')
    assert.equal(attempts, 1, 'auth-required must not retry or silently fall back')
    const statusEvent = room.watch().find(e => e.kind === 'status')
    assert.ok(statusEvent)
    assert.match(statusEvent.message, /auth-required/)
    assert.match(statusEvent.message, /登录\/认证已过期/)
    assert.match(statusEvent.message, /非文件权限问题/)

    const projected = orchMod.projectResult(res)
    assert.equal(projected.health, 'auth-required')
    assert.match(projected.reason, /Claude CLI 登录或认证已过期/)
    assert.match(projected.reason, /非文件权限或沙箱拒绝/)
    assert.doesNotMatch(projected.reason, /operation not permitted/i)

    // testSpecialist with auth-required + Seatbelt stderr noise surfaces clean Chinese auth message.
    const probe = await orch.testSpecialist('opus')
    assert.equal(probe.ok, false)
    assert.equal(probe.health, 'auth-required')
    assert.match(probe.detail, /Claude CLI 登录或认证已过期/)
    assert.doesNotMatch(probe.detail, /operation not permitted/i)
  })
})
