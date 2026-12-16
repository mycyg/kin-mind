import { describe, it, before, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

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

export async function loadUi(components) {
  // Bundle the UI and the same fake React runtime as ui-person-impressions in memory.
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../src/client/', import.meta.url)),
      contents: `
        export * as fakeReact from 'react'
        export * as apiMod from './api.ts'
        ${components}
      `,
    },
    format: 'esm', platform: 'node', bundle: true, write: false, jsx: 'automatic',
    plugins: [{
      name: 'fake-react',
      setup(builder) {
        builder.onResolve({ filter: /^react(?:-dom|\/jsx-runtime)?$/ }, () => ({ path: 'react', namespace: 'fake' }))
        builder.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: FAKE_REACT_SOURCE }))
      },
    }],
  })
  const url = 'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
  return import(url)
}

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

function field(tree, name) {
  const label = findOne(tree, (n) => n.type === 'label' && textOf(n).startsWith(name))
  assert.ok(label, 'Missing field ' + name)
  return findOne(label, (n) => ['input', 'select', 'textarea'].includes(n.type))
}

function installEnv() {
  const { window, document, fetch } = globalThis
  const listeners = { addEventListener() {}, removeEventListener() {} }
  globalThis.window = listeners
  globalThis.document = { ...listeners, hidden: false }
  return { restore() { Object.assign(globalThis, { window, document, fetch }) } }
}

const root = 'api/kin/wechat-archive'
const ok = (data) => ({ ok: true, status: 200, json: async () => structuredClone(data) })
const at = '2026-06-12T04:50:00Z'

// The memory event suite imports the same renderer without registering this suite twice.
export { findAll, findOne, findButton, field, textOf, installEnv, ok }

if (import.meta.main) describe('WeChat archive settings', () => {
  let fakeReact, apiMod, archiveMod, settingsMod
  let env, app, posts, gets, config, status, conversations, events, timeline

  before(async () => {
    const modules = await loadUi(`
      export * as archiveMod from './WeChatArchive.tsx'
      export * as settingsMod from './Settings.tsx'
    `)
    fakeReact = modules.fakeReact
    apiMod = modules.apiMod
    archiveMod = modules.archiveMod
    settingsMod = modules.settingsMod
  })

  beforeEach(() => {
    apiMod.invalidateApi()
    env = installEnv()
    posts = []
    gets = []
    config = {
      enabled: true, adapter: 'wx4_sqlcipher', dbDir: 'sample-db', dbPath: 'sample.sqlite', mediaDir: '',
      hasKey: true, pollMinutes: 10, backfillDays: 30, eventizeEnabled: true,
      multimodal: { voiceAsr: false, imageVision: true, imageDailyLimit: 12, fileExcerpt: true },
    }
    status = {
      enabled: true, adapter: config.adapter, ready: true, key_configured: true,
      last_sync_at: at, last_error: null,
      stats: {
        conversations_total: 3, conversations_query: 1, conversations_memory: 1,
        messages_indexed: 174, episodes_total: 8, events_total: 1, events_ongoing: 1, file_links_total: 3,
      },
    }
    conversations = [
      { conv_id: 'c1', display_name: '示例工作群', kind: 'group', tier: 'query', last_message_at: at, message_count: 124 },
      { conv_id: 'c2', display_name: '示例联系人', kind: 'p2p', tier: 'off', message_count: 0 },
      { conv_id: 'c3', display_name: '排期小组', kind: 'group', tier: 'memory', message_count: 50 },
    ]
    events = [{
      event_id: 'e1', title: '样刊校对', status: 'ongoing', revision: 3, summary: '封面已定稿。',
      key_decisions: [], open_items: ['确认页码'], related_files: ['sample/proof.pdf'],
      participants: [], conv_names: ['排期小组'], first_at: at, last_at: at,
    }]
    timeline = [
      { at, conv_name: '示例排版组', note: '校样发出', source: 'auto', episode_ids: ['ep-1'] },
      { at: '2026-06-12T06:00:00Z', conv_name: '示例印刷组', note: '收到批注', source: 'manual' },
    ]
    globalThis.fetch = async (url, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body)
        posts.push({ url, body })
        if (url === root + '/config') {
          const { keyHex, clearKey, ...fields } = body
          config = { ...config, ...fields, hasKey: clearKey ? false : !!keyHex || config.hasKey }
          return ok({ saved: true, config })
        }
        if (url === root + '/tier') {
          conversations.find((c) => c.conv_id === body.convId).tier = body.tier
          return ok({ ok: true })
        }
        if (url === root + '/purge') {
          events = events.filter((event) => event.event_id !== body.eventId)
          return ok({ purged: true })
        }
        if (url === root + '/event/update') {
          const event = events.find((item) => item.event_id === body.eventId)
          Object.assign(event, {
            title: body.title, status: body.status, summary: body.summary, revision: event.revision + 1,
            open_items: body.openItems, key_decisions: body.keyDecisions, timeline: [...body.timeline],
          })
          if (body.addProgress) event.timeline.push({ at: '2026-06-12T08:30:00Z', ...body.addProgress })
          return ok({ ok: true, event })
        }
        if (url === root + '/event/merge') {
          events = events.filter((event) => !body.sourceEventIds.includes(event.event_id))
          status.stats.events_total = events.length
          return ok({ ok: true })
        }
        if (url === root + '/eventize') {
          status.last_eventize_at = at
          status.stats.pending_episodes = 0
          events[0].summary = '已整理出新进展'
          return ok({ ok: true })
        }
        if (url === root + '/sync') return ok({ synced: true })
        if (url === root + '/backfill') return ok({ ok: true })
        throw new Error('Unexpected POST ' + url)
      }
      gets.push(url)
      if (url === root + '/config') return ok({ config })
      if (url === root + '/status') return ok({ status })
      if (url === root + '/conversations' || url === root + '/conversations?refresh=1') return ok({ conversations })
      if (url.startsWith(root + '/events?limit=30')) {
        const params = new URLSearchParams(url.split('?')[1])
        return ok({ events: events.filter((event) =>
          (!params.has('status') || params.get('status') === event.status) &&
          (!params.has('query') || (event.title + event.summary).includes(params.get('query')))) })
      }
      if (url === root + '/event?eventId=e1') {
        return ok({ event: { ...events[0], key_decisions: ['采用双栏'], timeline: [...timeline].reverse() } })
      }
      if (url === 'api/kin/people') return ok({ people: [], groups: [], strangers: [] })
      if (url === 'api/kin/mcp-bridges') return ok({ bridges: [{ id: 'demo', connected: true, enabled: true, toolCount: 1 }] })
      if (url.startsWith(root)) throw new Error('Unexpected GET ' + url)
      return ok({})
    }
  })

  afterEach(() => {
    app?.unmount()
    env.restore()
  })

  async function mount() {
    app = fakeReact.mount(() => fakeReact.jsx(archiveMod.WeChatArchive, {}))
    await app.flush()
  }

  async function click(label, tree = app.tree) {
    const button = findButton(tree, label)
    assert.ok(button, 'Missing button ' + label)
    assert.ok(!button.props.disabled, 'Disabled button ' + label)
    button.props.onClick()
    await app.flush()
  }

  async function submit(form) {
    form.props.onSubmit({ preventDefault() {} })
    await app.flush()
  }

  const password = () => findOne(app.tree, (n) => n.type === 'input' && n.props.type === 'password')
  const row = (name) => findOne(app.tree, (n) => n.type === 'li' && textOf(n).includes(name))

  async function change(input, value) {
    input.props.onChange({ target: { value, valueAsNumber: Number(value) } })
    await app.flush()
  }

  it('places the archive between bridges and people on the connect tab and reads live stats after sync', async () => {
    status.last_error = '示例数据库暂不可用'
    app = fakeReact.mount(() => fakeReact.jsx(settingsMod.Settings, { tabRequest: { tab: 'connect', id: 1 } }))
    await app.flush()
    const text = textOf(app.tree)
    assert.match(text, /外部桥接.*微信工作上下文.*她认识的人/s)
    for (const part of ['上次同步', '按需可查 1', '事件化记忆 1', '活跃事件 1', '消息索引 174', status.last_error]) {
      assert.ok(text.includes(part), part)
    }
    status.last_error = null
    status.stats.messages_indexed++
    await click('立即同步')
    assert.deepEqual(posts, [{ url: root + '/sync', body: {} }])
    assert.match(textOf(app.tree), /消息索引 175/)
    assert.doesNotMatch(textOf(app.tree), /示例数据库暂不可用/)
  })

  it('keeps a configured key write-only, clears the input after saving and omits blank keys', async () => {
    const secret = 'ab'.repeat(32)
    status.last_error = '示例错误 ' + secret
    await mount()
    assert.match(textOf(app.tree), /密钥已配置（仅本地 0600 保存）/)
    assert.equal(password().props.value ?? password().props.defaultValue ?? password().hostObj.value, '')
    assert.ok(!textOf(app.tree).includes(secret))
    assert.deepEqual(gets, [root + '/config', root + '/status'])
    password().hostObj.value = secret
    password().props.onChange({ target: { value: secret } })
    await app.flush()
    await submit(findOne(app.tree, (n) => n.type === 'form'))
    assert.equal(posts[0].url, root + '/config')
    assert.equal(posts[0].body.keyHex, secret)
    assert.ok(!('hasKey' in posts[0].body))
    assert.equal(password().hostObj.value, '')
    assert.ok(!textOf(app.tree).includes(secret))
    await submit(findOne(app.tree, (n) => n.type === 'form'))
    assert.ok(!('keyHex' in posts[1].body))
    await click('清除密钥')
    await click('确认清除密钥')
    assert.deepEqual(posts[2], { url: root + '/config', body: { clearKey: true } })
    assert.doesNotMatch(textOf(app.tree), /密钥已配置/)
  })

  it('uses the selected SQLite file without sending a hidden key or directory', async () => {
    await mount()
    password().hostObj.value = 'de'.repeat(32)
    findOne(app.tree, (n) => n.type === 'select').props.onChange({ target: { value: 'moect_sqlite' } })
    await app.flush()
    assert.equal(password(), undefined)
    assert.ok(findOne(app.tree, (n) => n.type === 'input' && n.props.value === 'sample.sqlite'))
    findOne(app.tree, (n) => n.props['aria-label'] === '语音转写').props.onClick()
    await app.flush()
    const limit = findOne(app.tree, (n) => n.type === 'label' && textOf(n).includes('图片每日上限'))
    findOne(limit, (n) => n.type === 'input').props.onChange({ target: { valueAsNumber: 24 } })
    await app.flush()
    await submit(findOne(app.tree, (n) => n.type === 'form'))
    const { body } = posts[0]
    assert.equal(body.adapter, 'moect_sqlite')
    assert.equal(body.dbPath, 'sample.sqlite')
    assert.ok(!('dbDir' in body) && !('keyHex' in body))
    assert.deepEqual(body.multimodal, { voiceAsr: true, imageVision: true, imageDailyLimit: 24, fileExcerpt: true })
  })

  it('keeps the last saved tier visible and shows the error when a change fails', async () => {
    await mount()
    await click('会话白名单')
    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({ error: '授权更新失败' }) })
    await click('关闭', row('示例工作群'))
    assert.match(textOf(row('示例工作群')), /授权更新失败/)
    assert.equal(findButton(row('示例工作群'), '按需可查').props['aria-pressed'], true)
    assert.equal(findButton(row('示例工作群'), '关闭').props.disabled, false)
  })

  it('scans and filters chats, then updates only the selected conversation tier', async () => {
    await mount()
    await click('会话白名单')
    assert.match(textOf(row('示例工作群')), /群聊.*124 条/)
    assert.match(textOf(row('示例联系人')), /私聊/)
    assert.ok(!findButton(row('示例联系人'), '补建历史'))
    await click('刷新会话列表')
    assert.ok(gets.includes(root + '/conversations?refresh=1'))
    findOne(app.tree, (n) => n.props.type === 'search').props.onChange({ target: { value: '联系人' } })
    await app.flush()
    assert.equal(row('示例工作群'), undefined)
    await click('事件化记忆', row('示例联系人'))
    assert.deepEqual(posts, [{ url: root + '/tier', body: { convId: 'c2', tier: 'memory' } }])
    assert.equal(findButton(row('示例联系人'), '事件化记忆').props['aria-pressed'], true)
    assert.ok(findButton(row('示例联系人'), '补建历史'))
  })

  it('submits the chosen dates and requires confirmation before purging a conversation', async () => {
    await mount()
    await click('会话白名单')
    await click('补建历史', row('示例工作群'))
    const dates = findAll(app.tree, (n) => n.props.type === 'date')
    dates[0].props.onChange({ target: { value: '2026-06-01' } })
    dates[1].props.onChange({ target: { value: '2026-06-12' } })
    await app.flush()
    await submit(findOne(row('示例工作群'), (n) => n.type === 'form'))
    assert.deepEqual(posts[0], { url: root + '/backfill', body: { convId: 'c1', start: '2026-06-01', end: '2026-06-12' } })
    await click('清除', row('示例工作群'))
    assert.equal(posts.length, 1)
    await click('确认清除', row('示例工作群'))
    assert.deepEqual(posts[1], { url: root + '/purge', body: { convId: 'c1' } })
  })

  it('displays recent events and deletes an event by eventId only', async () => {
    await mount()
    await click('近期微信事件')
    const eventText = textOf(row('样刊校对'))
    for (const part of ['进行中', '第 3 版', '封面已定稿。', '确认页码', 'proof.pdf']) assert.ok(eventText.includes(part))
    assert.ok(!eventText.includes('sample/'))
    await click('删除', row('样刊校对'))
    assert.equal(posts.length, 0)
    await click('确认删除')
    assert.deepEqual(posts, [{ url: root + '/purge', body: { eventId: 'e1' } }])
    assert.equal(row('样刊校对'), undefined)
    assert.match(textOf(app.tree), /还没有微信事件/)
  })

  it('defaults the automatic event interval to 30 minutes and saves the chosen interval separately', async () => {
    await mount()
    const interval = field(app.tree, '事件整理间隔（分钟）')
    const { type, min, max, required, value } = interval.props
    assert.deepEqual({ type, min, max, required, value }, { type: 'number', min: 10, max: 240, required: true, value: 30 })
    await change(interval, '45')
    await submit(findOne(app.tree, (n) => n.type === 'form'))
    assert.equal(posts[0].url, root + '/config')
    assert.equal(posts[0].body.eventizeMinutes, 45)
    assert.equal(posts[0].body.pollMinutes, 10)
    assert.equal(field(app.tree, '事件整理间隔').props.value, 45)
  })

  it('filters recent events by status and search together, and resets both filters', async () => {
    events.push({ ...events[0], event_id: 'e2', title: '打印样张', status: 'pending', summary: '测试纸张 & 色彩' })
    await mount()
    await click('近期微信事件')
    const search = findOne(app.tree, (n) => n.props.placeholder === '搜索事件标题或内容')
    await click('待处理')
    assert.ok(row('打印样张'))
    assert.equal(row('样刊校对'), undefined)
    await change(search, '封面')
    assert.match(textOf(app.tree), /没找到匹配的事件/)
    await click('全部')
    assert.ok(row('样刊校对'))
    assert.equal(row('打印样张'), undefined)
    await change(search, '纸张 & 色彩')
    assert.ok(row('打印样张'))
    await change(search, '')
    assert.ok(row('样刊校对'))
    assert.ok(row('打印样张'))
  })

  it('previews the latest progress and expands the complete timeline in chronological order', async () => {
    events[0].timeline = [...timeline].reverse()
    await mount()
    await click('近期微信事件')
    assert.match(textOf(row('样刊校对')), /最新进展.*收到批注/)
    assert.doesNotMatch(textOf(row('样刊校对')), /校样发出/)
    assert.equal(findButton(row('样刊校对'), '合并到'), undefined)
    await click('展开详情', row('样刊校对'))
    assert.ok(gets.includes(root + '/event?eventId=e1'))
    const detail = row('样刊校对')
    assert.match(textOf(detail), /时间进展.*示例排版组.*校样发出.*示例印刷组.*收到批注/s)
    assert.deepEqual(findAll(detail, (n) => n.type === 'time').map((n) => n.props.dateTime), timeline.map((item) => item.at))
    for (const part of ['采用双栏', '确认页码', 'proof.pdf', '排期小组']) assert.ok(textOf(detail).includes(part))
    assert.ok(!textOf(detail).includes('sample/'))
    await click('收起', detail)
    assert.doesNotMatch(textOf(row('样刊校对')), /时间进展|校样发出/)
  })

  it('edits the full event, preserves timeline sources, removes a step and appends a note', async () => {
    events[0].timeline = [timeline[1]]
    await mount()
    await click('近期微信事件')
    await click('编辑', row('样刊校对'))
    const form = findOne(row('样刊校对'), (n) => n.type === 'form')
    assert.equal(field(form, '关键决定').props.value, '采用双栏')
    await change(field(form, '标题'), '样刊复核')
    await change(field(form, '状态'), 'pending')
    await change(field(form, '摘要'), '等待复核。')
    await change(field(form, '关键决定'), '采用双栏\n\n 换封底 ')
    await change(field(form, '未决项'), ' 页码\n图注 ')
    await change(field(form, '补充时间进展'), ' 已发复核稿 ')
    await click('移除', findOne(form, (n) => n.type === 'li' && textOf(n).includes('收到批注')))
    assert.equal(posts.length, 0)
    await submit(form)
    assert.deepEqual(posts, [{ url: root + '/event/update', body: {
      eventId: 'e1', title: '样刊复核', status: 'pending', summary: '等待复核。',
      keyDecisions: ['采用双栏', '换封底'], openItems: ['页码', '图注'], timeline: [timeline[0]],
      addProgress: { note: '已发复核稿' },
    } }])
    assert.match(textOf(row('样刊复核')), /待处理.*第 4 版.*已发复核稿/s)
    assert.equal(gets.filter((url) => url === root + '/status').length, 2)
  })

  it('merges only into another event after confirmation and refreshes the drawer', async () => {
    events.push({ ...events[0], event_id: 'e2', title: '校样汇总' })
    status.stats.events_total = 2
    await mount()
    await click('近期微信事件')
    await click('合并到…', row('样刊校对'))
    const form = findOne(row('样刊校对'), (n) => n.type === 'form')
    const select = field(form, '合并到')
    assert.deepEqual(findAll(select, (n) => n.type === 'option').map(textOf), ['校样汇总'])
    await change(select, 'e2')
    await change(field(form, '合并说明'), '同一份校样')
    await click('合并', form)
    assert.equal(posts.length, 0)
    await click('确认合并', form)
    assert.deepEqual(posts, [{ url: root + '/event/merge', body: {
      sourceEventIds: ['e1'], targetEventId: 'e2', progressNote: '同一份校样',
    } }])
    assert.equal(row('样刊校对'), undefined)
    assert.ok(row('校样汇总'))
    assert.match(textOf(app.tree), /共 1 件/)
  })

  it('organizes immediately and refreshes events and pending episode counters', async () => {
    status.stats.pending_episodes = 4
    await mount()
    assert.match(textOf(app.tree), /待整理片段 4/)
    assert.doesNotMatch(textOf(app.tree), /上次整理/)
    await click('近期微信事件')
    await click('立即整理')
    assert.deepEqual(posts, [{ url: root + '/eventize', body: {} }])
    assert.match(textOf(app.tree), /上次整理 .*已整理出新进展/s)
    assert.doesNotMatch(textOf(app.tree), /待整理片段/)
  })

  it('refreshes the current filter when organization finishes after a filter change', async () => {
    events.push({ ...events[0], event_id: 'e2', title: '待印样张', status: 'pending' })
    const originalFetch = globalThis.fetch
    const done = Promise.withResolvers()
    globalThis.fetch = async (url, init) => {
      if (url === root + '/eventize') await done.promise
      return originalFetch(url, init)
    }
    await mount()
    await click('近期微信事件')
    await click('立即整理')
    await click('待处理')
    assert.equal(row('样刊校对'), undefined)
    events[1].summary = '刚整理的样张'
    done.resolve()
    await app.flush()
    assert.match(textOf(row('待印样张')), /刚整理的样张/)
    assert.equal(!!row('样刊校对'), false)
  })
})
