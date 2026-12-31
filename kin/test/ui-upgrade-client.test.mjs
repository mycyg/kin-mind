import test from 'node:test'
import { setMaxListeners } from 'node:events'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build, transform } from 'esbuild'
import ts from 'typescript'

const client = resolve(import.meta.dirname, '../src/client')
const read = name => readFileSync(join(client, name), 'utf8')

// Share Wave 4's reconciler without loading its tests. Supply the DOM methods used by refs.
const source = ts.createSourceFile('wave.mjs', read('../../test/ui-person-impressions.test.mjs'), ts.ScriptTarget.Latest)
const runtime = source.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
  .find(d => d.name.text === 'FAKE_REACT_SOURCE').initializer.text
  .replace('hostObj: { closest() { return null }, querySelectorAll() { return [] }, querySelector() { return null }, addEventListener() {}, removeEventListener() {}, focus() {},', 'hostObj: { ...hostMethods(vnode.type),')
  .replace('if (inst.refObj)', 'if (inst.hostObj) inst.hostObj.isConnected = false; if (inst.refObj)')
  .replace('animate() {}', 'animate(frames, options) { document.animations.push({ target: this, frames, options }) }')
const bundle = await build({
  stdin: { resolveDir: client, contents: [
    "export { mount, jsx } from 'react'",
    "export * from './steward/brand-icons.js'",
    ...['api', 'index', 'theme', 'Page', 'Sky', 'AppearanceSettings', 'PathPicker', 'Settings',
      'Channels', 'WeChatArchive', 'People', 'Chat', 'World', 'Now', 'steward/OrchestratorSettings', 'steward/SwarmStudio', 'steward/Work']
      .map(name => "export * from './" + name + ".js'"),
  ].join('\n') },
  bundle: true, write: false, format: 'cjs', jsx: 'automatic', loader: { '.css': 'text' },
  plugins: [{ name: 'wave4-react', setup(plugin) {
    plugin.onResolve({ filter: /^react(?:-dom|\/jsx-runtime)?$/ }, () => ({ path: 'react', namespace: 'fake' }))
    plugin.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({ contents: runtime }))
  } }],
})
function hostMethods(type) {
  return {
    type, isConnected: true, style: {}, clientWidth: 1024, scrollHeight: 400, clientHeight: 400, scrollTop: 0,
    focus() { document.activeElement = this },
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end },
    addEventListener() {}, removeEventListener() {}, scrollIntoView() {},
    closest() { return null }, querySelector() { return null }, querySelectorAll() { return [] },
    showModal() { this.open = true }, close() { this.open = false },
  }
}
const mod = {}
new Function('module', 'hostMethods', bundle.outputFiles[0].text)(mod, hostMethods)
const ui = mod.exports
const defaults = ui.DEFAULT_APPEARANCE_DATA
const appearance = 'api/kin/appearance'
const work = 'api/kin/work'
const config = 'api/kin/orchestrator/config'
const models = 'api/kin/orchestrator/models'
const pick = 'api/kin/fs/pick'
const tools = 'api/kin/fs/detect-tools'
const project = '/fixture/projects/sample'
const binary = '/fixture/versions/long-synthetic-tool-distribution/current/bin/codex'

function nodes(root, pred = () => true) {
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
const text = n => nodes(n, x => x.kind === 'text').map(x => x.text).join('')
const hosts = (root, pred) => nodes(root, n => n.kind === 'host' && pred(n))
const tags = (root, type) => hosts(root, n => n.type === type)
const has = (n, cls) => n.props.className?.split(/\s+/).includes(cls)
const classes = (root, cls) => hosts(root, n => has(n, cls))
function one(list, name) {
  assert.equal(list.length, 1, 'Expected one ' + name + ', found ' + list.length)
  return list[0]
}
const cls = (root, name) => one(classes(root, name), name)
const tag = (root, name) => one(tags(root, name), name)
const label = (root, name) => one(hosts(root, n => n.props['aria-label'] === name), name)
const btn = (root, title) => one(tags(root, 'button').filter(n => text(n) === title), title)
const event = (n, props) => ({ target: n.hostObj, currentTarget: n.hostObj, nativeEvent: {},
  preventDefault() {}, stopPropagation() {}, ...props })

function fixture(t, routes = {}) {
  ui.invalidateApi()
  const calls = [], storage = new Map(), intervals = new Set()
  const window = Object.assign(new EventTarget(), {
    setInterval(fn) { intervals.add(fn); return fn }, clearInterval(fn) { intervals.delete(fn) },
    setTimeout(fn) { queueMicrotask(fn); return 1 }, clearTimeout() {},
  })
  const document = Object.assign(new EventTarget(), {
    animations: [], getElementById(id) { return hosts(view.tree, n => n.props.id === id)[0]?.hostObj },
    hidden: false, hasFocus: () => true, activeElement: null,
    body: Object.freeze({ hasAttribute: () => false, dataset: Object.freeze({}), style: Object.freeze({}) }),
  })
  const env = {
    location: new URL('https://example.invalid/?shell=classic'), window, document, navigator: { clipboard: { async writeText(value) { document.copied = value } } },
    setInterval: window.setInterval, clearInterval: window.clearInterval,
    CSS: { supports: () => true }, ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame(fn) { queueMicrotask(fn); return 1 }, cancelAnimationFrame() {},
    Image: class { async decode() {} },
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) },
    async fetch(url, init = {}) {
      const [path, query] = url.split('?')
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body
      const call = { url, path, params: new URLSearchParams(query), method: init.method ?? 'GET', body, init }
      calls.push(call)
      const route = routes[url] ?? routes[path]
      const result = typeof route === 'function' ? await route(call) : route
      return result instanceof Response ? result : Response.json(result ?? {})
    },
  }
  const saved = Object.getOwnPropertyDescriptors(globalThis)
  for (const [key, value] of Object.entries(env)) {
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true })
  }
  let view
  t.after(() => {
    try { view?.unmount() } finally {
      for (const k of Object.keys(env)) {
        if (saved[k]) Object.defineProperty(globalThis, k, saved[k])
        else delete globalThis[k]
      }
    }
  })
  const flush = () => view.flush(3)
  async function fire(n, handler, props) {
    assert.ok(!n.props.disabled, 'Disabled: ' + text(n))
    await n.props[handler](event(n, props))
    await flush()
  }
  const requests = (path, method) => calls.filter(c => c.path === path && (!method || method === c.method))
  return {
    routes, calls, requests, storage, flush, intervals,
    post: path => one(requests(path, 'POST'), 'POST ' + path).body,
    get tree() { return view.tree },
    async mount(Component, props = {}) {
      view?.unmount()
      view = ui.mount(() => ui.jsx(Component, props))
      await flush()
    },
    async render() { view.rerender(); await flush() },
    async poll() { window.dispatchEvent(new Event('focus')); await flush() },
    click(n) {
      // Emulate the browser's default action for the first native summary.
      if (n.type === 'summary' && !n.props.onClick) {
        const details = one(tags(view.tree, 'details').filter(d => d.children[0] === n), 'details parent')
        details.hostObj.open = !details.hostObj.open
        return flush()
      }
      return fire(typeof n === 'string' ? btn(view.tree, n) : n, 'onClick', { detail: 1 })
    },
    change: (n, value) => {
      Object.assign(n.hostObj, typeof value === 'object' ? value : { value })
      return fire(n, 'onChange')
    },
    key: (n, key, props) => fire(n, 'onKeyDown', { key, ...props }),
    fire,
  }
}

const styles = readdirSync(client, { recursive: true }).filter(name => name.endsWith('.css')).sort()
const css = styles.map(read).join('\n').replace(/\/\*[\s\S]*?\*\//g, '')
// Read the declarations for a particular selector, including grouped rules and later overrides.
const baseCss = css.replace(/@(?:media|container|supports)[^{]*\{(?:[^{}]|\{[^{}]*\})*\}/g, '')
function rule(selector) {
  const result = {}
  for (const [, selectors, block] of baseCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selectors.split(/,(?![^(]*\))/).some(s => s.trim() === selector)) continue
    for (const [, key, value] of block.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)) result[key] = value.trim()
  }
  return result
}
test('all nine stylesheets parse without warnings and reach the injected style element', async t => {
  fixture(t)
  assert.equal(styles.length, 9)
  assert.ok(styles.includes('steward/swarm-studio.css'))
  let style
  document.createElement = type => ({ type, dataset: {} })
  document.head = { append(el) { style = el } }
  ui.apply({ effect(fn, name) { if (name === 'kin styles') fn() } })
  assert.equal(style.type, 'style')
  for (const name of styles) {
    const { warnings } = await transform(read(name), { loader: 'css', sourcefile: name, logLevel: 'silent' })
    assert.deepEqual(warnings, [], name)
    assert.ok(style.textContent.includes(read(name)), name)
  }
})

function rgb(hex) {
  assert.match(hex, /^#[0-9a-f]{6}$/i)
  return hex.slice(1).match(/../g).map(s => parseInt(s, 16))
}
const mix = (fg, bg, a) => fg.map((c, i) => c * a + bg[i] * (1 - a))
function contrast(fg, bg, min = 4.5) {
  const luminance = color => color.reduce((sum, c, i) => {
    const x = c / 255
    return sum + [0.2126, 0.7152, 0.0722][i] * (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)
  }, 0.05)
  const ratio = luminance(fg) / luminance(bg)
  const actual = Math.max(ratio, 1 / ratio)
  assert.ok(actual >= min, 'rgb(' + fg + ') on rgb(' + bg + ') = ' + actual + ' < ' + min)
}
const palette = {
  sakura: ['#AE3564', '#F6E5F0', '#211535'],
  glacier: ['#2B5E9B', '#E7F0F8', '#101C2C'],
  sage: ['#386C59', '#E8EFE8', '#12231F'],
  terracotta: ['#994D35', '#F5EBDF', '#281C18'],
  aurora: ['#5745AA', '#ECEAF9', '#15142B'],
  graphite: ['#41454E', '#EFF0F2', '#15171B'],
}
const presets = Object.keys(palette)
const bubble = '.kin-msg[data-from="me"] .kin-bubble'
for (const color of [...presets, '#ffffff', '#000000', '#00ff00', '#ffff00']) {
  for (const mode of ['light', 'dark']) test('contrast and original colors · ' + color + ' · ' + mode, () => {
    const data = { ...defaults, preset: color.startsWith('#') ? 'custom' : color }
    if (data.preset === 'custom') data.customColors = { accent: color, secondary: color, sky: color }
    const before = structuredClone(data)
    const style = ui.themeStyleFor(data, mode)
    assert.deepEqual(data, before)
    const token = key => rgb(style['--kin-' + key])
    const theme = { ...rule('.kin'), ...rule('.kin[data-mode="' + mode + '"]') }
    assert.equal(theme['color-scheme'], mode)
    if (palette[color]) {
      const [solid, lightSky, darkSky] = palette[color]
      assert.deepEqual(token('sky-2'), rgb(mode === 'light' ? lightSky : darkSky))
      if (mode === 'light') assert.deepEqual(token('accent-solid'), rgb(solid))
    }
    contrast(token('on-accent'), token('accent-solid'), color === 'sakura' && mode === 'light' ? 6 : 4.5)
    const card = token('card-bg')
    function checkText(bg) {
      for (const ink of ['--kin-ink', '--kin-ink-muted']) contrast(rgb(theme[ink]), bg)
      contrast(token('focus'), bg)
    }
    function checkSurfaces(vars, under) {
      for (const key of ['--kin-surface', '--kin-surface-work']) {
        const [, percent] = vars[key].match(/^color-mix\(in srgb, var\(--kin-card-bg\) (\d+)%, transparent\)$/)
        checkText(mix(card, under, Number(percent) / 100))
      }
    }
    checkText(card)
    for (const sky of [1, 2, 3].map(i => token('sky-' + i))) {
      checkText(sky)
      checkSurfaces(theme, sky)
      checkSurfaces(rule(':is(.kin, .kin-mini)[data-surface="frosted"]'), sky)
    }
    // Both ends of a split black/white wallpaper with the weakest permitted scrim.
    for (const photo of ['#000000', '#ffffff']) {
      checkSurfaces(rule(':is(.kin, .kin-mini)[data-wallpaper]'), mix(token('sky-2'), rgb(photo), .15))
    }
    const ends = style['--kin-owner-surface'].match(/#[\da-f]{6}/ig)
    assert.equal(ends.length, 2)
    if (color === 'sakura' && mode === 'light') {
      assert.deepEqual(token('on-accent'), rgb('#ffffff'))
      assert.deepEqual(token('owner-ink'), rgb('#382744'))
      assert.deepEqual(ends.map(rgb), [rgb('#f4abc6'), rgb('#e2779f')])
    }
    const ink = token('owner-ink')
    const opacity = Number(rule('.kin-rt-lang').opacity)
    assert.ok(opacity >= .88 && opacity <= 1)
    for (const end of ends.map(rgb)) {
      contrast(ink, end)
      for (const suffix of [' .kin-rt-code', ' .kin-rt-pre']) {
        const chip = rule(bubble + suffix)
        assert.equal(chip.color, 'var(--kin-owner-ink)')
        const background = mode === 'light' ? chip.background :
          rule('.kin[data-mode="dark"] ' + bubble + ' :is(.kin-rt-code, .kin-rt-pre)').background
        const [, r, g, b, a] = background.match(/^rgb\((\d+) (\d+) (\d+) \/ ([.\d]+)\)$/).map(Number)
        if (mode === 'light') assert.deepEqual([r, g, b, a], [255, 255, 255, .58])
        const bg = mix([r, g, b], end, a)
        contrast(ink, bg)
        contrast(mix(ink, bg, opacity), bg)
      }
    }
  })
}
test('buttons, outgoing bubbles, pending messages and checkboxes use readable colors', () => {
  for (const selector of ['.kin-btn[data-primary]', '.kin-studio .ks-primary', '.kin-send']) {
    assert.equal(rule(selector).background, 'var(--kin-accent-solid)')
    assert.equal(rule(selector).color, 'var(--kin-on-accent)')
  }
  assert.equal(rule(bubble).background, 'var(--kin-owner-surface)')
  assert.equal(rule(bubble).color, 'var(--kin-owner-ink)')
  assert.equal(rule(bubble + ' .kin-rt-pre code').color, 'inherit')
  assert.doesNotMatch(css, /[^{}]*\.kin-(?:msg|bubble)[^{]*\[data-pending\][^{]*\{[^}]*opacity:\s*0?\.6\b/)
  assert.equal(rule('.kin-msg[data-pending] .kin-bubble').opacity ?? '1', '1')
  const accents = [...read('steward.css').matchAll(/accent-color:\s*([^;}]+)/g)]
  assert.ok(accents.length)
  for (const [, value] of accents) assert.equal(value.trim(), 'var(--kin-accent-solid)')
})

test('host dark compatibility rules cannot override the local light palette', () => {
  assert.equal(rule('.kin-wallpaper-scrim').background, 'var(--kin-sky-2)')
  assert.equal(rule('.kin-sky-stars').opacity, '0')
  assert.match(rule('.kin[data-mode="dark"]:not([data-wallpaper]) > .kin-sky .kin-sky-stars').animation, /kin-twinkle/)
  assert.equal(rule('.kin[data-mode="light"] .kin-rt-pre').background, 'rgb(0 0 0 / .06)')
  // Local mode selectors (0,3,0) outrank the host selector (0,2,1).
  for (const [, target] of css.matchAll(/body\[data-ds-dark-theme\]\s+(\.[\w-]+)/g)) {
    const host = rule('body[data-ds-dark-theme] ' + target)
    for (const mode of ['light', 'dark']) {
      const local = rule('.kin[data-mode="' + mode + '"] ' + target)
      for (const key of Object.keys(host)) assert.ok(key in local, target + ' ' + mode + ' ' + key)
    }
  }
})

test('appearance cache rejects malformed or out-of-range values and preserves raw custom colors', t => {
  const f = fixture(t)
  const key = 'kin:appearance:v1'
  const valid = { ...defaults, preset: 'custom', colorMode: 'dark', defaultSection: 'swarm',
    customColors: { accent: '#00ff00', secondary: '#ffff00', sky: '#ABCDeF' },
    wallpaper: { version: 'v2', mime: 'image/png' } }
  ui.writeCachedAppearance(valid)
  assert.deepEqual(JSON.parse(f.storage.get(key)), valid)
  assert.deepEqual(ui.readCachedAppearance(), valid)
  for (const patch of ['{', { preset: 'unknown' }, { customColors: null }, { colorMode: 'auto' },
    { surface: 'invalid' }, { defaultSection: 'other' }, { wallpaper: { version: '1', mime: 'image/svg+xml' } },
    { customColors: { ...valid.customColors, accent: '#123' } },
    ...[{ blur: -1 }, { blur: 25 }, { scrim: 14 }, { scrim: 86 }, { position: 'outside' }]
      .map(delta => ({ wallpaperDisplay: { ...defaults.wallpaperDisplay, ...delta } }))]) {
    f.storage.set(key, typeof patch === 'string' ? patch : JSON.stringify({ ...valid, ...patch }))
    assert.deepEqual(ui.readCachedAppearance(), defaults)
  }
  localStorage.getItem = () => { throw Error('unavailable') }
  assert.deepEqual(ui.readCachedAppearance(), defaults)
  const body = document.body
  for (const dark of [false, true]) {
    for (const mode of ['light', 'dark', 'system']) {
      assert.equal(ui.resolveColorMode(mode, dark), mode === 'system' ? dark ? 'dark' : 'light' : mode)
    }
  }
  assert.equal(document.body, body)
})

test('Sky swaps all native layers only after decode and falls back on failure', async t => {
  const f = fixture(t)
  const props = { warmth: .5, wallpaperDisplay: { blur: 8, scrim: 65, position: 'top' } }
  const native = () => {
    assert.equal(classes(f.tree, 'kin-wallpaper').length, 0)
    assert.equal(classes(f.tree, 'kin-wallpaper-scrim').length, 0)
    assert.equal(hosts(f.tree, n => n.props['data-glow']).length, 4)
    for (const layer of ['stars', 'clouds', 'grain']) cls(f.tree, 'kin-sky-' + layer)
  }
  await f.mount(ui.Sky, props)
  native()
  const decode = Promise.withResolvers()
  Image.prototype.decode = () => decode.promise
  props.wallpaperUrl = 'fixture.png'
  await f.render()
  native()
  decode.resolve()
  await f.flush()
  assert.deepEqual(hosts(f.tree, () => true).map(n => n.props.className), ['kin-wallpaper', 'kin-wallpaper-scrim'])
  assert.equal(cls(f.tree, 'kin-wallpaper').props.style.backgroundImage, 'url("fixture.png")')
  assert.equal(cls(f.tree, 'kin-wallpaper-scrim').props.style.opacity, .65)
  Image.prototype.decode = async () => { throw Error('decode failed') }
  props.wallpaperUrl = 'invalid.png'
  await f.render()
  native()
})

test('six preset cards and mode, material and home changes commit together', async t => {
  const f = fixture(t, { [appearance]: ({ body }) => ({ ...defaults, ...body }) })
  const saved = []
  await f.mount(ui.AppearanceSettings, { onSaved: x => saved.push(x) })
  assert.deepEqual(ui.THEME_PRESETS.map(p => p.id), presets)
  assert.deepEqual(tags(cls(f.tree, 'kin-presets'), 'button').map(text), ui.THEME_PRESETS.map(p => p.name))
  for (const title of ['静谧冰川', '深色', '轻磨砂', '蜂群']) {
    await f.click(title)
    assert.equal(btn(f.tree, title).props['aria-pressed'], true)
  }
  assert.equal(cls(f.tree, 'kin-mini').props['data-mode'], 'dark')
  assert.equal(f.requests(appearance, 'POST').length, 0)
  await f.click('保存')
  const patch = { preset: 'glacier', colorMode: 'dark', surface: 'frosted', defaultSection: 'swarm' }
  assert.deepEqual(f.post(appearance), patch)
  assert.deepEqual(saved, [{ ...defaults, ...patch }])
  assert.deepEqual(ui.readCachedAppearance(), saved[0])
})

test('restoring appearance defaults previews first and explicitly clears custom colors on save', async t => {
  const value = { ...defaults, preset: 'custom', customColors: { accent: '#afe234', secondary: '#4f614d', sky: '#ffeefa' } }
  const f = fixture(t, { [appearance]: defaults })
  await f.mount(ui.AppearanceSettings, { value })
  await f.click('恢复默认')
  assert.equal(f.requests(appearance, 'POST').length, 0)
  await f.click('保存')
  const { wallpaper, ...rest } = defaults
  assert.deepEqual(f.post(appearance), { ...rest, customColors: null })
  assert.deepEqual(ui.readCachedAppearance(), defaults)
})

test('color dragging previews without writes, raw wallpaper upload and clear preserve the draft', async t => {
  const upload = appearance + '/wallpaper'
  const preview = []
  const f = fixture(t, {
    [upload]: { ...defaults, wallpaper: { mime: 'image/png', version: '2' } },
    [upload + '/clear']: defaults, [appearance]: ({ body }) => ({ ...defaults, ...body }),
  })
  await f.mount(ui.AppearanceSettings, { value: defaults, onPreview: x => preview.push(x) })
  for (const hex of ['#ffffff', '#000000', '#00ff00', '#ffff00']) {
    await f.change(label(f.tree, '主色'), hex)
    assert.equal(preview.at(-1).customColors.accent, hex)
  }
  assert.equal(f.calls.length, 0)
  assert.equal(f.storage.size, 0)
  const file = new File(['fixture'], 'sample.png', { type: 'image/png' })
  await f.change(one(tags(f.tree, 'input').filter(n => n.props.type === 'file'), 'upload'), { files: [file] })
  const request = one(f.requests(upload, 'POST'), upload)
  assert.equal(request.init.body, file)
  assert.equal(new Headers(request.init.headers).get('content-type'), file.type)
  cls(f.tree, 'kin-wallpaper')
  await f.click('移除壁纸')
  assert.deepEqual(f.post(upload + '/clear'), {})
  assert.equal(classes(f.tree, 'kin-wallpaper').length, 0)
  assert.equal(f.requests(appearance).length, 0)
  assert.equal(preview.at(-1).customColors.accent, '#ffff00')
  await f.click('保存')
  assert.equal(f.post(appearance).customColors.accent, '#ffff00')
  assert.equal(preview.at(-1), null)
})

test('native pick, cancel and directory fallback with Escape restoring trigger focus', async t => {
  const f = fixture(t, { [pick]: { mode: 'native', path: project },
    'api/kin/fs/list': { current: '/fixture', home: '/fixture', shortcuts: [],
      entries: [{ name: 'projects', path: '/fixture/projects', kind: 'directory' }] } })
  const changes = []
  const props = { kind: 'directory', value: '', onChange(value) { props.value = value; changes.push(value) } }
  await f.mount(ui.PathPicker, props)
  await f.click('选择文件夹')
  assert.deepEqual(f.post(pick), { kind: 'directory', purpose: 'browse-dir' })
  assert.equal(tag(f.tree, 'input').props.value, project)
  f.routes[pick] = { mode: 'native', cancelled: true }
  await f.click('选择文件夹')
  assert.equal(tag(f.tree, 'input').props.value, project)
  f.routes[pick] = { mode: 'browse', unsupported: true }
  const trigger = btn(f.tree, '选择文件夹').hostObj
  await f.click('选择文件夹')
  const dialog = tag(f.tree, 'dialog')
  assert.ok(dialog.hostObj.open)
  btn(dialog, '文件夹 · projects')
  dialog.hostObj.focus()
  await f.key(dialog, 'Escape')
  assert.equal(tags(f.tree, 'dialog').length, 0)
  assert.equal(document.activeElement, trigger)
  assert.deepEqual(changes, [project])
})
test('CLI selector keeps short names, toggles the full path and reveals the selection', async t => {
  const f = fixture(t)
  const props = { inputMode: 'select', kind: 'file', value: '',
    detectedOptions: [{ label: 'CLI · ' + binary, path: binary, isDefault: true }],
    onChange(value) { props.value = value } }
  await f.mount(ui.PathPicker, props)
  const select = label(f.tree, '可执行文件')
  const option = one(tags(select, 'option').filter(n => n.props.value === binary), 'candidate')
  assert.match(text(option), /codex/)
  assert.ok(text(option).length < binary.length)
  await f.change(select, binary)
  await f.render()
  assert.equal(tag(f.tree, 'select').props.value, binary)
  assert.ok(!text(f.tree).includes(binary))
  await f.click('显示完整路径')
  assert.ok(text(f.tree).includes(binary))
  await f.click('收起完整路径')
  assert.ok(!text(f.tree).includes(binary))
  await f.click('在 Finder 中显示')
  assert.deepEqual(f.post('api/kin/fs/reveal'), { path: binary })
})

const expert = { id: 'neon', enabled: true, backend: 'codex-cli', model: 'legacy-model', approvalMode: 'auto',
  binaryPath: binary, reasoningEffort: 'high', strengths: '', weaknesses: '', notes: '' }
const swarm = {
  swarmEnabled: true, enableGitWorktrees: true, maxWorktreesPerWork: 2, externalWorkRoot: project,
  applyToCreation: false, maxGlobalSlots: 3, maxSlotsPerWork: 2, workTotalBudgetSec: 900,
  maxBackendLaunchesPerWork: 8, roomRelayLimit: 3, maxRelayDepth: 2, orchestrationPrinciple: '',
  backendSlots: { 'codex-cli': 1, 'agy-cli': 1, 'claude-cli': 1, 'kin-ephemeral': 1, 'dsh-route': 1 },
  masterRoute: [], specialists: [expert],
}
const directory = { models: {
  'codex-cli': [{ id: 'fresh-model', efforts: ['low', 'high'] }],
  'agy-cli': [{ id: 'variant', embeddedEffort: true }],
  'dsh-route': [{ id: 'kin/chat' }],
  'claude-cli': [{ id: 'limited', efforts: ['low'] }],
} }
const fail = (status = 503) => Response.json({ error: 'fixture-offline' }, { status })
test('OrchestratorSettings saves all four commander permissions and reads back the new version', async t => {
  let saved = { ...swarm, configVersion: 1 }
  const f = fixture(t, { [config]: ({ method, body }) => {
    if (method === 'GET') return saved
    const receipt = { ...body, configVersion: saved.configVersion + 1 }
    // Only the post-save GET sees a newer version than the receipt.
    saved = { ...receipt, configVersion: receipt.configVersion + 1 }
    return receipt
  }, [models]: directory })
  await f.mount(ui.OrchestratorSettings)
  assert.match(text(f.tree), /总指挥 Kin 专属权限/)
  const fields = [
    ['全盘寻文件与沙箱投喂', 'kinHostReadAccess', 'off', 'full-home'],
    ['微信工作上下文协作', 'wechatBrokerMode', 'strict', 'brokered'],
    ['Kin 代理审批', 'kinApprovalPolicy', 'off', 'safe-auto'],
  ]
  for (const [name, , initial, next] of fields) {
    const select = label(f.tree, name)
    assert.equal(select.props.value, initial)
    assert.ok(tags(select, 'option').some(option => option.props.value === next))
    await f.change(select, next)
  }
  const recall = () => label(f.tree, '总指挥主记忆回想')
  assert.equal(recall().props['aria-checked'], false)
  await f.click(recall())
  const reads = f.requests(config, 'GET').length
  await f.fire(tag(f.tree, 'form'), 'onSubmit')
  const payload = f.post(config)
  assert.equal(f.requests(config, 'GET').length, reads + 1)
  assert.deepEqual(f.requests(config).slice(-2).map(c => c.method), ['POST', 'GET'])
  assert.equal(payload.expectedConfigVersion, 1)
  assert.equal(payload.kinMasterMemoryRecall, true)
  assert.match(text(f.tree), /蜂群配置已保存/)
  assert.equal(recall().props['aria-checked'], true)
  for (const [name, key, , next] of fields) {
    assert.equal(payload[key], next)
    assert.equal(label(f.tree, name).props.value, next)
  }
  await f.click(recall())
  await f.fire(tag(f.tree, 'form'), 'onSubmit')
  assert.deepEqual(f.requests(config, 'POST').map(c => c.body.expectedConfigVersion), [1, 3])
})

test('a save receipt missing an enabled commander permission retains the draft', async t => {
  const f = fixture(t, { [config]: swarm, [models]: directory })
  await f.mount(ui.OrchestratorSettings)
  await f.change(label(f.tree, 'Kin 代理审批'), 'safe-auto')
  await f.fire(tag(f.tree, 'form'), 'onSubmit')
  assert.match(text(cls(f.tree, 'kin-error')), /保存回执/)
  assert.equal(label(f.tree, 'Kin 代理审批').props.value, 'safe-auto')
  assert.match(text(f.tree), /有未保存的更改/)
})

test('standalone expert form survives failed passive GET, refresh preserves custom model and #37d summary', async t => {
  const f = fixture(t, { [config]: swarm, [models]: () => fail(), [models + '/refresh']: directory })
  await f.mount(ui.OrchestratorSettings)
  assert.equal(f.requests(models, 'GET').length, 1)
  assert.equal(f.requests(models + '/refresh').length, 0)
  assert.match(text(f.tree), /仍可手动填写模型/)
  assert.equal(label(f.tree, '自定义模型').props.value, expert.model)
  const main = cls(f.tree, 'kin-specialist-main')
  assert.deepEqual(tags(main, 'select').map(n => n.props['aria-label']), ['模型', '推理强度', '权限审批'])
  assert.equal(rule('.kin-specialist-main')['grid-template-columns'].match(/minmax\(/g).length, 3)
  assert.equal(tags(main, 'details').length, 0)
  assert.equal(tags(cls(f.tree, 'kin-specialist'), 'summary').map(text)[0], 'codex-cli · legacy-model · Auto（工作区自动编辑）')
  await f.click('刷新上游模型')
  assert.deepEqual(f.post(models + '/refresh'), {})
  assert.match(text(label(f.tree, '模型')), /fresh-model/)
  assert.equal(label(f.tree, '自定义模型').props.value, expert.model)
  await f.change(label(f.tree, '权限审批'), 'human-approve')
  assert.equal(btn(f.tree, '测试连通').props.disabled, false)
  assert.equal(tags(cls(f.tree, 'kin-specialist'), 'summary').map(text)[0], 'codex-cli · legacy-model · 人工审批（每次需确认）')
  await f.click('添加专家')
  const cards = classes(f.tree, 'kin-specialist')
  assert.equal(cards.length, 2)
  assert.equal(label(cards[1], '权限审批').props.value, 'auto')
})
for (const backend of ['claude-cli', 'agy-cli', 'dsh-route']) test('switch clears stale executable and effort · ' + backend, async t => {
  const f = fixture(t, { [config]: ({ body }) => body ?? swarm, [models]: directory })
  await f.mount(ui.OrchestratorSettings)
  assert.equal(label(f.tree, '可执行文件').props.value, binary)
  assert.equal(label(f.tree, '推理强度').props.value, 'high')
  await f.change(label(f.tree, '运行后端'), backend)
  assert.equal(label(f.tree, '模型').props.value, directory.models[backend][0].id)
  if (backend === 'claude-cli') {
    assert.equal(label(f.tree, '推理强度').props.value, '')
    assert.equal(label(f.tree, '可执行文件').props.value, '')
  } else {
    assert.equal(hosts(f.tree, n => n.props['aria-label']?.includes('推理强度')).length, 0)
    assert.ok(text(f.tree).includes(backend === 'agy-cli' ? '由模型变体决定' : '跟随 Kin 通道设置'))
  }
  await f.fire(tag(f.tree, 'form'), 'onSubmit')
  const [saved] = f.post(config).specialists
  assert.equal(saved.backend, backend)
  assert.equal(saved.binaryPath, undefined)
  assert.equal(saved.reasoningEffort, undefined)
})

const workspace = 'api/kin/explore/workspace'
async function settings(t) {
  let access = { enabled: true, allowWrite: false, roots: [] }
  const f = fixture(t, {
    [config]: swarm, [models]: directory, [pick]: { mode: 'native', path: project },
    [workspace]: ({ body }) => (access = { ...access, ...body }),
    'api/kin/settings': { persona: 'Fixture', features: {}, models: {
      lanes: { chat: { routes: [] }, task: { routes: [] } }, catalog: [] } },
    'api/kin/permission': { offered: [], current: null },
  })
  await f.mount(ui.Settings, { tabRequest: { tab: 'models', id: 1 }, appearance: defaults })
  return f
}
test('five settings tabs retain unsaved expert changes across appearance navigation', async t => {
  const f = await settings(t)
  const tabs = label(f.tree, '设置分类')
  assert.equal(tags(tabs, 'button').length, 5)
  assert.equal(tabs.props.style['--kin-tab-count'], 5)
  assert.match(rule('.kin-tabs')['grid-template-columns'], /repeat\(var\(--kin-tab-count/)
  await f.change(label(f.tree, '自定义模型'), 'draft-model')
  await f.click('外观')
  cls(f.tree, 'kin-appearance')
  assert.equal(classes(f.tree, 'kin-specialist').length, 0)
  await f.click('模型与权限')
  assert.equal(label(f.tree, '自定义模型').props.value, 'draft-model')
  assert.match(text(f.tree), /有未保存的更改/)
  assert.equal(f.requests(config, 'POST').length, 0)
})
test('workspace shows empty card, adds and removes folders, updates permission copy in both directions', async t => {
  const f = await settings(t)
  assert.match(text(f.tree), /后台桌面与文件权限.*还没有添加文件夹/)
  await f.click('+ 添加文件夹')
  assert.deepEqual(f.post(workspace), { roots: [project] })
  const write = '允许后台编辑与新增文件'
  for (const enabled of [true, false]) {
    await f.click(label(f.tree, write))
    assert.equal(label(f.tree, write).props['aria-checked'], enabled)
    const access = enabled ? write : '仅只读浏览'
    assert.ok(text(f.tree).includes('白名单目录权限 · ' + access))
    assert.ok(text(f.tree).includes(project + access))
  }
  await f.click(label(f.tree, '移除 ' + project))
  assert.match(text(f.tree), /还没有添加文件夹/)
  assert.deepEqual(f.requests(workspace, 'POST').map(c => c.body),
    [{ roots: [project] }, { allowWrite: true }, { allowWrite: false }, { roots: [] }])
})
test('Feishu domain presets follow custom input and local ASR detects tools only on demand', async t => {
  const f = fixture(t, { 'api/kin/channels': { wechat: null, feishu: null, voice: null } })
  await f.mount(ui.Channels)
  const platform = () => label(f.tree, '飞书平台')
  const address = () => label(f.tree, '地址')
  for (const domain of ['https://open.feishu.cn', 'https://open.larksuite.com', '']) {
    await f.change(platform(), domain)
    assert.equal(address().props.value, domain)
  }
  await f.change(address(), 'https://example.invalid')
  assert.equal(platform().props.value, '')
  await f.change(address(), 'https://open.feishu.cn')
  assert.equal(platform().props.value, 'https://open.feishu.cn')
  assert.equal(f.requests(tools).length, 0)
  await f.click('配置本机听写（ASR）')
  assert.equal(f.requests(tools, 'GET').length, 1)
  btn(f.tree, '保存本机听写')
})
test('archive mount requests only configuration and status', async t => {
  const f = fixture(t, {
    'api/kin/wechat-archive/config': { config: { enabled: false, adapter: 'wx4_dir', dbDir: '', mediaDir: '',
      pollMinutes: 10, eventizeMinutes: 30, backfillDays: 7, multimodal: { imageDailyLimit: 0 } } },
    'api/kin/wechat-archive/status': { status: { enabled: false } },
  })
  await f.mount(ui.WeChatArchive)
  label(f.tree, '数据库目录')
  label(f.tree, '媒体目录')
  assert.deepEqual(f.calls.map(c => c.method + ' ' + c.url).sort(),
    ['GET api/kin/wechat-archive/config', 'GET api/kin/wechat-archive/status'])
})


const task = { id: 'w1', label: '示例任务', folder: project, state: 'running', generation: 2,
  started: '2026-01-01T10:00:00Z', swarm: true, allowedSpecialists: ['neon', 'astra'] }
const team = { ...swarm, specialists: [
  expert, { ...expert, id: 'astra', approvalMode: 'human-approve' },
  { id: 'local', enabled: true, backend: 'kin-ephemeral', model: 'kin/task', approvalMode: 'auto' },
] }
const launch = work + '/launch'
const tell = work + '/tell'
const answer = work + '/answer'
const room = work + '/room'
function page(items, total = items.length) {
  return { work: items, total, hasMore: total > items.length, summary: {
    total, running: items.filter(i => i.state === 'running').length,
    waiting: items.filter(i => i.pendingApproval).length, issue: 0, attention: items.filter(i => i.pendingApproval).length,
  } }
}
async function studio(t, item = task, messages = [], selected = true) {
  const f = fixture(t, {
    [config]: team, [work]: () => page([item]), [tell]: { ok: true, sent: true },
    [room]: ({ params }) => ({ workId: params.get('id'), generation: item.generation, messages }),
    [pick]: { mode: 'native', path: project, isGitRepo: true },
    [launch]: { work: { ...task, id: 'created', label: '新任务' } },
  })
  await f.mount(ui.SwarmStudio, selected ? { initialWorkId: item.id } : {})
  return f
}

test('server filters and hasMore pagination preserve the unfiltered work cache', async t => {
  const cached = page([{ ...task, id: 'cached' }])
  const rows = Array.from({ length: 31 }, (_, i) => ({ ...task, id: 'issue-' + i, state: 'failed' }))
  const f = fixture(t, {
    [config]: team, [work]: ({ params }) => {
      if (!params.size) return cached
      if (params.get('state') === 'attention') {
        const start = Number(params.get('offset'))
        return page(rows.slice(start, start + Number(params.get('limit'))), rows.length - start)
      }
      return page([])
    },
  })
  const snapshots = []
  function Probe() {
    snapshots.push(ui.useApi(work).data)
    return null
  }
  await f.mount(Probe)
  assert.deepEqual(snapshots.at(-1), cached)
  await f.mount(ui.SwarmStudio)
  const filters = label(f.tree, '筛选任务')
  assert.deepEqual(tags(filters, 'button').map(text), ['全部', '进行中', '待处理', '已完成'])
  for (const [title, state] of [['全部', 'all'], ['进行中', 'running'], ['待处理', 'attention'], ['已完成', 'done']]) {
    await f.click(btn(filters, title))
    assert.equal(btn(filters, title).props['aria-pressed'], true)
    const query = f.requests(work, 'GET').at(-1).params
    assert.deepEqual(Object.fromEntries(query), { scope: 'all', state, limit: '30', offset: '0' })
    if (state === 'attention') {
      assert.equal(classes(f.tree, 'ks-task').length, 30)
      await f.click('加载更多')
      const more = f.requests(work, 'GET').at(-1).params
      assert.equal(more.get('state'), 'attention')
      assert.equal(Number(more.get('offset')) + Number(more.get('limit')), 60)
      assert.equal(classes(f.tree, 'ks-task').length, 31)
      assert.doesNotMatch(text(f.tree), /加载更多/)
    }
  }
  assert.equal(f.calls.filter(c => c.url === work).length, 1)
  snapshots.length = 0
  await f.mount(Probe)
  assert.deepEqual(snapshots[0], cached)
})

const startButton = f => cls(cls(f.tree, 'ks-start'), 'ks-primary')
async function chooseLocal(f) {
  const members = one(tags(cls(f.tree, 'ks-launch'), 'button').filter(n => n.props['aria-haspopup'] === 'dialog'), 'members')
  await f.click(members)
  const dialog = label(f.tree, '参与专家')
  assert.match(text(dialog), /跟随全局设置.*Neon.*legacy-model · high.*Astra · 人工审批/)
  const options = classes(dialog, 'ks-member')
  assert.equal(options.length, 3)
  for (const option of options.slice(0, 2)) await f.change(tag(option, 'input'), { checked: false })
  assert.match(text(dialog), /本次使用 1 位专家.*不支持自动独立终审/)
  await f.click('完成')
  assert.match(text(f.tree), /仅使用本地临时执行器，不支持自动独立终审/)
}
test('project launch retains partial member choice and draft across tasks, retries with the same requestId', async t => {
  const f = await studio(t, task, [], false)
  const desc = '生成样例报告'
  assert.equal(startButton(f).props.disabled, true)
  await f.change(label(f.tree, '任务描述'), desc)
  await f.change(label(f.tree, '短标题'), '样例')
  await f.click('选择项目')
  assert.deepEqual(f.post(pick), { kind: 'directory', purpose: 'project-folder' })
  assert.equal(btn(f.tree, '临时沙箱').props['aria-pressed'], false)
  await chooseLocal(f)
  await f.click(cls(f.tree, 'ks-task'))
  assert.equal(cls(f.tree, 'ks-launch').props.hidden, true)
  cls(f.tree, 'ks-room')
  await f.click('＋ 新建任务')
  assert.equal(cls(f.tree, 'ks-launch').props.hidden, false)
  assert.equal(label(f.tree, '任务描述').props.value, desc)
  assert.equal(label(f.tree, '短标题').props.value, '样例')
  assert.match(text(f.tree), /本次使用 1 位专家/)
  f.routes[launch] = () => fail()
  await f.click(startButton(f))
  const first = f.post(launch)
  assert.ok(typeof first.requestId === 'string' && first.requestId.trim())
  assert.equal(first.task, desc)
  assert.equal(first.folder, project)
  assert.deepEqual(first.allowedSpecialists, ['local'])
  assert.equal(label(f.tree, '任务描述').props.value, desc)
  f.routes[launch] = { work: { ...task, id: 'created', label: '新任务' } }
  await f.click(startButton(f))
  assert.deepEqual(f.requests(launch, 'POST').map(c => c.body), [first, first])
  assert.match(text(cls(f.tree, 'ks-head')), /新任务/)
  assert.equal(label(f.tree, '任务描述').props.value, '')
})
test('scratch launch explicitly isolates WeChat searches and omits external members and worktrees', async t => {
  const f = await studio(t, task, [], false)
  await f.change(label(f.tree, '任务描述'), '整理样例')
  await f.click('选择项目')
  await f.click(label(f.tree, '高级选项'))
  const checkbox = () => tag(tag(cls(f.tree, 'ks-advanced'), 'label'), 'input')
  assert.equal(checkbox().props.checked, true)
  await f.change(label(f.tree, '微信检索'), '样例关键词')
  assert.match(text(f.tree), /隐私隔离模式：仅本地可撤回执行器，停用外部 CLI 与 Worktree/)
  assert.ok(checkbox().props.disabled && !checkbox().props.checked)
  assert.equal(hosts(f.tree, n => n.props['aria-haspopup'] === 'dialog').length, 0)
  await f.click('临时沙箱')
  assert.equal(btn(f.tree, '临时沙箱').props['aria-pressed'], true)
  await f.key(label(f.tree, '任务描述'), 'Enter', { metaKey: true })
  const payload = f.post(launch)
  assert.equal(payload.scratch, true)
  assert.equal(payload.folder, undefined)
  assert.equal(payload.wechatQuery, '样例关键词')
  assert.equal(payload.enableWorktrees, false)
  assert.equal(payload.allowedSpecialists, undefined)
  assert.ok(payload.requestId)
})

test('brokered WeChat keeps selected CLI specialists and Worktree unless a Kin reference is present', async t => {
  const f = fixture(t, {
    [config]: { ...team, wechatBrokerMode: 'brokered' }, [work]: page([]),
    [pick]: { mode: 'native', path: project, isGitRepo: true }, [launch]: () => fail(),
  })
  await f.mount(ui.SwarmStudio)
  await f.change(label(f.tree, '任务描述'), '整理样例')
  await f.click('选择项目')
  await f.click(label(f.tree, '高级选项'))
  const checkbox = () => tag(tag(cls(f.tree, 'ks-advanced'), 'label'), 'input')
  const roster = () => cls(f.tree, 'ks-roster')
  await f.click(one(tags(roster(), 'button').filter(n => n.props['aria-haspopup'] === 'dialog'), 'members'))
  await f.change(tag(classes(label(f.tree, '参与专家'), 'ks-member')[2], 'input'), { checked: false })
  await f.click('完成')
  await f.change(label(f.tree, '微信检索'), ' 样例关键词 ')
  assert.match(text(roster()), /Neon.*Astra/)
  assert.match(text(f.tree), /总指挥 Kin 将在过程中只读查阅微信工作上下文/)
  assert.doesNotMatch(text(f.tree), /隐私隔离模式/)
  assert.ok(!checkbox().props.disabled && checkbox().props.checked)
  // A failed launch keeps the same draft available for the isolated retry.
  await f.click(startButton(f))
  const payload = f.post(launch)
  assert.deepEqual(payload.allowedSpecialists, ['neon', 'astra'])
  assert.equal(payload.enableWorktrees, true)
  assert.equal(payload.wechatQuery, '样例关键词')
  await f.change(label(f.tree, '短标题'), '样例 @kin-ref:sample_1')
  assert.match(text(f.tree), /隐私隔离模式/)
  assert.doesNotMatch(text(f.tree), /总指挥 Kin 将在过程中/)
  assert.equal(tags(roster(), 'button').length, 0)
  assert.ok(checkbox().props.disabled && !checkbox().props.checked)
  await f.click(startButton(f))
  const isolated = f.requests(launch, 'POST').at(-1).body
  assert.equal(isolated.allowedSpecialists, undefined)
  assert.equal(isolated.enableWorktrees, false)
})

test('room shows staged read-only inputs and an escalated approval with its action and reason', async t => {
  const item = { ...task, stagedInputs: [
    { name: 'sample.csv', bytes: 2048, note: '汇总数据' }, { name: 'guide.txt', bytes: 64 },
  ] }
  const f = await studio(t, item, [{
    seq: 1, generation: 2, runId: 'r', specialistId: 'kin-approver', kind: 'status', message: '审批记录',
    approval: { reviewer: 'kin-approver', decision: 'escalate', targetSpecialistId: 'neon', action: '发布', reason: '需要本人确认' },
  }])
  assert.match(text(cls(cls(f.tree, 'ks-head'), 'ks-cut')), /第 2 轮 · 已投喂 2 份资料/)
  assert.equal(text(cls(f.tree, 'ks-action')), 'Kin已转交人工确认 Neon（发布）需要本人确认')
  await f.click(label(f.tree, '任务详情与刷新'))
  const details = label(f.tree, '任务详情')
  assert.match(text(details), /已投喂只读材料 · 2 个/)
  assert.deepEqual(tags(details, 'li').map(text), ['sample.csv 2 KB · 汇总数据', 'guide.txt 64 B'])
})

test('only current activeRuns show independent review, then actual gate verdicts replace it', async t => {
  const run = { generation: 2, specialistId: 'neon', runId: 'run-1', role: 'audit',
    auditMode: 'independent-session', startedAt: task.started }
  const item = { ...task, activeRuns: [{ ...run, generation: 1, specialistId: 'astra' }, run] }
  const f = await studio(t, item)
  const feed = () => cls(f.tree, 'ks-feed')
  assert.match(text(feed()), /Neon 正在独立会话复核使用全新只读会话，不沿用刚才的工作上下文/)
  assert.doesNotMatch(text(feed()), /Astra|复核通过|需要修改/)
  Object.assign(item, { activeRuns: [], state: 'done', result: '样例报告已生成' })
  for (const [gateVerdict, title] of [['passed', '复核通过'], ['needs_revision', '需要修改'], ['failed', '复核未完成']]) {
    item.gateVerdict = gateVerdict
    await f.poll()
    assert.equal(text(cls(feed(), 'ks-action')), title)
    assert.match(text(feed()), /样例报告已生成/)
    assert.doesNotMatch(text(feed()), /正在独立会话复核|全新只读会话/)
  }
})

test('room combines speakers, folds status, links relay and renders structured approvals through outages', async t => {
  const message = (seq, body, patch = {}) => ({ seq, message: body, kind: 'speech', generation: 2, runId: 'r',
    specialistId: 'neon', chain: [], artifact_ids: [], timestamp: new Date(Date.UTC(2026, 0, 1, 10, 0, seq)).toISOString(), ...patch })
  const messages = [
    message(1, '原始样例'), message(2, '第二段'),
    message(3, '记录甲', { kind: 'status' }), message(4, '记录乙', { kind: 'status' }),
    message(5, '转述样例', { kind: 'relay', specialistId: 'astra', target: 'neon', source_seq: 1, chain: ['astra', 'neon'] }),
    message(6, '原始事件', { kind: 'status', specialistId: 'kin-approver',
      approval: { reviewer: 'kin-approver', decision: 'allow', targetSpecialistId: 'neon', reason: '范围符合要求' } }),
  ]
  const f = await studio(t, task, messages)
  const feed = cls(f.tree, 'ks-feed')
  const articles = tags(feed, 'article')
  assert.deepEqual(articles.map(n => classes(n, 'ks-avatar').length), [1, 0, 1])
  assert.equal(articles[1].props['data-combined'], true)
  assert.equal(text(tag(feed, 'summary')), '执行记录 · 2 条')
  assert.deepEqual(tags(cls(feed, 'ks-log'), 'p').map(text), ['Neon · 记录甲', 'Neon · 记录乙'])
  const quote = cls(feed, 'ks-quote')
  assert.equal(text(quote), 'Astra → Neon · 原始样例')
  const original = articles[0].hostObj
  original.classList = new Set()
  original.classList.remove = original.classList.delete
  let scrolled = false
  original.scrollIntoView = () => { scrolled = true }
  cls(feed, 'ks-reading').hostObj.querySelector = selector => selector === '[data-seq="1"]' ? original : null
  await f.click(quote)
  assert.ok(scrolled && original.classList.has('ks-highlight'))
  assert.equal(text(cls(feed, 'ks-action')), 'Kin已允许 Neon范围符合要求')
  const previous = text(feed)
  f.routes[room] = () => { throw new TypeError('offline') }
  await f.poll()
  btn(f.tree, '刷新中断，重试刷新')
  assert.equal(text(cls(f.tree, 'ks-feed')), previous)
  f.routes[room] = { workId: task.id, generation: 2, messages: [...messages, message(7, '恢复连接')] }
  await f.click('刷新中断，重试刷新')
  assert.match(text(cls(f.tree, 'ks-feed')), /恢复连接/)
})

test('approval stays above composer, retains question on failure and enters once per approvalId', async t => {
  const question = { id: 'approval-a', question: '允许生成样例文件吗？', detail: '仅当前项目', askedAt: 1 }
  const item = { ...task, pendingApproval: question }
  const f = await studio(t, item)
  const card = () => cls(f.tree, 'ks-approval')
  const layout = hosts(cls(f.tree, 'ks-room'), n => ['ks-feed', 'ks-approval', 'ks-composer'].some(c => has(n, c)))
  assert.deepEqual(layout.map(n => n.props.className), ['ks-feed', 'ks-approval', 'ks-composer'])
  assert.equal(card().props.role, 'alert')
  btn(card(), '拒绝')
  btn(card(), '允许这一次')
  assert.equal(document.animations.length, 1)
  assert.equal(document.animations[0].target, card().hostObj)
  assert.equal(document.animations[0].options.duration, 160)
  await f.poll()
  await f.click('＋ 新建任务')
  await f.click(cls(f.tree, 'ks-task'))
  assert.equal(document.animations.length, 1)
  const pending = Promise.withResolvers()
  f.routes[answer] = () => pending.promise
  const sending = f.click('允许这一次')
  await f.flush()
  assert.equal(btn(card(), '处理中…').props.disabled, true)
  assert.equal(btn(card(), '拒绝').props.disabled, true)
  pending.resolve(fail())
  await sending
  assert.match(text(card()), /允许生成样例文件吗？查看完整审批内容仅当前项目确认失败，可重试/)
  const expected = { id: task.id, expectedGeneration: 2, approvalId: question.id, allow: true }
  assert.deepEqual(f.post(answer), expected)
  f.routes[answer] = ({ body }) => { item.pendingApproval = null; return { ok: true, answered: true, allow: body.allow } }
  await f.click('允许这一次')
  assert.equal(text(cls(f.tree, 'ks-receipt')), '已允许这一次')
  assert.equal(document.animations.length, 1)
  item.pendingApproval = { ...question, id: 'approval-b' }
  await f.poll()
  assert.equal(document.animations.length, 2)
  await f.click('拒绝')
  assert.deepEqual(f.requests(answer, 'POST').map(c => c.body), [expected, expected, { ...expected, approvalId: 'approval-b', allow: false }])
  assert.equal(text(cls(f.tree, 'ks-receipt')), '已拒绝')
})

const prompts = [
  ['running', undefined, '将结束当前轮次，并按新要求重新安排任务。', '开始下一轮'],
  ['running', 'neon', '将结束当前轮次，由 Neon 先处理这条要求。', '开始下一轮'],
  ['running', 'astra', '将结束当前轮次，并授权 Astra 执行这一次要求。', '授权并发送'],
  ['done', undefined, '将根据这条要求开始新一轮任务。', '开始下一轮'],
  ['done', 'neon', '将开始新一轮任务，由 Neon 先处理这条要求。', '开始下一轮'],
  ['done', 'astra', '将开始新一轮任务，并授权 Astra 执行这一次要求。', '授权并发送'],
]
const composer = f => cls(f.tree, 'ks-composer')
const input = f => label(f.tree, '补充要求')
for (const [state, target, prompt, action] of prompts) {
  test('structured recipient · ' + state + ' · ' + (target ?? 'none') + ' · ' + action, async t => {
    const f = await studio(t, { ...task, state })
    const message = '@neon 仅为正文'
    await f.change(input(f), { value: message, selectionStart: message.length })
    if (target) {
      await f.click(label(composer(f), '选择收件人'))
      const choices = tags(cls(f.tree, 'ks-mentions'), 'button')
      assert.deepEqual(choices.map(n => text(n).split(' ')[0]), ['@Neon', '@Astra'])
      await f.click(choices[target === 'neon' ? 0 : 1])
      assert.equal(text(label(f.tree, '移除收件人')).trim().toLowerCase(), '@' + target)
    }
    assert.equal(text(one(hosts(composer(f), n => n.props.role === 'status'), 'prompt')), prompt)
    assert.equal(text(cls(composer(f), 'ks-primary')), action)
    await f.click(action)
    const sent = f.post(tell)
    assert.ok(sent.requestId)
    assert.deepEqual(sent, { id: task.id, text: message, approveHuman: target === 'astra', ...(target ? { target } : {}), structuredTarget: true,
      expectedGeneration: 2, requestId: sent.requestId })
    assert.equal(input(f).props.value, '')
  })
}
test('keyboard mention, composition, chip removal and conflict preserve the intended body', async t => {
  const f = await studio(t)
  await f.change(input(f), { value: '样例@', selectionStart: 3 })
  assert.equal(input(f).props['aria-controls'], cls(f.tree, 'ks-mentions').props.id)
  await f.key(input(f), 'Enter', { nativeEvent: { isComposing: true } })
  await f.key(input(f), 'Enter', { shiftKey: true })
  assert.equal(input(f).props.value, '样例@')
  await f.key(input(f), 'ArrowDown')
  const active = input(f).props['aria-activedescendant']
  assert.match(text(one(hosts(f.tree, n => n.props.id === active), 'active recipient')), /Astra/)
  await f.key(input(f), 'Enter')
  assert.equal(f.requests(tell).length, 0)
  assert.equal(input(f).props.value, '样例')
  assert.match(text(label(f.tree, '移除收件人')), /Astra/)
  await f.click(label(f.tree, '移除收件人'))
  assert.equal(input(f).props.value, '样例')
  f.routes[tell] = () => fail(409)
  await f.key(input(f), 'Enter')
  assert.equal(f.post(tell).target, undefined)
  assert.match(text(composer(f)), /任务已换轮/)
  assert.equal(input(f).props.value, '样例')
})
test('sensitive task suppresses both mention paths and all authorization copy', async t => {
  const f = await studio(t, { ...task, tainted: 'wechat-sensitive', state: 'done' })
  await f.change(input(f), { value: '样例@', selectionStart: 3 })
  assert.equal(hosts(composer(f), n => n.props['aria-label'] === '选择收件人' || n.props.role === 'listbox').length, 0)
  assert.doesNotMatch(text(composer(f)), /@|授权|审批/)
  await f.click('开始下一轮')
  assert.equal(f.post(tell).target, undefined)
  assert.equal(f.post(tell).structuredTarget, true)
})


test('430px cluster leaves five equal dock cells beside the independent orb', () => {
  const cluster = rule('.kin-nav-cluster')
  const dock = rule('.kin-dock')
  const orb = rule('.kin-orb-trigger')
  assert.equal(cluster.display, 'flex')
  const [, cap, inset] = cluster.width.match(/^min\((\d+)px,\s*calc\(100%\s*-\s*(\d+)px\)\)$/)
  const width = Math.min(Number(cap), 430 - Number(inset))
  assert.equal(width, 406)
  assert.equal(orb.flex, 'none')
  assert.equal(orb.width, '44px')
  assert.equal(orb.height, '44px')
  assert.equal(rule('.kin-orb-trigger .kin-orb').width, '40px')
  assert.equal(cluster.gap, '10px')
  assert.equal(dock.flex, '1 1 auto')
  assert.equal(dock['min-width'], '0')
  assert.equal(dock['box-sizing'], 'border-box')
  assert.equal(dock.display, 'grid')
  assert.match(dock['grid-template-columns'], /^repeat\(5,\s*minmax\(0,\s*1fr\)\)$/)
  const fixed = parseFloat(orb.width) + parseFloat(cluster.gap)
  const dockWidth = Math.min(parseFloat(dock['max-width']), width - fixed)
  assert.equal(dockWidth, 352)
  assert.equal((dockWidth - 2 * parseFloat(dock.padding)) / 5, 68)
  assert.ok(dockWidth + fixed + Number(inset) <= 430)
  assert.equal(rule('.kin-dock-item')['font-size'], '11.5px')
  assert.equal(rule('.kin-work-badge').position, 'absolute')
  assert.match(css, /@container\s*\(max-width:\s*429\.98px\)\s*\{\s*\.kin-orb-trigger\s*\{\s*display:\s*none/)
})

const home = { overview: {}, state: { dimensions: {}, dimension_groups: [], desires: [], concerns: [] },
  liveness: {}, plans: [], heartbeat: {}, chat: { sessionId: 'session' } }
const homeRoutes = {
  'api/kin/home': home, 'api/kin/chat': home.chat, 'api/kin/health': { problems: [] },
  'api/kin/contact': { rules: { enabled: false }, people: {}, alerts: [], deliveries: [], activity: {}, status: {} },
  'api/kin/calendar': { items: [] }, 'api/kin/elsewhere': { turns: [] }, 'api/kin/hear': { hearing: false },
  [appearance]: defaults, [work]: page([]), [config]: team,
}
test('Now uses a lightweight summary and opens the task awaiting approval first', async t => {
  const f = fixture(t, homeRoutes)
  const opened = []
  const items = [task, { ...task, id: 'waiting', pendingApproval: { id: 'p', question: '确认样例？' } }]
  await f.mount(ui.Now, { home, go() {}, workSummary: { items, summary: page(items).summary },
    onOpenSwarm: id => opened.push(id) })
  const summary = cls(f.tree, 'kin-work-summary')
  assert.match(text(summary), /她还在忙 2 件事，有 1 件等你看一下/)
  assert.equal(f.requests(work).length, 0)
  await f.click(summary)
  assert.deepEqual(opened, ['waiting'])
})

function observable(snapshot) {
  const listeners = new Set()
  return {
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    getSnapshot: () => snapshot,
    publish(next) { snapshot = next; for (const fn of listeners) fn() },
  }
}
function chatContext() {
  const binding = { sessionId: 'session', eventSource: observable({ entries: [] }),
    session: observable({ openState: 'open', pendingSubmissions: [] }) }
  const ctx = {
    get() {}, binding, retained: 0, released: 0,
    sessions: { retain() {
      ctx.retained++
      return { ready: Promise.resolve(binding), release() { ctx.released++ } }
    } },
  }
  return ctx
}
const chatBox = f => label(f.tree, '给 KIN 的消息')
test('hidden Chat defers seed and focus, counts unread by committed event and clears on reveal', async t => {
  const ctx = chatContext()
  const f = fixture(t, homeRoutes)
  const unread = []
  const props = { visible: false, mode: 'hidden', warmth: .5, sessionId: 'session',
    seed: { id: 1, text: '合成预填' }, onUnreadChange: n => unread.push(n) }
  const outside = document.activeElement = {}
  await f.mount(ui.createChat(ctx), props)
  assert.equal(document.activeElement, outside)
  assert.equal(chatBox(f).props.value, '')
  const entries = [1, 2].map(seq => ({ type: 'persistent', event: { type: 'assistant/message', seq, time: task.started,
    data: { turn: seq, step: 1, message: { content: [{ type: 'text', text: '段落甲' }, { type: 'text', text: '段落乙' }] } } } }))
  ctx.binding.eventSource.publish({ entries })
  await f.flush()
  assert.equal(unread.at(-1), 2)
  await f.fire(cls(f.tree, 'kin-chat-list'), 'onScroll')
  assert.equal(unread.at(-1), 2)
  assert.equal(document.activeElement, outside)
  Object.assign(props, { visible: true, mode: 'drawer' })
  await f.render()
  assert.equal(unread.at(-1), 0)
  assert.equal(chatBox(f).props.value, props.seed.text)
  assert.equal(document.activeElement, chatBox(f).hostObj)
  props.mode = 'full'
  await f.render()
  assert.equal(chatBox(f).props.value, props.seed.text)
})
test('pending chat keeps the sending status outside its readable code bubble', async t => {
  const ctx = chatContext()
  const f = fixture(t, homeRoutes)
  ctx.binding.session.publish({ openState: 'open', pendingSubmissions: [{ requestId: 'sample',
    time: Date.parse(task.started), text: '样例 `x`\n\n```js\nconst x = 1\n```', attachments: [] }] })
  await f.mount(ui.createChat(ctx), { sessionId: 'session', mode: 'full', visible: true, warmth: .5 })
  const row = one(hosts(f.tree, n => n.props['data-pending'] !== undefined), 'pending message')
  assert.equal(row.props['data-from'], 'me')
  const content = cls(row, 'kin-bubble')
  assert.equal(text(cls(content, 'kin-rt-code')), 'x')
  assert.equal(text(cls(cls(content, 'kin-rt-pre'), 'kin-rt-lang')), 'js')
  assert.doesNotMatch(text(content), /发送中/)
  assert.equal(text(one(hosts(row, n => n.props.role === 'status'), 'sending status')), '发送中…')
})


const section = f => cls(f.tree, 'kin').props['data-section']
const dockButton = (f, id) => one(hosts(f.tree, n => n.props.id === 'kin-dock-' + id), id)
function checkChat(f, mode) {
  const ids = hosts(f.tree, n => n.props.id).map(n => n.props.id)
  assert.equal(new Set(ids).size, ids.length, 'duplicate id in page: ' + ids.join(', '))
  const controls = dockButton(f, 'chat').props['aria-controls']
  assert.equal(controls, 'kin-panel-chat')
  const panel = one(hosts(f.tree, n => n.props.id === controls), controls)
  assert.equal(panel.props['data-mode'], mode)
  assert.equal(panel.hostObj.inert, mode === 'hidden')
  assert.equal(panel.props['aria-hidden'], mode === 'hidden')
  assert.equal(cls(panel, 'kin-chat').props['data-mode'], mode)
  const chat = one(nodes(f.tree, n => n.kind === 'comp' && n.type.name === 'Chat'), 'Chat instance')
  assert.equal(chat.props.visible, mode !== 'hidden')
  assert.equal(classes(f.tree, 'kin-orb-trigger').length, mode === 'full' ? 0 : 1)
  return panel
}
test('Page keeps one Chat and draft from hidden to drawer to full, restores focus on Escape', async t => {
  const ctx = chatContext()
  const f = fixture(t, homeRoutes)
  await f.mount(ui.createPage(ctx))
  assert.equal(section(f), 'now')
  const cluster = cls(f.tree, 'kin-nav-cluster')
  const dock = cls(cluster, 'kin-dock')
  assert.deepEqual(tags(dock, 'button').map(text), ['此刻', '蜂群', '小世界', '聊天', '设置'])
  assert.equal(dock.props.style['--kin-n'], 5)
  const orb = cls(cluster, 'kin-orb-trigger')
  assert.equal(orb.props['aria-haspopup'], 'dialog')
  assert.equal(classes(dock, 'kin-orb-trigger').length, 0)
  const panel = checkChat(f, 'hidden')
  const box = chatBox(f).hostObj
  panel.hostObj.querySelector = selector => selector === 'textarea' ? box : null
  await f.click(orb)
  assert.equal(checkChat(f, 'drawer').props['aria-modal'], true)
  assert.equal(cls(f.tree, 'kin-background').hostObj.inert, true)
  assert.equal(document.activeElement, box)
  await f.change(chatBox(f), '合成草稿')
  await f.key(panel, 'Escape')
  checkChat(f, 'hidden')
  assert.equal(document.activeElement, orb.hostObj)
  assert.equal(cls(f.tree, 'kin-background').hostObj.inert, false)
  await f.click(dockButton(f, 'swarm'))
  await f.click(cls(f.tree, 'kin-orb-trigger'))
  checkChat(f, 'drawer')
  await f.click(label(f.tree, '展开全屏'))
  checkChat(f, 'full')
  assert.equal(section(f), 'chat')
  await f.click('← 返回原任务')
  assert.equal(section(f), 'swarm')
  checkChat(f, 'hidden')
  await f.click(dockButton(f, 'chat'))
  checkChat(f, 'full')
  assert.equal(chatBox(f).hostObj, box)
  assert.equal(chatBox(f).props.value, '合成草稿')
  assert.equal(ctx.retained, 1)
  assert.equal(ctx.released, 0)
})
for (const manual of [false, true]) test('late appearance respects ' + (manual ? 'manual navigation' : 'startup default'), async t => {
  const pending = Promise.withResolvers()
  const f = fixture(t, { ...homeRoutes, [appearance]: () => pending.promise })
  ui.writeCachedAppearance({ ...defaults, defaultSection: 'swarm', colorMode: 'light' })
  const body = document.body
  await f.mount(ui.createPage(chatContext()))
  assert.equal(section(f), 'swarm')
  if (manual) {
    await f.click(dockButton(f, 'now'))
    assert.equal(section(f), 'now')
  }
  pending.resolve({ ...defaults, defaultSection: 'chat', colorMode: 'dark' })
  await f.flush()
  assert.equal(cls(f.tree, 'kin').props['data-mode'], 'dark')
  assert.equal(document.body, body)
  assert.equal(ui.readCachedAppearance().defaultSection, 'chat')
  assert.equal(section(f), manual ? 'now' : 'chat')
  checkChat(f, manual ? 'hidden' : 'full')
})


const option = (f, index) => tags(cls(f.tree, 'ks-mentions'), 'button')[index]
async function address(f, index) {
  await f.click(label(composer(f), '选择收件人'))
  await f.click(option(f, index))
}
const second = { ...task, id: 'other', label: '另一项任务' }
const taskRow = (f, name) => one(classes(f.tree, 'ks-task').filter(n => text(n).includes(name)), name)
const speech = (seq, timestamp) => ({ seq, generation: 2, runId: 'demo', specialistId: 'neon',
  kind: 'speech', message: '示例' + seq, chain: [], artifact_ids: [], ...(timestamp ? { timestamp } : {}) })

test('409 refreshes permissions and round, preserves the addressed draft and keeps consequences beside the error', async t => {
  const item = { ...task }
  const f = await studio(t, item)
  await f.change(input(f), '先检查')
  await address(f, 0)
  f.routes[tell] = () => {
    item.generation++
    f.routes[config] = { ...team, specialists: [{ ...expert, approvalMode: 'human-approve' }] }
    return Response.json({ error: '审批模式已变化' }, { status: 409 })
  }
  await f.click('开始下一轮')
  const body = f.post(tell)
  assert.deepEqual(body, { id: task.id, text: '先检查', target: 'neon', structuredTarget: true,
    approveHuman: false, expectedGeneration: 2, requestId: body.requestId })
  assert.ok(body.requestId)
  assert.equal(f.requests(config).length, 2)
  assert.equal(f.requests(work).length, 2)
  assert.equal(input(f).props.value, body.text)
  assert.match(text(label(f.tree, '移除收件人')), /Neon/)
  assert.match(text(one(hosts(composer(f), n => n.props.role === 'alert'), 'error')), /审批模式已变化/)
  assert.match(text(cls(composer(f), 'ks-start')), /将结束当前轮次，并授权 Neon.*授权并发送/)
  f.routes[tell] = { ok: true, sent: true }
  await f.click('授权并发送')
  const retry = f.requests(tell).at(-1).body
  assert.notEqual(retry.requestId, body.requestId)
  assert.equal(retry.approveHuman, true)
  assert.equal(retry.expectedGeneration, 3)
  assert.equal(input(f).props.value, '')
})

test('pending tell follows the task across selection and Dock changes, on both failure and success', async t => {
  const f = fixture(t, { ...homeRoutes, [work]: page([task, second]),
    [room]: ({ params }) => ({ workId: params.get('id'), generation: 2, messages: [speech(1)] }) })
  await f.mount(ui.createPage(chatContext()))
  await f.click(dockButton(f, 'swarm'))
  const rail = cls(f.tree, 'ks-tasks')
  rail.hostObj.scrollTop = 85
  await f.fire(rail, 'onScroll')
  await f.click(taskRow(f, task.label))
  const view = cls(f.tree, 'ks-viewport')
  Object.assign(view.hostObj, { scrollHeight: 850, scrollTop: 189 })
  await f.fire(view, 'onScroll')
  await f.change(input(f), '甲的要求')
  await address(f, 1)
  for (const success of [false, true]) {
    const pending = Promise.withResolvers()
    f.routes[tell] = () => pending.promise
    const sending = f.click('授权并发送')
    await f.flush()
    await f.click(taskRow(f, second.label))
    assert.equal(input(f).props.value, success ? '乙的要求' : '')
    await f.change(input(f), '乙的要求')
    await f.click(taskRow(f, task.label))
    await f.click(dockButton(f, 'chat'))
    await f.click(dockButton(f, 'swarm'))
    assert.equal(cls(f.tree, 'ks-viewport').hostObj.scrollTop, 189)
    assert.equal(input(f).props.disabled, true)
    assert.equal(input(f).props.value, '甲的要求')
    assert.match(text(composer(f)), /发送中/)
    pending.resolve(success ? { ok: true, sent: true } : fail(409))
    await sending
    assert.equal(input(f).props.disabled, false)
    if (!success) assert.match(text(composer(f)), /任务已换轮/)
    assert.equal(input(f).props.value, success ? '' : '甲的要求')
  }
  const attempts = f.requests(tell).map(c => c.body)
  assert.equal(attempts.length, 2)
  assert.equal(new Set(attempts.map(b => b.requestId)).size, 2)
  assert.deepEqual(attempts[1], { ...attempts[0], requestId: attempts[1].requestId })
  await f.click('← 返回任务列表')
  assert.equal(cls(f.tree, 'ks-tasks').hostObj.scrollTop, 85)
  await f.click(taskRow(f, second.label))
  assert.equal(input(f).props.value, '乙的要求')
})

test('old all poll and late tell completion cannot populate attention with ordinary tasks', async t => {
  const issue = { ...second, state: 'failed' }
  const f = await studio(t)
  const slow = Promise.withResolvers(), sending = Promise.withResolvers()
  const isAll = c => c.params.get('state') === 'all' && c.params.has('offset')
  const allPolls = () => f.requests(work, 'GET').filter(isAll)
  let pendingAll
  f.routes[work] = async call => {
    if (call.params.get('state') === 'attention') return page([issue])
    if (!isAll(call)) return page([task, issue])
    pendingAll = slow.promise
    return await pendingAll
  }
  f.routes[tell] = () => sending.promise
  await f.change(input(f), '待发送')
  const sent = f.click('开始下一轮')
  const beforePoll = allPolls().length
  await f.poll()
  assert.equal(allPolls().length, beforePoll + 1)
  assert.equal(pendingAll, slow.promise)
  await f.click('待处理')
  const onlyIssue = () => assert.deepEqual(classes(f.tree, 'ks-task').map(n => text(tag(n, 'strong'))), [issue.label])
  onlyIssue()
  const count = f.requests(work).length
  sending.resolve({ ok: true, sent: true })
  await sent
  slow.resolve(page([task, issue]))
  await f.flush()
  assert.deepEqual(f.requests(work).slice(count).filter(c => c.params.has('offset')).map(c => c.params.get('state')), ['attention'])
  onlyIssue()
})

test('approval success belongs to a single generation', async t => {
  const item = { ...task, pendingApproval: { id: 'approval-next', question: '确认？', askedAt: 1 } }
  const f = await studio(t, item)
  f.routes[answer] = ({ body }) => { item.pendingApproval = null; return { ok: true, answered: true, allow: body.allow } }
  await f.click('允许这一次')
  assert.match(text(f.tree), /已允许这一次/)
  item.generation++
  await f.poll()
  assert.match(text(cls(f.tree, 'ks-head')), /第 3 轮/)
  assert.doesNotMatch(text(f.tree), /已允许这一次/)
})

test('legacy colliding IDs remain distinct throughout recipient selection and authorization', async t => {
  const f = await studio(t, { ...task, allowedSpecialists: ['neon', 'Neon'] })
  f.routes[config] = { ...team, specialists: ['neon', 'Neon'].map(id => ({ ...expert, id, approvalMode: 'human-approve' })) }
  await f.poll()
  await f.click(label(composer(f), '选择收件人'))
  assert.match(text(option(f, 0)), /\(neon\)/)
  assert.match(text(option(f, 1)), /\(Neon\)/)
  await f.click(option(f, 0))
  assert.match(text(label(f.tree, '移除收件人')), /\(neon\)/)
  assert.match(text(cls(composer(f), 'ks-start')), /授权 Neon \(neon\)/)
})

test('launch blocks both shortcuts and the button during native selection, fallback and Git probes, ignoring obsolete results', async t => {
  const f = await studio(t, task, [], false)
  await f.change(label(f.tree, '任务描述'), '选项目')
  const blocked = async () => {
    assert.equal(startButton(f).props.disabled, true)
    for (const key of ['ctrlKey', 'metaKey']) await f.key(label(f.tree, '任务描述'), 'Enter', { [key]: true })
    assert.equal(f.requests(launch).length, 0)
  }
  const picking = Promise.withResolvers()
  f.routes[pick] = () => picking.promise
  const opening = f.click('选择项目')
  await f.flush()
  await blocked()
  f.routes['api/kin/fs/list'] = { current: project, home: '/fixture', shortcuts: [], entries: [] }
  picking.resolve({ mode: 'browse', unsupported: true })
  await opening
  await blocked()
  await f.click('取消')
  const older = Promise.withResolvers(), latest = Promise.withResolvers()
  f.routes['api/kin/fs/list'] = () => older.promise
  const recent = () => one(tags(cls(f.tree, 'ks-recent'), 'button').filter(n => n.props.title === project), 'recent')
  await f.click(recent())
  await blocked()
  await f.click('临时沙箱')
  f.routes['api/kin/fs/list'] = () => latest.promise
  await f.click(recent())
  await blocked()
  older.resolve({ entries: [{ path: project, isGit: false }] })
  await f.flush()
  await blocked()
  latest.resolve({ entries: [{ path: project, isGit: true }] })
  await f.flush()
  await f.key(label(f.tree, '任务描述'), 'Enter', { ctrlKey: true })
  assert.equal(f.post(launch).folder, project)
  assert.equal(f.post(launch).enableWorktrees, true)
})

test('corrupt and incomplete launch responses retain draft and key across Dock until valid success or payload change', async t => {
  const f = fixture(t, { ...homeRoutes, [launch]: () => new Response('{"work":'), [room]: { workId: task.id, generation: 2, messages: [] } })
  await f.mount(ui.createPage(chatContext()))
  await f.click(dockButton(f, 'swarm'))
  await f.click('＋ 新建任务')
  await f.change(label(f.tree, '任务描述'), '保存描述')
  await f.change(label(f.tree, '短标题'), '短标题')
  const launchPane = cls(f.tree, 'ks-launch')
  launchPane.hostObj.scrollTop = 58
  await f.fire(launchPane, 'onScroll')
  await f.click(startButton(f))
  assert.match(text(f.tree), /响应不完整/)
  const original = f.post(launch)
  for (const result of [{}, { work: { id: 1 } }, { work: { id: '  ' } }]) {
    await f.click(dockButton(f, 'chat'))
    await f.click(dockButton(f, 'swarm'))
    assert.equal(cls(f.tree, 'ks-launch').hostObj.scrollTop, 58)
    assert.equal(label(f.tree, '任务描述').props.value, original.task)
    assert.equal(label(f.tree, '短标题').props.value, original.label)
    f.routes[launch] = result
    await f.click(startButton(f))
    assert.match(text(f.tree), /未收到有效的任务编号/)
    assert.deepEqual(f.requests(launch).at(-1).body, original)
  }
  await f.change(label(f.tree, '任务描述'), '已修改')
  f.routes[launch] = { work: task }
  await f.click(startButton(f))
  assert.notEqual(f.requests(launch).at(-1).body.requestId, original.requestId)
  assert.equal(label(f.tree, '任务描述').props.value, '')
  f.routes[launch] = () => new Response('not-json')
  await assert.rejects(ui.api(launch), /响应不完整/)
  for (const status of [200, 204]) {
    f.routes[launch] = () => new Response(null, { status })
    assert.deepEqual(await ui.api(launch), {})
  }
})


test('reserved and case-duplicate specialist ids are rejected before POST', async t => {
  const f = fixture(t, { [config]: { ...swarm, specialists: team.specialists.slice(0, 2) }, [models]: directory })
  await f.mount(ui.OrchestratorSettings)
  const idInput = () => tag(one(tags(classes(f.tree, 'kin-specialist')[1], 'label')
    .filter(n => text(n) === '专家编号'), 'expert id'), 'input')
  for (const id of ['Master', 'OWNER', 'kin', 'KIN-approver', 'system', 'All', 'NeOn']) {
    await f.change(idInput(), id)
    await f.fire(tag(f.tree, 'form'), 'onSubmit')
    assert.equal(f.requests(config, 'POST').length, 0)
    assert.match(text(cls(f.tree, 'kin-error')), id === 'NeOn' ? /重复/ : /保留/)
  }
})

test('AGY variants strip stale effort before the first catalog refresh, while plain models retain the control', async t => {
  const specialists = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent', 'plain'].map(id =>
    ({ ...expert, id, backend: 'agy-cli', model: 'demo-' + id }))
  const f = fixture(t, { [config]: c => c.body ?? { ...swarm, specialists }, [models]: () => fail() })
  await f.mount(ui.OrchestratorSettings)
  const cards = classes(f.tree, 'kin-specialist')
  assert.equal(cards.length, 10)
  for (const card of cards.slice(0, -1)) {
    assert.match(text(card), /由模型变体决定/)
    assert.equal(hosts(card, n => n.props['aria-label']?.includes('推理强度')).length, 0)
  }
  assert.equal(label(cards.at(-1), '推理强度').props.value, expert.reasoningEffort)
  await f.fire(tag(f.tree, 'form'), 'onSubmit')
  assert.deepEqual(f.post(config).specialists.map(p => p.reasoningEffort), [...Array(9).fill(undefined), 'high'])
})

test('a principle edit after returning to settings retains human approval saved in another window', async t => {
  const f = await settings(t)
  let server = swarm
  f.routes[config] = ({ body }) => (server = body ?? server)
  const save = () => f.fire(tag(cls(f.tree, 'kin-swarm'), 'form'), 'onSubmit')
  await f.change(label(f.tree, '权限审批'), 'auto')
  await save()
  assert.equal(f.post(config).specialists[0].approvalMode, 'auto')
  assert.equal(f.requests(config, 'GET').length, 2)
  await f.click('外观')
  server = { ...server, specialists: [{ ...expert, approvalMode: 'human-approve' }] }
  await f.click('模型与权限')
  assert.equal(label(f.tree, '权限审批').props.value, 'human-approve')
  const principle = one(tags(cls(f.tree, 'kin-swarm'), 'label').filter(n => text(n).startsWith('调度总原则')), 'principle')
  await f.change(tag(principle, 'textarea'), '先检查再处理')
  await save()
  const payload = f.requests(config, 'POST').at(-1).body
  assert.equal(payload.orchestrationPrinciple, '先检查再处理')
  assert.equal(payload.specialists[0].approvalMode, 'human-approve')
})

test('saving a previous orchestrator draft cannot erase edits in a remounted models tab', async t => {
  const f = await settings(t)
  const saving = Promise.withResolvers()
  f.routes[config] = c => c.body ? saving.promise : swarm
  const form = () => tag(cls(f.tree, 'kin-swarm'), 'form')
  const model = () => label(f.tree, '自定义模型')
  await f.change(model(), 'draft-a')
  await f.fire(form(), 'onSubmit')
  await f.click('外观')
  await f.click('模型与权限')
  await f.change(model(), 'draft-b')
  saving.resolve(f.post(config))
  await f.flush()
  assert.equal(model().props.value, 'draft-b')
  assert.match(text(form()), /有未保存的更改/)
  f.routes[config] = c => ({ ...(c.body ?? swarm), specialists: [{ ...expert, model: 'normalized-b' }] })
  await f.fire(form(), 'onSubmit')
  assert.equal(f.requests(config, 'POST').at(-1).body.specialists[0].model, 'draft-b')
  assert.equal(model().props.value, 'normalized-b')
  assert.match(text(form()), /蜂群配置已保存/)
})

test('nicknames keep separators while typing and newer edits and adopted contacts survive both reloads', async t => {
  const route = 'api/kin/people'
  const directory = {
    people: [{ id: 'person:example', name: '示例', accounts: {}, proactive: false, nicknames: ['甲'] }],
    groups: [], strangers: [{ kind: 'direct', transport: 'wechat', chat: 'sample', sender: 'fixture', senderName: '新联系人', at: '2026-01-01T00:00:00Z' }],
  }
  const refresh = Promise.withResolvers(), saving = Promise.withResolvers()
  const f = fixture(t, { [route]: directory, 'api/kin/impressions': { people: [] } })
  await f.mount(ui.People)
  f.routes[route] = () => refresh.promise
  await f.mount(ui.People)
  const nickname = () => tags(f.tree, 'input').find(n => n.props.placeholder?.includes('顿号'))
  const names = () => hosts(f.tree, n => n.props['aria-label'] === '名字').map(n => n.props.value)
  for (const raw of ['甲、', '甲、乙,', '甲、乙, 丙， ']) {
    await f.change(nickname(), raw)
    assert.equal(nickname().props.value, raw)
  }
  await f.click('认识这个人')
  refresh.resolve({ ...directory, strangers: [] })
  await f.flush()
  assert.deepEqual(names(), ['示例', '新联系人'])
  assert.equal(nickname().props.value, '甲、乙, 丙， ')
  await f.fire(nickname(), 'onBlur')
  assert.equal(nickname().props.value, '甲、乙、丙')
  f.routes[route] = ({ body }) => body ? saving.promise : directory
  await f.click('保存')
  const first = f.post(route)
  assert.deepEqual(first.people[0].nicknames, ['甲', '乙', '丙'])
  assert.ok(!('nicknameText' in first.people[0]))
  assert.deepEqual(first.people[1].accounts, { wechat: 'fixture' })
  await f.change(nickname(), '丁、戊,')
  await f.click('加一个群')
  await f.change(label(f.tree, '群名'), '新群')
  const added = { ...first.people[1], id: 'person:new' }
  saving.resolve({ people: [first.people[0], added], groups: [] })
  await f.flush()
  assert.equal(nickname().props.value, '丁、戊,')
  assert.equal(label(f.tree, '群名').props.value, '新群')
  assert.deepEqual(names(), ['示例', '新联系人'])
  assert.doesNotMatch(text(f.tree), /记住啦/)
  const normalized = { ...first, strangers: [], people: [{ ...first.people[0], nicknames: ['丁', '戊'] }, added],
    groups: [{ id: 'group:new', name: '新群', chats: {}, chime: false }] }
  f.routes[route] = () => normalized
  await f.click('保存')
  const second = f.requests(route, 'POST').at(-1).body
  assert.deepEqual(second.people[0].nicknames, ['丁', '戊'])
  assert.equal(second.people[1].id, 'person:new')
  assert.equal(second.groups[0].name, '新群')
  assert.ok(!JSON.stringify(second).includes('rowKey'))
  assert.equal(nickname().props.value, '丁、戊')
  assert.match(text(f.tree), /记住啦/)
})

for (const reject of [false, true]) test('rhythm blurs coalesce and drain after a ' + (reject ? 'failed' : 'successful') + ' save', async t => {
  const f = await settings(t)
  const route = 'api/kin/rhythm'
  const rhythm = { preset: 'balanced', interactionSettleSeconds: 180, idleMinMinutes: 60, idleQuietMinutes: 120, enrichmentSettleMinutes: 90 }
  const first = Promise.withResolvers()
  f.routes['api/kin/traits'] = { traits: [] }
  f.routes['api/kin/talk'] = { held: 0, replyChoice: 'always', energy: { enabled: false } }
  f.routes[route] = async ({ body }) => {
    if (!body) return rhythm
    if (f.requests(route, 'POST').length === 1) {
      await first.promise
      if (reject) return fail()
    }
    Object.assign(rhythm, body)
    return { saved: true }
  }
  await f.click('她自己')
  const fields = () => tags(cls(f.tree, 'kin-rhythm-fields'), 'input')
  const blur = (index, value) => f.fire(fields()[index], 'onBlur', { target: { value } })
  for (let i = 0; i < 4; i++) await blur(i, '')
  assert.equal(f.requests(route, 'POST').length, 0)
  await blur(0, '200')
  await blur(1, '70')
  await blur(1, '75')
  await blur(2, '150')
  await blur(3, '0')
  await blur(0, '180')
  assert.deepEqual(f.post(route), { interactionSettleSeconds: 200 })
  first.resolve()
  await f.flush()
  assert.deepEqual(f.requests(route, 'POST').map(c => c.body), [
    { interactionSettleSeconds: 200 },
    { idleMinMinutes: 75, idleQuietMinutes: 150, enrichmentSettleMinutes: 0, interactionSettleSeconds: 180 },
  ])
  assert.deepEqual(fields().map(n => n.props.defaultValue), [180, 75, 150, 0])
  assert.match(text(f.tree), reject ? /fixture-offline/ : /已保存/)
})

test('persona reload updates the saved baseline without overwriting newer text', async t => {
  const f = await settings(t)
  f.routes['api/kin/traits'] = { traits: [] }
  f.routes['api/kin/talk'] = { held: 0, replyChoice: 'always', energy: { enabled: false } }
  await f.click('她自己')
  const pending = Promise.withResolvers()
  f.routes['api/kin/persona'] = () => pending.promise
  const area = () => cls(f.tree, 'kin-persona')
  const save = () => btn(classes(f.tree, 'kin-card')[0], '保存')
  await f.change(area(), '第一版')
  await f.click(save())
  await f.change(area(), '新的输入')
  f.routes['api/kin/settings'].persona = '第一版'
  pending.resolve({})
  await f.flush()
  assert.equal(area().props.value, '新的输入')
  assert.equal(save().props.disabled, false)
  assert.doesNotMatch(text(f.tree), /记住啦/)
  await f.click(save())
  assert.equal(f.requests('api/kin/persona').at(-1).body.text, '新的输入')
})

test('ASR save refreshes mounted Chat and preserves subsequent edits across channel polling', async t => {
  const ctx = chatContext()
  const pending = Promise.withResolvers()
  const channels = 'api/kin/channels'
  const hear = 'api/kin/hear'
  const f = fixture(t, { ...homeRoutes, [channels]: { wechat: null, feishu: null, voice: null },
    [channels + '/hearing']: () => pending.promise })
  const Chat = ui.createChat(ctx)
  await f.mount(() => ui.jsx('div', { children: [
    ui.jsx(Chat, { visible: false, sessionId: 'session', mode: 'hidden' }), ui.jsx(ui.Channels, {}),
  ] }))
  assert.equal(hosts(f.tree, n => n.props['aria-label'] === '语音输入').length, 0)
  await f.click('配置本机听写（ASR）')
  const model = () => label(f.tree, 'ASR 模型')
  const form = () => one(tags(f.tree, 'form').filter(n => text(n).includes('保存本机听写')), 'ASR')
  await f.change(model(), 'demo-a')
  await f.fire(form(), 'onSubmit')
  await f.change(model(), 'demo-b')
  f.routes[hear] = { hearing: true }
  f.routes[channels].hearing = { model: 'demo-a' }
  pending.resolve({})
  await f.flush()
  assert.equal(f.requests(hear).length, 2)
  label(f.tree, '语音输入')
  assert.equal(ctx.retained, 1)
  f.routes[channels].hearing.model = 'demo-c'
  await f.poll()
  assert.equal(model().props.value, 'demo-b')
  assert.doesNotMatch(text(form()), /存好了/)
})

test('hidden voice submission and refusal leave pasted attachments and typed text exclusively for the composer', async t => {
  const ctx = chatContext()
  const upload = Promise.withResolvers()
  const calls = [], prompts = []
  ctx.get = name => name === 'fileUpload' ? { upload: () => upload.promise } : undefined
  Object.assign(ctx.binding.session, {
    projections: { faceOf: () => observable(undefined) },
    beginSubmission(options) { calls.push(options); return { requestId: String(calls.length), abandon() {} } },
    async prompt(parts) { prompts.push(parts) },
  })
  const props = { visible: true, sessionId: 'session', mode: 'drawer' }
  const f = fixture(t, { ...homeRoutes, 'api/kin/hear': { hearing: true } })
  await f.mount(ui.createChat(ctx), props)
  await f.change(chatBox(f), '没写完')
  await f.fire(chatBox(f), 'onPaste', { clipboardData: { files: [new File(['abc'], 'example.txt')] } })
  Object.assign(props, { visible: false, mode: 'hidden' })
  await f.render()
  const voice = () => one(nodes(f.tree, n => n.type === ui.VoiceCompanion), 'voice').props
  assert.equal(voice().onSend('上传期间'), true)
  upload.resolve({ ok: true, value: { receiptId: 'receipt', file: { name: 'example.txt' } } })
  await f.flush()
  assert.equal(voice().onSend('只说这句'), true)
  await f.flush()
  assert.deepEqual(calls.map(c => c.attachments), [[], []])
  assert.deepEqual(prompts, ['上传期间', '只说这句'].map(text => [{ type: 'text', text }]))
  calls[1].onRetire({ reason: 'failed' })
  Object.assign(props, { visible: true, mode: 'drawer' })
  await f.render()
  assert.equal(chatBox(f).props.value, '没写完')
  assert.match(text(cls(f.tree, 'kin-drafts')), /example.txt/)
  await f.click(label(f.tree, '发送'))
  assert.deepEqual(prompts[2], [{ type: 'file', receiptId: 'receipt' }, { type: 'text', text: '没写完' }])
})

test('100px from bottom shows unread and reduced motion jumps instantly; resizing back to bottom clears the jump', async t => {
  const ctx = chatContext(), f = fixture(t, homeRoutes)
  let resize, observed
  globalThis.ResizeObserver = class {
    targets = new Set()
    constructor(fn) {
      observed = this.targets
      resize = () => {
        assert.ok(this.targets.size > 0, 'ResizeObserver has no targets')
        for (const target of this.targets) assert.ok(target.isConnected, 'Disconnected resize target')
        fn([...this.targets].map(target => ({ target })), this)
      }
    }
    observe(target) { this.targets.add(target) }
    unobserve(target) { this.targets.delete(target) }
    disconnect() { this.targets.clear() }
  }
  await f.mount(ui.createChat(ctx), { visible: true, sessionId: 'session', mode: 'full' })
  const publish = async count => {
    ctx.binding.eventSource.publish({ entries: Array.from({ length: count }, (_, i) => ({ type: 'persistent',
      event: { type: 'assistant/message', seq: i + 1, time: task.started, data: { turn: i + 1, step: 1,
        message: { content: [{ type: 'text', text: '段落' + i }] } } } })) })
    await f.flush()
  }
  await publish(1)
  const list = cls(f.tree, 'kin-chat-list')
  const actions = []
  Object.assign(list.hostObj, { scrollHeight: 800, scrollTop: 300, scrollTo(action) { actions.push(action) } })
  await f.fire(list, 'onScroll')
  await publish(2)
  assert.match(text(cls(f.tree, 'kin-to-bottom')), /1 条新消息/)
  assert.equal(list.hostObj.scrollTop, 300)
  list.hostObj.scrollHeight = 700
  assert.ok(observed.has(list.hostObj))
  assert.ok(observed.has(cls(f.tree, 'kin-chat-stream').hostObj))
  resize()
  await f.flush()
  assert.equal(classes(f.tree, 'kin-to-bottom').length, 0)
  for (const reduced of [true, false]) {
    window.matchMedia = query => ({ matches: reduced && query === '(prefers-reduced-motion: reduce)' })
    list.hostObj.scrollTop = 100
    await f.fire(list, 'onWheel')
    await f.fire(list, 'onScroll')
    await f.click(cls(f.tree, 'kin-to-bottom'))
    assert.equal(actions.at(-1).behavior, reduced ? 'auto' : 'smooth')
  }
})


test('home reaches priority work outside the first twelve results', async t => {
  const priority = { ...task, id: 'priority', label: '待确认的任务', pendingApprovalCount: 1 }
  const items = Array.from({ length: 12 }, (_, i) => ({ ...task, id: 'ordinary-' + i }))
  const summary = { ...page(items, 13).summary, attention: 1, waiting: 1, priorityWorkId: priority.id }
  const f = fixture(t, { ...homeRoutes,
    [work]: ({ params }) => params.get('limit') === '12' ? { ...page(items, 13), summary } : page([...items, priority]),
    [room]: { workId: priority.id, generation: 2, messages: [] } })
  await f.mount(ui.createPage(chatContext()))
  await f.click(cls(f.tree, 'kin-work-summary'))
  assert.equal(section(f), 'swarm')
  assert.equal(text(tag(cls(f.tree, 'ks-head'), 'h2')), priority.label)
})

test('room uses local dates of ISO events, never combining unknown dates or adjacent days', async t => {
  const at = day => new Date(2026, 0, day, 12, 34).toISOString()
  const messages = [speech(1, at(1)), speech(2), speech(3), speech(4, at(1)), speech(5, at(2)), speech(6, at(2)),
    ...[speech(7), speech(8), speech(9, at(2)), speech(10, at(3))].map(m => ({ ...m, kind: 'status' }))]
  const f = await studio(t, task, messages)
  const feed = cls(f.tree, 'ks-feed')
  assert.deepEqual(tags(feed, 'article').map(n => !!n.props['data-combined']), [false, false, false, false, false, true])
  assert.deepEqual(tags(feed, 'time').map(text), ['12:34', '12:34', '12:34'])
  assert.equal(classes(feed, 'ks-divider').length, 5)
  assert.equal(tags(feed, 'summary').length, 0)
  assert.doesNotMatch(text(feed), /NaN/)
})

test('equal basename artifacts use relative paths and same-size changes replace preview and clipboard', async t => {
  const files = ['a', 'b'].map(dir => ({ name: 'index.ts', path: dir + '/index.ts', size: 3,
    mtimeMs: 1000, url: '/api/kin/work/file?id=w1&file=' + dir + '%2Findex.ts' }))
  const f = await studio(t, { ...task, files })
  const path = work + '/file'
  f.routes[path] = () => new Response('one')
  const buttons = tags(cls(f.tree, 'ks-files'), 'button')
  assert.deepEqual(buttons.map(b => text(tag(b, 'span'))), files.map(file => file.path))
  await f.click(buttons[1])
  assert.equal(f.requests(path)[0].params.get('file'), files[1].path)
  assert.equal(text(tag(f.tree, 'pre')), 'one')
  assert.equal(text(tag(tag(f.tree, 'dialog'), 'h3')), 'b/index.ts')
  await f.click('复制')
  assert.equal(document.copied, 'one')
  await f.poll()
  assert.equal(f.requests(path).length, 1)
  const pending = Promise.withResolvers()
  f.routes[path] = () => pending.promise
  files[1].mtimeMs++
  await f.poll()
  assert.equal(f.requests(path).length, 2)
  assert.doesNotMatch(text(tag(f.tree, 'dialog')), /one|已复制/)
  pending.resolve(new Response('two'))
  await f.flush()
  assert.equal(text(tag(f.tree, 'pre')), 'two')
  await f.click('复制')
  assert.equal(document.copied, 'two')
})

test('file picker restores focus to the live select when the original button disappears', async t => {
  const f = fixture(t, { [pick]: { mode: 'native', path: binary } })
  const props = { kind: 'file', inputMode: 'select', value: '', onChange: next => { props.value = next } }
  await f.mount(ui.PathPicker, props)
  const opener = btn(f.tree, '选择文件')
  opener.hostObj.focus()
  await f.click(opener)
  assert.equal(opener.hostObj.isConnected, false)
  assert.equal(tag(f.tree, 'select').props.value, binary)
  assert.equal(document.activeElement, tag(f.tree, 'select').hostObj)
})

test('wallpaper settings error and retry meet 4.5:1 on dark Sakura over white at minimum scrim', async t => {
  const f = fixture(t, { 'api/kin/settings': () => fail() })
  await f.mount(ui.Settings)
  const banner = cls(f.tree, 'kin-quiet')
  assert.equal(banner.props.role, 'alert')
  assert.ok(cls(f.tree, 'kin-scroll').children.includes(banner))
  assert.ok(has(btn(banner, '重试'), 'kin-link'))
  const surface = rule('.kin[data-wallpaper] :is(.kin-scroll, .kin-tabpanel, .kin-right) > :is(.kin-quiet, .kin-error, .kin-dim, .kin-stale)')
  assert.equal(surface.background, 'var(--kin-surface-float)')
  assert.equal(surface.color, 'var(--kin-ink)')
  const link = rule('.kin[data-wallpaper] :is(.kin-quiet, .kin-error, .kin-stale) .kin-link')
  assert.equal(link.color, 'inherit')
  const style = ui.themeStyleFor({ ...defaults, preset: 'sakura' }, 'dark')
  const wallpaper = mix(rgb(style['--kin-sky-2']), rgb('#ffffff'), .15)
  const float = rule(':is(.kin, .kin-mini)[data-wallpaper]')['--kin-surface-float']
  const alpha = Number(float.match(/var\(--kin-card-bg\) (\d+)%/)[1]) / 100
  const bg = mix(rgb(style['--kin-card-bg']), wallpaper, alpha)
  contrast(rgb(rule('.kin[data-mode="dark"]')['--kin-ink']), bg, 4.5)
})

async function routeSettings(t) {
  const f = await settings(t)
  f.routes['api/kin/settings'].models.lanes.chat.routes = ['a', 'b'].map(model => ({ provider: 'demo', model }))
  f.routes['api/kin/settings?refresh=1'] = f.routes['api/kin/settings']
  await f.click('刷新模型目录')
  return f
}
test('advanced route validates server limits, keeps edited values after failure and closes only on success', async t => {
  const f = await routeSettings(t)
  const path = 'api/kin/models'
  await f.click(btn(classes(f.tree, 'kin-route')[0], '参数'))
  const limit = () => label(f.tree, '工具输入上限')
  const wait = () => label(f.tree, '长输入等待秒数')
  for (const [tokens, seconds] of [[8000, 60], [8192, 300], [8193.5, 60], [2 ** 53, 60],
    [8193, 30], [8193, 59.999], [8193, 300.001], [8193, 65.0001]]) {
    await f.change(limit(), String(tokens))
    await f.change(wait(), String(seconds))
    await f.click('应用')
    cls(cls(f.tree, 'kin-route-adv'), 'kin-error')
    assert.equal(f.requests(path).length, 0)
  }
  const pending = Promise.withResolvers()
  f.routes[path] = () => pending.promise
  await f.change(wait(), '60')
  await f.click('应用')
  assert.equal(f.post(path).routes[0].longInputWaitMs, 60000)
  assert.equal(btn(f.tree, '应用').props.disabled, true)
  pending.resolve(fail())
  await f.flush()
  assert.match(text(cls(f.tree, 'kin-route-adv')), /fixture-offline/)
  assert.equal(limit().props.value, '8193')
  assert.equal(wait().props.value, '60')
  f.routes[path] = { ok: true }
  await f.change(wait(), '300')
  await f.click('应用')
  const saved = f.requests(path).at(-1).body.routes[0]
  assert.equal(saved.toolInputLimit, 8193)
  assert.equal(saved.longInputWaitMs, 300000)
  assert.equal(classes(f.tree, 'kin-route-adv').length, 0)
  await f.click(btn(classes(f.tree, 'kin-route')[0], '参数'))
  await f.change(wait(), '64.001')
  await f.click('应用')
  assert.equal(f.requests(path).at(-1).body.routes[0].longInputWaitMs, 64001)
})

for (const reduced of [true, false]) test('model reorder respects reduced motion · ' + reduced, async t => {
  const f = await routeSettings(t)
  window.matchMedia = query => ({ matches: reduced && query === '(prefers-reduced-motion: reduce)' })
  const rows = classes(f.tree, 'kin-route')
  for (const row of rows) row.hostObj.getBoundingClientRect = () => ({ top: 100 })
  const pending = Promise.withResolvers()
  f.routes['api/kin/models'] = () => pending.promise
  await f.key(rows[0], 'ArrowDown', { altKey: true })
  assert.equal(f.post('api/kin/models').routes[0].model, 'b')
  assert.equal(document.animations.some(a => a.options.duration === 180), !reduced)
  pending.resolve({})
  await f.flush()
})

test('settings budget hint formats idle compaction threshold and duration dynamically with 1h/168k defaults', async t => {
  const f = await settings(t)
  const cases = [
    [{ inputWindow: 648_000, compactAt: 583_200, idleCompactAt: 168_000, idleCompactMs: 60 * 60_000, outputBudget: 128_000, headroom: 32_768 }, /会话静置满 1 小时且超过 168,000 tokens 时/],
    [{ inputWindow: 648_000, compactAt: 583_200, idleCompactAt: 64_000, idleCompactMs: 30 * 60_000, outputBudget: 128_000, headroom: 32_768 }, /会话静置满 30 分钟且超过 64,000 tokens 时/],
    [{ inputWindow: 648_000, compactAt: 583_200, outputBudget: 128_000, headroom: 32_768 }, /会话静置满 1 小时且超过 168,000 tokens 时/],
  ]
  for (const [budget, expected] of cases) {
    f.routes['api/kin/settings'].models.budget = budget
    f.routes['api/kin/settings?refresh=1'] = f.routes['api/kin/settings']
    await f.click('刷新模型目录')
    assert.match(text(f.tree), expected)
  }
})


test('a pending launch remains busy across Dock changes and resolves into the live Studio exactly once', async t => {
  const result = Promise.withResolvers()
  const f = fixture(t, { ...homeRoutes, [launch]: () => result.promise,
    [room]: { workId: task.id, generation: 2, messages: [] } })
  await f.mount(ui.createPage(chatContext()))
  await f.click(dockButton(f, 'swarm'))
  await f.change(label(f.tree, '任务描述'), '等待启动')
  const sending = f.click(startButton(f))
  await f.flush()
  await f.click(dockButton(f, 'chat'))
  await f.click(dockButton(f, 'swarm'))
  assert.equal(startButton(f).props.disabled, true)
  assert.equal(label(f.tree, '任务描述').props.value, '等待启动')
  await f.key(label(f.tree, '任务描述'), 'Enter', { metaKey: true })
  assert.equal(f.requests(launch).length, 1)
  result.resolve({ work: task })
  await sending
  assert.equal(text(tag(cls(f.tree, 'ks-head'), 'h2')), task.label)
  await f.click('＋ 新建任务')
  assert.equal(label(f.tree, '任务描述').props.value, '')
  await f.change(label(f.tree, '任务描述'), '等待启动')
  f.routes[launch] = { work: { id: 'archived' }, pruned: true }
  await f.click(startButton(f))
  assert.equal(new Set(f.requests(launch).map(c => c.body.requestId)).size, 2)
  assert.equal(label(f.tree, '任务描述').props.value, '')
})

test('late file selection does not replace the newer manual path', async t => {
  const pending = Promise.withResolvers()
  const f = fixture(t, { [pick]: () => pending.promise })
  const props = { kind: 'file', value: '', onChange(value) { props.value = value } }
  await f.mount(ui.PathPicker, props)
  const choosing = f.click('选择文件')
  await f.flush()
  await f.change(tag(f.tree, 'input'), 'manual')
  pending.resolve({ mode: 'native', path: binary })
  await choosing
  assert.equal(tag(f.tree, 'input').props.value, 'manual')
})

test('a failed tell that settles off screen restores the target, server error and retry key on return', async t => {
  const pending = Promise.withResolvers()
  const f = await studio(t)
  f.routes[work] = page([task, second])
  f.routes[tell] = () => pending.promise
  await f.poll()
  await f.change(input(f), '保留要求')
  await address(f, 1)
  const sending = f.click('授权并发送')
  await f.flush()
  await f.click(taskRow(f, second.label))
  pending.resolve(fail())
  await sending
  assert.doesNotMatch(text(composer(f)), /fixture-offline/)
  await f.click(taskRow(f, task.label))
  assert.match(text(composer(f)), /fixture-offline/)
  assert.match(text(cls(composer(f), 'ks-start')), /授权 Astra/)
  assert.equal(input(f).props.value, '保留要求')
  f.routes[tell] = { ok: true, sent: true }
  await f.click('授权并发送')
  assert.deepEqual(f.requests(tell)[1].body, f.requests(tell)[0].body)
})

test('a tell without a sent receipt preserves the draft and reuses its ID until confirmed', async t => {
  const f = await studio(t)
  await f.change(input(f), '  保留正文  ')
  await address(f, 1)
  for (const response of [new Response(''), {}, { ok: true }, { sent: 'true' }]) {
    f.routes[tell] = response
    await f.click('授权并发送')
    assert.equal(input(f).props.value, '  保留正文  ')
    assert.match(text(composer(f)), /未收到发送回执/)
  }
  f.routes[tell] = { ok: true, sent: true }
  await f.click('授权并发送')
  const calls = f.requests(tell, 'POST')
  assert.ok(calls[0].body.requestId)
  for (const call of calls) assert.deepEqual(call.body, calls[0].body)
  assert.equal(input(f).props.value, '')
  await f.change(input(f), '保留正文')
  await address(f, 1)
  await f.click('授权并发送')
  assert.notEqual(f.requests(tell).at(-1).body.requestId, calls[0].body.requestId)
})

test('a generation conflict or changed approval intent, text or recipient starts a distinct tell', async t => {
  const item = { ...task }
  const f = await studio(t, item)
  f.routes[tell] = () => fail(409)
  await f.change(input(f), '检查')
  await address(f, 0)
  await f.click('开始下一轮')
  item.generation++
  await f.poll()
  f.routes[tell] = () => fail()
  await f.click('开始下一轮')
  f.routes[config] = { ...team, specialists: team.specialists.map(p => ({ ...p, approvalMode: 'human-approve' })) }
  await f.poll()
  await f.click('授权并发送')
  await f.change(input(f), '再检查')
  await f.click('授权并发送')
  await address(f, 1)
  await f.click('授权并发送')
  const bodies = f.requests(tell).map(c => c.body)
  assert.deepEqual(bodies.map(b => [b.expectedGeneration, b.approveHuman, b.text, b.target]), [
    [2, false, '检查', 'neon'], [3, false, '检查', 'neon'], [3, true, '检查', 'neon'],
    [3, true, '再检查', 'neon'], [3, true, '再检查', 'astra'],
  ])
  assert.ok(bodies.every(b => b.requestId))
  assert.equal(new Set(bodies.map(b => b.requestId)).size, 5)
})

test('approval needs a matching receipt and exposes complete parameters beyond the summary', async t => {
  const question = '参数'.repeat(100)
  const detail = question + '\n最后一个参数：样例'
  const item = { ...task, pendingApproval: { id: 'inspect', question, detail, askedAt: 1 } }
  const f = await studio(t, item)
  const card = () => cls(f.tree, 'ks-approval')
  const disclosure = cls(card(), 'ks-approve-detail')
  assert.equal(disclosure.type, 'details')
  assert.ok(!disclosure.props.open)
  assert.equal(text(tag(disclosure, 'summary')), '查看完整审批内容')
  assert.equal(text(tag(disclosure, 'pre')), detail)
  for (const [action, response] of [['允许这一次', new Response('')], ['拒绝', {}],
    ['拒绝', { ok: true, answered: true, allow: true }]]) {
    f.routes[answer] = response
    await f.click(action)
    assert.match(text(card()), /未收到.*审批回执/)
    assert.equal(btn(card(), '允许这一次').props.disabled, false)
    assert.equal(btn(card(), '拒绝').props.disabled, false)
    assert.doesNotMatch(text(f.tree), /已允许这一次|已拒绝/)
  }
  item.pendingApproval = { ...item.pendingApproval, id: 'duplicate', detail: question }
  await f.poll()
  assert.equal(tags(card(), 'details').length, 0)
})

test('waiting supplies full approval arguments without duplicating the legacy reason or mixing requests', async t => {
  const detail = 'x'.repeat(200) + '\nfinal parameter'
  const first = { id: 'full', tool: 'example', summary: '查看参数', detail }
  const next = { id: 'next', tool: 'example', summary: '下一项', detail: '下一项' }
  const item = { ...task, waiting: [first, next], pendingApproval: {
    id: first.id, question: first.summary, detail: '执行原因\n' + detail, askedAt: 1,
  } }
  const f = await studio(t, item)
  const card = () => cls(f.tree, 'ks-approval')
  assert.equal(text(tag(card(), 'p')), '执行原因')
  assert.equal(text(tag(card(), 'pre')), detail)
  assert.doesNotMatch(text(card()), /下一项/)
  f.routes[answer] = () => {
    item.waiting = [next]
    item.pendingApproval = null
    return { ok: true, answered: true, allow: false }
  }
  await f.click('拒绝')
  assert.equal(f.post(answer).approvalId, first.id)
  assert.equal(text(tag(card(), 'strong')), next.summary)
  assert.equal(tags(card(), 'details').length, 0)
  assert.doesNotMatch(text(card()), /执行原因|final parameter/)
})

test('launch recognizes ultra and persistent as embedded AGY effort', async t => {
  const specialists = ['ultra', 'persistent'].map(id =>
    ({ ...expert, id, backend: 'agy-cli', model: 'demo-' + id, reasoningEffort: undefined }))
  const f = fixture(t, { [config]: { ...swarm, specialists }, [work]: page([]) })
  await f.mount(ui.SwarmStudio)
  await f.click(one(tags(cls(f.tree, 'ks-launch'), 'button').filter(n => n.props['aria-haspopup'] === 'dialog'), 'members'))
  assert.deepEqual(classes(label(f.tree, '参与专家'), 'ks-member').map(n => text(tag(n, 'small'))),
    ['demo-ultra · 模型内置强度', 'demo-persistent · 模型内置强度'])
})

test('same-size image replacements update both thumbnail and preview with one version', async t => {
  const file = { name: 'image.png', path: 'dir/image.png', size: 42, mtimeMs: 100 }
  const f = await studio(t, { ...task, files: [file] })
  const thumb = () => tag(cls(f.tree, 'ks-files'), 'img').props.src
  const preview = () => tag(tag(f.tree, 'dialog'), 'img').props.src
  await f.click(tag(cls(f.tree, 'ks-files'), 'button'))
  assert.equal(thumb(), work + '/file?id=w1&file=dir%2Fimage.png&v=100-42')
  assert.equal(preview(), thumb())
  file.mtimeMs++
  await f.poll()
  assert.equal(thumb(), work + '/file?id=w1&file=dir%2Fimage.png&v=101-42')
  assert.equal(preview(), thumb())
})

test('legacy Work directs approval conflicts to Studio and distinguishes generation conflicts', async t => {
  const f = fixture(t, { [work]: page([task]) })
  await f.mount(ui.Work)
  await f.click('捎句话')
  const draft = '@neon 检查'
  await f.change(tag(f.tree, 'input'), draft)
  for (const error of ['approval-mode-changed', '审批方式已变更', 'generation-conflict']) {
    f.routes[tell] = () => Response.json({ error }, { status: 409 })
    await f.click('发送')
    const message = text(cls(f.tree, 'kin-error'))
    if (error === 'generation-conflict') assert.match(message, /任务已换轮/)
    else {
      assert.match(message, /人工审批.*蜂群.*授权并发送/)
      assert.doesNotMatch(message, /换轮/)
    }
    assert.equal(tag(f.tree, 'input').props.value, draft)
  }
})

test('delayed GET config change and server 409 version conflict both block overwriting another window approval mode', async t => {
  const cfgAuto = { ...swarm, configVersion: 1, specialists: [{ ...expert, approvalMode: 'auto' }] }
  const cfgHuman = { ...swarm, configVersion: 2, specialists: [{ ...expert, approvalMode: 'human-approve' }] }
  const delayed = Promise.withResolvers()
  const f = fixture(t, { [config]: cfgAuto })
  await f.mount(ui.OrchestratorSettings)
  f.routes[config] = req => req.body ? Response.json({ error: 'config-version-conflict' }, { status: 409 }) : delayed.promise
  await f.mount(ui.OrchestratorSettings)
  await f.change(tags(f.tree, 'textarea')[0], 'updated principle')
  // Even BEFORE delayed GET settles, server 409 rejects stale expectedConfigVersion=1 and preserves draft!
  await f.fire(tag(f.tree, 'form'), 'onSubmit')
  assert.equal(f.post(config).expectedConfigVersion, 1)
  assert.match(text(cls(f.tree, 'kin-error')), /其他窗口更新/)
  assert.equal(tags(f.tree, 'textarea')[0].props.value, 'updated principle')
  // Once delayed GET settles with human-approve, client baseline guard also blocks save without POSTing
  delayed.resolve(cfgHuman)
  await f.flush()
  const postsBefore = f.requests(config).length
  await f.fire(tag(f.tree, 'form'), 'onSubmit')
  assert.equal(f.requests(config).length, postsBefore)
  assert.equal(ui.hasEmbeddedAgyEffort('demo-persistent '), true)
})

test('legacy Work requires explicit receipts, reuses requestId on retry, and hydrates fullDetail refs', async t => {
  const wItem = {
    ...task,
    swarm: false,
    pendingApproval: { id: 'ap-w', question: '运行检查', detail: '简短原因', fullDetail: '含引用 @kin-ref:ref_full_1 详情' },
  }
  const f = fixture(t, {
    [work]: page([wItem]), [tell]: {}, [answer]: {},
    'api/kin/sensitive-ref': { resolved: { '@kin-ref:ref_full_1': '已解密内容' } },
  })
  await f.mount(ui.Work)
  assert.equal(text(tag(cls(f.tree, 'kin-work-approval'), 'pre')), '含引用 已解密内容 详情')
  await f.click('允许')
  assert.match(text(cls(f.tree, 'kin-error')), /审批回执/)
  await f.click('捎句话')
  await f.change(tag(f.tree, 'input'), '继续检查')
  await f.click('发送')
  assert.match(text(cls(f.tree, 'kin-error')), /发送确认回执/)
  assert.equal(tag(f.tree, 'input').props.value, '继续检查')
  // Retrying identical message reuses the exact same requestId!
  const firstId = f.requests(tell)[0].body.requestId
  f.routes[tell] = { ok: true, sent: true }
  await f.click('发送')
  assert.equal(f.requests(tell)[1].body.requestId, firstId)
  assert.equal(tag(f.tree, 'input').props.value, '')
})

test('OrchestratorSettings rejects blank, stale-version, or partial HTTP 200 save receipts and keeps draft intact', async t => {
  const cfgV1 = { ...swarm, configVersion: 1 }
  for (const [name, badReceipt] of [['blank', {}], ['stale', cfgV1], ['partial', { specialists: [], swarmEnabled: true, configVersion: 2 }]]) {
    await t.test(name, async st => {
      const f = fixture(st, { [config]: req => req.body ? badReceipt : cfgV1 })
      await f.mount(ui.OrchestratorSettings)
      await f.change(tags(f.tree, 'textarea')[0], 'keep this edit')
      await f.fire(tag(f.tree, 'form'), 'onSubmit')
      assert.equal(tags(f.tree, 'textarea')[0].props.value, 'keep this edit')
      assert.match(text(cls(f.tree, 'kin-error')), /保存回执/)
      assert.match(text(tag(f.tree, 'form')), /有未保存的更改/)
      assert.doesNotMatch(text(tag(f.tree, 'form')), /蜂群配置已保存/)
    })
  }
})

const cliProfiles = [
  { ...expert, id: 'claude', backend: 'claude-cli', model: 'sonnet' },
  { ...expert, id: 'codex', backend: 'codex-cli', model: 'gpt' },
  { ...expert, id: 'agy', backend: 'agy-cli', model: 'gemini' },
]

test('specialists use CLI display names, model brands and distinct SVG marks', async t => {
  const f = fixture(t)
  const profiles = [...cliProfiles, { id: 'gemini' }, { id: 'route', model: 'deepseek' }, { id: 'custom' }]
  const brands = ['claude', 'openai', 'antigravity', 'gemini', 'deepseek', 'generic']
  assert.deepEqual(profiles.map(p => ui.specialistLabel(p.id, p.backend)), ['Claude Code', 'Codex', 'Antigravity', 'gemini', 'route', 'custom'])
  assert.deepEqual(profiles.map(ui.detectBrand), brands)
  for (const [brand, ids] of Object.entries({
    claude: ['Opus', 'sonnet', 'haiku', 'fable'], openai: ['gpt', 'astra', 'o1', 'o3-mini', 'o4'],
    gemini: ['neon', 'hydrogen'], antigravity: ['Antigravity'], deepseek: ['DeepSeek'], generic: ['foo134'],
  })) for (const id of ids) assert.equal(ui.detectBrand(id), brand)
  for (const [i, { backend }] of cliProfiles.entries()) assert.equal(ui.detectBrand({ backend }), brands[i])
  await f.mount(() => ui.jsx('div', { children: profiles.map(p => ui.jsx(ui.SpecialistLogo, p)) }))
  const logos = tags(f.tree, 'svg')
  assert.deepEqual(logos.map(n => n.props['data-brand']), brands)
  assert.equal(new Set(logos.map(n => tag(n, 'path').props.d)).size, 6)
  assert.deepEqual(tags(logos[3], 'stop').map(n => n.props.stopColor), ['#4285F4', '#8E6CEF'])
})

test('rhythm labels have independent full-width fields, clear of account label sizing', async t => {
  const f = await settings(t)
  f.routes['api/kin/traits'] = { traits: [] }
  f.routes['api/kin/talk'] = { held: 0, replyChoice: 'always', energy: { enabled: false } }
  f.routes['api/kin/rhythm'] = { preset: 'balanced', interactionSettleSeconds: 180,
    idleMinMinutes: 60, idleQuietMinutes: 120, enrichmentSettleMinutes: 90 }
  await f.click('她自己')
  const fields = cls(f.tree, 'kin-rhythm-fields')
  assert.equal(has(fields, 'kin-accounts'), false)
  assert.deepEqual(tags(fields, 'label').map(n => tag(n, 'input').props.defaultValue), [180, 60, 120, 90])
  assert.equal(rule('.kin-rhythm-fields span')['white-space'], 'nowrap')
  assert.equal(rule('.kin-settings > .kin-tabs').top, '8px')
  assert.equal(rule('.kin')['--kin-dock-gap'], '28px')
})

test('Now pairs thought with contacts and keeps today, concerns and wishes together', async t => {
  const f = fixture(t, { ...homeRoutes, 'api/kin/calendar': ({ params }) => ({
    items: [{ id: 'example', kind: 'plan', title: '日程样例', at: new Date(params.get('from')).toLocaleDateString('sv-SE') }],
  }) })
  await f.mount(ui.Now, { home: { ...home, state: { ...home.state, appraisal_summary: { reason: '样例想法' } } }, go() {} })
  const [left, right] = cls(f.tree, 'kin-now-columns').children
  assert.match(text(left), /她刚想到的.*主动联系/)
  assert.match(text(right), /今天.*心事.*心愿/)
  assert.equal(rule('.kin-now-columns')['grid-template-columns'], '1.2fr 1fr')
  assert.equal(rule('.kin-reach-row')['grid-template-areas'], '"name last" "why why"')
})

test('Claude directory keeps aliases separate and connectivity shows a single clean result', async t => {
  const probe = 'api/kin/orchestrator/test'
  const f = fixture(t, {
    [config]: { ...swarm, specialists: [cliProfiles[0]] },
    [models]: { models: { 'claude-cli': [{ id: 'sonnet', group: 'Claude Code 目录' }, { id: 'opus', group: '官方别名' }] },
      claudeReference: ['sonnet', 'opus', 'other'].map(id => ({ provider: 'demo', id: 'demo/' + id })) },
    [probe]: { ok: true, health: 'completed', detail: '已登录' },
  })
  await f.mount(ui.OrchestratorSettings)
  const select = label(f.tree, '模型')
  assert.deepEqual(tags(select, 'optgroup').map(n => [n.props.label, tags(n, 'option').map(o => o.props.value)]),
    [['Claude Code 目录', ['sonnet']], ['官方别名', ['opus']], ['参考目录', ['other']]])
  assert.match(text(cls(f.tree, 'kin-specialist-name')), /Claude Code@claude/)
  assert.match(text(f.tree), /主调度路线 · 跟随做事的她.*Kin 自己是蜂群主脑/)
  for (const [ok, detail, expected] of [[true, '已登录', '已登录'], [true, 'OK\nraw log', '已连通'], [false, '尚未登录', '尚未登录']]) {
    f.routes[probe] = { ok, health: ok ? 'completed' : 'failed', detail }
    await f.click('测试连通')
    assert.equal(text(cls(f.tree, 'kin-swarm-feedback')), expected)
    assert.doesNotMatch(text(f.tree), /completed · |raw log/)
  }
  await f.click('添加专家')
  assert.equal(label(classes(f.tree, 'kin-specialist')[1], '运行后端').props.value, 'codex-cli')
})

test('Studio shares Kin glass and type, opens roster pills and explains both workspace choices', async t => {
  for (const selector of ['.ks-space', '.ks-rail']) {
    assert.equal(rule(selector).background, 'var(--kin-surface)')
    assert.equal(rule(selector)['backdrop-filter'], 'var(--kin-material)')
  }
  const studioStyle = rule('.kin-studio')
  assert.equal(studioStyle['--kin-surface'], undefined)
  assert.doesNotMatch([studioStyle.font, studioStyle['font-family']].join(' '), /system-ui/)
  assert.equal(rule('.ks-launch h2')['font-family'], 'var(--kin-voice)')
  const f = await studio(t, task, [], false)
  const roster = cls(f.tree, 'ks-roster')
  assert.equal(classes(roster, 'kin-specialist-logo').length, 3)
  await f.click(btn(roster, 'Neon'))
  assert.equal(classes(label(f.tree, '参与专家'), 'kin-specialist-logo').length, 3)
  await f.click('完成')
  const status = () => text(cls(f.tree, 'ks-workspace-status'))
  assert.match(status(), /当前在临时沙箱运行/)
  await f.click('选择项目')
  assert.match(status(), /当前绑定项目目录.*Worktree/)
  await f.click('临时沙箱')
  assert.match(status(), /不影响本地项目/)
  await f.click('选择项目')
  await f.change(label(f.tree, '任务描述'), '检查项目')
  await f.click(startButton(f))
  assert.equal(f.post(launch).folder, project)
  await f.click('＋ 新建任务')
  assert.equal(btn(f.tree, '临时沙箱').props['aria-pressed'], true)
  assert.match(status(), /当前在临时沙箱运行/)
})

test('room quick mentions toggle the real recipient without losing draft or approval', async t => {
  const f = await studio(t, task, ['owner', 'master', 'neon'].map((specialistId, seq) =>
    ({ specialistId, seq, message: '样例', generation: 2, chain: [], kind: 'speech' })))
  const feed = cls(f.tree, 'ks-feed')
  cls(feed, 'ks-owner')
  cls(feed, 'kin-orb')
  assert.equal(cls(feed, 'kin-specialist-logo').props.width, 32)
  assert.equal(classes(cls(f.tree, 'ks-room-roster'), 'kin-specialist-logo').length, 2)
  const quick = () => cls(composer(f), 'ks-quick-members')
  assert.deepEqual(tags(quick(), 'button').map(text), ['@Neon', '@Astra'])
  await f.change(input(f), '检查样例')
  await f.click(btn(quick(), '@Neon'))
  assert.equal(btn(quick(), '@Neon').props['aria-pressed'], true)
  await f.click(btn(quick(), '@Neon'))
  assert.equal(classes(composer(f), 'ks-chip').length, 0)
  await f.click(btn(quick(), '@Astra'))
  await f.click('授权并发送')
  const sent = f.post(tell)
  assert.deepEqual([sent.target, sent.text, sent.approveHuman], ['astra', '检查样例', true])
})

test('Work member chips display CLI names while inserting the configured ID', async t => {
  const f = fixture(t, { [work]: page([task]), 'api/kin/orchestrator/status': { specialists: cliProfiles } })
  await f.mount(ui.Work)
  await f.click('捎句话')
  const members = cls(f.tree, 'kin-room-members')
  assert.deepEqual(tags(members, 'button').map(text), ['@Claude Code', '@Codex', '@Antigravity'])
  assert.equal(classes(members, 'kin-specialist-logo').length, 3)
  await f.click('@Claude Code')
  assert.equal(tag(f.tree, 'input').props.value, '@claude ')
})

const switches = [
  ['启用专家 MCP 协作', 'specialistMcp', false, true],
  ['专家经 Kin 互问', 'specialistPeerAsk', 'off', 'via-kin'],
  ['零 Token 桌面哨兵通知', 'swarmSentinel', false, true],
]
const submitConfig = f => f.fire(tag(f.tree, 'form'), 'onSubmit')
test('Claude isolation defaults on, keeps the edit after a malformed receipt and saves an explicit off', async t => {
  let saved = { ...swarm, configVersion: 1 }
  let malformed = true
  const f = fixture(t, { [models]: directory, [config]: ({ body }) => {
    if (!body) return saved
    if (malformed) return { ...swarm, configVersion: 2, claudeCnDesensitize: 'false' }
    saved = { ...swarm, configVersion: 2, claudeCnDesensitize: false }
    return saved
  } })
  await f.mount(ui.OrchestratorSettings)
  const toggle = () => label(f.tree, 'Claude 脱敏改写与影子隔离')
  assert.equal(toggle().props['aria-checked'], true)
  await f.click(toggle())
  await submitConfig(f)
  assert.equal(f.post(config).claudeCnDesensitize, false)
  assert.match(text(cls(f.tree, 'kin-error')), /保存回执/)
  assert.equal(toggle().props['aria-checked'], false)
  malformed = false
  await submitConfig(f)
  assert.deepEqual(f.requests(config, 'POST').map(c => c.body.claudeCnDesensitize), [false, false])
  assert.match(text(f.tree), /蜂群配置已保存/)
  assert.equal(toggle().props['aria-checked'], false)
})

test('Hive switches survive an in-flight edit and the next save uses the acknowledged version', async t => {
  let saved = { ...swarm, configVersion: 7 }
  const first = Promise.withResolvers()
  const f = fixture(t, { [models]: directory, [config]: ({ body }) => body ? first.promise : saved })
  await f.mount(ui.OrchestratorSettings)
  for (const [name] of switches) {
    assert.equal(label(f.tree, name).props['aria-checked'], false)
    await f.click(label(f.tree, name))
  }
  await submitConfig(f)
  const request = f.post(config)
  assert.equal(request.expectedConfigVersion, 7)
  for (const [, field, , enabled] of switches) assert.equal(request[field], enabled)
  await f.click(label(f.tree, switches[2][0]))
  saved = { ...request, configVersion: 8 }
  delete saved.expectedConfigVersion
  first.resolve(saved)
  await f.flush()
  assert.match(text(f.tree), /有未保存的更改/)
  assert.deepEqual(switches.map(([name]) => label(f.tree, name).props['aria-checked']), [true, true, false])
  f.routes[config] = ({ body }) => body ? (saved = { ...body, configVersion: 9 }) : saved
  await submitConfig(f)
  const second = f.requests(config, 'POST')[1].body
  assert.equal(second.expectedConfigVersion, 8)
  assert.equal(second.swarmSentinel, false)
  assert.match(text(f.tree), /蜂群配置已保存/)
})

test('Hive receipts default only absent fields requested at their defaults', async t => {
  const cases = [['legacy', undefined, true], ['configVersion', undefined], ['configVersion', 7], ['configVersion', '8']]
  for (const [, field] of switches) cases.push([field, undefined], [field, null], [field, 1])
  for (const [field, value, legacy] of cases) await t.test(field + ' = ' + value, async t => {
    const initial = { ...swarm, configVersion: 7 }
    const f = fixture(t, { [models]: directory, [config]: ({ body }) => {
      if (!body) return initial
      const receipt = { ...body, configVersion: 8 }
      if (legacy) for (const [, key] of switches) delete receipt[key]
      else receipt[field] = value
      return receipt
    } })
    await f.mount(ui.OrchestratorSettings)
    await f.change(label(f.tree, '自定义模型'), 'draft-model')
    const enable = switches.find(([, key]) => key === field && value === undefined)
    if (enable) await f.click(label(f.tree, enable[0]))
    await submitConfig(f)
    for (const [, key, off, on] of switches) assert.equal(f.post(config)[key], enable?.[1] === key ? on : off)
    if (legacy) {
      assert.match(text(f.tree), /蜂群配置已保存/)
      assert.doesNotMatch(text(f.tree), /有未保存的更改/)
    } else {
      assert.match(text(cls(f.tree, 'kin-error')), /保存回执/)
      assert.match(text(f.tree), /有未保存的更改/)
      assert.equal(label(f.tree, '自定义模型').props.value, 'draft-model')
      if (enable) assert.equal(label(f.tree, enable[0]).props['aria-checked'], true)
    }
  })
})

const question = { kind: 'question', askId: 'ask-hive', specialistId: 'neon', question: '用哪一份材料？', proposedMode: 'yolo' }
const seat = { specialistId: 'neon', mode: 'auto', seatRev: 0 }
const progressing = { ...task, seatStates: [seat], configVersion: 4,
  doing: [{ specialistId: 'neon', runId: 'demo', state: 'running', waits: [], progress: { text: '校对材料', count: 3 } }],
  recent: { ...speech(4, task.started), message: '已核对目录' }, still: { running: true, since: task.started } }

test('Dock Stack shows live progress and opens pending work beyond the first twelve by exact id', async t => {
  const rows = [progressing, ...Array.from({ length: 11 }, (_, i) => ({ ...task, id: 'done-' + i, state: 'done' }))]
  const last = { ...second, id: 'thirteenth', asks: [question], awaitingAdjustment: true, gateRejections: 1 }
  const first = page([...rows, last])
  Object.assign(first.summary, { waiting: 1, priorityWorkId: last.id })
  const f = fixture(t, { [config]: team, [work]: ({ params }) => params.has('id')
    ? { work: [{ ...last, label: '第十三项最新详情' }] } : first,
    [room]: ({ params }) => ({ workId: params.get('id'), generation: 2, messages: [] }) })
  await f.mount(ui.SwarmStudio, { initialWorkId: task.id })
  assert.equal(classes(f.tree, 'ks-task').length, 13)
  assert.equal(classes(cls(f.tree, 'ks-dock-stack'), 'ks-dock-card').length, 2)
  assert.match(text(label(f.tree, '当前进展')), /Neon · 校对材料 ×3最近 · 已核对目录仍在运行/)
  const pending = label(f.tree, '需处理的事项')
  assert.match(text(pending), /需处理 · 1 项任务另一项任务提问 · 门禁待调整/)
  assert.equal(f.calls.some(c => c.url === work + '?id=thirteenth'), false)
  await f.click(tag(pending, 'button'))
  assert.ok(f.calls.some(c => c.url === work + '?id=thirteenth'))
  assert.equal(text(tag(cls(f.tree, 'ks-room'), 'h2')), '第十三项最新详情')
  assert.match(text(cls(f.tree, 'ks-approval')), /用哪一份材料/)
  assert.match(text(cls(f.tree, 'ks-adjust')), /已拒绝 1 次/)
})

test('Asks separates a text reply from a gate decision and retries the same question only', async t => {
  const item = { ...progressing, asks: [{ kind: 'approval', id: 'gate-hive', tool: 'work_run_gate', summary: '确认执行' }, question] }
  const f = await studio(t, item)
  const reply = work + '/reply'
  f.routes[reply] = { accepted: true, askId: 'other' }
  assert.match(text(cls(f.tree, 'ks-approval')), /门禁审批 · 确认执行/)
  await f.click('2 · 提问')
  assert.doesNotMatch(text(cls(f.tree, 'ks-approval')), /允许这一次|拒绝/)
  assert.equal(btn(f.tree, '发送答复').props.disabled, true)
  await f.change(label(f.tree, '回答 Kin'), '  第二份  ')
  await f.click('发送答复')
  assert.equal(f.requests(answer).length, 0)
  assert.equal(label(f.tree, '回答 Kin').props.value, '  第二份  ')
  assert.match(text(f.tree), /答复失败/)
  const body = f.post(reply)
  assert.ok(body.requestId)
  assert.deepEqual(body, { id: task.id, expectedGeneration: 2, askId: question.askId, requestId: body.requestId, text: '第二份' })
  f.routes[reply] = { accepted: true, askId: question.askId }
  await f.click('发送答复')
  assert.deepEqual(f.requests(reply).map(c => c.body), [body, body])
  assert.equal(f.requests(work + '/seat').length, 0)
  f.routes[answer] = { answered: true, allow: true }
  await f.click('允许这一次')
  assert.deepEqual(f.post(answer), { id: task.id, approvalId: 'gate-hive', expectedGeneration: 2, allow: true })
  assert.match(text(cls(f.tree, 'ks-receipt')), /已允许这一次/)
})

test('seat changes keep the selected mode across 409, refresh both revisions and confirm all four levels', async t => {
  const item = { ...progressing }
  const f = await studio(t, item)
  const route = work + '/seat'
  const select = () => tag(cls(f.tree, 'ks-seat'), 'select')
  await f.click('帮手与详情')
  const modes = ['yolo', 'auto', 'kin-approve', 'human-approve']
  assert.deepEqual(tags(select(), 'option').map(n => n.props.value), modes)
  assert.deepEqual(tags(select(), 'option').map(text), ['全权执行', '工作区自动编辑', 'Kin 审批', '人工审批'])
  f.routes[route] = () => {
    item.configVersion = 5
    item.seatStates = [{ ...seat, seatRev: 1, mode: 'kin-approve' }]
    return fail(409)
  }
  await f.change(select(), 'yolo')
  await f.click('确认调整')
  assert.match(text(cls(f.tree, 'ks-seat')), /当前 · Kin 审批.*全权执行可在工作区外操作.*已保留你的选择/)
  assert.equal(select().props.value, 'yolo')
  const stale = f.post(route)
  assert.equal(stale.expectedSeatRev, 0)
  assert.equal(stale.configVersion, 4)
  f.routes[route] = ({ body }) => {
    const updated = { ...seat, mode: body.mode, seatRev: body.expectedSeatRev + 1 }
    item.seatStates = [updated]
    return updated
  }
  const ids = new Set([stale.requestId])
  for (const [index, mode] of modes.entries()) {
    if (index) await f.change(select(), mode)
    await f.click('确认调整')
    const body = f.requests(route, 'POST').at(-1).body
    assert.ok(body.requestId && !ids.has(body.requestId))
    ids.add(body.requestId)
    assert.deepEqual(body, { id: task.id, expectedGeneration: 2, specialistId: 'neon', mode,
      expectedSeatRev: index + 1, configVersion: 5, requestId: body.requestId })
    assert.match(text(cls(f.tree, 'ks-seat')), /已调整为/)
    assert.equal(btn(f.tree, '确认调整').props.disabled, true)
  }
})

const fullPage = '材'.repeat(3999) + '🪐'
test('zero-token details collapse repeated steps and read the timeline in code points', async t => {
  const steps = [1, 2, 3].map(seq => ({ ...speech(seq, task.started), kind: 'status', message: '校对材料' }))
  const f = await studio(t, progressing, [...steps, progressing.recent])
  await f.click('帮手与详情')
  assert.match(text(cls(f.tree, 'ks-progress')), /校对材料 ×3/)
  const timeline = () => cls(f.tree, 'ks-timeline')
  assert.equal(timeline().type, 'details')
  // The fake renderer retains the children of closed details in the tree.
  function visible(node, target) {
    if (!node) return false
    if (node.kind === 'host') {
      const { hidden, style } = node.props
      if (!node.hostObj.isConnected || hidden || style?.display === 'none' || style?.visibility === 'hidden') return false
      if (node === target) return true
      if (node.type === 'details' && !(node.hostObj.open ?? node.props.open)) {
        return visible(node.children.find(child => child?.type === 'summary'), target)
      }
    }
    return visible(node.child, target) || node.children?.some(child => visible(child, target)) || false
  }
  const rows = ['校对材料 ×3', '已核对目录']
  const visibleRows = () => tags(timeline(), 'p').filter(p => visible(f.tree, p)).map(text)
  const summary = tag(timeline(), 'summary')
  assert.ok(!timeline().props.hidden)
  assert.ok(visible(f.tree, summary))
  assert.equal(text(summary), '时间线 · 4 条')
  assert.deepEqual(tags(timeline(), 'p').map(text), rows)
  assert.deepEqual(visibleRows(), [])
  await f.click(summary)
  assert.equal(timeline().hostObj.open, true)
  assert.deepEqual(tags(timeline(), 'p').map(text), rows)
  assert.deepEqual(visibleRows(), rows)
  assert.deepEqual(f.calls.filter(c => c.method === 'POST'), [])
  const route = work + '/output'
  f.routes[route] = { runId: 'demo', text: fullPage, nextOffset: 4000, codePoints: 4002 }
  await f.click('查看全文')
  const base = { id: task.id, expectedGeneration: 2, runId: 'demo' }
  assert.deepEqual(f.post(route), base)
  assert.equal(text(tag(timeline(), 'pre')), fullPage)
  f.routes[route] = { runId: 'demo', text: '错页', codePoints: 4003 }
  await f.click('加载更多')
  assert.match(text(timeline()), /全文分页不完整/)
  assert.equal(text(tag(timeline(), 'pre')), fullPage)
  f.routes[route] = { runId: 'demo', text: '🧭尾', codePoints: 4002 }
  await f.click('加载更多')
  assert.deepEqual(f.requests(route, 'POST').slice(1).map(c => c.body), [{ ...base, offset: 4000 }, { ...base, offset: 4000 }])
  assert.equal(text(tag(timeline(), 'pre')), fullPage + '🧭尾')
  assert.deepEqual(f.calls.filter(c => c.method === 'POST').map(c => c.path), [route, route, route])
  await f.click('收起全文')
  assert.equal(tags(timeline(), 'pre').length, 0)
})

for (const legacy of [false, true]) test((legacy ? 'Work' : 'Studio') + ' retries the same tell, refreshes a changed seat on conflict and keeps the draft', async t => {
  const item = { ...progressing }
  const f = fixture(t, { [config]: team, [work]: () => page([item]), 'api/kin/orchestrator/status': team,
    [room]: { workId: item.id, generation: 2, messages: [] }, [tell]: fail() })
  await f.mount(legacy ? ui.Work : ui.SwarmStudio, { initialWorkId: item.id })
  const draft = () => legacy ? tag(f.tree, 'input') : input(f)
  const send = () => f.click(legacy ? '发送' : '开始下一轮')
  if (legacy) await f.click('捎句话')
  else await address(f, 0)
  const message = legacy ? '@neon 再核对' : '再核对'
  await f.change(draft(), message)
  await send()
  const original = f.post(tell)
  assert.ok(original.requestId)
  assert.deepEqual(original, { id: item.id, text: '再核对', target: 'neon', structuredTarget: true,
    expectedGeneration: 2, approveHuman: false, requestId: original.requestId })
  f.routes[tell] = () => {
    item.seatStates = [{ ...seat, seatRev: 3, mode: 'yolo' }]
    return fail(409)
  }
  await send()
  assert.deepEqual(f.requests(tell)[1].body, original)
  assert.equal(draft().props.value, message)
  assert.match(text(f.tree), /请刷新/)
  assert.match(text(f.tree), /全权执行/)
  f.routes[tell] = { sent: true }
  await send()
  const updated = f.requests(tell)[2].body
  assert.notEqual(updated.requestId, original.requestId)
  assert.deepEqual(updated, { ...original, requestId: updated.requestId, expectedSeatRev: 3 })
})

const opinion = 'api/kin/chat/second-opinion'
const sessionId = 'session'
const selectedBlock = { sessionId, seq: 3, messageId: 'multi', kind: 'assistant', blockIndex: 2 }
const chatProps = { visible: true, mode: 'full', sessionId, warmth: .5 }
function reviewChat() {
  const ctx = chatContext()
  const words = text => ({ type: 'text', text })
  const entry = (seq, type, data) => ({ type: 'persistent', event: { type, seq, time: task.started, data } })
  ctx.binding.eventSource.publish({ entries: [
    entry(1, 'user/message', { id: 'owner', source: { kind: 'user' }, content: [words('提问')] }),
    entry(2, 'user/message', { id: 'said', source: { kind: 'kin-said', text: '主动发言' } }),
    entry(3, 'assistant/message', { turn: 1, step: 1, message: { id: 'multi', content: [
      words('第一段'), { type: 'tool-call', name: 'kin_work', arguments: '{}' }, words('原文第二段'),
    ] } }),
    entry(4, 'assistant/message', { turn: 2, step: 1, interrupted: true, message: { id: 'cut', content: [words('中断')] } }),
    { type: 'transient', event: { time: task.started, data: { turn: 3, step: 1, attemptId: 'live', chunk: { type: 'text-delta', text: '流式片段' } } } },
  ] })
  return ui.createChat(ctx)
}
const opinionCalls = (f, action) => f.requests(opinion, 'POST').map(c => c.body).filter(b => b.action === action)
test('Chat offers review only on committed Kin text and restores a pending approval for the original block after remount', async t => {
  let review, reads = 0
  const approval = { approvalId: 'permission', role: '只读评阅', backend: 'codex-cli', model: 'model-test', approvalMode: 'human-approve' }
  const f = fixture(t, { ...homeRoutes, 'api/kin/orchestrator/status': { swarmEnabled: true, specialists: [expert] },
    [opinion]: ({ body }) => {
      switch (body.action) {
        case 'list': return { requests: body.selection.blockIndex === 2 && review ? [review] : [] }
        case 'start': return review = { requestId: body.requestId, specialistId: body.specialistId, state: 'running' }
        case 'status': return review = { ...review, approval }
        case 'approve':
          review = { ...review, approval: undefined, state: 'completed', runId: 'private',
            summary: fullPage, codePoints: 4002, truncated: true }
          return fail()
        case 'output': return ++reads === 1 ? { runId: 'wrong', text: '其他答卷' }
          : { runId: 'private', text: '复核', codePoints: 4002 }
        case 'tell':
          review.delivered = true
          return fail() // The host accepted it but the response did not arrive.
      }
    } })
  const Chat = reviewChat()
  await f.mount(Chat, chatProps)
  const buttons = hosts(f.tree, n => n.props['aria-label'] === '叫别的 Agent 看看')
  assert.equal(buttons.length, 3)
  assert.match(text(f.tree), /流式片段/)
  assert.deepEqual(opinionCalls(f, 'list').map(b => b.selection), [
    { sessionId, seq: 2, messageId: 'said', kind: 'kin-said' }, { ...selectedBlock, blockIndex: 0 }, selectedBlock,
  ])
  await f.click(buttons[2])
  await f.click(cls(label(f.tree, '选择复核专家'), 'kin-chip'))
  const scope = { sessionId, requestId: review.requestId }
  assert.ok(scope.requestId)
  assert.deepEqual(opinionCalls(f, 'start'), [{ action: 'start', requestId: scope.requestId, selection: selectedBlock, specialistId: 'neon' }])
  assert.deepEqual(opinionCalls(f, 'status'), [{ ...scope, action: 'status' }])
  assert.match(text(label(f.tree, '复核意见')), /等待批准/)
  await f.mount(Chat, chatProps)
  assert.match(text(label(f.tree, '复核意见')), /model-test · 人工审批/)
  await f.click('允许本次复核')
  assert.deepEqual(opinionCalls(f, 'approve'), [{ ...scope, action: 'approve', approvalId: approval.approvalId, allow: true }])
  assert.doesNotMatch(text(label(f.tree, '复核意见')), /等待批准|允许本次复核/)
  await f.click('展开全文')
  assert.match(text(label(f.tree, '复核意见')), /全文读取失败/)
  assert.doesNotMatch(text(f.tree), /其他答卷/)
  await f.click('展开全文')
  const read = { ...scope, action: 'output', offset: 4000 }
  assert.deepEqual(opinionCalls(f, 'output'), [read, read])
  assert.equal(text(cls(label(f.tree, '复核意见'), 'kin-list-scroll')), fullPage + '复核')
  await f.click('告诉 Kin')
  assert.match(text(label(f.tree, '复核意见')), /已告诉 Kin/)
  await f.mount(Chat, chatProps)
  assert.match(text(label(f.tree, '复核意见')), /已告诉 Kin/)
  assert.equal(tags(f.tree, 'button').filter(n => text(n) === '告诉 Kin').length, 0)
  assert.deepEqual(opinionCalls(f, 'tell'), [{ ...scope, action: 'tell' }])
  assert.equal(opinionCalls(f, 'start').length, 1)
})

test('a lost cancel receipt is reconciled on the same kin-said selection without a second cancellation', async t => {
  const review = { requestId: 'cancel-only', specialistId: 'neon', state: 'running' }
  const f = fixture(t, { ...homeRoutes, [opinion]: ({ body }) => {
    if (body.action === 'cancel') { review.state = 'cancelled'; return fail() }
    return { requests: body.selection?.kind === 'kin-said' ? [review] : [] }
  } })
  await f.mount(reviewChat(), chatProps)
  await f.click(btn(label(f.tree, '复核意见'), '取消'))
  assert.match(text(label(f.tree, '复核意见')), /已取消/)
  await f.mount(reviewChat(), chatProps)
  assert.match(text(label(f.tree, '复核意见')), /已取消/)
  assert.deepEqual(opinionCalls(f, 'cancel'), [{ sessionId, requestId: review.requestId, action: 'cancel' }])
  assert.deepEqual(opinionCalls(f, 'tell'), [])
})

test('Page windows compete for one notice, release unshown leases, ignore late show and open the acknowledged task', async t => {
  const notice = work + '/notice'
  const muted = 'kin:desktop-notify-muted'
  const target = { ...second, asks: [question] }
  const identity = { id: target.id, expectedGeneration: 2, eventId: question.askId }
  const notes = []
  let lease, acked = false, serial = 0
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const f = fixture(t, { ...homeRoutes, [config]: { ...team, swarmSentinel: true },
    [work]: ({ params }) => ({ ...page(params.has('id') ? [target] : [task]),
      notices: acked ? [] : [{ ...identity, kind: 'question' }] }),
    [room]: { workId: target.id, generation: 2, messages: [] },
    [notice]: ({ body: { action, windowId, claimId } }) => {
      if (lease?.expiresAt <= now) lease = undefined
      if (lease ? lease.windowId !== windowId || lease.claimId !== claimId : claimId || action !== 'claim') return fail(409)
      if (action === 'claim') return lease ??= { claimed: true, windowId, claimId: 'lease-' + ++serial, expiresAt: now + 1000 }
      lease = undefined
      acked = action === 'ack'
      return { ok: true }
    } })
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Notification')
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'Notification', previous)
    else delete globalThis.Notification
  })
  // Both Page instances share the fixture DOM and register their own polling listeners.
  setMaxListeners(32, document, window)
  globalThis.Notification = class {
    static permission = 'granted'
    constructor(title, options) { notes.push(this); this.body = options.body }
    close() { this.closed = true }
  }
  window.focus = t.mock.fn()
  const pages = [ui.createPage(chatContext()), ui.createPage(chatContext())]
  const actions = action => f.requests(notice, 'POST').map(c => c.body).filter(b => b.action === action)
  f.storage.set(muted, '1')
  await f.mount(() => ui.jsx('main', { children: pages.map(Page => ui.jsx(Page, {})) }))
  assert.equal(f.requests(notice).length, 0)
  f.storage.delete(muted)
  await f.poll()
  assert.equal(new Set(actions('claim').map(b => b.windowId)).size, 2)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].body, '有个问题等你回答')
  const first = lease
  f.storage.set(muted, '1')
  window.dispatchEvent(new Event('storage'))
  await f.flush()
  assert.deepEqual(actions('release'), [{ ...identity, windowId: first.windowId, claimId: first.claimId, action: 'release' }])
  assert.equal(notes[0].closed, true)
  f.storage.delete(muted)
  await f.poll()
  assert.equal(notes.length, 2)
  now = lease.expiresAt
  notes[1].onshow()
  await f.flush()
  assert.equal(notes[1].closed, true)
  assert.deepEqual(actions('ack'), [])
  await f.poll()
  const expired = lease
  // No show, close or release before the lease expires. A new claim can now win.
  now = expired.expiresAt
  await f.poll()
  assert.equal(notes.length, 4)
  assert.notEqual(lease.claimId, expired.claimId)
  notes[2].onshow()
  assert.deepEqual(actions('ack'), [])
  const final = lease
  notes[3].onshow()
  notes[3].onshow()
  await f.flush()
  assert.deepEqual(actions('ack'), [{ ...identity, windowId: final.windowId, claimId: final.claimId, action: 'ack' }])
  notes[3].onclick()
  await f.flush()
  assert.equal(window.focus.mock.callCount(), 1)
  assert.deepEqual(classes(f.tree, 'kin').map(n => n.props['data-section']).sort(), ['now', 'swarm'])
  assert.equal(text(tag(cls(f.tree, 'ks-room'), 'h2')), target.label)
  assert.match(text(cls(f.tree, 'ks-approval')), /用哪一份材料/)
  assert.ok(f.calls.some(c => c.url === work + '?id=' + target.id))
  assert.deepEqual(f.calls.filter(c => c.method === 'POST' && c.path !== notice).map(c => c.path), [])
})

test('World removes deleted memories immediately, keeps cleanup failure visible and reconciles the whole queue', async t => {
  const route = 'api/kin/memories/action'
  const memory = { id: 'memo-one', kind: 'fact', text: '仍在旧索引中的条目' }
  let status = { cleanup: 'complete' }
  const f = fixture(t, { 'api/kin/recall': { memories: [memory, { text: '独立条目' }] },
    [route]: ({ body }) => body.action === 'delete' ? { deleted: true, cleanup: 'pending', job_ids: ['job-one'] } : status })
  await f.mount(ui.World, { home, place: 'memories' })
  await f.change(label(f.tree, '回忆'), '条目')
  await f.key(label(f.tree, '回忆'), 'Enter')
  assert.ok(text(f.tree).includes(memory.text))
  await f.click('彻底删除')
  await f.click('确认彻底删除')
  assert.deepEqual(f.requests(route).at(-1).body, { action: 'delete', id: memory.id, kind: memory.kind })
  assert.match(text(f.tree), /正在清理关联内容/)
  await f.key(label(f.tree, '回忆'), 'Enter')
  assert.doesNotMatch(text(f.tree), /仍在旧索引中的条目/)
  assert.match(text(f.tree), /独立条目/)
  const tick = async () => {
    for (const fn of [...f.intervals]) fn()
    await f.flush()
  }
  status = { cleanup: 'pending', cleanup_error: '归档暂时不可写', job_ids: ['job-one'] }
  await tick()
  const job = { action: 'cleanup-status', job_ids: ['job-one'] }
  assert.deepEqual(f.requests(route).at(-1).body, job)
  assert.match(text(f.tree), /关联内容清理失败，归档暂时不可写/)
  status = { cleanup: 'complete' }
  await tick()
  assert.deepEqual(f.requests(route).slice(-2).map(c => c.body), [job, { action: 'cleanup-status' }])
  assert.doesNotMatch(text(f.tree), /正在清理关联内容|归档暂时不可写|刷新进度/)
})

test('Studio and Work hide stale progress, files and recipient controls throughout a blind round', async t => {
  const item = { ...progressing, blind: { completed: 1, total: 2 }, progress: '未揭晓内容',
    files: [{ name: 'draft.txt', path: 'draft.txt', size: 8 }] }
  const f = await studio(t, item)
  const sealed = () => {
    assert.match(text(f.tree), /盲评中 · 已完成 1\/2/)
    assert.doesNotMatch(text(f.tree), /未揭晓内容|校对材料|已核对目录|draft.txt|捎句话|开始下一轮/)
    assert.equal(f.requests(room).length, 0)
  }
  await f.click(label(f.tree, '任务详情与刷新'))
  sealed()
  assert.equal(classes(f.tree, 'ks-seat').length, 0)
  await f.mount(ui.Work)
  sealed()
  assert.equal(classes(f.tree, 'kin-room-toggle').length, 0)
})

for (const legacy of [false, true]) test((legacy ? 'Work' : 'Studio') + ' keeps the original tell after a lost receipt and a newer round', async t => {
  const item = { ...progressing, seatStates: [{ ...seat, seatRev: 4 }] }
  const f = fixture(t, { [config]: team, [work]: () => page([item]), 'api/kin/orchestrator/status': team,
    [room]: () => ({ workId: item.id, generation: item.generation, messages: [] }),
    [tell]: () => {
      item.generation++
      item.seatStates = [{ ...seat, seatRev: 5 }]
      return { ok: true }
    } })
  await f.mount(legacy ? ui.Work : ui.SwarmStudio, { initialWorkId: item.id })
  const draft = () => legacy ? tag(f.tree, 'input') : input(f)
  const send = async () => {
    const before = f.requests(tell, 'POST').length
    await f.click(legacy ? '发送' : '开始下一轮')
    assert.equal(f.requests(tell, 'POST').length, before + 1)
  }
  const latest = () => f.requests(tell, 'POST').at(-1).body
  if (legacy) await f.click('捎句话')
  else await address(f, 0)
  const message = legacy ? '@neon 再检查' : '再检查'
  await f.change(draft(), message)
  await send()
  const original = latest()
  assert.equal(original.expectedGeneration, 2)
  assert.equal(original.expectedSeatRev, 4)
  await f.poll()
  f.routes[tell] = () => { throw new TypeError('connection lost') }
  await send()
  assert.deepEqual(latest(), original)
  assert.equal(draft().props.value, message)
  await f.change(draft(), message + '一遍')
  f.routes[tell] = () => fail(409)
  await send()
  const edited = latest()
  assert.notEqual(edited.requestId, original.requestId)
  assert.equal(edited.expectedGeneration, 3)
  assert.equal(edited.expectedSeatRev, 5)
  f.routes[tell] = { sent: true }
  await send()
  assert.notEqual(latest().requestId, edited.requestId)
  assert.deepEqual(latest(), { ...edited, requestId: latest().requestId })
  assert.equal(draft().props.value, '')
})

test('completed non-swarm tasks allow continuing conversation in both Studio and Work', async t => {
  const doneSolo = { ...task, id: 'solo-done', swarm: false, state: 'done', generation: 1, result: '首轮报告已完成' }
  const f = await studio(t, doneSolo)
  assert.equal(hosts(composer(f), n => n.props['aria-label'] === '选择收件人' || n.props['aria-label'] === '@成员').length, 0)
  assert.equal(text(one(hosts(composer(f), n => n.props.role === 'status'), 'solo prompt')), '将沿用原工作区和产物继续新一轮对话。')
  assert.equal(text(cls(composer(f), 'ks-primary')), '继续下一轮')
  await f.change(input(f), { value: '请补充第二季度对比表', selectionStart: 10 })
  await f.click('继续下一轮')
  const sent = f.post(tell)
  assert.ok(sent.requestId)
  assert.deepEqual(sent, { id: 'solo-done', message: '请补充第二季度对比表', expectedGeneration: 1, requestId: sent.requestId })
  assert.equal(input(f).props.value, '')
  await f.mount(ui.Work)
  await f.click('捎句话')
  await f.change(tag(f.tree, 'input'), '再核对脚注')
  await f.click('发送')
  assert.equal(f.requests(tell, 'POST').at(-1).body.message, '再核对脚注')
})

test('Studio groups revealed blind batch speeches into a toggleable side-by-side stage and syncs 4-tier seat pills', async t => {
  const blindMsgs = [
    { seq: 10, generation: 2, batchId: 'batch_demo', seatIndex: 0, seatTotal: 2, seatOutcome: 'ok', runId: 'r1',
      specialistId: 'neon', kind: 'speech', message: '方案一结论', chain: ['neon'], artifact_ids: [], timestamp: task.started },
    { seq: 11, generation: 2, batchId: 'batch_demo', seatIndex: 1, seatTotal: 2, seatOutcome: 'ok', runId: 'r2',
      specialistId: 'astra', kind: 'speech', message: '方案二结论', chain: ['astra'], artifact_ids: [], timestamp: task.started },
  ]
  const f = await studio(t, progressing, blindMsgs)
  const group = cls(f.tree, 'ks-blind-group')
  assert.equal(group.props['aria-label'], '独立盲评对比')
  assert.equal(group.props['data-stacked'], undefined)
  assert.equal(classes(group, 'ks-blind-card').length, 2)
  assert.match(text(group), /各想各的 · 独立盲评 2 席.*方案一结论.*方案二结论/)
  await f.click('切为流式展开')
  assert.equal(cls(f.tree, 'ks-blind-group').props['data-stacked'], '')
  await f.click('切为并排对比')
  assert.equal(cls(f.tree, 'ks-blind-group').props['data-stacked'], undefined)
  await f.click('帮手与详情')
  const tiers = cls(f.tree, 'ks-seat-tiers')
  await f.click(btn(tiers, '全权'))
  assert.equal(tag(cls(f.tree, 'ks-seat'), 'select').props.value, 'yolo')
  assert.equal(btn(tiers, '全权').props['aria-pressed'], true)
  // v2 unified-tonal CSS contract: zero left accent stripes on selected task, zero hardcoded mustard approval card
  assert.doesNotMatch(css, /\.ks-task\[aria-current=true\]::before/)
  assert.doesNotMatch(css, /#fff1d7|#e5c792|#63421a/)
})

test('a number reverted while a different field is saving reaches the host before reload', async t => {
  const f = await settings(t)
  const route = 'api/kin/rhythm'
  const rhythm = { interactionSettleSeconds: 180, idleMinMinutes: 60, idleQuietMinutes: 120, enrichmentSettleMinutes: 90 }
  const first = Promise.withResolvers(), second = Promise.withResolvers()
  f.routes['api/kin/traits'] = { traits: [] }
  f.routes['api/kin/talk'] = { held: 0, replyChoice: 'always', energy: { enabled: false } }
  f.routes[route] = async ({ body }) => {
    if (!body) return { ...rhythm }
    if (body.interactionSettleSeconds === 200) await first.promise
    if (body.idleMinMinutes) await second.promise
    Object.assign(rhythm, body)
    return { saved: true }
  }
  await f.click('她自己')
  const blur = (i, value) => f.fire(tags(cls(f.tree, 'kin-rhythm-fields'), 'input')[i], 'onBlur', { target: { value } })
  await blur(0, '200')
  await blur(1, '70')
  first.resolve()
  await f.flush()
  assert.equal(rhythm.interactionSettleSeconds, 200)
  assert.equal(f.requests(route, 'POST').length, 2)
  await blur(0, '180')
  second.resolve()
  await f.flush()
  assert.equal(rhythm.interactionSettleSeconds, 180)
  assert.equal(rhythm.idleMinMinutes, 70)
  assert.equal(f.requests(route, 'POST').length, 3)
})

test('returned group IDs follow their draft rows across removal and insertion during save', async t => {
  const route = 'api/kin/people'
  const directory = { people: [{ id: 'person:person_a', name: '示例', accounts: {}, proactive: true }], groups: [], strangers: [] }
  const f = fixture(t, { [route]: directory, 'api/kin/impressions': { people: [] } })
  await f.mount(ui.People)
  const groups = () => hosts(f.tree, n => n.props['aria-label'] === '群名')
  for (const name of ['甲', '乙']) {
    await f.click('加一个群')
    await f.change(groups().at(-1), name)
  }
  const saving = Promise.withResolvers()
  f.routes[route] = ({ body }) => body ? saving.promise : directory
  await f.click('保存')
  const first = f.post(route)
  await f.click(hosts(f.tree, n => n.props['aria-label'] === '不再认识这个群')[0])
  await f.change(groups()[0], '乙改名')
  await f.click('加一个群')
  await f.change(groups()[1], '丙')
  saving.resolve({ ...first, groups: first.groups.map((g, i) => ({ ...g, id: 'group:g' + i })) })
  await f.flush()
  f.routes[route] = ({ body }) => body ? { ...body, groups: [body.groups[0], { ...body.groups[1], id: 'group:g2' }] } : directory
  await f.click('保存')
  const second = f.requests(route, 'POST').at(-1).body
  assert.deepEqual(second.groups.map(g => [g.id, g.name]), [['group:g1', '乙改名'], [undefined, '丙']])
})

test('Swarm Studio renders Kin note bubbles, clickable local file pills, @mention chips, compact blind cards, and plain previews', async t => {
  const workWithFile = {
    ...progressing,
    state: 'done',
    progress: undefined,
    result: '已请 @codex 和 @agy 完成核对，产出见 [swarm_check.md](</tmp/demo/works/abc/swarm_check.md>) 与 [pass_check.md](pass_check.md)，联系 dev@example.com 留存。',
    ended: '2026-12-21T11:12:00.000Z',
    recent: { seq: 11, runId: 'r2', specialistId: 'astra', message: '### 结论 用一个最小任务验证链路', kind: 'speech' },
    files: [
      { name: 'swarm_check.md', path: 'swarm_check.md', size: 505, mtimeMs: 1 },
      { name: 'pass_check.md', path: 'pass_check.md', size: 19, mtimeMs: 2 },
    ],
  }
  const blindMsgs = [
    { seq: 10, generation: 2, batchId: 'batch_demo', seatIndex: 0, seatTotal: 2, seatOutcome: 'ok', runId: 'r1',
      specialistId: 'neon', kind: 'speech', message: '方案一结论', chain: ['neon'], artifact_ids: [], timestamp: task.started },
    { seq: 11, generation: 2, batchId: 'batch_demo', seatIndex: 1, seatTotal: 2, seatOutcome: 'ok', runId: 'r2',
      specialistId: 'astra', kind: 'speech', message: '方案二结论', chain: ['astra'], artifact_ids: [], timestamp: task.started },
  ]
  const f = await studio(t, workWithFile, blindMsgs)
  // Left dock recent preview strips raw markdown heading prefixes
  assert.match(text(cls(f.tree, 'ks-dock-stack')), /最近 · 结论 用一个最小任务验证链路/)
  assert.doesNotMatch(text(cls(f.tree, 'ks-dock-stack')), /### 结论/)
  // Blind review header shows @mention badges for participating specialists
  const blindMentions = classes(cls(f.tree, 'ks-blind-head'), 'kin-rt-mention').map(text)
  assert.deepEqual(blindMentions, ['@Neon', '@Astra'])
  // Kin closing summary renders inside a Kin commander chat bubble with @mention pills and clean clickable file chips
  const kinBubbles = hosts(f.tree, n => n.type === 'article' && n.props['data-from'] === 'kin')
  assert.equal(kinBubbles.length, 1)
  const kinBubble = kinBubbles[0]
  assert.deepEqual(classes(kinBubble, 'kin-rt-mention').map(text), ['@Codex', '@Antigravity'])
  assert.doesNotMatch(text(kinBubble), /\/tmp\/demo\/works\/abc/)
  assert.match(text(kinBubble), /dev@example\.com/)
  const fileBtns = classes(kinBubble, 'kin-rt-file')
  assert.equal(fileBtns.length, 2)
  assert.deepEqual(fileBtns.map(b => [b.type, text(b)]), [['button', 'swarm_check.md'], ['button', 'pass_check.md']])
  const contents = { 'swarm_check.md': '蜂群核对结果', 'pass_check.md': '复核通过记录' }
  const route = work + '/file'
  f.routes[route] = ({ params }) => new Response(contents[params.get('file')])
  for (const [i, file] of workWithFile.files.entries()) {
    await f.click(fileBtns[i])
    const reads = f.requests(route, 'GET')
    assert.equal(reads.length, i + 1)
    assert.equal(reads[i].params.get('id'), workWithFile.id)
    assert.equal(reads[i].params.get('file'), file.path)
    const preview = cls(f.tree, 'ks-preview')
    assert.equal(preview.hostObj.open, true)
    assert.equal(text(tag(preview, 'h3')), file.path)
    assert.equal(text(cls(preview, 'kin-rt')), contents[file.path])
    await f.click(label(preview, '关闭'))
    assert.equal(classes(f.tree, 'ks-preview').length, 0)
  }
  // Compact blind card CSS enforces bounded side-by-side height without stretching short cards
  assert.match(css, /\.ks-blind-cards\s*\{[^}]*align-items:\s*start/)
  assert.match(css, /\.ks-blind-group:not\(\[data-stacked\]\)\s+\.ks-blind-card\s+\.ks-body\s*\{[^}]*max-height:/)
})

test('Swarm Studio RecipeChip refreshes automatically when recipeRevision advances and preserves saved state', async t => {
  const recipesRoute = 'api/kin/skills/recipes'
  let currentWork = {
    ...task,
    id: 'w-recipe',
    state: 'done',
    ended: '2026-12-21T11:15:00.000Z',
    result: '已完成整理。',
    recipeRevision: 1,
    files: [{ name: 'summary.md', path: 'summary.md', size: 120, mtimeMs: 1 }],
  }
  let readyRecipes = []
  const f = fixture(t, {
    [config]: team,
    [work]: () => page([currentWork]),
    [room]: ({ params }) => ({ workId: params.get('id'), generation: currentWork.generation, messages: [] }),
    [recipesRoute]: ({ method, body }) => method === 'POST'
      ? { name: 'saved-workflow-' + body.recipeId }
      : { recipes: [], readyRecipes },
  })
  await f.mount(ui.SwarmStudio, { initialWorkId: currentWork.id })
  assert.equal(f.requests(recipesRoute, 'GET').length, 1)
  assert.equal(tags(f.tree, 'button').some(b => text(b) === '沉淀为可复用 Skill'), false)

  // Polling api/kin/work with an unchanged recipeRevision must NOT trigger redundant recipe fetches.
  await f.poll()
  assert.equal(f.requests(recipesRoute, 'GET').length, 1)

  // When background correction detection finishes and bumps recipeRevision, RecipeChip re-fetches and appears.
  currentWork = { ...currentWork, recipeRevision: 2 }
  readyRecipes = [{ id: 'repeatable-doc-task' }]
  await f.poll()
  assert.equal(f.requests(recipesRoute, 'GET').length, 2)
  assert.equal(tags(f.tree, 'button').some(b => text(b) === '沉淀为可复用 Skill'), true)

  // Saving the recipe preserves the saved status even if recipeRevision later advances again.
  await f.click('沉淀为可复用 Skill')
  assert.equal(f.post(recipesRoute).recipeId, 'repeatable-doc-task')
  assert.match(text(f.tree), /已保存 Skill · saved-workflow-repeatable-doc-task/)

  currentWork = { ...currentWork, recipeRevision: 3 }
  readyRecipes = []
  await f.poll()
  assert.equal(f.requests(recipesRoute, 'GET').length, 2, 'already-saved chip does not re-fetch or wipe saved state')
  assert.match(text(f.tree), /已保存 Skill · saved-workflow-repeatable-doc-task/)
})

test('Swarm Studio RecipeChip hides cleanly when recipeRevision clears a false positive before save', async t => {
  const recipesRoute = 'api/kin/skills/recipes'
  let fpWork = {
    ...task,
    id: 'w-recipe-fp',
    state: 'done',
    ended: '2026-12-21T11:15:00.000Z',
    result: '已完成整理。',
    recipeRevision: 1,
    files: [{ name: 'summary.md', path: 'summary.md', size: 120, mtimeMs: 1 }],
  }
  let fpReady = [{ id: 'repeatable-doc-task' }]
  const f = fixture(t, {
    [config]: team,
    [work]: () => page([fpWork]),
    [room]: ({ params }) => ({ workId: params.get('id'), generation: fpWork.generation, messages: [] }),
    [recipesRoute]: () => ({ recipes: [], readyRecipes: fpReady }),
  })
  await f.mount(ui.SwarmStudio, { initialWorkId: fpWork.id })
  assert.equal(tags(f.tree, 'button').some(b => text(b) === '沉淀为可复用 Skill'), true)
  fpWork = { ...fpWork, recipeRevision: 2 }
  fpReady = []
  await f.poll()
  assert.equal(f.requests(recipesRoute, 'GET').length, 2)
  assert.equal(tags(f.tree, 'button').some(b => text(b) === '沉淀为可复用 Skill'), false)
})

test('live worker UX helpers format elapsed times, translate raw tool progress, and unify activeRuns with doing', () => {
  const baseMs = Date.parse('2026-12-28T10:00:00.000Z')
  assert.equal(ui.formatElapsed('2026-12-28T09:59:42.000Z', baseMs), '18 秒')
  assert.equal(ui.formatElapsed('2026-12-28T09:58:48.000Z', baseMs), '1 分 12 秒')
  assert.equal(ui.formatElapsed('2026-12-28T08:55:00.000Z', baseMs), '1 小时 05 分')
  assert.equal(ui.formatElapsed('invalid', baseMs), '')

  assert.equal(ui.formatWorkProgress('在用 work_host_find'), '正在查找本机材料')
  assert.equal(ui.formatWorkProgress('在用 work_call_specialist'), '正在调度专家处理')
  assert.equal(ui.formatWorkProgress('正在核对目录'), '正在核对目录')

  const merged = ui.activeWorkersOf({
    ...task,
    generation: 2,
    activeRuns: [
      { runId: 'stale', specialistId: 'astra', generation: 1, role: 'work', startedAt: task.started },
      { runId: 'run-1', specialistId: 'neon', generation: 2, role: 'work', startedAt: '2026-12-28T09:58:48.000Z', state: 'starting' },
    ],
    doing: [
      { runId: 'run-1', specialistId: 'neon', state: 'running', waits: [], progress: { text: '编辑文件', count: 2, at: baseMs } },
      { runId: 'run-2', specialistId: 'astra', state: 'parked', waits: [{ waitId: 'w1', requestId: 'r1', askedAt: baseMs, deadline: baseMs + 60_000, kind: 'peer', to: 'neon', question: '确认接口' }] },
    ],
  })
  assert.equal(merged.length, 2)
  assert.equal(merged[0].runId, 'run-1')
  assert.equal(merged[0].state, 'running')
  assert.equal(merged[0].stepText, '编辑文件 ×2')
  assert.equal(merged[0].startedAt, '2026-12-28T09:58:48.000Z')
  assert.equal(merged[1].runId, 'run-2')
  assert.equal(merged[1].phaseLabel, '等待回应')
  assert.match(merged[1].waitText, /等 Kin 转问 Neon/)

  assert.deepEqual(ui.activeWorkersOf({ ...task, state: 'done', activeRuns: [{ runId: 'r', specialistId: 'neon', generation: 2, role: 'work', startedAt: task.started }] }), [])
  assert.deepEqual(ui.activeWorkersOf({ ...task, blind: { completed: 1, total: 2 }, doing: [{ runId: 'r', specialistId: 'neon', state: 'running', waits: [] }] }), [])

  // When doing transitions phase (e.g. parked -> queued) without progress, stale activeRuns progress must not leak back.
  const transitioned = ui.activeWorkersOf({
    ...task,
    generation: 2,
    activeRuns: [
      { runId: 'run-q', specialistId: 'astra', generation: 2, role: 'work', startedAt: task.started, state: 'parked', progress: { text: '等待人工确认', count: 1, at: baseMs } },
      { runId: 'run-end', specialistId: 'neon', generation: 2, role: 'work', startedAt: task.started, state: 'running', progress: { text: '编辑文件', count: 1, at: baseMs } },
    ],
    doing: [
      { runId: 'run-q', specialistId: 'astra', state: 'queued', waits: [] },
      { runId: 'run-end', specialistId: 'neon', state: 'ended', waits: [] },
    ],
  })
  assert.equal(transitioned.length, 1)
  assert.equal(transitioned[0].runId, 'run-q')
  assert.equal(transitioned[0].state, 'queued')
  assert.equal(transitioned[0].phaseLabel, '排队中')
  assert.equal(transitioned[0].stepText, undefined)
})

test('SwarmStudio, Work, and Now display live active workers, commander fallback, roster indicators, adaptive polling, and reduced-motion rules', async t => {
  const startedAt = new Date(Date.now() - 72_000).toISOString()
  let liveItem = {
    ...task,
    started: startedAt,
    still: { running: true, since: startedAt, leadActive: true },
    activeRuns: [{ runId: 'run-live', specialistId: 'neon', generation: 2, role: 'work', startedAt, state: 'running', progress: { text: '编辑文件', count: 1, at: Date.now() } }],
    doing: [{ runId: 'run-live', specialistId: 'neon', state: 'running', role: 'work', startedAt, waits: [], progress: { text: '编辑文件', count: 1, at: Date.now() } }],
    progress: '在用 work_call_specialist',
  }
  const f = fixture(t, {
    ...homeRoutes,
    [config]: team,
    [work]: () => page([liveItem]),
    [room]: () => ({ workId: liveItem.id, generation: liveItem.generation, messages: [] }),
  })
  const delays = []
  const origSetInterval = window.setInterval
  window.setInterval = (fn, ms) => { delays.push(ms); return origSetInterval(fn, ms) }
  globalThis.setInterval = window.setInterval

  await f.mount(ui.SwarmStudio, { initialWorkId: liveItem.id })
  // Pinned live status banner shows active worker, phase, step, and elapsed time
  const bar = cls(f.tree, 'ks-live-bar')
  assert.match(text(bar), /专家正在工作中/)
  assert.match(text(bar), /Neon.*工作中.*编辑文件/)
  assert.match(text(bar), /已进行/)
  // Active specialist avatar in room roster has data-working; idle specialist does not
  const roster = cls(f.tree, 'ks-room-roster')
  const workingSpans = hosts(roster, n => n.type === 'span' && n.props['data-working'] !== undefined)
  assert.equal(workingSpans.length, 1)
  assert.equal(workingSpans[0].props['data-working'], 'running')
  // In-feed live worker card renders active worker cleanly (never "还没有消息")
  const workerCard = cls(cls(f.tree, 'ks-feed'), 'ks-live-worker')
  assert.match(text(workerCard), /Neon 正在执行任务/)
  assert.match(text(workerCard), /编辑文件/)
  assert.doesNotMatch(text(cls(f.tree, 'ks-feed')), /还没有消息/)
  // Sidebar task row marks running state
  assert.equal(cls(f.tree, 'ks-task').props['data-running'], '')
  // Active polling cadence speeds up to 1500ms while running
  assert.ok(delays.includes(1_500), 'expected fast 1500ms active polling cadence, saw: ' + JSON.stringify(delays))

  // When no specialist is running yet, Kin commander live state is shown with friendly tool progress
  liveItem = { ...liveItem, activeRuns: [], doing: [], progress: '在用 work_host_find' }
  await f.poll()
  assert.match(text(cls(f.tree, 'ks-live-bar')), /Kin · 总指挥.*正在查找本机材料/)
  assert.match(text(cls(cls(f.tree, 'ks-feed'), 'ks-live-worker')), /Kin · 总指挥正在统筹/)
  assert.doesNotMatch(text(cls(f.tree, 'ks-feed')), /还没有消息/)

  // When finished, live banner & worker card disappear and polling relaxes to idle cadence (6000ms/12000ms) without spurious refetches
  const workReqsBeforeDone = f.requests(work).length
  delays.length = 0
  liveItem = { ...liveItem, state: 'done', ended: new Date().toISOString(), still: undefined, progress: undefined, result: '已完成整理' }
  await f.poll()
  assert.equal(classes(f.tree, 'ks-live-bar').length, 0)
  assert.equal(classes(f.tree, 'ks-live-worker').length, 0)
  assert.ok(delays.includes(6_000) || delays.includes(12_000), 'expected relaxed idle cadence, saw: ' + JSON.stringify(delays))
  assert.equal(f.requests(work).length, workReqsBeforeDone + 1, 'interval change must not trigger duplicate immediate reload')

  // Work and Now also surface active specialists while running
  liveItem = {
    ...task,
    started: startedAt,
    still: { running: true, since: startedAt },
    activeRuns: [{ runId: 'run-live', specialistId: 'neon', generation: 2, role: 'work', startedAt, state: 'running', progress: { text: '编写单元测试', count: 1, at: Date.now() } }],
    doing: [{ runId: 'run-live', specialistId: 'neon', state: 'running', role: 'work', startedAt, waits: [], progress: { text: '编写单元测试', count: 1, at: Date.now() } }],
  }
  await f.mount(ui.Work)
  assert.match(text(cls(f.tree, 'kin-work-live')), /Neon.*工作中 · 编写单元测试/)

  await f.mount(ui.Now, { home, go() {}, workSummary: { items: [liveItem], summary: page([liveItem]).summary }, onOpenSwarm() {} })
  const nowSummary = cls(f.tree, 'kin-work-summary')
  assert.match(text(nowSummary), /她还在忙 1 件事/)
  assert.match(text(cls(nowSummary, 'kin-work-summary-live')), /Neon.*编写单元测试/)

  // Reduced-motion CSS disables pulse/spin animations cleanly
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.kin-studio\s+\*::after[^}]*animation:\s*none\s*!important/)
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*\.kin-live-dot[^}]*animation:\s*none\s*!important/)
})

test('useApi single-flight polling does not drop slow responses (> poll interval) while preserving stale protection on route change and manual reload', async t => {
  const startedAt = new Date(Date.now() - 10_000).toISOString()
  const runningItem = {
    ...task,
    started: startedAt,
    still: { running: true, since: startedAt, leadActive: true },
    activeRuns: [{ runId: 'run-slow', specialistId: 'neon', generation: 2, role: 'work', startedAt, state: 'running', progress: { text: '运行测试', count: 1, at: Date.now() } }],
    doing: [{ runId: 'run-slow', specialistId: 'neon', state: 'running', role: 'work', startedAt, waits: [], progress: { text: '运行测试', count: 1, at: Date.now() } }],
  }
  const doneItem = {
    ...task,
    started: startedAt,
    state: 'done',
    ended: new Date().toISOString(),
    still: undefined,
    activeRuns: [],
    doing: [],
    result: '慢响应也顺利完成',
  }
  let pendingSlow = null
  const f = fixture(t, {
    [config]: team,
    [work]: () => pendingSlow ? pendingSlow.promise : page([runningItem]),
    [room]: () => ({ workId: task.id, generation: task.generation, messages: [] }),
  })
  const delays = []
  const origSetInterval = window.setInterval
  window.setInterval = (fn, ms) => { delays.push(ms); return origSetInterval(fn, ms) }
  globalThis.setInterval = window.setInterval

  await f.mount(ui.SwarmStudio, { initialWorkId: task.id })
  assert.equal(classes(f.tree, 'ks-live-bar').length, 1)
  assert.ok(delays.includes(1_500))

  // Simulate api/kin/work taking longer than the 1.5s active poll interval before returning done.
  pendingSlow = Promise.withResolvers()
  const workBeforeSlow = f.requests(work).length
  // First interval tick starts the slow poll.
  for (const fn of [...f.intervals]) fn()
  await f.flush()
  assert.equal(f.requests(work).length, workBeforeSlow + 1)

  // Overlapping ticks and focus events while slow poll is still in flight must NOT supersede or drop it.
  for (const fn of [...f.intervals]) fn()
  for (const fn of [...f.intervals]) fn()
  window.dispatchEvent(new Event('focus'))
  await f.flush()
  assert.equal(f.requests(work).length, workBeforeSlow + 1, 'auto-polling must remain single-flight while a request is pending')

  // When the slow response finally settles with done, SwarmStudio transitions cleanly and relaxes polling cadence.
  delays.length = 0
  const slow = pendingSlow
  pendingSlow = null
  slow.resolve(page([doneItem]))
  await f.flush()
  assert.equal(classes(f.tree, 'ks-live-bar').length, 0)
  assert.match(text(f.tree), /慢响应也顺利完成/)
  assert.ok(delays.includes(6_000) || delays.includes(12_000), 'expected relaxed idle cadence after slow done response')
})

test('useApi preserves stale-response protection on explicit manual reload and in-place route changes', async t => {
  let staleA, freshA, routeB, hookReload, currentRoute = 'api/test/a'
  function Probe() {
    const res = ui.useApi(currentRoute, 1_500)
    hookReload = res.reload
    return ui.jsx('div', { className: 'probe-val', children: res.data?.label ?? 'empty' })
  }
  let routeACalls = 0
  const f = fixture(t, {
    'api/test/a': () => {
      routeACalls++
      if (routeACalls === 1) return { label: 'init-a' }
      if (routeACalls === 2) return (staleA = Promise.withResolvers()).promise
      return (freshA = Promise.withResolvers()).promise
    },
    'api/test/b': () => (routeB = Promise.withResolvers()).promise,
  })
  await f.mount(Probe)
  assert.equal(text(cls(f.tree, 'probe-val')), 'init-a')

  // 1. Background poll starts staleA; manual reload() supersedes it with freshA.
  for (const fn of [...f.intervals]) fn()
  await f.flush()
  assert.ok(staleA)
  const manual = hookReload()
  await f.flush()
  assert.ok(freshA)
  freshA.resolve({ label: 'manual-fresh' })
  await manual
  await f.flush()
  assert.equal(text(cls(f.tree, 'probe-val')), 'manual-fresh')
  // Older slow response arriving later must be dropped.
  staleA.resolve({ label: 'stale-poll' })
  await f.flush()
  assert.equal(text(cls(f.tree, 'probe-val')), 'manual-fresh')

  // 2. Switching route in place while a request for route A is pending drops route A's late response.
  staleA = null
  routeACalls = 1 // next call creates a new staleA
  for (const fn of [...f.intervals]) fn()
  await f.flush()
  assert.notEqual(staleA, null)
  const slowBeforeSwitch = staleA
  currentRoute = 'api/test/b'
  await f.render()
  assert.ok(routeB)
  routeB.resolve({ label: 'route-b' })
  await f.flush()
  assert.equal(text(cls(f.tree, 'probe-val')), 'route-b')
  slowBeforeSwitch.resolve({ label: 'stale-route-a' })
  await f.flush()
  assert.equal(text(cls(f.tree, 'probe-val')), 'route-b')
})
