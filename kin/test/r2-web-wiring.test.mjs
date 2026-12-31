import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import ts from 'typescript'

// Use the same hook runtime as the existing Living Glass tests.
const source = ts.createSourceFile('ui.mjs', readFileSync(new URL('ui-person-impressions.test.mjs', import.meta.url), 'utf8'), ts.ScriptTarget.Latest)
const react = source.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
  .find(d => d.name.text === 'FAKE_REACT_SOURCE').initializer.text
const bundle = await build({
  stdin: { resolveDir: import.meta.dirname, contents: `
    export { mount, jsx } from 'react'
    export * from '../src/client/lg/views/lg-fetch.js'
    export { nightSays, human } from '../src/client/lg/words.js'
    export { searchMemory } from '../src/client/lg/views/almanac/memory/SearchBar.js'
    export { holdBack } from '../src/client/lg/views/dialogue/marks.js'
  ` },
  bundle: true, format: 'esm', jsx: 'automatic', write: false,
  plugins: [{ name: 'test-react', setup(b) {
    b.onResolve({ filter: /^react(-dom|\/jsx-runtime)?$/ }, () => ({ path: 'react', namespace: 'hooks' }))
    b.onLoad({ filter: /.*/, namespace: 'hooks' }, () => ({ contents: react }))
  } }],
})
const load = suffix => import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64') + '#' + suffix)
const ui = await load('web')

test('impression reasons use Chinese for known, mixed and unfamiliar codes', () => {
  for (const code of ['inferred-conflict', 'owner-edited-conflict', 'owner-edited-retire-suggested',
    'targeted-retirement', 'stale-evidence', 'duplicate', 'low-confidence', 'invalid-evidence', 'new-reason']) {
    assert.match(ui.impressionReason(code), /^[^a-z]+$/)
  }
  assert.match(ui.impressionReason('owner-edited-conflict'), /你亲手改过/)
  assert.equal(ui.impressionReason('刚提过新口味'), '刚提过新口味')
  const report = ui.impressionRefreshMessage({ ok: false, error: '原因是 invalid-evidence', details: [{ personId: 'a', error: 'low-confidence' }] }, [], true)
  assert.doesNotMatch(report.error, /invalid-evidence|low-confidence/)
})

test('202 survives a fresh module, resumes once on mount and clears after progress and completion', async t => {
  const entries = new Map()
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value), removeItem: key => entries.delete(key),
  } })
  t.after(() => Reflect.deleteProperty(globalThis, 'sessionStorage'))
  const requests = []
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', async (route, init) => {
    requests.push([route, init.method ?? 'GET'])
    if (init.method === 'POST') return Response.json({ id: 'test-id' }, { status: 202 })
    return Response.json(requests.length === 2
      ? { status: 'running', progress: { done: 2, total: 5, remainingDirty: true, batches: 1 } }
      : { status: 'done', result: { archived: 2 } })
  })
  const started = ui.api('api/kin/memory/sleep/run', {}, controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort()
  await assert.rejects(started, { name: 'AbortError' })
  const reloaded = await load('refreshed')
  const [entry] = reloaded.listKinOperations()
  assert.deepEqual(entry, { id: 'test-id', kind: 'memory/sleep/run', startedAt: entry.startedAt })
  assert.ok(entry.startedAt > 0)
  let result
  const lines = []
  function View() {
    const progress = reloaded.useKinOperation(entry.kind, value => { result = value }, assert.fail)
    lines.push(reloaded.operationWords(progress))
    return null
  }
  const app = reloaded.mount(() => reloaded.jsx(View, {}))
  t.after(() => app.unmount())
  await reloaded.resumeKinOperation(entry)
  await app.flush()
  assert.ok(lines.some(line => line.includes('2 / 5') && line.includes('1 批')))
  assert.deepEqual(result, { archived: 2 })
  assert.deepEqual(requests, [['api/kin/memory/sleep/run', 'POST'], ...Array(2).fill(['api/kin/operations/test-id', 'GET'])])
  assert.equal(entries.size, 0)
})

test('failed and expired operations leave no pending entries', async t => {
  let saved
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: () => saved, setItem: (_, value) => { saved = value }, removeItem: () => { saved = undefined },
  } })
  t.after(() => Reflect.deleteProperty(globalThis, 'sessionStorage'))
  t.mock.method(globalThis, 'fetch', async (route, init) => init.method === 'POST'
    ? Response.json({ accepted: true, operationId: JSON.parse(init.body).requestId }, { status: 202 })
    : route.endsWith('/gone') ? Response.json({}, { status: 410 }) : Response.json({ state: 'failed', error: '没能完成' }))
  await Promise.all(['gone', 'failed'].map(requestId => assert.rejects(ui.api('api/kin/wechat-archive/sync', { requestId }))))
  assert.equal(saved, undefined)
})

test('appearance round trips all location sources and directory saves forward the loaded version', async t => {
  let appearance = {}
  t.mock.method(globalThis, 'fetch', async (route, init) => {
    const body = init.body && JSON.parse(init.body)
    if (route.endsWith('/people')) {
      if (body) assert.deepEqual(body, { people: [], groups: [], expectedConfigVersion: 7 })
      return Response.json({ people: [], groups: [], configVersion: 7 })
    }
    if (body) {
      assert.deepEqual(Object.keys(body), ['locationSource'])
      appearance = body
    }
    return Response.json(appearance)
  })
  for (const locationSource of ['phone_fallback_manual', 'phone', 'manual']) {
    await ui.saveAppearance({ locationSource })
    assert.equal((await ui.getAppearance()).locationSource, locationSource)
  }
  await ui.savePeople(await ui.getPeople())
})

test('three search requests start together and retain both healthy groups on partial failure', async t => {
  const pending = new Map()
  t.mock.method(globalThis, 'fetch', (route, init) => new Promise(resolve => {
    const url = new URL(route, 'https://example.invalid')
    pending.set(url.pathname, { query: init.body ? JSON.parse(init.body).query : url.searchParams.get('query'), resolve })
  }))
  const reading = ui.searchMemory('纸鹤')
  assert.deepEqual([...pending.values()].map(r => r.query), ['纸鹤', '纸鹤', '纸鹤'])
  pending.get('/api/kin/wechat-archive/events').resolve(Response.json({ events: [{ title: '折纸' }] }))
  pending.get('/api/kin/memories/events').resolve(Response.json({}, { status: 503 }))
  pending.get('/api/kin/recall').resolve(Response.json({ memories: [{ text: '纸鹤' }] }))
  const result = await reading
  assert.equal(result.threads.status, 'rejected')
  assert.equal(result.memories.value[0].text, '纸鹤')
  assert.equal(result.archive.value.events[0].title, '折纸')
})

test('night records and live progress omit zero counts, helper wording stays natural', () => {
  assert.equal(ui.nightSays({ archived: 2, synthesized: 0 }), '归档 2 条')
  assert.doesNotMatch(ui.nightSays({ archived: 0, synthesized: 0 }), /[零0]/)
  assert.equal(ui.operationWords({ done: 0, total: 0, batches: 0, remainingDirty: 0 }), '')
  assert.match(ui.human('还没读到席位设置'), /帮手设置/)
})

test('beforeunload followed by pagehide sends a deferred change once with keepalive', async t => {
  const page = new EventTarget()
  globalThis.window = page
  globalThis.addEventListener = page.addEventListener.bind(page)
  t.after(() => { delete globalThis.window; delete globalThis.addEventListener })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    calls.push(options.keepalive)
    return Response.json({ ok: true })
  })
  const app = await load('leaving')
  app.holdBack({ route: 'api/kin/chat/message-memory', body: { action: 'memorable', messageId: 'm' }, undo: assert.fail })
  page.dispatchEvent(new Event('beforeunload'))
  page.dispatchEvent(new Event('pagehide'))
  assert.deepEqual(calls, [true])
  page.dispatchEvent(new Event('pageshow'))
  await app.api('api/kin/chat/message-memory', {})
  assert.deepEqual(calls, [true, false])
})

test('phone-only clocks never use a manual place, even while a previous snapshot is still visible', () => {
  const manualLocation = { city: '甲城', lat: 12, lon: 34, tz: 'UTC' }
  const appearance = { locationSource: 'phone', livingGlass: { manualLocation } }
  assert.equal(ui.placeFor(null, appearance), null)
  assert.equal(ui.placeFor({ location: { ...manualLocation, source: 'manual' } }, appearance), null)
  const phone = { source: 'phone-bridge', lat: 23, lon: 45 }
  assert.equal(ui.placeFor({ location: phone }, appearance), phone)
  assert.equal(ui.placeFor({ location: phone }, appearance, 'manual'), manualLocation)
  assert.equal(ui.placeFor(null, appearance, 'phone_fallback_manual'), manualLocation)
})
