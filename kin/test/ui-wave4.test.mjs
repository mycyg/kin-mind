import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-ui-w4-'))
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

function reconcile(vnode, prev, pendingEffects) {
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
    const children = raw.map((child, i) => reconcile(child, prevChildren[i], pendingEffects))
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
    inst.child = reconcile(rendered, inst.child, pendingEffects)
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
  const inst = reuse ? prev : { kind: 'host', type: vnode.type, key: vnode.key, props: {}, children: [], hostObj: { focus() {}, value: '', getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 30 } }, animate() {} } }
  inst.props = vnode.props ?? {}
  if (inst.props.ref) {
    if (typeof inst.props.ref === 'function') inst.props.ref(inst.hostObj)
    else { inst.props.ref.current = inst.hostObj; inst.refObj = inst.props.ref }
  }
  const raw = flatten(vnode.props?.children)
  const prevChildren = inst.children
  inst.children = raw.map((child, i) => reconcile(child, prevChildren[i], pendingEffects))
  for (let i = raw.length; i < prevChildren.length; i++) unmountTree(prevChildren[i])
  return inst
}

export function mount(renderFn) {
  let tree = null
  let unmounted = false
  let scheduled = false
  const doRender = () => {
    if (unmounted) return
    scheduled = false
    const pendingEffects = []
    tree = reconcile(renderFn(), tree, pendingEffects)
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
let worldMod
let calendarMod
let workMod
let settingsMod
let peopleMod
let contactMod, hostContact
let channelsMod
let nowMod

before(async () => {
  await build({ entryPoints: [join(kinRoot, 'src/contact/index.ts')], outfile: join(outDir, 'host.js'),
    bundle: true, platform: 'node', format: 'esm', packages: 'external' })
  hostContact = (await import(pathToFileURL(join(outDir, 'host.js')).href)).contact
  const reactPath = join(tempRoot, 'fake-react.mjs')
  writeFileSync(reactPath, FAKE_REACT_SOURCE)
  await build({
    entryPoints: {
      'fake-react': reactPath,
      api: join(kinRoot, 'src/client/api.ts'),
      World: join(kinRoot, 'src/client/World.tsx'),
      Calendar: join(kinRoot, 'src/client/Calendar.tsx'),
      Work: join(kinRoot, 'src/client/steward/Work.tsx'),
      Settings: join(kinRoot, 'src/client/Settings.tsx'),
      People: join(kinRoot, 'src/client/People.tsx'),
      Contact: join(kinRoot, 'src/client/Contact.tsx'),
      Channels: join(kinRoot, 'src/client/Channels.tsx'),
      Now: join(kinRoot, 'src/client/Now.tsx'),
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
  worldMod = await import(pathToFileURL(join(outDir, 'World.js')).href)
  calendarMod = await import(pathToFileURL(join(outDir, 'Calendar.js')).href)
  workMod = await import(pathToFileURL(join(outDir, 'Work.js')).href)
  settingsMod = await import(pathToFileURL(join(outDir, 'Settings.js')).href)
  peopleMod = await import(pathToFileURL(join(outDir, 'People.js')).href)
  contactMod = await import(pathToFileURL(join(outDir, 'Contact.js')).href)
  channelsMod = await import(pathToFileURL(join(outDir, 'Channels.js')).href)
  nowMod = await import(pathToFileURL(join(outDir, 'Now.js')).href)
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

function installEnv() {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    localStorage: globalThis.localStorage,
    Notification: globalThis.Notification,
    FileReader: globalThis.FileReader,
  }
  let nextId = 1
  const intervals = new Map()
  const storage = new Map()

  const fakeSetInterval = (fn, ms) => { const id = nextId++; intervals.set(id, { fn, ms }); return id }
  const fakeClearInterval = (id) => { intervals.delete(id) }
  globalThis.setInterval = fakeSetInterval
  globalThis.clearInterval = fakeClearInterval
  globalThis.window = {
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    setTimeout: (fn) => { fn(); return nextId++ },
    clearTimeout: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.document = {
    hidden: false,
    activeElement: { focus() {} },
    hasFocus: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)) },
    removeItem: (k) => { storage.delete(k) },
  }
  globalThis.Notification = class FakeNotification {
    static permission = 'granted'
    static async requestPermission() { return 'granted' }
  }
  globalThis.FileReader = class FakeFileReader {
    readAsDataURL(file) {
      this.result = `data:${file.type || 'image/png'};base64,AAAA`
      queueMicrotask(() => this.onload?.())
    }
  }

  return {
    storage,
    runAllIntervals() { for (const { fn } of [...intervals.values()]) fn() },
    restore() {
      globalThis.window = saved.window
      globalThis.document = saved.document
      globalThis.fetch = saved.fetch
      globalThis.setInterval = saved.setInterval
      globalThis.clearInterval = saved.clearInterval
      globalThis.localStorage = saved.localStorage
      globalThis.Notification = saved.Notification
      globalThis.FileReader = saved.FileReader
    },
  }
}

describe('Wave 4 UI: World summary, Memes, Calendar routines/edit, WindowNotes, Memory hygiene, Explore controls, Work, and Settings', () => {
  let env

  beforeEach(() => {
    apiMod.invalidateApi()
    env = installEnv()
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })
  })

  afterEach(() => {
    env.restore()
  })

  it('World Collection uses single /api/kin/world/summary poll and falls back to /api/kin/diary on legacy responses', async () => {
    const requested = []
    let summaryGets = 0, diaryCount = 12
    globalThis.fetch = async (url, init) => {
      requested.push(url)
      if (url === 'api/kin/world/summary' && (init?.method ?? 'GET') === 'GET') {
        summaryGets++
        return {
          ok: true, status: 200, json: async () => ({
            diary: { count: diaryCount, latest: new Date().toISOString() },
            dreams: { count: 4 },
            letters: { pending: 2, ready: 1, opened: 3 },
            wander: { count: 7 },
            creations: { count: 3, fresh: true },
            windowNotes: { count: 9, enabled: true },
            memes: { count: 40 },
          }),
        }
      }
      return { ok: true, status: 200, json: async () => ({ items: [] }) }
    }

    const app = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: { overview: {}, state: { dimensions: {}, dimension_groups: [], desires: [], concerns: [] }, liveness: {}, plans: [], heartbeat: {}, nextReview: null, chat: null },
      place: undefined, go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await app.flush()
    assert.equal(summaryGets, 1)
    assert.equal(requested.includes('api/kin/diary'), false, 'should not fire separate diary poll when summary is available')
    assert.equal(requested.includes('api/kin/dreams'), false)
    assert.equal(requested.includes('api/kin/letters'), false)
    assert.equal(requested.includes('api/kin/explore'), false)
    assert.equal(requested.includes('api/kin/creations'), false)
    const text = textOf(app.tree)
    assert.ok(text.includes('12 页'))
    assert.ok(text.includes('9 段小记'))
    assert.ok(text.includes('40 张表情'))
    assert.ok(text.includes('1 封可以拆了'))

    diaryCount = 17
    env.runAllIntervals()
    await app.flush()
    assert.equal(summaryGets, 2)
    assert.ok(textOf(app.tree).includes('17 页'))
    assert.equal(textOf(app.tree).includes('12 页'), false)
    assert.equal(requested.includes('api/kin/diary'), false)
    app.unmount()

    // Graceful fallback when /api/kin/world/summary returns legacy empty object {}.
    apiMod.invalidateApi()
    requested.length = 0
    globalThis.fetch = async (url) => {
      requested.push(url)
      if (url === 'api/kin/world/summary') return { ok: true, status: 200, json: async () => ({}) }
      if (url === 'api/kin/diary') return { ok: true, status: 200, json: async () => ({ entries: [], total: 65, cursor: 30, replies: 'disabled' }) }
      return { ok: true, status: 200, json: async () => ({ items: [] }) }
    }
    const legacyApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: { overview: {}, state: { dimensions: {}, dimension_groups: [], desires: [], concerns: [] }, liveness: {}, plans: [], heartbeat: {}, nextReview: null, chat: null },
      place: undefined, go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await legacyApp.flush()
    assert.ok(requested.includes('api/kin/diary'))
    assert.ok(textOf(legacyApp.tree).includes('65 页'))
    legacyApp.unmount()
  })

  it('Meme Library Manager supports search, preview Viewer, edit, two-step delete, and FileReader upload', async () => {
    const posts = []
    globalThis.fetch = async (url, init) => {
      if (url === 'api/kin/memes' && init?.method === 'POST') {
        posts.push(JSON.parse(init.body))
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      if (url === 'api/kin/memes') {
        return {
          ok: true, status: 200, json: async () => ({
            items: [
              { id: 'm1', file: 'cat.webp', url: 'api/kin/media?file=memes/cat.webp', description: '摸鱼发呆', tags: ['摸鱼', '猫'], useCount: 5, width: 512, height: 512, animated: true },
              { id: 'm2', file: 'tea.png', url: 'api/kin/media?file=memes/tea.png', description: '喝茶围观', tags: ['吃瓜'], useCount: 1 },
            ],
          }),
        }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    const app = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: undefined, place: 'memes', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await app.flush()
    assert.ok(textOf(app.tree).includes('摸鱼发呆'))
    assert.ok(textOf(app.tree).includes('喝茶围观'))

    // Filter by tag.
    findOne(app.tree, (n) => n.props['aria-label'] === '搜索表情包').props.onChange({ target: { value: '吃瓜' } })
    await app.flush()
    assert.equal(textOf(app.tree).includes('摸鱼发呆'), false)
    assert.ok(textOf(app.tree).includes('喝茶围观'))

    // Clear filter and open preview Viewer.
    findOne(app.tree, (n) => n.props['aria-label'] === '搜索表情包').props.onChange({ target: { value: '' } })
    await app.flush()
    findOne(app.tree, (n) => n.props['aria-label']?.includes('摸鱼发呆')).props.onClick()
    await app.flush()
    assert.ok(findOne(app.tree, (n) => n.props.role === 'dialog' && n.props['aria-modal'] === 'true'))
    findOne(app.tree, (n) => n.props['aria-label'] === '收起图片').props.onClick({ stopPropagation() {} })
    await app.flush()

    // Edit first sticker.
    findButton(app.tree, '编辑').props.onClick()
    await app.flush()
    findOne(app.tree, (n) => n.props['aria-label'] === '修改描述').props.onChange({ target: { value: '上班摸鱼' } })
    findOne(app.tree, (n) => n.props['aria-label'] === '修改标签').props.onChange({ target: { value: '摸鱼, 开心' } })
    await app.flush()
    findButton(app.tree, '保存').props.onClick()
    await app.flush()
    assert.deepEqual(posts[0], { action: 'update', id: 'm1', description: '上班摸鱼', tags: ['摸鱼', '开心'] })

    // Two-step delete.
    findButton(app.tree, '删除').props.onClick()
    await app.flush()
    assert.equal(posts.length, 1, 'must confirm before delete')
    findButton(app.tree, '确认删除').props.onClick()
    await app.flush()
    assert.deepEqual(posts[1], { action: 'delete', id: 'm1' })

    // Upload new sticker.
    findButton(app.tree, '上传表情').props.onClick()
    await app.flush()
    findOne(app.tree, (n) => n.props['aria-label'] === '选择表情图片').props.onChange({ target: { files: [{ name: 'wave.png', type: 'image/png' }] } })
    findOne(app.tree, (n) => n.props['aria-label'] === '表情描述').props.onChange({ target: { value: '招手打招呼' } })
    findOne(app.tree, (n) => n.props['aria-label'] === '表情标签').props.onChange({ target: { value: '你好' } })
    await app.flush()
    findButton(app.tree, '收进图库').props.onClick()
    await app.flush()
    assert.equal(posts[2].action, 'upload')
    assert.equal(posts[2].filename, 'wave.png')
    assert.equal(posts[2].dataUrl, 'data:image/png;base64,AAAA')
    assert.deepEqual(posts[2].tags, ['你好'])
    app.unmount()
  })

  it('shows and changes the intended routine state while the scheduler stays frozen', async () => {
    const today = calendarMod.dayKey(new Date())
    const routine = { id: 'daily', title: '晨间计划', rule: 'daily 08:00', active: false, frozen: true, desiredActive: true }
    const posted = []
    globalThis.fetch = async (_, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body)
        posted.push(body.active)
        routine.desiredActive = body.active
      }
      return Response.json({ items: [], partial: false, routines: [routine] })
    }
    const app = fakeReact.mount(() => fakeReact.jsx(calendarMod.CalendarView, { go() {}, day: today, talk() {} }))
    await app.flush()
    const toggle = () => findOne(app.tree, n => n.props.role === 'switch' && n.props['aria-label'].includes('晨间计划'))
    assert.ok(toggle().props['aria-checked'])
    assert.match(textOf(app.tree), /解冻后恢复/)
    toggle().props.onClick()
    await app.flush()
    assert.equal(toggle().props['aria-checked'], false)
    assert.match(textOf(app.tree), /解冻后保持暂停/)
    toggle().props.onClick()
    await app.flush()
    assert.deepEqual(posted, [false, true])
    app.unmount()
  })

  it('CalendarView supports routines CRUD/toggle and in-place entry editing', async () => {
    const today = calendarMod.dayKey(new Date())
    const posts = []
    globalThis.fetch = async (url, init) => {
      if (url === 'api/kin/calendar' && init?.method === 'POST') {
        posts.push(JSON.parse(init.body))
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      if (url.startsWith('api/kin/calendar')) {
        return {
          ok: true, status: 200, json: async () => ({
            items: [{ id: 'd-item', kind: 'daily', daily: 'daily-1', title: '读半小时书', at: today + 'T10:30:00', remindBeforeMinutes: 15, done: false }],
            partial: false,
            routines: [{ id: 'rt-1', title: '早起拉伸', rule: 'FREQ=DAILY;BYHOUR=8;BYMINUTE=0', label: '每天 08:00', active: true, recipient: 'own', recipientLabel: 'Kin 自己' }],
          }),
        }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    const app = fakeReact.mount(() => fakeReact.jsx(calendarMod.CalendarView, { go: () => {}, day: today, talk: () => {} }))
    await app.flush()
    assert.ok(textOf(app.tree).includes('早起拉伸'))

    // Toggle routine active switch.
    findOne(app.tree, (n) => n.props.role === 'switch' && n.props['aria-label'].includes('早起拉伸')).props.onClick()
    await app.flush()
    assert.deepEqual(posts[0], { kind: 'routine', action: 'toggle', id: 'rt-1', active: false })

    // Create new routine.
    findButton(app.tree, '加一条例行').props.onClick()
    await app.flush()
    findOne(app.tree, (n) => n.props['aria-label'] === '新例行标题').props.onChange({ target: { value: '晚安复盘' } })
    await app.flush()
    findButton(app.tree, '添加').props.onClick()
    await app.flush()
    assert.equal(posts[1].kind, 'routine')
    assert.equal(posts[1].action, 'create')
    assert.equal(posts[1].title, '晚安复盘')

    // In-place edit on daily entry.
    findOne(app.tree, (n) => n.props['aria-label'] === '编辑「读半小时书」').props.onClick()
    await app.flush()
    const time = findOne(app.tree, (n) => n.props['aria-label'] === '编辑时间')
    assert.ok(time.props.value)
    time.props.onChange({ target: { value: '' } })
    await app.flush()
    findOne(app.tree, (n) => n.props['aria-label'] === '编辑标题').props.onChange({ target: { value: '读一小时书' } })
    await app.flush()
    findButton(app.tree, '保存').props.onClick()
    await app.flush()
    assert.equal(posts[2].kind, 'edit')
    assert.equal(posts[2].id, 'daily-1')
    assert.equal(posts[2].entryKind, 'daily')
    assert.equal(posts[2].title, '读一小时书')
    assert.equal(posts[2].at, '')
    assert.equal(posts[2].remindBeforeMinutes, 0)
    app.unmount()
  })

  it('WindowNotes, Memory hygiene (topics + quiet/memorable/2-step delete), Explore controls, and Now drives work cleanly', async () => {
    const posts = []
    globalThis.fetch = async (url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body)
        posts.push({ url, body })
        if (url === 'api/kin/recall') {
          return { ok: true, status: 200, json: async () => ({ memories: [{ id: 'mem-1', text: '聊到喜欢的音乐', at: '2026-01-02T10:00:00Z', who: '你', basis: null, kind: 'record' }] }) }
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      if (url === 'api/kin/window-notes') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            enabled: true,
            notes: [
              { id: 'wn1', summary: '这是我在上一段对话里写给自己的便签，是我自己的想法，不是对方的原话，也不是已经确认的事实：\n这一段聊了好多关于海边的话题', created_at: '2026-01-02T12:00:00Z', exchanges: 14 },
            ],
          }),
        }
      }
      if (url === 'api/kin/memories/topics') {
        return { ok: true, status: 200, json: async () => ({ topics: [{ id: 't1', title: '音乐', count: 6 }] }) }
      }
      if (url === 'api/kin/explore') {
        return {
          ok: true, status: 200, json: async () => ({
            wishes: [], explorations: [], findings: [], plans: [],
            controls: { paused: false, directions: ['天文学'], frequency: 'normal', minIntervalMinutes: 120, interests: [{ tag: '星空', kind: 'play', strength: 0.8 }] },
          }),
        }
      }
      if (url === 'api/kin/outing') return { ok: true, status: 200, json: async () => ({ exploration: { current: null, last: null, beat: null }, creation: { current: null, last: null, beat: null } }) }
      if (url.startsWith('api/kin/calendar')) return { ok: true, status: 200, json: async () => ({ items: [], partial: false }) }
      if (url === 'api/kin/contact') return { ok: true, status: 200, json: async () => ({ rules: { enabled: false, quietStart: 23, quietEnd: 7, maxPerDay: 3, minGapMinutes: 30, waitForReply: true, timeZone: 'UTC' }, status: {}, activity: {}, alerts: [], deliveries: [], people: {} }) }
      if (url === 'api/kin/work') return { ok: true, status: 200, json: async () => ({ work: [] }) }
      if (url === 'api/kin/health') return { ok: true, status: 200, json: async () => ({ frozen: null, problems: [], resolved: [], checked: {}, days: [], now: { replying: false, delivering: false, rounds: [], lastMinute: null }, replies: [] }) }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    // 1. WindowNotesView.
    const wnApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: undefined, place: 'window-notes', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await wnApp.flush()
    assert.ok(textOf(wnApp.tree).includes('这一段聊了好多关于海边的话题'))
    assert.ok(!textOf(wnApp.tree).includes('不是对方的原话'))
    assert.ok(textOf(wnApp.tree).includes('14 轮对话'))
    wnApp.unmount()

    // 2. Memories topic pills + quiet/memorable/2-step delete.
    const mApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: undefined, place: 'memories', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await mApp.flush()
    findButton(mApp.tree, '音乐').props.onClick()
    await mApp.flush()
    assert.ok(textOf(mApp.tree).includes('聊到喜欢的音乐'))
    findButton(mApp.tree, '不再主动提').props.onClick()
    await mApp.flush()
    findButton(mApp.tree, '记在心上').props.onClick()
    await mApp.flush()
    findButton(mApp.tree, '彻底删除').props.onClick()
    await mApp.flush()
    assert.ok(textOf(mApp.tree).includes('同步抹除'))
    findButton(mApp.tree, '确认彻底删除').props.onClick()
    await mApp.flush()
    const actions = posts.filter((p) => p.url === 'api/kin/memories/action').map((p) => p.body.action)
    assert.deepEqual(actions, ['cleanup-status', 'quiet', 'memorable', 'delete'])
    mApp.unmount()

    // 3. Exploration controls in Wander.
    const wApp = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home: undefined, place: 'wander', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await wApp.flush()
    assert.ok(textOf(wApp.tree).includes('星空'))
    assert.ok(textOf(wApp.tree).includes('天文学'))
    assert.ok(textOf(wApp.tree).includes('随心情'))
    findOne(wApp.tree, (n) => n.props.role === 'switch' && n.props['aria-label'] === '允许自主出门探索').props.onClick()
    await wApp.flush()
    findOne(wApp.tree, (n) => n.props['aria-label'] === '新增探索方向').props.onChange({ target: { value: '电影配乐' } })
    await wApp.flush()
    findButton(wApp.tree, '加上').props.onClick()
    await wApp.flush()
    const ctrlPosts = posts.filter((p) => p.url === 'api/kin/explore/controls').map((p) => p.body)
    assert.deepEqual(ctrlPosts[0], { paused: true })
    assert.deepEqual(ctrlPosts[1], { directions: ['天文学', '电影配乐'] })
    wApp.unmount()

    // 4. Now subtle drive summary.
    const nowApp = fakeReact.mount(() => fakeReact.jsx(nowMod.Now, {
      home: {
        overview: { affect_layers: { feeling: '轻松' } },
        state: { dimensions: { mood: { label: '心情', group: 'core', value: 75, baseline: 60 } }, dimension_groups: [], desires: [], concerns: [] },
        drives: { enabled: true, mode: 'awake', boredom: { value: 85, threshold: 70, bored: true } },
        liveness: {}, plans: [], heartbeat: {}, nextReview: null, chat: null,
      },
      go: () => {},
    }))
    await nowApp.flush()
    assert.ok(textOf(nowApp.tree).includes('有点闲下来了'))
    nowApp.unmount()
  })

  it('Work masks temp workspaces, renders output file chips, inline approvals, and quick tell', async () => {
    const posts = []
    globalThis.fetch = async (url, init) => {
      if (init?.method === 'POST') {
        posts.push({ url, body: JSON.parse(init.body) })
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      if (url === 'api/kin/work') {
        return {
          ok: true, status: 200, json: async () => ({
            work: [{
              id: 'w1',
              label: '整理周报',
              folder: '/tmp/kin-bg/12345678-aaaa-bbbb-cccc-1234567890ab',
              state: 'running',
              started: '2026-01-01T10:00:00Z',
              files: [{ name: 'report.md', path: 'report.md', size: 2048 }],
              pendingApproval: { id: 'ap-1', question: '允许写入 report.md 吗？', detail: '覆盖旧版本', askedAt: Date.now() },
            }],
          }),
        }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    const app = fakeReact.mount(() => fakeReact.jsx(workMod.Work, {}))
    await app.flush()
    assert.ok(textOf(app.tree).includes('临时工作区'))
    assert.equal(textOf(app.tree).includes('kin-bg'), false)

    const fileLink = findOne(app.tree, (n) => n.type === 'a' && textOf(n).includes('report.md'))
    assert.ok(fileLink && fileLink.props.href.includes('api/kin/work/file?id=w1&file=report.md'))

    findButton(app.tree, '允许').props.onClick()
    await app.flush()
    assert.deepEqual(posts[0], { url: 'api/kin/work/answer', body: { id: 'w1', approvalId: 'ap-1', allow: true } })

    findButton(app.tree, '捎句话').props.onClick()
    await app.flush()
    findOne(app.tree, (n) => n.type === 'input').props.onChange({ target: { value: '顺便加个摘要' } })
    await app.flush()
    findButton(app.tree, '发送').props.onClick()
    await app.flush()
    assert.equal(posts[1].url, 'api/kin/work/tell')
    assert.equal(posts[1].body.id, 'w1')
    assert.equal(posts[1].body.message, '顺便加个摘要')
    assert.match(posts[1].body.requestId, /^[0-9a-f-]{36}$/i)
    assert.deepEqual(Object.keys(posts[1].body).sort(), ['id', 'message', 'requestId'])
    app.unmount()
  })

  it('Power-user settings: route limits/wait, trait revoke reason, desktop notify mute, timeZone, delivery actions, and local TTS/ASR fields', async () => {
    const posts = []
    globalThis.fetch = async (url, init) => {
      if (init?.method === 'POST') {
        posts.push({ url, body: JSON.parse(init.body) })
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      if (url === 'api/kin/settings') {
        return {
          ok: true, status: 200, json: async () => ({
            persona: 'Synthetic',
            features: { dreams: false, diary_replies: false, sealed_entries: false, anniversaries: false, window_notes: false, recall_admission: false },
            models: {
              lanes: {
                chat: { routes: [{ provider: 'p1', model: 'm1' }], fallback: null, last: null },
                task: { routes: [], fallback: null, last: null },
              },
              catalog: [{ id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }] }],
            },
            dataDir: '/synthetic',
          }),
        }
      }
      if (url === 'api/kin/traits') {
        return { ok: true, status: 200, json: async () => ({ traits: [{ id: 'tr1', category: 'habit', text: '爱熬夜', revision: 2, status: 'established' }] }) }
      }
      if (url === 'api/kin/talk') return { ok: true, status: 200, json: async () => ({ held: 0, replyChoice: 'always', energy: { enabled: false } }) }
      if (url === 'api/kin/permission') return { ok: true, status: 200, json: async () => ({ offered: [], current: null }) }
      if (url === 'api/kin/contact') {
        return {
          ok: true, status: 200, json: async () => ({
            rules: { enabled: true, quietStart: 23, quietEnd: 7, maxPerDay: 3, minGapMinutes: 30, waitForReply: true, timeZone: 'Asia/Shanghai' },
            status: {}, activity: {}, alerts: [], people: {},
            deliveries: [
              { id: 'del-1', kind: 'contact', name: '小光', state: 'pending', at: '2026-01-01T10:00:00Z', excerpt: '嗨' },
              { id: 'del-2', kind: 'contact', name: '小光', state: 'needs-review', at: '2026-01-01T10:05:00Z', excerpt: '半句' },
            ],
          }),
        }
      }
      if (url === 'api/kin/channels') {
        return {
          ok: true, status: 200, json: async () => ({
            wechat: null, feishu: null, hasDeepSeekKey: false,
            voice: { provider: 'local', python: '/opt/py', model: '/opt/m', ffmpeg: '/opt/ff', referenceAudio: '/opt/ref.wav', referenceText: '参考句' },
            hearing: { python: '/opt/asr-py', model: 'whisper-small', ffmpeg: '/opt/ff' },
          }),
        }
      }
      if (url === 'api/kin/people') {
        return { ok: true, status: 200, json: async () => ({ people: [], groups: [], strangers: [] }) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    // 1. SelfPortrait revoke with optional reason.
    const sHer = fakeReact.mount(() => fakeReact.jsx(settingsMod.Settings, { tabRequest: { tab: 'her', id: 1 } }))
    await sHer.flush()
    findButton(sHer.tree, '不是这样').props.onClick()
    await sHer.flush()
    findOne(sHer.tree, (n) => n.props['aria-label'] === '撤回原因').props.onChange({ target: { value: '最近已经早睡了' } })
    await sHer.flush()
    findButton(sHer.tree, '确认撤回').props.onClick()
    await sHer.flush()
    assert.deepEqual(posts.find((p) => p.url === 'api/kin/traits/revoke')?.body, { id: 'tr1', revision: 2, text: '爱熬夜', reason: '最近已经早睡了' })
    sHer.unmount()

    // 2. Route advanced toolInputLimit + longInputWaitMs.
    const sModels = fakeReact.mount(() => fakeReact.jsx(settingsMod.Settings, { tabRequest: { tab: 'models', id: 2 } }))
    await sModels.flush()
    findButton(sModels.tree, '参数').props.onClick()
    await sModels.flush()
    findOne(sModels.tree, (n) => n.props['aria-label'] === '工具输入上限').props.onChange({ target: { value: '96000' } })
    findOne(sModels.tree, (n) => n.props['aria-label'] === '长输入等待秒数').props.onChange({ target: { value: '90' } })
    await sModels.flush()
    findButton(sModels.tree, '应用').props.onClick()
    await sModels.flush()
    const modelPost = posts.find((p) => p.url === 'api/kin/models')?.body
    assert.equal(modelPost.routes[0].toolInputLimit, 96000)
    assert.equal(modelPost.routes[0].longInputWaitMs, 90000)
    sModels.unmount()

    // 3. DesktopNotifyCard mute toggle + ContactRules timeZone + Channels local TTS/ASR.
    const sConnect = fakeReact.mount(() => fakeReact.jsx(settingsMod.Settings, { tabRequest: { tab: 'connect', id: 3 } }))
    await sConnect.flush()
    const muteSwitch = findOne(sConnect.tree, (n) => n.props.role === 'switch' && n.props['aria-label'] === '开启桌面轻通知')
    assert.ok(muteSwitch)
    muteSwitch.props.onClick()
    await sConnect.flush()
    assert.equal(env.storage.get(settingsMod.DESKTOP_NOTIFY_MUTE_KEY), '1')
    assert.equal(settingsMod.isDesktopNotifyMuted(), true)

    findOne(sConnect.tree, (n) => n.props['aria-label'] === '主动联系时区').props.onChange({ target: { value: 'Asia/Tokyo' } })
    await sConnect.flush()
    assert.deepEqual(posts.find((p) => p.url === 'api/kin/contact')?.body, { timeZone: 'Asia/Tokyo' })

    // Channels local TTS referenceAudio/referenceText & local ASR form.
    assert.ok(findOne(sConnect.tree, (n) => n.type === 'input' && n.props.value === '/opt/ref.wav'))
    findButton(sConnect.tree, '配置本机听写（ASR）').props.onClick()
    await sConnect.flush()
    const asrForm = findAll(sConnect.tree, (n) => n.type === 'form').at(-1)
    asrForm.props.onSubmit({ preventDefault() {} })
    await sConnect.flush()
    assert.deepEqual(posts.find((p) => p.url === 'api/kin/channels/hearing')?.body, { python: '/opt/asr-py', model: 'whisper-small', ffmpeg: '/opt/ff' })
    sConnect.unmount()

    // 4. Contact delivery retry / cancel / dismiss (needs-review shows dismiss only, never blind retry).
    const cApp = fakeReact.mount(() => fakeReact.jsx(contactMod.Contact, {}))
    await cApp.flush()
    assert.equal(findAll(cApp.tree, (n) => n.type === 'button' && textOf(n).trim() === '重试').length, 1)
    assert.equal(findAll(cApp.tree, (n) => n.type === 'button' && textOf(n).trim() === '忽略').length, 1)
    findButton(cApp.tree, '重试').props.onClick()
    await cApp.flush()
    findButton(cApp.tree, '取消').props.onClick()
    await cApp.flush()
    findButton(cApp.tree, '忽略').props.onClick()
    await cApp.flush()
    const delPosts = posts.filter((p) => p.url === 'api/kin/contact/delivery').map((p) => p.body)
    assert.deepEqual(delPosts, [
      { action: 'retry', id: 'del-1' },
      { action: 'cancel', id: 'del-1' },
      { action: 'dismiss', id: 'del-2' },
    ])
    cApp.unmount()
  })

  it('distinguishes unconfirmed delivery, partial receipts and cancellation without changing available actions', async () => {
    const accepted = { state: 'accepted' }, unknown = { state: 'unknown' }
    const deliveries = [
      { state: 'unknown', sent: [unknown] },
      { state: 'needs-review', sent: [unknown] },
      { state: 'needs-review', sent: [accepted, unknown] },
      { state: 'cancelled', sent: [unknown], withdrawn: true },
      { state: 'cancelled', sent: [], reason: '平台拒收' },
      { state: 'cancelled', sent: [accepted], withdrawn: true },
    ].map((delivery, i) => ({ ...delivery, id: 'fixture-' + i, kind: 'contact', name: '示例', at: '2026-01-01T10:00:00Z' }))
    const routes = new Map()
    const ledger = Object.fromEntries(deliveries.map((d, index) => [d.id, {
      ...d, transport: 'feishu', recipient: 'person:person_a',
      parts: Array.from({ length: index === 5 ? 2 : Math.max(1, d.sent.length) }, () => ({ text: 'sample' })),
      sourceIds: ['src_synthetic_1', 'src_synthetic_2'],
      sensitiveSourceIds: ['src_synthetic_secret'],
      pendingCore: { text: 'internal', bubbles: ['internal'] },
      written: { session: 'sess-synthetic', turn: 1, step: 0, known: true },
      references: [{ unit_id: 'u1', version: 1 }],
      requiredFiles: ['shared/example.txt'],
      directDesktop: { sessionId: 'sess-synthetic', sayId: 'say-1' },
    }]))
    hostContact({
      load: (name, fallback) => name === 'deliveries.json' ? ledger : fallback,
      ready: Promise.resolve(), save() {}, introduce() {}, log() {}, conversations: () => ({}),
      route: (name, handlers) => routes.set(name, handlers), heartbeat: { every() {} },
      ctx: { inject() {}, effect() {}, provide() {} }, mind: { call: async () => ({}) },
    })
    const response = await routes.get('/api/kin/contact').GET()
    assert.equal(response.deliveries[5].partCount, 2)
    assert.ok(!('parts' in response.deliveries[5]))
    for (const key of ['sourceIds', 'sensitiveSourceIds', 'pendingCore', 'written', 'references', 'requiredFiles', 'directDesktop']) {
      assert.ok(!(key in response.deliveries[5]), `unexpected internal delivery field exposed: ${key}`)
    }
    globalThis.fetch = async () => Response.json(response)
    const app = fakeReact.mount(() => fakeReact.jsx(contactMod.Contact, {}))
    await app.flush()
    const rows = findAll(app.tree, n => n.props.className === 'kin-sent-row')
    assert.equal(rows.length, 6)
    assert.match(textOf(rows[0]), /结果待核对.*重试取消/)
    assert.match(textOf(rows[1]), /结果待核对.*忽略/)
    assert.doesNotMatch(textOf(rows[1]), /部分|重试/)
    assert.match(textOf(rows[2]), /已确认部分送达.*其余结果待核对.*忽略/)
    assert.match(textOf(rows[3]), /已取消后续发送.*结果待核对/)
    assert.doesNotMatch(textOf(rows[3]), /未发出|没发出/)
    assert.match(textOf(rows[4]), /未发出/)
    assert.match(textOf(rows[5]), /已确认部分送达.*已取消后续发送/)
    app.unmount()
  })
})
