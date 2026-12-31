import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { setMaxListeners } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import ts from 'typescript'

const root = resolve(import.meta.dirname, '..')
const temp = mkdtempSync(join(root, '.test-ui-living-glass-'))
after(() => rmSync(temp, { recursive: true, force: true }))

let ui
before(async () => {
  // Share the reconciler without registering the other suite's tests (as in ui-upgrade-client).
  const source = ts.createSourceFile('ui.mjs', readFileSync(join(root, 'test/ui-person-impressions.test.mjs'), 'utf8'), ts.ScriptTarget.Latest)
  const runtime = source.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
    .find(d => d.name.text === 'FAKE_REACT_SOURCE').initializer.text
  const react = join(temp, 'react.mjs')
  writeFileSync(react, runtime.replace('export const useContext = context => context.value', `
    export let menu
    export const useContext = context => {
      const value = context.value
      if (!value?.isOpen || !value?.open) return value
      return { ...value, open(anchor, options) { menu = { anchor, ...options } } }
    }`).replace('if (inst.props.ref) {', `
    if (!reuse) inst.hostObj = document.createElement(vnode.type, inst.props)
    if (inst.props.ref) {`))
  const outfile = join(temp, 'ui.mjs')
  await build({
    stdin: { resolveDir: join(root, 'src/client'), contents: [
      "export { mount, jsx, menu } from 'react'",
      "export { More } from './lg/ui/Menu.js'",
      "export * from './lg/art/index.js'",
      ...['lg/views/dialogue/turns', 'lg/views/dialogue/marks', 'lg/views/almanac/days/struck', 'lg/views/studio/side/plan', 'lg/views/studio/room/transcript', 'lg/views/studio/room/useTasks', 'lg/views/lg-fetch', 'api', 'Page', 'theme', 'lg/store', 'lg/weather-bridge', 'lg/engine/world', 'lg/engine/colour']
        .map(name => "export * from './" + name + ".js'"),
    ].join('\n') },
    outfile, bundle: true, format: 'esm', jsx: 'automatic', loader: { '.css': 'text' },
    alias: { react, 'react/jsx-runtime': react, 'react-dom': react },
  })
  ui = await import(pathToFileURL(outfile).href)
})

function nodes(root, pred) {
  const found = []
  function visit(n) {
    if (!n) return
    if (pred(n)) found.push(n)
    if (n.child) visit(n.child)
    n.children?.forEach(visit)
  }
  visit(root)
  return found
}
const text = root => nodes(root, n => n.kind === 'text').map(n => n.text).join('').replace(/[\u2060\u200b]/g, '')
const hosts = (root, pred) => nodes(root, n => n.kind === 'host' && pred(n))
const tags = (root, tag) => hosts(root, n => n.type === tag)
const classes = (root, name) => hosts(root, n => n.props.className?.split(/\s+/).includes(name))
function one(list, name) {
  assert.equal(list.length, 1, 'Expected one ' + name + ', found ' + list.length)
  return list[0]
}
const cls = (root, name) => one(classes(root, name), name)
const attr = (root, key, value) => one(hosts(root, n => n.props[key] === value), key + '=' + value)
const label = (root, value) => attr(root, 'aria-label', value)
const btn = (root, name) => one(tags(root, 'button').filter(n => typeof name === 'string' ? text(n) === name : name.test(text(n))), name)
function includes(root, ...parts) {
  const shown = text(root)
  for (const part of parts) assert.ok(shown.includes(part), 'Missing ' + part + ' in ' + shown.slice(0, 600))
}

// Keep WebGL unavailable for LivingWorld, but record each canvas's own 2D drawing.
function recordingContext(canvas) {
  const calls = []
  const ctx = { canvas, calls, measureText: value => ({ width: value.length * 12 }), createImageData: (w,h) => ({data:new Uint8ClampedArray(w*h*4)}), moveTo() {}, lineTo() {}, save() {}, restore() {}, translate() {}, rotate() {}, scale() {}, ellipse() {} }
  for (const method of ['fillRect', 'clearRect', 'drawImage', 'putImageData', 'createLinearGradient', 'beginPath', 'arc', 'stroke', 'fill']) {
    ctx[method] = (...args) => {
      calls.push([method, ...args])
      if (method === 'createLinearGradient') return { addColorStop() {} }
    }
  }
  return ctx
}

function element(type, props) {
  const attributes = new Map()
  let context
  const style = { setProperty(k, v) { this[k] = v }, removeProperty(k) { delete this[k] }, getPropertyValue(k) { return this[k] ?? '' } }
  return Object.assign(new EventTarget(), {
    getAnimations() { return [] }, animate() { return { finished: Promise.resolve(), cancel() {} } },
    hasPointerCapture() { return true }, setPointerCapture() {}, releasePointerCapture() {},
    append(...nodes) { this.children = [...(this.children ?? []), ...nodes] },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false } },
    type, tagName: type.toUpperCase(), style, dataset: {}, value: '', isConnected: true,
    nodeType: props?.className?.startsWith('look-band') || props?.className==='look-lens' || props?.['data-shell'] === 'living-glass' || type === 'span' && props?.hidden ? 1 : undefined, ownerDocument: document,
    clientWidth: 1200, clientHeight: 800, scrollTop: 0, scrollHeight: 400,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 1200, height: 800 }),
    getContext(kind) { return type === 'canvas' && kind === '2d' ? (context ??= recordingContext(this)) : null },
    scrollTo({ top }) { this.scrollTop = top }, replaceChildren(...nodes) { this.children = nodes },
    hasAttribute: key => attributes.has(key), closest(selector) { return selector === '.sheet' ? document.lookup('.sheet') : selector === '.inst' ? this : null }, querySelector: selector => document.lookup(selector), offsetWidth: 1200, querySelectorAll: selector => selector.includes('.view[data-active]') ? [document.lookup('settings-search')] : [],
    getAttribute: k => attributes.get(k) ?? null, setAttribute: (k, v) => attributes.set(k, v),
    removeAttribute: k => attributes.delete(k), toggleAttribute: (k, on) => on ? attributes.set(k, '') : attributes.delete(k),
    tabIndex: props?.tabIndex,
    focus() {
      if (this.tabIndex >= -1 || ['button', 'input', 'select', 'textarea', 'a', 'summary'].includes(type)) document.activeElement = this
    },
    contains(n) { return n?.ownerDocument === document },
    showModal() { this.open = true }, close() { this.open = false }, select() {}, matches: () => false,
    scrollIntoView(options) { this.scrolled = options }, setSelectionRange() {}, remove() {},
  })
}

const now = Date.parse('2026-04-15T05:00:00Z')
const at = minutes => new Date(now + minutes * 60000).toISOString()
const locationData = { updatedAt: at(-1), source: 'manual', label: '东京', city: '东京', lat: 35.68, lon: 139.76, tz: 'Asia/Tokyo' }
const ambient = { location: locationData, now: { weather35: '小雨', tempC: 17, feelsLikeC: 16 }, hourly24: [], warnings: [] }
const snapshot = { at: at(-120), localHour: 12, feeling: '午间轻快', undertone: '晴朗', valence: 0.4, arousal: 0.3, energy: 73, rhythmPhase: 'awake' }
const timeline = { date: '2026-04-15', tz: locationData.tz, isToday: true, asOf: at(0), hourlyWeather: [],
  snapshots: [{ ...snapshot, localHour: 9, at: at(-300), energy: 51 }, snapshot],
  moments: [{ id: 'moment_a', kind: 'reminder', at: at(-120), localHour: 12, title: '午后画展' }] }
const health = { replies: [], problems: [], now: { rounds: [] }, checked: {}, resolved: [], days: [], frozen: null }
const rhythm = { preset: 'balanced', interactionSettleSeconds: 30, idleMinMinutes: 10, idleMaxMinutes: 40,
  idleQuietMinutes: 60, enrichmentSettleMinutes: 30, concernStaleDays: 10, coalesceDelivery: true }
const home = {
  overview: { affect_layers: { feeling: '心情舒畅' } },
  state: { dimensions: { energy: { value: 73, label: '精力', baseline: 60 } }, dimension_groups: [],
    appraisal_summary: { reason: '在想纸飞机', at: at(-2) }, concerns: [],
    desires: [{ id: 'wish_a', content: '画一幅星图', status: 'wanted' }] },
  drives: { boredom: { value: 34, threshold: 70, bored: false }, intimacy: { value: 42, threshold: 80 } },
  liveness: {}, plans: [], heartbeat: { review: { state: 'complete' } }, nextReview: at(5), chat: { sessionId: 'session_a' },
}
const calendar = { items: [{ id: 'item_a', at: at(20), kind: 'reminder', title: '整理画册' }], routines: [], cycles: [] }
const axis = value => ({ value, signals: [{ label: '模拟读数' }] })
const observable = value => ({ getSnapshot: () => value, subscribe: () => () => {} })
function sessionContext(t) {
  const entries = [
    { type: 'user/message', data: { id: 'msg_a', source: { kind: 'user' }, content: [{ type: 'text', text: '今天画什么' }] } },
    { type: 'assistant/message', data: { turn: 1, step: 1, message: { id: 'msg_b', content: [{ type: 'text', text: '画一只纸鹤' }] } } },
  ].map((event, i) => ({ type: 'persistent', event: { ...event, seq: i + 1, time: at(i - 2) } }))
  const session = { ...observable({ openState: 'open', pendingSubmissions: [] }),
    beginSubmission: t.mock.fn(() => ({ requestId: 'req_a', abandon() {} })), prompt: t.mock.fn(async () => ({ ok: true })) }
  const binding = { ...home.chat, session, eventSource: observable({ entries }) }
  return { session, get() {}, sessions: { retain: () => ({ ready: Promise.resolve(binding), release() {} }) } }
}

async function page(t, { routes = {}, glass = {}, shell = 'living-glass', search = '' } = {}) {
  ui.invalidateApi()
  ui.colour.set(ui.DEFAULT_COLOUR)
  for (const store of [ui.navStore, ui.ambientStore, ui.draftStore, ui.toastStore, ui.menuStore]) store.reset()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now })
  const ctx = sessionContext(t)
  const starts = t.mock.method(ui.LivingWorld.prototype, 'start')
  const calls = [], storage = new Map()
  let appearance = { ...ui.DEFAULT_APPEARANCE_DATA, uiShell: shell, livingGlass: { motion: 'still', ...glass } }
  const endpoints = {
    appearance: ({ body }) => {
      if (body) appearance = { ...appearance, ...body, livingGlass: { ...appearance.livingGlass, ...body.livingGlass } }
      return appearance
    },
    settings: { features: {}, persona: 'Kin' }, traits: { traits: [] }, people: { people: [], groups: [], strangers: [] }, impressions: { people: [] },
    home, ambient, calendar, 'day-timeline': timeline, chat: home.chat, health, rhythm,
    'owner-state': { status: 'ready', reasoning: '午后读数', axes: { energy: axis(65), company: axis(42), load: axis(31) } },
    work: { work: [], summary: { waiting: 0, running: 0 } }, elsewhere: { turns: [] }, hear: { hearing: false },
    contact: { rules: { enabled: false }, people: {}, alerts: [], deliveries: [], activity: {}, status: {} },
    'scene/manifest': { assetHash: 'sample', scenes: {}, fonts: {} },
    'chat/second-opinion': { requests: [] }, 'memories/action': { cleanup: 'complete' },
    'memory/embed-status': { mode: 'hybrid', missing_vectors: 0 },
    channels: {}, explore: { plans: [], wishes: [] },
    'orchestrator/config': { swarmEnabled: false, specialists: [] }, 'orchestrator/status': { specialists: [] },
    'skills/recipes': { recipes: [], readyRecipes: [] }, 'steward/goal': { goal: null, running: false },
    ...routes,
  }
  const location = new URL('https://example.invalid/' + search)
  const window = Object.assign(new EventTarget(), { setInterval, clearInterval, setTimeout, clearTimeout, location })
  const fontStyles = new Set()
  const sheetNodes = new Map()
  const document = Object.assign(new EventTarget(), { documentElement: { dataset: {}, style: { getPropertyValue() { return '' } } }, defaultView: window, baseURI: location.href, createElement(type,props) {
      const node = element(type,props)
      if (props?.className?.split(' ').includes('sheet')) sheetNodes.set('.sheet',node)
      if (props?.className==='sheet-mist') sheetNodes.set('.sheet-mist',node)
      return node
    },
    createTreeWalker(root) {
      const data = text(hosts(view.tree,n=>n.hostObj===root)[0])
      let first = true
      return {nextNode() { if (!first) return null; first=false; return {data} }}
    },
    createRange() {
      return {setStart(n,i) { this.start=i; this.data=n.data }, setEnd(n,i) { this.end=i },
        getClientRects() { return [{left:this.start*10,top:0,width:(this.end-this.start)*10,height:18}] }}
    },
    querySelector() { return null }, lookup(selector) {
      if (sheetNodes.has(selector)) return sheetNodes.get(selector)
      if (selector === 'settings-search') return hosts(view?.tree,n => n.props['aria-label']==='搜索设置')[0]?.hostObj
      if (selector === ':scope > .tray') return classes(view?.tree, 'tray')[0]?.hostObj ?? null
      const seq = selector.match(/^\[data-seq="(\d+)"\]$/)?.[1]
      if (seq) return hosts(view?.tree, n => n.props['data-seq'] === Number(seq))[0]?.hostObj ?? null
      const key = selector.match(/^\[data-key="(.+)"\]$/)?.[1]
      if (key) return hosts(view?.tree, n => n.props['data-key'] === key)[0]?.hostObj
      const id = selector.match(/\[data-id="([^"]+)"\]/)?.[1]
      return id ? hosts(view?.tree, n => n.props['data-id'] === id)[0]?.hostObj ?? null : null
    },
    activeElement: null, hasFocus: () => true, hidden: false, body: { dataset: {}, style: {}, hasAttribute: () => false },
    head: { append(node) {
      if (node.dataset.kinFonts !== undefined) {
        fontStyles.add(node)
        node.remove = () => fontStyles.delete(node)
      }
    } }, getElementById: id => hosts(view?.tree, n => n.props.id === id)[0]?.hostObj })
  setMaxListeners(0, window, document)
  const childObservers = new Set()
  const env = { NodeFilter:{SHOW_TEXT:4}, performance: {now:()=>Date.now()-now}, matchMedia: query=>({matches:query.includes('prefers-reduced-motion'),addEventListener(){},removeEventListener(){}}), DOMMatrixReadOnly: class { a=1; d=1; e=0; f=0 }, HTMLTextAreaElement: class {}, HTMLInputElement: class {}, HTMLElement: class {}, Element: class {}, window, document, location, history: { replaceState(_, __, url) { location.href = new URL(url, location).href } },
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) },
    getComputedStyle: node => node.style,
    MutationObserver: class {
      constructor(callback) { this.callback = callback }
      observe(target, options) { if (options.childList) childObservers.add(this) }
      disconnect() { childObservers.delete(this) }
    },
    FormData: class extends FormData {
      constructor(host) {
        super()
        const form = one(tags(view.tree, 'form').filter(n => n.hostObj === host), 'form')
        for (const { props } of tags(form, 'input')) if (props.name) this.set(props.name, props.value ?? props.defaultValue ?? '')
      }
    },
    requestAnimationFrame: fn => setTimeout(() => fn(performance.now()), 16), cancelAnimationFrame: clearTimeout,
    ResizeObserver: class { observe() {} disconnect() {} }, CSS: { escape: String, supports: () => true },
    async fetch(url, init = {}) {
      const [path, query] = url.split('?')
      const route = path.replace(/^api\/kin\//, '')
      const call = { path, method: init.method ?? 'GET', params: new URLSearchParams(query), body: init.body && JSON.parse(init.body), init }
      calls.push(call)
      const endpoint = endpoints[route]
      if (!endpoint) return Response.json({ error: 'Missing fixture for ' + path }, { status: 404 })
      const result = typeof endpoint === 'function' ? await endpoint(call) : endpoint
      return result instanceof Response ? result : Response.json(result ?? {})
    },
  }
  const saved = Object.getOwnPropertyDescriptors(globalThis)
  let view
  t.after(() => {
    try { view?.unmount() } finally {
      for (const k of Object.keys(env)) {
        if (saved[k]) Object.defineProperty(globalThis, k, saved[k])
        else delete globalThis[k]
      }
    }
  })
  Object.assign(globalThis, env)
  const flush = async () => {
    await view.flush(3)
    // Async sections can add the target row after the initial layout effect.
    for (const observer of childObservers) observer.callback([{ type: 'childList' }])
  }
  async function fire(n, handler, extra) {
    assert.ok(!n.props.disabled, 'Disabled: ' + text(n))
    await n.props[handler]({ target: n.hostObj, currentTarget: n.hostObj, nativeEvent: {}, preventDefault() {}, stopPropagation() {}, ...extra })
    await flush()
  }
  const requests = (route, method = 'GET') => calls.filter(c => c.path === 'api/kin/' + route && c.method === method)
  async function click(target) {
    const n = typeof target === 'string' ? btn(view.tree, target) : target
    if (n.type !== 'button' || n.props.type !== 'submit') return fire(n, 'onClick', { detail: 1 })
    assert.ok(!n.props.disabled, 'Disabled: ' + text(n))
    const form = one(tags(view.tree, 'form').filter(form => tags(form, 'button').includes(n)), 'submit button form')
    let prevented = false
    if (n.props.onClick) await fire(n, 'onClick', { detail: 1, preventDefault() { prevented = true } })
    if (!prevented) await fire(form, 'onSubmit', { nativeEvent: { submitter: n.hostObj } })
  }
  const Page = ui.createPage(ctx)
  view = ui.mount(() => ui.jsx(Page, {}))
  await flush()
  return {
    async pick(name) {
      const { items, anchor, onPick } = ui.menu
      const row = one(items.filter(i => i?.label === name || i?.value === name), name + ' in ' + items.map(i => i?.label))
      assert.ok(!row.disabled)
      if (row.run) await row.run(anchor)
      else onPick(row.value)
      await flush()
    },
    get pane() { return cls(view.tree, 'kin') },
    get world() { return starts.mock.calls.at(-1).this.state },
    fontStyles, session: ctx.session, requests, fire, flush, click,
    posts: route => requests(route, 'POST').map(c => c.body),
    post: route => one(requests(route, 'POST'), 'POST ' + route).body,
    tick: async ms => { t.mock.timers.tick(ms); await flush() },
    dock: id => click(attr(cls(view.tree, 'dock'), 'aria-controls', 'view-' + id)),
    view: id => attr(view.tree, 'id', 'view-' + id),
    change: (n, value) => { n.hostObj.value = value; n.hostObj.selectionStart = value.length; return fire(n, 'onChange') },
    key: (n, key) => fire(n, 'onKeyDown', { key }),
    shortcut: async (key, props) => {
      document.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key, ...props }))
      await flush()
    },
  }
}

test('Shell | query override, dock and command finder', async t => {
  const f = await page(t, { shell: 'classic', search: '?shell=living-glass&sample=1' })
  assert.equal(f.pane.props['data-shell'], 'living-glass')
  assert.equal(attr(f.pane, 'id', 'world').type, 'canvas')
  assert.deepEqual(classes(f.pane, 'view').map(n => n.props.id), ['view-presence', 'view-almanac', 'view-studio', 'view-settings'])
  assert.equal(label(f.pane, '提示').props['aria-live'], 'polite')
  assert.equal(f.pane.props['data-view'], 'presence')
  for (const id of ['almanac', 'studio', 'settings', 'presence']) {
    await f.dock(id)
    assert.equal(f.pane.props['data-view'], id)
    assert.equal(f.view(id).hostObj.inert, false)
    assert.equal(attr(cls(f.pane, 'dock'), 'aria-current', 'page').props['aria-controls'], 'view-' + id)
  }
  await f.shortcut('k', { metaKey: true })
  const finder = cls(f.pane, 'finder')
  assert.equal(finder.props['data-on'], '')
  await f.change(attr(finder, 'role', 'combobox'), '人物')
  await f.key(finder, 'Enter')
  assert.equal(f.pane.props['data-view'], 'almanac')
  assert.equal(attr(f.view('almanac'), 'id', 'almanac-room-people').props['aria-label'], '人物')
  assert.equal(finder.props['data-on'], undefined)
  assert.deepEqual(f.posts('appearance'), [])
  await f.shortcut('k', { ctrlKey: true })
  await f.change(attr(finder, 'role', 'combobox'), '切换为经典版')
  await f.key(finder, 'Enter')
  assert.equal(location.search, '?sample=1')
  assert.equal(f.pane.props['data-shell'], undefined)
  assert.deepEqual(f.post('appearance'), { uiShell: 'classic' })
})

const settings = async (f, name) => {
  if (f.pane.props['data-view'] !== 'settings') await f.dock('settings')
  await f.click(btn(label(f.view('settings'), '设置分类'), new RegExp('^' + name)))
  const panel = cls(f.view('settings'), 'set-page')
  for (let i = 0; i < 2; i++) {
    const more = classes(panel, 'deeper').flatMap(node => tags(node, 'button')).find(n => text(n).startsWith('还有'))
    if (more) await f.click(more)
  }
  return panel
}

test('Shell | persisted preference and classic round trip', async t => {
  const f = await page(t,{shell:null})
  assert.equal(f.pane.props['data-shell'], 'living-glass')
  assert.equal(f.requests('appearance').length, 1)
  const colours = await settings(f, '外观与字体')
  await f.click(btn(colours, '切换为经典版'))
  assert.equal(f.pane.props['data-shell'], undefined)
  assert.equal(ui.readCachedAppearance().uiShell, 'classic')
  await f.click(cls(f.pane, 'kin-shell-switch'))
  assert.equal(f.pane.props['data-shell'], 'living-glass')
  assert.deepEqual(f.posts('appearance'), [{ uiShell: 'classic' }, { uiShell: 'living-glass' }])
  assert.equal(ui.readCachedAppearance().uiShell, 'living-glass')
})

test('Presence | four cards, countdown, readings and active warning', async t => {
  const warnings = [
    { id: 'alert_a', headline: '阵风预警', typeName: '阵风', severity: 'moderate', effectiveTime: at(-1), expireTime: at(10) },
    { id: 'alert_b', headline: '过期预警', typeName: '暴雨', severity: 'extreme', expireTime: at(-1) },
  ]
  const f = await page(t, { routes: { ambient: { ...ambient, warnings } } })
  const presence = f.view('presence')
  assert.equal(classes(presence, 'inst-open').length, 4)
  const open = async (card, name) => {
    await f.click(cls(cls(presence, card), 'inst-open'))
    const panel = label(f.pane, name)
    assert.equal(panel.props['aria-label'], name)
    return panel
  }
  const close = () => f.click(classes(f.pane, 'unfold-close').at(-1))
  const mind = await open('inst-thought', '她在想')
  includes(mind, '在想纸飞机', '下次思考', '5 分钟后', '更多详情')
  await f.tick(60020)
  includes(mind, '4 分钟后')
  await close()
  includes(await open('inst-weather', '她的心情'), '比平时更有精神', '情绪效价 0.4 · 唤醒度 0.3', '精力73', '无聊', '34 · 阈值 70', '亲密 42 · 阈值 80')
  await close()
  const owner = await open('inst-self', '你的状态')
  assert.deepEqual(classes(owner, 'meter').map(text), ['精力65', '陪伴42', '负荷31'])
  includes(owner, '模拟读数')
  await close()
  assert.equal(f.requests('owner-state').length, 1)
  assert.deepEqual(f.posts('owner-state'), [])
  const next = await open('inst-next', '接下来')
  includes(next, '整理画册', '画一幅星图')
  includes(cls(presence,'kept-sign'),'风会很大，出门当心')
  assert.doesNotMatch(text(next), /过期预警/)
  await close()
  assert.equal(cls(presence, 'kept-sign').props['data-tone'], 'warn')
})

test('Presence | orbit scrubbing and real-time sky reset', async t => {
  const f = await page(t, { glass: { scene: 'winter-1', followDate: false, weatherOverride: 'heavy_snow', holdHour: 3 } })
  assert.equal(f.world.webgl, false)
  assert.equal(f.world.scene, 'winter-1')
  assert.equal(f.world.weather, 'heavy_snow')
  assert.equal(f.world.hour, 3)
  const orbit = label(f.pane, '当前时段')
  assert.equal(orbit.props.role, 'slider')
  assert.ok(tags(f.view('presence'), 'canvas').length >= 3)
  const sky = () => ui.ambientStore.getSnapshot()
  assert.equal(sky().keptLabel, '留在雪湖灯火，03:00，大雪')
  assert.equal(f.requests('day-timeline')[0].params.get('date'), new Date(now).toLocaleDateString('sv-SE'))
  await f.fire(orbit, 'onPointerDown', { pointerId: 1, isPrimary:true, button: 0, clientX: 0, clientY: 400 })
  assert.equal(f.world.hour, 6)
  await f.fire(orbit, 'onPointerMove', { pointerId: 1, clientX: 600, clientY: 0 })
  await f.fire(orbit, 'onPointerUp')
  assert.equal(f.world.hour, 12)
  assert.match(orbit.props['aria-valuetext'], /12:00/)
  await f.key(orbit, 'ArrowRight')
  assert.equal(f.world.hour, 12.25)
  await f.key(orbit,'Escape')
  await f.tick(1)
  await f.click('恢复实时')
  assert.deepEqual(f.post('appearance'), { livingGlass: { holdHour: null, weatherOverride: null, followDate: true } })
  assert.equal(f.requests('ambient').at(-1).params.get('force'), '1')
  assert.equal(f.world.hour, 14)
  assert.equal(f.world.scene, 'spring-1')
  assert.equal(f.world.weather, 'light_rain')
  assert.equal(sky().weather, f.world.weather)
  assert.equal(sky().keptLabel, null)
  assert.equal(classes(f.pane,'kept-let-go').length,0)
  includes(cls(f.pane, 'face-sub'), '东京 · 小雨 17°')
})

test('Presence | look outside and return', async t => {
  const f = await page(t)
  await f.shortcut('k', { metaKey: true })
  await f.change(attr(cls(f.pane,'finder'),'role','combobox'),'看看外面')
  await f.key(cls(f.pane, 'finder'), 'Enter')
  await f.tick(200)
  assert.equal(f.pane.props['data-outlook'], '')
  await f.click(label(f.pane, '回来'))
  assert.equal(f.pane.props['data-outlook'], undefined)
  await f.shortcut('k', { ctrlKey: true })
  await f.click(btn(cls(f.pane, 'finder'), '看看外面'))
  await f.tick(200)
  assert.equal(f.pane.props['data-outlook'], '')
  await f.shortcut('Escape')
  assert.equal(f.pane.props['data-outlook'], undefined)
})

async function menuAction(f, root, name) {
  const choices = nodes(root, n => n.kind === 'comp' && n.type === ui.More).flatMap(n => {
    const items = n.props.items
    return (typeof items === 'function' ? items() : items).filter(item => item?.label === name)
  })
  const action = one(choices, name)
  assert.ok(!action.disabled)
  await action.run(root.hostObj)
  await f.flush()
}
const raise = f => f.click(label(f.pane, '打开对话'))
test('Dialogue | three detents and session submission', async t => {
  const f = await page(t)
  const detent = () => cls(f.pane, 'sheet').props['data-detent']
  assert.equal(detent(), 'peek')
  await raise(f)
  assert.equal(detent(), 'half')
  await f.click(label(f.pane, '对话的高度'))
  assert.equal(detent(), 'full')
  assert.deepEqual(classes(cls(f.pane, 'sheet'), 'turn').map(n => n.props['data-from']), ['me', 'kin'])
  includes(cls(f.pane, 'sheet'), '今天画什么', '画一只纸鹤')
  const box = label(f.pane, '写给 Kin')
  await f.change(box, '再画一朵云')
  await f.key(box, 'Enter')
  assert.equal(f.session.beginSubmission.mock.calls[0].arguments[0].text, '再画一朵云')
  assert.deepEqual(one(f.session.prompt.mock.calls, 'prompt').arguments, [[{ type: 'text', text: '再画一朵云' }], 'queue', undefined, 'req_a'])
  assert.equal(box.props.value, '')
  await f.click(label(f.pane, '收起对话'))
  assert.equal(detent(), 'peek')
})

test('Dialogue | retry fetches the chat when there was no session to retain', async t => {
  let online = false
  const f = await page(t, { routes: {
    home: { ...home, chat: null },
    chat: () => online ? home.chat : Response.json({ error: '暂时没连上' }, { status: 503 }),
  } })
  await raise(f)
  online = true
  await f.click(btn(f.pane, '打开失败，请重试'))
  includes(cls(f.pane, 'sheet'), '今天画什么', '画一只纸鹤')
})

test('Dialogue | reopening a conversation never requests another expert review', async t => {
  const f = await page(t, { routes: {
    'orchestrator/status': team,
    'chat/second-opinion': ({ body }) => ({ requestId: body.requestId, specialistId: 'alpha', state: 'completed', summary: '再加一片云' }),
  } })
  await raise(f)
  const turn = attr(f.pane, 'data-from', 'kin')
  const actions = nodes(turn, n => n.kind === 'comp' && n.type === ui.More).flatMap(n =>
    typeof n.props.items === 'function' ? n.props.items() : n.props.items)
  const opinion = one(actions.filter(a => a?.label === '听听别人怎么说'), 'expert review')
  opinion.items[0].run()
  await f.flush()
  includes(f.pane, '再加一片云')
  await f.click(label(f.pane, '收起对话'))
  await raise(f)
  const starts = f.posts('chat/second-opinion').filter(body => body.action === 'start')
  assert.deepEqual(one(starts, 'review request').selection,
    { sessionId: 'session_a', seq: 2, messageId: 'msg_b', kind: 'assistant', blockIndex: 0 })
})

test('Dialogue | shutter streams privately and erases history', async t => {
  let stream
  const emit = (event, data) => stream.enqueue(new TextEncoder().encode('event: ' + event + '\r\ndata: ' + JSON.stringify(data) + '\r\n\r\n'))
  const f = await page(t, { routes: {
    'chat/ephemeral': () => new Response(new ReadableStream({ start(controller) { stream = controller } }),
      { headers: { 'Content-Type': 'text/event-stream' } }),
  } })
  await raise(f)
  const shutter = () => menuAction(f, cls(f.pane,'sheet-head'), '悄悄话')
  const send = async line => {
    await f.change(label(f.pane, '给 Kin 的悄悄话'), line)
    await f.click(cls(cls(f.pane,'composer'), 'send'))
    emit('meta', { ephemeral: true, route: 'chat' })
    emit('delta', { text: '一颗' })
    await f.flush()
    includes(cls(f.pane, 'sheet'), line, '一颗')
    assert.equal(cls(cls(f.pane,'composer'),'send').props['data-does'], 'stop')
    emit('delta', { text: '星星' })
    emit('done', { finishReason: 'stop', route: 'chat' })
    await f.flush()
    includes(cls(f.pane, 'sheet'), '一颗星星')
    assert.doesNotMatch(text(cls(f.pane, 'sheet')), /停止回复|重试/)
  }
  await shutter()
  await send('窗边有什么')
  assert.deepEqual(f.post('chat/ephemeral'), { text: '窗边有什么', includeMood: true, history: [] })
  assert.equal(f.requests('chat/ephemeral', 'POST')[0].init.cache, 'no-store')
  await send('还有呢')
  assert.deepEqual(f.posts('chat/ephemeral')[1].history, [{ role: 'user', text: '窗边有什么' }, { role: 'assistant', text: '一颗星星' }])
  await f.click('退出悄悄话')
  await f.tick(20)
  includes(cls(f.pane, 'sheet'), '今天画什么')
  assert.doesNotMatch(text(f.pane), /窗边有什么|一颗星星|退出悄悄话/)
  await shutter()
  assert.deepEqual(classes(cls(f.pane,'sheet'),'turn').map(n=>n.props['data-from']), ['me','kin'])
  await send('重新开始')
  assert.deepEqual(f.posts('chat/ephemeral')[2].history, [])
  const ask = async line => {
    await f.change(label(f.pane, '给 Kin 的悄悄话'), line)
    await f.click(cls(cls(f.pane, 'composer'), 'send'))
  }
  await ask('说一句')
  for (const part of ['听，', '``', '`json\n{"private_note":"隐藏内容",', '"action":"send","bubbles":[{"text":"风声"}]}\n```']) {
    emit('delta', { text: part })
    await f.flush()
    includes(cls(f.pane, 'sheet'), '听，')
    assert.doesNotMatch(text(cls(f.pane, 'sheet')), /隐藏内容|private_note|bubbles|```/)
  }
  emit('done', { finishReason: 'stop', route: 'chat' })
  await f.flush()
  includes(cls(f.pane, 'sheet'), '听，风声')
  await ask('给个例子')
  assert.equal(f.posts('chat/ephemeral').at(-1).history.at(-1).text, '听，风声')
  emit('delta', { text: '{"action":"open"}' })
  emit('done', { finishReason: 'stop', route: 'chat' })
  await f.flush()
  includes(cls(f.pane, 'sheet'), '{"action":"open"}')
  assert.equal(f.session.beginSubmission.mock.callCount(), 0)
  assert.equal(f.session.prompt.mock.callCount(), 0)
  assert.deepEqual(f.posts('chat/message-memory'), [])
})

const messageTarget = { ...home.chat, messageId: 'msg_b' }
test('Dialogue | provenance, session exclusion and semantic alignment', async t => {
  let excluded = false, fallback = false
  const f = await page(t, { routes: {
    'chat/provenance': ({ params }) => ({ ...messageTarget, alignmentState: params.get('align'), redactedCount: 0,
      items: [{ id: 'mem_a', tier: 'direct', text: '折纸笔记', who: 'Kin', excludedInSession: excluded, actions: { canExcludeInSession: true } }],
      spans: fallback && params.get('align') === 'lexical' ? [] : [{ start: params.get('align') === 'semantic' ? 1 : 3, end: 5, memoryId: 'mem_a' }] }),
    'chat/provenance/exclude': ({ body }) => {
      excluded = body.exclude
      return { ok: true, excluded }
    },
  } })
  await raise(f)
  await menuAction(f, attr(f.pane, 'data-from', 'kin'), '她想起了什么')
  const query = () => Object.fromEntries(f.requests('chat/provenance').at(-1).params)
  assert.deepEqual(query(), { ...messageTarget, align: 'lexical' })
  await f.click(cls(f.pane, 'lit'))
  includes(label(f.pane, '这是从哪儿来的'), '折纸笔记')
  assert.equal(text(cls(f.pane, 'lit')), '纸鹤')
  await f.click('这次先不提')
  assert.deepEqual(f.post('chat/provenance/exclude'), { ...home.chat, memoryId: 'mem_a', exclude: true })
  includes(cls(f.pane,'toasts'),'这次先不提了')
  await f.click(btn(cls(f.pane,'toasts'),'撤销'))
  assert.deepEqual(f.posts('chat/provenance/exclude')[1], { ...home.chat, memoryId: 'mem_a', exclude:false })
  fallback = true
  await menuAction(f, attr(f.pane,'data-from','kin'),'她想起了什么')
  await menuAction(f, attr(f.pane,'data-from','kin'),'她想起了什么')
  assert.deepEqual(query(), { ...messageTarget, align: 'semantic' })
  assert.equal(text(cls(f.pane, 'lit')), '一只纸鹤')
})

test('Dialogue | memorable, quiet, correct and delete one message', async t => {
  const f = await page(t, { routes: { 'chat/message-memory': ({ body }) => ({ ok: true, deleted: body.action === 'delete' || undefined }) } })
  await raise(f)
  const turn = attr(f.pane, 'data-from', 'kin')
  const action = async name => {
    await menuAction(f, turn, name)
  }
  await action('记住这句')
  includes(cls(f.pane,'toasts'), '已记住')
  await f.tick(6000)
  assert.equal(turn.props['data-kept'], '')
  await action('别再提')
  includes(cls(f.pane,'toasts'),'不再提及')
  await f.tick(6000)
  await action('记错了')
  await f.change(label(f.pane, '应该是这样'), '画一只白鹤')
  await f.click('修正')
  includes(cls(f.pane,'toasts'),'已修正')
  await f.tick(6000)
  await action('忘掉这句')
  assert.equal(f.posts('chat/message-memory').length, 3)
  await f.tick(180)
  await f.tick(5999)
  assert.equal(f.posts('chat/message-memory').length, 3)
  await f.tick(1)
  assert.deepEqual(f.posts('chat/message-memory'), [
    { ...messageTarget, action: 'memorable' }, { ...messageTarget, action: 'quiet' },
    { ...messageTarget, action: 'correct', correction: '画一只白鹤' }, { ...messageTarget, action: 'delete' },
  ])
  assert.equal(classes(cls(f.pane,'sheet'),'turn').length, 1)
})

async function almanac(f, tab) {
  await f.dock('almanac')
  const view = f.view('almanac')
  await f.click(btn(attr(view,'role','tablist'), tab))
  const panel = one(hosts(view, n => n.props.role === 'tabpanel' && n.props['aria-label'] === tab), tab)
  assert.equal(panel.props['aria-label'], tab)
  return panel
}

test('Almanac | daylight, mood, cycles, wishes and skip-next', async t => {
  const routine = { id: 'routine_a', title: '给花浇水', active: true, rule: 'daily', nextAt: now + 3600000 }
  const cycle = { id: 'cycle_a', title: '花期观察', recipient: 'own', history: ['2026-03-12', '2026-04-10'],
    estimatedDays: 29, stdDays: 2, nextPredicted: '2026-05-09', windowStart: '2026-05-07', windowEnd: '2026-05-11',
    leadDays: 1, remindTime: '08:00' }
  const f = await page(t, { routes: {
    calendar: ({ body }) => {
      if (body) { routine.skippedAt = routine.nextAt; return { ok: true } }
      return { ...calendar, routines: [routine], cycles: [cycle] }
    },
  } })
  const days = await almanac(f, '日子')
  includes(days, '白天 13 小时 4 分', '残月', '整理画册', '给花浇水', '画一幅星图')
  assert.equal(tags(days, 'canvas').length, 2)
  const slider = label(days, '这一天的钟点')
  assert.equal(slider.props.className, 'tube-touch')
  assert.equal(f.requests('day-timeline').at(-1).params.get('date'),timeline.date)
  includes(days, '花期观察', '大约 29 天一轮', '下次大概 5月9日，前后差两天。')
  assert.equal(text(label(days,'过了几天')), '6大约 29 天一轮')
  await menuAction(f, days, '跳过下一次')
  assert.deepEqual(f.post('calendar'), { kind: 'routine', id: routine.id, action: 'skip-next' })
  await menuAction(f, days, '取消跳过')
  assert.equal(f.posts('calendar').length, 2)
})

test('Almanac | eight shelves and sealed versus opened letters', async t => {
  const f = await page(t, { routes: {
    creations: { creations: [{ id: 'craft_a', title: '纸灯笼', artifacts: [], summary: '红色灯笼' }] },
    outing: { creation: {}, exploration: {} },
    explore: { findings: [{ id: 'find_a', result: { summary: '发现了新星' } }] },
    memes: { items: [{ id: 'meme_a', file: 'sample.png', description: '摇尾巴', useCount: 2, url: 'api/kin/media?id=sample' }] },
    diary: { entries: [{ source_id: 'diary_a', topic: '雨天', at: at(-10), text: '屋檐下的雨滴', replies: [] }], cursor: null },
    letters: { enabled: true, items: [
      { id: 'sealed_a', kind: 'letter', state: 'sealed', created_at: at(-150), unlock_at: at(30), placeholder: '等到午后' },
      { id: 'open_a', kind: 'letter', state: 'opened', created_at: at(-150), unlock_at: at(-30) },
    ] },
    'letters/read': { text: '给未来的纸鹤' },
    dreams: { dreams: [{ source_id: 'dream_a', text: '月亮变成了船', at: at(-600) }] },
    'window-notes': { enabled: true, notes: [{ id: 'note_a', created_at: at(-15), exchanges: 3, summary: '折纸的步骤' }] },
    traits: { traits: [{ id: 'trait_a', text: '爱观察云朵', category: '兴趣', status: 'established' }] },
  } })
  const panel = await almanac(f, '书页')
  const bar = cls(panel, 'pages-kind')
  const shelves = [
    ['手作', '纸灯笼'], ['探索', '发现了新星'], ['表情包', '摇尾巴'], ['日记', '屋檐下的雨滴'],
    ['时光信', '14:30'], ['梦境', '月亮变成了船'], ['便签', '折纸的步骤'], ['性格', '爱观察云朵'],
  ]
  for (const [name, sample] of shelves) {
    await f.click(bar)
    await f.pick(name)
    assert.ok(text(bar).startsWith(name))
    const shelf = cls(panel, 'shelf')
    includes(shelf, sample)
    assert.equal(classes(shelf, 'leaf').length, name === '时光信' ? 2 : 1)
    if (name !== '时光信') continue
    const [opened, sealed] = classes(shelf, 'leaf')
    await f.click(sealed)
    includes(cls(panel, 'reader-sheet'), '等到午后')
    assert.deepEqual(f.posts('letters/read'), [])
    await f.click(label(panel, '关闭'))
    includes(opened, '今天已拆封')
    await f.click(opened)
    assert.deepEqual(f.post('letters/read'), { id: 'open_a' })
    includes(cls(panel, 'reader-sheet'), '给未来的纸鹤')
    await f.click(label(panel, '关闭'))
  }
})

test('Almanac | recall, topics, event detail and memory sleep', async t => {
  const event = { id: 'event_a', title: '手作展览', occurred_at: at(-60), revision: 2 }
  let slept = false
  let polls = 0
  const archive = { original_id: 'mem_b', content: '旧画展安排', reason: 'expired' }
  const f = await page(t, { routes: {
    'memories/topics': { topics: [{ id: 'topic_a', title: '手作', count: 3 }, ...Array.from({length:10}, (_, i) => ({id: 'pill'+i, title: '温室里的植物在雨季怎样补光'+i, count: 100}))] },
    recall: ({ body }) => ({ memories: body.query ? [{ id: 'mem_a', text: body.query + '的记录', who: 'Kin', at: at(-10) }] : [
      {id:'mem_first', text:'手工作品', at:at(-80)}, {id:'mem_muted', text:'静音内容', quiet:true},
      {id:'mem_next', text:'植物观察', at:at(-10)},
    ] }),
    'memories/events': { events: [event] },
    'wechat-archive/events': { events: [{ event_id: 'ev1', title: '折纸课安排' }] },
    'memories/event': { event: { ...event, summaryText: '彩纸展台', narrative: [{ text: '搭好展台' }],
      conclusions: [], pending: [], corrections: [], unresolved: [] } },
    'memory/sleep/preview': () => slept ? { examined:0, kept_ids:[], archive_proposed:[], synthesis_proposed:[] } : { examined: 3, kept_ids: ['mem_a'], archive_proposed: [archive], synthesis_proposed: [{ content: '展览摘要', member_ids: [archive.original_id] }] },
    'memory/sleep/run': () => Response.json({ accepted: true, operationId: 'sleep', state: 'queued' }, { status: 202 }),
    'operations/sleep': () => {
      if (++polls === 1) return { operationId: 'sleep', state: 'running' }
      slept = true
      return { operationId: 'sleep', state: 'completed',
        result: { archived: 1, synthesized: 1, archive_proposed: [{ ...archive, archive_id: 'archive_a' }] } }
    },
    'memory/sleep/last': () => ({run:slept ? {started_at:at(-1),archived:1,synthesized:1}:null}),
    'memory/sleep/archive': () => ({items:slept ? [{archive_id:'archive_a',archived_at:at(-1),content:archive.content,restorable:true}]:[], total:slept?1:0}),
  } })
  const panel = await almanac(f, '记忆')
  assert.equal(f.requests('wechat-archive/events').length, 0)
  assert.equal(f.requests('elsewhere').length, 0)
  assert.equal(f.requests('memory/sleep/preview')[0].params.get('limit'), '30')
  assert.equal(f.requests('memories/events')[0].params.get('limit'), '20')
  const recent = text(cls(panel, 'mem-lately'))
  assert.match(recent, /手工作品.*植物观察/)
  assert.doesNotMatch(recent, /静音内容/)
  const pills = () => cls(panel, 'mem-topics')
  assert.equal(text(tags(pills(), 'button')[0]), '手作')
  assert.doesNotMatch(text(pills()), /补光9/)
  assert.equal(tags(pills(), 'button').length, 11)
  await f.click(btn(pills(), '更多话题'))
  includes(pills(), '温室里的植物在雨季怎样补光9')
  await f.click(btn(pills(), '收起'))
  assert.doesNotMatch(text(pills()), /补光9/)
  assert.equal(tags(pills(), 'button').length, 11)
  await f.change(label(panel, '想找哪件事'), ' 纸鹤 ')
  await f.fire(cls(panel,'mem-field'),'onSubmit')
  await f.tick(400)
  assert.deepEqual(f.posts('recall').at(-1), { query: '纸鹤' })
  includes(panel, '纸鹤的记录', '折纸课安排', '手作展览')
  await f.click(cls(panel,'mem-about'))
  await f.pick('手作')
  await f.tick(400)
  includes(panel, '手作的记录')
  assert.equal(f.requests('memories/events').at(-1).params.get('query'), '手作')
  await f.click(btn(panel, /^手作展览/))
  assert.equal(f.requests('memories/event')[0].params.get('id'), event.id)
  includes(cls(panel, 'mem-gist'), '彩纸展台')
  includes(cls(panel,'mem-thread'),'搭好展台')
  await f.change(label(panel,'想找哪件事'), '')
  await f.tick(400)
  assert.equal(f.requests('memory/sleep/preview').length, 1)
  assert.deepEqual(f.posts('memory/sleep/run'), [])
  includes(panel, '旧画展安排', '展览摘要')
  await f.click(btn(panel, '立刻整理'))
  const sleepReq = f.post('memory/sleep/run')
  assert.equal(sleepReq.async, true)
  assert.match(sleepReq.requestId, /^[0-9a-f-]{36}$/i)
  const status = () => text(attr(attr(panel, 'aria-labelledby', 'mem-night-name'), 'role', 'status'))
  for (const count of [0, 1]) {
    if (count) await f.tick(500)
    assert.equal(polls, count)
    assert.equal(btn(panel, '立刻整理').props['aria-busy'], true)
    assert.match(status(), /^今晚预计归档 1 条/)
    assert.equal(f.requests('memory/sleep/preview').length, 1)
  }
  await f.tick(1000)
  assert.equal(polls, 2)
  assert.equal(status(), '归档 1 条，合并 1 条。')
  includes(panel, '归档 1 条，合并 1 条', '旧画展安排')
  assert.doesNotMatch(text(panel), /立刻整理/)
})

test('Almanac | owners, four impression buckets and contact rules', async t => {
  const personId = 'person:person_a'
  const data = [['fact', '事实', '有一本画册'], ['preference', '偏好', '喜欢蓝色'], ['dated_cue', '时效线索', '春季画展'], ['recent', '近况', '刚画完星图']]
  const items = data.map(([bucket, , text]) => ({ id: 'imp_' + bucket, bucket, text }))
  const rules = { enabled: false, quietStart: 22, quietEnd: 8, timeZone: locationData.tz, waitForReply: true, maxPerDay: 3, minGapMinutes: 20 }
  const f = await page(t, { routes: {
    people: { people: [{ id: personId, name: '小光', role: 'owner', accounts: {} },
      { id: 'person:person_b', name: 'person_b', role: 'owner', accounts: {} }], groups: [], strangers: [] },
    impressions: () => ({ enabled: true, people: [{ personId, items, charCount: 20 }] }),
    'impressions/edit': ({ body }) => { items.find(item => item.id === body.id).text = body.text; return { ok: true } },
    contact: ({ body }) => {
      if (body) return Object.assign(rules, body)
      return { rules, people: {}, alerts: [], deliveries: [], activity: {}, status: {} }
    },
  } })
  const panel = await almanac(f, '人物')
  includes(cls(panel, 'people-list'), '小光你', '共同主人')
  const facts = classes(panel, 'person-fact')
  assert.equal(facts.length, 4)
  for (const [, , line] of data) includes(panel,line)
  for (const title of ['事实记录','习惯偏好','重要日期','近期动态']) includes(panel,title)
  const preference = facts.find(n => text(n).includes('喜欢蓝色'))
  await menuAction(f, preference,'编辑')
  const field = label(panel, '编辑内容')
  await f.change(field, '喜欢靛蓝')
  await f.key(field, 'Enter')
  assert.deepEqual(f.post('impressions/edit'), { action: 'upsert', personId, id: 'imp_preference', bucket: 'preference', text: '喜欢靛蓝' })
  assert.equal(f.requests('impressions').length, 2)
  includes(panel, '喜欢靛蓝')
  assert.doesNotMatch(text(panel), /喜欢蓝色/)
  await f.click(btn(panel, /^主动联系设置/))
  await f.click(label(panel, '允许主动联系'))
  await f.shortcut('s', { metaKey:true })
  assert.equal(f.post('contact').enabled, true)
})

test('Almanac | impression errors, catch-up and suggestion decisions', async t => {
  const personId = 'person:person_a'
  const items = [
    { id: 'imp_a', bucket: 'fact', text: '有一本画册', pendingSuggestion: { action: 'update', suggestedText: '有两本画册', reason: 'inferred-conflict' } },
    { id: 'imp_b', bucket: 'preference', text: '喜欢蓝色', pendingSuggestion: { action: 'update', suggestedText: '喜欢绿色' } },
  ]
  const results = [
    { ok: false, refreshed: [], skipped: [], failed: [personId], details: [{ personId, error: '模型超时' }], hasMore: false, batchesRun: 0 },
    { ok: true, refreshed: [personId], skipped: [], failed: [], hasMore: true, batchesRun: 2,
      details: [{ personId, updatedOwnerEdited: [{ previous_text: '爱吃桃子', text: '更喜欢梨' }],
        retiredOwnerEdited: [{ previous_text: '最近在搬家' }], rejectedUpserts: [{ text: '喜欢爬山', reason: 'low-confidence' }] }] },
    { ok: true, refreshed: [personId], skipped: [], failed: [], hasMore: false, batchesRun: 1 },
  ]
  const f = await page(t, { routes: {
    people: { people: [{ id: personId, name: 'person_a', role: 'owner', accounts: {} }], groups: [], strangers: [] },
    impressions: () => ({ enabled: true, people: [{ personId, items }] }),
    'impressions/refresh': () => results.shift(),
    'impressions/edit': ({ body }) => {
      const item = items.find(i => i.id === body.id)
      if (body.action === 'accept_suggestion') item.text = item.pendingSuggestion.suggestedText
      delete item.pendingSuggestion
      return { ok: true }
    },
  } })
  const panel = await almanac(f, '人物')
  await f.click(classes(panel,'person-row')[0])
  await f.click(btn(panel, '重新整理印象'))
  includes(attr(panel, 'role', 'status'), '整理失败', '模型超时')
  assert.doesNotMatch(text(panel), /整理完成|已重新整理|已是最新|已整理|刷新成功/)
  await f.click(btn(panel, '重新整理印象'))
  includes(panel, '已连续整理 2 批', '爱吃桃子', '更喜欢梨', '最近在搬家', '喜欢爬山', '她还拿不准', '她猜到的和原来记的不一样')
  assert.doesNotMatch(text(panel), /low-confidence|inferred-conflict/)
  assert.doesNotMatch(text(panel), /模型超时/)
  assert.equal(f.posts('impressions/refresh').length, 2)
  for (const req of f.posts('impressions/refresh')) {
    assert.equal(req.personId, personId)
    assert.equal(req.async, true)
    assert.match(req.requestId, /^[0-9a-f-]{36}$/i)
  }
  await f.click(btn(panel, '继续整理'))
  assert.equal(f.posts('impressions/refresh').length, 3)
  assert.equal(f.posts('impressions/refresh')[2].personId, personId)
  assert.equal(f.posts('impressions/refresh')[2].async, true)
  assert.match(f.posts('impressions/refresh')[2].requestId, /^[0-9a-f-]{36}$/i)
  includes(panel, '已重新整理')
  assert.doesNotMatch(text(panel), /继续整理/)

  const [fact, preference] = classes(panel, 'person-fact')
  includes(fact, '建议修改为「有两本画册」')
  includes(preference, '建议修改为「喜欢绿色」')
  await f.click(btn(fact, '采纳'))
  includes(fact, '有两本画册')
  assert.doesNotMatch(text(fact), /有一本画册|采纳|忽略/)
  await f.click(btn(preference, '忽略'))
  includes(preference, '喜欢蓝色')
  assert.doesNotMatch(text(preference), /喜欢绿色|采纳|忽略/)
  assert.deepEqual(f.posts('impressions/edit'), [
    { action: 'accept_suggestion', personId, id: 'imp_a' },
    { action: 'dismiss_suggestion', personId, id: 'imp_b' },
  ])
})

const work = { id: 'work_a', generation: 2, label: '星图校对', folder: 'sample', started: at(-10), swarm: true, state: 'running' }
const target = { id: work.id, expectedGeneration: work.generation }
const specialists = ['alpha', 'beta'].map(id => ({ id, displayName: id, enabled: true, model: 'sample', backend: 'codex-cli', approvalMode: 'auto' }))
const team = { externalWorkRoot:'', swarmEnabled: true, backendSlots: {}, masterRoute: [], specialists, configVersion: 1, showSpecialistQuota: false }
async function studio(t, items, messages = [], routes = {}) {
  const f = await page(t, { routes: {
    'orchestrator/config': team, 'orchestrator/status': { specialists }, 'wechat-archive/status': { status: { ready: false } },
    work: () => ({ work: items, summary: { running: items.filter(i => i.state === 'running').length, waiting: 0 } }),
    'work/room': ({ params }) => {
      const item = items.find(i => i.id === params.get('id'))
      return { workId: item.id, generation: item.generation, messages }
    },
    ...routes,
  } })
  await f.dock('studio')
  return f
}

test('Studio | launch a task and select its room', async t => {
  const existing = { ...work, id: 'work_existing', label: '画册整理', started: at(-30) }
  const items = [existing]
  const f = await studio(t, items, [], {
    'work/launch': () => { items.push(work); return { ok: true, work } },
  })
  const view = f.view('studio')
  const tasks = label(view, '工作室任务')
  await f.click(cls(tasks, 'task-open'))
  assert.equal(cls(tasks, 'task-open').props['aria-current'], 'true')
  includes(cls(view, 'room-name'), existing.label)
  assert.equal(f.requests('work/room').at(-1).params.get('id'), existing.id)
  await f.click(btn(tasks, '新任务'))
  const launch = cls(view, 'launch')
  assert.equal(label(launch, '开始任务').props['aria-disabled'], true)
  await f.change(label(launch, '任务内容'), '校对星座标注')
  await f.click(label(launch, '更多选项'))
  await f.pick('任务名称')
  await f.change(label(launch, '任务名称'), work.label)
  await f.click(btn(launch, /alpha/))
  await f.click(label(launch, '开始任务'))
  const { requestId, ...payload } = f.post('work/launch')
  assert.ok(requestId)
  assert.deepEqual(payload, { scratch: true, label: work.label, task: '校对星座标注', allowedSpecialists: ['alpha'], enableWorktrees: false, expectedConfigVersion: 1, round: 'together' })
  await f.tick(400)
  includes(cls(view, 'room-name'), work.label)
  const rows = classes(tasks, 'task-open')
  assert.deepEqual(rows.map(row => text(one(tags(row, 'strong'), 'task title'))), [existing.label, work.label])
  assert.deepEqual(rows.map(row => row.props['aria-current']), [undefined, 'true'])
  assert.equal(f.requests('work/room').at(-1).params.get('id'), work.id)
})

test('Studio | unseal blind answers and jump from weave evidence', async t => {
  const batchId = 'batch_a'
  const batch = { batchId, generation: 2, seatTotal: 2, okCount: 2, sealed: true }
  const item = { ...work, blindBatches: [batch] }
  const answers = ['北方的星座', '南方的星座'].map((message, i) => ({
    seq: i + 1, generation: 2, batchId, kind: 'speech', message, timestamp: at(-3 + i),
    specialistId: specialists[i].id, runId: 'run_' + i, seatTotal: 2, seatOutcome: 'ok',
  }))
  const weave = { batchId, consensus: '需要标注方向', unresolved: ['图例颜色'],
    claims: [{ id: 'claim_a', seats: ['alpha', 'beta'], stance: 'agree', summary: '补充方位',
      ev: [{ specialistId: 'beta', runId: 'run_1', seatSeq: 2, quote: '南方' }] }] }
  const f = await studio(t, [item], [], {
    'work/room': ({ params }) => {
      const rows = batch.sealed ? answers.map(row => ({ ...row, message: '答卷已封存', sealed: true })) : answers
      const events = [...rows, { seq: 3, generation: 2, kind: 'speech', specialistId: 'kin', message: '汇总', weave }]
      return { workId: item.id, generation: 2, events: events.filter(row => row.seq > Number(params.get('sinceSeq'))) }
    },
    'work/unseal': () => {
      Object.assign(batch, { sealed: false, unsealedAt: at(0) })
      return { ok: true, batchId, unsealedAt: at(0) }
    },
  })
  const view = f.view('studio')
  const blind = cls(view, 'apart')
  assert.equal(cls(blind, 'answers').props['data-sealed'], '')
  assert.equal(classes(blind, 'frost').length, 2)
  assert.doesNotMatch(text(view), /北方|南方|需要标注方向|补充方位/)
  await f.click(btn(blind, '揭晓结果'))
  assert.deepEqual(f.post('work/unseal'), { ...target, batchId })
  await f.tick(50)
  assert.equal(classes(view, 'frost').length, 0)
  assert.equal(cls(view, 'answers').props['data-sealed'], undefined)
  includes(cls(view, 'answers'), '北方的星座', '南方的星座')
  includes(cls(view,'weave'),'观点对比','补充方位','alpha 和 beta 达成共识','图例颜色')
  const claim = cls(view,'tie-press')
  await f.click(claim)
  assert.equal(claim.props['aria-pressed'],true)
  const [a,b] = classes(view,'answer-words')
  assert.equal(a.props['data-dim'],'all')
  includes(b,'南方的星座')
  await f.click(claim)
  assert.equal(a.props['data-dim'],undefined)
})

test('Studio | @ steering survives 409 and retries on the new revision', async t => {
  const seat = { specialistId: 'alpha', mode: 'human-approve', seatRev: 4 }
  const item = { ...work, seatStates: [seat] }
  const f = await studio(t, [item], [], {
    'work/tell': () => {
      if (item.generation === 2) {
        item.generation++
        seat.seatRev++
        return Response.json({ error: '席位已更新' }, { status: 409 })
      }
      return { ok: true, sent: true }
    },
  })
  const view = f.view('studio')
  const box = () => one(tags(view,'textarea'), 'room message')
  const send = () => btn(view, '允许并发送')
  const line = '保留星图，补上方向'
  await f.change(box(), '@')
  assert.equal(ui.menu.title, '选择接收人')
  await f.pick('alpha')
  await f.change(box(), line)
  await f.click(send())
  const first = f.post('work/tell')
  assert.ok(first.requestId)
  assert.deepEqual(first, { ...target, expectedSeatRev: 4, target: 'alpha', text: line, structuredTarget: true, approveHuman: true, requestId: first.requestId })
  includes(view,'任务已更新，发送失败', line, '再试一次')
  assert.equal(f.requests('work/room').at(-1).params.get('id'), work.id)
  await f.click(btn(view,'再试一次'))
  assert.equal(f.posts('work/tell').length, 1)
  assert.equal(box().props.value, line)
  assert.ok(label(view,'更换接收人，当前为 alpha'))
  assert.equal(label(view,'发送').props['aria-disabled'],true)
  await f.click(send())
  const attempts = f.posts('work/tell')
  assert.equal(attempts.length, 2)
  const retry = attempts[1]
  assert.ok(retry.requestId && retry.requestId !== first.requestId)
  assert.deepEqual(retry, { ...first, expectedGeneration: 3, expectedSeatRev: 5, requestId: retry.requestId })
  assert.equal(box().props.value, '')
  assert.doesNotMatch(text(view), /草稿已保留/)
  includes(view,'给 alpha',line)
})

test('Studio | host choices and a proposed permission use one generation-bound reply', async t => {
  const question = { askId: 'ask_a', kind: 'question', specialistId: 'alpha', question: '怎么继续？',
    proposedMode: 'human-approve', choices: ['先看草稿', '等一等'] }
  const seat = { specialistId: 'alpha', mode: 'auto', seatRev: 4 }
  const f = await studio(t, [{ ...work, configVersion: 3, asks: [question], seatStates: [seat] }], [], {
    'work/reply': { accepted: true, askId: question.askId },
  })
  const card = cls(f.view('studio'), 'ask')
  includes(card, '先看草稿', '等一等')
  await f.tick(800)
  await f.click(btn(card, '切换为逐项审批'))
  await f.tick(800)
  assert.deepEqual(f.posts('work/seat'), [])
  const { requestId, ...reply } = f.post('work/reply')
  assert.ok(requestId)
  assert.deepEqual(reply, { ...target, askId: 'ask_a', text: '同意切换为逐项审批',
    seat: { specialistId: 'alpha', mode: 'human-approve', configVersion: 3, expectedSeatRev: 4 } })
})

test('Studio | tainted approvals only allow a one-time decision', async t => {
  const ask = { id: 'approval_a', kind: 'approval', canAlwaysAllow: true, tool: 'edit', summary: '修改图例', detail: '修改图例标题' }
  const clean = { ...work, asks: [ask], pendingApproval: { id: ask.id, question: ask.summary } }
  const tainted = { ...clean, id: 'work_b', label: '受限星图', tainted: true, asks: [{...ask, canAlwaysAllow: false}] }
  const f = await studio(t, [clean, tainted], [], { 'work/answer': { answered: true, allow: true } })
  const view = f.view('studio')
  await f.click(label(view, '更多选项'))
  assert.ok(ui.menu.items.some(i => i?.label?.includes('本任务内不再询问')))
  await f.click(btn(cls(view, 'rail'), /受限星图/))
  const approval = cls(view, 'ask')
  includes(approval, '修改图例')
  assert.deepEqual(tags(approval, 'button').map(text), ['执行详情','拒绝', '允许',''])
  assert.doesNotMatch(text(view), /总是允许|本任务内同类放行|本任务内不再询问|alwaysAllow/)
  await f.tick(800)
  await f.click(btn(approval, '允许'))
  await f.tick(800)
  assert.deepEqual(f.post('work/answer'), { id: tainted.id, expectedGeneration: 2, approvalId: ask.id, allow: true, scope: 'once' })
  includes(view, '你已批准')
})

test('Studio | preview and restore a checkpoint', async t => {
  const point = { label: '调整图例前', tree: 'tree_a', at: at(-40) }
  const f = await studio(t, [{ ...work, state: 'done', round: 'together' }], [], {
    'steward/checkpoints': ({ params }) => ({ checkpoints: [point],
      diff: params.has('tree') ? { files: 1, paths: ['sample.txt'], insertions: 3, deletions: 1, patch: 'diff --git a/sample.txt b/sample.txt\n--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1 @@\n+图例' } : null }),
    'steward/checkpoints/restore': { before: { tree: 'tree_b' } },
  })
  const view = f.view('studio')
  await menuAction(f, cls(view, 'room-head'), '历史快照')
  const panel = cls(view, 'inspector')
  await f.click(btn(panel, '任务详情'))
  includes(panel, '第 2 轮')
  assert.doesNotMatch(text(panel), /0\s*(个文件|份产物)|席位/)
  await f.click(btn(panel, /调整图例前/))
  const query = { workId: work.id, tree: point.tree }
  assert.deepEqual(f.requests('steward/checkpoints').map(c => Object.fromEntries(c.params)), [{ workId: work.id }, query])
  includes(panel, '改动 1 个文件', 'sample.txt', '图例')
  assert.deepEqual(f.posts('steward/checkpoints/restore'), [])
  await f.click(btn(panel, '恢复到此快照'))
  assert.deepEqual(f.post('steward/checkpoints/restore'), query)
  includes(cls(f.pane,'toasts'),'已恢复到调整图例前', '撤销')
  await f.click(btn(cls(f.pane,'toasts'),'撤销'))
  assert.deepEqual(f.posts('steward/checkpoints/restore')[1], {...query, tree:'tree_b'})
})

const settingsRoutes = {
  settings: { persona: 'Kin', features: { dreams: true }, models: { lanes: { chat: { routes: [] }, task: { routes: [] } }, catalog: [] } },
  talk: { energy: { enabled: true, value: 73 }, replyChoice: 'autonomous' },
  channels: { hasDeepSeekKey: false },
  'wechat-archive/config': { config: { enabled: false, adapter: 'wx4_dir', dbDir: '', mediaDir: '', multimodal: {} } },
  'wechat-archive/status': { status: { ready: false } }, 'wechat-archive/conversations': { conversations: [] },
  'wechat-archive/events': { events: [] }, 'mcp-bridges': { bridges: [] },
  'phone-relay/config': { enabled: false }, 'phone-relay/status': { state: 'stopped' },
  'orchestrator/config': team, 'orchestrator/models': { models: {} }, 'orchestrator/quota': { quotas: [] },
  'orchestrator/status': { recoveryState: 'ready', swarmEnabled: true, activeProcs: 0, activeWorktrees: 0 },
  permission: { offered: ['auto'], current: 'auto' }, skills: { skills: [{name:'paper',description:'折纸'}] },
  explore: { controls: { paused: false, directions: ['绘画'], frequency: 'normal', minIntervalMinutes: 30 } },
}

test('Settings | five groups and ten sections', async t => {
  const f = await page(t, { routes: settingsRoutes })
  await f.dock('settings')
  const index = label(f.view('settings'), '设置分类')
  assert.deepEqual(tags(index, 'h3').map(text), ['Kin', '外观与环境', '连接与通道', '模型与协作', '系统状态'])
  const sections = [
    ['persona', '人设与功能', 'persona.text', 'dreams'],
    ['rhythm', '作息与回复', 'preset', 'talk'],
    ['place', '场景与天气', 'place.scene', 'place.weatherOverride'],
    ['colour', '外观与字体', 'colour.fontPack', 'shell'],
    ['channels', '通道与语音', 'wechat', 'feishu', 'voice'],
    ['wechat-archive', '微信归档', 'archive', 'chats', 'events'],
    ['bridges', '手机与外接工具', 'relay', 'mcp'],
    ['models', '模型配置', 'chat', 'task', 'models.chat', 'models.task'],
    ['swarm', '协作与帮手', 'crew', 'claude', 'permission', 'skills'],
    ['health', '状态与维护', 'health', 'freeze', 'sleep'],
  ]
  assert.deepEqual(classes(index, 'set-name').map(text), sections.map(([, title]) => title))
  for (const [id, title, ...controls] of sections) {
    const section = await settings(f, title)
    assert.equal(section.props['data-of'], id)
    assert.equal(text(cls(attr(index, 'aria-current', true),'set-name')), title)
    assert.deepEqual(hosts(section, n => n.props.role === 'alert').map(text), [])
    for (const control of controls) assert.ok(hosts(attr(section, 'data-id', control), n => n.type === 'textarea' || text(n).length > 0).length, control)
  }
})

test('Settings | slash search jumps to advanced and expert controls', async t => {
  const f = await page(t, { routes: settingsRoutes })
  await f.dock('settings')
  const view = f.view('settings')
  const search = label(view, '搜索设置')
  const index = label(view, '设置分类')
  await f.shortcut('/')
  await f.tick(20)
  assert.equal(document.activeElement, search.hostObj)
  await f.change(search, '记忆')
  includes(label(view,'搜索结果'), '人设与功能', '作息与回复', '状态与维护')
  assert.doesNotMatch(text(index), /场景选择/)
  await f.change(search, '向量 精排')
  assert.deepEqual(tags(label(view,'搜索结果'), 'button').map(text), ['记忆相关性重排'])
  await f.key(search, 'Enter')
  await f.tick(400)
  const advanced = attr(view, 'data-id', 'recall_admission')
  assert.equal(advanced.hostObj.tabIndex, -1)
  assert.equal(document.activeElement, advanced.hostObj)
  assert.equal(search.props.value, '')
  await f.change(search, 'concernStaleDays')
  await f.click(btn(label(view,'搜索结果'),'自动淡化过期挂念'))
  await f.tick(400)
  assert.equal(cls(view, 'set-page').props['data-of'], 'rhythm')
  const expert = attr(view, 'data-id', 'stale')
  includes(expert, '自动淡化过期挂念')
  assert.equal(expert.hostObj.tabIndex, -1)
  assert.equal(document.activeElement, expert.hostObj)
  assert.equal(label(view, '自动淡化过期挂念').props['aria-checked'], true)
})

const tray = f => label(f.pane, '未保存的更改')
const saveTray = f => {
  assert.equal(f.pane.props['data-view'], 'settings')
  assert.equal(tray(f).props['data-on'], '')
  return f.click(btn(cls(tray(f), 'tray-row'), '保存'))
}
test('Settings | draft undo, save and tray dismissal', async t => {
  const f = await page(t)
  const panel = await settings(f, '外观与字体')
  const frost = btn(panel, '磨砂')
  assert.equal(tray(f).props['data-on'], undefined)
  await f.click(frost)
  assert.equal(tray(f).props['data-on'], '')
  includes(tray(f), '玻璃材质')
  assert.equal(frost.props['aria-checked'], true)
  assert.equal(ui.draftStore.getSnapshot()['colour.surface'].after,'frosted')
  await f.click(btn(cls(tray(f), 'tray-row'), '撤销'))
  assert.equal(tray(f).props['data-on'], undefined)
  assert.equal(btn(panel, '透亮').props['aria-checked'], true)
  assert.equal(ui.ambientStore.getSnapshot().surface, 'clear')
  assert.deepEqual(f.posts('appearance'), [])
  await f.click(frost)
  await f.dock('presence')
  assert.equal(f.pane.props['data-view'], 'presence')
  assert.deepEqual(f.posts('appearance'), [])
  await f.shortcut('s', { metaKey: true })
  assert.deepEqual(f.post('appearance'), { surface: 'frosted' })
  assert.equal(f.pane.props['data-surface'], 'frosted')
  assert.deepEqual(ui.draftStore.getSnapshot(), {})
  includes(tray(f), '已保存')
  await f.tick(1500)
  assert.equal(tray(f).props['data-on'], undefined)
  await f.dock('settings')
  await f.click(btn(f.view('settings'), '透亮'))
  await saveTray(f)
  assert.deepEqual(f.posts('appearance'), [{ surface: 'frosted' }, { surface: 'glass' }])
  assert.equal(f.pane.props['data-surface'], 'clear')
  assert.deepEqual(ui.draftStore.getSnapshot(), {})
  includes(tray(f), '已保存')
})

test('Settings | QWeather config, forced refresh and connection test', async t => {
  const config = { provider: 'auto', dailyBudget: 500, usageToday: { qweatherCalls: 7, openMeteoCalls: 2 },
    qweather: { authMode: 'apikey', apiHost: 'weather.example.invalid', hasApiKey: true, keySource: 'keychain' } }
  const f = await page(t, { routes: {
    'weather/config': ({ body }) => Object.assign(config, {...body, qweather: { ...config.qweather, ...body?.qweather } }),
    'weather/test': { ok: true, provider: 'qweather', ms: 85, weather35: '多云', tempC: 18, alertApiSupported: true },
  } })
  const panel = await settings(f, '场景与天气')
  assert.equal(f.requests('weather/config').length, 1)
  includes(panel, '今日查询 9 次', '已存入钥匙串')
  const provider = label(panel, '天气数据源')
  assert.equal(provider.props.value, 'auto')
  await f.click(btn(attr(panel,'data-id','qweather'),'测试连接'))
  const probe = { provider: 'qweather', dailyBudget: 500, qweather: { apiHost: config.qweather.apiHost, authMode: 'apikey' } }
  assert.deepEqual(f.post('weather/test'), probe)
  await f.change(provider, 'qweather')
  const budget = one(tags(cls(panel,'stepper'),'input'),'daily budget')
  await f.change(budget, '350')
  await f.key(budget, 'Enter')
  const saved = { provider:'qweather', dailyBudget:350 }
  await f.click(tags(panel,'button').find(n=>text(n)==='测试连接'))
  assert.deepEqual(f.posts('weather/test'), [probe, saved])
  includes(panel,'多云','18')
  await saveTray(f)
  assert.deepEqual(f.posts('weather/config'), [{provider:'qweather'}, {dailyBudget:350}])
  assert.equal(f.requests('ambient').at(-1).params.get('force'), '1')
  const keys = attr(panel,'data-id','qweather')
  const field = name => one(tags(one(tags(keys,'label').filter(n=>text(n)===name),name),'input'),name)
  await f.change(field('API Key'), 'sample-key')
  await f.change(field('API Host'), 'other.example.invalid')
  assert.equal(field('API Key').props.value, '')
  await f.click(btn(keys,'取消'))
  await f.change(field('API Host'),'other.example.invalid')
  includes(keys,'更换 API Host 后需重新填写凭据')
  await f.click(btn(keys,'取消'))
  await f.change(label(keys,'认证方式'),'jwt')
  includes(keys,'凭据 ID')
  for (const iss of ['Q123456789','Q987654321','']) {
    await f.change(field('开发者 ID'),iss ? ' '+iss+' ' : '')
    const jwt = { ...saved, qweather: { apiHost: config.qweather.apiHost, authMode: 'jwt', iss } }
    await f.click(btn(keys,'测试连接'))
    assert.deepEqual(f.posts('weather/test').at(-1),jwt)
    await f.click(btn(keys,'保存凭据'))
    assert.deepEqual(f.posts('weather/config').at(-1),jwt)
  }
})

async function band(f,node,...keys) {
  for(const key of keys) node.hostObj.dispatchEvent(Object.assign(new Event('keydown',{cancelable:true}),{key}))
  await f.tick(440)
}

test('Settings | six scenes, 35 weather choices and held hour', async t => {
  const f = await page(t)
  const panel = await settings(f, '场景与天气')
  const sites = label(panel, '场景选择')
  const choices = tags(sites, 'button')
  assert.equal(choices.length, 6)
  const ids = ['spring-1', 'spring-2', 'summer-1', 'summer-2', 'autumn-1', 'winter-1']
  for (const [index, choice] of choices.entries()) {
    await f.click(choice)
    assert.equal(choice.props['aria-checked'], true)
    assert.equal(f.world.scene, ids[index])
    assert.equal(ui.ambientStore.getSnapshot().scene, ids[index])
    assert.ok(f.pane.hostObj.style['--lg-fallback-image'].includes(ids[index] + '.jpg'))
  }
  const weather = label(panel, '模拟天气')
  assert.equal(text(weather),'跟随实时天气')
  await f.click(weather)
  const options = ui.menu.items.flatMap(item=>item.items ?? [item]).filter(item=>item.value && item.label !== '跟随实时天气')
  assert.equal(new Set(options.map(item=>item.value)).size,35)
  for(const option of options) {
    assert.equal(ui.weather35ToSlug(option.label), option.value)
    assert.equal(ui.weatherSlugTo35(option.value),option.label)
    ui.menu.onPick(option.value)
    await f.flush()
    assert.equal(f.world.weather,option.value)
    assert.equal(ui.ambientStore.getSnapshot().weather,option.value)
    includes(weather,option.label)
  }
  await f.click(label(panel,'跟随实时天气'))
  assert.equal(f.world.weather,'light_rain')
  await f.click(weather)
  ui.menu.onPick('blizzard')
  await f.flush()
  const before = f.pane.hostObj.style['--lum']
  await band(f,label(panel,'时间模拟'),'End',...Array(14).fill('ArrowLeft'))
  assert.equal(f.world.hour, 20.5)
  assert.match(ui.ambientStore.getSnapshot().keptLabel,/20:30/)
  assert.notEqual(f.pane.hostObj.style['--lum'], before)
  assert.deepEqual(f.posts('appearance'), [])
  await saveTray(f)
  assert.deepEqual(f.post('appearance'), { livingGlass: { followDate: false, scene: 'winter-1', weatherOverride: 'blizzard', holdHour: 20.5 } })
  assert.equal(f.world.weather, 'blizzard')
  assert.equal(f.world.hour, 20.5)
})

const publicFonts = { wenkai: 'wenkai-lite-r1.woff2', 'zcool-kuaile': 'zcool-kuaile-r1.woff2' }
const fullFonts = { ...publicFonts, 'muyao-softbrush': 'muyao-softbrush-r1.woff2', 'muyao-suixin': 'muyao-suixin-r1.woff2' }
const manifestRoute = fonts => ({ 'scene/manifest': { assetHash: 'sample', scenes: {}, fonts } })

for (const [saved, fonts, expected] of [
  [undefined, publicFonts, 'sunny'], [undefined, fullFonts, 'muyao'],
  ['native', fullFonts, 'muyao'], ['source-han', publicFonts, 'wenkai'], ['suixin', publicFonts, 'suixin'],
]) {
  test('Settings | ' + (saved ?? 'default') + ' → ' + expected, async t => {
    const f = await page(t, { glass: { fontPack: saved }, routes: manifestRoute(fonts) })
    assert.equal(f.pane.props['data-font-pack'], expected)
    const group = label(await settings(f, '外观与字体'), '字体')
    const buttons = tags(group, 'button')
    const ids = fonts === fullFonts ? ['muyao', 'suixin', 'sunny', 'wenkai', 'clean'] : ['sunny', 'wenkai', 'clean']
    assert.equal(group.props['data-count'], ids.length)
    assert.deepEqual(buttons.map(b => b.props['data-v']), ids)
    assert.equal(one(buttons.filter(b => b.props.tabIndex === 0), 'tab stop').props['data-v'], ids.includes(expected) ? expected : ids[0])
    assert.deepEqual([...f.fontStyles].map(s => s.dataset.kinFontFace).sort(), Object.keys(fonts).sort())
    t.after(() => assert.equal(f.fontStyles.size, 0))
  })
}

test('Classic | registers both sunny faces once and keeps their versioned URLs', async t => {
  const f = await page(t, { shell: 'classic', glass: { fontPack: 'native' }, routes: manifestRoute(publicFonts) })
  assert.equal(f.pane.props['data-shell'], undefined)
  assert.equal(f.pane.props['data-font-pack'], 'sunny')
  assert.equal(f.fontStyles.size, 2)
  for (const [face, file] of Object.entries(publicFonts)) {
    const style = one([...f.fontStyles].filter(s => s.dataset.kinFontFace === face), face)
    assert.ok(style.textContent.includes('@font-face{font-family:"Kin-' + face + '"'))
    assert.ok(style.textContent.includes('api/kin/scene/font/' + file + '?v=sample'))
  }
})

test('Settings | seasonal swatches, hue, strength and CJK font', async t => {
  const resolvePalette = t.mock.method(ui.ColourEngine.prototype, 'resolve')
  const f = await page(t)
  const engine = resolvePalette.mock.calls[0].this
  assert.equal(engine.way, 'auto')
  const panel = await settings(f, '外观与字体')
  const way = name => btn(label(panel, '主题色彩'), name)
  assert.equal(way(/^跟随场景/).props['aria-checked'], true)
  await band(f,label(panel,'色彩浓淡'),'Home','PageUp','PageUp','ArrowRight')
  await f.click(way(/^自定义颜色/))
  const swatches = label(panel, '预设色板')
  assert.equal(tags(swatches, 'button').length, 12)
  await f.click(label(swatches, '银杏'))
  assert.equal(label(swatches, '银杏').props['aria-checked'], true)
  const hue = label(panel,'主色相')
  await band(f,hue,'Home',...Array(10).fill('PageUp'),'ArrowRight')
  await f.click(btn(label(panel, '字体'), /霞鹜文楷/))
  const before = f.pane.hostObj.style['--lum']
  await saveTray(f)
  const { livingGlass } = f.post('appearance')
  assert.equal(engine.way, 'own')
  assert.equal(engine.C.hue, 202)
  assert.equal(engine.C.strength, 75)
  assert.equal(livingGlass.colourWay, 'own')
  assert.equal(livingGlass.colourStrength, 75)
  assert.equal(livingGlass.hue, 202)
  assert.equal(livingGlass.fontPack, 'wenkai')
  assert.equal(f.pane.props['data-font-pack'], 'wenkai')
  assert.notEqual(f.pane.hostObj.style['--lum'], before)
  await f.click(way(/^跟随场景/))
  assert.equal(Number(label(panel, '色彩浓淡').hostObj.getAttribute('aria-valuenow')), 75)
  await saveTray(f)
  assert.equal(engine.way, 'auto')
  assert.deepEqual(f.posts('appearance')[1], { livingGlass: { colourWay: 'auto' } })
})

test('Settings | timed health freeze and unfreeze', async t => {
  let frozen = null
  const f = await page(t, { routes: {
    health: () => ({ ...health, frozen }),
    'health/freeze': ({ body }) => {
      frozen = body.frozen ? { since: at(0), until: body.until } : null
      return { ...health, frozen }
    },
  } })
  const panel = await settings(f, '状态与维护')
  await f.click(btn(panel, '暂停后台'))
  await f.pick('自定义时长')
  const input = one(tags(cls(panel,'rest-own'),'input'), 'hours')
  await f.change(input,'2')
  await f.key(input,'Enter')
  await f.click(btn(panel,'开始暂停'))
  assert.deepEqual(f.post('health/freeze'), { frozen: true, until: new Date(now + 7201000).toISOString() })
  includes(cls(panel, 'rest'), '剩余 2 小时')
  await f.tick(10000)
  assert.equal(f.pane.props['data-frozen'], '')
  await f.click(btn(panel, '恢复运行'))
  assert.deepEqual(f.posts('health/freeze')[1], { frozen: false })
  includes(cls(panel, 'rest'), '暂停后台')
  await f.tick(10000)
  assert.equal(f.pane.props['data-frozen'], undefined)
})

test('Dialogue | native DSH events keep source, transcript identity and original content indexes', () => {
  const event = (type, data, seq) => ({ type:'persistent', event:{type, data, seq, time:at(-2)} })
  const line = text => ({ type:'text', text })
  const from = (source, seq) => event('user/message', { id:'msg'+seq, source, content:[line('你好')] },seq)
  const chunk = (step, text) => ({ type:'transient', event:{type:'assistant/chunk',time:at(-1),
    data:{attemptId:'a'+step,turn:2,step,chunk:{type:'text-delta',text}}} })
  const entries = [
    event('turn/start',{},1), from({kind:'context'},2), from({kind:'kin-channel',channel:'wechat:test'},3),
    from({kind:'kin-said',text:'有件事'},4), from({kind:'user',withdrawn:true},5), chunk(1,'草稿'),
    event('assistant/message',{turn:2,step:1,message:{id:'answer',content:[
      {type:'thinking',text:'内部'}, {type:'tool-call',id:'call',name:'read',arguments:'{}'},line('画好了')]}},6),
    event('assistant/message',{turn:2,step:2,interrupted:true,message:{id:'cut',content:[line('未完')]}},7),
    event('tool/result',{turn:2,message:{source:{callId:'call'},isError:true,content:[line('denied')]}},8),
    chunk(3,'一'),chunk(3,'起'),
  ]
  const rows = ui.itemsOf(entries,[],[],'s',true)
  assert.deepEqual(rows.map(row=>row.text ?? row.name),['你好','有件事','read','画好了','未完','一起'])
  assert.deepEqual([rows[2].isError,rows[2].resultText,rows[2].durationMs],[true,'denied',0])
  assert.equal(rows[0].via,'微信')
  assert.equal(rows[1].selection.kind,'kin-said')
  assert.deepEqual(rows[3].selection,{sessionId:'s',seq:6,messageId:'answer',kind:'assistant',blockIndex:2})
  assert.equal(rows[4].cut,true)
  assert.equal(rows[4].selection,undefined)
  assert.equal(rows[5].live,true)
})

test('Undo | moving the pointer away leaves the full six seconds to undo', async t => {
  const f = await page(t)
  const undo = t.mock.fn()
  ui.holdBack({ message: '记下来', route: 'api/kin/chat/message-memory', body: { action: 'memorable' }, undo })
  await f.flush()
  const notice = cls(f.pane, 'toast')
  await f.fire(notice, 'onPointerEnter', { pointerType: 'mouse' })
  await f.fire(notice, 'onPointerLeave', { pointerType: 'mouse' })
  await f.tick(5900)
  await f.click(btn(cls(f.pane, 'toasts'), '撤销'))
  await f.tick(200)
  assert.equal(undo.mock.callCount(), 1)
  assert.equal(f.posts('chat/message-memory').length, 0)
})

test('Undo | toast overflow, dismissal, hiding and navigation cannot commit before six seconds',async t=>{
  const f = await page(t,{routes:{calendar:({body})=>body ? {saved:true} : calendar,
    'chat/message-memory':{ok:true}}})
  const undo = t.mock.fn()
  ui.holdBack({message:'记下来', route:'api/kin/chat/message-memory',body:{action:'memorable', messageId:'m'},undo})
  ui.strike('a','2026-04-12')
  ui.strike('b','2026-04-12')
  const first = ui.toastStore.getSnapshot().items[0]
  for(let i=0;i<6;i++) ui.pushToast('通知'+i)
  assert.ok(ui.toastStore.getSnapshot().items.includes(first))
  ui.dismissToast(first.id)
  await f.dock('almanac')
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('pagehide'))
  await f.tick(5999)
  assert.equal(f.posts('chat/message-memory').length,0)
  assert.equal(f.posts('calendar').length,0)
  ui.strike('a','2026-04-12',false)
  await f.tick(1)
  first.action.run()
  await f.tick(6000)
  assert.deepEqual(f.post('calendar'),{kind:'cycle', action:'unlog',id:'b',date:'2026-04-12'})
  assert.deepEqual(f.post('chat/message-memory'),{action:'memorable',messageId:'m'})
  assert.equal(undo.mock.callCount(),0)
})

test('Studio | atomic permissions, automatic selection and explicit broadcast',async t=>{
  const plan = {...ui.emptyPlan,task:'独立核对',tier:'human-approve',round:'apart'}
  const context = {guarded:false,canCopy:false,lit:[],expectedConfigVersion:4}
  const auto = ui.payloadOf(plan,context)
  assert.equal('allowedSpecialists' in auto,false)
  assert.equal(auto.defaultSeatMode,'human-approve')
  const seats = ui.payloadOf(plan,{...context,lit:['alpha','beta']})
  assert.deepEqual(seats.seatModes,{alpha:'human-approve',beta:'human-approve'})
  assert.equal(seats.round,'apart')
  assert.equal(ui.payloadOf(plan, { ...context, lit: ['alpha'] }).round, 'apart')
  assert.equal(seats.task,plan.task)
  assert.equal(seats.expectedConfigVersion,4)
  const f = await studio(t,[work],[],{'work/tell':{sent:true}})
  const view = f.view('studio')
  assert.equal(classes(cls(f.pane, 'dock'), 'badge').length, 0, 'running work is not waiting for approval')
  await f.click(cls(view,'room-to'))
  await f.pick('大家')
  await f.change(one(tags(view,'textarea'),'broadcast'),'一起看')
  await f.click(label(view,'发送'))
  const body = f.post('work/tell')
  assert.equal(body.target,'all')
  assert.equal(body.text,'一起看')
  assert.equal(body.expectedGeneration,work.generation)
  assert.equal('expectedSeatRev' in body,false)
})

test('Studio | a specialist named Kin keeps plain text instead of the Kin wordmark in the composer', async t => {
  const kinNamed = [{ id: 'alpha', displayName: 'Kin', enabled: true, model: 'sample', backend: 'codex-cli', approvalMode: 'auto' }]
  const solo = { ...work, id: 'work_solo', label: '单人任务', swarm: false, allowedSpecialists: ['alpha'] }
  const f = await studio(t, [work, solo], [], {
    'orchestrator/config': { ...team, specialists: kinNamed },
    'orchestrator/status': { specialists: kinNamed },
    'work/tell': { sent: true },
  })
  const view = f.view('studio')
  assert.equal(classes(cls(view, 'room-to'), 'kin-wordmark').length, 1)
  await f.click(cls(view, 'room-to'))
  await f.pick('alpha')
  assert.equal(classes(cls(view, 'room-to'), 'kin-wordmark').length, 0)
  includes(cls(view, 'room-to'), 'Kin')
  await f.change(one(tags(view, 'textarea'), 'message'), '核对一下')
  await f.click(label(view, '发送'))
  assert.equal(f.post('work/tell').target, 'alpha')
  await f.click(btn(cls(view, 'rail'), /单人任务/))
  const still = cls(view, 'room-to')
  assert.equal(still.props['data-still'], '')
  assert.equal(classes(still, 'kin-wordmark').length, 0)
  includes(still, 'Kin')
})

test('Studio | shared reads, older pages and incremental catch-up on visibility', async t=>{
  const row = seq => ({seq,generation:2,kind:'speech',specialistId:'alpha',message:'第'+seq+'句',runId:'r'})
  const f = await studio(t,[work],[],{'work/room':({params})=>{
    const older = params.has('beforeSeq'), newer = params.has('sinceSeq')
    const seq = older ? 1 : newer ? Number(params.get('sinceSeq')) + 1 : 2
    return {workId:work.id,generation:2,hasMore:seq===2||seq===3,events:[row(seq)]}
  }})
  assert.equal(f.requests('work').length,1)
  const calls = ()=>f.requests('work/room').map(c=>Object.fromEntries(c.params))
  assert.deepEqual(calls(),[{id:work.id,limit:'40'}])
  const feed = cls(f.view('studio'),'feed')
  await f.fire(feed,'onScroll')
  assert.deepEqual(calls()[1],{id:work.id,beforeSeq:'2',limit:'40'})
  document.hidden=true
  document.dispatchEvent(new Event('visibilitychange'))
  await f.tick(30000)
  assert.equal(calls().length,2)
  document.hidden=false
  document.dispatchEvent(new Event('visibilitychange'))
  await f.flush()
  assert.deepEqual(calls()[2],{id:work.id,sinceSeq:'2',limit:'40'})
  assert.deepEqual(calls()[3],{id:work.id,sinceSeq:'3',limit:'40'})
  assert.deepEqual(text(feed).match(/第[0-9]句/g),['第1句','第2句','第3句','第4句'])
})

test('API | concurrent normalized GETs share a response, failures preserve the code',async t=>{
  const f=await page(t,{routes:{sample:{ok:true},conflict:()=>Response.json({code:'stale',error:'已变更'},{status:409})}})
  await Promise.all([ui.api('api/kin/sample?a=1&b=2'),ui.api('api/kin/sample?b=2&a=1')])
  assert.equal(f.requests('sample').length,1)
  await assert.rejects(ui.api('api/kin/conflict'),{code:'stale',status:409})
})

test('Studio | SSE refreshes revisions, falls back on failure and closes when hidden',async t=>{
  const streams = []
  const previous = globalThis.EventSource
  t.after(()=>{ if (previous) globalThis.EventSource=previous; else delete globalThis.EventSource })
  globalThis.EventSource = class extends EventTarget {
    constructor(url) { super(); this.url=url; streams.push(this) }
    close() { this.closed=true }
  }
  let revision=1, slow
  const f=await studio(t,[work],[],{
    work: async () => { await slow; return { work: [work], summary: { running: 1, waiting: 0 } } },
    'work/room':({params})=>({
    generation:2,workId:work.id,revision,events:params.get('sinceSeq')==='1'?[]:[
      {seq:1,generation:2,kind:'speech',specialistId:'alpha',runId:'r',message:revision===1?'先画一只鸟':'画一棵树'}
    ]
  })})
  const stream=one(streams,'event stream')
  assert.equal(stream.url,'api/kin/work/events')
  stream.onopen()
  await f.tick(20)
  const summaries = f.requests('work').length
  for (let i = 0; i < 40; i++) {
    stream.onmessage({ data: JSON.stringify({ workId: 'older_' + i, revision: i + 1, changed: ['initial'] }) })
  }
  await f.tick(20)
  assert.equal(f.requests('work').length, summaries, 'opening the stream already refreshed the list')
  for (let i = 0; i < 10; i++) {
    stream.onmessage({ data: JSON.stringify({ workId: 'other_' + i, changed: ['runs'] }) })
  }
  await f.tick(20)
  assert.equal(f.requests('work').length, summaries + 1)
  let release
  slow = new Promise(resolve => { release = resolve })
  for (let i = 0; i < 5; i++) {
    stream.onmessage({ data: JSON.stringify({ workId: 'busy', changed: ['runs'] }) })
    await f.tick(20)
  }
  assert.equal(f.requests('work').length, summaries + 2, 'just one slow read in flight')
  release()
  await f.flush()
  await f.tick(20)
  assert.equal(f.requests('work').length, summaries + 3, 'catch up once after the last event')
  const before=f.requests('work/room').length
  await f.tick(30000)
  assert.equal(f.requests('work/room').length,before)
  revision++
  stream.onmessage({data:JSON.stringify({workId:work.id,generation:2,revision,latestSeq:1,changed:'revise'})})
  await f.flush()
  includes(f.view('studio'),'画一棵树')
  assert.doesNotMatch(text(f.view('studio')),/先画一只鸟/)
  stream.onerror()
  await f.flush()
  await f.tick(8000)
  assert.equal(f.requests('work/room').at(-1).params.get('sinceSeq'),'1')
  document.hidden=true
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(stream.closed,true)
})

test('Studio | resume carries the current generation',async t=>{
  const f=await studio(t,[{...work,state:'stopped'}],[],{'work/resume':{ok:true}})
  await menuAction(f,cls(f.view('studio'),'room-head'),'继续执行')
  const {requestId,...body}=f.post('work/resume')
  assert.ok(requestId)
  assert.deepEqual(body,target)
})

test('Settings | cloud speech and local recognition have separate requirements', async t => {
  const channels = { hasDeepSeekKey: true, voice: { provider: 'deepseek', voiceId: 'stella' }, hearing: null }
  const f = await page(t, { routes: { ...settingsRoutes, channels } })
  const panel = await settings(f, '通道与语音')
  includes(panel, '海星', '暗潮', '发送至 DeepSeek 识别')
  assert.doesNotMatch(text(panel), /本机语音配置/)
  await f.click(btn(panel, '本机'))
  await f.click(btn(panel, '本机语音配置'))
  for (const name of ['Python 路径', '模型目录', 'ffmpeg 路径']) assert.ok(label(panel, name + '，必填'))
  await f.click(btn(panel, '云端'))
  await f.click(btn(panel, '语音识别配置'))
  const hearing = attr(panel, 'data-id', 'hearing')
  for (const name of ['Python 路径，必填', '模型目录，默认模型', 'ffmpeg 路径，自动检测']) assert.ok(label(hearing, name))
  await f.click(btn(panel, '重置'))
  includes(panel, '恢复默认云端语音')
})

test('Settings | first Feishu connection sends the selected custom host and distinguishes credentials from socket state', async t => {
  const f = await page(t, { routes: { ...settingsRoutes,
    'channels/feishu': { ...settingsRoutes.channels, feishu: { status: { state: 'connecting' } } },
    'channels/test': { id: 'feishu', ok: true, socketState: 'connecting' },
  } })
  const panel = await settings(f, '通道与语音')
  await f.click(btn(attr(panel,'data-id','feishu'),'连接'))
  const form = () => one(tags(f.pane, 'form').filter(n => n.props.className === 'asking'), 'Feishu setup')
  await f.change(label(form(), '服务区域'), '')
  await f.change(label(form(), '自定义域名'), 'https://chat.example.invalid')
  await f.change(label(form(), 'App ID'), 'sample-app')
  await f.click(btn(form(), '下一步'))
  await f.change(label(form(), 'App Secret'), 'sample-secret')
  await f.click(btn(form(), '连接'))
  assert.deepEqual(f.post('channels/feishu'), { appId: 'sample-app', appSecret: 'sample-secret', domain: 'https://chat.example.invalid', replyInThread: false })
  includes(cls(f.pane, 'toasts'), '飞书凭据验证通过')
})

test('Settings | first WeChat login preserves configured endpoints and rejects missing ones',async t=>{
  let wechat
  const f=await page(t,{routes:{...settingsRoutes,channels:()=>({wechat}),'channels/wechat/login':()=>({wechat})}})
  const panel=await settings(f,'通道与语音')
  const scan=()=>f.click(btn(attr(panel,'data-id','wechat'),'连接'))
  await scan()
  assert.deepEqual(f.posts('channels/wechat/login'),[])
  includes(cls(f.pane,'toasts'),'填写微信接口地址')
  wechat={baseUrl:'https://example.invalid',cdnBaseUrl:'https://cdn.example.invalid',status:{state:'connecting'}}
  await scan()
  assert.deepEqual(f.post('channels/wechat/login'),{})
  assert.deepEqual(f.posts('channels/wechat'),[])
})

test('Almanac | archive readback keeps failed restores and supports retry by id',async t=>{
  const left=new Set(['entry_a','entry_b'])
  let retry=false
  const f=await page(t,{routes:{
    'memory/sleep/preview':{examined:0,archive_proposed:[],synthesis_proposed:[],kept_ids:[]},
    'memory/sleep/last':{run:{started_at:at(-10),archived:2,synthesized:0}},
    'memory/sleep/archive':()=>({items:[...left].map(archive_id=>({archive_id,archived_at:at(-10),restorable:true})),total:left.size}),
    'memory/sleep/restore':({body:{archive_id}})=>{
      if(archive_id==='entry_b'&&!retry) return {restored:null}
      left.delete(archive_id)
      return {restored:{archive_id}}
    },
  }})
  const panel=await almanac(f,'记忆')
  await f.click(btn(panel,'整理记录'))
  includes(panel,'归档 2 条')
  assert.doesNotMatch(text(panel), /合并\s*0\s*条|合并零条/)
  await f.click(btn(panel,'已归档'))
  await f.click(btn(panel,'恢复'))
  assert.deepEqual([...left],['entry_b'])
  includes(cls(f.pane,'toasts'),'还有1条未恢复')
  assert.equal(f.requests('memory/sleep/archive').length,2)
  retry=true
  await f.change(label(panel,'归档编号'),'entry_b')
  await f.click(btn(panel,'按编号恢复'))
  assert.deepEqual(f.posts('memory/sleep/restore').map(x=>x.archive_id),['entry_a','entry_b','entry_b'])
  assert.equal(left.size,0)
  assert.equal(classes(panel,'mem-away').length,0)
})

test('Settings | location source changes use the save tray and read back from appearance', async t => {
  const f = await page(t)
  const panel = await settings(f, '场景与天气')
  const select = () => label(panel, '位置来源')
  assert.equal(select().props.value, 'phone_fallback_manual')
  for (const value of ['phone', 'manual', 'phone_fallback_manual']) {
    await f.change(select(), value)
    await saveTray(f)
    assert.deepEqual(f.posts('appearance').at(-1), { locationSource: value })
    assert.equal(select().props.value, value)
  }
})

test('Studio | workspace files, delivered artifacts and merge state are distinct', async t => {
  const f = await studio(t, [{ ...work, state: 'done', files: [{ name: '初稿.txt', path: '初稿.txt' }],
    artifacts: [{ path: '定稿.pdf', bytes: 600 }], mergeStatus: 'merged' }])
  const view = f.view('studio')
  await menuAction(f, cls(view, 'room-head'), '历史快照')
  const panel = cls(view, 'inspector')
  await f.click(btn(panel, '任务详情'))
  includes(panel, '留下的文件', '初稿.txt', '已交付成果', '定稿.pdf', '合并状态', '已合并')
  assert.doesNotMatch(text(panel), /merged|席位|交付了 1 个文件/)
})

test('Studio | Claude protection is a read-only status in the helper menu', async t => {
  const claude = { ...specialists[0], backend: 'claude-cli' }
  const f = await studio(t, [work], [], {
    'orchestrator/config': { ...team, specialists: [claude] },
    'orchestrator/status': { specialists: [claude] },
  })
  await f.click(attr(f.view('studio'), 'data-helper', claude.id))
  const status = ui.menu.items.find(item => item?.label?.includes('隐私保护'))
  assert.match(status.label, /始终开启/)
  assert.equal(status.disabled, true)
  assert.equal(status.checked, undefined)
  assert.equal(status.run, undefined)
})

test('Almanac | a directory version conflict asks for refresh without posting again', async t => {
  const f = await page(t, { routes: {
    people: ({ body }) => body ? Response.json({ error: 'config-version-conflict' }, { status: 409 })
      : { configVersion: 8, people: [{ id: 'person:person_a', name: '小甲', role: 'owner', accounts: {} }], groups: [], strangers: [] },
  } })
  const panel = await almanac(f, '人物')
  await f.click(classes(panel,'person-row')[0])
  await f.click(btn(panel, '资料'))
  await f.change(label(panel, '名字'), '小乙')
  await f.shortcut('s', { metaKey: true })
  assert.deepEqual(f.posts('people').map(post => post.expectedConfigVersion), [8])
  includes(f.pane, '请刷新后再保存')
  assert.doesNotMatch(text(f.pane), /config-version-conflict/)
})

test('Almanac | a recovered whole-directory refresh stays whole when the first batch has one person', async t => {
  const personId = 'person:person_a'
  let saved = JSON.stringify([{ kind: 'impressions/refresh', id: 'ongoing', startedAt: Date.now(), personId: null }])
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: () => saved, setItem: (_, value) => { saved = value }, removeItem: () => { saved = undefined },
  } })
  t.after(() => Reflect.deleteProperty(globalThis, 'sessionStorage'))
  let reads = 0
  const f = await page(t, { routes: {
    people: { people: [{ id: personId, name: '示例', role: 'owner', accounts: {} }], groups: [], strangers: [] },
    impressions: { enabled: true, people: [{ personId, items: [] }] },
    'operations/ongoing': () => ++reads === 1
      ? { state: 'running', progress: { doneBatches: 1, processedPeople: 1, remainingPeople: 3 } }
      : { state: 'partial', result: { ok: true, refreshed: [personId], details: [{ personId }], hasMore: true, batchesRun: 1 } },
    'impressions/refresh': { ok: true, details: [], refreshed: [] },
  } })
  const panel = await almanac(f, '人物')
  await f.click(classes(panel, 'person-row')[0])
  await f.tick(500)
  includes(panel, '理完了 1 批', '还有 3 位')
  await f.tick(1000)
  assert.equal(saved, undefined)
  assert.equal(f.posts('impressions/refresh').length, 0)
  await f.click(btn(panel, '继续整理'))
  assert.equal(f.posts('impressions/refresh').length, 1)
  assert.equal(f.post('impressions/refresh').personId, undefined)
})

test('Kin wordmarks have one accessible label, local gradients and a perched bird', t => {
  globalThis.document = { createElement: element }
  t.after(() => { delete globalThis.document })
  const view = ui.mount(() => ui.jsx('div', { children: [ui.jsx(ui.KinWordmark, {}), ui.jsx(ui.KinWordmark, { decorative: true })] }))
  t.after(() => view.unmount())
  const [first, second] = classes(view.tree, 'kin-wordmark')
  assert.equal(text(first), 'Kin')
  assert.equal(text(second), '')
  const ids = tags(view.tree, 'linearGradient').map(g => g.props.id)
  assert.equal(new Set(ids).size, 4)
  for (const mark of [first, second]) {
    const [letters, bird] = tags(mark, 'linearGradient')
    const strokes = tags(mark, 'path').find(p => p.props.strokeWidth === 55)
    assert.equal(strokes.props.d.match(/M/g).length, 6)
    assert.equal(strokes.props.stroke, 'url(#' + letters.props.id + ')')
    const perched = attr(mark, 'transform', 'translate(262 122) scale(0.47) translate(-244 -438.9)')
    assert.ok(ui.KIN_MONO_PATH.startsWith(attr(perched, 'fill', 'url(#' + bird.props.id + ')').props.d))
  }
})

test('Kin shows the same busy bird in React and menu faces', t => {
  globalThis.document = { createElement: element, createElementNS: (_, type) => element(type) }
  t.after(() => { delete globalThis.document })
  const view = ui.mount(() => ui.jsx(ui.BeadFace, { busy: true }))
  t.after(() => view.unmount())
  assert.equal(cls(view.tree, 'who').props['data-live'], '')
  const path = one(tags(cls(view.tree, 'kin-bird-mark'), 'path'), 'bird').props
  assert.equal(path.d, ui.KIN_MONO_PATH)
  const face = ui.faceNode({ id: 'kin', busy: true })
  assert.ok(face.hasAttribute('data-live'))
  const line = face.children[0].children[0].children[0]
  assert.equal(line.getAttribute('d'), path.d)
  assert.equal(line.getAttribute('transform'), path.transform)
  assert.equal(line.getAttribute('fill-rule'), 'evenodd')
})

test('Kin shares one inline favicon until the final unmount', t => {
  const links = new Set()
  const head = {
    append: link => links.add(link),
    querySelectorAll(selector) {
      const kin = link => link.getAttribute('data-kin-favicon') === ''
      if (selector === 'link[data-kin-favicon]') return [...links].filter(kin)
      if (selector === 'link[rel~="icon"]:not([data-kin-favicon])') return [...links].filter(link => link.rel === 'icon' && !kin(link))
      return []
    },
  }
  globalThis.document = { head, createElement(type) {
    const link = element(type)
    link.remove = () => links.delete(link)
    return link
  } }
  t.after(() => { delete globalThis.document })
  const hosts = ['light', 'dark'].map(scheme => {
    const link = document.createElement('link')
    link.rel = 'icon'
    link.type = 'image/svg+xml'
    link.media = `(prefers-color-scheme: ${scheme})`
    head.append(link)
    return link
  })
  const release = ui.installKinFavicon(), done = ui.installKinFavicon()
  for (const host of hosts) assert.ok(!links.has(host))
  const link = one([...links], 'icon')
  assert.equal(link.rel, 'icon')
  assert.equal(link.type, 'image/svg+xml')
  assert.equal(link.getAttribute('sizes'), 'any')
  assert.equal(link.getAttribute('data-kin-favicon'), '')
  assert.match(decodeURIComponent(link.href), /^data:image\/svg\+xml;charset=utf-8,<svg .*<\/svg>$/)
  release()
  release()
  assert.equal(links.size, 1)
  assert.ok(links.has(link))
  done()
  assert.ok(!links.has(link))
  assert.equal(links.size, hosts.length)
  for (const host of hosts) assert.ok(links.has(host))
  delete globalThis.document
  ui.installKinFavicon()()
})

test('private font assets stay excluded from version control', () => {
  assert.ok(readFileSync(join(root, '.gitignore'), 'utf8').split(/\r?\n/).includes('assets/fonts/local/'))
})

test('Almanac | progressive sleep preview and event history', async t => {
  const f = await page(t, {routes: {
    'memories/topics': {topics:[{id:'a', title:'Topic'}]},
    'memories/events': ({params}) => {
      const n = Number(params.get('offset'))
      const row = id => ({id:'graph_' + id, title:'记录' + id, occurred_at: at(-id)})
      return {events:n ? [row(0), row(n)] : [row(0)], has_more: !n, next_offset: 20}
    },
    'memory/sleep/preview': ({params}) => {
      const n = Number(params.get('offset'))
      return {examined:100, archive_total:45, has_more: !n, synthesis_proposed:[],
        archive_proposed:Array.from({length:n ? 16 : 30}, (_, i) => ({original_id:String(n ? n+i-1 : i),content:'笔记' + (n ? n+i-1 : i)}))}
    },
    'memory/sleep/archive': {items:[],total:0}, 'memory/sleep/last': {run:null}, recall:{memories:[]},
  }})
  const panel = await almanac(f, '记忆')
  assert.doesNotMatch(text(panel), /Topic/)
  await f.click(btn(panel, '加载更早'))
  includes(panel, '记录0','记录20')
  assert.equal(text(panel).split('记录0').length, 2)
  assert.equal(classes(panel, 'mem-change').length, 3)
  await f.click(btn(panel, /^还有/))
  assert.equal(classes(panel, 'mem-change').length, 23)
  await f.click(btn(panel, '加载更多'))
  assert.equal(f.requests('memory/sleep/preview').at(-1).params.get('offset'), '30')
  assert.equal(classes(panel, 'mem-change').length, 43)
  await f.click(btn(panel, '加载更多'))
  assert.equal(classes(panel, 'mem-change').length, 45)
  assert.deepEqual(classes(panel, 'mem-change').map(row => text(row)), Array.from({length:45}, (_, i) => '笔记 ' + i))
})

test('Almanac | large sticker shelf renders in batches', async t => {
  const items = Array.from({length:90}, (_, i) => ({id:'sticker_' + i, file:i + '.png', url:'api/kin/media?id=' + i, description:'纸片' + i, useCount:i}))
  const f = await page(t, {routes:{memes:{items}}})
  const panel = await almanac(f, '书页')
  await f.click(cls(panel, 'pages-kind'))
  await f.pick('表情包')
  const count = () => classes(cls(panel, 'shelf'), 'leaf').length
  assert.equal(count(), 36)
  await f.click(btn(panel, '显示更多'))
  assert.equal(count(), 72)
})

test('Almanac | a compact WeChat page opens the complete event', async t => {
  const timeline = ['初次讨论', '第二次讨论', '第三次讨论', '完成讨论'].map((note, i) => ({note, at:at(i-4)}))
  const event = {event_id:'ev1', title:'讨论记录', summary:'讨论安排', open_items:[], related_files:[], key_decisions:[], revision:1, status:'pending', last_at:at(-1), timeline}
  const f = await page(t, {routes:{
    'memories/topics':{topics:[]}, 'memories/events':{events:[]}, recall:{memories:[]},
    'memory/sleep/preview':{archive_proposed:[], synthesis_proposed:[]},
    'memory/sleep/archive':{items:[], total:0}, 'memory/sleep/last':{run:null},
    'wechat-archive/status':{enabled:false},
    'wechat-archive/events':{events:[{...event, timeline:timeline.slice(-3)}]},
    'wechat-archive/event':{event},
  }})
  const panel = await almanac(f, '记忆')
  await f.click(btn(panel,'微信里'))
  assert.equal(f.requests('wechat-archive/events').at(-1).params.get('compact'), '1')
  await f.click(btn(panel,/讨论记录/))
  assert.equal(f.requests('wechat-archive/event').at(-1).params.get('eventId'), 'ev1')
  includes(panel,'初次讨论','完成讨论')
})
