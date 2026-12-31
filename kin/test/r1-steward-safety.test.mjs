import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '..')
const tmp = realpathSync(mkdtempSync(join(root, '.test-r1-')))
after(() => rmSync(tmp, { recursive: true, force: true }))
const outfile = join(tmp, 'safety.mjs')
await build({ stdin: { resolveDir: join(root, 'src/steward'), contents: `
  export { collectClaudeWorkspaceChanges } from './host-staging.ts'
  export { HostProcessRunner, readActiveProcsStrict, runSpecialist } from './backends.ts'
` }, platform: 'node', format: 'esm', bundle: true, packages: 'external', outfile })
const { collectClaudeWorkspaceChanges, HostProcessRunner, readActiveProcsStrict, runSpecialist } = await import(outfile)
const directory = () => mkdtempSync(join(tmp, 'workspace-'))
const scan = shadowDir => collectClaudeWorkspaceChanges({ shadowDir, beforeSnapshot: new Map([
  ['large', 'prior'], ['linked', 'prior'], ['removed', 'prior'],
]), shadowToOrig: new Map([['large', 'original']]) })

test('oversize and hard-linked files remain distinct from a real deletion', () => {
  const dir = directory()
  writeFileSync(join(dir, 'large'), '')
  truncateSync(join(dir, 'large'), 26 * 1024 * 1024)
  writeFileSync(join(dir, 'linked'), 'data')
  linkSync(join(dir, 'linked'), join(tmp, 'second'))
  const diff = scan(dir)
  assert.equal(diff.incomplete, false)
  assert.deepEqual(diff.skipped, [
    { shadowRelPath: 'large', origRelPath: 'original', reason: 'too-large' },
    { shadowRelPath: 'linked', origRelPath: 'linked', reason: 'unsafe' },
  ])
  assert.deepEqual(diff.deleted, [{ shadowRelPath: 'removed', origRelPath: 'removed' }])
  const renamed = collectClaudeWorkspaceChanges({ shadowDir: dir, beforeSnapshot: new Map([['LARGE', 'prior']]),
    shadowToOrig: new Map([['LARGE', 'original']]) })
  assert.deepEqual(renamed.deleted, [])
})

test('missing root and unsafe subtree cannot produce deletes', () => {
  const dir = directory()
  symlinkSync(directory(), join(dir, 'linked'))
  for (const path of [dir, join(dir, 'linked'), join(dir, 'absent')]) {
    const diff = scan(path)
    assert.equal(diff.incomplete, true)
    assert.equal(diff.skipped.length, 1)
    assert.deepEqual(diff.deleted, [])
  }
})

test('one unverified process stays isolated while other records recover', async () => {
  const data = directory(), blocked = directory(), free = directory()
  const runner = new HostProcessRunner(data)
  const state = join(data, 'swarm-state')
  mkdirSync(state, { recursive: true })
  const empty = { workId: 'work', pid: null, pgid: null, startTime: null }
  writeFileSync(join(state, 'active-procs.json'), JSON.stringify([
    { ...empty, workspaceRoot: blocked, state: 'recovery-conflict', runId: 'blocked' },
    { ...empty, workspaceRoot: free, state: 'starting', runId: 'free' },
  ]))
  await runner.recover()
  assert.deepEqual(readActiveProcsStrict(data).map(p => [p.runId, p.state]), [['blocked', 'recovery-conflict']])
  assert.throws(() => runner.assertIdle(blocked), /writer-active/)
  runner.assertIdle(free)
})

test('permission details preserve relative paths without tool payloads or credentials', async () => {
  const workspaceRoot = directory()
  for (const [backend, stdout, stderr] of [
    ['claude-cli', JSON.stringify({ type: 'result', permission_denials: [
      { tool_name: 'Edit', tool_input: { file_path: join(workspaceRoot, 'plan.md'), content: 'excluded' } },
    ] }), ''],
    ['codex-cli', '', 'EACCES: open plan.md token=excluded123'],
  ]) {
    const result = await runSpecialist({ synthetic: async () => ({ health: 'permission-denied', stdout, stderr, code: 1 }) },
      { signal: new AbortController().signal, profile: { enabled: true, backend }, boundary: { workspaceRoot } })
    assert.match(result.deniedDetail, /plan\.md/)
    assert.doesNotMatch(result.deniedDetail, /excluded/)
  }
})
