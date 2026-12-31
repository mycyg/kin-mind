import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { build } from 'esbuild'
import ts from 'typescript'

const source = ts.createSourceFile('ui.mjs', readFileSync(new URL('ui-person-impressions.test.mjs', import.meta.url), 'utf8'), ts.ScriptTarget.Latest)
const react = source.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
  .find(d => d.name.text === 'FAKE_REACT_SOURCE').initializer.text

const bundle = await build({
  stdin: { resolveDir: import.meta.dirname, contents: `
    export { mount, jsx } from 'react'
    export { createBargeInDetector, playback, useVoice } from '../src/client/lg/views/dialogue/voice.js'
    export { deferChange, flushPendingChanges } from '../src/client/lg/store.js'
  ` },
  bundle: true, format: 'esm', write: false,
  plugins: [{ name: 'test-react', setup(b) {
    b.onResolve({ filter: /^react(-dom|\/jsx-runtime)?$/ }, () => ({ path: 'react', namespace: 'hooks' }))
    b.onLoad({ filter: /.*/, namespace: 'hooks' }, () => ({ contents: react }))
  } }],
})
const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

test('createBargeInDetector respects settle window, rejects short spikes/echo, triggers on sustained speech and honors mute', () => {
  let muted = false
  const det = mod.createBargeInDetector({ isMuted: () => muted })
  // Settle guard (< 260ms) never triggers even on loud speaker onset
  for (let t = 0; t <= 250; t += 50) assert.equal(det.hear(0.6, t), false)
  // Short spike (< 220ms) does not trigger
  assert.equal(det.hear(0.03, 300), false)
  assert.equal(det.hear(0.4, 350), false)
  assert.equal(det.hear(0.4, 450), false)
  assert.equal(det.hear(0.03, 500), false)
  assert.equal(det.hear(0.03, 600), false)
  // Muted suppresses sustained voice
  muted = true
  for (let t = 650; t <= 1050; t += 50) assert.equal(det.hear(0.5, t), false)
  // Unmuted sustained speech triggers cleanly
  muted = false
  let triggered = false
  for (let t = 1100; t <= 1450; t += 50) {
    if (det.hear(0.45, t)) { triggered = true; break }
  }
  assert.equal(triggered, true)
})

test('deferChange flushes once on unload, respects cancel and isolates callback errors', t => {
  let a = 0, b = 0, c = 0
  const d1 = mod.deferChange(() => { a += 10 }, 60_000, { onUnload: () => { a += 1 } })
  const d2 = mod.deferChange(() => { b += 1 }, 60_000)
  const d3 = mod.deferChange(() => { throw new Error('boom') }, 60_000)
  const d4 = mod.deferChange(() => { c += 1 }, 60_000)

  assert.equal(d2.cancel(), true)
  assert.equal(d2.cancel(), false)
  const errors = t.mock.method(console, 'error', () => {})
  const flushed = mod.flushPendingChanges()
  assert.equal(errors.mock.callCount(), 1)
  assert.equal(errors.mock.calls[0].arguments[1].message, 'boom')
  assert.equal(flushed, 3)
  assert.equal(a, 1)
  assert.equal(b, 0)
  assert.equal(c, 1)
  assert.equal(d1.cancel(), false)
  assert.equal(d3.cancel(), false)
  assert.equal(d4.cancel(), false)
  // Second flush is a no-op
  assert.equal(mod.flushPendingChanges(), 0)
})

test('spoken interruption cancels streaming audio and starts a new recording without completing a turn', async t => {
  let voice, finished, playing, recordings = 0, stops = 0, time = 0
  const track = { enabled: true, stop() {} }
  const tracks = () => [track]
  const devices = { async getUserMedia({ audio }) {
    assert.equal(audio.echoCancellation, true)
    return { getAudioTracks: tracks, getTracks: tracks }
  } }
  const globals = {
    AudioContext: class {
      createAnalyser() { return { getByteTimeDomainData: samples => samples.fill(150) } }
      createMediaStreamSource() { return { connect() {} } }
      close() {}
    },
    MediaRecorder: class {
      start() { this.state = 'recording'; recordings++ }
      stop() { this.ondataavailable({ data: new Blob(['test']) }); this.onstop?.() }
    },
    Audio: class {
      async play() { playing = true }
      pause() { playing = false }
    },
  }
  Object.assign(globalThis, globals)
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices })
  t.after(() => { delete navigator.mediaDevices; for (const name in globals) delete globalThis[name] })
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  t.mock.method(performance, 'now', () => time)
  t.mock.method(globalThis, 'fetch', async path => path.endsWith('/hear') ? Response.json({ text: '你好' }) : new Response('voice'))
  const host = { answering: false, conversationId: 'chat', onWrong: assert.fail,
    send() { host.answering = true; host.latest = { key: 'reply', live: true, text: '听得到。' }; return true },
    stopAnswer() { stops++; host.answering = false }, onEnd(count) { finished = count } }
  function Call() { voice = mod.useVoice(true, host); return null }
  const app = mod.mount(() => mod.jsx(Call, {}))
  t.after(() => app.unmount())
  const tick = async ms => {
    for (let i = 0; i < ms; i += 10) { time += 10; t.mock.timers.tick(10); await app.flush(1) }
  }
  voice.start()
  await app.flush()
  voice.tap()
  await tick(100)
  assert.equal(playing, true)
  voice.mute()
  assert.equal(track.enabled, false)
  await tick(600)
  assert.equal(stops, 0)
  voice.mute()
  await tick(300)
  assert.equal(stops, 1)
  assert.equal(playing, false)
  assert.equal(voice.phase, 'listening')
  assert.equal(recordings, 2)
  voice.end()
  assert.equal(finished, 0)
})
