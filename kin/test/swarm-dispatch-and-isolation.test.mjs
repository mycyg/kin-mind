import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ToolsService, defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { createTestSession } from './helpers/session.mjs'

process.env.KIN_SWARM_DISABLE_CLI_DISCOVERY = '1'
const root = resolve(import.meta.dirname, '..')
const tmp = realpathSync(mkdtempSync(join(root, '.test-dispatch-')))
after(() => rmSync(tmp, { recursive: true, force: true }))
const outfile = join(tmp, 'swarm.mjs')
await build({ stdin: { resolveDir: join(root, 'src'), loader: 'ts', contents: [
  "export { createOrchestrator, isHighRiskApproval } from './steward/orchestrator.ts'",
  "export { cliArguments, HostProcessRunner, runSpecialist } from './steward/backends.ts'",
  "export { SensitiveRefStore } from './sensitive-refs.ts'",
].join('\n') }, outfile, platform: 'node', format: 'esm', bundle: true, packages: 'external',
  define: { 'process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC': '"0"' } })
const { createOrchestrator, isHighRiskApproval, cliArguments, HostProcessRunner, runSpecialist, SensitiveRefStore } = await import(pathToFileURL(outfile).href)

const args = { specialistId: 'task', prompt: 'inspect sample' }
const failure = { health: 'failed', code: 1, stdout: '', stderr: 'backend error' }
function fixture(synthetic) {
  const dir = mkdtempSync(join(tmp, 'case-'))
  const dataDir = join(dir, 'data'), workspaceRoot = join(dir, 'project')
  mkdirSync(dataDir)
  mkdirSync(workspaceRoot)
  const hooks = {}
  const ctx = {
    get: key => ctx[key],
    on(name, fn) { (hooks[name] ??= []).push(fn); return () => {} },
  }
  const config = { swarmEnabled: true, specialistMcp: true, specialistPeerAsk: 'via-kin' }
  const host = { ctx, config: { dataDir }, sensitiveRefs: new SensitiveRefStore(dataDir),
    load: (key, fallback) => key === 'orchestrator.json' ? config : fallback, log() {}, save() {} }
  // Exercise the CLI's own workspace lock, replacing only the process launch.
  const runner = new HostProcessRunner(dataDir, {})
  const [launch] = Object.getOwnPropertySymbols(HostProcessRunner.prototype)
  const launches = []
  runner[launch] = async req => { launches.push(req); return failure }
  const api = createOrchestrator(host, { runner, synthetic })
  const abort = new AbortController()
  const boundary = { workspaceRoot, dataDir, writableRoots: [workspaceRoot], readableRoots: [workspaceRoot],
    network: true, allowShell: true, allowExternalEffects: true, strictIsolation: false, writeScope: 'workspace-sandbox' }
  const b = { workId: 'work', generation: 1, room: api.createRoom('work', 1), boundary,
    isCurrent: () => true, signal: abort.signal, sourceIds: () => [] }
  return { api, b, ctx, hooks, runner, launches, abort }
}

test('four scratch writers reach the CLI launch boundary before any releases its lock', async () => {
  const { api, b, runner } = fixture()
  const config = api.config()
  config.specialists.push({ ...config.specialists.find(p => p.id === 'astra'), id: 'other', model: 'other' })
  api.saveConfig(config)
  const root = join(b.boundary.dataDir, 'works', b.workId)
  mkdirSync(root, { recursive: true })
  b.scratch = true
  Object.assign(b.boundary, { workspaceRoot: root, readableRoots: [root], writableRoots: [root],
    exemptDirs: [root], blockedDirs: [b.boundary.dataDir] })
  const [launch] = Object.getOwnPropertySymbols(HostProcessRunner.prototype)
  const gate = Promise.withResolvers(), roots = []
  runner[launch] = async req => {
    roots.push(req.boundary.workspaceRoot)
    await gate.promise
    return failure
  }
  const seats = ['task', 'neon', 'astra', 'other']
  const pending = seats.map(specialistId => api.runSpecialistTool(b, { ...args, specialistId, write: true }))
  await new Promise(resolve => setImmediate(resolve))
  const concurrent = roots.slice()
  gate.resolve()
  try {
    const results = await Promise.all(pending)
    assert.deepEqual(concurrent.sort(), seats.map(id => join(root, 'slots', id)).sort(), JSON.stringify(results))
  } finally { runner.clearWork(b.workId) }
})

for (const specialistId of ['task', 'neon']) {
  test('parked workspace rejects ' + specialistId + ' before any announcement', async () => {
    const { api, b, runner, launches } = fixture()
    const write = { ...args, specialistId, write: true }
    await runner.locks.withLock(b.boundary.workspaceRoot, async () => {
      const result = await api.runSpecialistTool(b, write)
      assert.equal(result.stderr, 'workspace-parked')
      assert.deepEqual(launches, [])
      assert.deepEqual(b.room.watch(), [])
    }, b.signal, control => control.park('owner'))
    if (specialistId === 'neon') {
      await api.runSpecialistTool(b, write)
      assert.equal(launches.length, 1)
      assert.deepEqual(b.room.watch().map(e => e.kind), ['speech', 'status'])
    }
  })
}

test('an announced failure gets a separate, source-linked master status', async () => {
  const { api, b } = fixture(async () => failure)
  const sources = new Map()
  b.recordSources = (id, ids) => sources.set(id, ids)
  const result = await api.runSpecialistTool(b, { ...args, dependencyIds: ['source'] })
  assert.equal(result.health, 'failed')
  const events = b.room.watch()
  assert.deepEqual(events.map(e => e.kind), ['speech', 'status'])
  const [dispatch, status] = events
  assert.match(dispatch.message, /^@task /)
  assert.equal(status.specialistId, 'master')
  assert.match(status.message, /task.*failed/)
  assert.equal(new Set([result.runId, dispatch.runId, status.runId]).size, 3)
  assert.deepEqual(sources.get(status.runId), ['source'])
})

test('a thrown backend error reports the health without publishing diagnostics', async () => {
  const { api, b } = fixture(async () => { throw Error('sample diagnostic') })
  const result = await api.runSpecialistTool(b, args)
  assert.equal(result.stderr, 'sample diagnostic')
  const status = b.room.watch().at(-1)
  assert.equal(status.kind, 'status')
  assert.match(status.message, /task.*failed/)
  assert.doesNotMatch(status.message, /sample diagnostic/)
})

test('work abort and generation change leave no extra failure status', async () => {
  for (const reason of ['work-stopped', 'generation-changed']) {
    const { api, b, abort } = fixture(async () => { abort.abort(Error(reason)); return failure })
    assert.equal((await api.runSpecialistTool(b, args)).health, reason)
    assert.deepEqual(b.room.watch().map(e => e.kind), ['speech'])
  }
})

test('CLI transport retry resumes the same run without repeating the dispatch', async () => {
  const attempts = []
  const { api, b } = fixture(async req => {
    attempts.push([req.runId, req.resume])
    return req.resume ? { health: 'completed', code: 0, stderr: '', stdout: 'done' }
      : { ...failure, nativeId: 'session', stderr: 'ECONNRESET' }
  })
  const result = await api.runSpecialistTool(b, { ...args, specialistId: 'neon' })
  assert.equal(result.health, 'completed')
  assert.deepEqual(attempts, [[result.runId, undefined], [result.runId, 'session']])
  assert.deepEqual(b.room.watch().map(e => e.message), ['@neon inspect sample', 'done'])
})

const tool = name => defineTool({ name, description: name, parameters: {},
  output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
  execute: async () => 'ok' })

for (const timing of ['before', 'after']) {
  test('isolated tools exclude host registrations ' + timing + ' mount and keep collaboration', async t => {
    const { api, b, ctx, hooks } = fixture()
    const services = new Context()
    let projectTools
    services.provide('systemPrompt', { tools(provider) { projectTools = provider } })
    new ToolsService(services)
    services.tools.setRoot(new NativeToolRegistry())
    const inherited = ['read', 'read_image', 'todo', 'todo_write', 'write', 'edit', 'web_search', 'web_fetch']
    for (const name of [...inherited, 'other_tool']) services.tools.register(tool(name))
    const createAgent = (id, header) => {
      const agent = { session: createTestSession(id, undefined, header) }
      const scope = createScope(services, agent)
      agent.ctx = scope.ctx
      t.after(() => scope.dispose())
      return agent
    }
    const master = createAgent(b.workId, { agentPreset: 'kin-swarm-master' })
    Object.assign(ctx, { tools: services.tools, agents: new Map([[b.workId, master]]),
      sandboxPolicy: { overrideOf: () => 'workspace-write' }, approval: { overrideOf: () => 'ask' },
      agentPresets: { resolve: async id => ({ id }) } })
    t.after(api.registerMasterTools(ctx, id => id === b.workId ? b : undefined))
    for (const hook of hooks['agent/created']) hook({ agent: master })
    const expected = [...inherited, 'work_search_files', 'ask_kin', 'peer_ask', 'report_step', 'read_output'].sort()
    let exposed, declared, requested, sections, lookup
    ctx.subagents = { async startActivation({ childId, agentPreset }) {
      const agent = createAgent(childId, { parentSession: b.workId, agentPreset })
      const tools = agent.ctx.tools
      if (timing === 'before') tools.register(tool('cua_run_code'))
      for (const hook of hooks['agent/created']) hook({ agent })
      if (timing === 'after') tools.register(tool('cua_run_code'))
      exposed = tools.getAll(agent).map(t => t.name).sort()
      lookup = tools.get('cua_run_code', agent)
      const { schemas } = projectTools({ scope: agent, toolStep: ToolStep.capture(services.tools, agent) })
      declared = schemas.map(t => t.name).sort()
      const request = await (hooks['agent/request'] ?? []).reduceRight((next, hook) => () => hook({ agent }, next),
        async () => ({ tools: [...schemas, { name: 'cua_run_code' }, { name: 'other_tool' }] }))()
      requested = request.tools.map(t => t.name).sort()
      const assembly = await hooks['system-prompt/assemble'][0]({}, { session: agent.session }, async () => ({
        sections: [agentPreset, 'computer-use:dsh-cua'].map(name => ({ name })), variables: {} }))
      sections = assembly.sections.map(s => s.name)
      for (const name of expected) assert.equal(typeof tools.get(name, agent)?.execute, 'function', name)
      const progress = await tools.get('report_step', agent).execute({ text: 'checked' }, { agent, signal: b.signal, callId: 'step' })
      assert.equal(JSON.parse(progress).accepted, true)
      return { result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose() {
        for (const hook of hooks['agent/disposed']) hook({ agent })
      } }
    } }
    const name = 'work_call_specialist'
    const input = { ...args, write: true, ephemeral: true }
    const result = JSON.parse(await master.ctx.tools.get(name, master).execute(input,
      { agent: master, name, arguments: input, signal: b.signal, callId: 'dispatch' }))
    assert.equal(result.health, 'completed', result.reason)
    assert.deepEqual(exposed, expected)
    assert.equal(lookup, undefined)
    assert.deepEqual(declared, expected)
    assert.deepEqual(requested, expected)
    assert.deepEqual(sections, ['kin-swarm-isolated'])
    assert.ok(master.ctx.tools.get('other_tool', master))
  })
}

test('AGY cleanup uses a dedicated writable directory and skips a retained conversation', async () => {
  const { api, b, runner } = fixture()
  const calls = []
  const [launch] = Object.getOwnPropertySymbols(HostProcessRunner.prototype)
  runner[launch] = async req => {
    calls.push(req)
    return { health: 'completed', code: 0, stderr: '', stdout: req.purpose === 'clean' ? '' :
      JSON.stringify({ event: 'result', result: { conversation_id: 'session-1', status: 'SUCCESS', response: 'answer' } }) }
  }
  const run = ephemeral => api.runSpecialistTool(b, { ...args, specialistId: 'neon', ephemeral })
  const first = await run(true)
  assert.equal(first.health, 'completed', first.stderr)
  const clean = calls[1]
  assert.equal(clean.purpose, 'clean')
  assert.deepEqual(clean.argv.slice(1), ['conversations', 'clean', '--yes', 'session-1'])
  assert.equal(clean.write, true)
  assert.notEqual(clean.boundary.workspaceRoot, b.boundary.workspaceRoot)
  assert.deepEqual(clean.boundary.writableRoots, [clean.boundary.workspaceRoot])
  assert.equal(clean.boundary.allowShell, true)
  assert.equal((await run(false)).health, 'completed')
  assert.equal((await run(true)).health, 'completed')
  assert.equal(calls.filter(c => c.purpose === 'clean').length, 1)
})

for (const [seat, code] of [['task', 'permission_denied'], ['task', 'APPROVAL_UNAVAILABLE'], ['neon'], ['astra'], ['astra', 'Read-only file system']]) {
  test([seat, code].filter(Boolean).join(' ') + ' CLI denial with no prose keeps the native id through owner approval', async () => {
    const { api, b, runner } = fixture()
    const [launch] = Object.getOwnPropertySymbols(HostProcessRunner.prototype)
    const calls = []
    const id = seat === 'astra' ? crypto.randomUUID() : 'session-1'
    let approvals = 0
    b.waitForHuman = async ([target], request) => {
      approvals++
      const reason = code ?? (seat === 'astra' ? 'Operation not permitted' : 'permission denied')
      assert.ok(target.role.includes(reason), target.role)
      assert.ok(request.arguments.plain.includes(reason), request.arguments.plain)
      return true
    }
    runner[launch] = async req => {
      calls.push(req)
      const resume = calls.length === 2
      const events = seat === 'task' ? [
        { type: 'session', sessionId: id },
        ...resume ? [] : [{ type: 'tool_result', status: 'error', error: { name: 'ApprovalError', code } }],
        { type: 'final', sessionId: id, reason: { kind: 'completed' }, text: resume ? 'done' : '' },
      ] : seat === 'astra' ? [
        { type: 'thread.started', thread_id: id },
        { type: 'item.completed', item: resume ? { type: 'agent_message', text: 'done' }
          : { type: 'command_execution', status: 'failed', exit_code: 1, aggregated_output: code ?? 'Operation not permitted' } },
        { type: 'turn.completed' },
      ] : [
        { event: 'init', init: { conversation_id: id } },
        { event: 'result', result: resume ? { status: 'SUCCESS', response: 'done' }
          : { status: 'FAILED', error: 'permission denied' } },
      ]
      return { health: 'completed', code: 0, stderr: '', stdout: events.map(e => JSON.stringify(e)).join('\n') }
    }
    try {
      const result = await api.runSpecialistTool(b, { ...args, specialistId: seat })
      assert.equal(result.health, 'completed', result.stderr)
      assert.equal(result.response, 'done')
      assert.equal(approvals, 1)
      assert.equal(calls.length, 2)
      assert.equal(calls[0].runId, calls[1].runId)
      assert.equal(calls[0].write, false)
      assert.equal(calls[1].write, true)
      if (seat === 'task') {
        assert.deepEqual(calls[1].argv.slice(1), ['headless', '--json', '--session-id', id, '--permission-mode', 'workspace-write', '-'])
        assert.ok(calls[0].runtimeWritableDir)
        assert.equal(calls[0].runtimeWritableDir, calls[1].runtimeWritableDir)
      } else if (seat === 'astra') {
        assert.equal(calls[1].argv[calls[1].argv.indexOf('resume') + 1], id)
        assert.deepEqual(calls[0].codexHome, calls[1].codexHome)
      } else {
        assert.equal(calls[1].argv[calls[1].argv.indexOf('--resume') + 1], id)
        assert.equal(calls[1].argv[calls[1].argv.indexOf('--mode') + 1], 'auto')
      }
    } finally { runner.clearWork(b.workId) }
  })
}

test('a conflicting final session id cannot authorize a headless resume', async () => {
  const { api, b, runner } = fixture()
  const [launch] = Object.getOwnPropertySymbols(HostProcessRunner.prototype)
  let approvals = 0
  b.waitForHuman = async () => { approvals++; return true }
  runner[launch] = async () => ({ health: 'completed', code: 0, stderr: '', stdout: [
    { type: 'session', sessionId: 'original' },
    { type: 'tool_result', status: 'error', error: { code: 'APPROVAL_UNAVAILABLE' } },
    { type: 'final', sessionId: 'changed', reason: { kind: 'completed' } },
  ].map(e => JSON.stringify(e)).join('\n') })
  try {
    const result = await api.runSpecialistTool(b, args)
    assert.equal(result.stderr, 'native-session-mismatch')
    assert.equal(approvals, 0)
  } finally { runner.clearWork(b.workId) }
})

test('recovered intermediate permission errors on completed workspace-write Codex and Claude runs stay completed', async () => {
  const { api, b, runner } = fixture()
  const [launch] = Object.getOwnPropertySymbols(HostProcessRunner.prototype)
  const codexId = crypto.randomUUID(), claudeId = crypto.randomUUID()
  let approvals = 0, launches = 0
  b.waitForHuman = async () => { approvals++; return true }
  runner[launch] = async req => {
    launches++
    if (req.backend === 'codex-cli') {
      return {
        health: 'completed', code: 0, stderr: '',
        stdout: [
          { type: 'thread.started', thread_id: codexId },
          { type: 'item.completed', item: { type: 'command_execution', status: 'failed', exit_code: 1, aggregated_output: "python3: couldn't open cache file (errno=Operation not permitted)" } },
          { type: 'item.completed', item: { type: 'agent_message', text: 'all outputs written cleanly' } },
          { type: 'turn.completed' },
        ].map(e => JSON.stringify(e)).join('\n'),
      }
    }
    return {
      health: 'completed', code: 0, stderr: '',
      stdout: [
        { type: 'system', subtype: 'init', session_id: claudeId },
        { type: 'result', session_id: claudeId, is_error: false, result: 'finished editing workspace',
          permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'ls' } }] },
      ].map(e => JSON.stringify(e)).join('\n'),
    }
  }
  try {
    const codexRes = await api.runSpecialistTool(b, { specialistId: 'astra', prompt: 'build files', write: true })
    assert.equal(codexRes.health, 'completed', codexRes.stderr)
    assert.equal(codexRes.response, 'all outputs written cleanly')
    assert.equal(approvals, 0)
    assert.equal(launches, 1)

    const claudeProfile = api.config().specialists.find(p => p.id === 'opus')
    const claudeWriteRes = await runSpecialist({ host: runner }, {
      workId: b.workId, generation: 1, runId: 'r-claude-rw', boundary: b.boundary, signal: b.signal,
      silenceMs: 1000, stallMs: 2000, profile: claudeProfile, prompt: 'edit workspace', write: true,
    })
    assert.equal(claudeWriteRes.health, 'completed')
    // Read-only Claude with permission_denials still surfaces permission-denied so it can escalate to write.
    const claudeReadRes = await runSpecialist({ host: runner }, {
      workId: b.workId, generation: 1, runId: 'r-claude-ro', boundary: b.boundary, signal: b.signal,
      silenceMs: 1000, stallMs: 2000, profile: claudeProfile, prompt: 'edit workspace', write: false,
    })
    assert.equal(claudeReadRes.health, 'permission-denied')
  } finally { runner.clearWork(b.workId) }
})

test('read-only claude-cli adds --add-dir for boundary.inputsDir under --restricted', () => {
  const { b } = fixture()
  const inputsDir = join(b.boundary.dataDir, 'inputs')
  mkdirSync(inputsDir)
  const profile = { id: 'opus', enabled: true, backend: 'claude-cli', model: 'opus', approvalMode: 'auto', strengths: '', weaknesses: '', notes: '' }
  const ro = cliArguments({ ...b, profile, prompt: 'read', write: false, boundary: { ...b.boundary, inputsDir } })
  assert.ok(ro.includes('--restricted'))
  const addIdx = ro.indexOf('--add-dir')
  assert.ok(addIdx > 0 && ro[addIdx + 1] === realpathSync(inputsDir))
  const rw = cliArguments({ ...b, profile, prompt: 'edit', write: true, boundary: { ...b.boundary, inputsDir } })
  assert.equal(rw.includes('--add-dir'), false)
  const noInputs = cliArguments({ ...b, profile, prompt: 'read', write: false })
  assert.equal(noInputs.includes('--add-dir'), false)
})

test('permission resume with liveRuns and specialistMcp issues a fresh MCP attemptId and succeeds', async () => {
  const { api, b, runner } = fixture()
  const [launch] = Object.getOwnPropertySymbols(HostProcessRunner.prototype)
  const id = crypto.randomUUID()
  const calls = [], tokens = []
  b.waitForHuman = async () => true
  runner[launch] = async (req, env) => {
    calls.push(req)
    tokens.push(env.KIN_SWARM_MCP_TOKEN)
    const resume = calls.length === 2
    return {
      health: 'completed', code: 0, stderr: '',
      stdout: [
        { type: 'thread.started', thread_id: id },
        { type: 'item.completed', item: resume ? { type: 'agent_message', text: 'resumed ok' }
          : { type: 'command_execution', status: 'failed', exit_code: 1, aggregated_output: 'Operation not permitted' } },
        { type: 'turn.completed' },
      ].map(e => JSON.stringify(e)).join('\n'),
    }
  }
  try {
    const run = api.liveRuns.start(b, { specialistId: 'astra', prompt: 'inspect and fix' })
    const result = await run.completion
    assert.equal(result.health, 'completed', result.stderr)
    assert.equal(result.response, 'resumed ok')
    assert.equal(calls.length, 2)
    assert.ok(tokens[0] && tokens[1] && tokens[0] !== tokens[1], 'expected distinct MCP tokens per launch attempt')
  } finally { runner.clearWork(b.workId) }
})

test('commander-full delegates read-only permission upgrade in a creation workspace under dataDir while still flagging secrets', async () => {
  const dir = mkdtempSync(join(tmp, 'creation-'))
  const dataDir = join(dir, 'data')
  const creationWs = join(dataDir, 'KIN/creations/p_demo/s_demo')
  mkdirSync(creationWs, { recursive: true })
  assert.equal(isHighRiskApproval({ workspaceRoot: creationWs, candidatePaths: ['strip.svg'], prompt: 'check strip.svg and make_print.py' }, dataDir), null)
  assert.ok(isHighRiskApproval({ workspaceRoot: creationWs, candidatePaths: ['.env'], prompt: 'read' }, dataDir))
  assert.ok(isHighRiskApproval({ workspaceRoot: creationWs, prompt: 'cat ../../db/memory.sqlite3' }, dataDir))
  assert.ok(isHighRiskApproval({ workspaceRoot: creationWs, prompt: 'cat ~/.ssh/config' }, dataDir))

  const hooks = {}
  const ctx = { get: key => ctx[key], on(name, fn) { (hooks[name] ??= []).push(fn); return () => {} } }
  const config = { swarmEnabled: true, specialistMcp: true, kinApprovalPolicy: 'commander-full' }
  const host = { ctx, config: { dataDir }, sensitiveRefs: new SensitiveRefStore(dataDir),
    load: (key, fallback) => key === 'orchestrator.json' ? config : fallback, log() {}, save() {} }
  const runner = new HostProcessRunner(dataDir, {})
  const [launch] = Object.getOwnPropertySymbols(HostProcessRunner.prototype)
  const id = crypto.randomUUID()
  let kinReviews = 0, humanApprovals = 0, launches = 0
  runner[launch] = async () => {
    launches++
    return {
      health: 'completed', code: 0, stderr: '',
      stdout: [
        { type: 'thread.started', thread_id: id },
        { type: 'item.completed', item: launches === 2 ? { type: 'agent_message', text: 'approved by kin' }
          : { type: 'command_execution', status: 'failed', exit_code: 1, aggregated_output: 'Operation not permitted' } },
        { type: 'turn.completed' },
      ].map(e => JSON.stringify(e)).join('\n'),
    }
  }
  const api = createOrchestrator(host, {
    runner,
    reviewApproval: async () => { kinReviews++; return { decision: 'allow', reason: 'creation workspace write' } },
  })
  const abort = new AbortController()
  const boundary = { workspaceRoot: creationWs, dataDir, writableRoots: [creationWs], readableRoots: [creationWs],
    exemptDirs: [creationWs], network: true, allowShell: true, allowExternalEffects: true, strictIsolation: false, writeScope: 'workspace-sandbox' }
  const b = { workId: 'work-creation', generation: 1, room: api.createRoom('work-creation', 1), boundary,
    isCurrent: () => true, signal: abort.signal, sourceIds: () => [],
    waitForHuman: async () => { humanApprovals++; return false } }
  try {
    const result = await api.runSpecialistTool(b, { specialistId: 'astra', prompt: 'inspect strip.svg', candidatePaths: ['strip.svg'], write: false })
    assert.equal(result.health, 'completed', result.stderr)
    assert.equal(result.response, 'approved by kin')
    assert.equal(kinReviews, 1)
    assert.equal(humanApprovals, 0)
    assert.equal(launches, 2)
  } finally { runner.clearWork(b.workId) }
})
