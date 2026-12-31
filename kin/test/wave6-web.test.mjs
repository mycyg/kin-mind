import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

const bundle = await build({
  stdin: { resolveDir: import.meta.dirname, contents: `
    export { api, pairPhoneRelay, phonePairingJson, awaitKinOperation, impressionRefreshMessage } from '../src/client/api.ts'
    export { refreshImpressions } from '../src/client/lg/views/lg-fetch.ts'
    export { playback } from '../src/client/lg/views/dialogue/voice.ts'
    export { qr } from '../src/client/qr.ts'
  ` },
  bundle: true, platform: 'browser', format: 'esm', write: false,
  plugins: [{ name: 'no-render', setup(plugin) {
    plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'hooks' }))
    plugin.onLoad({ filter: /.*/, namespace: 'hooks' }, () => ({
      contents: 'export let useState, useRef, useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore'
    }))
  } }],
})
const web = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))
const settle = () => new Promise(resolve => setImmediate(resolve))

function speaker(t, block = Infinity) {
  const requests = [], audio = []
  const old = globalThis.Audio
  globalThis.Audio = class {
    duration = 2
    currentTime = .5
    paused = true
    async play() { this.paused = false; audio.push(this) }
    pause() { this.paused = true }
  }
  t.after(() => { if (old) globalThis.Audio = old; else delete globalThis.Audio })
  t.mock.method(globalThis, 'fetch', async (url, { body, signal, method }) => {
    requests.push({ url, text: JSON.parse(body).text, signal, method })
    if (requests.length === block) await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    return new Response('sound')
  })
  const player = web.playback('room', 'turn', () => {})
  t.after(player.stop)
  return { player, requests, audio }
}

test('first sentence plays before finish, one ahead, no repeated tail or private blocks', async t => {
  const { player, requests, audio } = speaker(t)
  const prefix = '<thinking>想法！</thinking><tool_call>不要读。</tool_call>\nhttps://example.test/a?b=1\n'
  player.update('<thinking>想法！', false)
  player.update(prefix + '```ts\ncode!', false)
  assert.equal(requests.length, 0)
  const start = prefix + '```ts\ncode!\n```你好。'
  player.update(start, false)
  await settle()
  assert.equal(requests.length, 1, 'the first complete sentence must start synthesis while the turn is live')
  assert.equal(audio.length, 1)
  assert.deepEqual([requests[0].url, requests[0].method, requests[0].text], ['api/kin/speak', 'POST', '你好。'])
  assert.equal(audio[0].paused, false)
  const full = start + 'Ready?再等一下…末尾'
  player.update(full, false)
  player.update(full, false)
  assert.deepEqual(requests.map(r => r.text), ['你好。', 'Ready?'])
  for (let i = 0; i < 3; i++) {
    audio[i].ended = true
    for (let n = 0; n < 50 && !audio[i + 1] && player.queue.state !== 'waiting'; n++) await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(requests.length, 3)
  player.update(full, true)
  player.update(full, true)
  await settle()
  audio[3].ended = true
  await player.done
  assert.deepEqual(requests.map(r => r.text), ['你好。', 'Ready?', '再等一下…', '末尾'])
  assert.equal(audio.length, 4)
  assert.deepEqual(player.queue, { conversationId: 'room', turnId: 'turn', sentenceIndex: 4, state: 'finished' })
})

test('streamed inline code and an incomplete link are never spoken', async t => {
  const { player, requests } = speaker(t)
  player.update('`doNotSpeak()!', false)
  player.update('`doNotSpeak()!` [说明](https://example.test/a?', false)
  assert.equal(requests.length, 0)
  player.update('`doNotSpeak()!` [说明](https://example.test/a?x=1)在这里。', true)
  await settle()
  assert.deepEqual(requests.map(r => r.text), ['说明在这里。'])
  player.stop()
})

test('barge-in stops active audio and aborts prefetch synchronously', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { player, requests, audio } = speaker(t, 2)
  player.update('第一句！第二句。第三句。', false)
  await settle()
  assert.equal(audio[0].paused, false)
  assert.equal(requests[1].signal.aborted, false)
  player.stop()
  assert.equal(requests[1].signal.aborted, true)
  assert.deepEqual([audio[0].paused, audio[0].currentTime], [true, 0])
  player.update('不再播放。', true)
  await player.done
  assert.equal(requests.length, 2)
  assert.equal(audio.length, 1)
})

test('pairing POST and QR use only the Android one-time fields', async t => {
  const pair = { url: 'https://relay.example.test', code: '0123456789abcdef'.repeat(2), tlsPinSha256: 'ab'.repeat(32) }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.deepEqual([url, init.method, init.body], ['api/kin/phone-relay/pair', 'POST', '{}'])
    return Response.json({ ...pair, expiresIn: 90, kinToken: 'private', phoneToken: 'private' })
  })
  const data = await web.pairPhoneRelay()
  assert.deepEqual(data, { ...pair, expiresIn: 90 })
  const payload = web.phonePairingJson(data)
  assert.equal(payload, JSON.stringify(pair))
  assert.equal(web.phonePairingJson({ ...data, kinToken: 'host-secret', phoneToken: 'phone-secret' }), payload)
  // Independent byte-mode reference from Python qrcode, level M, version 9, mask 2.
  const matrix = web.qr(payload)
  assert.equal(matrix.length, 53)
  assert.deepEqual([0, 9, 25, 32, 52].map(y => BigInt('0b' + matrix[y].map(Number).join('')).toString(16)),
    ['1fcf9faf51347f', '1216695be83e93', '7100dd1e33f13', '14e86310ed2d86', '1fd29a3521a0f4'])
  assert.deepEqual(JSON.parse(web.phonePairingJson({ ...data, tlsPinSha256: '' })), { url: pair.url, code: pair.code })
})

test('bulk refresh waits through 202 and reports partial failures and remaining work', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const result = { ok: false, failed: ['p'], remainingDirty: true, refreshed: ['q'] }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, init.method ?? 'GET', init.body])
    if (calls.length === 1) return Response.json({ accepted: true, operationId: 'job/1' }, { status: 202 })
    return Response.json(calls.length === 6 ? { state: 'partial', result } : { state: 'running' })
  })
  let completed = false
  const refreshing = web.refreshImpressions().then(value => { completed = true; return value })
  await settle()
  const body = JSON.parse(calls[0][2])
  assert.deepEqual(calls[0].slice(0, 2), ['api/kin/impressions/refresh', 'POST'])
  assert.match(body.requestId, /^[a-f0-9-]{36}$/)
  assert.deepEqual(body, { async: true, requestId: body.requestId })
  for (const [index, delay] of [500, 1000, 2000, 4000, 4000].entries()) {
    t.mock.timers.tick(delay - 1)
    await settle()
    assert.equal(calls.length, index + 1)
    assert.equal(completed, false)
    t.mock.timers.tick(1)
    await settle()
    assert.deepEqual(calls[index + 1], ['api/kin/operations/job%2F1', 'GET', undefined])
  }
  assert.deepEqual(await refreshing, result)
  const report = web.impressionRefreshMessage(result, [{ personId: 'p', name: '甲' }], true)
  assert.match(report.note, /剩余/)
  assert.match(report.error, /甲/)
})

test('a retry accepted with HTTP 202 still reads the restart failure from the operation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls = []
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url)
    const job = { operationId: 'interrupted', state: 'failed' }
    return calls.length === 1 ? Response.json({ accepted: true, ...job }, { status: 202 })
      : Response.json({ ...job, code: 'host_restarted', error: '主机重启，请核对结果' })
  })
  const failed = assert.rejects(web.api('api/kin/memory/sleep/run', { requestId: 'retry' }), /主机重启/)
  await settle()
  t.mock.timers.tick(500)
  await failed
  assert.deepEqual(calls, ['api/kin/memory/sleep/run', 'api/kin/operations/interrupted'])
})

test('all long actions submit an async request, preserve caller IDs and reject another job', async t => {
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (init.method === 'POST') {
      sent.push(JSON.parse(init.body))
      return Response.json({ accepted: true, operationId: 'expected' }, { status: 202 })
    }
    return Response.json({ operationId: sent.length === 5 ? 'wrong' : 'expected', state: 'completed', status: 'queued', result: 4 })
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const route of ['traits/consolidate', 'impressions/refresh', 'wechat-archive/sync', 'memory/sleep/run', 'health/check']) {
    const task = web.api('api/kin/' + route, { requestId: 'retry' })
    await settle()
    assert.deepEqual(sent.at(-1), { async: true, requestId: 'retry' })
    t.mock.timers.tick(500)
    if (route === 'health/check') await assert.rejects(task, /编号不匹配/)
    else assert.equal(await task, 4)
  }
  assert.equal(sent.length, 5)
})

test('operation completion, failure, cancellation and local abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let status = 'completed'
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ status, result: 42 }))
  const poll = () => {
    const promise = web.awaitKinOperation('job')
    t.mock.timers.tick(500)
    return promise
  }
  assert.equal(await poll(), 42)
  status = 'failed'
  await assert.rejects(poll(), /没能完成/)
  status = 'cancelled'
  await assert.rejects(poll(), /已取消/)
  const controller = new AbortController()
  const pending = web.awaitKinOperation('job', controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  t.mock.timers.tick(500)
  assert.equal(fetch.mock.callCount(), 3)
})
