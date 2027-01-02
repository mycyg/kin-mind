import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '..')
const tmp = realpathSync(mkdtempSync(join(root, '.test-backends-auth-')))
after(() => rmSync(tmp, { recursive: true, force: true }))

const outfile = join(tmp, 'backends.mjs')
await build({
  stdin: {
    resolveDir: join(root, 'src'),
    loader: 'ts',
    contents: [
      "export { HostProcessRunner, assessAgy, classifyProcessHealth, cliArguments, confine, execExternalCli, runSpecialist } from './steward/backends.ts'",
    ].join('\n'),
  },
  outfile,
  platform: 'node',
  format: 'esm',
  bundle: true,
  packages: 'external',
  define: { 'process.env.KIN_SWARM_DISABLE_EXTERNAL_EXEC': '"0"' },
})

const {
  HostProcessRunner,
  assessAgy,
  classifyProcessHealth,
  cliArguments,
  confine,
  execExternalCli,
  runSpecialist,
} = await import(pathToFileURL(outfile).href)

const fakeSandbox = {
  describe: async () => ({ runner: 'seatbelt', enforcement: 'full' }),
  confine: async (argv, policy) => ({
    enforcement: 'full',
    argv: [
      '/usr/bin/sandbox-exec',
      '-p',
      '(version 1) (allow default) (deny file-write*) (allow file-write* (literal "/dev/null"))' +
        (policy.mode === 'workspace-write' ? ` (allow file-write* (subpath ${JSON.stringify(policy.workspaceRoot)}))` : ''),
      '--',
      ...argv,
    ],
  }),
}

function makeBoundary(t) {
  const dir = realpathSync(mkdtempSync(join(tmp, 'case-')))
  const dataDir = join(dir, 'data')
  const workspaceRoot = join(dir, 'ws')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(workspaceRoot, { recursive: true })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return {
    dir,
    dataDir,
    workspaceRoot,
    boundary: {
      workspaceRoot,
      dataDir,
      readableRoots: [workspaceRoot],
      writableRoots: [workspaceRoot],
      writeScope: 'workspace-sandbox',
      strictIsolation: false,
      network: true,
      allowShell: true,
      allowExternalEffects: true,
    },
  }
}

test('classifyProcessHealth prioritizes OAuth 401 in stdout or stderr over Seatbelt permission-denied', () => {
  const expiredStreamJson = [
    JSON.stringify({ type: 'system', subtype: 'api_retry', error_status: 401, error: 'authentication_failed' }),
    JSON.stringify({
      type: 'result',
      is_error: true,
      api_error_status: 401,
      api_error_type: 'authentication_error',
      result: 'Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.',
    }),
  ].join('\n')
  const seatbeltStderr = "Error: EPERM: operation not permitted, mkdir '/tmp/demo/.claude/.oauth_refresh.lock'\npermission denied"

  assert.equal(classifyProcessHealth(1, expiredStreamJson, seatbeltStderr, 'claude-cli'), 'auth-required')
  assert.equal(
    classifyProcessHealth(
      1,
      'Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.',
      'operation not permitted',
      'claude-cli',
    ),
    'auth-required',
  )
  assert.equal(
    classifyProcessHealth(1, 'Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.', 'permission denied'),
    'auth-required',
  )
  assert.equal(
    classifyProcessHealth(1, '', 'permission denied\nRe-authenticate to continue (401)', 'claude-cli'),
    'auth-required',
  )
  assert.equal(
    classifyProcessHealth(1, JSON.stringify({ type: 'result', is_error: true, result: 'API Error: 429 rate limit exceeded' }), 'operation not permitted', 'claude-cli'),
    'rate-limited',
  )
  assert.equal(classifyProcessHealth(1, '', 'permission denied: /etc/hosts', 'claude-cli'), 'permission-denied')

  // Guard against false positives on ordinary tool/command output or non-error assistant JSON frames.
  assert.equal(classifyProcessHealth(1, 'AssertionError: expected HTTP 200 got 401', ''), 'failed')
  assert.equal(classifyProcessHealth(1, 'AssertionError: expected HTTP 200 got 401', 'permission denied'), 'permission-denied')
  const benignAssistantJson = JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'The endpoint returned 401 in the fixture.' }] },
  })
  assert.equal(classifyProcessHealth(1, benignAssistantJson, 'fatal crash', 'claude-cli'), 'failed')
  assert.equal(classifyProcessHealth(0, expiredStreamJson, seatbeltStderr, 'claude-cli'), 'completed')
})

test('HostProcessRunner & runSpecialist classify Claude 401 stdout + Seatbelt stderr as auth-required (exit 1 and exit 0 is_error)', async t => {
  const { dataDir, workspaceRoot, boundary } = makeBoundary(t)
  const scriptExit1 = join(workspaceRoot, 'mock-claude-401.mjs')
  const scriptExit0 = join(workspaceRoot, 'mock-claude-401-exit0.mjs')
  const payload = JSON.stringify({
    type: 'result',
    is_error: true,
    api_error_status: 401,
    api_error_type: 'authentication_error',
    result: 'Failed to authenticate. API Error: 401 OAuth access token has expired. Re-authenticate to continue.',
  })
  writeFileSync(
    scriptExit1,
    `#!/usr/bin/env node\nprocess.stderr.write("EPERM: operation not permitted\\n");\nprocess.stdout.write(${JSON.stringify(payload + '\n')});\nprocess.exit(1);\n`,
    { mode: 0o755 },
  )
  writeFileSync(
    scriptExit0,
    `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(payload + '\n')});\nprocess.exit(0);\n`,
    { mode: 0o755 },
  )

  const passthroughSandbox = {
    describe: async () => ({ runner: 'seatbelt', enforcement: 'full' }),
    confine: async argv => ({
      enforcement: 'full',
      argv: ['/usr/bin/sandbox-exec', '-p', '(version 1) (allow default) (deny file-write*) (allow file-write* (literal "/dev/null"))', '--', ...argv],
    }),
  }
  const host = new HostProcessRunner(dataDir, passthroughSandbox)
  const signal = new AbortController().signal

  const res1 = await execExternalCli(host, {
    workId: 'w-auth-1',
    runId: 'r-auth-1',
    boundary,
    backend: 'claude-cli',
    purpose: 'specialist',
    approvedMode: 'yolo',
    argv: [process.execPath, scriptExit1],
    write: false,
    signal,
    silenceMs: 5000,
    stallMs: 10000,
  })
  assert.equal(res1.code, 1)
  assert.equal(res1.health, 'auth-required')

  const res0 = await runSpecialist(
    { host },
    {
      workId: 'w-auth-2',
      runId: 'r-auth-2',
      boundary,
      approvedMode: 'yolo',
      profile: {
        id: 'opus',
        enabled: true,
        approvalMode: 'yolo',
        backend: 'claude-cli',
        binaryPath: scriptExit0,
        model: 'opus',
        strengths: '',
        weaknesses: '',
        notes: '',
      },
      prompt: 'hi',
      write: false,
      signal,
      silenceMs: 5000,
      stallMs: 10000,
    },
  )
  assert.equal(res0.code, 0)
  assert.equal(res0.health, 'auth-required')
})

test('confine grants tightly scoped claude-cli OAuth refresh writes while preserving strict home/privacy isolation', async t => {
  const { boundary } = makeBoundary(t)
  const home = realpathSync(homedir())
  // Profile generation only. A production data root cannot sit under Seatbelt's writable tmp.
  const dataDir = boundary.dataDir = join(home, '.synthetic-profile-data')
  const claudeDir = join(home, '.claude')
  const keychainsDir = join(home, 'Library/Keychains')

  for (const write of [false, true]) {
    const confined = await confine(fakeSandbox, ['/bin/echo', '--print'], boundary, write, undefined, undefined, 'claude-cli')
    const profile = confined[2]

    // Tightly scoped OAuth lock/credential + login keychain write AND read prefixes are granted.
    const denyClaudeIdx = profile.indexOf(`(deny file-read* (subpath ${JSON.stringify(claudeDir)}))`)
    assert.ok(denyClaudeIdx >= 0)
    assert.ok(profile.includes(`(allow file-read-metadata (literal ${JSON.stringify(keychainsDir)}))`))
    for (const prefixPath of [
      join(claudeDir, '.oauth_refresh.lock'),
      join(claudeDir, '.storage-write.lock'),
      join(claudeDir, '.credentials.json'),
      join(claudeDir, '.set-aside-'),
      join(keychainsDir, 'login.keychain'),
      join(keychainsDir, '.fl'),
      join(keychainsDir, 'lck~'),
    ]) {
      assert.ok(
        profile.includes(`(prefix ${JSON.stringify(prefixPath)})`),
        `expected scoped file-write* prefix for ${prefixPath} (write=${write})`,
      )
      const readStarIdx = profile.indexOf(`(allow file-read* (prefix ${JSON.stringify(prefixPath)}))`)
      const readDataIdx = profile.indexOf(`(allow file-read-data (prefix ${JSON.stringify(prefixPath)}))`)
      assert.ok(readStarIdx > denyClaudeIdx, `expected scoped file-read* after denyRead(~/.claude) for ${prefixPath} (write=${write})`)
      assert.ok(readDataIdx > denyClaudeIdx, `expected scoped file-read-data after denyRead(~/.claude) for ${prefixPath} (write=${write})`)
    }

    // Broad writes to ~/.claude, ~/.claude.json, or ~/Library/Keychains must NEVER be granted.
    assert.equal(profile.includes(`(allow file-write* (subpath ${JSON.stringify(claudeDir)}))`), false)
    assert.equal(profile.includes(`(allow file-write* (subpath ${JSON.stringify(keychainsDir)}))`), false)
    assert.equal(profile.includes(`(allow file-write* (literal ${JSON.stringify(join(home, '.claude.json'))}))`), false)
    assert.equal(profile.includes(`(prefix ${JSON.stringify(join(home, '.claude.json'))})`), false)

    // Privacy isolation: sensitive ~/.claude subpaths and dataDir remain strictly read-denied after allowRead.
    const allowClaudeIdx = profile.indexOf(`(allow file-read* (subpath ${JSON.stringify(claudeDir)}))`)
    assert.ok(allowClaudeIdx >= 0)
    for (const sub of ['history.jsonl', 'plans', 'sessions', 'projects']) {
      const target = join(claudeDir, sub)
      const denyIdx = profile.indexOf(`(deny file-read* (subpath ${JSON.stringify(target)}))`)
      assert.ok(denyIdx > allowClaudeIdx, `Seatbelt must deny reading ${sub} after allowing ~/.claude`)
    }
    assert.ok(profile.includes(`(deny file-read* (subpath ${JSON.stringify(dataDir)}))`))
    assert.ok(profile.includes(`(deny file-read* (subpath ${JSON.stringify(join(home, '.ssh'))}))`))
  }

  // Non-claude backends must not get claude OAuth write grants.
  for (const other of ['codex-cli', 'agy-cli']) {
    const confined = await confine(fakeSandbox, ['/bin/echo'], boundary, false, undefined, undefined, other)
    assert.equal(confined[2].includes('.oauth_refresh.lock'), false)
    assert.equal(confined[2].includes('login.keychain'), false)
  }
})

test('sandbox-exec permits scoped OAuth reads/writes through real confine() and blocks unrelated files', {
  skip: process.platform !== 'darwin' && 'macOS sandbox-exec only',
}, async t => {
  const probeHome = realpathSync(mkdtempSync(join(tmpdir(), 'kin-sbpl-oauth-')))
  const probeData = realpathSync(mkdtempSync(join(tmpdir(), 'kin-sbpl-data-')))
  const probeWs = realpathSync(mkdtempSync(join(tmpdir(), 'kin-sbpl-ws-')))
  const claudeDir = join(probeHome, '.claude')
  const keychainsDir = join(probeHome, 'Library/Keychains')
  mkdirSync(claudeDir, { recursive: true })
  mkdirSync(keychainsDir, { recursive: true })
  writeFileSync(join(claudeDir, 'settings.json'), '{"ok":true}')
  writeFileSync(join(claudeDir, 'history.jsonl'), 'private-history')
  writeFileSync(join(probeHome, '.claude.json'), '{"ok":true}')
  writeFileSync(join(keychainsDir, 'login.keychain-db'), 'login-db')
  writeFileSync(join(keychainsDir, 'metadata.keychain-db'), 'meta-db')

  const prevHome = process.env.HOME
  process.env.HOME = probeHome
  t.after(() => {
    process.env.HOME = prevHome
    rmSync(probeHome, { recursive: true, force: true })
    rmSync(probeData, { recursive: true, force: true })
    rmSync(probeWs, { recursive: true, force: true })
  })

  const boundary = {
    workspaceRoot: probeWs,
    dataDir: probeData,
    readableRoots: [probeWs],
    writableRoots: [probeWs],
    network: true,
    allowShell: true,
    allowExternalEffects: true,
    strictIsolation: false,
    writeScope: 'workspace-sandbox',
  }
  const confined = await confine(fakeSandbox, ['/bin/sh', '-c', 'true'], boundary, false, undefined, undefined, 'claude-cli')
  const profile = confined[2]

  // Real confine() profile must allow lock mkdir/stat/read/write/remove and Keychain atomic temp/lock files.
  execFileSync('/usr/bin/sandbox-exec', [
    '-p', profile, '--', '/bin/sh', '-c', [
      'set -e',
      `mkdir ${JSON.stringify(join(claudeDir, '.oauth_refresh.lock'))}`,
      `stat ${JSON.stringify(join(claudeDir, '.oauth_refresh.lock'))} >/dev/null`,
      `echo 1 > ${JSON.stringify(join(claudeDir, '.oauth_refresh.lock.owner.tmp.1'))}`,
      `cat ${JSON.stringify(join(claudeDir, '.oauth_refresh.lock.owner.tmp.1'))} >/dev/null`,
      `rm ${JSON.stringify(join(claudeDir, '.oauth_refresh.lock.owner.tmp.1'))}`,
      `rmdir ${JSON.stringify(join(claudeDir, '.oauth_refresh.lock'))}`,
      `echo ok > ${JSON.stringify(join(claudeDir, '.credentials.json.tmp'))}`,
      `cat ${JSON.stringify(join(claudeDir, '.credentials.json.tmp'))} >/dev/null`,
      `rm ${JSON.stringify(join(claudeDir, '.credentials.json.tmp'))}`,
      `cat ${JSON.stringify(join(claudeDir, 'settings.json'))} >/dev/null`,
      `stat ${JSON.stringify(keychainsDir)} >/dev/null`,
      `echo sb > ${JSON.stringify(join(keychainsDir, 'login.keychain-db.sb-test'))}`,
      `cat ${JSON.stringify(join(keychainsDir, 'login.keychain-db.sb-test'))} >/dev/null`,
      `rm ${JSON.stringify(join(keychainsDir, 'login.keychain-db.sb-test'))}`,
      `echo fl > ${JSON.stringify(join(keychainsDir, '.flTEST'))}`,
      `stat ${JSON.stringify(join(keychainsDir, '.flTEST'))} >/dev/null`,
      `rm ${JSON.stringify(join(keychainsDir, '.flTEST'))}`,
    ].join(' && '),
  ])

  // Unrelated writes and sensitive sibling reads/listings must remain blocked.
  for (const forbiddenWrite of [
    join(claudeDir, 'settings.json'),
    join(claudeDir, 'history.jsonl'),
    join(keychainsDir, 'metadata.keychain-db'),
    join(probeHome, '.claude.json'),
  ]) {
    assert.throws(() => execFileSync('/usr/bin/sandbox-exec', [
      '-p', profile, '--', '/bin/sh', '-c', `echo x > ${JSON.stringify(forbiddenWrite)}`,
    ], { stdio: 'pipe' }))
  }
  for (const forbiddenRead of [
    `cat ${JSON.stringify(join(claudeDir, 'history.jsonl'))}`,
    `ls ${JSON.stringify(claudeDir)}`,
    `cat ${JSON.stringify(join(keychainsDir, 'metadata.keychain-db'))}`,
    `ls ${JSON.stringify(keychainsDir)}`,
  ]) {
    assert.throws(() => execFileSync('/usr/bin/sandbox-exec', [
      '-p', profile, '--', '/bin/sh', '-c', forbiddenRead,
    ], { stdio: 'pipe' }))
  }
})

test('agy-cli cliArguments uses --mode auto for both read-only and write non-yolo runs and keeps dangerously-skip-permissions yolo-only', t => {
  const { boundary } = makeBoundary(t)
  const base = {
    workId: 'w-agy',
    runId: 'r-agy',
    boundary,
    prompt: 'check',
    signal: new AbortController().signal,
    silenceMs: 5000,
    stallMs: 10000,
  }
  const makeProfile = approvalMode => ({
    id: 'neon',
    enabled: true,
    approvalMode,
    backend: 'agy-cli',
    model: 'gemini-4-neon-xhigh',
    strengths: '',
    weaknesses: '',
    notes: '',
  })

  for (const mode of ['auto', 'kin-approve', 'human-approve']) {
    const writeArgs = cliArguments({ ...base, write: true, approvedMode: mode, profile: makeProfile(mode) })
    assert.deepEqual(writeArgs, [
      'agy', '--model', 'gemini-4-neon-xhigh', '--output-format', 'stream-json',
      '--disable-slash-commands', '--mode', 'auto', '--print=check',
    ])
    assert.equal(writeArgs.includes('--dangerously-skip-permissions'), false)
    assert.equal(writeArgs.includes('accept-edits'), false)

    const readArgs = cliArguments({ ...base, write: false, approvedMode: mode, profile: makeProfile(mode) })
    assert.deepEqual(readArgs, [
      'agy', '--model', 'gemini-4-neon-xhigh', '--output-format', 'stream-json',
      '--disable-slash-commands', '--mode', 'auto', '--print=check',
    ])
    assert.equal(readArgs.includes('--dangerously-skip-permissions'), false)
    assert.equal(readArgs.includes('plan'), false)
  }

  for (const write of [false, true]) {
    const yoloArgs = cliArguments({ ...base, write, approvedMode: 'yolo', profile: makeProfile('yolo') })
    assert.deepEqual(yoloArgs, [
      'agy', '--model', 'gemini-4-neon-xhigh', '--output-format', 'stream-json',
      '--disable-slash-commands', '--dangerously-skip-permissions', '--mode', 'auto', '--print=check',
    ])
  }
})

test('confine grants agy-cli Turn-1 conversation DB persistence while keeping resume/clean literal and non-conversation paths blocked', async t => {
  const { dir, boundary, dataDir, workspaceRoot } = makeBoundary(t)
  const originalHome = process.env.HOME
  const home = join(dir, 'synthetic-agy-home')
  const cliRoot = join(home, '.gemini', 'antigravity-cli')
  const guiRoot = join(home, '.gemini', 'antigravity')
  const cliConv = join(cliRoot, 'conversations')
  const guiConv = join(guiRoot, 'conversations')
  mkdirSync(cliRoot, { recursive: true })
  mkdirSync(guiConv, { recursive: true })
  process.env.HOME = home
  try {
    assert.equal(homedir(), home)
    const id = '11111111-2222-4333-8444-555555555555'
    const turn1Args = ['agy', '--model', 'demo', '--output-format', 'stream-json', '--disable-slash-commands', '--mode', 'auto', '--print=check']
    const resumeArgs = [...turn1Args.slice(0, -1), '--resume', id, '--print=check']
    const cleanArgs = ['agy', 'conversations', 'clean', '--yes', id]

    // Turn 1 (read-only): allows canonical conversations subpath (including not-yet-created cliConv) and keeps workspace/home/data write-denied.
    const [, , turn1Profile] = await confine(fakeSandbox, turn1Args, boundary, false, undefined, undefined, 'agy-cli')
    assert.ok(turn1Profile.includes(`(allow file-write* (subpath ${JSON.stringify(cliConv)}))`))
    assert.ok(turn1Profile.includes(`(allow file-write* (subpath ${JSON.stringify(guiConv)}))`))
    assert.ok(turn1Profile.includes(`(allow file-write* (literal ${JSON.stringify(join(cliRoot, 'conversation_summaries.db'))}))`))
    assert.equal(turn1Profile.includes(`(allow file-write* (subpath ${JSON.stringify(workspaceRoot)}))`), false)
    assert.equal(turn1Profile.includes(`(allow file-write* (subpath ${JSON.stringify(cliRoot)}))`), false)
    assert.equal(turn1Profile.includes(`(allow file-write* (subpath ${JSON.stringify(home)}))`), false)
    assert.ok(turn1Profile.includes(`(deny file-read* (subpath ${JSON.stringify(dataDir)}))`))
    assert.ok(turn1Profile.includes(`(deny file-read* (subpath ${JSON.stringify(join(home, '.ssh'))}))`))

    // Resume & clean: stay tightly scoped to literal <id>.db* (no broad conversations subpath).
    for (const args of [resumeArgs, cleanArgs]) {
      const [, , p] = await confine(fakeSandbox, args, boundary, false, undefined, undefined, 'agy-cli')
      assert.equal(p.includes(`(allow file-write* (subpath ${JSON.stringify(cliConv)}))`), false)
      assert.equal(p.includes(`(allow file-write* (subpath ${JSON.stringify(guiConv)}))`), false)
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        assert.ok(p.includes(`(allow file-write* (literal ${JSON.stringify(join(cliConv, id + '.db' + suffix))}))`))
      }
    }

    // Diagnostics & invalid resume IDs must not get conversations subpath writes.
    for (const args of [['agy', 'models'], ['agy', 'usage', '--json'], ['agy', 'login', '--status'], ['agy', '--version'], ['agy', '--resume', '../escape']]) {
      const [, , p] = await confine(fakeSandbox, args, boundary, false, undefined, undefined, 'agy-cli')
      assert.equal(p.includes(`(allow file-write* (subpath ${JSON.stringify(cliConv)}))`), false)
      assert.equal(p.includes(`(allow file-write* (subpath ${JSON.stringify(guiConv)}))`), false)
    }

    // Symlinked conversations directory or dataDir intersection must be skipped.
    const outsideTarget = join(dir, 'outside-target')
    mkdirSync(outsideTarget, { recursive: true })
    symlinkSync(outsideTarget, cliConv)
    const [, , symlinkProfile] = await confine(fakeSandbox, turn1Args, boundary, false, undefined, undefined, 'agy-cli')
    assert.equal(symlinkProfile.includes(`(allow file-write* (subpath ${JSON.stringify(cliConv)}))`), false)
    assert.equal(symlinkProfile.includes(JSON.stringify(outsideTarget)), false)
    assert.ok(symlinkProfile.includes(`(allow file-write* (subpath ${JSON.stringify(guiConv)}))`))
    rmSync(cliConv, { force: true })

    const overlapBoundary = { ...boundary, dataDir: guiConv }
    const [, , overlapProfile] = await confine(fakeSandbox, turn1Args, overlapBoundary, false, undefined, undefined, 'agy-cli')
    assert.equal(overlapProfile.includes(`(allow file-write* (subpath ${JSON.stringify(guiConv)}))`), false)
    assert.ok(overlapProfile.includes(`(allow file-write* (subpath ${JSON.stringify(cliConv)}))`))
  } finally {
    process.env.HOME = originalHome
  }
})

test('sandbox-exec enforces agy-cli read-only workspace while permitting Turn-1 conversation DB creation and resume literal isolation', {
  skip: process.platform !== 'darwin' && 'macOS sandbox-exec only',
}, async t => {
  const { dir, boundary, dataDir, workspaceRoot } = makeBoundary(t)
  const originalHome = process.env.HOME
  const home = join(dir, 'synthetic-agy-live')
  const cliRoot = join(home, '.gemini', 'antigravity-cli')
  const cliConv = join(cliRoot, 'conversations')
  mkdirSync(cliRoot, { recursive: true })
  const wsFile = join(workspaceRoot, 'note.txt')
  writeFileSync(wsFile, 'original')
  process.env.HOME = home
  try {
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const otherId = '11111111-2222-4333-8444-555555555555'
    const turn1Args = ['/bin/sh', '-c', 'true']
    const [, , turn1Profile] = await confine(fakeSandbox, turn1Args, boundary, false, undefined, undefined, 'agy-cli')

    // Turn 1 can create conversations/ + <id>.db + -wal + conversation_summaries.db and read workspace.
    const dbPath = join(cliConv, id + '.db')
    const walPath = join(cliConv, id + '.db-wal')
    const summaryPath = join(cliRoot, 'conversation_summaries.db')
    execFileSync('/usr/bin/sandbox-exec', [
      '-p', turn1Profile, '--', '/bin/sh', '-c',
      `cat ${JSON.stringify(wsFile)} > /dev/null && mkdir -p ${JSON.stringify(cliConv)} && echo db > ${JSON.stringify(dbPath)} && echo wal > ${JSON.stringify(walPath)} && echo sum > ${JSON.stringify(summaryPath)}`,
    ])
    assert.equal(existsSync(dbPath), true)
    assert.equal(existsSync(walPath), true)
    assert.equal(existsSync(summaryPath), true)

    // Turn 1 read-only must block writes to workspace, sibling paths in antigravity-cli, home, and dataDir.
    for (const forbidden of [
      wsFile,
      join(workspaceRoot, 'new.txt'),
      join(cliRoot, 'settings.json'),
      join(cliRoot, 'conversations_evil'),
      join(home, 'escape.txt'),
      join(dataDir, 'escape.txt'),
    ]) {
      assert.throws(() => execFileSync('/usr/bin/sandbox-exec', [
        '-p', turn1Profile, '--', '/bin/sh', '-c', `echo x > ${JSON.stringify(forbidden)}`,
      ], { stdio: 'pipe' }), `expected Seatbelt to deny write to ${forbidden}`)
    }
    assert.equal(readFileSync(wsFile, 'utf8'), 'original')

    // Resume profile allows writing only the resumed conversation DB and denies sibling DBs and workspace writes.
    const [, , resumeProfile] = await confine(fakeSandbox, ['/bin/sh', '--resume', id], boundary, false, undefined, undefined, 'agy-cli')
    execFileSync('/usr/bin/sandbox-exec', [
      '-p', resumeProfile, '--', '/bin/sh', '-c', `echo resumed >> ${JSON.stringify(dbPath)}`,
    ])
    for (const forbidden of [join(cliConv, otherId + '.db'), wsFile]) {
      assert.throws(() => execFileSync('/usr/bin/sandbox-exec', [
        '-p', resumeProfile, '--', '/bin/sh', '-c', `echo x > ${JSON.stringify(forbidden)}`,
      ], { stdio: 'pipe' }), `expected resume Seatbelt to deny write to ${forbidden}`)
    }
  } finally {
    process.env.HOME = originalHome
  }
})

test('agy-cli Seatbelt state logs (~/.gemini/antigravity and antigravity-cli) do not poison exit health or assessAgy', () => {
  const seatbeltStderr = [
    'ERROR: logging before google.Init: E1226 22:45:50.952 1 main.go:906] open /tmp/demo/.gemini/antigravity-cli/log/cli.log: operation not permitted',
    'W1226 22:45:50.961 115 cache.go:303] Cache(userInfo): Singleflight refresh failed: error getting token source: You are not logged into Antigravity.',
    'open /tmp/demo/.gemini/antigravity/brain/conv-1/state.json: operation not permitted',
  ].join('\n')

  // Benign Seatbelt state logs on a successful run must keep health === 'completed'.
  const okResult = {
    code: 0,
    health: 'completed',
    stdout: JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'done' } }),
    stderr: seatbeltStderr,
  }
  assert.equal(assessAgy(okResult, true, 'ordinary').health, 'completed')

  // Non-zero exit for a non-permission reason (network crash) with Seatbelt state logs must be 'failed', NOT 'permission-denied' or 'auth-required'.
  const crashHealth = classifyProcessHealth(1, '', seatbeltStderr + '\nfatal: upstream connection reset', 'agy-cli')
  assert.equal(crashHealth, 'failed')
  assert.equal(
    assessAgy({ code: 1, health: crashHealth, stdout: '', stderr: seatbeltStderr + '\nfatal: upstream connection reset' }, false, 'ordinary').health,
    'failed',
  )

  // Non-zero exit for 401 auth failure with Seatbelt state logs must be 'auth-required', preserved through assessAgy.
  const authStdout = JSON.stringify({ event: 'result', result: { status: 'ERROR', error: '401 Unauthorized: login required' } })
  const authHealth = classifyProcessHealth(1, authStdout, seatbeltStderr, 'agy-cli')
  assert.equal(authHealth, 'auth-required')
  assert.equal(
    assessAgy({ code: 1, health: authHealth, stdout: authStdout, stderr: seatbeltStderr }, false, 'ordinary').health,
    'auth-required',
  )

  // Genuine non-state permission denial still maps to 'permission-denied'.
  assert.equal(
    classifyProcessHealth(1, '', seatbeltStderr + '\npermission denied: /etc/shadow', 'agy-cli'),
    'permission-denied',
  )
})

test('assessAgy tolerates recovered intermediate tool errors while preserving denials and hard failures', () => {
  const mk = (...frames) => ({
    code: 0,
    health: 'completed',
    stdout: frames.map(f => JSON.stringify(f)).join('\n'),
    stderr: '',
  })
  const init = { event: 'init', conversation_id: 'conv-recover-1' }
  const missingManifest = {
    event: 'step_update',
    step_update: {
      state: 'ERROR',
      step_type: 'tool',
      tool_name: 'read_file',
      tool_info: {
        name: 'read_file',
        parameters: { Path: '/tmp/ws/inputs/w1/MANIFEST.json' },
        error: { type: 'TOOL_ERROR', message: 'file does not exist' },
      },
    },
  }
  const okFinal = { event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-recover-1', response: 'review complete' } }

  // Recovered non-denied tool error succeeds across ordinary, specialist, audit, blind, and polish (with edit).
  for (const [purpose, changed] of [
    ['ordinary', false],
    ['specialist', false],
    ['audit', false],
    ['gate-audit', false],
    ['blind', false],
    ['opinion', false],
    ['polish', true],
  ]) {
    const out = assessAgy(mk(init, missingManifest, okFinal), changed, purpose)
    assert.equal(out.health, 'completed', `purpose=${purpose}`)
    assert.equal(out.nativeId, 'conv-recover-1')
    assert.equal(out.response, 'review complete')
  }

  // Recovered tool error still fails if the overall run failed (polish without change, non-zero exit, non-SUCCESS, empty response).
  assert.equal(assessAgy(mk(init, missingManifest, okFinal), false, 'polish').health, 'failed')
  assert.equal(assessAgy({ ...mk(init, missingManifest, okFinal), code: 1 }, false, 'ordinary').health, 'failed')
  assert.equal(assessAgy(mk(init, missingManifest, { event: 'result', result: { status: 'FAILED', response: 'partial' } }), false, 'ordinary').health, 'failed')
  assert.equal(assessAgy(mk(init, missingManifest, { event: 'result', result: { status: 'SUCCESS', response: '   ' } }), false, 'ordinary').health, 'failed')

  // Denied tool error still triggers permission-denied for non-ordinary and refusal note for ordinary.
  const deniedTool = {
    event: 'step_update',
    step_update: {
      state: 'ERROR',
      step_type: 'tool',
      tool_name: 'write_file',
      tool_info: { name: 'write_file', error: { type: 'TOOL_ERROR', message: 'operation not permitted' } },
    },
  }
  assert.equal(assessAgy(mk(init, missingManifest, deniedTool, okFinal), true, 'polish').health, 'permission-denied')
  assert.equal(assessAgy(mk(init, missingManifest, deniedTool, okFinal), false, 'audit').health, 'permission-denied')
  const ordinaryWithDenial = assessAgy(mk(init, missingManifest, deniedTool, okFinal), false, 'ordinary')
  assert.equal(ordinaryWithDenial.health, 'completed')
  assert.match(ordinaryWithDenial.response ?? '', /以下操作未获授权，未能完成：write_file/)

  // Step-level error on a tool step, non-tool step error, malformed tool step without tool_info, and top-level error still fail.
  for (const badStep of [
    { event: 'step_update', step_update: { state: 'ERROR', step_type: 'tool', error: 'step crashed', tool_info: { name: 'read_file' } } },
    { event: 'step_update', step_update: { state: 'ERROR', step_type: 'agent_response' } },
    { event: 'step_update', step_update: { state: 'FAILED', step_type: 'thinking' } },
    { event: 'step_update', step_update: { state: 'ERROR', step_type: 'tool' } },
    { event: 'error', message: 'fatal stream error' },
  ]) {
    const out = assessAgy(mk(init, badStep, okFinal), true, 'ordinary')
    assert.equal(out.health, 'failed', JSON.stringify(badStep))
    assert.equal(out.response, undefined)
  }
})

test('Claude yolo still requires full Seatbelt enforcement before launch', async t => {
  const { boundary, dataDir } = makeBoundary(t)
  let calls = 0
  const host = new HostProcessRunner(dataDir, {
    ...fakeSandbox,
    async confine(argv, policy) {
      calls++
      return { ...await fakeSandbox.confine(argv, policy), enforcement: 'none' }
    },
  })
  await assert.rejects(runSpecialist({ host }, {
    workId: 'work', runId: 'attempt', generation: 1, boundary, approvedMode: 'yolo',
    profile: { id: 'seat', backend: 'claude-cli', model: 'opus', enabled: true, approvalMode: 'yolo', binaryPath: '/bin/echo' },
    prompt: 'sample', write: false, ephemeral: false, signal: new AbortController().signal,
    silenceMs: 5000, stallMs: 10000,
  }), /worktree-slot-sandbox-required/)
  assert.equal(calls, 1)
})

async function resumeProfile(t) {
  const { dir, boundary, dataDir, workspaceRoot } = makeBoundary(t)
  const originalHome = process.env.HOME
  const home = join(dir, 'synthetic-home')
  mkdirSync(home)
  process.env.HOME = home
  try {
    assert.equal(homedir(), home)
    const id = '0a670b81-7798-4435-b742-0b832b089425'
    const projects = join(home, '.claude/projects')
    const project = join(projects, workspaceRoot.replace(/[^a-zA-Z0-9]/g, '-'))
    mkdirSync(project, { recursive: true })
    const owned = join(project, id + '.jsonl')
    const sibling = join(project, 'another.jsonl')
    const other = join(projects, 'other', id + '.jsonl')
    const raw = join(dataDir, 'original')
    mkdirSync(join(projects, 'other'))
    for (const path of [owned, sibling, other, raw]) writeFileSync(path, path === owned ? 'safe' : 'private')
    const argv = cliArguments({ boundary, resume: id, approvedMode: 'yolo', write: false,
      profile: { backend: 'claude-cli', binaryPath: '/bin/cat', model: 'opus' } })
    assert.ok(argv.includes('--resume') && argv.includes('bypassPermissions'))
    const generate = session => confine(fakeSandbox, argv, boundary, false, undefined, undefined, 'claude-cli', session)
    await assert.rejects(generate(undefined), /claude-session-unavailable/)
    await assert.rejects(generate('other'), /claude-session-unavailable/)
    const [, , profile] = await generate(id)
    return { profile, projects, project, owned, sibling, other, raw, dataDir }
  } finally { process.env.HOME = originalHome }
}

test('Claude yolo resume keeps the projects and host denies with one literal session exception', async t => {
  const { profile, projects, project, owned, sibling, other, dataDir } = await resumeProfile(t)
  const deny = profile.lastIndexOf(`(deny file-read-data (subpath ${JSON.stringify(projects)}))`)
  assert.ok(deny >= 0)
  assert.ok(profile.indexOf(`(allow file-read* file-read-data file-write* (literal ${JSON.stringify(owned)}))`) > deny)
  assert.ok(profile.includes(`(deny file-read-data (subpath ${JSON.stringify(dataDir)}))`))
  for (const path of [project, projects, sibling, other]) {
    assert.equal(profile.includes(`(allow file-read-data (subpath ${JSON.stringify(path)}))`), false)
  }
})

test('real Seatbelt permits owned Claude history and refuses other histories and original files', async t => {
  const { profile, owned, sibling, other, raw } = await resumeProfile(t)
  const read = file => execFileSync('/usr/bin/sandbox-exec', ['-p', profile, '--', '/bin/cat', file], { encoding: 'utf8', stdio: 'pipe' })
  assert.equal(read(owned), 'safe')
  for (const file of [sibling, other, raw]) assert.throws(() => read(file), /Operation not permitted|Permission denied/)
})
