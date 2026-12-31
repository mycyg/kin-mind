import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '..')
const catalogRoot = join(homedir(), ".kin-catalog-test-" + process.pid)
const tmp = fs.realpathSync(fs.mkdtempSync(join(root, '.test-upgrade-')))
after(() => fs.rmSync(tmp, { recursive: true, force: true }))
function mkdir(path) {
  fs.mkdirSync(path, { recursive: true })
  return path
}
function put(path, bytes = 'fixture', mode = 0o600) {
  fs.writeFileSync(path, bytes, { mode })
  return path
}
const json = path => JSON.parse(fs.readFileSync(path, 'utf8'))
const bad = { status: 400 }
const url = (query = {}) => 'https://fixture.invalid/?' + new URLSearchParams(query)

// Keep the real Pillow decoder. All desktop actions and CLI entry points terminate
// at an observable adapter, even in the bundle exercising online catalog refresh.
async function bundle(offline) {
  const outfile = join(tmp, offline ? 'offline.mjs' : 'catalog.mjs')
  await build({
    platform: 'node', format: 'esm', bundle: true, packages: 'external', outfile,
    define: { 'process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC': JSON.stringify(offline ? '1' : '0'),
      'process.platform': '"darwin"' },
    stdin: { resolveDir: join(root, 'src'), loader: 'ts', contents: [
      "export { createModelCatalog, validateExploreRoots, scanExploreWorkspace } from './index.ts'",
      "export { exploring } from './steward/explore.ts'", "export { creating } from './steward/create.ts'",
      "export * from './appearance.ts'", "export * from './fs-picker.ts'",
      "export * from './steward/orchestrator.ts'", "export * from './steward/backends.ts'",
      "export { resolveFfmpeg } from './channels/voice.ts'",
      "export { processes } from 'node:child_process'",
    ].join('\n') },
    plugins: [{ name: 'observe-processes', setup(b) {
      b.onResolve({ filter: /^(node:)?child_process$/ }, args => args.importer.endsWith('/appearance.ts')
        ? { path: args.path, external: true } : { path: 'child_process', namespace: 'observed' })
      b.onLoad({ filter: /.*/, namespace: 'observed' }, () => ({ contents: [
        "import { promisify } from 'node:util'",
        "export const processes = { calls: [], selection: '' }",
        "function blocked(...args) { processes.calls.push(args); throw Error('unexpected process') }",
        "export { blocked as exec, blocked as execSync, blocked as execFileSync, blocked as spawn, blocked as spawnSync }",
        "export function execFile(...args) { return blocked(...args) }",
        "execFile[promisify.custom] = async (bin, args, options) => {",
        "  if (!['open', 'osascript'].includes(bin)) return blocked(bin, args, options)",
        "  processes.calls.push([bin, args, options])",
        "  return { stdout: processes.selection, stderr: '' }",
        "}",
      ].join('\n') }))
    } }],
  })
  return import(pathToFileURL(outfile).href)
}
const offline = await bundle(true)
const online = await bundle(false)

function fixture(t, lib = offline) {
  const dir = fs.mkdtempSync(join(tmp, 'case-'))
  const home = mkdir(join(dir, 'home')), data = mkdir(join(home, 'data'))
  const bin = mkdir(join(home, 'bin')), external = mkdir(join(dir, 'external'))
  const outside = mkdir(join(dir, 'outside')), shared = mkdir(join(dir, 'shared'))
  for (const [name, value] of Object.entries({ HOME: home, CODEX_HOME: home, CLAUDE_CONFIG_DIR: '', PATH: bin })) {
    const previous = process.env[name]
    process.env[name] = value
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous })
  }
  assert.equal(homedir(), home)
  const { processes } = lib
  processes.calls.length = 0
  processes.selection = ''
  const routes = {}, options = {}
  const stored = { 'orchestrator.json': { externalWorkRoot: external }, 'explore-workspace.json': { roots: [shared] } }
  const ctx = { get: key => ctx[key] }
  const host = {
    ctx, config: { dataDir: data, python: resolve(root, '../core/.venv/bin/python') },
    load: (name, defaultValue) => stored[name] ?? defaultValue,
    route(name, handlers, opts) {
      const path = name.slice('/api/kin/'.length)
      routes[path] = handlers
      options[path] = opts
    },
    body: async req => req.payload, log: () => {},
  }
  const post = (name, payload, signal = new AbortController().signal) => routes[name].POST({ payload, signal })
  const get = (name, query) => routes[name].GET({ url: url(query) })
  return { host, routes, options, post, get, ctx, dir, home, data, bin, external, outside, shared, stored, processes }
}

const models = 'orchestrator/models'
const refresh = models + '/refresh'
function catalog(t, lib) {
  const f = fixture(t, lib)
  // Catalog probes never launch work. The config still requires a non-temporary work root.
  f.stored['orchestrator.json'].externalWorkRoot = catalogRoot
  const agy = put(join(f.bin, 'agy'), 'fixture', 0o700)
  const codex = put(join(f.bin, 'codex'), 'fixture', 0o700)
  put(join(f.bin, 'claude'))
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
  put(join(f.home, 'models_cache.json'), JSON.stringify({ models: [
    { visibility: 'list', slug: 'code', supported_reasoning_levels: [...efforts.map(effort => ({ effort })), {}, 'unsupported'] },
    { visibility: 'hidden', slug: 'hidden' },
  ] }))
  f.host.getCachedCatalog = () => ({ groups: [{ id: 'anthropic', name: 'Reference', models: [
    { id: 'sample', name: 'Sample', reasoning: { efforts: [{ id: 'high' }], defaultEffort: 'high' } },
  ] }] })
  f.host.refreshCatalog = t.mock.fn(async () => true)
  const runner = new lib.HostProcessRunner(f.data, {})
  const [launch] = Object.getOwnPropertySymbols(lib.HostProcessRunner.prototype)
  const calls = []
  runner[launch] = async req => {
    calls.push(req)
    return { health: 'completed', code: 0, stdout: 'gemini-4-neon-xhigh\nexample-base', stderr: '' }
  }
  const api = lib.createOrchestrator(f.host, { runner })
  api.registerRoutes(f.host)
  return { ...f, api, calls, runner, launch, agy, codex, efforts }
}

test('models GET accepts no request, reads cached metadata and never starts a process', async t => {
  const f = catalog(t, online)
  const result = await f.routes[models].GET()
  assert.deepEqual(await f.get(models), result)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.processes.calls, [])
  assert.equal(f.host.refreshCatalog.mock.callCount(), 0)
  const { models: all, cliCandidates } = result
  assert.deepEqual(all['codex-cli'].map(m => m.id), ['code'])
  assert.deepEqual(all['codex-cli'][0].efforts, f.efforts)
  assert.equal(all['codex-cli'][0].effortCapability, 'model-declared')
  assert.deepEqual(all['claude-cli'].map(m => m.id), ['opus', 'sonnet', 'haiku'])
  assert.ok(all['claude-cli'].every(m => m.effortCapability === 'cli-hint'))
  assert.deepEqual(result.claudeReference.map(m => [m.id, m.group]), [['anthropic/sample', '参考目录']])
  assert.deepEqual(all['dsh-route'].find(m => m.id === 'anthropic/sample').efforts, ['high'])
  for (const backend of ['dsh-route', 'kin-ephemeral'])
    assert.deepEqual(all[backend].filter(m => m.effortCapability === 'kin-channel').map(m => m.id), ['kin/task', 'kin/chat'])
  for (const [backend, path] of [['codex-cli', f.codex], ['agy-cli', f.agy]]) {
    assert.equal(cliCandidates[backend][0].path, path)
    assert.equal(cliCandidates[backend][0].isDefault, true)
    assert.equal(fs.readFileSync(path, 'utf8'), 'fixture')
  }
  assert.ok(!cliCandidates['claude-cli'].some(c => c.path === join(f.bin, 'claude')))
  assert.deepEqual(all['agy-cli'], [])
})

test('Claude discovery prefers the latest Code catalog, adds settings and keeps aliases and references separate', async t => {
  const f = catalog(t, online)
  const base = join(f.home, '.claude')
  const dir = mkdir(join(base, 'cache', 'model-catalog'))
  const writeCatalog = (name, time, entries, wrapped = true) => {
    const body = wrapped ? { version: 2, catalog: { config: { models: entries } } } : { config: { models: entries } }
    const path = put(join(dir, name), JSON.stringify(body))
    fs.utimesSync(path, time, time)
  }
  writeCatalog('old-cc.json', 100, [{ id: 'claude-old' }], false)
  writeCatalog('test-cc.json', 200, [
    { id: 'claude-secondary-v1', section: 'overflow' }, { id: 42 },
    { id: 'claude-primary-v2', name: 'Primary', section: 'main',
      runtime: { effort_levels: ['low', 'high'], default_effort: 'high' } },
  ])
  writeCatalog('other.json', 300, [{ id: 'claude-other' }])
  writeCatalog('test.badges.json', 400, [{ id: 'claude-badge' }])
  put(join(base, 'settings.json'), JSON.stringify({ modelSettings: {
    'claude-primary-v2': {}, 'claude-extra': {}, unrelated: {},
  } }))
  const found = online.discoverClaudeModels()
  assert.deepEqual(found.map(m => m.id), ['claude-primary-v2', 'claude-secondary-v1', 'claude-extra'])
  assert.deepEqual(found[0], { id: 'claude-primary-v2', name: 'Primary', group: 'Claude Code 目录',
    efforts: ['low', 'high'], defaultEffort: 'high', effortCapability: 'model-declared' })
  assert.ok(found.slice(1).every(m => m.name === m.id && m.effortCapability === 'cli-hint' && m.group === 'Claude Code 目录'))
  f.host.getCachedCatalog = () => ({ groups: [
    { id: 'custom-claude', name: 'Custom', models: [{ id: 'sample', name: 'Sample' }] },
    { id: 'proxy', name: 'Proxy', models: [{ id: 'nested/claude-example', name: 'Example' }, { id: 'other', name: 'Other' }] },
  ] })
  const result = await f.get(models)
  assert.deepEqual(result.models['claude-cli'], [...found, ...online.claudeAliases.map(a => ({ ...a, group: '官方别名' }))])
  assert.deepEqual(result.claudeReference.map(m => m.id), ['custom-claude/sample', 'proxy/nested/claude-example'])
  process.env.CLAUDE_CONFIG_DIR = f.outside
  put(join(f.outside, 'settings.json'), JSON.stringify({ modelSettings: { 'claude-local': {} } }))
  assert.deepEqual(online.discoverClaudeModels().map(m => m.id), ['claude-local'])
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.processes.calls, [])
})

test('AGY refresh persists models for passive restart and invalid caches are ignored', async t => {
  const f = catalog(t, online)
  const refreshed = await f.post(refresh)
  assert.equal(refreshed.ok, true)
  const dir = f.calls[0].boundary.workspaceRoot
  assert.notEqual(dir, f.data)
  assert.equal(fs.existsSync(dir), false)
  const path = join(f.data, 'swarm-state', 'agy-models-cache.json')
  const expected = refreshed.models['agy-cli']
  assert.ok(expected.length)
  assert.deepEqual(json(path), expected)
  const restart = async () => {
    online.createOrchestrator(f.host, { runner: f.runner }).registerRoutes(f.host)
    return (await f.get(models)).models['agy-cli']
  }
  assert.deepEqual(await restart(), expected)
  for (const broken of ['{', '[{"id":"partial"}]']) {
    put(path, broken)
    assert.deepEqual(await restart(), [])
  }
  assert.equal(f.calls.length, 1)
  assert.equal(f.host.refreshCatalog.mock.callCount(), 1)
  assert.deepEqual(f.processes.calls, [])
})

test('CLI diagnostics use fresh empty directories, summarize status and retain the last usable AGY catalog', async t => {
  const f = catalog(t, online)
  const dirs = new Set()
  const noise = 'I0101 00:00:00.000000 fixture.go:1] info\n'.repeat(90)
  async function diagnose(backend, stdout, stderr = noise, health = 'completed') {
    const { id } = f.api.config().specialists.find(p => p.backend === backend)
    let dir
    f.runner[f.launch] = async req => {
      dir = req.boundary.workspaceRoot
      assert.equal(req.boundary.dataDir, f.data)
      assert.notEqual(dir, f.data)
      assert.equal(fs.realpathSync(dir), dir)
      assert.deepEqual(fs.readdirSync(dir), [])
      assert.deepEqual(req.boundary.readableRoots, [dir])
      assert.deepEqual(req.boundary.writableRoots, [])
      assert.equal(req.write, false)
      return { health, code: health === 'completed' ? 0 : 1, stdout, stderr }
    }
    const result = await f.api.testSpecialist(id)
    assert.ok(dir && !dirs.has(dir))
    dirs.add(dir)
    assert.equal(fs.existsSync(dir), false)
    return result
  }
  const agy = await diagnose('agy-cli', 'sample-high\nsample-base')
  assert.equal(agy.ok, true)
  assert.equal(agy.detail, '发现 2 个可用模型')
  assert.equal((await diagnose('agy-cli', '')).detail, '已连通')
  const failed = await diagnose('agy-cli', '', noise + 'error: ' + 'x'.repeat(500), 'failed')
  assert.equal(failed.ok, false)
  assert.match(failed.detail, /^error: x+$/)
  assert.ok(failed.detail.length <= 400)
  const cached = (await f.get(models)).models['agy-cli']
  assert.deepEqual(cached.map(m => m.id), ['sample-high', 'sample-base'])
  assert.deepEqual(json(join(f.data, 'swarm-state', 'agy-models-cache.json')), cached)
  const claude = await diagnose('claude-cli', '{"loggedIn":false}')
  assert.equal(claude.ok, false)
  assert.equal(claude.health, 'auth-required')
  assert.equal(claude.detail, '尚未登录 Claude Code')
  assert.equal((await diagnose('claude-cli', '{"loggedIn":true,"authMethod":"fixture"}')).detail, '已登录（fixture）')
  assert.equal((await diagnose('claude-cli', 'ready')).detail, '已连通')
  assert.equal((await diagnose('codex-cli', '', noise + 'Logged in with fixture\nother')).detail, 'Logged in with fixture')
  assert.deepEqual(f.processes.calls, [])
})

test('offline refresh skips AGY and only emits a sanitized DSH warning', async t => {
  const f = catalog(t, offline)
  f.host.refreshCatalog = async () => { throw Error('synthetic diagnostic') }
  const r = await f.post(refresh)
  assert.equal(r.ok, false)
  assert.match(r.warnings.join(' '), /离线.*跳过 AGY/)
  assert.match(r.warnings.join(' '), /DSH 暂时无法获取模型目录/)
  assert.doesNotMatch(JSON.stringify(r), /synthetic diagnostic/)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.processes.calls, [])
})

test('model refresh coalesces probes, caches embedded AGY effort and redacts failed diagnostics', async t => {
  const f = catalog(t, online)
  const pending = Promise.withResolvers()
  f.host.refreshCatalog = t.mock.fn(() => pending.promise)
  const requests = [f.post(refresh), f.post(refresh)]
  assert.equal(f.host.refreshCatalog.mock.callCount(), 1)
  assert.ok(f.host.refreshCatalog.mock.calls[0].arguments[0] instanceof AbortSignal)
  pending.resolve(true)
  const [a, b] = await Promise.all(requests)
  assert.equal(a.ok, true)
  assert.deepEqual(a, b)
  const cached = await f.routes[models].GET()
  assert.deepEqual(f.calls.map(c => c.argv), [[f.agy, 'models']])
  assert.deepEqual(cached.models['agy-cli'], a.models['agy-cli'])
  const [embedded, plain] = cached.models['agy-cli']
  assert.equal(embedded.id, 'gemini-4-neon-xhigh')
  assert.equal(embedded.embeddedEffort, true)
  assert.equal(embedded.effortCapability, 'embedded')
  const argv = model => online.cliArguments({ profile: { backend: 'agy-cli', model, reasoningEffort: 'high' }, boundary: {} })
  assert.ok(!argv(embedded.id).includes('--effort'))
  assert.ok(argv(plain.id).includes('--effort'))
  f.runner[f.launch] = async () => ({ health: 'failed', code: 1, stdout: '', stderr: 'synthetic stderr' })
  const failed = await f.post(refresh)
  assert.deepEqual(failed.warnings, ['AGY 暂时无法获取模型目录'])
  assert.doesNotMatch(JSON.stringify(failed), /synthetic stderr/)
  assert.deepEqual(failed.models['agy-cli'], cached.models['agy-cli'])
  assert.deepEqual(f.processes.calls, [])
})

test('cancelling a catalog refresh aborts its signal and releases the shared request', async t => {
  const f = catalog(t, offline)
  const stop = new AbortController()
  let probe
  f.host.refreshCatalog = signal => { probe = signal; return new Promise(() => {}) }
  const request = f.post(refresh, {}, stop.signal)
  stop.abort()
  const result = await request
  assert.ok(probe.aborted)
  assert.match(result.warnings.join(' '), /刷新已取消/)
  f.host.refreshCatalog = async () => true
  assert.doesNotMatch((await f.post(refresh)).warnings.join(' '), /刷新已取消/)
})

function picker(t) {
  const f = fixture(t)
  const project = mkdir(join(f.home, 'project'))
  mkdir(join(project, '.git'))
  const blocked = ['.ssh', '.gnupg', '.aws', '.kube', 'Keychains', '.env.local'].map(name => mkdir(join(f.home, name)))
  const links = [f.outside, f.data, blocked[0]].map((target, i) => {
    const link = join(f.home, 'alias' + i)
    fs.symlinkSync(target, link)
    return link
  })
  f.stored['work.json'] = [project, ...blocked, ...links, f.data, f.outside].map(folder => ({ folder }))
  const cap = { kind: 'native', pick: t.mock.fn(async () => project) }
  f.ctx.directoryPicker = { capability: () => cap }
  offline.registerFsPickerRoutes(f.host)
  return { ...f, project, cap, forbidden: [f.outside, f.data, ...blocked, ...links] }
}

test('native directory pick passes only the request signal and validates cancellation and boundaries', async t => {
  const f = picker(t)
  const { signal } = new AbortController()
  const pick = () => f.post('fs/pick', { kind: 'directory', purpose: 'project-folder' }, signal)
  assert.deepEqual(await pick(), { cancelled: false, mode: 'native', path: f.project, isGitRepo: true, overlapsDataDir: false })
  assert.deepEqual(f.cap.pick.mock.calls[0].arguments, [signal])
  f.cap.pick = async () => null
  assert.deepEqual(await pick(), { cancelled: true, mode: 'native' })
  for (const path of f.forbidden) {
    f.cap.pick = async () => path
    await assert.rejects(pick(), bad)
  }
  assert.deepEqual(f.processes.calls, [])
})

test('native file pick narrows extensions, validates the returned path and handles cancellation', async t => {
  const f = picker(t)
  const file = put(join(f.project, 'clip.wav'))
  const { signal } = new AbortController()
  const pick = extensions => f.post('fs/pick', { kind: 'file', purpose: 'audio', extensions }, signal)
  f.processes.selection = file + '\n'
  assert.equal((await pick(['.WAV', 'db'])).path, file)
  const [[bin, args, options]] = f.processes.calls
  assert.equal(bin, 'osascript')
  assert.deepEqual(args.slice(0, 3), ['-l', 'JavaScript', '-e'])
  assert.deepEqual(args.slice(4), ['选择文件', 'wav'])
  assert.equal(options.signal, signal)
  await assert.rejects(pick(['db']), bad)
  assert.equal(f.processes.calls.length, 1)
  await assert.rejects(pick(['mp3']), bad)
  f.processes.selection = put(join(f.outside, 'clip.wav'))
  await assert.rejects(pick(['wav']), bad)
  f.processes.selection = ''
  assert.deepEqual(await pick(['wav']), { cancelled: true, mode: 'native' })
})

test('browse or absent picker cannot open a native picker or reveal a path', async t => {
  const f = picker(t)
  f.cap.kind = 'browse'
  for (const service of [f.ctx.directoryPicker, undefined]) {
    f.ctx.directoryPicker = service
    for (const kind of ['file', 'directory'])
      assert.deepEqual(await f.post('fs/pick', { kind }), { unsupported: true, mode: 'browse' })
    assert.deepEqual(await f.post('fs/reveal', { path: f.project }), { unsupported: true })
  }
  assert.equal(f.cap.pick.mock.callCount(), 0)
  assert.deepEqual(f.processes.calls, [])
})

const databases = ['archive.db', 'archive.sqlite', 'archive.sqlite3']
const audioFiles = ['clip.wav', 'clip.mp3', 'clip.m4a', 'clip.flac', 'clip.ogg']
for (const [purpose, allowed] of Object.entries({ 'browse-dir': [], 'wechat-db': databases, audio: audioFiles, binary: ['tool'] })) {
  test('fs/list filters entries, shortcuts and navigation for ' + purpose, async t => {
    const f = picker(t)
    for (const name of [...databases, ...audioFiles, 'note.txt']) put(join(f.home, name))
    for (const name of ['tool', '.env', 'id_rsa', 'credentials.db', 'secret.wav', 'key.pem'])
      put(join(f.home, name), 'sample', 0o700)
    for (const name of ['alias.wav', 'alias.db', 'executable'])
      fs.symlinkSync(put(join(f.outside, name), 'sample', 0o700), join(f.home, name))
    const list = path => f.get('fs/list', { path, purpose, kind: purpose === 'browse-dir' ? 'directory' : 'file' })
    const result = await list(f.home)
    assert.equal(result.parent, null)
    assert.deepEqual(result.entries.map(e => e.name).sort(), ['bin', 'project', ...allowed].sort())
    assert.equal(result.entries.find(e => e.path === f.project).isGit, true)
    assert.equal(result.entries.find(e => e.path === f.bin).isGit, false)
    const system = purpose === 'binary' ? ['/Applications', '/opt/homebrew/bin', '/usr/local/bin']
      .filter(p => fs.existsSync(p) && fs.statSync(p).isDirectory()).map(p => fs.realpathSync(p)) : []
    assert.deepEqual(result.shortcuts.map(s => s.path).sort(), [f.external, f.shared, f.project, ...system].sort())
    for (const path of system) assert.equal((await list(path)).current, path)
    for (const root of [f.shared, f.external]) assert.equal((await list(root)).parent, null)
    for (const path of [...f.forbidden, f.dir, 'relative', f.home + '\0']) await assert.rejects(list(path), bad)
    assert.deepEqual(f.processes.calls, [])
  })
}

test('fs/detect-tools preserves Python invocation paths and voice ffmpeg precedence without running candidates', async t => {
  const f = picker(t)
  const executable = (dir, name) => put(join(dir, name), 'sample', 0o700)
  const python = join(f.project, 'python')
  fs.symlinkSync(executable(f.bin, 'python3'), python)
  const configured = executable(f.project, 'encoder')
  const bundled = executable(mkdir(join(f.home, 'runtime')), 'ffmpeg')
  const fromPath = executable(f.bin, 'ffmpeg')
  Object.assign(f.host.config, { python, coreSource: mkdir(join(f.home, 'core', 'src')) })
  for (const preferred of [configured, undefined]) {
    f.stored['channels.json'] = { voice: { ffmpeg: preferred } }
    const result = await f.routes['fs/detect-tools'].GET()
    assert.equal(result.python[0].path, python)
    assert.equal(result.python[0].isDefault, true)
    assert.ok(!result.python.some(c => c.path === join(f.bin, 'python3')))
    assert.equal(result.ffmpeg[0].path, offline.resolveFfmpeg(preferred, [bundled]))
    assert.equal(result.ffmpeg[0].isDefault, true)
    assert.deepEqual(result.ffmpeg.map(c => c.path).filter(p => p.startsWith(f.home)),
      [...preferred ? [preferred] : [], bundled, fromPath])
  }
  assert.deepEqual(f.processes.calls, [])
})

test('fs/reveal sends a validated path as its own argument and rejects stale or out-of-scope entries', async t => {
  const f = picker(t)
  const file = put(join(f.project, 'report (1).md'))
  const { signal } = new AbortController()
  const reveal = path => f.post('fs/reveal', { path }, signal)
  for (const path of [f.project, file]) assert.deepEqual(await reveal(path), { ok: true })
  fs.rmSync(file)
  for (const path of [file, ...f.forbidden]) await assert.rejects(reveal(path), bad)
  assert.deepEqual(f.processes.calls, [f.project, file].map(path => ['open', ['-R', path], { signal }]))
})

test('exploration roots validate raw input, directory type, data overlap and sensitive aliases', t => {
  const f = picker(t)
  const validate = path => offline.validateExploreWorkspaceRoot(path, f.data)
  assert.equal(validate(f.project), f.project)
  assert.equal(validate(f.outside), f.outside)
  for (const path of ['relative', f.home + '\0', join(f.home, 'missing'), put(join(f.project, 'note')),
    f.home, mkdir(join(f.data, 'nested')), ...f.forbidden.filter(p => fs.realpathSync(p) !== f.outside)])
    assert.throws(() => validate(path), bad)
})

const wall = 'appearance/wallpaper'
const clear = wall + '/clear'
function pngChunk(type, bytes = Buffer.alloc(0)) {
  const chunk = Buffer.alloc(bytes.length + 12)
  chunk.writeUInt32BE(bytes.length)
  chunk.write(type, 4)
  bytes.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}
function png({ width = 1, height = 1, red = 32, animation = false, corrupt = false } = {}) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
    ...(animation ? [pngChunk('acTL', Buffer.from('0000000200000000', 'hex'))] : []),
    pngChunk('IDAT', corrupt ? Buffer.from('invalid') : deflateSync(Buffer.from([0, red, 0, 0]))), pngChunk('IEND')])
}
function animatedWebp() {
  // Include a frame header so the absence of a frame cannot be the reason for rejection.
  const chunks = Buffer.from('414e494d060000000000000000005650384c050000002f0000000000', 'hex')
  const riff = Buffer.from('RIFF....WEBP')
  riff.writeUInt32LE(4 + chunks.length, 4)
  return Buffer.concat([riff, chunks])
}
function appearance(t, verifyImage, python) {
  const f = fixture(t)
  if (python) f.host.config.python = python
  const config = join(f.data, 'appearance.json')
  const dir = join(f.data, 'appearance')
  const upload = bytes => f.routes[wall].POST(new Request(url(), {
    method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes,
  }))
  offline.registerAppearanceRoutes(f.host, { verifyImage })
  return { ...f, upload, config, dir, files: () => fs.existsSync(dir) ? fs.readdirSync(dir) : [] }
}

test('appearance persists preferences, rejects malformed colors and server-owned wallpaper fields', async t => {
  const f = appearance(t)
  const prefs = { preset: 'custom', surface: 'solid', colorMode: 'dark', defaultSection: 'swarm',
    customColors: { accent: '#aAbBcC', secondary: '#123456', sky: '#eeffee' },
    wallpaperDisplay: { scrim: 26, blur: 8, position: 'center' } }
  const saved = await f.post('appearance', prefs)
  assert.deepEqual(saved, { ...prefs, locationSource: 'phone_fallback_manual', wallpaper: null })
  assert.deepEqual(await f.get('appearance'), saved)
  for (const patch of [{ wallpaper: null }, { wallpaper: { file: 'other.png' } }, { file: 'other.png' },
    ...['#abc', '#12345g', 'abcdef', '#abcdef00'].map(accent => ({ customColors: { ...prefs.customColors, accent } }))])
    await assert.rejects(f.post('appearance', patch), bad)
  assert.deepEqual(json(f.config), saved)
})

test('wallpaper cancels the stream on the first byte over 8 MiB and returns a readable 413', async t => {
  const verify = t.mock.fn()
  const f = appearance(t, verify)
  assert.equal(f.options[wall].requestBody, 'streaming')
  let pulls = 0, cancelled = false
  const body = new ReadableStream({
    pull(controller) {
      pulls++
      if (pulls > 2) return controller.error(Error('read past the limit'))
      controller.enqueue(new Uint8Array(pulls === 1 ? 8 * 1024 * 1024 : 1))
    },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })
  const response = await f.routes[wall].POST(new Request(url(), { method: 'POST', body, duplex: 'half' }))
  assert.equal(response.status, 413)
  assert.match((await response.json()).error, /8 MiB/)
  assert.equal(pulls, 2)
  assert.ok(cancelled)
  assert.equal(verify.mock.callCount(), 0)
  assert.deepEqual(f.files(), [])
})

test('wallpaper rejects markup, animation chunks, truncation and excessive dimensions before decoding', async t => {
  const verify = t.mock.fn(async () => true)
  const f = appearance(t, verify)
  for (const bytes of [Buffer.from('<svg/>'), Buffer.from('<html>'), png({ animation: true }), animatedWebp(),
    png().subarray(0, -6), png({ width: 8193 }), png({ height: 8193 }), png({ width: 6000, height: 6001 })])
    await assert.rejects(f.upload(bytes), bad)
  assert.equal(verify.mock.callCount(), 0)
  assert.deepEqual(f.files(), [])
  assert.equal((await f.get('appearance')).wallpaper, null)
})

test('wallpaper decodes PNG pixels with the production Pillow verifier', async t => {
  // Probe before fixture() replaces PATH and HOME. Pillow may be installed in the user site.
  const home = homedir()
  let python
  for (const bin of [resolve(root, '../core/.venv/bin/python'), 'python3']) {
    const probe = spawnSync(bin, ['-c', 'import sys; from PIL import Image; print(sys.executable)'], { encoding: 'utf8' })
    if (probe.error?.code === 'ENOENT' || /No module named ['"]PIL['"]/.test(probe.stderr)) continue
    if (probe.error) throw probe.error
    assert.equal(probe.status, 0, probe.stderr)
    python = probe.stdout.trim()
    break
  }
  if (!python) return t.skip('Pillow unavailable in the core virtual environment and python3')
  const f = appearance(t, undefined, python)
  process.env.HOME = home
  const { wallpaper } = await f.upload(png())
  assert.equal(wallpaper.mime, 'image/png')
  await assert.rejects(f.upload(png({ corrupt: true })), bad)
  const badCrc = png()
  badCrc[badCrc.indexOf('IEND') - 5] ^= 1
  await assert.rejects(f.upload(badCrc), bad)
  assert.deepEqual(f.files(), ['wallpaper-' + wallpaper.version + '.png'])
})

test('wallpaper rejects corrupt IDAT, sets response headers and locks the file path', async t => {
  const bytes = png()
  // The synthetic 1×1 RGB fixture has a single IDAT with one unfiltered scanline.
  const f = appearance(t, (path, mime) => {
    const data = fs.readFileSync(path)
    const start = data.indexOf('IDAT')
    const end = start + 4 + data.readUInt32BE(start - 4)
    if (mime !== 'image/png' || crc32(data.subarray(start, end)) !== data.readUInt32BE(end)) return false
    const row = inflateSync(data.subarray(start + 4, end))
    return row.length === 4 && row[0] === 0 && row[1] === 32 && row[2] === 0 && row[3] === 0
  })
  const { wallpaper } = await f.upload(bytes)
  assert.equal(wallpaper.mime, 'image/png')
  assert.ok(wallpaper.version)
  assert.equal(wallpaper.file, undefined)
  const file = 'wallpaper-' + wallpaper.version + '.png'
  assert.equal(json(f.config).wallpaper.file, file)
  await assert.rejects(f.upload(png({ corrupt: true })), bad)
  const badCrc = png()
  badCrc[badCrc.indexOf('IEND') - 5] ^= 1
  await assert.rejects(f.upload(badCrc), bad)
  const brokenEnd = png()
  brokenEnd[brokenEnd.length - 1] ^= 1
  await assert.rejects(f.upload(brokenEnd), bad)
  assert.deepEqual(f.files(), [file])
  const get = () => f.get(wall, { v: wallpaper.version, file: 'other' })
  const response = await get()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/png')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('cache-control'), 'private, max-age=3600')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
  const path = join(f.dir, file)
  const outside = put(join(f.outside, file), bytes)
  fs.rmSync(path)
  fs.symlinkSync(outside, path)
  assert.equal((await get()).status, 404)
  fs.rmSync(path)
  fs.linkSync(outside, path)
  assert.equal((await get()).status, 404)
})

test('wallpaper rolls back failed publication, replaces and clears only after saving the new pointer', async t => {
  const f = appearance(t, () => true)
  const first = png(), second = png({ red: 128 })
  const original = await f.upload(first)
  const old = json(f.config).wallpaper.file
  const rename = fs.renameSync
  let fail = true
  const publications = []
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === f.config) {
      publications.push({ next: json(from).wallpaper, files: f.files() })
      if (fail) throw Error('simulated config failure')
    }
    return rename(from, to)
  })
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  await assert.rejects(f.upload(second), /无法保存外观配置/)
  const attempted = publications[0].next.file
  assert.notEqual(attempted, old)
  assert.deepEqual(publications[0].files.sort(), [old, attempted].sort())
  assert.deepEqual(f.files(), [old])
  assert.deepEqual(await f.get('appearance'), original)
  assert.deepEqual(fs.readFileSync(join(f.dir, old)), first)
  fail = false
  const replacement = await f.upload(second)
  const current = json(f.config).wallpaper.file
  assert.notEqual(replacement.wallpaper.version, original.wallpaper.version)
  assert.deepEqual(publications[1].files.sort(), [old, current].sort())
  assert.deepEqual(f.files(), [current])
  assert.deepEqual(fs.readFileSync(join(f.dir, current)), second)
  fail = true
  await assert.rejects(f.post(clear), /无法保存外观配置/)
  assert.deepEqual(await f.get('appearance'), replacement)
  assert.deepEqual(f.files(), [current])
  fail = false
  assert.equal((await f.post(clear)).wallpaper, null)
  assert.deepEqual(publications.slice(2), Array(2).fill({ next: null, files: [current] }))
  assert.equal(json(f.config).wallpaper, null)
  assert.deepEqual(f.files(), [])
  assert.equal((await f.get(wall)).status, 404)
})


test('saved exploration roots are rechecked on save and before every scan', t => {
  const { shared, data, home } = fixture(t)
  const validate = roots => offline.validateExploreRoots(roots, roots, data)
  const scan = roots => offline.scanExploreWorkspace({ enabled: true, windowHours: 12, roots }, data)
  assert.deepEqual(validate([shared]), [shared])
  fs.rmdirSync(shared)
  assert.deepEqual(validate([shared]), [shared])
  assert.equal(scan([shared]), null)
  assert.throws(() => offline.validateExploreRoots([shared], [], data), bad)
  fs.symlinkSync(data, shared)
  for (const root of [shared, home, join(shared, 'missing'), join(data, 'missing')]) {
    assert.throws(() => validate([root]), bad)
    assert.equal(scan([root]), null)
  }
})

test('exploration and ordinary creation exclude a saved root redirected into host data', async t => {
  const { host, ctx, stored, shared, data, outside } = fixture(t)
  stored['explore-workspace.json'] = { enabled: true, roots: [shared, outside], windowHours: 12 }
  const jobs = {}, tasks = []
  let helper, exploration
  ctx.effect = fn => { const stop = fn(); if (stop) t.after(stop) }
  host.bridge = { serve(path, fn) { helper = fn } }
  host.heartbeat = { every(name, fn) { jobs[name] = fn }, note() {}, nudge() {} }
  host.mind = {
    async call(name) {
      if (name === 'plan-claim') return { state: 'claimed', run: { id: 'run', fence: 1 },
        plan: { id: 'plan', goal: 'draft' }, step: { id: 'step' }, brief: {} }
      return {}
    },
    async run(name, payload) {
      if (name === 'prepare-exploration') return { state: 'ready', desire: { id: 'topic' }, brief: 'explore' }
      if (name === 'explore') exploration = payload
      return { state: 'completed' }
    },
  }
  const run = async task => {
    tasks.push(task)
    return { state: 'failed', fileReads: [], reads: [] }
  }
  offline.exploring(host, run)
  offline.creating(host, run)
  fs.rmdirSync(shared)
  const privateRoot = mkdir(join(data, 'private'))
  put(join(privateRoot, 'private-note.md'))
  fs.symlinkSync(privateRoot, shared)
  put(join(mkdir(join(data, 'state')), 'mind-exploration-request.json'), '{}')
  await jobs.exploration()
  assert.deepEqual(exploration.workspace_roots, [outside])
  await helper({ mode: 'computer', cwd: outside, prompt: 'inspect' }, new AbortController().signal)
  await jobs.creation()
  assert.equal(tasks.length, 2)
  for (const task of tasks) {
    assert.deepEqual(task.readOnlyRoots, [outside])
    assert.ok(!task.prompt.includes(privateRoot))
    assert.ok(!task.prompt.includes('private-note.md'))
  }
})

test('host refresh cancels stale probes and retains unavailable provider groups', async t => {
  const f = catalog(t, online)
  const pending = Promise.withResolvers()
  const providers = ['first', 'second']
  let version = 'one'
  const failures = new Set()
  let probeSignal
  f.ctx.llm = {
    listProviders: () => providers.map(id => ({ id, name: id })),
    listModels: async id => {
      if (failures.has(id)) throw Error('unavailable')
      if (version === 'empty') return []
      if (version === 'blocked') return pending.promise
      return [{ id: version, name: version }]
    },
    resolveModelInfo: async (_, __, signal) => { probeSignal = signal; return {} },
  }
  const cache = offline.createModelCatalog(f.ctx)
  Object.assign(f.host, cache)
  assert.equal((await cache.refreshCatalog()).ok, true)
  assert.ok(probeSignal instanceof AbortSignal)
  version = 'empty'
  const empty = await cache.refreshCatalog()
  assert.equal(empty.ok, false)
  assert.deepEqual(empty.failedProviders, providers)
  assert.deepEqual(empty.catalog.groups.map(g => g.models[0].id), ['one', 'one'])
  version = 'blocked'
  const controller = new AbortController()
  const stale = cache.refreshCatalog(controller.signal)
  controller.abort()
  assert.equal((await stale).ok, false)
  version = 'two'
  failures.add('second')
  const partial = await cache.refreshCatalog()
  assert.equal(partial.ok, false)
  assert.deepEqual(partial.failedProviders, ['second'])
  pending.resolve([{ id: 'stale', name: 'stale' }])
  await new Promise(resolve => setImmediate(resolve))
  const ids = () => cache.getCachedCatalog().groups.map(g => g.models[0].id)
  assert.deepEqual(ids(), ['two', 'one'])
  failures.add('first')
  const result = await f.post(refresh)
  assert.equal(result.ok, false)
  assert.ok(result.warnings.some(w => w.startsWith('DSH')))
  assert.deepEqual(ids(), ['two', 'one'])
})

test('concurrent wallpaper uploads decode serially and recover after rejection', async t => {
  let active = 0, peak = 0, calls = 0
  const f = appearance(t, async path => {
    peak = Math.max(peak, ++active)
    const n = ++calls
    await new Promise(resolve => setImmediate(resolve))
    active--
    return n > 1 && fs.readFileSync(path).equals(png())
  })
  const results = await Promise.allSettled([f.upload(png()), f.upload(png()), f.upload(png())])
  assert.equal(peak, 1)
  assert.equal(calls, 3)
  assert.deepEqual(results.map(r => r.status), ['rejected', 'fulfilled', 'fulfilled'])
  assert.equal(f.files().length, 1)
})

test('sanitizeExploreRoots rejects redirect to ordinary dir, offline parent symlink, trailing slash, and picker browse', async t => {
  const f = picker(t)
  const { shared, outside, data, ctx } = f
  const childDocs = join(shared, 'docs')
  fs.mkdirSync(childDocs)
  fs.rmSync(shared, { recursive: true, force: true })
  fs.symlinkSync(outside, shared)
  assert.deepEqual(offline.sanitizeExploreRoots([shared, outside], data), [outside])
  // Toggling enabled without resubmitting roots must preserve [shared] and NEVER promote [outside] into stored roots!
  assert.deepEqual(offline.validateExploreRoots([shared], [shared], data, true), [shared])
  assert.throws(() => offline.validateExploreRoots([shared], [shared], data, false), bad)
  // Trailing slash on redirected saved root must NOT bypass existing-root redirect check!
  assert.throws(() => offline.validateExploreRoots([shared + '/'], [shared], data, false), bad)
  // Offline child A/docs under redirected parent A -> B (while B/docs doesn't exist yet) must NOT promote B/docs!
  assert.deepEqual(offline.validateExploreRoots([childDocs], [childDocs], data, true), [childDocs])
  assert.throws(() => offline.validateExploreRoots([childDocs], [childDocs], data, false), bad)
  // Even after B/docs is created later, the real file picker browse route still blocks B/docs & outside, while allowing an authorized real root!
  const outsideDocs = mkdir(join(outside, 'docs'))
  const realAllowed = mkdir(join(outside, '..', 'authorized-real'))
  f.stored['explore-workspace.json'] = { enabled: true, roots: [childDocs, realAllowed] }
  await assert.rejects(f.get('fs/list', { path: outsideDocs, purpose: 'browse-dir' }), bad)
  await assert.rejects(f.get('fs/list', { path: outside, purpose: 'browse-dir' }), bad)
  const listed = await f.get('fs/list', { path: realAllowed, purpose: 'browse-dir' })
  assert.equal(listed.current, realAllowed)

  // Initial empty catalog with no prior cache reports ok:false and failedProviders
  ctx.llm = {
    listProviders: () => [{ id: 'acct', name: 'Acct' }],
    listModels: async () => [],
    resolveModelInfo: async () => ({}),
  }
  const cat = offline.createModelCatalog(ctx)
  const first = await cat.refreshCatalog()
  assert.equal(first.ok, false)
  assert.deepEqual(first.failedProviders, ['acct'])
})
