import { describe, it, before, after, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tempRoot = mkdtempSync(join(kinRoot, '.test-ui-imp-'))
const outDir = join(tempRoot, 'dist')

const FAKE_REACT_SOURCE = `
let currentNode = null
let hookIndex = 0
let onScheduleRender = null

export class Component { constructor(props) { this.props = props } }
export const createPortal = children => children
export const memo = component => component
export const forwardRef = render => props => render(props, props.ref)
export const useImperativeHandle = (ref, init, deps) => useLayoutEffect(() => {
  if (ref) ref.current = init()
}, deps)
export const createContext = value => {
  const context = { value }
  context.Provider = props => props.children
  context.Provider.context = context
  return context
}
export const useContext = context => context.value
let serial = 0
export const useId = () => useMemo(() => 'id-' + ++serial, [])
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
  if (Array.isArray(vnode)) vnode = createElement(Fragment, { children: vnode })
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
      rendered = vnode.type.prototype instanceof Component ? new vnode.type(vnode.props).render() : vnode.type(vnode.props)
    } finally {
      currentNode = savedNode
      hookIndex = savedIdx
    }
    inst.props = vnode.props
    const context = vnode.type.context
    const old = context?.value
    if (context) context.value = vnode.props.value
    inst.child = reconcile(rendered, inst.child, pendingEffects)
    if (context) context.value = old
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
  const inst = reuse ? prev : { kind: 'host', type: vnode.type, key: vnode.key, props: {}, children: [], hostObj: { closest() { return null }, querySelectorAll() { return [] }, querySelector() { return null }, addEventListener() {}, removeEventListener() {}, focus() {}, value: '', getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 30 } }, animate() {} } }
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
let impressionsMod
let glassPeopleMod
let peopleMod
let worldMod
let settingsMod

before(async () => {
  const reactPath = join(tempRoot, 'fake-react.mjs')
  writeFileSync(reactPath, FAKE_REACT_SOURCE)
  await build({
    entryPoints: {
      'fake-react': reactPath,
      api: join(kinRoot, 'src/client/api.ts'),
      PersonImpressions: join(kinRoot, 'src/client/PersonImpressions.tsx'),
      PeopleTab: join(kinRoot, 'src/client/lg/views/almanac/PeopleTab.tsx'),
      People: join(kinRoot, 'src/client/People.tsx'),
      World: join(kinRoot, 'src/client/World.tsx'),
      Settings: join(kinRoot, 'src/client/Settings.tsx'),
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
  impressionsMod = await import(pathToFileURL(join(outDir, 'PersonImpressions.js')).href)
  glassPeopleMod = await import(pathToFileURL(join(outDir, 'PeopleTab.js')).href)
  peopleMod = await import(pathToFileURL(join(outDir, 'People.js')).href)
  worldMod = await import(pathToFileURL(join(outDir, 'World.js')).href)
  settingsMod = await import(pathToFileURL(join(outDir, 'Settings.js')).href)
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

function hasClass(node, name) {
  return String(node.props?.className ?? '').split(/\s+/).includes(name)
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
    requestAnimationFrame: globalThis.requestAnimationFrame,
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    localStorage: globalThis.localStorage,
    Notification: globalThis.Notification,
  }
  let nextId = 1
  const intervals = new Map()
  const storage = new Map()

  const fakeSetInterval = (fn, ms) => { const id = nextId++; intervals.set(id, { fn, ms }); return id }
  const fakeClearInterval = (id) => { intervals.delete(id) }
  globalThis.requestAnimationFrame = fn => queueMicrotask(fn)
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

  return {
    intervals,
    restore() {
      globalThis.window = saved.window
      globalThis.document = saved.document
      globalThis.fetch = saved.fetch
      globalThis.setInterval = saved.setInterval
      globalThis.clearInterval = saved.clearInterval
      globalThis.localStorage = saved.localStorage
      globalThis.Notification = saved.Notification
    },
  }
}

function sampleImpressions() {
  return {
    enabled: true,
    budget: 800,
    people: [
      {
        personId: 'person:person_a',
        name: '小光',
        revision: 3,
        refreshedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
        dirty: true,
        charCount: 168,
        budget: 800,
        rendered: '合成印象文本',
        items: [
          {
            id: 'imp-1',
            personId: 'person:person_a',
            bucket: 'fact',
            text: '平时在北方一座沿海城市工作，养着一只橘猫。',
            asOf: null,
            expiresAt: null,
            recallHint: '猫咪日常',
            basis: 'explicit',
            updatedAt: '2026-04-01T10:00:00Z',
          },
          {
            id: 'imp-2',
            personId: 'person:person_a',
            bucket: 'preference',
            text: '喝咖啡喜欢热美式，不加糖。',
            asOf: null,
            expiresAt: null,
            recallHint: null,
            basis: 'owner_edited',
            updatedAt: '2026-04-02T10:00:00Z',
          },
          {
            id: 'imp-3',
            personId: 'person:person_a',
            bucket: 'dated_cue',
            text: '年度体检安排在春季。',
            asOf: '2026-04-18',
            expiresAt: null,
            recallHint: '年度体检',
            basis: 'observed',
            updatedAt: '2026-04-03T10:00:00Z',
          },
          {
            id: 'imp-4',
            personId: 'person:person_a',
            bucket: 'recent',
            text: '这周在准备一场项目分享，晚上会稍微忙一点。',
            asOf: '2026-04-05',
            expiresAt: '2026-04-19',
            recallHint: '项目分享',
            basis: 'observed',
            updatedAt: '2026-04-05T10:00:00Z',
          },
        ],
      },
      {
        personId: 'person:person_b',
        name: '小美',
        revision: 1,
        refreshedAt: null,
        dirty: false,
        charCount: 42,
        budget: 800,
        rendered: '喜欢周末去公园写生。',
        items: [
          {
            id: 'imp-5',
            personId: 'person:person_b',
            bucket: 'preference',
            text: '喜欢周末去公园写生。',
            asOf: null,
            expiresAt: null,
            recallHint: '公园写生',
            basis: 'observed',
            updatedAt: '2026-04-04T10:00:00Z',
          },
        ],
      },
    ],
  }
}

function expectedRefresh(post, fields = {}) {
  const { requestId } = post.body
  assert.match(requestId, /^[a-f0-9-]{36}$/)
  return { url: 'api/kin/impressions/refresh', body: { ...fields, async: true, requestId } }
}

describe('Person Impressions UI: People drawer, World tile & view, Settings switch, and CSS', () => {
  let env

  beforeEach(() => {
    apiMod.invalidateApi()
    env = installEnv()
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })
  })

  afterEach(() => {
    env.restore()
  })

  it('People fetches api/kin/impressions once for N people and renders collapsible drawers only for saved people', async () => {
    let impressionsFetches = 0
    globalThis.fetch = async (url) => {
      if (url === 'api/kin/people') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            people: [
              { id: 'person:person_a', name: '小光', proactive: true, accounts: { wechat: 'wx_a' } },
              { id: 'person:person_b', name: '小美', proactive: false, accounts: { wechat: 'wx_b' } },
            ],
            groups: [{ id: 'group:g1', name: '合成群', chime: false, chats: {} }],
            strangers: [],
          }),
        }
      }
      if (url === 'api/kin/impressions') {
        impressionsFetches++
        return { ok: true, status: 200, json: async () => sampleImpressions() }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    const app = fakeReact.mount(() => fakeReact.jsx(peopleMod.People, {}))
    await app.flush()

    assert.equal(impressionsFetches, 1, 'People must fetch api/kin/impressions once rather than once per person')
    assert.equal(findAll(app.tree, (n) => hasClass(n, 'kin-imp-drawer')).length, 2)

    // Adding an unsaved person row must NOT mount a third drawer.
    findButton(app.tree, '加一个人').props.onClick()
    await app.flush()
    assert.equal(findAll(app.tree, (n) => hasClass(n, 'kin-imp-drawer')).length, 2)
    assert.equal(impressionsFetches, 1)

    // Collapsed header shows budget, dirty badge, and refreshed time.
    const toggles = findAll(app.tree, (n) => hasClass(n, 'kin-imp-drawer-toggle'))
    assert.equal(toggles[0].props['aria-expanded'], false)
    assert.ok(textOf(toggles[0]).includes('她对 TA 的印象'))
    assert.ok(textOf(toggles[0]).includes('168 / 800 字'))
    assert.ok(textOf(toggles[0]).includes('有新记忆待整理'))

    // Expand first person's drawer and verify all 4 grouped buckets, recallHint, and manual tag.
    toggles[0].props.onClick()
    await app.flush()
    assert.equal(findAll(app.tree, (n) => hasClass(n, 'kin-imp-drawer-toggle'))[0].props['aria-expanded'], true)
    const bodyText = textOf(findOne(app.tree, (n) => hasClass(n, 'kin-imp-drawer-body')))
    assert.ok(bodyText.includes('稳定事实'))
    assert.ok(bodyText.includes('习惯偏好'))
    assert.ok(bodyText.includes('关键日期'))
    assert.ok(bodyText.includes('近期状态'))
    assert.ok(bodyText.includes('可查：猫咪日常'))
    assert.ok(bodyText.includes('手动记住'))

    // Multi-owner separation: renders 主人 / 联系人 / 群聊 sections, supports promoting/demoting, and caps owners at 3.
    const fullText = textOf(app.tree)
    assert.ok(fullText.includes('主人（1/3）'))
    assert.ok(fullText.includes('联系人（2）'))
    assert.ok(fullText.includes('群聊（1）'))
    assert.ok(fullText.includes('你 · 主主人'))

    // Promote saved contact to co-owner -> 主人（2/3）, shows 共同主人 & 改为联系人.
    findButton(app.tree, '设为主人').props.onClick()
    await app.flush()
    assert.ok(textOf(app.tree).includes('主人（2/3）'))
    assert.ok(textOf(app.tree).includes('共同主人'))

    // Add a 3rd owner -> hits cap (3/3), disabling 加一位主人 and 设为主人.
    findButton(app.tree, '加一位主人').props.onClick()
    await app.flush()
    assert.ok(textOf(app.tree).includes('主人（3/3）'))
    assert.equal(findButton(app.tree, '加一位主人').props.disabled, true)
    assert.equal(findButton(app.tree, '设为主人').props.disabled, true)

    // Demote co-owner back to contact -> 2/3, re-enables 加一位主人.
    findButton(app.tree, '改为联系人').props.onClick()
    await app.flush()
    assert.ok(textOf(app.tree).includes('主人（2/3）'))
    assert.equal(findButton(app.tree, '加一位主人').props.disabled, false)
    assert.ok(bodyText.includes('2026-04-18'))
    assert.ok(bodyText.includes('有效至 2026-04-19'))

    app.unmount()
  })

  it('PersonImpressionDrawer supports inline add (with recent expiresAt), edit, two-step delete, and single refresh', async () => {
    const posts = []
    const sample = sampleImpressions()
    let currentCard = sample.people[0]

    globalThis.fetch = async (url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body)
        posts.push({ url, body })
        if (url === 'api/kin/impressions/edit') {
          if (body.action === 'upsert') {
            const nextItem = {
              id: body.id ?? 'imp-new',
              personId: body.personId,
              bucket: body.bucket,
              text: body.text,
              asOf: body.asOf ?? null,
              expiresAt: body.expiresAt ?? null,
              recallHint: body.recallHint ?? null,
              basis: 'owner_edited',
              updatedAt: '2026-04-06T10:00:00Z',
            }
            const rest = currentCard.items.filter((it) => it.id !== nextItem.id)
            currentCard = { ...currentCard, items: [...rest, nextItem], charCount: 210 }
            return { ok: true, status: 200, json: async () => ({ ok: true, person: currentCard }) }
          }
          if (body.action === 'delete') {
            currentCard = { ...currentCard, items: currentCard.items.filter((it) => it.id !== body.id), charCount: 150 }
            return { ok: true, status: 200, json: async () => ({ ok: true, person: currentCard }) }
          }
        }
        if (url === 'api/kin/impressions/refresh') {
          return { ok: true, status: 200, json: async () => ({ ok: true, refreshed: ['person:person_a'], skipped: [] }) }
        }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    const app = fakeReact.mount(() => fakeReact.jsx(impressionsMod.PersonImpressionDrawer, {
      personId: 'person:person_a',
      name: '小光',
      card: currentCard,
      defaultOpen: true,
    }))
    await app.flush()

    // 1. Add form validation + recent expiresAt conditional field.
    findButton(app.tree, '添加一条').props.onClick()
    await app.flush()
    assert.equal(findOne(app.tree, (n) => n.props['aria-label'] === '过期日期'), undefined, 'expiresAt should only show for recent bucket')

    findButton(app.tree, '记下来').props.onClick()
    await app.flush()
    assert.ok(textOf(findOne(app.tree, (n) => hasClass(n, 'kin-error'))).includes('先写下'))
    assert.equal(posts.length, 0)

    findOne(app.tree, (n) => n.props['aria-label'] === '印象分类').props.onChange({ target: { value: 'recent' } })
    await app.flush()
    assert.ok(findOne(app.tree, (n) => n.props['aria-label'] === '过期日期'), 'expiresAt must show when bucket === recent')

    findOne(app.tree, (n) => n.props['aria-label'] === '印象内容').props.onChange({ target: { value: '最近在练吉他指弹曲' } })
    findOne(app.tree, (n) => n.props['aria-label'] === '日期').props.onChange({ target: { value: '2026-04-06' } })
    findOne(app.tree, (n) => n.props['aria-label'] === '过期日期').props.onChange({ target: { value: '2026-04-20' } })
    findOne(app.tree, (n) => n.props['aria-label'] === '检索线索').props.onChange({ target: { value: '吉他练习' } })
    await app.flush()

    findButton(app.tree, '记下来').props.onClick()
    await app.flush()
    assert.deepEqual(posts[0], {
      url: 'api/kin/impressions/edit',
      body: {
        action: 'upsert',
        personId: 'person:person_a',
        bucket: 'recent',
        text: '最近在练吉他指弹曲',
        asOf: '2026-04-06',
        expiresAt: '2026-04-20',
        recallHint: '吉他练习',
      },
    })
    assert.ok(textOf(app.tree).includes('最近在练吉他指弹曲'))
    assert.ok(textOf(app.tree).includes('210 / 800 字'))

    // 2. Inline edit existing item.
    findButton(app.tree, '编辑').props.onClick()
    await app.flush()
    findOne(app.tree, (n) => n.props['aria-label'] === '印象内容').props.onChange({ target: { value: '在沿海城市工作，家里养着橘猫。' } })
    await app.flush()
    findButton(app.tree, '保存').props.onClick()
    await app.flush()
    assert.equal(posts[1].body.action, 'upsert')
    assert.equal(posts[1].body.id, 'imp-1')
    assert.equal(posts[1].body.text, '在沿海城市工作，家里养着橘猫。')

    // 3. Two-step inline delete confirmation (cancel does not POST; confirm POSTs delete).
    findButton(app.tree, '删除').props.onClick()
    await app.flush()
    assert.equal(posts.length, 2, 'first click on 删除 must open confirmation instead of deleting immediately')
    assert.ok(findOne(app.tree, (n) => hasClass(n, 'kin-imp-confirm') && n.props.role === 'alert'))

    findButton(app.tree, '取消').props.onClick()
    await app.flush()
    assert.equal(findOne(app.tree, (n) => hasClass(n, 'kin-imp-confirm')), undefined)
    assert.equal(posts.length, 2)

    findButton(app.tree, '删除').props.onClick()
    await app.flush()
    findButton(app.tree, '确认删除').props.onClick()
    await app.flush()
    assert.deepEqual(posts[2], {
      url: 'api/kin/impressions/edit',
      body: { action: 'delete', personId: 'person:person_a', id: 'imp-1' },
    })

    // 4. Single-person refresh button.
    findButton(app.tree, '立刻整理').props.onClick()
    await app.flush()
    assert.deepEqual(posts[3], expectedRefresh(posts[3], { personId: 'person:person_a' }))
    assert.ok(textOf(app.tree).includes('已重新整理'))

    app.unmount()
  })

  it('World Collection renders 人物印象 tile from summary (and degrades gracefully when absent) and routes to ImpressionsView', async () => {
    const visited = []
    let summaryPayload = {
      diary: { count: 3 },
      dreams: { count: 1 },
      letters: { pending: 0, ready: 0, opened: 0 },
      wander: { count: 0 },
      creations: { count: 0, fresh: false },
      windowNotes: { count: 2, enabled: true },
      memes: { count: 5 },
      impressions: { count: 5, peopleCount: 2, enabled: true },
    }
    const posts = []

    globalThis.fetch = async (url, init) => {
      if (init?.method === 'POST') {
        posts.push({ url, body: JSON.parse(init.body) })
        if (url === 'api/kin/impressions/refresh') {
          return { ok: true, status: 200, json: async () => ({ ok: true, refreshed: ['person:person_a'], skipped: ['person:person_b'] }) }
        }
      }
      if (url === 'api/kin/world/summary') return { ok: true, status: 200, json: async () => summaryPayload }
      if (url === 'api/kin/impressions') return { ok: true, status: 200, json: async () => sampleImpressions() }
      return { ok: true, status: 200, json: async () => ({ items: [] }) }
    }

    const home = { overview: {}, state: { dimensions: {}, dimension_groups: [], desires: [], concerns: [] }, liveness: {}, plans: [], heartbeat: {}, nextReview: null, chat: null }
    const col = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home, place: undefined, go: (next) => visited.push(next), openSettings: () => {}, talk: () => {},
    }))
    await col.flush()
    const tile = findOne(col.tree, (n) => n.props['data-tile'] === 'impressions')
    assert.ok(tile, 'Collection must include data-tile="impressions"')
    assert.ok(textOf(tile).includes('人物印象 · 2 人 5 条'))
    tile.props.onClick()
    assert.deepEqual(visited, ['impressions'])
    col.unmount()

    // Graceful degradation when summary.impressions is omitted.
    apiMod.invalidateApi()
    summaryPayload = { diary: { count: 3 } }
    const legacyCol = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home, place: undefined, go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await legacyCol.flush()
    const legacyTile = findOne(legacyCol.tree, (n) => n.props['data-tile'] === 'impressions')
    assert.ok(legacyTile && textOf(legacyTile).includes('人物印象 · 她心里对大家的印象'))
    legacyCol.unmount()

    // Disabled status in summary.
    apiMod.invalidateApi()
    summaryPayload = { diary: { count: 3 }, impressions: { count: 0, peopleCount: 2, enabled: false } }
    const offCol = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home, place: undefined, go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await offCol.flush()
    assert.ok(textOf(findOne(offCol.tree, (n) => n.props['data-tile'] === 'impressions')).includes('人物印象 · 在设置里开启'))
    offCol.unmount()

    // Routing to place="impressions" mounts ImpressionsView and supports "全部整理".
    apiMod.invalidateApi()
    const view = fakeReact.mount(() => fakeReact.jsx(worldMod.World, {
      home, place: 'impressions', go: () => {}, openSettings: () => {}, talk: () => {},
    }))
    await view.flush()
    assert.ok(textOf(view.tree).includes('小光'))
    assert.ok(textOf(view.tree).includes('小美'))
    findButton(view.tree, '全部整理').props.onClick()
    await view.flush()
    assert.deepEqual(posts[0], expectedRefresh(posts[0]))
    assert.ok(textOf(view.tree).includes('已整理 1 位，1 位已是最新'))
    view.unmount()
  })

  function impressionGet(url, sample) {
    if (url === 'api/kin/impressions') return Response.json(sample)
    if (url === 'api/kin/people') return Response.json({
      people: sample.people.map(p => ({ id: p.personId, name: p.name, accounts: {} })), groups: [], strangers: [],
    })
    if (url === 'api/kin/contact') return Response.json(null)
    throw new Error('Unexpected request ' + url)
  }

  function refreshAll(tree) {
    if (!tree) return false
    if (tree.props?.menu && tree.props?.thinking) {
      tree.props.menu().find(item => item?.label === '整理所有人的印象').run()
      return true
    }
    return refreshAll(tree.child) || !!tree.children?.some(refreshAll)
  }
  for (const glass of [false, true]) {
    const ui = glass ? 'Living Glass' : 'Classic'
    for (const all of [false, true]) {
      it(`${ui} reports ${all ? 'partial' : 'single'} failure and continues the same refresh scope`, async () => {
        const sample = sampleImpressions()
        const [first, second] = sample.people
        first.items[1].pendingSuggestion = { action: 'retire', suggestedText: '' }
        const posts = []
        const continuation = Promise.withResolvers()
        const results = [
          { ok: false, refreshed: all ? [second.personId] : [], failed: [first.personId],
            details: [{ personId: first.personId, error: '模型暂时繁忙' }], hasMore: all, batchesRun: 2 },
          { ok: true, refreshed: [first.personId], failed: [], hasMore: true, batchesRun: 3 },
          { ok: true, refreshed: [first.personId], failed: [], hasMore: false, batchesRun: 1 },
        ]
        globalThis.fetch = async (url, init) => {
          if (init?.method !== 'POST') return impressionGet(url, sample)
          posts.push({ url, body: JSON.parse(init.body) })
          if (posts.length === 3) await continuation.promise
          return Response.json(results.shift())
        }
        const app = fakeReact.mount(() => fakeReact.jsx(glass ? glassPeopleMod.PeopleTab : impressionsMod.ImpressionsView, {}))
        await app.flush()
        const label = glass ? '重新整理印象' : (all ? '全部整理' : '立刻整理')
        if (glass && all) refreshAll(app.tree)
        else findButton(app.tree, label).props.onClick()
        await app.flush()
        assert.match(textOf(app.tree), /模型暂时繁忙/)
        assert.doesNotMatch(textOf(app.tree), /整理完成/)
        if (all) {
          assert.ok(textOf(app.tree).includes('已整理 ' + second.name))
          assert.match(textOf(app.tree), /已连续整理 2 批/)
        }
        findButton(app.tree, all ? '继续整理' : label).props.onClick()
        await app.flush()
        assert.doesNotMatch(textOf(app.tree), /模型暂时繁忙|整理完成/)
        assert.match(textOf(app.tree), /已连续整理 3 批，仍有剩余记忆待继续整理/)
        findButton(app.tree, '继续整理').props.onClick()
        await app.flush()
        assert.doesNotMatch(textOf(app.tree), /继续整理|已连续整理/)
        assert.equal(findButton(app.tree, glass ? '采纳' : '采用更新').props.disabled, true)
        assert.equal(findButton(app.tree, glass ? '忽略' : '保留原样').props.disabled, true)
        continuation.resolve()
        await app.flush()
        assert.equal(findButton(app.tree, '继续整理'), undefined)
        assert.equal(posts.length, 3)
        assert.equal(new Set(posts.map(post => post.body.requestId)).size, 3)
        assert.deepEqual(posts, posts.map(post => expectedRefresh(post, all ? {} : { personId: first.personId })))
        app.unmount()
      })
    }

    it(`${ui} does not claim a completed batch on a zero-batch failure`, async () => {
      const sample = sampleImpressions()
      globalThis.fetch = async (url, init) => init?.method === 'POST'
        ? Response.json({ ok: false, failed: [], hasMore: true, batchesRun: 0 })
        : impressionGet(url, sample)
      const app = fakeReact.mount(() => fakeReact.jsx(glass ? glassPeopleMod.PeopleTab : impressionsMod.ImpressionsView, {}))
      await app.flush()
      if (glass) refreshAll(app.tree)
      else findButton(app.tree, '全部整理').props.onClick()
      await app.flush()
      assert.match(textOf(app.tree), /整理失败/)
      assert.match(textOf(app.tree), /仍有剩余记忆/)
      assert.doesNotMatch(textOf(app.tree), /整理完成|已连续整理/)
      app.unmount()
    })

    it(`${ui} shows update and retirement suggestions, handles edit errors and submits both decisions`, async () => {
      const sample = sampleImpressions()
      const card = sample.people[0]
      const { personId } = card
      const item = card.items[1]
      card.items = [
        { ...item, pendingSuggestion: { action: 'update', suggestedText: '这周改喝茶', suggestedBucket: 'recent', reason: '刚提过新口味' } },
        { ...item, id: 'older', text: '过往习惯', pendingSuggestion: { action: 'retire', suggestedText: '', reason: '已不再适用' } },
      ]
      const posts = []
      const pending = Promise.withResolvers()
      globalThis.fetch = async (url, init) => {
        if (init?.method !== 'POST') return impressionGet(url, sample)
        const body = JSON.parse(init.body)
        posts.push({ url, body })
        if (posts.length === 1) return pending.promise
        const items = sample.people[0].items.map(i => i.id !== body.id ? i : {
          ...i, pendingSuggestion: null, text: body.action === 'accept_suggestion' ? i.pendingSuggestion.suggestedText : i.text,
        })
        sample.people[0] = { ...card, items }
        return Response.json({ ok: true, person: sample.people[0] })
      }
      const app = fakeReact.mount(() => glass ? fakeReact.jsx(glassPeopleMod.PeopleTab, {})
        : fakeReact.jsx(impressionsMod.PersonImpressionDrawer, { card, personId, name: card.name, defaultOpen: true }))
      await app.flush()
      assert.match(textOf(app.tree), glass ? /建议修改为「这周改喝茶」，放到「近期动态」里/ : /建议更新为：这周改喝茶（分类改为(近期状态|近况)）/)
      assert.match(textOf(app.tree), /刚提过新口味/)
      assert.match(textOf(app.tree), glass ? /建议移除此条/ : /建议移除这条印象/)
      findButton(app.tree, glass ? '采纳' : '采用更新').props.onClick()
      await app.flush()
      assert.equal(findButton(app.tree, glass ? '采纳' : '采用更新').props.disabled, true)
      assert.equal(findButton(app.tree, glass ? '忽略' : '保留原样').props.disabled, true)
      pending.resolve(Response.json({ error: '暂时无法保存建议' }, { status: 503 }))
      await app.flush()
      assert.match(textOf(app.tree), /暂时无法保存建议/)
      findButton(app.tree, glass ? '采纳' : '采用更新').props.onClick()
      await app.flush()
      assert.match(textOf(app.tree), /这周改喝茶/)
      assert.doesNotMatch(textOf(app.tree), /刚提过新口味|暂时无法保存建议/)
      findButton(app.tree, glass ? '忽略' : '保留原样').props.onClick()
      await app.flush()
      assert.match(textOf(app.tree), /过往习惯/)
      assert.doesNotMatch(textOf(app.tree), glass ? /建议移除此条|她想改这一句|忽略/ : /建议移除|采用更新|保留原样/)
      const url = 'api/kin/impressions/edit'
      const accept = { url, body: { action: 'accept_suggestion', personId, id: item.id } }
      assert.deepEqual(posts, [accept, accept, { url, body: { action: 'dismiss_suggestion', personId, id: 'older' } }])
      app.unmount()
    })
  }

  it('ImpressionsView keeps open edit forms intact and renders StaleBanner on transient poll errors', async () => {
    let failPoll = false
    let settingsOpened = 0
    const payload = { ...sampleImpressions(), enabled: false }

    globalThis.fetch = async (url) => {
      if (url === 'api/kin/impressions') {
        if (failPoll) return { ok: false, status: 503, statusText: 'Service Unavailable', json: async () => ({ error: 'Mind temporarily busy' }) }
        return { ok: true, status: 200, json: async () => payload }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    const app = fakeReact.mount(() => fakeReact.jsx(impressionsMod.ImpressionsView, {
      openSettings: () => { settingsOpened++ },
    }))
    await app.flush()

    // Disabled notice links to Settings cleanly.
    const openSettingsBtn = findButton(app.tree, '在设置里开启「人物印象卡」')
    assert.ok(openSettingsBtn)
    openSettingsBtn.props.onClick()
    assert.equal(settingsOpened, 1)

    // Open an edit form and enter unsaved text.
    findButton(app.tree, '编辑').props.onClick()
    await app.flush()
    const textarea = findOne(app.tree, (n) => n.props['aria-label'] === '印象内容')
    assert.ok(textarea)
    textarea.props.onChange({ target: { value: '未保存的编辑草稿，轮询报错后不能丢失' } })
    await app.flush()

    // Trigger transient background poll failure.
    failPoll = true
    const poll = [...env.intervals.values()].find((entry) => entry.ms === 60_000)
    assert.ok(poll, 'ImpressionsView should register a 60s poll')
    poll.fn()
    await app.flush()

    const banner = findOne(app.tree, (n) => hasClass(n, 'kin-stale'))
    assert.ok(banner, 'transient poll error must display StaleBanner')
    assert.ok(textOf(banner).includes('Mind temporarily busy'))
    const stillOpen = findOne(app.tree, (n) => n.props['aria-label'] === '印象内容')
    assert.ok(stillOpen, 'open edit form must remain mounted across poll error')
    assert.equal(stillOpen.props.value, '未保存的编辑草稿，轮询报错后不能丢失')

    app.unmount()
  })

  it('Settings Features includes person_impressions defaulting ON when omitted, toggles cleanly, and rolls back on failure', async () => {
    const posts = []
    let failFeaturePost = false
    let featuresPayload = {
      dreams: false, diary_replies: false, sealed_entries: false, anniversaries: false, window_notes: false, recall_admission: false,
      // person_impressions intentionally omitted to verify default-ON behavior
    }

    globalThis.fetch = async (url, init) => {
      if (url === 'api/kin/features' && init?.method === 'POST') {
        const body = JSON.parse(init.body)
        posts.push(body)
        if (failFeaturePost) return { ok: false, status: 500, json: async () => ({ error: 'Feature toggle failed' }) }
        featuresPayload = { ...featuresPayload, ...body }
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      }
      if (url === 'api/kin/settings') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            persona: 'Synthetic persona',
            features: featuresPayload,
            models: {
              lanes: { chat: { routes: [], fallback: null, last: null }, task: { routes: [], fallback: null, last: null } },
              catalog: [],
            },
            dataDir: '/synthetic',
          }),
        }
      }
      if (url === 'api/kin/traits') return { ok: true, status: 200, json: async () => ({ traits: [] }) }
      if (url === 'api/kin/talk') return { ok: true, status: 200, json: async () => ({ held: 0, replyChoice: 'always', energy: { enabled: false } }) }
      return { ok: true, status: 200, json: async () => ({}) }
    }

    const app = fakeReact.mount(() => fakeReact.jsx(settingsMod.Settings, { tabRequest: { tab: 'her', id: 1 } }))
    await app.flush()

    assert.ok(textOf(app.tree).includes('后台为每个人整理 800 字以内的常驻印象（持久事实、关键日期、近期状态与检索线索），新会话首轮带入不重复占上下文；更多旧事仍去记忆库找'))
    const toggle = findOne(app.tree, (n) => n.props.role === 'switch' && n.props['aria-label'] === '人物印象卡')
    assert.ok(toggle)
    assert.equal(toggle.props['aria-checked'], true, 'person_impressions must default ON when not explicitly false')

    // Turning OFF sends { person_impressions: false }.
    toggle.props.onClick()
    await app.flush()
    assert.deepEqual(posts[0], { person_impressions: false })
    assert.equal(findOne(app.tree, (n) => n.props.role === 'switch' && n.props['aria-label'] === '人物印象卡').props['aria-checked'], false)

    // Failed toggle back ON rolls back to false and shows error.
    failFeaturePost = true
    findOne(app.tree, (n) => n.props.role === 'switch' && n.props['aria-label'] === '人物印象卡').props.onClick()
    await app.flush()
    assert.deepEqual(posts[1], { person_impressions: true })
    assert.equal(findOne(app.tree, (n) => n.props.role === 'switch' && n.props['aria-label'] === '人物印象卡').props['aria-checked'], false)
    assert.ok(textOf(findOne(app.tree, (n) => hasClass(n, 'kin-error'))).includes('Feature toggle failed'))

    app.unmount()
  })

  it('kin.css includes liquid-glass styles, dark mode contrast rules, World tile, and reduced-motion rules for impressions', () => {
    const css = readFileSync(join(kinRoot, 'src/client/kin.css'), 'utf8')
    assert.ok(css.includes('.kin-tile[data-tile="impressions"]'))
    assert.ok(css.includes('::view-transition-group(kin-impressions)'))
    assert.ok(css.includes('.kin-impressions-grid'))
    assert.ok(css.includes('.kin-imp-drawer'))
    assert.ok(css.includes('.kin-imp-tag-manual'))
    assert.ok(css.includes('.kin-imp-tag-dirty'))
    assert.ok(css.includes('.kin-imp-tag-recall'))
    assert.ok(css.includes('body[data-ds-dark-theme] .kin-imp-tag-manual'))
    assert.ok(css.includes('body[data-ds-dark-theme] .kin-imp-tag-dirty'))
    assert.ok(css.includes('body[data-ds-dark-theme] .kin-imp-tag-recall'))
    assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'))
    assert.ok(css.includes('.kin-impressions *'))
  })
})
