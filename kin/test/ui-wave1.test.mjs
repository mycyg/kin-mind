import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-ui-'))
const outDir = join(tempRoot, 'dist')

const FAKE_REACT_SOURCE = `
let currentNode = null
let hookIndex = 0
let rootInstance = null
let onScheduleRender = null

export const Fragment = Symbol('Fragment')
export function flushSync(fn) { return fn() }

function createElement(type, props, key) {
  return { type, props: props ?? {}, key: key ?? null }
}
export const jsx = createElement
export const jsxs = createElement
export const jsxDEV = createElement

function depsChanged(prev, next) {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  for (let i = 0; i < next.length; i++) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

export function useState(initial) {
  const node = currentNode
  const idx = hookIndex++
  if (!(idx in node.hooks)) {
    node.hooks[idx] = { kind: 'state', value: typeof initial === 'function' ? initial() : initial }
  }
  const slot = node.hooks[idx]
  const setState = (next) => {
    const value = typeof next === 'function' ? next(slot.value) : next
    if (Object.is(value, slot.value)) return
    slot.value = value
    if (onScheduleRender) onScheduleRender()
  }
  return [slot.value, setState]
}

export function useRef(initial) {
  const node = currentNode
  const idx = hookIndex++
  if (!(idx in node.hooks)) {
    node.hooks[idx] = { kind: 'ref', ref: { current: initial } }
  }
  return node.hooks[idx].ref
}

let nextId = 0
export const useId = () => useMemo(() => 'id-' + ++nextId, [])

export function useMemo(factory, deps) {
  const node = currentNode
  const idx = hookIndex++
  const prev = node.hooks[idx]
  if (!prev || depsChanged(prev.deps, deps)) {
    const value = factory()
    node.hooks[idx] = { kind: 'memo', deps, value }
    return value
  }
  return prev.value
}

export function useCallback(fn, deps) {
  return useMemo(() => fn, deps)
}

export function useEffect(fn, deps) {
  const node = currentNode
  const idx = hookIndex++
  const prev = node.hooks[idx]
  if (!prev || depsChanged(prev.deps, deps)) {
    node.hooks[idx] = { kind: 'effect', deps, fn, cleanup: prev?.cleanup, pending: true }
  }
}

export const useLayoutEffect = useEffect

export function useSyncExternalStore(subscribe, getSnapshot) {
  const [, setTick] = useState(0)
  useEffect(() => subscribe(() => setTick((t) => t + 1)), [subscribe])
  return getSnapshot()
}

function flatten(children) {
  const out = []
  const walk = (item) => {
    if (item === null || item === undefined || typeof item === 'boolean') return
    if (Array.isArray(item)) { for (const sub of item) walk(sub); return }
    out.push(item)
  }
  walk(children)
  return out
}

function unmountTree(inst) {
  if (!inst) return
  if (inst.children) {
    for (const ch of inst.children) unmountTree(ch)
  }
  if (inst.child) unmountTree(inst.child)
  if (inst.hooks) {
    for (const hook of inst.hooks) {
      if (hook?.kind === 'effect' && typeof hook.cleanup === 'function') {
        const fn = hook.cleanup
        hook.cleanup = undefined
        fn()
      }
    }
  }
  if (inst.refObj) inst.refObj.current = null
}

function reconcile(vnode, prev, pendingEffects, hostFactory) {
  if (vnode === null || vnode === undefined || typeof vnode === 'boolean') {
    if (prev) unmountTree(prev)
    return null
  }
  if (typeof vnode === 'string' || typeof vnode === 'number') {
    if (prev && prev.kind !== 'text') unmountTree(prev)
    return { kind: 'text', text: String(vnode) }
  }
  if (vnode.type === Fragment) {
    const raw = flatten(vnode.props?.children)
    const prevChildren = prev?.kind === 'fragment' ? prev.children : []
    if (prev && prev.kind !== 'fragment') unmountTree(prev)
    const children = raw.map((child, i) => reconcile(child, prevChildren[i], pendingEffects, hostFactory))
    for (let i = raw.length; i < prevChildren.length; i++) unmountTree(prevChildren[i])
    return { kind: 'fragment', children }
  }
  if (typeof vnode.type === 'function') {
    const reuse = prev && prev.kind === 'comp' && prev.type === vnode.type && prev.key === vnode.key
    if (prev && !reuse) unmountTree(prev)
    const inst = reuse ? prev : { kind: 'comp', type: vnode.type, key: vnode.key, hooks: [], child: null }
    const savedNode = currentNode
    const savedIdx = hookIndex
    currentNode = inst
    hookIndex = 0
    let rendered
    try {
      rendered = vnode.type(vnode.props)
    } finally {
      currentNode = savedNode
      hookIndex = savedIdx
    }
    inst.props = vnode.props
    inst.child = reconcile(rendered, inst.child, pendingEffects, hostFactory)
    for (const hook of inst.hooks) {
      if (hook?.kind === 'effect' && hook.pending) {
        hook.pending = false
        pendingEffects.push(hook)
      }
    }
    return inst
  }
  const reuse = prev && prev.kind === 'host' && prev.type === vnode.type && prev.key === vnode.key
  if (prev && !reuse) unmountTree(prev)
  const inst = reuse ? prev : { kind: 'host', type: vnode.type, key: vnode.key, props: {}, children: [], hostObj: hostFactory ? hostFactory(vnode.type) : {} }
  inst.props = vnode.props ?? {}
  if (inst.props.ref) {
    if (typeof inst.props.ref === 'function') inst.props.ref(inst.hostObj)
    else { inst.props.ref.current = inst.hostObj; inst.refObj = inst.props.ref }
  }
  const raw = flatten(vnode.props?.children)
  const prevChildren = inst.children
  inst.children = raw.map((child, i) => reconcile(child, prevChildren[i], pendingEffects, hostFactory))
  for (let i = raw.length; i < prevChildren.length; i++) unmountTree(prevChildren[i])
  return inst
}

export function mount(renderFn, { hostFactory } = {}) {
  let tree = null
  let unmounted = false
  let scheduled = false
  const doRender = () => {
    if (unmounted) return
    scheduled = false
    const pendingEffects = []
    tree = reconcile(renderFn(), tree, pendingEffects, hostFactory)
    for (const hook of pendingEffects) {
      if (typeof hook.cleanup === 'function') {
        const clean = hook.cleanup
        hook.cleanup = undefined
        clean()
      }
      if (!unmounted) {
        const res = hook.fn()
        if (typeof res === 'function') hook.cleanup = res
      }
    }
  }
  onScheduleRender = () => {
    if (unmounted || scheduled) return
    scheduled = true
    queueMicrotask(() => { if (scheduled && !unmounted) doRender() })
  }
  doRender()
  return {
    get tree() { return tree },
    rerender() { doRender() },
    async flush(rounds = 8) {
      for (let i = 0; i < rounds; i++) {
        await new Promise((r) => setImmediate(r))
        if (scheduled && !unmounted) doRender()
      }
    },
    unmount() {
      unmounted = true
      scheduled = false
      unmountTree(tree)
      tree = null
    },
  }
}

export default {
  Fragment, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore,
}
`

let fakeReact
let apiMod
let chatMod
let channelsMod
let nowMod
let settingsMod
let worldMod
let peopleMod
let healthMod

before(async () => {
  const reactPath = join(tempRoot, 'fake-react.mjs')
  writeFileSync(reactPath, FAKE_REACT_SOURCE)
  await build({
    entryPoints: {
      'fake-react': reactPath,
      api: join(kinRoot, 'src/client/api.ts'),
      Chat: join(kinRoot, 'src/client/Chat.tsx'),
      Channels: join(kinRoot, 'src/client/Channels.tsx'),
      Now: join(kinRoot, 'src/client/Now.tsx'),
      Settings: join(kinRoot, 'src/client/Settings.tsx'),
      World: join(kinRoot, 'src/client/World.tsx'),
      People: join(kinRoot, 'src/client/People.tsx'),
      Health: join(kinRoot, 'src/client/Health.tsx'),
    },
    outdir: outDir,
    format: 'esm',
    platform: 'node',
    bundle: true,
    splitting: true,
    jsx: 'automatic',
    alias: {
      react: reactPath,
      'react/jsx-runtime': reactPath,
      'react-dom': reactPath,
    },
  })
  fakeReact = await import(pathToFileURL(join(outDir, 'fake-react.js')).href)
  apiMod = await import(pathToFileURL(join(outDir, 'api.js')).href)
  chatMod = await import(pathToFileURL(join(outDir, 'Chat.js')).href)
  channelsMod = await import(pathToFileURL(join(outDir, 'Channels.js')).href)
  nowMod = await import(pathToFileURL(join(outDir, 'Now.js')).href)
  settingsMod = await import(pathToFileURL(join(outDir, 'Settings.js')).href)
  worldMod = await import(pathToFileURL(join(outDir, 'World.js')).href)
  peopleMod = await import(pathToFileURL(join(outDir, 'People.js')).href)
  healthMod = await import(pathToFileURL(join(outDir, 'Health.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

// VDOM traversal helpers
function walkHosts(node, visit) {
  if (!node) return
  if (node.kind === 'host') {
    visit(node)
    for (const ch of node.children ?? []) walkHosts(ch, visit)
  } else if (node.kind === 'comp') {
    walkHosts(node.child, visit)
  } else if (node.kind === 'fragment') {
    for (const ch of node.children ?? []) walkHosts(ch, visit)
  }
}

function findAll(tree, pred) {
  const matches = []
  walkHosts(tree, (node) => { if (pred(node)) matches.push(node) })
  return matches
}

function findOne(tree, pred) {
  return findAll(tree, pred)[0]
}

function textOf(node) {
  if (!node) return ''
  if (node.kind === 'text') return node.text
  if (node.kind === 'comp') return textOf(node.child)
  if (node.kind === 'fragment' || node.kind === 'host') return (node.children ?? []).map(textOf).join('')
  return ''
}

function findButton(tree, label) {
  return findOne(tree, (n) => n.type === 'button' && textOf(n).includes(label))
}

function hasClass(node, cls) {
  return typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(cls)
}

function installBrowserEnv() {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    fetch: globalThis.fetch,
    Audio: globalThis.Audio,
    MediaRecorder: globalThis.MediaRecorder,
    URLCreate: URL.createObjectURL,
    URLRevoke: URL.revokeObjectURL,
  }

  let nextTimerId = 1
  const intervals = new Map()
  const timeouts = new Map()
  const windowListeners = new Map()
  const documentListeners = new Map()

  const addListener = (map) => (ev, fn) => {
    if (!map.has(ev)) map.set(ev, new Set())
    map.get(ev).add(fn)
  }
  const removeListener = (map) => (ev, fn) => { map.get(ev)?.delete(fn) }

  const createdUrls = []
  const revokedUrls = []
  const audioInstances = []
  const audioContexts = []
  const mediaRecorders = []

  class FakeAudio {
    constructor(src) {
      this.src = src
      this.paused = true
      this.onended = null
      this.onerror = null
      this.playCalls = 0
      this.pauseCalls = 0
      this._playImpl = async () => { this.paused = false }
      audioInstances.push(this)
    }
    play() {
      this.playCalls++
      return this._playImpl()
    }
    pause() {
      this.pauseCalls++
      this.paused = true
    }
  }

  class FakeAudioContext {
    constructor() {
      this.closed = false
      this.rmsByte = 128 // silence
      audioContexts.push(this)
    }
    createMediaStreamSource() {
      return { connect: () => {} }
    }
    createAnalyser() {
      const ctx = this
      return {
        fftSize: 1024,
        getByteTimeDomainData(buf) { buf.fill(ctx.rmsByte) },
      }
    }
    async close() { this.closed = true }
  }

  class FakeMediaRecorder {
    constructor(stream) {
      this.stream = stream
      this.state = 'inactive'
      this.mimeType = 'audio/webm'
      this.ondataavailable = null
      this.onstop = null
      this.stopCalls = 0
      mediaRecorders.push(this)
    }
    start() { this.state = 'recording' }
    stop() {
      this.stopCalls++
      this.state = 'inactive'
      if (this.ondataavailable) this.ondataavailable({ data: new Blob([new Uint8Array(600)], { type: this.mimeType }) })
      if (this.onstop) this.onstop()
    }
  }

  const fakeWindow = {
    AudioContext: FakeAudioContext,
    setInterval(fn, ms) {
      const id = nextTimerId++
      intervals.set(id, { fn, ms })
      return id
    },
    clearInterval(id) { intervals.delete(id) },
    setTimeout(fn, ms) {
      const id = nextTimerId++
      timeouts.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) { timeouts.delete(id) },
    addEventListener: addListener(windowListeners),
    removeEventListener: removeListener(windowListeners),
  }
  const fakeDocument = {
    hidden: false,
    hasFocus: () => true,
    addEventListener: addListener(documentListeners),
    removeEventListener: removeListener(documentListeners),
  }

  globalThis.window = fakeWindow
  globalThis.document = fakeDocument
  globalThis.Audio = FakeAudio
  globalThis.MediaRecorder = FakeMediaRecorder
  URL.createObjectURL = () => {
    const u = `blob:synthetic-${createdUrls.length + 1}`
    createdUrls.push(u)
    return u
  }
  URL.revokeObjectURL = (u) => { revokedUrls.push(u) }

  let getUserMediaImpl = async () => ({ getTracks: () => [] })
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      mediaDevices: {
        getUserMedia: (...args) => getUserMediaImpl(...args),
      },
    },
  })

  const restore = () => {
    globalThis.window = saved.window
    globalThis.document = saved.document
    if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator)
    else delete globalThis.navigator
    globalThis.fetch = saved.fetch
    globalThis.Audio = saved.Audio
    globalThis.MediaRecorder = saved.MediaRecorder
    URL.createObjectURL = saved.URLCreate
    URL.revokeObjectURL = saved.URLRevoke
  }

  return {
    intervals,
    timeouts,
    windowListeners,
    createdUrls,
    revokedUrls,
    audioInstances,
    audioContexts,
    mediaRecorders,
    setGetUserMedia(fn) { getUserMediaImpl = fn },
    fireFocus() { for (const fn of windowListeners.get('focus') ?? []) fn() },
    runAllIntervals() { for (const { fn } of [...intervals.values()]) fn() },
    runTimeoutsMatching(pred = () => true) {
      for (const [id, entry] of [...timeouts.entries()]) {
        if (!pred(entry)) continue
        timeouts.delete(id)
        entry.fn()
      }
    },
    restore,
  }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeStream() {
  const tracks = [{ stopped: 0, stop() { this.stopped++ } }, { stopped: 0, stop() { this.stopped++ } }]
  return { tracks, getTracks: () => tracks }
}

function makeHomeFixture() {
  return {
    overview: { affect_layers: { feeling: '平静' } },
    state: {
      dimensions: { mood: { label: '心情', group: 'core', value: 65, baseline: 60 } },
      dimension_groups: [{ id: 'core', label: '心情', members: ['mood'] }],
      desires: [],
      concerns: [],
    },
    liveness: {},
    plans: [],
    heartbeat: {},
    nextReview: null,
    chat: { sessionId: 'sess-synthetic-1' },
  }
}

describe('Wave 1 UI: VoiceCompanion, VoiceBubble, Channels preview, and SWR draft preservation', () => {
  let env

  beforeEach(() => {
    apiMod.invalidateApi()
    env = installBrowserEnv()
    globalThis.fetch = async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({}) })
  })

  afterEach(() => {
    env.restore()
  })

  it('VoiceCompanion prevents double-click race and stops tracks if cancelled or unmounted mid-getUserMedia', async () => {
    let gumCalls = 0
    let pendingGum = deferred()
    env.setGetUserMedia(() => { gumCalls++; return pendingGum.promise })

    const notices = []
    const app = fakeReact.mount(() => fakeReact.jsx(chatMod.VoiceCompanion, {
      ready: true,
      running: false,
      onSend: () => true,
      onNotice: (m) => notices.push(m),
    }))

    // Double-click synchronously before React re-renders: must only request mic once.
    const btn = findOne(app.tree, (n) => hasClass(n, 'kin-call-btn'))
    btn.props.onClick()
    btn.props.onClick()
    assert.equal(gumCalls, 1)
    await app.flush()
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], 'starting')

    // Click again to cancel while getUserMedia is still pending.
    findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props.onClick()
    await app.flush()
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], undefined)

    // Now getUserMedia resolves late: tracks must be stopped immediately, no AudioContext or interval created.
    const cancelledStream = makeStream()
    pendingGum.resolve(cancelledStream)
    await app.flush()
    assert.deepEqual(cancelledStream.tracks.map((t) => t.stopped), [1, 1])
    assert.equal(env.audioContexts.length, 0)
    assert.equal(env.intervals.size, 0)

    // Start again, then unmount while getUserMedia is still pending.
    pendingGum = deferred()
    findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props.onClick()
    await app.flush()
    assert.equal(gumCalls, 2)
    app.unmount()

    const unmountedStream = makeStream()
    pendingGum.resolve(unmountedStream)
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(unmountedStream.tracks.map((t) => t.stopped), [1, 1])
    assert.equal(env.audioContexts.length, 0)
    assert.equal(env.intervals.size, 0)
  })

  it('VoiceCompanion recovers from thinking deadlock on agent error, silent turn, and refused send', async () => {
    const stream = makeStream()
    env.setGetUserMedia(async () => stream)

    const notices = []
    let props = {
      ready: true,
      running: false,
      latestKinKey: 'e1:0',
      latestKinText: 'Earlier reply',
      lastAgentError: null,
      onSend: () => true,
      onNotice: (m) => notices.push(m),
    }

    globalThis.fetch = async (url) => {
      if (url === 'api/kin/hear') return { ok: true, status: 200, json: async () => ({ text: '你好呀' }) }
      throw new Error('unexpected fetch: ' + url)
    }

    const app = fakeReact.mount(() => fakeReact.jsx(chatMod.VoiceCompanion, props))
    findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props.onClick()
    await app.flush()
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], 'listening')

    const triggerUtterance = async () => {
      const realNow = Date.now
      let now = realNow()
      Date.now = () => now
      try {
        env.audioContexts[0].rmsByte = 160 // speech
        env.runAllIntervals()
        now += 600
        env.audioContexts[0].rmsByte = 128 // silence
        now += 1000
        env.runAllIntervals()
      } finally {
        Date.now = realNow
      }
      await app.flush()
    }

    // 1. Agent error while thinking -> recovers immediately to listening with notice.
    await triggerUtterance()
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], 'thinking')
    props = { ...props, running: true }
    app.rerender()
    await app.flush()
    props = { ...props, running: false, lastAgentError: 'Synthetic model timeout' }
    app.rerender()
    await app.flush()
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], 'listening')
    assert.ok(notices.some((n) => typeof n === 'string' && n.includes('Synthetic model timeout')))

    // 2. Silent turn (running true -> false, no new latestKinKey, no error) -> settles back to listening.
    props = { ...props, lastAgentError: null }
    app.rerender()
    await triggerUtterance()
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], 'thinking')
    props = { ...props, running: true }
    app.rerender()
    await app.flush()
    props = { ...props, running: false }
    app.rerender()
    await app.flush()
    assert.equal(env.timeouts.size, 1)
    env.runTimeoutsMatching()
    await app.flush()
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], 'listening')

    // 3. Refused submission callback -> recovers immediately to listening.
    let capturedRefused
    props = { ...props, onSend: (_text, refused) => { capturedRefused = refused; return true } }
    app.rerender()
    await triggerUtterance()
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], 'thinking')
    capturedRefused()
    await app.flush()
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], 'listening')

    // Clean teardown on unmount stops tracks, closes AudioContext, clears interval.
    app.unmount()
    assert.deepEqual(stream.tracks.map((t) => t.stopped), [1, 1])
    assert.equal(env.audioContexts[0].closed, true)
    assert.equal(env.intervals.size, 0)
    assert.equal(env.timeouts.size, 0)
  })

  it('VoiceCompanion surfaces /api/kin/speak JSON error inline and recovers to listening, and aborts/cleans up on stop', async () => {
    const stream = makeStream()
    env.setGetUserMedia(async () => stream)

    const speakingEvents = []
    let props = {
      ready: true,
      running: false,
      latestKinKey: 'e1:0',
      latestKinText: 'Old reply',
      lastAgentError: null,
      onSend: () => true,
      onSpeakingChange: (v) => speakingEvents.push(v),
      onNotice: () => {},
    }

    let speakMode = 'error'
    let speakSignal = null
    let speakDeferred = null
    globalThis.fetch = async (url, init) => {
      if (url === 'api/kin/hear') return { ok: true, status: 200, json: async () => ({ text: '测试语音' }) }
      if (url === 'api/kin/speak') {
        speakSignal = init?.signal
        if (speakMode === 'error') {
          return { ok: false, status: 500, statusText: 'Internal Server Error', json: async () => ({ error: '本地语音引擎未就绪' }) }
        }
        if (speakMode === 'pending') {
          speakDeferred = deferred()
          return speakDeferred.promise
        }
        return { ok: true, status: 200, blob: async () => new Blob([new Uint8Array(16)], { type: 'audio/wav' }) }
      }
      throw new Error('unexpected fetch: ' + url)
    }

    const app = fakeReact.mount(() => fakeReact.jsx(chatMod.VoiceCompanion, props))
    findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props.onClick()
    await app.flush()

    const triggerUtterance = async () => {
      const realNow = Date.now
      let now = realNow() + 1000
      Date.now = () => now
      try {
        env.audioContexts[0].rmsByte = 160
        env.runAllIntervals()
        now += 600
        env.audioContexts[0].rmsByte = 128
        now += 1000
        env.runAllIntervals()
      } finally {
        Date.now = realNow
      }
      await app.flush()
    }

    // 1. /api/kin/speak returns non-OK JSON { error } -> shows inline error status and recovers to listening.
    await triggerUtterance()
    props = { ...props, latestKinKey: 'e2:0', latestKinText: '新的回复内容' }
    app.rerender()
    await app.flush()

    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], 'listening')
    const errEl = findOne(app.tree, (n) => hasClass(n, 'kin-call-error'))
    assert.ok(errEl, 'inline speak error should be visible in VoiceCompanion')
    assert.ok(textOf(errEl).includes('本地语音引擎未就绪'))
    assert.equal(speakingEvents.at(-1), false)

    // 2. Successful speak -> plays audio, revokes ObjectURL on ended, clears inline error.
    speakMode = 'ok'
    await triggerUtterance()
    props = { ...props, latestKinKey: 'e3:0', latestKinText: '再试一次说话' }
    app.rerender()
    await app.flush()
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], 'speaking')
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-error')), undefined)
    assert.equal(env.createdUrls.length, 1)
    assert.equal(env.audioInstances[0].playCalls, 1)
    assert.ok(env.audioInstances[0].src)
    assert.equal(env.audioInstances[0].src, env.createdUrls[0])
    env.audioInstances[0].onended()
    await app.flush()
    assert.deepEqual(env.revokedUrls, env.createdUrls)
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], 'listening')

    // During post-playback echo cooldown, VAD ignores loud input; after cooldown it resumes recording.
    const recordersBefore = env.mediaRecorders.length
    env.audioContexts[0].rmsByte = 170
    env.runAllIntervals()
    assert.equal(env.mediaRecorders.length, recordersBefore, 'VAD should respect post-speak cooldown')

    // 3. Toggling off while /api/kin/speak is in flight aborts the request.
    speakMode = 'pending'
    await triggerUtterance()
    props = { ...props, latestKinKey: 'e4:0', latestKinText: '中途停止测试' }
    app.rerender()
    await app.flush()
    assert.equal(speakSignal.aborted, false)
    findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props.onClick()
    await app.flush()
    assert.equal(speakSignal.aborted, true)
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-call-btn')).props['data-phase'], undefined)
    app.unmount()
  })

  it('VoiceBubble guards Infinity/NaN duration and zero-width bars on seek without throwing TypeError', async () => {
    let assignedTime = null
    const mockAudio = {
      paused: true,
      get currentTime() { return assignedTime ?? 0 },
      set currentTime(val) {
        if (!Number.isFinite(val)) throw new TypeError('non-finite currentTime')
        assignedTime = val
      },
      play: async () => {},
      pause: () => {},
    }

    const app = fakeReact.mount(
      () => fakeReact.jsx(chatMod.VoiceBubble, { src: 'api/kin/media?file=sample.ogg', words: '合成语音文本' }),
      { hostFactory: (type) => (type === 'audio' ? mockAudio : {}) },
    )

    const audio = findOne(app.tree, (n) => n.type === 'audio')
    const bars = findOne(app.tree, (n) => hasClass(n, 'kin-voice-bars'))

    // Streamed Ogg reports Infinity duration -> seek must be ignored, no TypeError.
    audio.props.onLoadedMetadata({ currentTarget: { duration: Infinity } })
    await app.flush()
    assert.doesNotThrow(() => {
      bars.props.onClick({ clientX: 50, currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 100 }) } })
    })
    assert.equal(assignedTime, null)

    // NaN duration -> seek ignored.
    audio.props.onLoadedMetadata({ currentTarget: { duration: Number.NaN } })
    await app.flush()
    assert.doesNotThrow(() => {
      bars.props.onClick({ clientX: 50, currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 100 }) } })
    })
    assert.equal(assignedTime, null)

    // Valid duration arrives via durationchange -> seek works, zero-width rect safely ignored.
    audio.props.onDurationChange({ currentTarget: { duration: 12 } })
    await app.flush()
    const bars2 = findOne(app.tree, (n) => hasClass(n, 'kin-voice-bars'))
    assert.doesNotThrow(() => {
      bars2.props.onClick({ clientX: 50, currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 0 }) } })
    })
    assert.equal(assignedTime, null)

    bars2.props.onClick({ clientX: 50, currentTarget: { getBoundingClientRect: () => ({ left: 0, width: 100 }) } })
    assert.equal(assignedTime, 6)
    app.unmount()
  })

  it('Channels Voice preview aborts on unmount and always revokes ObjectURL on finish, error, or play rejection', async () => {
    let speakCalls = []
    let pendingSpeak = null
    let mode = 'pending'

    globalThis.fetch = async (url, init) => {
      if (url === 'api/kin/speak') {
        speakCalls.push({ init, body: JSON.parse(init.body) })
        if (mode === 'pending') {
          pendingSpeak = deferred()
          return pendingSpeak.promise
        }
        return { ok: true, status: 200, blob: async () => new Blob([new Uint8Array(8)], { type: 'audio/wav' }) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    // 1. Local MLX voice shows preview button and aborts + creates zero ObjectURLs on unmount mid-fetch.
    const app1 = fakeReact.mount(() => fakeReact.jsx(channelsMod.Voice, {
      data: { provider: 'local', python: '/opt/py', model: '/opt/m', ffmpeg: '/opt/ff' },
      hasKey: false,
      onChange: () => {},
    }))
    const btn1 = findButton(app1.tree, '试听一下')
    assert.ok(btn1, 'local MLX voice should expose preview button')
    btn1.props.onClick()
    await app1.flush()
    assert.equal(speakCalls.length, 1)
    assert.equal('voiceId' in speakCalls[0].body, false)
    assert.equal(speakCalls[0].init.signal.aborted, false)

    app1.unmount()
    assert.equal(speakCalls[0].init.signal.aborted, true)
    pendingSpeak.resolve({ ok: true, status: 200, blob: async () => new Blob([new Uint8Array(8)]) })
    await new Promise((r) => setImmediate(r))
    assert.equal(env.createdUrls.length, 0)

    // 2. Normal playback releases its URL as soon as it ends.
    mode = 'ok'
    const app2 = fakeReact.mount(() => fakeReact.jsx(channelsMod.Voice, {
      data: { provider: 'deepseek', voiceId: 'stella' },
      hasKey: true,
      onChange: () => {},
    }))
    findButton(app2.tree, '试听一下').props.onClick()
    await app2.flush()
    assert.equal(env.createdUrls.length, 1)
    assert.equal(env.audioInstances[0].playCalls, 1)
    assert.equal(env.audioInstances[0].src, env.createdUrls[0])
    assert.deepEqual(env.revokedUrls, [])
    env.audioInstances[0].onended()
    assert.deepEqual(env.revokedUrls, [env.createdUrls[0]])

    // 3. Playback error also releases its URL.
    findButton(app2.tree, '试听一下').props.onClick()
    await app2.flush()
    assert.equal(env.createdUrls.length, 2)
    env.audioInstances[1].onerror()
    await app2.flush()
    assert.deepEqual(env.revokedUrls, env.createdUrls)
    assert.ok(textOf(app2.tree).includes('试听音频播放失败'))

    // 4. play() throws -> ObjectURL still revoked.
    const OrigAudio = globalThis.Audio
    globalThis.Audio = class RejectingAudio extends OrigAudio {
      constructor(src) {
        super(src)
        this._playImpl = async () => { throw new Error('Autoplay blocked') }
      }
    }
    findButton(app2.tree, '试听一下').props.onClick()
    await app2.flush()
    assert.equal(env.createdUrls.length, 3)
    assert.deepEqual(env.revokedUrls, env.createdUrls)
    assert.ok(textOf(app2.tree).includes('Autoplay blocked'))
    app2.unmount()
  })

  it('SWR poll errors preserve live LettersView draft, DreamsView, Wander, and Creations instead of unmounting', async () => {
    let fail = false
    globalThis.fetch = async (url) => {
      if (fail) return { ok: false, status: 503, statusText: 'Unavailable', json: async () => ({ error: 'Synthetic outage' }) }
      if (url === 'api/kin/letters') return { ok: true, status: 200, json: async () => ({ enabled: true, items: [] }) }
      if (url === 'api/kin/dreams') return { ok: true, status: 200, json: async () => ({ generation_enabled: true, dreams: [{ source_id: 'd1', at: '2026-01-01T00:00:00Z', text: 'Synthetic starry dream' }] }) }
      if (url === 'api/kin/explore') return { ok: true, status: 200, json: async () => ({ wishes: [], explorations: [{ source_id: 'e1', at: '2026-01-01T00:00:00Z', title: 'Synthetic walk' }], findings: [], plans: [] }) }
      if (url === 'api/kin/creations') return { ok: true, status: 200, json: async () => ({ creations: [{ id: 'c1', plan_id: 'p1', title: 'Synthetic craft', finished_at: '2026-01-01T00:00:00Z', artifacts: [{ path: 'a.txt', name: 'a.txt', bytes: 12 }] }] }) }
      if (url.startsWith('api/kin/creations/file')) return { ok: true, status: 200, text: async () => 'Craft preview text' }
      if (url === 'api/kin/outing') return { ok: true, status: 200, json: async () => ({ exploration: { current: null, last: null, beat: null }, creation: { current: null, last: null, beat: null } }) }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    // LettersView draft preservation across poll failure + retry recovery.
    const lettersApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: makeHomeFixture(), place: 'letters', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await lettersApp.flush()
    const textarea = findOne(lettersApp.tree, (n) => n.type === 'textarea')
    assert.ok(textarea)
    textarea.props.onChange({ target: { value: 'Synthetic unsaved letter draft' } })
    await lettersApp.flush()
    assert.equal(findOne(lettersApp.tree, (n) => n.type === 'textarea').props.value, 'Synthetic unsaved letter draft')

    fail = true
    env.fireFocus() // triggers background SWR poll
    await lettersApp.flush()
    assert.equal(findOne(lettersApp.tree, (n) => n.type === 'textarea')?.props.value, 'Synthetic unsaved letter draft')
    const staleLetters = findOne(lettersApp.tree, (n) => hasClass(n, 'kin-stale'))
    assert.ok(staleLetters && textOf(staleLetters).includes('Synthetic outage'))

    fail = false
    findButton(staleLetters, '重试').props.onClick()
    await lettersApp.flush()
    assert.equal(findOne(lettersApp.tree, (n) => hasClass(n, 'kin-stale')), undefined)
    assert.equal(findOne(lettersApp.tree, (n) => n.type === 'textarea')?.props.value, 'Synthetic unsaved letter draft')
    lettersApp.unmount()

    // DreamsView keeps dreams mounted on transient poll error.
    const dreamsApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: makeHomeFixture(), place: 'dreams', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await dreamsApp.flush()
    assert.ok(textOf(dreamsApp.tree).includes('Synthetic starry dream'))
    fail = true
    env.fireFocus()
    await dreamsApp.flush()
    assert.ok(textOf(dreamsApp.tree).includes('Synthetic starry dream'))
    assert.ok(findOne(dreamsApp.tree, (n) => hasClass(n, 'kin-stale')))
    dreamsApp.unmount()

    // Wander keeps explorations mounted on transient poll error.
    fail = false
    const wanderApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: makeHomeFixture(), place: 'wander', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await wanderApp.flush()
    assert.ok(textOf(wanderApp.tree).includes('Synthetic walk'))
    fail = true
    env.fireFocus()
    await wanderApp.flush()
    assert.ok(textOf(wanderApp.tree).includes('Synthetic walk'))
    assert.ok(findOne(wanderApp.tree, (n) => hasClass(n, 'kin-stale')))
    wanderApp.unmount()

    // Creations keeps open artifact preview mounted on transient poll error.
    fail = false
    const wishesApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: makeHomeFixture(), place: 'wishes', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await wishesApp.flush()
    findButton(wishesApp.tree, 'a.txt').props.onClick()
    await wishesApp.flush()
    assert.ok(textOf(wishesApp.tree).includes('Craft preview text'))
    fail = true
    env.fireFocus()
    await wishesApp.flush()
    assert.ok(textOf(wishesApp.tree).includes('Craft preview text'))
    assert.ok(findOne(wishesApp.tree, (n) => hasClass(n, 'kin-stale')))
    wishesApp.unmount()
  })

  it('Settings provides retry on initial error and preserves Persona, People, Channels, Health, and Now on refresh error', async () => {
    let settingsFail = true
    let channelsFail = false
    let peopleFail = false
    let healthFail = false

    const settingsPayload = {
      persona: 'Initial synthetic persona',
      features: { dreams: true, diary_replies: false, sealed_entries: true, anniversaries: false, window_notes: false, recall_admission: false },
      models: {
        lanes: { chat: { routes: [], fallback: null, last: null }, task: { routes: [], fallback: null, last: null } },
        catalog: [],
      },
      dataDir: '/synthetic/data',
    }

    globalThis.fetch = async (url) => {
      if (url.startsWith('api/kin/settings')) {
        if (settingsFail) return { ok: false, status: 500, statusText: 'Error', json: async () => ({ error: 'Settings unavailable' }) }
        return { ok: true, status: 200, json: async () => settingsPayload }
      }
      if (url === 'api/kin/traits') return { ok: true, status: 200, json: async () => ({ traits: [] }) }
      if (url === 'api/kin/talk') return { ok: true, status: 200, json: async () => ({ held: 0, replyChoice: 'always', energy: { enabled: false } }) }
      if (url === 'api/kin/channels') {
        if (channelsFail) return { ok: false, status: 503, statusText: 'Error', json: async () => ({ error: 'Channels blip' }) }
        return { ok: true, status: 200, json: async () => ({ wechat: null, feishu: null, voice: null, hasDeepSeekKey: false }) }
      }
      if (url === 'api/kin/people') {
        if (peopleFail) return { ok: false, status: 503, statusText: 'Error', json: async () => ({ error: 'People blip' }) }
        return { ok: true, status: 200, json: async () => ({ people: [{ id: 'person:person_a', name: '小光', proactive: true, accounts: {} }], groups: [], strangers: [] }) }
      }
      if (url === 'api/kin/health') {
        if (healthFail) return { ok: false, status: 503, statusText: 'Error', json: async () => ({ error: 'Health blip' }) }
        return { ok: true, status: 200, json: async () => ({ frozen: null, problems: [], resolved: [], checked: {}, days: [], now: { replying: false, delivering: false, rounds: [], lastMinute: null }, replies: [] }) }
      }
      if (url === 'api/kin/contact') return { ok: true, status: 200, json: async () => ({ rules: { enabled: true, quietStart: 23, quietEnd: 7, maxPerDay: 3, minGapMinutes: 30, waitForReply: true, timeZone: 'UTC' }, status: {}, activity: {}, alerts: [], deliveries: [], people: {} }) }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    // 1. Settings initial load failure renders working "重试" button (not a dead-end).
    const settingsApp = fakeReact.mount(() => fakeReact.jsx(settingsMod.Settings, {}))
    await settingsApp.flush()
    assert.ok(textOf(settingsApp.tree).includes('Settings unavailable'))
    const retryBtn = findButton(settingsApp.tree, '重试')
    assert.ok(retryBtn, 'Settings error screen must provide a 重试 button')

    settingsFail = false
    retryBtn.props.onClick()
    await settingsApp.flush()
    const personaBox = findOne(settingsApp.tree, (n) => hasClass(n, 'kin-persona'))
    assert.ok(personaBox)
    personaBox.props.onChange({ target: { value: 'Unsaved persona edits' } })
    await settingsApp.flush()
    assert.equal(findOne(settingsApp.tree, (n) => hasClass(n, 'kin-persona')).props.value, 'Unsaved persona edits')

    // Simulate settings refresh error while on models tab -> keeps tabs/view mounted with StaleBanner.
    findButton(settingsApp.tree, '模型与权限').props.onClick()
    await settingsApp.flush()
    settingsFail = true
    findButton(settingsApp.tree, '刷新模型目录').props.onClick()
    await settingsApp.flush()
    assert.ok(findOne(settingsApp.tree, (n) => hasClass(n, 'kin-stale')))
    assert.ok(textOf(settingsApp.tree).includes('她用的模型'))
    settingsApp.unmount()

    // 2. People preserves unsaved draft on error, and shows retry on initial failure.
    peopleFail = true
    const peopleErrApp = fakeReact.mount(() => fakeReact.jsx(peopleMod.People, {}))
    await peopleErrApp.flush()
    assert.ok(findButton(peopleErrApp.tree, '重试'))
    peopleFail = false
    findButton(peopleErrApp.tree, '重试').props.onClick()
    await peopleErrApp.flush()
    const nameInput = findOne(peopleErrApp.tree, (n) => n.type === 'input' && n.props['aria-label'] === '名字')
    nameInput.props.onChange({ target: { value: 'Edited synthetic name' } })
    await peopleErrApp.flush()
    assert.equal(findOne(peopleErrApp.tree, (n) => n.type === 'input' && n.props['aria-label'] === '名字').props.value, 'Edited synthetic name')
    peopleErrApp.unmount()

    // Mounting People with warm SWR cache while background refresh fails preserves live form & shows StaleBanner.
    peopleFail = true
    const peopleCachedApp = fakeReact.mount(() => fakeReact.jsx(peopleMod.People, {}))
    const cachedInput = findOne(peopleCachedApp.tree, (n) => n.type === 'input' && n.props['aria-label'] === '名字')
    assert.ok(cachedInput)
    cachedInput.props.onChange({ target: { value: 'Cached draft survives blip' } })
    await peopleCachedApp.flush()
    assert.equal(findOne(peopleCachedApp.tree, (n) => n.type === 'input' && n.props['aria-label'] === '名字')?.props.value, 'Cached draft survives blip')
    assert.ok(findOne(peopleCachedApp.tree, (n) => hasClass(n, 'kin-stale')))
    peopleCachedApp.unmount()

    // 3. Channels preserves mounted forms across 15s poll failure.
    const chApp = fakeReact.mount(() => fakeReact.jsx(channelsMod.Channels, {}))
    await chApp.flush()
    assert.ok(textOf(chApp.tree).includes('她的声音与听写'))
    channelsFail = true
    env.fireFocus()
    await chApp.flush()
    assert.ok(textOf(chApp.tree).includes('她的声音与听写'))
    assert.ok(findOne(chApp.tree, (n) => hasClass(n, 'kin-stale')))
    chApp.unmount()

    // 4. Health keeps view mounted on background poll error and shows retry on initial failure.
    healthFail = true
    const healthApp = fakeReact.mount(() => fakeReact.jsx(healthMod.Health, {}))
    await healthApp.flush()
    assert.ok(findButton(healthApp.tree, '重试'))
    healthFail = false
    findButton(healthApp.tree, '重试').props.onClick()
    await healthApp.flush()
    assert.ok(textOf(healthApp.tree).includes('一切安好'))
    healthFail = true
    env.fireFocus()
    await healthApp.flush()
    assert.ok(textOf(healthApp.tree).includes('一切安好'))
    assert.ok(findOne(healthApp.tree, (n) => hasClass(n, 'kin-stale')))
    healthApp.unmount()

    // 5. Now renders retry when !home && error, and preserves expanded state when home && error.
    let retryClicks = 0
    let nowProps = { home: undefined, error: 'Mind offline', retry: () => { retryClicks++ }, go: () => {} }
    const nowApp = fakeReact.mount(() => fakeReact.jsx(nowMod.Now, nowProps))
    await nowApp.flush()
    findButton(nowApp.tree, '重试').props.onClick()
    assert.equal(retryClicks, 1)

    nowProps = { home: makeHomeFixture(), error: undefined, retry: () => { retryClicks++ }, go: () => {} }
    nowApp.rerender()
    await nowApp.flush()
    findButton(nowApp.tree, '看看每一样').props.onClick()
    await nowApp.flush()
    assert.ok(findButton(nowApp.tree, '收起'))

    nowProps = { ...nowProps, error: 'Transient poll blip' }
    nowApp.rerender()
    await nowApp.flush()
    assert.ok(findButton(nowApp.tree, '收起'), 'Now expanded UI state must survive transient poll error')
    const nowStale = findOne(nowApp.tree, (n) => hasClass(n, 'kin-stale'))
    assert.ok(nowStale && textOf(nowStale).includes('Transient poll blip'))
    findButton(nowStale, '重试').props.onClick()
    assert.equal(retryClicks, 2)
    nowApp.unmount()
  })
})
