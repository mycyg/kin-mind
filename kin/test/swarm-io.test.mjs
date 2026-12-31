import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-io-')))
after(() => rmSync(tmp, { recursive: true, force: true }))
const outfile = join(tmp, 'io.mjs')
await build({ stdin: { resolveDir: resolve(import.meta.dirname, '../src'), loader: 'ts', contents: [
  './steward/outputs', './steward/room', './steward/host-staging', './sensitive-refs',
].map(m => "export * from '" + m + ".ts'").join('\n') }, outfile, platform: 'node', format: 'esm', bundle: true })
const io = await import(pathToFileURL(outfile).href)
const scope = { workId: 'work', generation: 1 }
const actor = runId => ({ runId, specialistId: runId, purpose: 'ordinary', generation: 1 })
const read = path => readFileSync(path, 'utf8')
const mkdir = path => { mkdirSync(path, { recursive: true }); return path }
const body = '甲'.repeat(3999) + '🌔' + '🧑🏽‍🚀'.repeat(1000) + 'e\u0301尾'
const prefix = '甲'.repeat(3999) + '🌔'
const batch = (batchId = 'round') => ({ ...scope, batchId, seats: [
  { seatIndex: 2, runId: 'c', specialistId: 'third', status: 'ok', text: 'independent', sourceIds: ['C'] },
  { seatIndex: 1, runId: 'b', specialistId: 'second', status: 'timeout', text: 'private failure' },
  { seatIndex: 0, runId: 'a', specialistId: 'first', status: 'ok', text: body, sourceIds: ['A'] },
] })

function fixture() {
  const dir = mkdtempSync(join(tmp, 'case-'))
  const budget = new io.WorkBudget(join(dir, 'room'), { workTotalBudgetSec: 600, maxBackendLaunchesPerWork: 20,
    maxRelayDepth: 5, roomRelayLimit: 10 })
  const openRoom = () => new io.WorkRoom(budget, () => 1, () => 1)
  const room = openRoom()
  const outputs = join(dir, 'outputs')
  const open = options => io.createOutputStore(outputs, { roomEvents: id => id === scope.workId ? room.watch() : undefined, ...options })
  return { dir, room, openRoom, open, outputs, store: open() }
}

function pages(store, runId, expected = body) {
  const get = offset => store.readRunOutput({ scope, runId, offset })
  let page = get()
  assert.equal(page.offset, 0)
  assert.equal(Array.from(page.text).length, 4000)
  assert.equal(page.text, prefix)
  assert.equal(page.codePoints, Array.from(expected).length)
  let text = page.text
  while ('nextOffset' in page) {
    assert.equal(page.nextOffset, page.offset + 4000)
    page = get(page.nextOffset)
    assert.ok(Array.from(page.text).length <= 4000)
    text += page.text
  }
  assert.equal(text, expected)
  assert.deepEqual(get(page.codePoints), { runId, offset: page.codePoints, codePoints: page.codePoints, text: '' })
  for (const bad of [-1, 0.5, NaN, Infinity, null, '1', page.codePoints + 1, 2 ** 53])
    assert.throws(() => get(bad), /offset/)
}

test('prefix and pages count code points, including an exact boundary and split UTF-8/UTF-16', async () => {
  const { store, open } = fixture()
  assert.equal(io.OUTPUT_PAGE_CODE_POINTS, 4000)
  assert.deepEqual(io.projectOutputPrefix(body, 'long'), { runId: 'long', summary: prefix, codePoints: 8003, truncated: true })
  assert.deepEqual(store.writeRunOutput({ scope, runId: 'exact', text: prefix }),
    { runId: 'exact', summary: prefix, codePoints: 4000, truncated: false })
  pages(store, 'exact', prefix)
  const bytes = Buffer.from(body)
  const i = Buffer.byteLength('甲'.repeat(3999))
  for (const [runId, chunks] of [
    ['bytes', [bytes.subarray(0, i + 1), bytes.subarray(i + 1, i + 2), bytes.subarray(i + 2)]],
    ['strings', [body.slice(0, 4000), body.slice(4000, 4002), body.slice(4002)]],
  ]) {
    const result = await store.writeRunStream({ scope, runId }, chunks)
    assert.deepEqual(result, io.projectOutputPrefix(body, runId))
    pages(open(), runId)
  }
  await store.writeRunStream({ scope, runId: 'eof' }, [Uint8Array.of(0xe2, 0x82)])
  assert.equal(store.readRunOutput({ scope, runId: 'eof' }).text, '\uFFFD')
})

test('binding checks, request isolation and precise run, generation and work cleanup', () => {
  const { store, open } = fixture()
  const next = { ...scope, generation: 2 }, other = { workId: 'other', generation: 1 }
  const opinion = { requestId: 'review', sessionId: 'surface' }
  for (const [runId, owner] of [['old', scope], ['new', next], ['other', other], ['opinion', opinion]]) {
    store.writeRunOutput({ scope: owner, runId, text: 'same', sourceIds: [runId] })
  }
  const get = (runId, scope) => store.readRunOutput({ runId, scope }).text
  for (const wrong of [next, other, opinion]) assert.throws(() => get('old', wrong), /unavailable/)
  for (const wrong of [scope, { ...opinion, requestId: 'other' }, { ...opinion, sessionId: 'other' }])
    assert.throws(() => get('opinion', wrong), /unavailable/)
  const bound = open({ assertCurrent(s) { if (s.generation !== 2) throw Error('stale-generation') } })
  assert.throws(() => bound.readRunOutput({ runId: 'old', scope }), /stale-generation/)
  assert.deepEqual(store.purgeGeneration('work', 1), ['old'])
  assert.throws(() => get('old', scope), /unavailable/)
  assert.equal(get('new', next), 'same')
  assert.deepEqual(store.purgeWork('work'), ['new'])
  assert.equal(get('opinion', opinion), 'same')
  assert.deepEqual(store.removeRun('opinion'), ['opinion'])
  assert.throws(() => get('opinion', opinion), /unavailable/)
  assert.equal(get('other', other), 'same')
  assert.deepEqual(open().trackedSources(), ['other'])
})

test('revocation during a stream prevents late publication and leaves independent scopes intact', async () => {
  const { store, outputs, open } = fixture()
  const next = { ...scope, generation: 2 }
  store.writeRunOutput({ scope: next, runId: 'shared', text: 'new', sourceIds: ['other'] })
  async function* chunks() {
    yield 'first'
    store.purgeBySources(['invalid'])
    yield 'last'
  }
  await assert.rejects(store.writeRunStream({ scope, runId: 'shared', sourceIds: ['invalid'] }, chunks()), /withdrawn/)
  assert.equal(readdirSync(outputs).length, 1)
  assert.throws(() => open().readRunOutput({ scope, runId: 'shared' }), /unavailable/)
  store.writeRunOutput({ scope, runId: 'shared', text: 'old' })
  store.rebuildIndex()
  assert.equal(store.readRunOutput({ scope, runId: 'shared' }).text, 'old')
  assert.deepEqual(store.removeRun('shared', scope), ['shared'])
  assert.equal(open().readRunOutput({ scope: next, runId: 'shared' }).text, 'new')
})

test('startup checks ordinary room results without treating older speech as stored output', () => {
  const { open, room } = fixture()
  room.speak(actor('legacy'), 'old room speech')
  room.speak(actor('expected'), 'prefix only')
  const store = open({ expectsOutput: (_workId, e) => e.runId === 'expected' })
  assert.deepEqual(store.recover(['work']).problems, ['missing-output-manifest:expected'])
  assert.throws(() => store.readRunOutput({ scope, runId: 'expected' }), /unavailable/)
})

test('managed references are resolved before projection and withdrawn with the original and the summary', () => {
  const { dir, outputs, open, room } = fixture()
  const refs = new io.SensitiveRefStore(dir)
  const ref = refs.put(body, ['sensitive'])
  const store = open({ refs, protectSummary: (text, sources) => refs.put(text, sources) })
  assert.throws(() => io.projectOutputPrefix(ref, 'a'), /reference-unavailable/)
  assert.equal(io.projectOutputPrefix(ref, 'a', id => refs.get(id)).summary, prefix)
  const request = batch()
  request.seats[2].resultRef = ref
  const rows = store.stageBatch(request)
  assert.notEqual(rows[0].message, ref)
  assert.equal(refs.get(rows[0].message).text, prefix)
  room.appendBatch(rows, () => {})
  pages(store, 'a')
  assert.ok(!read(join(room.budget.dir, 'room.jsonl')).includes(prefix))
  const root = join(outputs, readdirSync(outputs)[0])
  assert.deepEqual(readdirSync(root).sort(), ['2.txt', 'manifest.json'])
  assert.ok(!read(join(root, 'manifest.json')).includes(prefix))
  assert.deepEqual(store.purgeBySources(['sensitive']), ['a'])
  assert.equal(refs.get(ref), null)
  assert.equal(refs.get(rows[0].message), null)
  assert.throws(() => open({ refs }).readRunOutput({ scope, runId: 'a', offset: 4000 }), /unavailable/)
  assert.equal(store.readRunOutput({ scope, runId: 'c' }).text, 'independent')
})

test('room rename alone reveals a complete batch, including on a previously opened reader', () => {
  const { room, store, open, outputs } = fixture()
  const reader = open()
  const rows = store.stageBatch(batch())
  const root = join(outputs, readdirSync(outputs)[0])
  const manifest = JSON.parse(read(join(root, 'manifest.json')))
  assert.deepEqual(manifest.scope, scope)
  assert.equal(manifest.batchId, 'round')
  assert.deepEqual(manifest.seats.map(s => [s.seatIndex, s.status, s.codePoints, s.file, s.sourceIds]),
    [[0, 'ok', 8003, '0.txt', ['A']], [1, 'timeout', 0, undefined, []], [2, 'ok', 11, '2.txt', ['C']]])
  assert.equal(read(join(root, '0.txt')), body)
  for (const runId of ['a', 'b', 'c']) assert.throws(() => store.readRunOutput({ scope, runId }))
  let validated = 0
  const posted = room.appendBatch(rows, () => {
    validated++
    assert.ok(readdirSync(room.budget.dir).some(f => f.endsWith('.tmp')))
    assert.deepEqual(room.watch(), [])
    assert.throws(() => reader.readRunOutput({ scope, runId: 'a' }), /not-revealed/)
  })
  assert.equal(validated, 1)
  assert.deepEqual(posted.map(e => e.kind), ['speech', 'status', 'speech'])
  assert.equal(posted[0].message, prefix)
  assert.equal(posted[1].message, '本席未提交答卷')
  assert.throws(() => room.appendBatch(rows, () => {}), /already-published/)
  pages(reader, 'a')
  const restarted = open()
  assert.deepEqual(restarted.recover(['work']), { problems: [], removed: 0 })
  pages(restarted, 'a')
  assert.throws(() => restarted.readRunOutput({ scope, runId: 'b' }), /unavailable/)
  assert.deepEqual(room.watch(), posted)
  room.retract(e => e.runId === 'a')
  assert.throws(() => restarted.readRunOutput({ scope, runId: 'a' }), /not-revealed/)
  assert.deepEqual(open().recover().problems, [])
  assert.equal(existsSync(join(root, '0.txt')), false)
  assert.equal(open().readRunOutput({ scope, runId: 'c' }).text, 'independent')
})

test('interrupted reveal removes temporary history, then recovers orphaned bytes without publishing', () => {
  const { open, openRoom, store, room, outputs } = fixture()
  assert.equal(room.speak(actor('before'), 'kept').seq, 1)
  const old = room.watch()[0]
  const rows = store.stageBatch(batch())
  assert.throws(() => openRoom().appendBatch(rows, () => { throw Error('cancelled') }), /cancelled/)
  assert.deepEqual(readdirSync(room.budget.dir).sort(), ['budget.json', 'room.jsonl'])
  assert.deepEqual(open().recover(), { problems: [], removed: 1 })
  assert.deepEqual(room.watch(), [old])
  assert.deepEqual(readdirSync(outputs), [])
  assert.deepEqual(store.stageBatch({ ...batch(), seats: batch().seats.map(e => ({ ...e, status: 'failed' })) }), [])
  const invalid = batch()
  invalid.seats[0].seatIndex = 1
  assert.throws(() => store.stageBatch(invalid), /invalid-output-batch/)
  assert.deepEqual(readdirSync(outputs), [])
})

test('recovery reports missing bytes, incomplete seat mappings and missing manifests', () => {
  const { open, store, room, outputs } = fixture()
  const rows = room.appendBatch(store.stageBatch(batch()), () => {})
  const partial = open({ roomEvents: () => rows.slice(0, 2) })
  assert.throws(() => partial.readRunOutput({ scope, runId: 'a' }), /incomplete-output-batch/)
  assert.deepEqual(partial.recover().problems, ['incomplete-output-batch:round'])
  const root = join(outputs, readdirSync(outputs)[0])
  rmSync(join(root, '0.txt'))
  assert.deepEqual(open().recover().problems, ['output-unavailable:a'])
  assert.throws(() => store.readRunOutput({ scope, runId: 'a' }), /output-file-missing/)
  rmSync(join(root, 'manifest.json'))
  assert.deepEqual(open().recover(['work']).problems, ['missing-output-manifest:round'])
  assert.deepEqual(room.watch(), rows)
})

test('speak and batch interleave while relay releases, preserve all rows and retract only descendants', async () => {
  const { room, openRoom, store } = fixture()
  const other = openRoom()
  const first = room.speak(actor('from'), 'source', ['attachment'], 'speech',
    { reviewer: 'human', decision: 'allow', action: 'private action' })
  const relay = room.relay(actor('from'), actor('to'), { source_seq: first.seq, message: 'question' },
    async () => { other.speak(actor('early'), 'before batch') }, async event => event)
  const seats = other.appendBatch(store.stageBatch(batch()), () => {})
  assert.equal(room.speak(actor('late'), 'after batch').seq, 6)
  const independent = room.watch()[5]
  assert.equal((await relay).seq, 7)
  room.speak(actor('to'), 'answer')
  assert.deepEqual(room.watch().map(e => e.seq), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.deepEqual(room.watch(2).slice(0, 3), seats)
  assert.deepEqual(other.retractBySources(['origin'], e => e.seq === 1 ? ['origin'] : ['other']), [1, 7, 8])
  const history = room.watch()
  assert.deepEqual(history.map(e => e.seq), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(history[1].message, 'before batch')
  assert.deepEqual(history[5], independent)
  for (const i of [0, 6, 7]) {
    assert.equal(history[i].retracted, true)
    assert.equal(history[i].message, io.WITHDRAWN)
    assert.deepEqual(history[i].artifact_ids, [])
    assert.equal(history[i].approval, undefined)
  }
  assert.ok(!read(join(room.budget.dir, 'room.jsonl')).includes('private action'))
})

test('relay rejects withdrawn sources both before release and after the await', async () => {
  const { room, openRoom } = fixture()
  const from = actor('from'), to = actor('to')
  room.speak(from, 'one')
  let releases = 0
  const relay = () => room.relay(from, to, { source_seq: 1, message: 'ask' }, async () => {
    releases++
    await Promise.resolve()
    openRoom().retract(e => e.runId === from.runId)
  }, async () => assert.fail('unexpected dispatch'))
  await assert.rejects(relay(), /invalid-source/)
  await assert.rejects(relay(), /invalid-source/)
  assert.equal(releases, 1)
  assert.equal(room.watch().length, 1)
  assert.deepEqual(JSON.parse(read(join(room.budget.dir, 'budget.json'))).launches, {})
})

function materials() {
  const dir = mkdtempSync(join(tmp, 'materials-'))
  const inputsDir = mkdir(join(dir, 'old', 'inputs', 'work'))
  const receipts = []
  const ctx = { inputsDir, workId: 'work', onMaterialChange: event => receipts.push(structuredClone(event)),
    ownership: name => receipts.findLast(e => e.name === name && e.phase === 'committed') }
  const stage = (filename, content, source, note) =>
    io.stageNoteFile({ filename, content, note }, { ...ctx, sourceIds: [source] })
  return { dir, inputsDir, receipts, ctx, stage }
}

test('freeze once, then copy the same ordered files into exclusive run roots without host metadata', () => {
  const { dir, ctx, inputsDir, receipts, stage } = materials()
  const watch = mkdir(join(dir, 'watch'))
  const sourcePath = join(watch, 'attachment.bin')
  writeFileSync(sourcePath, Buffer.from([0, 1, 2]))
  const entry = io.stageHostFile({ sourcePath, targetName: 'x/file.bin' },
    { ...ctx, sourceIds: ['source-alpha'], dataDir: join(dir, 'data'), mode: 'workspace-watch', watchRoots: [watch] })
  assert.equal(entry.revision, 1)
  assert.equal(stage('brief', 'version one', 'source-beta').revision, 2)
  assert.deepEqual(receipts.map(e => e.phase), ['pending', 'committed', 'pending', 'committed'])
  assert.ok(!read(join(inputsDir, 'MANIFEST.json')).includes('source-'))
  const frozen = io.freezeMaterials(ctx)
  assert.equal(frozen.revision, 2)
  assert.deepEqual(frozen.sourceIds, ['source-alpha', 'source-beta'])
  const unregistered = mkdir(join(dir, 'old', 'inputs', 'unregistered'))
  assert.throws(() => io.copyFrozenInputs(frozen, 'unregistered', unregistered, () => {
    throw Error('registration-failed')
  }), /registration-failed/)
  assert.ok(!existsSync(unregistered))
  const managed = []
  const copy = id => io.copyFrozenInputs(frozen, id, mkdir(join(dir, 'old', 'inputs', id)), owner => managed.push(owner))
  const a = copy('seat-a')
  stage('brief', 'version two', 'source-gamma')
  writeFileSync(join(inputsDir, 'unlisted'), 'unrelated')
  writeFileSync(join(a.cwd, 'private-answer'), 'seat a only')
  const b = copy('seat-b')
  assert.deepEqual(managed, [a.owner, b.owner])
  assert.deepEqual(b.files, ['x/file.bin', 'brief'])
  assert.deepEqual(readdirSync(b.cwd).sort(), ['brief', 'x'])
  assert.deepEqual(b.readableRoots, [b.cwd])
  assert.equal(b.workspaceRoot, b.cwd)
  assert.equal(read(join(b.cwd, 'brief')), 'version one')
  assert.deepEqual(readFileSync(join(b.cwd, 'x/file.bin')), Buffer.from([0, 1, 2]))
  assert.notEqual(statSync(join(a.cwd, 'brief')).ino, statSync(join(b.cwd, 'brief')).ino)
  assert.throws(() => copy('seat-b'), /invalid-run-inputs-dir/)
  const newRoot = mkdir(join(dir, 'new', 'inputs', 'seat-a'))
  writeFileSync(join(newRoot, 'keep'), 'independent')
  assert.deepEqual(io.removeManagedInputsDir(managed[0]), { cleanup: 'complete', runId: 'seat-a' })
  assert.ok(!existsSync(a.cwd))
  assert.equal(read(join(newRoot, 'keep')), 'independent')
  assert.equal(read(join(b.cwd, 'brief')), 'version one')
  renameSync(b.cwd, b.cwd + '-moved')
  mkdir(b.cwd)
  writeFileSync(join(b.cwd, 'brief'), 'new owner')
  assert.throws(() => io.removeManagedInputsDir(managed[1]), /ownership-conflict/)
  assert.equal(read(join(b.cwd, 'brief')), 'new owner')
  io.removeManagedMaterial(receipts[1])
  assert.deepEqual(readFileSync(sourcePath), Buffer.from([0, 1, 2]))
})

test('revision cleanup preserves later same-name and same-content writes and clears notes after a root switch', () => {
  const { dir, ctx, inputsDir, stage, receipts } = materials()
  stage('brief', 'same', 'old', 'old note')
  const old = receipts.at(-1)
  stage('brief', 'same', 'new', 'new note')
  const current = receipts.at(-1)
  assert.equal(io.materialRevision(inputsDir), 2)
  assert.deepEqual(io.removeManagedMaterial(old), { cleanup: 'complete', revision: 1, superseded: true })
  assert.equal(read(join(inputsDir, 'brief')), 'same')
  assert.equal(io.readInputsManifest(inputsDir).entries[0].note, 'new note')
  const next = mkdir(join(dir, 'new', 'inputs', 'work'))
  io.stageNoteFile({ filename: 'brief', content: 'other root' }, { inputsDir: next, workId: 'work' })
  assert.deepEqual(io.removeManagedMaterial(current, ctx.onMaterialChange),
    { cleanup: 'complete', revision: 2, superseded: false })
  assert.equal(receipts.at(-1).phase, 'removed')
  assert.equal(read(join(next, 'brief')), 'other root')
  assert.ok(!existsSync(join(inputsDir, 'brief')))
  assert.deepEqual(io.readInputsManifest(inputsDir).entries, [])
  assert.ok(!read(join(inputsDir, 'MANIFEST.json')).includes('new note'))
  assert.equal(io.materialRevision(inputsDir), 3)
  assert.equal(io.stageNoteFile({ filename: 'brief', content: 'again' }, { inputsDir, workId: 'work' }).revision, 4)
})

test('foreign replacement is preserved, missing materials fail by name and cleanup can retry', () => {
  const { inputsDir, ctx, stage, receipts } = materials()
  stage('file', 'original', 'dependency')
  const owner = receipts.at(-1)
  const path = join(inputsDir, 'file')
  renameSync(path, path + '.saved')
  assert.throws(() => io.freezeMaterials(ctx), /material-unavailable: file/)
  writeFileSync(path, 'original')
  assert.throws(() => io.removeManagedMaterial(owner, ctx.onMaterialChange), /ownership-conflict/)
  assert.throws(() => stage('file', 'new', 'new'), /ownership-conflict/)
  assert.equal(receipts.at(-1).phase, 'committed')
  assert.equal(read(path), 'original')
  renameSync(path + '.saved', path)
  assert.equal(io.removeManagedMaterial(owner, ctx.onMaterialChange).cleanup, 'complete')
  assert.equal(receipts.at(-1).phase, 'removed')
})

test('pending receipt recovers a rename interrupted before manifest replacement, including legacy manifests', () => {
  const { inputsDir, ctx, stage } = materials()
  stage('brief', 'old', 'old')
  const path = join(inputsDir, 'MANIFEST.json')
  const legacy = JSON.parse(read(path))
  delete legacy.revision
  delete legacy.entries[0].revision
  writeFileSync(path, JSON.stringify(legacy))
  assert.equal(io.materialRevision(inputsDir), 0)
  let pending
  const entry = io.stageNoteFile({ filename: 'brief', content: 'new' }, {
    inputsDir, workId: 'work', sourceIds: ['new'],
    onMaterialChange(change) {
      if (change.phase === 'pending') {
        pending = structuredClone(change)
        assert.equal(read(join(inputsDir, change.temp)), 'new')
        assert.equal(read(join(inputsDir, 'brief')), 'old')
        assert.throws(() => stage('other', 'parallel', 'other'), /change-in-progress/)
      }
    },
  })
  writeFileSync(path, JSON.stringify(legacy))
  const owner = io.recoverMaterialChange(pending, ctx.onMaterialChange)
  assert.deepEqual(io.readInputsManifest(inputsDir).entries, [entry])
  assert.equal(read(join(inputsDir, 'brief')), 'new')
  assert.deepEqual(io.recoverMaterialChange(pending), owner)
  assert.deepEqual(io.freezeMaterials(ctx).sourceIds, ['new'])
})
