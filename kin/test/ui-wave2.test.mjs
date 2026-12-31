import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-ui-w2-'))
const outDir = join(tempRoot, 'dist')

const FAKE_REACT_SOURCE = `
let currentNode = null
let hookIndex = 0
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
  if (children === undefined) return []
  const list = Array.isArray(children) ? children : [children]
  const out = []
  for (const item of list) {
    if (Array.isArray(item)) out.push(...flatten(item))
    else out.push(item)
  }
  return out
}

function unmountTree(inst) {
  if (!inst) return
  if (inst.children) for (const ch of inst.children) unmountTree(ch)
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
  const inst = reuse ? prev : { kind: 'host', type: vnode.type, key: vnode.key, props: {}, children: [], hostObj: hostFactory ? hostFactory(vnode.type, vnode.props) : { focus() {}, getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 30 } }, animate() {} } }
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
  Fragment, flushSync, useState, useRef, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore,
}
`

let fakeReact
let apiMod
let chatMod
let channelsMod
let settingsMod
let peopleMod
let talkMod
let contactMod
let healthMod
let worldMod
let calendarMod
let nowMod
let richTextMod
let permMod

before(async () => {
  const reactPath = join(tempRoot, 'fake-react.mjs')
  writeFileSync(reactPath, FAKE_REACT_SOURCE)
  await build({
    entryPoints: {
      'fake-react': reactPath,
      api: join(kinRoot, 'src/client/api.ts'),
      Chat: join(kinRoot, 'src/client/Chat.tsx'),
      Channels: join(kinRoot, 'src/client/Channels.tsx'),
      Settings: join(kinRoot, 'src/client/Settings.tsx'),
      People: join(kinRoot, 'src/client/People.tsx'),
      Talk: join(kinRoot, 'src/client/Talk.tsx'),
      Contact: join(kinRoot, 'src/client/Contact.tsx'),
      Health: join(kinRoot, 'src/client/Health.tsx'),
      World: join(kinRoot, 'src/client/World.tsx'),
      Calendar: join(kinRoot, 'src/client/Calendar.tsx'),
      Now: join(kinRoot, 'src/client/Now.tsx'),
      RichText: join(kinRoot, 'src/client/RichText.tsx'),
      Permission: join(kinRoot, 'src/client/steward/Permission.tsx'),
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
  settingsMod = await import(pathToFileURL(join(outDir, 'Settings.js')).href)
  peopleMod = await import(pathToFileURL(join(outDir, 'People.js')).href)
  talkMod = await import(pathToFileURL(join(outDir, 'Talk.js')).href)
  contactMod = await import(pathToFileURL(join(outDir, 'Contact.js')).href)
  healthMod = await import(pathToFileURL(join(outDir, 'Health.js')).href)
  worldMod = await import(pathToFileURL(join(outDir, 'World.js')).href)
  calendarMod = await import(pathToFileURL(join(outDir, 'Calendar.js')).href)
  nowMod = await import(pathToFileURL(join(outDir, 'Now.js')).href)
  richTextMod = await import(pathToFileURL(join(outDir, 'RichText.js')).href)
  permMod = await import(pathToFileURL(join(outDir, 'Permission.js')).href)
})

after(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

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
  const out = []
  walkHosts(tree, (node) => { if (pred(node)) out.push(node) })
  return out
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

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function installBrowserEnv() {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    fetch: globalThis.fetch,
    MediaRecorder: globalThis.MediaRecorder,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  }

  let nextId = 1
  const intervals = new Map()
  const timeouts = new Map()
  const winListeners = new Map()
  const docListeners = new Map()
  const copied = []

  const add = (map) => (ev, fn) => { if (!map.has(ev)) map.set(ev, new Set()); map.get(ev).add(fn) }
  const del = (map) => (ev, fn) => { map.get(ev)?.delete(fn) }

  const fakeSetInterval = (fn, ms) => { const id = nextId++; intervals.set(id, { fn, ms }); return id }
  const fakeClearInterval = (id) => { intervals.delete(id) }

  globalThis.setInterval = fakeSetInterval
  globalThis.clearInterval = fakeClearInterval
  globalThis.window = {
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    setTimeout(fn, ms) { const id = nextId++; timeouts.set(id, { fn, ms }); return id },
    clearTimeout(id) { timeouts.delete(id) },
    addEventListener: add(winListeners),
    removeEventListener: del(winListeners),
  }
  globalThis.document = {
    hidden: false,
    activeElement: { focus() {} },
    hasFocus: () => false, // simulate unfocused side-by-side window!
    addEventListener: add(docListeners),
    removeEventListener: del(docListeners),
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      clipboard: { writeText: async (text) => { copied.push(text) } },
      mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
    },
  })

  return {
    intervals,
    timeouts,
    copied,
    runAllIntervals() { for (const { fn } of [...intervals.values()]) fn() },
    restore() {
      globalThis.window = saved.window
      globalThis.document = saved.document
      globalThis.setInterval = saved.setInterval
      globalThis.clearInterval = saved.clearInterval
      if (saved.navigator) Object.defineProperty(globalThis, 'navigator', saved.navigator)
      else delete globalThis.navigator
      globalThis.fetch = saved.fetch
      globalThis.MediaRecorder = saved.MediaRecorder
    },
  }
}

describe('Wave 2 UI: forms, SWR races, RichText, Chat labels/a11y, and CSS polish', () => {
  let env

  beforeEach(() => {
    apiMod.invalidateApi()
    env = installBrowserEnv()
    globalThis.fetch = async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({}) })
  })

  afterEach(() => {
    env.restore()
  })

  it('Channels hardens voice chips without key, preserves dirty drafts across polling, adds WeChat cancel, and confirms disconnect', async () => {
    let channelData = {
      wechat: { baseUrl: 'https://ilink.example', cdnBaseUrl: 'https://cdn.example', userId: 'u1', status: { state: 'connecting' } },
      feishu: { appId: 'app-1', domain: 'https://open.example', status: { state: 'connected' } },
      voice: { provider: 'local', python: '/opt/py', model: '/opt/m', ffmpeg: '/opt/ff' },
      hasDeepSeekKey: false,
    }
    let channelGets = 0
    let removeCalls = []
    let failFeishuRemove = true

    globalThis.fetch = async (url, init) => {
      if (url === 'api/kin/channels' && (init?.method ?? 'GET') === 'GET') {
        channelGets++
        return { ok: true, status: 200, json: async () => structuredClone(channelData) }
      }
      if (url === 'api/kin/channels/remove') {
        const body = JSON.parse(init.body)
        removeCalls.push(body.id)
        if (body.id === 'feishu' && failFeishuRemove) {
          return { ok: false, status: 500, json: async () => ({ error: 'Feishu disconnect failed' }) }
        }
        return { ok: true, status: 200, json: async () => structuredClone(channelData) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    const app = fakeReact.mount(() => fakeReact.jsx(channelsMod.Channels, {}))
    await app.flush()

    // 1. DeepSeek voice chips are disabled when !hasKey.
    const stellaBtn = findButton(app.tree, '海星')
    assert.equal(stellaBtn.props.disabled, true)

    // 2. WeChat edit mode has "收起" button AND preserves dirty input across 2s polling updates.
    findButton(app.tree, '改地址').props.onClick()
    await app.flush()
    assert.ok(findButton(app.tree, '收起'), 'WeChat edit mode must provide 收起 cancel button')
    const baseInput = findOne(app.tree, (n) => n.type === 'input' && n.props.value === 'https://ilink.example')
    baseInput.props.onChange({ target: { value: 'https://draft.example' } })
    await app.flush()

    // Simulate 2s poll returning updated server state -> dirty draft must NOT be wiped!
    const wechatHead = () => findOne(app.tree, n => hasClass(n, 'kin-channel-head') && textOf(n).startsWith('微信'))
    assert.match(textOf(wechatHead()), /正在连/)
    const beforePoll = channelGets
    channelData = { ...channelData, wechat: { ...channelData.wechat, status: { state: 'connected' } } }
    env.runAllIntervals()
    await app.flush()
    assert.equal(channelGets, beforePoll + 1)
    assert.match(textOf(wechatHead()), /连上了/)
    assert.equal(findOne(app.tree, (n) => n.type === 'input' && n.props.placeholder.includes('iLink'))?.props.value, 'https://draft.example')

    // 3. Clicking "断开" requires confirmation before calling API; Feishu rejection is surfaced cleanly.
    const disconnectBtns = findAll(app.tree, (n) => n.type === 'button' && textOf(n) === '断开')
    assert.equal(disconnectBtns.length, 2)
    disconnectBtns[1].props.onClick() // Feishu "断开"
    await app.flush()
    assert.equal(removeCalls.length, 0, 'disconnect must require confirmation first')
    findButton(app.tree, '确认断开').props.onClick()
    await app.flush()
    assert.deepEqual(removeCalls, ['feishu'])
    assert.ok(textOf(app.tree).includes('Feishu disconnect failed'))
    app.unmount()
  })

  it('Settings rolls back failed model saves, keys tests by effort, disables empty add, and Permission handles unknown presets', async () => {
    let modelSaveFails = true
    const testCalls = []
    globalThis.fetch = async (url, init) => {
      if (url === 'api/kin/settings') {
        return {
          ok: true, status: 200, json: async () => ({
            persona: 'Synthetic persona',
            features: { dreams: false, diary_replies: false, sealed_entries: false, anniversaries: false, window_notes: false, recall_admission: false },
            models: {
              lanes: {
                chat: { routes: [{ provider: 'p1', model: 'm1', effort: 'low' }], fallback: null, last: null },
                task: { routes: [], fallback: null, last: null },
              },
              catalog: [{ id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }, { id: 'm2', name: 'M2' }] }],
            },
            dataDir: '/synthetic',
          }),
        }
      }
      if (url === 'api/kin/models') {
        if (modelSaveFails) return { ok: false, status: 500, json: async () => ({ error: 'Save routes failed' }) }
        return { ok: true, status: 200, json: async () => ({}) }
      }
      if (url === 'api/kin/models/test') {
        const body = JSON.parse(init.body)
        testCalls.push(body)
        return { ok: true, status: 200, json: async () => ({ ok: true, ms: 120 }) }
      }
      if (url === 'api/kin/permission') {
        return { ok: true, status: 200, json: async () => ({ offered: ['workspace-write', 'custom-future-preset'], current: 'workspace-write' }) }
      }
      if (url === 'api/kin/traits') return { ok: true, status: 200, json: async () => ({ traits: [] }) }
      if (url === 'api/kin/talk') return { ok: true, status: 200, json: async () => ({ held: 0, replyChoice: 'always', energy: { enabled: false } }) }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    const app = fakeReact.mount(() => fakeReact.jsx(settingsMod.Settings, { tabRequest: { tab: 'models', id: 1 } }))
    await app.flush()

    // 1. Permission handles unknown preset without throwing TypeError.
    assert.ok(textOf(app.tree).includes('custom-future-preset'))

    // 2. "加上" is disabled when no choice is selected.
    const addBtns = findAll(app.tree, (n) => n.type === 'button' && textOf(n) === '加上')
    assert.equal(addBtns[0].props.disabled, true)

    // 3. Test route stores result keyed by effort, and deleting route rolls back on POST failure.
    findButton(app.tree, '测一下').props.onClick()
    await app.flush()
    assert.equal(testCalls.length, 1)
    assert.ok(textOf(app.tree).includes('通了'))

    findOne(app.tree, (n) => n.type === 'button' && n.props['aria-label'] === '去掉这条路线').props.onClick()
    await app.flush()
    assert.ok(textOf(app.tree).includes('Save routes failed'))
    assert.ok(textOf(app.tree).includes('P1 · M1'), 'failed route mutation must roll back optimistic state')
    app.unmount()
  })

  it('People deduplicates stranger adopt, renders errors in .kin-error, and Health clears error on subsequent success', async () => {
    let peopleSaveFail = true
    let healthCheckFail = true

    globalThis.fetch = async (url, init) => {
      if (url === 'api/kin/people') {
        if (init?.method === 'POST') {
          if (peopleSaveFail) return { ok: false, status: 400, json: async () => ({ error: 'Duplicate contact name' }) }
          return { ok: true, status: 200, json: async () => ({}) }
        }
        return {
          ok: true, status: 200, json: async () => ({
            people: [{ id: 'person:person_a', name: '小光', proactive: true, accounts: {} }],
            groups: [],
            strangers: [{ transport: 'wechat', chat: 'c1', kind: 'direct', sender: 'wx_new', senderName: '新人', at: '2026-01-01T00:00:00Z' }],
          }),
        }
      }
      if (url === 'api/kin/health') {
        return { ok: true, status: 200, json: async () => ({ frozen: null, problems: [], resolved: [], checked: {}, days: [], now: { replying: false, delivering: false, rounds: [], lastMinute: null }, replies: [] }) }
      }
      if (url === 'api/kin/health/check') {
        if (healthCheckFail) return { ok: false, status: 500, json: async () => ({ error: 'Check temporarily failed' }) }
        return { ok: true, status: 200, json: async () => ({}) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    const pApp = fakeReact.mount(() => fakeReact.jsx(peopleMod.People, {}))
    await pApp.flush()
    const adoptBtn = findButton(pApp.tree, '认识这个人')
    adoptBtn.props.onClick()
    adoptBtn.props.onClick() // rapid double-click must deduplicate
    await pApp.flush()
    const nameInputs = findAll(pApp.tree, (n) => n.type === 'input' && n.props['aria-label'] === '名字')
    assert.equal(nameInputs.length, 2, 'double-clicking adopt must add stranger only once')

    findButton(pApp.tree, '保存').props.onClick()
    await pApp.flush()
    const errSpan = findOne(pApp.tree, (n) => hasClass(n, 'kin-error'))
    assert.ok(errSpan && textOf(errSpan).includes('Duplicate contact name'))
    pApp.unmount()

    // Health clears problem on subsequent successful check.
    const hApp = fakeReact.mount(() => fakeReact.jsx(healthMod.Health, {}))
    await hApp.flush()
    findButton(hApp.tree, '现在自检').props.onClick()
    await hApp.flush()
    assert.ok(textOf(hApp.tree).includes('Check temporarily failed'))
    healthCheckFail = false
    findButton(hApp.tree, '现在自检').props.onClick()
    await hApp.flush()
    assert.equal(findOne(hApp.tree, (n) => hasClass(n, 'kin-error')), undefined)
    hApp.unmount()
  })

  it('SWR polling stays alive on unfocused visible windows, Recall ignores out-of-order responses, Letters surfaces real errors, and Creations renders .md with RichText', async () => {
    let pollCalls = 0
    let recallFirst = deferred()
    let recallSecond = deferred()
    let recallCount = 0
    let mdFail = true
    let markdown = '## 标题\n- **重点**内容'

    globalThis.fetch = async (url, init) => {
      if (url === 'api/kin/dreams') {
        pollCalls++
        return { ok: true, status: 200, json: async () => ({ generation_enabled: true, dreams: [] }) }
      }
      if (url === 'api/kin/recall') {
        recallCount++
        return recallCount === 1 ? recallFirst.promise : recallSecond.promise
      }
      if (url === 'api/kin/letters') {
        if (init?.method === 'POST') return { ok: false, status: 400, json: async () => ({ error: '信件超过字数上限' }) }
        return { ok: true, status: 200, json: async () => ({ enabled: true, items: [] }) }
      }
      if (url === 'api/kin/creations') {
        return { ok: true, status: 200, json: async () => ({ creations: [{ id: 'c1', plan_id: 'p1', title: '笔记', finished_at: '2026-01-01T00:00:00Z', artifacts: [{ path: 'note.md', name: 'note.md', bytes: 32 }] }] }) }
      }
      if (url.startsWith('api/kin/creations/file')) {
        if (mdFail) return { ok: false, status: 500, text: async () => '' }
        return { ok: true, status: 200, text: async () => markdown }
      }
      if (url === 'api/kin/outing') return { ok: true, status: 200, json: async () => ({ exploration: { current: null, last: null, beat: null }, creation: { current: null, last: null, beat: null } }) }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    // 1. Side-by-side unfocused window (document.hidden === false, document.hasFocus() === false) still polls!
    const dApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: { overview: {}, state: { dimensions: {}, dimension_groups: [], desires: [], concerns: [] }, liveness: {}, plans: [], heartbeat: {}, nextReview: null, chat: null },
      place: 'dreams', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await dApp.flush()
    assert.equal(pollCalls, 1)
    env.runAllIntervals()
    await dApp.flush()
    assert.equal(pollCalls, 2, 'useApi must keep polling when visible even if window is unfocused')
    dApp.unmount()

    // 2. Recall ignores stale out-of-order response.
    const rApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: undefined, place: 'memories', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    const searchInput = findOne(rApp.tree, (n) => n.type === 'input')
    searchInput.props.onChange({ target: { value: 'old query' } })
    await rApp.flush()
    findOne(rApp.tree, (n) => n.type === 'input').props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false } })
    await rApp.flush()
    findOne(rApp.tree, (n) => n.type === 'input').props.onChange({ target: { value: 'new query' } })
    await rApp.flush()
    findOne(rApp.tree, (n) => n.type === 'input').props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false } })
    await rApp.flush()

    recallSecond.resolve({ ok: true, status: 200, json: async () => ({ memories: [{ id: 'm2', text: 'Fresh memory', at: null, who: '你', basis: null }] }) })
    await rApp.flush()
    assert.ok(textOf(rApp.tree).includes('Fresh memory'))
    recallFirst.resolve({ ok: true, status: 200, json: async () => ({ memories: [{ id: 'm1', text: 'Stale memory', at: null, who: '你', basis: null }] }) })
    await rApp.flush()
    assert.ok(textOf(rApp.tree).includes('Fresh memory'))
    assert.equal(textOf(rApp.tree).includes('Stale memory'), false)
    rApp.unmount()

    // 3. LettersView surfaces actual server error message.
    const lApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: undefined, place: 'letters', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await lApp.flush()
    findOne(lApp.tree, (n) => n.type === 'textarea').props.onChange({ target: { value: '测试信件' } })
    await lApp.flush()
    findButton(lApp.tree, '封').props.onClick()
    await lApp.flush()
    assert.ok(textOf(lApp.tree).includes('信件超过字数上限'))
    lApp.unmount()

    // 4. Creations allows retry after text error and renders .md with RichText + raw toggle.
    const cApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: { overview: {}, state: { dimensions: {}, dimension_groups: [], desires: [], concerns: [] }, liveness: {}, plans: [], heartbeat: {}, nextReview: null, chat: null },
      place: 'wishes', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await cApp.flush()
    findButton(cApp.tree, 'note.md').props.onClick()
    await cApp.flush()
    assert.ok(textOf(cApp.tree).includes('没能打开这件文件'))
    mdFail = false
    findButton(cApp.tree, '重试').props.onClick()
    await cApp.flush()
    assert.ok(findOne(cApp.tree, (n) => hasClass(n, 'kin-rt')), '.md artifact should render with RichText')
    assert.ok(findOne(cApp.tree, (n) => n.type === 'strong' && textOf(n) === '重点'))
    findButton(cApp.tree, '查看源码').props.onClick()
    await cApp.flush()
    assert.ok(findOne(cApp.tree, (n) => hasClass(n, 'kin-creation-text')))
    findButton(cApp.tree, 'note.md').props.onClick()
    await cApp.flush()
    markdown = '## 第二版'
    findButton(cApp.tree, 'note.md').props.onClick()
    await cApp.flush()
    assert.equal(textOf(findOne(cApp.tree, (n) => hasClass(n, 'kin-creation-text'))), markdown)
    cApp.unmount()
  })

  it('RichText handles CRLF, c++ fences, unclosed streaming fences, single-newline headings/lists, tables, balanced-paren URLs, nested emphasis, and copy button', async () => {
    const sample = [
      '### 标题\r\n- **粗体含 `code` 和 *斜体***\r\n- ~~旧内容~~ [Wiki](https://en.wikipedia.org/wiki/C_(programming_language))\r\n(参考 https://example.com/path_(1))\r\n\r\n| 项 | 值 |\r\n| --- | --- |\r\n| A | 1 |\r\n\r\n```c++\r\nint x = 1;\r\n```\r\n```python\r\nprint("streaming")',
    ].join('')

    const app = fakeReact.mount(() => fakeReact.jsx(richTextMod.RichText, { text: sample }))
    assert.ok(findOne(app.tree, (n) => hasClass(n, 'kin-rt-h') && textOf(n) === '标题'))
    assert.ok(findOne(app.tree, (n) => n.type === 'strong'))
    assert.ok(findOne(app.tree, (n) => n.type === 'em' && textOf(n) === '斜体'))
    assert.ok(findOne(app.tree, (n) => n.type === 'del' && textOf(n) === '旧内容'))
    assert.ok(findOne(app.tree, (n) => n.type === 'table'))

    const links = findAll(app.tree, (n) => n.type === 'a')
    assert.equal(links[0].props.href, 'https://en.wikipedia.org/wiki/C_(programming_language)')
    assert.equal(links[1].props.href, 'https://example.com/path_(1)')

    const pres = findAll(app.tree, (n) => n.type === 'pre')
    assert.equal(pres.length, 2, 'should render both closed c++ fence and unclosed streaming python fence')
    assert.ok(textOf(pres[0]).includes('c++'))
    assert.ok(textOf(pres[1]).includes('python'))

    // Copy code block button writes code text to clipboard.
    const copyBtn = findOne(pres[0], (n) => hasClass(n, 'kin-rt-copy'))
    copyBtn.props.onClick()
    await app.flush()
    assert.deepEqual(env.copied, ['int x = 1;'])
    app.unmount()
  })

  it('Chat actOf maps kin_background, report_private_moment, and kin_remind; VoiceBubble enforces single-active playback + keyboard seek; Now/Calendar polish', async () => {
    // 1. Friendly tool labels in actOf().
    assert.equal(chatMod.actOf('kin_background', JSON.stringify({ title: '整理资料' })), '交给后台去办了：整理资料')
    assert.equal(chatMod.actOf('report_private_moment', '{}'), '记下了此刻的心动')
    assert.equal(chatMod.actOf('kin_remind', JSON.stringify({ text: '喝水' })), '定了个提醒：喝水')
    assert.equal(chatMod.actOf('ext_device_status', '{}'), '看了看设备在线状态')
    assert.equal(chatMod.actOf('ext_device_usage', '{}'), '看了看应用使用时长')
    assert.equal(chatMod.actOf('ext_health_get_sleep', '{}'), '看了看睡眠记录')
    assert.equal(chatMod.actOf('ext_health_get_heart_rate_daily', '{}'), '看了看心率记录')
    assert.equal(chatMod.actOf('ext_health_get_steps', '{}'), '看了看步数记录')
    assert.equal(chatMod.actOf('ext_other_tool', '{}'), '查了一下外部状态')

    // 2. Single-active VoiceBubble playback & keyboard seek.
    const audios = []
    let firstPausedAtSecondPlay
    const makeAudioHost = () => {
      const a = {
        paused: true,
        currentTime: 0,
        playCalls: 0,
        pauseCalls: 0,
        async play() {
          if (this === audios[1]) firstPausedAtSecondPlay = audios[0].paused
          this.playCalls++
          this.paused = false
        },
        pause() { this.paused = true; this.pauseCalls++ },
      }
      audios.push(a)
      return a
    }
    const vbApp = fakeReact.mount(
      () => fakeReact.jsxs(fakeReact.Fragment, {
        children: [
          fakeReact.jsx(chatMod.VoiceBubble, { src: 'a.ogg', words: '第一条' }, 'v1'),
          fakeReact.jsx(chatMod.VoiceBubble, { src: 'b.ogg', words: '第二条' }, 'v2'),
        ],
      }),
      { hostFactory: (type) => (type === 'audio' ? makeAudioHost() : {}) },
    )
    const audioEls = findAll(vbApp.tree, (n) => n.type === 'audio')
    const playBtns = findAll(vbApp.tree, (n) => hasClass(n, 'kin-voice-play'))
    const sliders = findAll(vbApp.tree, (n) => n.props.role === 'slider')
    audioEls[0].props.onLoadedMetadata({ currentTarget: { duration: 20 } })
    await vbApp.flush()
    playBtns[0].props.onClick()
    assert.equal(audios[0].playCalls, 1)
    assert.equal(audios[0].paused, false)
    assert.equal(audios[0].pauseCalls, 0)
    playBtns[1].props.onClick()
    assert.equal(audios[1].playCalls, 1)
    assert.equal(firstPausedAtSecondPlay, true)
    assert.equal(audios[1].paused, false)
    assert.equal(audios[0].paused, true)
    assert.equal(audios[0].pauseCalls, 1, 'playing second VoiceBubble must pause first')

    sliders[0].props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
    await vbApp.flush()
    assert.equal(audios[0].currentTime, 5)
    vbApp.unmount()

    // 3. Now avoids empty <ul> when easingConcerns is empty yet easingOmitted > 0, and Gauge exposes aria-expanded.
    let openedHealth = 0
    globalThis.fetch = async (url) => {
      if (url === 'api/kin/health') {
        return { ok: true, status: 200, json: async () => ({ frozen: { since: '2026-01-01T00:00:00Z' }, problems: [], resolved: [], checked: {}, days: [], now: { replying: false, delivering: false, rounds: [], lastMinute: null }, replies: [] }) }
      }
      if (url.startsWith('api/kin/calendar')) {
        const tomorrow = new Date(Date.now() + 86_400_000).toISOString()
        return { ok: true, status: 200, json: async () => ({ items: [{ id: 't1', kind: 'reminder', title: '明天的事', at: tomorrow, done: false }], partial: false }) }
      }
      return { ok: true, status: 200, json: async () => ({ work: [], people: {}, status: {}, activity: {}, alerts: [], deliveries: [], rules: { enabled: false, quietStart: 23, quietEnd: 7, maxPerDay: 3, minGapMinutes: 30, waitForReply: true, timeZone: 'UTC' } }) }
    }
    const home = {
      overview: { affect_layers: { feeling: '平静' } },
      state: {
        dimensions: { mood: { label: '心情', group: 'core', value: 70, baseline: 60, reason: 'Synthetic reason' } },
        dimension_groups: [{ id: 'core', label: '心情', members: ['mood'] }],
        desires: [],
        concerns: [],
        easing_omitted: 3,
      },
      liveness: {},
      plans: [],
      heartbeat: {},
      nextReview: null,
      chat: null,
    }
    const nowApp = fakeReact.mount(() => fakeReact.jsx(nowMod.Now, { home, go: () => {}, openHealth: () => { openedHealth++ } }))
    await nowApp.flush()
    // Today strip shows upcoming tomorrow item even when today is empty!
    assert.ok(textOf(nowApp.tree).includes('明天的事'))
    // HealthNote button jumps to health settings!
    const healthBtn = findOne(nowApp.tree, (n) => n.type === 'button' && hasClass(n, 'kin-health-note'))
    assert.ok(healthBtn)
    healthBtn.props.onClick()
    assert.equal(openedHealth, 1)
    // Gauge has aria-expanded.
    const gauge = findOne(nowApp.tree, (n) => hasClass(n, 'kin-gauge'))
    assert.equal(gauge.props['aria-expanded'], false)
    // Expanding easing concerns with easingConcerns.length === 0 must NOT emit empty <ul>.
    findButton(nowApp.tree, '还有 3 件').props.onClick()
    await nowApp.flush()
    assert.equal(findOne(nowApp.tree, (n) => hasClass(n, 'kin-list-easing')), undefined)
    assert.ok(textOf(nowApp.tree).includes('其余 3 件'))
    nowApp.unmount()

    // 4. CSS invariants: aligned 859.98px breakpoint, dead selectors removed, dark-mode code surfaces & WCAG vars present.
    const kinCss = readFileSync(join(kinRoot, 'src/client/kin.css'), 'utf8')
    const talkCss = readFileSync(join(kinRoot, 'src/client/talk.css'), 'utf8')
    const contactCss = readFileSync(join(kinRoot, 'src/client/contact.css'), 'utf8')
    assert.ok(kinCss.includes('@container (max-width: 859.98px)'))
    assert.ok(kinCss.includes('.kin-tile[data-tile="wishes"] .kin-tile-fresh'))
    assert.ok(kinCss.includes('--kin-danger:'))
    assert.ok(kinCss.includes('body[data-ds-dark-theme] .kin-rt-pre'))
    assert.equal(talkCss.includes('.kin-proposal'), false)
    assert.equal(contactCss.includes('.kin-audio'), false)
  })
})
