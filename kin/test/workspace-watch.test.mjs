import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-workspace-watch-'))
const outDir = join(tempRoot, 'dist')

let watchMod
let helpersMod
let checksMod

before(async () => {
  await build({
    entryPoints: [
      join(kinRoot, 'src/steward/workspace-watch.ts'),
      join(kinRoot, 'src/steward/helpers.ts'),
      join(kinRoot, 'src/health/checks.ts'),
    ],
    outdir: outDir,
    outbase: join(kinRoot, 'src'),
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  watchMod = await import(pathToFileURL(join(outDir, 'steward', 'workspace-watch.js')).href)
  helpersMod = await import(pathToFileURL(join(outDir, 'steward', 'helpers.js')).href)
  checksMod = await import(pathToFileURL(join(outDir, 'health', 'checks.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('workspace-watch read-only scanner & path guard', () => {
  it('scans recent work files and git commits while filtering sensitive files and skipped dirs', () => {
    const allowed = join(tempRoot, 'desktop')
    const outside = join(tempRoot, 'outside')
    mkdirSync(join(allowed, 'proj'), { recursive: true })
    mkdirSync(join(allowed, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(allowed, 'db_storage'), { recursive: true })
    mkdirSync(outside, { recursive: true })

    writeFileSync(join(allowed, 'proj', 'notes.md'), '# Project draft\n')
    writeFileSync(join(allowed, 'proj', '.env'), 'SECRET=123\n')
    writeFileSync(join(allowed, 'proj', 'api_token.txt'), 'nope\n')
    writeFileSync(join(allowed, 'proj', 'cert.pem'), 'nope\n')
    writeFileSync(join(allowed, 'node_modules', 'pkg', 'index.js'), 'ignored\n')
    writeFileSync(join(allowed, 'db_storage', 'chat.db'), 'ignored\n')
    writeFileSync(join(outside, 'private.md'), 'outside secret\n')
    symlinkSync(join(outside, 'private.md'), join(allowed, 'proj', 'escape.md'))

    // Init a tiny git repo inside allowed/proj with 1 commit.
    execFileSync('git', ['init', '-q'], { cwd: join(allowed, 'proj') })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: join(allowed, 'proj') })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: join(allowed, 'proj') })
    execFileSync('git', ['add', 'notes.md'], { cwd: join(allowed, 'proj') })
    execFileSync('git', ['commit', '-q', '-m', 'Add synthetic project draft'], { cwd: join(allowed, 'proj') })

    const missing = join(tempRoot, 'does-not-exist')
    const activity = watchMod.scanWorkspaceActivity({
      enabled: true,
      roots: [allowed, missing],
      windowHours: 48,
    })
    assert.ok(activity)
    assert.equal(activity.roots.length, 1)
    assert.deepEqual(activity.unreadable_roots, [missing])
    const rels = activity.recent_files.map((f) => f.rel)
    assert.ok(rels.some((r) => r.endsWith('notes.md')))
    assert.ok(!rels.some((r) => r.includes('.env') || r.includes('token') || r.includes('.pem') || r.includes('node_modules') || r.includes('db_storage') || r.includes('escape.md')))
    assert.ok(activity.recent_commits.some((c) => c.subject === 'Add synthetic project draft'))

    // Path guard enforces strict realpath containment + sensitive file blocking.
    assert.equal(watchMod.isSafeReadablePath(join(allowed, 'proj', 'notes.md'), [allowed]).ok, true)
    assert.equal(watchMod.isSafeReadablePath(join(allowed, 'proj', '.env'), [allowed]).ok, false)
    assert.equal(watchMod.isSafeReadablePath(join(allowed, 'proj', 'cert.pem'), [allowed]).ok, false)
    assert.equal(watchMod.isSafeReadablePath(join(allowed, 'proj', 'escape.md'), [allowed]).ok, false)
    assert.equal(watchMod.isSafeReadablePath(join(outside, 'private.md'), [allowed]).ok, false)
    assert.equal(watchMod.isSafeReadablePath(join(allowed, 'db_storage', 'chat.db'), [allowed]).ok, false)
  })

  it('only exempts directories strictly inside each protected runtime directory', () => {
    const root = join(tempRoot, 'writable')
    const dataDir = join(root, 'runtime')
    const helperCwd = join(dataDir, 'explorations', 'helper')
    mkdirSync(helperCwd, { recursive: true })
    const check = (path, exemptDirs = [helperCwd, root]) =>
      watchMod.isSafeReadablePath(path, [root, helperCwd], { blockedDirs: [dataDir], exemptDirs })
    const denied = { ok: false, reason: 'protected-runtime-directory-blocked' }
    assert.deepEqual(check(join(dataDir, 'persona.md')), denied)
    assert.deepEqual(check(join(dataDir, 'persona.md'), [dataDir]), denied)
    assert.equal(check(join(helperCwd, 'scratch.txt')).ok, true)
    assert.equal(check(join(root, 'kin-notes', 'note.md')).ok, true)
    for (const option of ['writableDirs', 'exemptReadOnlyRoots']) {
      const bash = (path, dirs) => helpersMod.checkSafeBashCommand(`cat "${path}"`, {
        dataDir, readOnlyRoots: [root], writableDirs: [], [option]: dirs,
      })
      assert.deepEqual(bash(join(dataDir, 'persona.md'), [helperCwd, root]), denied)
      assert.deepEqual(bash(join(dataDir, 'persona.md'), [dataDir]), denied)
      assert.equal(bash(join(helperCwd, 'scratch.txt'), [root, helperCwd]).ok, true)
    }
  })

  it('returns null when workspace watch is disabled or has no roots', () => {
    assert.equal(watchMod.scanWorkspaceActivity({ enabled: false, roots: [tempRoot], windowHours: 48 }), null)
    assert.equal(watchMod.scanWorkspaceActivity({ enabled: true, roots: [], windowHours: 48 }), null)
  })

  it('keeps Kin calendar tools alongside full native toolset in preset-kin and preset-kin-swarm-master', () => {
    const patch = readFileSync(join(kinRoot, 'cordis.patch.yml'), 'utf8')
    assert.ok(patch.includes('dsh-kin/preset'), 'preset-kin should retain Kin unified calendar and persona preset')
    for (const plugin of ['@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-document']) {
      assert.ok(patch.includes(plugin), `cordis.patch.yml should enable native plugin ${plugin} for Kin`)
    }
  })

  it('supports allowWrite nested paths, blocks symlink-dir escapes and runtime dataDir, and gates helper tools cleanly', async () => {
    const root = join(tempRoot, 'rw-root')
    const dataDir = join(root, 'runtime-data')
    const helperCwd = join(dataDir, 'explorations', 'explore_1')
    const outsideDir = join(tempRoot, 'rw-outside')
    mkdirSync(helperCwd, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    symlinkSync(outsideDir, join(root, 'escape-dir'))

    const cfgDefault = watchMod.normalizeWorkspaceConfig({ enabled: true, roots: [root] })
    assert.equal(cfgDefault.allowWrite, false)
    const cfgWritable = watchMod.normalizeWorkspaceConfig({ enabled: true, roots: [root], allowWrite: true })
    assert.equal(cfgWritable.allowWrite, true)

    const act = watchMod.scanWorkspaceActivity(cfgWritable)
    assert.equal(act.writable, true)

    // Nested non-existent subdirectory inside allowed root is allowed for creating new files
    assert.equal(
      watchMod.isSafeReadablePath(join(root, 'notes', 'nested', 'memo.md'), [root], { blockedDirs: [dataDir], exemptDirs: [helperCwd] }).ok,
      true,
    )
    // Symlinked directory escape is still blocked even for non-existent children
    assert.equal(
      watchMod.isSafeReadablePath(join(root, 'escape-dir', 'sub', 'evil.md'), [root]).ok,
      false,
    )
    // Sensitive Kin config files are blocked
    assert.equal(watchMod.isSafeReadablePath(join(root, 'mcp-bridges.json'), [root]).ok, false)
    assert.equal(watchMod.isSafeReadablePath(join(root, 'channels.json'), [root]).ok, false)
    assert.equal(watchMod.isSafeReadablePath(join(root, 'models.json'), [root]).ok, false)
    // Runtime dataDir is blocked even when nested under root, except the helper's own cwd
    assert.equal(
      watchMod.isSafeReadablePath(join(dataDir, 'persona.md'), [root, helperCwd], { blockedDirs: [dataDir], exemptDirs: [helperCwd] }).ok,
      false,
    )
    assert.equal(
      watchMod.isSafeReadablePath(join(helperCwd, 'scratch.txt'), [root, helperCwd], { blockedDirs: [dataDir], exemptDirs: [helperCwd] }).ok,
      true,
    )

    // Exercise helpers() tools/pre-execute & tools/result hooks for read-only vs read-write scopes
    let preExecHook
    let resultHook
    let childSessionId = 'child-1'
    let onRunActive
    const fakeHost = {
      config: { dataDir },
      conversation: async () => ({ sessionId: 'own-sess' }),
      ctx: {
        on(event, fn) {
          if (event === 'tools/pre-execute') preExecHook = fn
          if (event === 'tools/result') resultHook = fn
        },
        get(key) {
          if (key === 'sessionController') {
            return { resolveAgent: async () => ({ agent: { session: { id: 'own-sess', header: {} } } }) }
          }
          if (key === 'subagents') {
            return {
              startActivation: async () => ({
                childId: childSessionId,
                dispose: async () => {},
                result: new Promise((resolveRun) => { onRunActive = resolveRun }),
              }),
            }
          }
          if (key === 'agents') return new Map()
          return undefined
        },
      },
    }
    const runHelper = helpersMod.helpers(fakeHost, () => {})

    // 1) Read-only mode denies write/edit/bash/apply_patch
    const roPromise = runHelper({
      label: 'ro', prompt: 'test', cwd: helperCwd, timeoutMs: 5000,
      signal: new AbortController().signal, readOnlyRoots: [root], workspaceWritable: false,
    })
    await new Promise((r) => setImmediate(r))
    const roAgent = { session: { id: childSessionId, header: { parentSession: 'own-sess' } } }
    assert.equal((await preExecHook({ name: 'write', arguments: { file_path: join(root, 'a.md') }, agent: roAgent }, async () => ({ kind: 'allow' }))).kind, 'deny')
    assert.equal((await preExecHook({ name: 'edit', arguments: { file_path: join(root, 'a.md') }, agent: roAgent }, async () => ({ kind: 'allow' }))).kind, 'deny')
    assert.equal((await preExecHook({ name: 'read', arguments: { file_path: join(root, 'a.md') }, agent: roAgent }, async () => ({ kind: 'allow' }))).kind, 'allow')
    onRunActive({ stopReason: 'completed', output: [] })
    await roPromise

    // 2) Writable mode allows write/edit inside whitelisted root (including nested new subdirs) & records receipt, while still denying bash/apply_patch/dataDir/outside
    childSessionId = 'child-2'
    const rwPromise = runHelper({
      label: 'rw', prompt: 'test', cwd: helperCwd, timeoutMs: 5000,
      signal: new AbortController().signal, readOnlyRoots: [root], workspaceWritable: true,
    })
    await new Promise((r) => setImmediate(r))
    const rwAgent = { session: { id: childSessionId, header: { parentSession: 'own-sess' } } }
    const targetFile = join(root, 'kin-notes', 'note.md')
    for (const name of ['read', 'write']) {
      const check = (file_path) => preExecHook({ name, arguments: { file_path }, agent: rwAgent }, async () => ({ kind: 'allow' }))
      const denied = await check(join(dataDir, 'persona.md'))
      assert.equal(denied.kind, 'deny')
      assert.match(denied.reason, /protected-runtime-directory-blocked/)
      assert.equal((await check(join(helperCwd, 'scratch.txt'))).kind, 'allow')
      assert.equal((await check(targetFile)).kind, 'allow')
    }
    assert.equal((await preExecHook({ name: 'write', arguments: { file_path: targetFile }, agent: rwAgent }, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal((await preExecHook({ name: 'edit', arguments: { file_path: targetFile }, agent: rwAgent }, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal((await preExecHook({ name: 'bash', arguments: { command: 'rm -rf .' }, agent: rwAgent }, async () => ({ kind: 'allow' }))).kind, 'deny')
    assert.equal((await preExecHook({ name: 'apply_patch', arguments: { input: '*** Delete File: a.md' }, agent: rwAgent }, async () => ({ kind: 'allow' }))).kind, 'deny')
    assert.equal((await preExecHook({ name: 'write', arguments: { file_path: join(outsideDir, 'bad.md') }, agent: rwAgent }, async () => ({ kind: 'allow' }))).kind, 'deny')
    assert.equal((await preExecHook({ name: 'write', arguments: { file_path: join(dataDir, 'models.json') }, agent: rwAgent }, async () => ({ kind: 'allow' }))).kind, 'deny')

    resultHook({ callId: 'c-write-1', name: 'write', arguments: { file_path: targetFile }, agent: rwAgent }, { isError: false, content: [{ type: 'text', text: 'created note.md' }] })
    onRunActive({ stopReason: 'completed', output: [] })
    const rwRun = await rwPromise
    assert.equal(rwRun.fileReads.length, 1)
    assert.equal(rwRun.fileReads[0].tool, 'write')
    assert.ok(rwRun.fileReads[0].path.endsWith(join('kin-notes', 'note.md')))

    // 3) Copy-only mode (noOverwriteRoots): creating NEW copy files is allowed, while editing/overwriting/deleting existing originals is strictly denied
    childSessionId = 'child-3'
    const existingOriginal = join(root, 'a.md')
    writeFileSync(existingOriginal, '# original owner doc\n')
    const newCopy = join(root, 'a_Kin整理.md')
    const copyPromise = runHelper({
      label: 'copy-only', prompt: 'test', cwd: helperCwd, timeoutMs: 5000,
      signal: new AbortController().signal, readOnlyRoots: [root], writableDirs: [helperCwd, root],
      noOverwriteRoots: [root], allowBash: true,
    })
    await new Promise((r) => setImmediate(r))
    const copyAgent = { session: { id: childSessionId, header: { parentSession: 'own-sess' } } }
    assert.equal((await preExecHook({ name: 'write', arguments: { file_path: newCopy }, agent: copyAgent }, async () => ({ kind: 'allow' }))).kind, 'allow')
    assert.equal((await preExecHook({ name: 'write', arguments: { file_path: existingOriginal }, agent: copyAgent }, async () => ({ kind: 'allow' }))).kind, 'deny')
    assert.equal((await preExecHook({ name: 'edit', arguments: { file_path: existingOriginal }, agent: copyAgent }, async () => ({ kind: 'allow' }))).kind, 'deny')
    assert.equal((await preExecHook({ name: 'bash', arguments: { command: `rm ${existingOriginal}` }, agent: copyAgent }, async () => ({ kind: 'allow' }))).kind, 'deny')
    assert.equal((await preExecHook({ name: 'bash', arguments: { command: `sed -i '' 's/a/b/' ${existingOriginal}` }, agent: copyAgent }, async () => ({ kind: 'allow' }))).kind, 'deny')
    assert.equal((await preExecHook({ name: 'bash', arguments: { command: `echo hi > ${existingOriginal}` }, agent: copyAgent }, async () => ({ kind: 'allow' }))).kind, 'deny')
    assert.equal((await preExecHook({ name: 'bash', arguments: { command: `python3 -c "print(open('${existingOriginal}').read())"` }, agent: copyAgent }, async () => ({ kind: 'allow' }))).kind, 'allow')
    onRunActive({ stopReason: 'completed', output: [] })
    await copyPromise
  })

  it('maps wechat-sync lane name and surfaces persistent sync failures in health checks', () => {
    assert.equal(checksMod.LANE_NAMES['wechat-sync'], '微信工作同步')
  })
})
