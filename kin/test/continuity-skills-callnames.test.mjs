import fs from 'node:fs'
import { EventEmitter } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it, before, after } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const __dirname = dirname(fileURLToPath(import.meta.url))
const kinRoot = resolve(__dirname, '..')

describe('Kin continuity, skills, bash-scoped helpers, callnames & heartbeat debounce', () => {
  let outDir
  let skillsMod
  let helpersMod
  let peopleMod
  let heartbeatMod
  let watchMod

  before(async () => {
    outDir = mkdtempSync(join(kinRoot, '.test-continuity-'))
    await build({
      entryPoints: [
        join(kinRoot, 'src/steward/skills.ts'),
        join(kinRoot, 'src/steward/helpers.ts'),
        join(kinRoot, 'src/steward/workspace-watch.ts'),
        join(kinRoot, 'src/contact/people.ts'),
        join(kinRoot, 'src/heartbeat.ts'),
      ],
      outdir: outDir,
      bundle: true,
      format: 'esm',
      platform: 'node',
      packages: 'external',
    })
    skillsMod = await import(pathToFileURL(join(outDir, 'steward/skills.js')).href)
    helpersMod = await import(pathToFileURL(join(outDir, 'steward/helpers.js')).href)
    watchMod = await import(pathToFileURL(join(outDir, 'steward/workspace-watch.js')).href)
    peopleMod = await import(pathToFileURL(join(outDir, 'contact/people.js')).href)
    heartbeatMod = await import(pathToFileURL(join(outDir, 'heartbeat.js')).href)
  })

  after(() => {
    rmSync(outDir, { recursive: true, force: true })
  })

  it('watcher error closes the broken watcher and reports the failure', t => {
    const watcher = new EventEmitter()
    watcher.close = t.mock.fn()
    const watch = t.mock.method(fs, 'watch', () => watcher)
    syncBuiltinESMExports()
    t.after(() => { watch.mock.restore(); syncBuiltinESMExports() })
    let factory
    const logs = []
    skillsMod.skills({
      config: { dataDir: outDir }, log: line => logs.push(line), route() {},
      ctx: { inject: (_, fn) => fn({ skills: { registerProvider: f => { factory = f } } }), effect() {} },
    })
    const ac = new AbortController()
    factory({ signal: ac.signal, invalidate() {} })
    watcher.emit('error', Error('synthetic failure'))
    ac.abort()
    assert.equal(watcher.close.mock.callCount(), 1)
    assert.match(logs.join(' '), /synthetic failure/)
  })

  it('skills.ts discovers SKILL.md bundles, registers globally on ctx.skills, and exposes delete route', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'kin-skills-test-'))
    try {
      const skillFolder = join(dataDir, 'KIN', 'skills', 'deck-review')
      mkdirSync(skillFolder, { recursive: true })
      writeFileSync(
        join(skillFolder, 'SKILL.md'),
        '---\nname: deck-review\ndescription: Review slide decks cleanly\n---\n# Steps\n1. Check structure.\n',
      )

      let providerFactory
      const routes = new Map()
      const fakeHost = {
        config: { dataDir },
        ctx: {
          inject(_deps, fn) {
            fn({
              skills: {
                registerProvider(factory) {
                  providerFactory = factory
                  return () => {}
                },
              },
            })
          },
          effect() {},
        },
        route(path, handlers) { routes.set(path, handlers) },
        body: async (req) => req.body,
      }

      const lib = skillsMod.skills(fakeHost)
      assert.equal(lib.list().length, 1)
      assert.equal(lib.list()[0].name, 'deck-review')
      assert.ok(lib.guide().includes('deck-review'))

      assert.ok(providerFactory, 'provider should register globally on ctx.skills')
      const ac = new AbortController()
      const provider = providerFactory({ signal: ac.signal, invalidate: () => {} })
      const listed = await provider.list()
      assert.equal(listed.length, 1)
      assert.equal(listed[0].name, 'deck-review')
      assert.equal(listed[0].rank, 300)
      const loaded = await provider.get(listed[0])
      assert.ok(loaded.content.includes('Check structure.'))

      const getRes = await routes.get('/api/kin/skills').GET()
      assert.equal(getRes.skills.length, 1)
      await routes.get('/api/kin/skills/delete').POST({ body: { name: 'deck-review' } })
      assert.equal(lib.list().length, 0)
      ac.abort()
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })

  it('helpers.ts allows bash + skill + read-only owner files + own-workspace/skills writes and emits bash FileRead receipts', async () => {
    const base = mkdtempSync(join(tmpdir(), 'kin-helper-bash-'))
    const dataDir = join(base, 'data')
    const ownerRoot = join(base, 'owner-desktop')
    const ownCwd = join(dataDir, 'KIN', 'creations', 'p1', 's1')
    const skillsDir = join(dataDir, 'KIN', 'skills')
    mkdirSync(ownerRoot, { recursive: true })
    mkdirSync(ownCwd, { recursive: true })
    mkdirSync(skillsDir, { recursive: true })
    const deckFile = join(ownerRoot, 'proposal.pptx')
    writeFileSync(deckFile, 'synthetic-pptx-bytes')

    let preExecHook
    let resultHook
    let resolveRun
    const fakeHost = {
      config: { dataDir },
      conversation: async () => ({ sessionId: 'own-sess' }),
      ctx: {
        on(event, fn) {
          if (event === 'tools/pre-execute') preExecHook = fn
          if (event === 'tools/result') resultHook = fn
        },
        get(key) {
          if (key === 'sessionController') return { resolveAgent: async () => ({ agent: { session: { id: 'own-sess', header: {} } } }) }
          if (key === 'subagents') {
            return {
              startActivation: async req => {
                assert.equal(req.agentPreset, 'kin-crew')
                return {
                  childId: 'child-bash',
                  dispose: async () => {},
                  result: new Promise((r) => { resolveRun = r }),
                }
              },
            }
          }
          if (key === 'agents') return new Map()
          return undefined
        },
      },
    }

    try {
      const runHelper = helpersMod.helpers(fakeHost, () => {})
      const promise = runHelper({
        label: 'work-review', prompt: 'review', cwd: ownCwd, timeoutMs: 5000,
        signal: new AbortController().signal,
        artifactBounds: { min: 1, max: 2 }, readOnlyRoots: [ownerRoot], writableDirs: [ownCwd, skillsDir], allowBash: true,
      })
      await new Promise((r) => setImmediate(r))
      const agent = { session: { id: 'child-bash', header: { parentSession: 'own-sess' } } }

      // Read owner root OK; write to owner root DENIED; write to ownCwd & skillsDir OK
      assert.equal((await preExecHook({ name: 'read', arguments: { file_path: deckFile }, agent }, async () => ({ kind: 'allow' }))).kind, 'allow')
      assert.equal((await preExecHook({ name: 'write', arguments: { file_path: join(ownerRoot, 'overwrite.md') }, agent }, async () => ({ kind: 'allow' }))).kind, 'deny')
      assert.equal((await preExecHook({ name: 'write', arguments: { file_path: join(ownCwd, 'review.md') }, agent }, async () => ({ kind: 'allow' }))).kind, 'allow')
      assert.equal((await preExecHook({ name: 'write', arguments: { file_path: 'relative-draft.md' }, agent }, async () => ({ kind: 'allow' }))).kind, 'allow')
      assert.equal((await preExecHook({ name: 'write', arguments: { file_path: join(skillsDir, 'my-skill', 'SKILL.md') }, agent }, async () => ({ kind: 'allow' }))).kind, 'allow')
      assert.equal((await preExecHook({ name: 'write', arguments: { file_path: join(dataDir, 'models.json') }, agent }, async () => ({ kind: 'allow' }))).kind, 'deny')

      assert.equal((await preExecHook({ name: 'structured_output', arguments: { artifacts: [] }, agent }, async () => ({ kind: 'allow' }))).reason, 'invalid-artifact-count')
      // Safe bash + skill + structured_output + DSH 0.3.0 helper tools allowed; protected DB / destructive rm on owner root denied
      assert.equal((await preExecHook({ name: 'structured_output', arguments: { summary: 'ok', artifacts: ['review.md'], verification: [], remaining: [] }, agent }, async () => ({ kind: 'allow' }))).kind, 'allow')
      assert.equal((await preExecHook({ name: 'todo_write', arguments: { todos: [] }, agent }, async () => ({ kind: 'allow' }))).kind, 'allow')
      assert.equal((await preExecHook({ name: 'skill', arguments: { name: 'office' }, agent }, async () => ({ kind: 'allow' }))).kind, 'allow')
      assert.equal((await preExecHook({ name: 'bash', arguments: { command: `python3 inspect.py "${deckFile}"` }, agent }, async () => ({ kind: 'allow' }))).kind, 'allow')
      assert.equal((await preExecHook({ name: 'bash', arguments: { command: `rm -rf "${ownerRoot}"` }, agent }, async () => ({ kind: 'allow' }))).kind, 'deny')
      assert.equal((await preExecHook({ name: 'bash', arguments: { command: `cat "${join(dataDir, 'db', 'memory.sqlite3')}"` }, agent }, async () => ({ kind: 'allow' }))).kind, 'deny')

      // Successful bash inspection of whitelisted file records FileRead receipt for source_ledger
      resultHook(
        { callId: 'call-bash-1', name: 'bash', arguments: { command: `python3 inspect.py "${deckFile}"` }, agent },
        { isError: false, content: [{ type: 'text', text: 'Slide 1: Synthetic Outline' }] },
      )
      resolveRun({ stopReason: 'completed', output: [] })
      const run = await promise
      assert.equal(run.fileReads.length, 1)
      assert.equal(run.fileReads[0].tool, 'bash')
      assert.ok(run.fileReads[0].path.endsWith('proposal.pptx'))
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('people.ts supports compact nicknames, context-specific calledAs, ownerAliasesOf, and mutateCallnames', () => {
    const dir = peopleMod.revise({
      people: [
        { id: 'person:person_a', name: 'OwnerA', proactive: true, accounts: {} },
        { id: 'person:friend_b', name: 'FriendB', proactive: true, accounts: {} },
      ],
      groups: [],
    })
    // Empty nicknames/calledAs keeps roster format identical
    assert.ok(!peopleMod.rosterOf(dir).includes('外号'))

    const r1 = peopleMod.mutateCallnames(dir, { person: 'OwnerA', action: 'add_nickname', value: 'BossA' })
    const r2 = peopleMod.mutateCallnames(r1.people, { person: 'OwnerA', action: 'set_called_as', in_front_of: 'FriendB', value: 'PartnerA' })
    const r3 = peopleMod.mutateCallnames(r2.people, { person: 'FriendB', action: 'add_nickname', value: 'BuddyB' })

    assert.deepEqual(peopleMod.ownerAliasesOf(r3.people), ['OwnerA', 'BossA'])
    assert.deepEqual(peopleMod.peopleAliasesOf(r3.people), {
      'person:person_a': ['OwnerA', 'BossA', 'PartnerA'],
      'person:friend_b': ['FriendB', 'BuddyB'],
    })
    const roster = peopleMod.rosterOf(r3.people)
    assert.ok(roster.includes('外号/称号：BossA'))
    assert.ok(roster.includes('在FriendB面前叫「PartnerA」'))
    assert.ok(roster.includes('外号/称号：BuddyB'))
    assert.ok(roster.length < 400)

    const r4 = peopleMod.mutateCallnames(r3.people, { person: 'BossA', action: 'remove_nickname', value: 'BossA' })
    assert.deepEqual(peopleMod.ownerAliasesOf(r4.people), ['OwnerA'])
  })

  it('heartbeat.ts clamps configurable debounce seconds and workspace-watch scans msg/attach docs', () => {
    const hb = new heartbeatMod.Heartbeat({}, () => false, () => {}, 1)
    assert.equal(hb.getDebounceSeconds(), 20)
    hb.setDebounceSeconds(180)
    assert.equal(hb.getDebounceSeconds(), 180)
    hb.setDebounceSeconds(9999)
    assert.equal(hb.getDebounceSeconds(), 600)
    hb.setDebounceSeconds(2)
    assert.equal(hb.getDebounceSeconds(), 10)

    const tmpRoot = mkdtempSync(join(tmpdir(), 'kin-watch-attach-'))
    try {
      mkdirSync(join(tmpRoot, 'msg', 'attach'), { recursive: true })
      mkdirSync(join(tmpRoot, 'db_storage'), { recursive: true })
      writeFileSync(join(tmpRoot, 'msg', 'attach', 'brief.pdf'), 'pdf-bytes')
      writeFileSync(join(tmpRoot, 'db_storage', 'secret.db'), 'db-bytes')
      const act = watchMod.scanWorkspaceActivity({ enabled: true, roots: [tmpRoot], windowHours: 48 })
      assert.ok(act.recent_files.some((f) => f.rel.endsWith('brief.pdf')))
      assert.ok(!act.recent_files.some((f) => f.rel.includes('db_storage')))
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
