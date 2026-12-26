import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
  const { boundary, dataDir } = makeBoundary(t)
  const home = realpathSync(homedir())
  const claudeDir = join(home, '.claude')
  const keychainsDir = join(home, 'Library/Keychains')

  for (const write of [false, true]) {
    const confined = await confine(fakeSandbox, ['/bin/echo', '--print'], boundary, write, undefined, undefined, 'claude-cli')
    const profile = confined[2]

    // Tightly scoped OAuth lock/credential + login keychain write prefixes are granted.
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

  // Empirical macOS sandbox-exec verification on a synthetic temp directory mirroring our scoped rules.
  if (process.platform === 'darwin') {
    const probe = realpathSync(mkdtempSync(join(tmpdir(), 'kin-sbpl-oauth-')))
    t.after(() => rmSync(probe, { recursive: true, force: true }))
    const profile = [
      '(version 1) (allow default) (deny file-write*) (allow file-write* (literal "/dev/null"))',
      `(allow file-write* (prefix ${JSON.stringify(join(probe, '.oauth_refresh.lock'))}) (prefix ${JSON.stringify(join(probe, '.credentials.json'))}) (prefix ${JSON.stringify(join(probe, 'login.keychain'))}))`,
    ].join(' ')
    execFileSync('/usr/bin/sandbox-exec', [
      '-p', profile, '--', '/bin/sh', '-c',
      `mkdir ${JSON.stringify(join(probe, '.oauth_refresh.lock'))} && echo 1 > ${JSON.stringify(join(probe, '.oauth_refresh.lock.owner.tmp.1'))} && echo ok > ${JSON.stringify(join(probe, '.credentials.json.tmp'))}`,
    ])
    for (const forbidden of ['settings.json', 'history.jsonl', 'metadata.keychain-db', '.claude.json']) {
      assert.throws(() => execFileSync('/usr/bin/sandbox-exec', [
        '-p', profile, '--', '/bin/sh', '-c', `echo x > ${JSON.stringify(join(probe, forbidden))}`,
      ], { stdio: 'pipe' }))
    }
  }
})

test('agy-cli cliArguments uses --mode auto for non-yolo writes (without dangerously-skip-permissions) and --mode plan for read-only', t => {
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
      '--disable-slash-commands', '--mode', 'plan', '--print=check',
    ])
    assert.equal(readArgs.includes('--dangerously-skip-permissions'), false)
  }

  const yoloArgs = cliArguments({ ...base, write: true, approvedMode: 'yolo', profile: makeProfile('yolo') })
  assert.deepEqual(yoloArgs, [
    'agy', '--model', 'gemini-4-neon-xhigh', '--output-format', 'stream-json',
    '--disable-slash-commands', '--dangerously-skip-permissions', '--mode', 'auto', '--print=check',
  ])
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
