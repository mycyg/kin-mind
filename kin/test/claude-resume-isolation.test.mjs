import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '..')
const tmp = realpathSync(mkdtempSync(join(root, '.test-claude-resume-')))
after(() => rmSync(tmp, { recursive: true, force: true }))
const outfile = join(tmp, 'isolation.mjs')
await build({ stdin: { resolveDir: join(root, 'src/steward'), contents: [
  "export { ClaudeAliasLedgerStore, createClaudePayloadReviewer, resolveDesensitizeRoute } from './claude-neutral.ts'",
  "export { prepareClaudeShadow, collectClaudeWorkspaceChanges } from './host-staging.ts'",
  "export { createOutputStore } from './outputs.ts'",
  "export { createOrchestrator } from './orchestrator.ts'",
  "export { HostProcessRunner, runSpecialist } from './backends.ts'",
  "export { SpecialistSessions } from './specialist-sessions.ts'",
].join('\n') }, platform: 'node', format: 'esm', bundle: true, packages: 'external', outfile })
const { ClaudeAliasLedgerStore, createClaudePayloadReviewer, resolveDesensitizeRoute, prepareClaudeShadow,
  collectClaudeWorkspaceChanges, createOutputStore, createOrchestrator, HostProcessRunner, runSpecialist, SpecialistSessions } = await import(outfile)
const mapping = { original: 'Example Entity', alias: 'Neutral Sample', category: 'custom-term', reversible: true }
const ledgerPath = dir => join(dir, 'swarm-state/claude-aliases/sample.json')
const outputPath = dir => join(dir, 'swarm-state/claude-sanitized/sample/run0.json')
const mode = file => statSync(file).mode & 0o777

test('scope eviction, restart and output overflow preserve mappings and private files', () => {
  const dir = mkdtempSync(join(tmp, 'ledger-'))
  const ledger = new ClaudeAliasLedgerStore(dir)
  ledger.record('sample', { rawText: '请用英文写报告', replacements: [mapping] })
  for (let i = 0; i < 67; i++) ledger.recordSanitizedOutput('sample', 'run' + i, 'safe' + i)
  for (let i = 0; i < 131; i++) ledger.record('scope-' + i, { rawText: 'hello' })
  assert.deepEqual(ledger.getExistingMappings('sample'), [mapping])
  const restarted = new ClaudeAliasLedgerStore(dir)
  assert.deepEqual(restarted.getExistingMappings('sample'), [mapping])
  assert.equal(restarted.getRestoreContext('sample').explicitEnglishOutput, true)
  assert.equal(restarted.getSanitizedOutput('sample', 'run0'), 'safe0')
  assert.equal(restarted.getSanitizedOutput('sample', 'run66'), 'safe66')
  for (const file of [ledgerPath(dir), outputPath(dir)]) {
    assert.equal(mode(file), 0o600)
    assert.equal(mode(resolve(file, '..')), 0o700)
  }
  assert.equal(mode(join(dir, 'swarm-state/claude-sanitized')), 0o700)
  assert.throws(() => restarted.record('../outside', { rawText: 'sample' }))
})

test('resume requires current ledger, native seat, generation, revision, shadow and non-revoked source', async () => {
  const dir = mkdtempSync(join(tmp, 'resume-'))
  const ledger = new ClaudeAliasLedgerStore(dir)
  const session = { dir, seat: 'seat', generation: 1, nativeId: 'session' }
  ledger.stage('sample', session.seat, new Map([['input', 'neutral']]), ['src'], 1)
  session.revision = ledger.bindSession('sample', session)
  ledger.recordSanitizedOutput('sample', 'run0', 'safe')
  const check = (extra = {}, erased = () => false) => ledger.requireSession('sample', { ...session, ...extra }, erased)
  assert.deepEqual(check(), { input: 'neutral' })
  for (const extra of [{ seat: 'other' }, { nativeId: 'other' }, { generation: 2 }, { revision: 9 }, { dir: tmp }])
    assert.throws(() => check(extra), /claude-session-unavailable/)
  assert.throws(() => check({}, id => id === 'src'), /claude-session-unavailable/)
  const path = ledgerPath(dir)
  const bytes = readFileSync(path)
  for (const invalid of ['{', '{}', JSON.stringify({ ...JSON.parse(bytes), version: 2 }), undefined]) {
    if (invalid) writeFileSync(path, invalid)
    else rmSync(path)
    assert.throws(() => check(), /claude-ledger-unavailable/)
    assert.equal(ledger.getSanitizedOutput('sample', 'run0'), undefined)
  }
  writeFileSync(path, bytes)
  const api = createOrchestrator({ config: { dataDir: dir }, ctx: { get() {} }, load: (key, d) => key === 'orchestrator.json' ? { externalWorkRoot: join(homedir(), 'synthetic-' + randomUUID()) } : d, log() {},
    model: { erased: new Set() } }, { synthetic: async () => assert.fail('unexpected dispatch') })
  ledger.stage('independent', 'seat', new Map(), ['other'], 1)
  ledger.recordSanitizedOutput('independent', 'run1', 'other output')
  await api.forgot(['src'])
  assert.equal(new ClaudeAliasLedgerStore(dir).getSanitizedOutput('independent', 'run1'), 'other output')
  assert.equal(existsSync(path), false)
  assert.equal(existsSync(outputPath(dir)), false)
  assert.throws(() => check())
})

test('cold Claude resume requires the persisted ledger and full Seatbelt even in yolo mode', async () => {
  const dataDir = mkdtempSync(join(tmp, 'state-')), workspaceRoot = mkdtempSync(join(tmp, 'shadow-'))
  const nativeId = randomUUID()
  const ledger = new ClaudeAliasLedgerStore(dataDir)
  ledger.stage('sample', 'seat', new Map(), ['src'], 1)
  const ledgerRevision = ledger.bindSession('sample', { seat: 'seat', generation: 1, nativeId, dir: workspaceRoot })
  new SpecialistSessions(dataDir).put({
    workId: 'sample', generation: 1, specialistId: 'seat', backend: 'claude-cli', nativeSessionId: nativeId,
    workspaceId: workspaceRoot, model: 'opus', binaryIdentity: '/bin/echo', runId: 'prior', sourceIds: ['src'], state: 'ready',
    claude: { ledgerScopeId: 'sample', ledgerRevision, shadowSlotId: 'seat', runtimeId: nativeId },
  })
  const attempts = []
  const restart = () => new HostProcessRunner(dataDir, {
    describe: async () => ({ runner: 'seatbelt', enforcement: 'full' }),
    async confine(argv) {
      attempts.push(argv)
      return { enforcement: 'none', argv: ['/usr/bin/sandbox-exec', '-p', '(version 1) (deny file-write*)', '--', ...argv] }
    },
  })
  const restore = (host, erased = () => false) => host.restoreClaudeSession(nativeId, 'sample', 1, 'seat', workspaceRoot, erased)
  const resume = host => runSpecialist({ host }, {
    workId: 'sample', generation: 1, runId: 'next', resume: nativeId, approvedMode: 'yolo',
    profile: { id: 'seat', backend: 'claude-cli', model: 'opus', binaryPath: '/bin/echo', enabled: true, approvalMode: 'yolo' },
    boundary: { dataDir, workspaceRoot, network: true, allowExternalEffects: true, readableRoots: [workspaceRoot], writableRoots: [] },
    signal: new AbortController().signal, write: false, ephemeral: false, prompt: 'inspect',
  })
  const valid = restart()
  restore(valid)
  await assert.rejects(resume(valid), /worktree-slot-sandbox-required/)
  assert.equal(attempts.length, 1)
  assert.ok(attempts[0].includes('bypassPermissions'))
  assert.deepEqual(attempts[0].slice(-2), ['--resume', nativeId])
  assert.throws(() => restore(restart(), id => id === 'src'), /claude-session-unavailable/)
  const path = ledgerPath(dataDir)
  const original = JSON.parse(readFileSync(path, 'utf8'))
  for (const invalid of ['{', JSON.stringify({ ...original, workId: 'another' }), undefined]) {
    if (invalid) writeFileSync(path, invalid)
    else rmSync(path)
    const host = restart()
    assert.throws(() => restore(host), /claude-ledger-unavailable/)
    await assert.rejects(resume(host), /claude-session-unavailable/)
  }
  assert.equal(attempts.length, 1)
})

test('sanitized pagination never reads restored content and rejects missing or revoked copies', () => {
  const dir = mkdtempSync(join(tmp, 'output-'))
  const ledger = new ClaudeAliasLedgerStore(dir)
  const scope = { workId: 'sample', generation: 1 }
  const store = createOutputStore(join(dir, 'outputs'))
  const args = { scope, runId: 'run0' }
  store.writeRunOutput({ ...args, text: 'restored private text', sourceIds: ['src'] })
  const read = offset => store.readSanitizedOutput({ ...args, offset }, () => ledger.getSanitizedOutput('sample', 'run0'))
  assert.throws(() => read(0), /sanitized-output-unavailable/)
  ledger.recordSanitizedOutput('sample', 'run0', '🌱'.repeat(4000) + 'tail')
  assert.equal(read(0).nextOffset, 4000)
  assert.equal(read(4000).text, 'tail')
  rmSync(outputPath(dir))
  assert.throws(() => read(0), /sanitized-output-unavailable/)
  assert.equal(store.readRunOutput(args).text, 'restored private text')
  ledger.recordSanitizedOutput('sample', 'run0', 'safe')
  store.purgeBySources(['src'])
  assert.throws(() => read(0), /sanitized-output-unavailable/)
})

test('incremental sync keeps unpublished drafts, prunes withdrawn inputs and does not republish drafts', () => {
  const dir = mkdtempSync(join(tmp, 'shadow-'))
  mkdirSync(join(dir, 'notes'))
  writeFileSync(join(dir, 'notes/draft'), 'in progress')
  writeFileSync(join(dir, 'old'), 'withdrawn')
  const beforeSnapshot = prepareClaudeShadow(dir, [], { input: 'old' })
  assert.equal(readFileSync(join(dir, 'notes/draft'), 'utf8'), 'in progress')
  assert.equal(existsSync(join(dir, 'old')), false)
  assert.deepEqual(collectClaudeWorkspaceChanges({ shadowDir: dir, beforeSnapshot, shadowToOrig: new Map() }),
    { changed: [], deleted: [], skipped: [], incomplete: false })
})

test('untrusted fallback routes never receive raw material, even after Flash fails', async () => {
  const routes = [{ provider: 'third-party', model: 'deepseek-flash' }]
  const calls = []
  const host = { model: { routes: () => routes, stream() { calls.push('kin') } },
    ctx: { llm: { stream({ provider }) { calls.push(provider); throw Error('offline') } } } }
  assert.throws(() => resolveDesensitizeRoute(host, { claudeDesensitizeModel: 'kin/task' }))
  const reviewer = createClaudePayloadReviewer({ host, getConfig: () => ({}) })
  assert.equal((await reviewer.review({ kind: 'prompt', text: 'sample' })).allowed, false)
  assert.deepEqual(calls, [])
  routes.push({ provider: 'deepseek-official', model: 'deepseek-flash' })
  assert.equal((await reviewer.review({ kind: 'prompt', text: 'new sample' })).allowed, false)
  assert.ok(calls.length && calls.every(p => p === 'deepseek-official'))
})

test('new material reuses persisted aliases and cannot silently change the previous mapping', async () => {
  const dir = mkdtempSync(join(tmp, 'material-'))
  new ClaudeAliasLedgerStore(dir).record('sample', { replacements: [mapping] })
  const next = { ...mapping, original: 'New Entity', alias: 'Second Sample' }
  const reviewer = createClaudePayloadReviewer({
    ledger: new ClaudeAliasLedgerStore(dir), host: {}, getConfig: () => ({ claudeSensitiveTerms: [next.original] }),
    customReview: async ({ existingMappings, text }) => {
      assert.deepEqual(existingMappings[0], mapping)
      if (text === 'conflict') return { allowed: true, text: 'Another Sample', replacements: [{ ...mapping, alias: 'Another Sample' }] }
      if (text === 'leak') return { allowed: true, text: mapping.original }
      return { allowed: true, text: text.replace(mapping.original, existingMappings[0].alias).replace(next.original, next.alias),
        replacements: [mapping, next] }
    },
  })
  const review = text => reviewer.review({ kind: 'material', scopeId: 'sample', text })
  const safe = await review('对比 Example Entity 和 New Entity')
  assert.equal(safe.allowed, true)
  assert.equal(safe.text, '对比 Neutral Sample 和 Second Sample')
  assert.equal((await review('leak')).allowed, false)
  await assert.rejects(review('conflict'), /claude-alias-conflict/)
  assert.deepEqual(new ClaudeAliasLedgerStore(dir).getExistingMappings('sample'), [mapping, next])
})
