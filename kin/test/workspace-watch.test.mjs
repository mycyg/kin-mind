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

before(async () => {
  await build({
    entryPoints: [join(kinRoot, 'src/steward/workspace-watch.ts')],
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    packages: 'external',
  })
  watchMod = await import(pathToFileURL(join(outDir, 'workspace-watch.js')).href)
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

  it('returns null when workspace watch is disabled or has no roots', () => {
    assert.equal(watchMod.scanWorkspaceActivity({ enabled: false, roots: [tempRoot], windowHours: 48 }), null)
    assert.equal(watchMod.scanWorkspaceActivity({ enabled: true, roots: [], windowHours: 48 }), null)
  })

  it('disables redundant dsh-tool-schedule plugin in preset-kin so Kin uses its own unified calendar tools', () => {
    const patch = readFileSync(join(kinRoot, 'cordis.patch.yml'), 'utf8')
    assert.ok(!patch.includes('@deepseek-ai/dsh-tool-schedule'), 'preset-kin should rely on Kin calendar tools instead of dsh-tool-schedule')
  })
})
