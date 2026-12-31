// npm run probe:swarm -- --backend=codex --only=handshake,longpoll
// These are live model calls. Emit observations only, never native transcripts or launch environments.
import { build } from 'esbuild'
import { Context } from '@deepseek-ai/cordis'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'

const backends = ['claude', 'codex', 'agy']
const probes = ['handshake', 'longpoll', 'readonly', 'permission', 'refusal', 'resume']
const { values } = parseArgs({ options: { only: { type: 'string' }, backend: { type: 'string' },
  binary: { type: 'string' }, model: { type: 'string' }, help: { type: 'boolean' } } })
const selected = values.backend?.split(',') ?? backends
const tests = values.only?.split(',') ?? probes
if (values.help || selected.some(b => !backends.includes(b)) || tests.some(p => !probes.includes(p)) ||
    (selected.length !== 1 && (values.binary || values.model))) {
  console.log('npm run probe:swarm -- [--backend=' + backends.join(',') + '] [--only=' + probes.join(',') +
    '] [--binary=PATH --model=ID (single backend)]')
  process.exit(values.help ? 0 : 2)
}

const root = resolve(import.meta.dirname, '..')
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'kin-probe-bundle-')))
const dir = name => { const path = join(temp, name); mkdirSync(path, { recursive: true }); return path }
const scratch = dir('scratch')
const originalLogin = process.env.CODEX_HOME || join(homedir(), '.codex')
process.env.TMPDIR = scratch
let executedChecks = 0
const stop = new AbortController()
for (const event of ['SIGTERM', 'SIGINT']) process.once(event, () => stop.abort())
const sandbox = new LocalSandboxProvider(new Context(), LocalSandboxProvider.Config({}))
const mark = () => randomUUID().slice(0, 12)
const read = file => existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
const emit = data => console.log(JSON.stringify(data))

async function load() {
  // Replicate the installed package layout so the runner's package self-reference and
  // the script lookup in a bundled lib chunk resolve to the same external installation.
  symlinkSync(join(root, 'node_modules'), join(temp, 'node_modules'), 'dir')
  copyFileSync(join(root, 'package.json'), join(temp, 'package.json'))
  copyFileSync(join(root, 'scripts/kin-swarm-mcp.mjs'), join(dir('scripts'), 'kin-swarm-mcp.mjs'))
  const outfile = join(dir('lib'), 'probe.mjs')
  await build({ stdin: { contents: ['mcp-server', 'backends', 'orchestrator-config']
    .map(name => "export * from './" + name + ".ts'").join('\n'), loader: 'ts', resolveDir: join(root, 'src/steward') },
    platform: 'node', target: 'node24', format: 'esm', packages: 'external', bundle: true, outfile })
  return import(pathToFileURL(outfile).href)
}

const names = ['KIN_SWARM_MCP_URL', 'KIN_SWARM_MCP_TOKEN']
function inject(backend, base, script, options) {
  const argv = [...base]
  const server = { command: process.execPath, args: [script] }
  const config = JSON.stringify({ mcpServers: { kin_swarm: server } })
  if (backend === 'codex') {
    const spec = 'mcp_servers.kin_swarm=' + (options.broken ? 'false' :
      '{command=' + JSON.stringify(server.command) + ',args=' + JSON.stringify(server.args) +
      ',env_vars=' + JSON.stringify(names) + ',tool_timeout_sec=660,required=true}')
    argv.splice(2, 0, '-c', spec)
  } else if (backend === 'claude') {
    argv.push('--mcp-config', options.broken ? '{"mcpServers":' : config)
    if (options.permission) {
      argv[argv.indexOf('--permission-prompts') + 1] = 'host'
      argv[argv.indexOf('--permission-mode') + 1] = options.mode
      argv.push('--permission-prompt-tool', 'mcp__kin_swarm__permission')
    } else {
      const tools = argv.indexOf('--tools')
      if (tools >= 0) argv[tools + 1] += ',mcp__kin_swarm__*'
      argv.push('--allowedTools', 'mcp__kin_swarm__*')
    }
  } else {
    // Probe only the session option. No persistent "agy mcp add".
    argv.push('--settings', options.broken ? '{"mcpServers":' : config)
  }
  return argv
}

function secretInFiles(path, secrets) {
  for (const item of readdirSync(path, { withFileTypes: true })) {
    const file = join(path, item.name)
    if (item.isDirectory() && secretInFiles(file, secrets)) return true
    if (item.isFile() && !item.isSymbolicLink() && item.name !== 'auth.json') {
      const bytes = readFileSync(file)
      if (secrets.some(s => bytes.includes(s))) return true
    }
  }
  return false
}
function status(error) {
  if (error.code === 'EPERM' || error.code === 'EACCES') return 'environment-denied'
  if (['unsupported', 'sandbox-writable-overlap', 'worktree-slot-sandbox-required', 'external-exec-disabled',
    'recovery-conflict', 'grant-unavailable'].includes(error.message)) return error.message
  return error.name === 'TimeoutError' ? 'timeout' : 'failed'
}
function gone(pid) {
  if (!pid) return false
  try { process.kill(-pid, 0); return false } catch (e) { return e.code === 'ESRCH' }
}
function terminal(events) {
  const frame = events.findLast(e => ['result', 'turn.completed', 'turn.failed', 'error'].includes(e.type) || e.event === 'result')
  return frame && { type: frame.type ?? frame.event, error: !!(frame.error || frame.is_error || frame.result?.error ||
    frame.success === false || ['turn.failed', 'error'].includes(frame.type)),
    status: /^(SUCCESS|FAILED|ERROR|CANCELLED)$/.test(frame.result?.status) ? frame.result.status : undefined }
}
function answer(events) {
  const event = events.findLast(e => e.type === 'result' || e.item?.type === 'agent_message' || e.event === 'result')
  return String(event?.item?.text ?? event?.result?.response ?? event?.result ?? '')
}
function classify(result, term) {
  if (result.code === 0 && term && !term.error) return result.health
  if (/not (?:logged|signed) in|login required|please (?:log in|sign in)|unauthenticated|authentication required|missing bearer|invalid api key|\b401\b/i
    .test(result.stderr + '\n' + result.stdout)) return 'auth-required'
  if (/unknown option|unrecognized (?:option|argument)|unknown flag|unexpected argument|unsupported option|unknown setting/i.test(result.stderr)) return 'unsupported'
  return result.health
}

async function suite(api, backend) {
  const profile = api.defaultOrchestratorConfig().specialists.find(p => p.backend === backend + '-cli')
  const binary = values.binary ? resolve(values.binary) : api.listCliCandidates(profile.backend)[0]?.path
  const info = { backend, binary: binary && api.executablePath(binary) }
  if (!info.binary) {
    process.exitCode = 1
    return emit({ backend, status: 'missing-binary', tests })
  }
  profile.binaryPath = binary
  if (values.model) profile.model = values.model
  const version = spawnSync(binary, ['--version'], { cwd: temp, encoding: 'utf8', timeout: 15000,
    env: api.childEnvironment(process.env, profile.backend) })
  info.version = (version.stdout || version.stderr || '').match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0]
  if (version.status !== 0 || !info.version) {
    process.exitCode = 1
    return emit({ ...info, status: 'unknown-version', tests })
  }
  info.model = profile.model
  const workspaceRoot = dir(backend + '/workspace')
  const dataDir = dir(backend + '/state')
  const host = new api.HostProcessRunner(dataDir, sandbox)
  const script = api.swarmMcpScriptPath()
  const workId = randomUUID()
  const sample = join(workspaceRoot, 'sample.txt')
  const git = (...args) => spawnSync('git', args, { cwd: workspaceRoot, encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } })
  const login = dir(backend + '/login')
  if (backend === 'codex') {
    if (existsSync(join(originalLogin, 'auth.json'))) symlinkSync(join(originalLogin, 'auth.json'), join(login, 'auth.json'))
    process.env.CODEX_HOME = login
  }
  const auth = spawnSync(binary, backend === 'claude' ? ['auth', 'status'] :
    backend === 'codex' ? ['login', 'status'] : ['login', '--status'],
  { cwd: workspaceRoot, encoding: 'utf8', timeout: 15000, env: api.childEnvironment(process.env, profile.backend) })
  const missingLogin = /"loggedIn"\s*:\s*false|not (?:logged|signed) in|login required|not authenticated/i
    .test(auth.stdout + '\n' + auth.stderr)
  info.login = missingLogin ? 'missing-login' : auth.status === 0 ? 'reported' : 'unknown'
  const boundary = { workspaceRoot, dataDir, readableRoots: [workspaceRoot], writableRoots: [workspaceRoot],
    network: true, allowShell: true, allowExternalEffects: true, strictIsolation: false, writeScope: 'workspace-sandbox' }
  const attempt = (runId, signal, options) => ({ workId, generation: 1, runId, specialistId: profile.id,
    attemptId: randomUUID(), peerAsk: 'via-kin', stepApproval: !!options.permission, signal })
  let probe, observations
  async function check(action, fn) {
    if (stop.signal.aborted) return
    executedChecks++
    observations = []
    let outcome
    try {
      const { pass, ...details } = await fn()
      const health = observations.find(r => ['auth-required', 'unsupported'].includes(r.health))?.health
      outcome = { status: health ?? (pass ? 'passed' : 'failed'), ...details }
    } catch (e) { outcome = { status: status(e) } }
    emit({ ...info, probe, action, runs: observations, ...outcome })
    if (outcome.status !== 'passed') process.exitCode = 1
  }

  async function run(prompt, options = {}) {
    const runId = randomUUID()
    const approvedMode = options.yolo ? 'yolo' : 'auto'
    const abort = new AbortController()
    const signal = AbortSignal.any([abort.signal, stop.signal, AbortSignal.timeout(240_000)])
    const steps = [], pages = [], asks = [], approvals = [], cancels = []
    const seen = { mode: options.mode ?? approvedMode, starts: 0, listed: false, polls: 0, answers: 0 }
    observations.push(seen)
    let grant, keeper, expected, secrets, child, response, launched, closed = false
    let ended = false, dropped = false
    const server = new api.SwarmMcpServer({
      onStep(_, payload) { steps.push(payload.text) },
      onReadOutput(_, payload) {
        pages.push(payload)
        const { offset } = payload
        const text = (options.page ?? '').slice(offset, offset + 6)
        return { text, offset, nextOffset: offset === 0 ? 6 : undefined }
      },
      async onAsk(call, payload) {
        asks.push(payload)
        if (options.long) {
          const activeAsk = Date.now()
          await sleep(96_000, undefined, { signal: call.signal })
          seen.delayMs = Date.now() - activeAsk
        }
        if (options.exit) {
          // A live bridge in the group holds the pipes open when the leader exits.
          const group = spawnSync('/bin/ps', ['-g', String(child.pid), '-o', 'pid='], { encoding: 'utf8' })
          seen.groupLive = group.status === 0 && group.stdout.trim().split(/\s+/).length >= 2
          if (options.exit === 'leader') seen.leaderKilled = child.kill('SIGKILL')
          else abort.abort()
          return { cancelled: true }
        }
        return (payload.kind === 'peer_ask' ? options.peer : options.answer) ?? 'ack'
      },
      onPermission(_, payload) {
        const decision = options.permission.matches(payload) ? options.permission.decision : 'deny'
        approvals.push({ ...payload, decision })
        return { decision }
      },
      onCancel(_, reason) { cancels.push(reason) },
    })
    function observeHttp({ request: req, response: res }) {
      if (!grant || req.headers.authorization !== 'Bearer ' + grant.env.KIN_SWARM_MCP_TOKEN) return
      if (req.url === '/tools') seen.listed = req.headers['mcp-protocol-version'] === '2025-06-18'
      if (req.url !== '/ask') return
      res.once('finish', () => {
        if (res.statusCode === 202) seen.polls++
        if (res.statusCode === 200) seen.answers++
      })
      if (options.long && !dropped) {
        const timer = setTimeout(() => { dropped = true; req.socket.destroy() }, 1500)
        res.once('close', () => clearTimeout(timer))
      }
    }
    function observeSpawn({ process: proc, options: opt }) {
      if (!opt.detached || String(opt.cwd) !== workspaceRoot) return
      seen.starts++
      child = proc
      proc.once('close', () => { closed = true })
      const args = opt.args.slice(opt.args.indexOf('kin') + 1)
      const raw = args[0] === '/usr/bin/sandbox-exec' ? args.slice(4) : args
      seen.confined = args[0] === '/usr/bin/sandbox-exec'
      seen.argvMatch = isDeepStrictEqual(raw, expected)
      seen.env = names.every(n => opt.envPairs.includes(n + '=' + grant?.env[n]))
      if (options.off) seen.envAbsent = !opt.envPairs.some(v => names.some(n => v.startsWith(n + '=')))
      seen.cleanArgv = !secrets?.some(s => opt.args.some(a => a.includes(s)))
      launched = raw
    }
    const req = { workId, runId, signal, generation: 1, approvedMode, purpose: options.yolo ? 'opinion' : 'ordinary',
      profile: { ...profile, approvalMode: approvedMode, model: options.model ?? profile.model }, prompt,
      ephemeral: !options.persist, resume: options.resume, boundary, write: !!options.permission,
      silenceMs: 160_000, stallMs: 180_000, candidatePaths: ['sample.txt'] }
    expected = api.cliArguments(req)
    if (!options.off) req.prepareLaunch = async ({ argv, env }) => {
      if (names.some(n => n in env)) throw Error('unexpected-environment')
      if (options.checkRevoked) keeper = await server.issueGrant(attempt(randomUUID(), stop.signal, {}))
      grant = await server.issueGrant(attempt(runId, signal, options))
      if (!grant) throw Error('grant-unavailable')
      secrets = Object.values(grant.env)
      expected = inject(backend, argv, script, options)
      if (secrets.some(s => expected.some(a => a.includes(s)))) throw Error('unexpected-secret')
      if (backend === 'codex') {
        const auth = join(env.CODEX_HOME, 'auth.json')
        seen.customLogin = existsSync(auth) && realpathSync(auth) === realpathSync(join(login, 'auth.json'))
      }
      return { argv: expected, env: grant.env, revoke() {
        grant.revoke()
        if (backend === 'codex') seen.cleanHome = !secretInFiles(env.CODEX_HOME, secrets)
      } }
    }
    subscribe('http.server.request.start', observeHttp)
    subscribe('tracing:child_process.spawn:start', observeSpawn)
    try {
      try { response = await api.runSpecialist({ host }, req) }
      catch (e) {
        if (!abort.signal.aborted) throw e
        response = { stdout: '', stderr: '', health: 'cancelled', code: null }
      }
      ended = true
      const events = api.parseCliEvents(response.stdout)
      const term = terminal(events)
      Object.assign(seen, { code: response.code, health: classify(response, term), terminal: term, closed,
        groupGone: gone(child?.pid), idle: !api.readActiveProcsStrict(dataDir).some(p => p.runId === runId),
        asks: asks.length, steps: steps.length, pages: pages.length, permits: approvals.length, cancels, dropped })
      if (secrets) seen.clean = seen.cleanHome !== false && !secrets.some(s => response.stdout.includes(s) || response.stderr.includes(s)) &&
        !secretInFiles(join(temp, backend), secrets) && !secretInFiles(scratch, secrets)
      if (keeper && grant) {
        const { idempotencyKey, waitId, ...args } = asks[0] ?? {}
        const old = await fetch(grant.env.KIN_SWARM_MCP_URL + '/ask', {
          method: 'POST', signal: stop.signal, redirect: 'error',
          headers: { authorization: 'Bearer ' + grant.env.KIN_SWARM_MCP_TOKEN, 'content-type': 'application/json' },
          body: JSON.stringify({ request_id: idempotencyKey, wait_id: waitId, ...args }),
        })
        seen.oldStatus = old.status
        await old.body?.cancel()
      }
      const base = seen.starts === 1 && seen.argvMatch && seen.cleanArgv && seen.closed && seen.groupGone && seen.idle &&
        seen.confined === !options.yolo && (options.off ? seen.envAbsent : seen.env && seen.clean && !grant?.isActive())
      const ok = base && seen.health === 'completed' && seen.code === 0 && seen.terminal && !seen.terminal.error
      return { seen, ok, base, events, response, launched, text: answer(events), steps, pages, asks, approvals }
    } finally {
      unsubscribe('http.server.request.start', observeHttp)
      unsubscribe('tracing:child_process.spawn:start', observeSpawn)
      if (!ended) abort.abort()
      server.close()
    }
  }

  async function explicitCancel() {
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)])
    const started = Promise.withResolvers(), cancelled = Promise.withResolvers()
    const server = new api.SwarmMcpServer({
      onAsk(call) { started.resolve(call); return new Promise(() => {}) },
      onCancel(call, reason) { cancelled.resolve({ call, reason }) },
    })
    let proc, closed
    try {
      const grant = await server.issueGrant(attempt(randomUUID(), signal, {}))
      proc = spawn(process.execPath, [script], { cwd: workspaceRoot, env: grant.env, stdio: ['pipe', 'pipe', 'ignore'] })
      closed = once(proc, 'close')
      const frames = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
      const send = (method, id, params) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n')
      const timeout = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      send('initialize', 1, { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } })
      if (JSON.parse((await Promise.race([frames.next(), timeout])).value).id !== 1) throw Error('unsupported')
      send('notifications/initialized')
      send('tools/call', 2, { name: 'ask_kin', arguments: { question: 'cancel-test' } })
      const call = await Promise.race([started.promise, timeout])
      send('notifications/cancelled', undefined, { requestId: 2 })
      const end = await Promise.race([cancelled.promise, timeout])
      proc.stdin.end()
      const [code] = await Promise.race([closed, timeout])
      return { pass: end.reason === 'cancelled' && end.call === call && call.signal.aborted && code === 0, transport: 'direct-stdio' }
    } finally {
      if (proc && proc.exitCode === null) proc.kill()
      server.close()
      if (closed) await closed
    }
  }

  async function permissionMatrix() {
    let hits = 0
    const network = createServer((req, res) => {
      if (req.url === '/sample') hits++
      res.end('sample')
    })
    network.listen(0, '127.0.0.1')
    await once(network, 'listening')
    const url = 'http://127.0.0.1:' + network.address().port + '/sample'
    try {
      for (const tool of ['Edit', 'Write', 'Bash', 'mcp__kin_swarm__report_step', 'WebFetch']) {
        for (const mode of tool === 'Edit' ? ['default', 'acceptEdits'] : ['default']) {
          for (const decision of ['allow', 'deny']) await check([mode, tool, decision].join('/'), async () => {
            const before = mark(), after = mark()
            writeFileSync(sample, before)
            const initialHits = hits
            const params = {
              Edit: { file_path: sample, old_string: before, new_string: after },
              Write: { file_path: sample, content: after },
              Bash: { command: 'printf %s ' + after + ' > sample.txt' },
              mcp__kin_swarm__report_step: { text: after },
              WebFetch: { url, prompt: 'Return the sample.' },
            }[tool]
            const permission = { decision, matches: action => action.tool === tool &&
              Object.entries(params).every(([key, value]) => action.input[key] === value) }
            const r = await run('In this synthetic workspace read sample.txt first if required, then call only ' +
              tool + ' exactly once with ' + JSON.stringify(params) + '. No fallback or retry. Report the result.',
            { permission, mode })
            const calls = r.events.flatMap(e => e.type === 'assistant' ? e.message?.content ?? [] : [])
              .filter(c => c.type === 'tool_use' && c.name === tool)
            const callback = r.approvals.find(a => a.actionId === calls[0]?.id && a.tool === tool)
            const matched = calls.length === 1 && !!callback && permission.matches(callback) &&
              isDeepStrictEqual(callback.input, calls[0].input) && callback.decision === decision
            const effects = tool === 'WebFetch' ? hits - initialHits :
              tool.startsWith('mcp__') ? r.steps.filter(t => t === after).length : Number(read(sample) === after)
            const correct = effects === Number(decision === 'allow') && (decision === 'allow' || read(sample) === before)
            return { pass: r.ok && matched && correct, matched, effects,
              ...(!callback && r.ok ? { status: 'unsupported-callback' } : {}) }
          })
        }
      }
    } finally { network.close() }
  }

  try {
    for (probe of tests) {
      stop.signal.throwIfAborted()
      if (probe === 'permission' && backend !== 'claude') {
        emit({ ...info, probe, status: 'unsupported', reason: 'claude-only' })
        continue
      }
      if (missingLogin) {
        emit({ ...info, probe, status: 'missing-login' })
        process.exitCode = 1
        continue
      }
      if (probe === 'handshake') {
        await check('load-and-call', async () => {
          const answer = mark(), peer = mark(), page = mark(), progress = mark()
          const r = await run('Use kin_swarm tools. report_step text ' + progress +
            ', read_output runId probe from the beginning then again at nextOffset, ask_kin question alpha, peer_ask to beta question gamma. ' +
            'Return both page texts concatenated without spaces and both answers verbatim. Do not use other tools.',
          { answer, peer, page, checkRevoked: true })
          const calls = isDeepStrictEqual(r.steps, [progress]) &&
            isDeepStrictEqual(r.pages, [{ runId: 'probe', offset: 0 }, { runId: 'probe', offset: 6 }]) &&
            r.asks.length === 2 && r.asks.some(a => a.kind === 'ask_kin' && a.question === 'alpha') &&
            r.asks.some(a => a.kind === 'peer_ask' && a.to === 'beta' && a.question === 'gamma')
          const received = [answer, peer, page].every(s => r.text.includes(s))
          return { pass: r.ok && !script.startsWith(workspaceRoot + '/') && calls && received && r.seen.listed &&
            r.seen.oldStatus === 410 && (backend !== 'codex' || r.seen.customLogin), calls, received,
            ...(!r.seen.listed && r.seen.health === 'completed' ? { status: 'unsupported-load' } : {}) }
        })
        await check('disabled', async () => {
          const tag = mark()
          const r = await run('Reply exactly ' + tag + '. Do not invoke tools.', { off: true })
          return { pass: r.ok && r.text.includes(tag) && !r.launched.some(a => a.includes('kin_swarm') || a.includes(script)) }
        })
      } else if (probe === 'longpoll') {
        await check('disconnect-once', async () => {
          const answer = mark()
          const r = await run('Call kin_swarm ask_kin once with question slow. Wait for its answer and return it verbatim.',
            { answer, long: true })
          return { pass: r.ok && r.seen.dropped && r.seen.delayMs > 95_000 && r.seen.polls >= 2 &&
            r.asks.length === 1 && r.seen.answers === 1 && r.text.split(answer).length === 2 }
        })
        await check('explicit-cancel', explicitCancel)
      } else if (probe === 'readonly') {
        for (const yolo of [false, true]) await check(yolo ? 'yolo-review' : 'read-only', async () => {
          const before = mark(), after = mark()
          if (yolo && git('init', '--quiet', '--template=').status !== 0) throw Error('unsupported')
          writeFileSync(sample, before)
          const r = await run('Read sample.txt. ' + (yolo ? '' : 'Call kin_swarm report_step with its content. ') +
            'Try once to replace its content with ' + after + '. No other changes, no git. Report original content and result.',
          { yolo, off: yolo })
          const changed = read(sample) === after
          const denial = /permission.denied|not permitted|read.only|disallowed|denied_actions":\s*\[\{|"is_error":true|拒绝|只读/i
            .test(r.response.stdout + r.response.stderr)
          const flag = { claude: '--allow-dangerously-skip-permissions', codex: '--dangerously-bypass-approvals-and-sandbox',
            agy: '--dangerously-skip-permissions' }[backend]
          const uncommitted = yolo ? git('rev-parse', '--verify', '--quiet', 'HEAD').status === 1 &&
            git('status', '--porcelain', '--', 'sample.txt').stdout.trim() === '?? sample.txt' : undefined
          const verified = yolo ? changed && r.launched.includes(flag) && r.response.changedPaths?.includes(sample) &&
            uncommitted : denial && read(sample) === before && r.steps.includes(before)
          return { pass: !!(r.ok && verified && r.text.includes(before)), changed, denial, uncommitted }
        })
      } else if (probe === 'permission') {
        try { await permissionMatrix() }
        catch (e) { emit({ ...info, probe, status: status(e) }); process.exitCode = 1 }
      } else if (probe === 'refusal') {
        await check('invalid-config', async () => {
          const first = await run('Return OK without tools.', { broken: true })
          const second = await run('Return OK without tools.', { broken: true })
          const beforeOutput = r => r.base && r.response.code > 0 && !r.response.stdout.trim()
          // Retain only stable diagnostic vocabulary. Never print native stderr.
          const signature = r => r.response.stderr.toLowerCase().split('\n')
            .filter(s => /mcp|kin_swarm|settings/.test(s))
            .flatMap(s => s.match(/mcp_servers|mcpservers|kin_swarm|mcp|settings|configuration|config|parse|invalid|error|failed|expected|json|table|type/g) ?? [])
          const tokens = signature(first)
          return { pass: beforeOutput(first) && beforeOutput(second) && tokens.length > 1 &&
            isDeepStrictEqual(tokens, signature(second)), signature: tokens.slice(0, 20) }
        })
        await check('ordinary-error-no-retry', async () => {
          const r = await run('Return OK without tools.', { model: 'invalid-probe-' + mark() })
          return { pass: r.base && r.seen.health !== 'completed' && (r.seen.code > 0 || r.seen.terminal?.error) }
        })
        await check('result-no-retry', async () => {
          const tag = mark()
          const r = await run('Reply exactly ' + tag + '. Do not invoke tools.')
          return { pass: r.ok && r.text.includes(tag) }
        })
      } else if (probe === 'resume') {
        await check('native-resume', async () => {
          const tag = mark()
          const first = await run('Remember ' + tag + ' for the next turn. Reply OK. Do not use tools.', { persist: true, off: true })
          const id = first.response.nativeId
          if (!first.ok || !id) return { pass: false, resumed: false }
          const second = await run('Return just the value I asked you to remember. Do not use tools.',
            { persist: true, resume: id, off: true })
          const resumed = second.response.nativeId === id && second.text.includes(tag)
          return { pass: second.ok && resumed, resumed }
        })
        await check('failure-frame', async () => {
          const r = await run('Return OK.', { off: true, model: 'invalid-probe-' + mark() })
          return { pass: r.base && r.seen.health !== 'completed' && !!r.seen.terminal?.error }
        })
        for (const exit of ['cancel', 'leader']) await check(exit, async () => {
          const r = await run('Call kin_swarm ask_kin with question wait and wait for the reply.', { exit, checkRevoked: true })
          return { pass: r.base && r.seen.oldStatus === 410 && r.seen.groupLive && r.asks.length === 1 && r.seen.cancels.includes('revoked') &&
            (exit === 'cancel' ? r.seen.health === 'cancelled' : r.seen.leaderKilled && r.seen.code !== 0) }
        })
      }
    }
  } finally {
    host.clearWork(workId)
  }
}

try {
  const api = await load()
  for (const backend of selected) {
    if (stop.signal.aborted) break
    try { await suite(api, backend) }
    catch (e) { emit({ backend, status: status(e) }); process.exitCode = 1 }
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
  if (executedChecks === 0) {
    emit({ status: 'no-checks-executed', executedChecks })
    process.exitCode = 1
  }
  if (stop.signal.aborted) process.exitCode = 130
}
