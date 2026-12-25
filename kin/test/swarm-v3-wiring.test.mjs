import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setImmediate as tick, setTimeout as wait } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC = '1'
process.env.KIN_SWARM_DISABLE_CLI_DISCOVERY = '1'
const base = resolve(import.meta.dirname, '..')
const tmp = realpathSync(mkdtempSync(join(base, '.test-wiring-')))
after(() => rmSync(tmp, { recursive: true, force: true }))
const entries = ['steward/orchestrator', 'steward/work', 'steward/skills', 'sensitive-refs', 'announced-next-step']
await build({ entryPoints: entries.map(e => join(base, 'src', e + '.ts')), outdir: tmp, platform: 'node',
  bundle: true, packages: 'external', format: 'esm', splitting: true })
const [{ createOrchestrator }, { work }, { scanKinSkills }, { SensitiveRefStore }, nudge] =
  await Promise.all(entries.map(e => import(pathToFileURL(join(tmp, e + '.js')))))
const ok = { health: 'completed', code: 0, stdout: 'done', stderr: '' }
const fail = stderr => ({ health: 'failed', code: 1, stdout: '', stderr, nativeId: 'native' })

function fixture(t, synthetic = async () => ok) {
  const root = mkdtempSync(join(tmp, 'case-'))
  const data = join(root, 'data'), folder = join(root, 'project')
  mkdirSync(data)
  mkdirSync(folder)
  const routes = {}, listeners = {}, store = {}, sent = [], events = [], runtime = [], prompts = [], replies = []
  const agent = { status: 'running', inbox: { nextTurn: [], nextStep: [] }, cancel() {}, model: { select() {} },
    session: { id: 'worker', header: {}, get seq() { return events.length }, eventAt: i => events[i] },
    followup(m) { sent.push(m) } }
  const ctx = {
    provide(k, v) { ctx[k] = v }, get: k => ctx[k], effect(fn) { const dispose = fn(); if (dispose) t.after(dispose) },
    on(k, f) { (listeners[k] ??= []).push(f); return () => {} },
    agents: new Map([['worker', agent]]),
    sessionController: { create: async () => ({ sessionId: 'worker' }), rename: async () => {},
      resolveAgent: async id => ({ agent: id === 'worker' ? agent : { followup() {}, session: {} } }) },
  }
  store['orchestrator.json'] = { swarmEnabled: true, swarmSentinel: true, externalWorkRoot: join(root, 'external') }
  const host = { ctx, config: { dataDir: data }, file: p => join(data, p), sensitiveRefs: new SensitiveRefStore(data),
    load: (file, fallback) => store[file] ?? fallback, save: (file, value) => { store[file] = structuredClone(value) },
    body: async r => r.body, route: (k, h) => { routes[k] = h }, ms: n => n, log: () => {}, ready: Promise.resolve(),
    model: { erased: new Set(), async *stream(req) {
      prompts.push(req)
      yield { type: 'text-delta', text: replies.shift() ?? '' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } },
    mind: { call: async (_, e) => { runtime.push(e); return {} } },
  }
  const orch = createOrchestrator(host, { synthetic })
  let lookup
  orch.registerMasterTools = (_, get) => { lookup = get }
  const { invalidate } = work(host, () => {}, undefined, orch)
  const launch = (opts = {}) => ctx.kinSteward.delegate({ folder, session: 'parent', task: 'inspect', label: 'test', ...opts })
  const get = (name, query = '') => routes['/api/kin/' + name].GET({ url: '/?workId=worker' + query })
  const post = (name, body) => routes['/api/kin/' + name].POST({ signal: new AbortController().signal, body: { workId: 'worker', ...body } })
  const complete = async (text, extra = [], kind = 'stop') => {
    events.push({ type: 'turn/start' }, ...extra, { type: 'assistant/message', data: {
      message: { content: [{ type: 'text', text }] }, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind } } }] } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    agent.status = 'idle'
    listeners['agent/status'][0]({ agent, status: 'idle' })
    await tick()
  }
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: folder })
  return { data, folder, orch, sent, runtime, prompts, replies, launch, complete, git, get, post, invalidate,
    run: args => orch.runSpecialistTool(lookup('worker'), { prompt: 'inspect', specialistId: 'astra', ...args }) }
}

test('room nickname and longest CJK mention resolve before native resume, with fixed neutral prompts', async t => {
  const calls = []
  const f = fixture(t, async req => {
    calls.push(req)
    return req.resume ? ok : { ...fail(''), stdout: JSON.stringify({ type: 'turn.failed', error: { message: 'HTTP 503' } }) }
  })
  const cfg = f.orch.config()
  cfg.specialists[0].displayName = '小猫'
  cfg.specialists[1].displayName = '小猫老师🌙'
  f.orch.saveConfig(cfg)
  await f.launch()
  for (const specialistId of ['＠小猫老师检查', '@小猫老师🌙检查', '@小猫检查']) {
    assert.equal((await f.run({ specialistId })).health, 'completed')
  }
  assert.deepEqual(calls.filter(c => c.resume).map(c => [c.profile.id, c.resume, c.prompt]), [
    ['astra', 'native', '继续完成刚才中断的工作。'], ['astra', 'native', '继续完成刚才中断的工作。'],
    ['opus', 'native', 'Continue from where you stopped.'],
  ])
})

test('permanent CLI errors, audits, ephemeral sessions and missing handles never trigger automatic resume', async t => {
  let result, count = 0
  const f = fixture(t, async () => { count++; return result })
  await f.launch()
  for (const error of ['400', '401', '402', '403', '404', '413', '429', 'limit', 'login', 'region']) {
    result = fail(error + ' ECONNRESET')
    await f.run({ fallbackIds: ['neon'] })
  }
  result = fail('stream disconnected')
  await f.run({ ephemeral: true })
  await f.run({ purpose: 'gate-audit' })
  await f.run({})
  assert.equal(count, 18)
  delete result.nativeId
  await f.run({})
  assert.equal(count, 19)
})

test('real Git checkpoint before a write, diff, restore, undo and source erasure', async t => {
  const f = fixture(t, async req => {
    if (req.purpose === 'gate-audit') return { ...ok, stdout: '{"verdict":"passed"}' }
    writeFileSync(file, 'new\n')
    return ok
  })
  const file = join(f.folder, 'notes.md')
  f.git('init', '-q')
  writeFileSync(file, 'old\n')
  f.git('add', 'notes.md')
  const item = await f.launch({ sourceMessageId: 'origin' })
  assert.equal((await f.run({ write: true, candidatePaths: ['notes.md'] })).health, 'completed')
  const { checkpoints: [{ tree }] } = await f.get('steward/checkpoints')
  const { diff } = await f.get('steward/checkpoints', '&tree=' + tree)
  assert.deepEqual(diff.paths, ['notes.md'])
  assert.match(diff.patch, /-old\n\+new/)
  await assert.rejects(f.post('steward/checkpoints/restore', { tree }), { status: 409 })
  await f.complete('完成')
  for (let i = 0; i < 300 && item.state === 'running'; i++) await wait(10)
  assert.equal(item.state, 'done', item.failureReason)
  const afterGate = await f.get('steward/checkpoints')
  assert.equal(afterGate.checkpoints.length, 2)
  assert.notEqual(afterGate.checkpoints[1].tree, tree)
  const { before } = await f.post('steward/checkpoints/restore', { tree })
  assert.equal(readFileSync(file, 'utf8'), 'old\n')
  await f.post('steward/checkpoints/restore', { tree: before.tree })
  assert.equal(readFileSync(file, 'utf8'), 'new\n')
  await f.invalidate(['origin'])
  assert.deepEqual(await f.orch.listCheckpoints(f.folder), [])
})

test('an unavailable judge retries only the judge, then one worker turn, then confirmed completion', async t => {
  const f = fixture(t)
  const item = await f.launch({ sourceMessageId: 'origin' })
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  f.replies.push('invalid', '{"met":false,"reason":"missing result"}', '{"met":true,"reason":"verified"}')
  await f.post('steward/goal', { condition: 'run checks' })
  await f.complete('ready')
  assert.equal(item.goal.evalFailures, 1)
  t.mock.timers.tick(29999)
  await tick()
  assert.equal(f.prompts.length, 1)
  assert.equal(f.sent.length, 1)
  t.mock.timers.tick(1)
  await tick()
  assert.equal(f.prompts.length, 2)
  assert.equal(f.sent.length, 2)
  assert.match(f.sent[1].content[0].text, /missing result/)
  await f.complete('好的，**已完成核验**。')
  assert.ok(item.goal.achievedAt)
  assert.equal(item.state, 'done')
  assert.equal(f.runtime.find(e => e.kind === 'task-result').replyTo, 'origin')
  const view = await f.get('work')
  assert.equal(view.work[0].sourceMessageId, 'origin')
  assert.equal(view.notices[0].preview, '已完成核验')
})

test('only a tool-free stop is nudged, with a finite streak and startup alert suppression', async t => {
  const f = fixture(t)
  const item = await f.launch()
  for (let i = 0; i < nudge.MAX_ANNOUNCED_CONTINUES + 1; i++) await f.complete('Let me check the files.')
  assert.equal(f.sent.length, 1 + nudge.MAX_ANNOUNCED_CONTINUES)
  assert.equal(f.sent[1].content[0].text, nudge.ANNOUNCED_NUDGE)
  assert.equal(item.state, 'done')
  assert.equal((await f.get('work')).notices, undefined)
})

test('recipe discovery uses actual successful tools without a model, click writes a discoverable Skill', async t => {
  const f = fixture(t)
  const item = await f.launch()
  item.files = [join(f.folder, 'sample.ts')]
  writeFileSync(item.files[0], 'export {}')
  item.gateSkipped = true
  await f.complete('Let me check the files.', ['read', 'bash', 'mcp__repo__write'].flatMap(name => [
    { type: 'tool/call', data: { name, callId: name } },
    { type: 'tool/result', data: { message: { toolCallId: name, content: [] } } },
  ]))
  assert.equal(f.sent.length, 1)
  const { readyRecipes } = await f.get('skills/recipes')
  assert.equal(readyRecipes[0].id, 'tool-pipeline')
  assert.equal(f.prompts.length, 0)
  f.replies.push('---\nname: repo-check\ndescription: Review code\n---\nRun checks and read the result.')
  const result = await f.post('skills/recipes', { recipeId: readyRecipes[0].id })
  assert.equal(result.name, 'repo-check')
  assert.equal(scanKinSkills(join(f.data, 'KIN', 'skills'))[0].name, 'repo-check')
  assert.equal(f.prompts.length, 1)
})

test('opt-in idle cleanup retires only the clean idle worktree', async t => {
  const f = fixture(t)
  assert.equal(f.orch.config().autoCleanupWorktrees, false)
  f.git('init', '-q')
  writeFileSync(join(f.folder, 'sample'), 'original')
  f.git('add', 'sample')
  f.git('commit', '-qm', 'base')
  await f.orch.recover()
  await f.launch()
  for (const runId of ['clean', 'dirty', 'worker']) {
    const row = await f.orch.worktrees.create({ runId, workId: runId, generation: 1, slotOrder: 1, role: 'slot', kind: 'kin_delegate', folder: f.folder })
    if (runId === 'dirty') writeFileSync(join(row.wtDir, 'sample'), 'preserve')
  }
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() + 3600_001 })
  const manager = f.orch.worktrees
  const sweep = t.mock.method(manager, 'sweepIdle')
  f.orch.saveConfig({ ...f.orch.config(), autoCleanupWorktrees: true })
  t.mock.timers.tick(15 * 60_000)
  assert.equal(sweep.mock.callCount(), 1)
  const result = await sweep.mock.calls[0].result
  assert.deepEqual(result.removed, ['clean'])
  assert.deepEqual(result.skippedDirty, ['dirty'])
  assert.deepEqual(f.orch.worktrees.list().map(r => r.runId), ['dirty', 'worker'])
  f.orch.saveConfig({ ...f.orch.config(), autoCleanupWorktrees: false })
  t.mock.timers.tick(15 * 60_000)
  assert.equal(sweep.mock.callCount(), 1)
})
