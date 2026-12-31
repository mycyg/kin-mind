// npm run build, then node dev/check-living-glass.mjs [--shots-dir DIR]
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { bootDsh, kinDir, repo, signIn, stopDsh } from './env.mjs'

const require = createRequire(import.meta.url)
async function loadChromium() {
  try {
    const entry = process.env.KIN_TEST_PLAYWRIGHT_MODULE || require.resolve('playwright-core')
    const module = await import(entry)
    const chromium = module.chromium ?? module.default?.chromium
    if (!chromium?.launch) throw Error('Missing chromium.launch')
    return chromium
  } catch (cause) {
    throw Error('Cannot load Playwright. Install playwright-core or set KIN_TEST_PLAYWRIGHT_MODULE to the Playwright module entry file.', { cause })
  }
}
const chromium = await loadChromium()
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const executablePath = process.env.KIN_TEST_BROWSER || (existsSync(chrome) ? chrome : chromium.executablePath())
if (!existsSync(executablePath)) throw Error('Chrome/Chromium not found. Set KIN_TEST_BROWSER to the browser executable.')
if (!existsSync(join(kinDir, 'lib/index.js'))) throw Error('Missing Kin build. Run npm run build in kin before check:living-glass.')
const { values } = parseArgs({ options: { 'shots-dir': { type: 'string' } } })
const shots = values['shots-dir'] || process.env.KIN_LG_SHOTS_DIR
if (shots) mkdirSync(shots, { recursive: true })
const reply = '听，风铃响了。我们去湖边走走吧。'
const day = offset => new Date(Date.now() + offset * 86400000).toLocaleDateString('sv-SE')
const iso = minutes => new Date(Date.now() + minutes * 60000).toISOString()

function fixtures(data) {
  const write = (path, bytes) => {
    const file = join(data, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes)
    return file
  }
  const folder = join(data, '../works/lake')
  const file = write('../works/lake/route.md', '# 湖边路线\n从北岸到码头，经过风铃亭。')
  const task = { id: 'lake', session: 'lake-room', state: 'done', label: '湖边散步路线', generation: 1,
    started: iso(-35), ended: iso(-10), folder, result: '选好了一条沿湖小路。', files: [file], verifiedFiles: [file], swarm: true }
  const batchId = 'routes'
  const seat = { batchId, seatTotal: 2, seatOutcome: 'ok', sealed: true }
  const ev = { specialistId: 'reader', runId: 'north', seatSeq: 2, quote: '北岸有树荫' }
  const events = [
    { message: '一起选条适合散步的路线。' },
    { ...seat, seatIndex: 0, specialistId: 'reader', runId: 'north', message: '北岸有树荫，午后凉快。' },
    { ...seat, seatIndex: 1, specialistId: 'writer', runId: 'south', message: '从北岸走到码头，正好看夕阳。' },
    { message: '沿湖向西', weave: { batchId, generatedAt: iso(-11), consensus: '从北岸走到码头',
      claims: [{ id: 'c1', stance: 'agree', summary: '选择林荫路', seats: ['reader'], ev: [ev] }] } },
  ]
  write('swarm-state/rooms/lake/room.jsonl', events.map((e, i) => JSON.stringify({ seq: i + 1, timestamp: iso(-25 + i),
    generation: 1, specialistId: 'kin', runId: 'lead', kind: 'speech', chain: [], artifact_ids: [], ...e }) + '\n').join(''))
  write('memes/originals/dew.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
  write('memes/index.json', JSON.stringify({ items: { dew: { id: 'dew', state: 'ready', file: 'dew.png', description: '小露珠', tags: ['清晨'] } } }))
  return {
    'appearance.json': { preset: 'sakura', colorMode: 'system', surface: 'glass', defaultSection: 'now',
      wallpaper: null, wallpaperDisplay: { blur: 0, scrim: 45, position: 'center' },
      livingGlass: { scene: 'summer-1', followDate: false, holdHour: 13, weatherOverride: 'clear',
        manualLocation: { lat: 35.6762, lon: 139.6503, city: '东京', tz: 'Asia/Tokyo' } } },
    'calendar.json': {
      daily: [{ id: 'sketch', day: day(0), text: '画一页湖边速写', by: 'owner', at: iso(-10) }],
    },
    'work.json': { lake: task, wind: { ...task, id: 'wind', label: '整理风铃笔记', swarm: false, started: iso(-100), ended: iso(-60) } },
  }
}

async function seed(env) {
  const url = await Promise.race([env.url, wait(60000, null, { ref: false })])
  assert.ok(url, 'DSH startup timeout')
  const api = await signIn(url)
  assert.ok((await api.get('api/kin/home')).state)
  execFileSync(join(repo, 'core/.venv/bin/python'), [join(kinDir, 'dev/seed-living-glass.py'), env.dataDir], {
    env: { ...process.env, HOME: env.root, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: join(repo, 'core/src') },
  })
  for (const entry of [
    { at: iso(95), text: '去湖边看云' },
    { kind: 'routine', title: '给阳台浇水', rule: 'FREQ=DAILY;BYHOUR=17;BYMINUTE=30' },
    { kind: 'cycle', title: '更换滤芯', lastStart: day(-5), history: [-90, -61, -33, -5].map(day), priorDays: 28 },
  ]) {
    const res = await api.post('api/kin/calendar', { action: 'create', ...entry })
    assert.ok(res.saved, res.error)
  }
  return { url, api, env }
}

async function launch() {
  for (const driver of ['metal', 'swiftshader']) {
    const browser = await chromium.launch({ executablePath, args: ['--use-gl=angle', '--use-angle=' + driver,
      '--enable-webgl', '--ignore-gpu-blocklist', ...(driver === 'metal' ? [] : ['--enable-unsafe-swiftshader'])] })
    const tab = await browser.newPage()
    const renderer = await tab.evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2')
      return gl && gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info')?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)
    })
    await tab.close()
    if (renderer) {
      console.log(browser.version(), renderer)
      return browser
    }
    await browser.close()
  }
  throw Error('WebGL2 unavailable with Metal and SwiftShader. Set KIN_TEST_BROWSER to a WebGL2-capable Chrome or Chromium executable.')
}

async function run(browser, { url, api, env }, width, height) {
  const p = await browser.newPage({ viewport: { width, height }, isMobile: width === 390, hasTouch: width === 390 })
  p.setDefaultTimeout(12000)
  const errors = []
  const fail = msg => { errors.push(msg); console.error(msg) }
  p.on('console', m => { if (m.type() === 'error') fail(m.text()) })
  p.on('pageerror', e => fail(e.stack))
  const plates = new Set()
  p.on('response', r => {
    const path = new URL(r.url()).pathname
    if (r.status() >= 400) fail(r.status() + ' ' + path)
    if (r.ok() && path.startsWith('/api/kin/scene/plate/')) plates.add(path)
  })
  const loc = s => p.locator(s)
  const click = s => loc(s).click()
  const btn = name => p.getByRole('button', { name, exact: true })
  const desktop = width === 1440
  const kin = '.kin[data-shell="living-glass"]'
  const shown = s => loc(s).first().waitFor()
  const hidden = s => loc(s).first().waitFor({ state: 'hidden' })
  const has = (s, text) => loc(s).filter({ hasText: text }).first().waitFor()
  const label = (s, value) => loc(s).getByText(value, { exact: true }).first().click()
  const switchTab = name => p.getByRole('tab', { name, exact: true }).click()
  const nav = async view => {
    await click('.dock [aria-controls=view-' + view + ']')
    await shown(kin + '[data-view=' + view + ']')
    await wait(400)
  }
  const response = async (path, action, match = () => true) => {
    const [res] = await Promise.all([p.waitForResponse(r => new URL(r.url()).pathname === '/api/kin/' + path && match(r)), action()])
    assert.equal(res.status(), 200, path)
    return res
  }
  // Keep the host request in the check. Only substitute deterministic rows for rendering.
  const sampleList = (path, key, sample) => p.route('**/api/kin/' + path, async route => {
    const res = await route.fetch()
    if (res.status() !== 200) return route.fulfill({ response: res })
    const data = await res.json()
    if (!Array.isArray(data?.[key]) || (key === 'notes' && typeof data.enabled !== 'boolean')) {
      fail(path + ' returned an invalid list response')
      return route.fulfill({ response: res })
    }
    await route.fulfill({ response: res, json: { ...data, ...sample } })
  })
  let checks = 0
  async function layout(name) {
    const issues = await p.evaluate(() => {
      const ids = [...document.querySelectorAll('[id]')].map(el => el.id)
      const problems = ids.filter((id, i) => ids.indexOf(id) !== i)
      if (document.documentElement.scrollWidth > innerWidth + 2) problems.push('horizontal overflow')
      const selector = 'button,input:not([type=hidden]),textarea,select,summary,a[href]'
      for (const el of document.querySelectorAll('.kin :is(' + selector + ')')) {
        if (el.closest('[inert],[aria-hidden=true]') || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
        const box = el.getBoundingClientRect()
        const x = box.x + box.width / 2, y = box.y + box.height / 2
        const stack = document.elementsFromPoint(x, y)
        if (!stack.includes(el)) continue // clipped by a scroll container or inactive
        const above = stack[0]?.closest(selector)
        if (above && above !== el && !above.contains(el) && !el.contains(above) && !above.closest('[role=dialog],dialog,.tray')) {
          // Pages scroll behind the frosted dock. Check that a covered control can scroll clear of it.
          if (above.closest('.dock,.bead') && el.closest('.view')) {
            const scroll = []
            for (let node = el.parentElement; node; node = node.parentElement)
              if (node.scrollHeight > node.clientHeight) scroll.push([node, node.scrollTop])
            el.scrollIntoView({ block: 'center', behavior: 'instant' })
            const r = el.getBoundingClientRect()
            const reachable = el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
            for (const [node, top] of scroll) node.scrollTop = top
            if (reachable) continue
          }
          problems.push((el.ariaLabel || el.innerText).slice(0, 22) + ' under ' + (above.ariaLabel || above.innerText).slice(0, 22))
        }
      }
      return problems
    })
    assert.deepEqual(issues, [], name + ': ' + issues.join(', '))
    assert.deepEqual(errors, [])
    checks++
  }
  const shot = async name => {
    await wait(480)
    await layout(name)
    if (shots && name.includes(desktop ? '-desktop-' : width === 420 ? '-narrow-' : '-mobile-'))
      await p.screenshot({ path: join(shots, name + '.png') })
  }
  const openKin = async () => {
    if (!desktop) await btn('Open sidebar').click()
    await loc('[aria-label=KIN]:visible, [title=KIN]:visible').first().click()
    if (desktop && await btn('Collapse sidebar').isVisible()) await btn('Collapse sidebar').click()
    await shown(kin + '[data-webgl=on]')
    assert.equal(await loc(kin).getAttribute('data-webgl'), 'on')
    await wait(700)
  }
  const section = async name => {
    if (await btn('返回设置').isVisible()) await btn('返回设置').click()
    await label('.set-index', name)
    await has('.set-page', name)
  }
  const save = async () => {
    await label('.tray[data-on] .tray-row', '保存')
    await shown('.tray[data-saved]')
    await hidden('.tray[data-on]')
    return (await api.get('api/kin/appearance')).livingGlass
  }

  // The canvas is discarded at composition. Observe the final blit once, before returning to Chrome.
  async function pixels(name, previous) {
    await shown(kin + '[data-webgl=on]:not([data-turning])')
    await wait(1100)
    const bytes = Buffer.from(await loc('#world').evaluate(canvas => new Promise((resolve, reject) => {
      if (!canvas.checkVisibility({ opacityProperty: true, visibilityProperty: true })) throw Error('World canvas is hidden')
      const gl = canvas.getContext('webgl2')
      const blit = gl.blitFramebuffer
      const timer = setTimeout(() => { delete gl.blitFramebuffer; reject(Error('No frame presented')) }, 5000)
      gl.blitFramebuffer = function (...args) {
        blit.apply(this, args)
        if (gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)) return
        clearTimeout(timer)
        delete gl.blitFramebuffer
        const ctx = document.createElement('canvas').getContext('2d')
        ctx.drawImage(canvas, 0, 0, 96, 54)
        resolve(Array.from(ctx.getImageData(0, 0, 96, 54).data))
      }
    })))
    checkPixels(name, bytes, previous)
    return bytes
  }

  function checkPixels(name, bytes, previous) {
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
    let sum = 0, square = 0
    const colors = new Set()
    for (let i = 0; i < bytes.length; i += 4) {
      assert.equal(bytes[i + 3], 255)
      colors.add(bytes.readUIntBE(i, 3))
      const luma = (bytes[i] + 2 * bytes[i + 1] + bytes[i + 2]) / 4
      sum += luma
      square += luma ** 2
    }
    const n = bytes.length / 4
    const sd = Math.sqrt(square / n - (sum / n) ** 2)
    console.log(width, name, hash, 'colors', colors.size, 'sd', sd.toFixed(2))
    assert.ok(colors.size > 100 && sd > 3, name + ' blank')
    if (previous) checkDelta(name, bytes, previous)
  }

  function checkDelta(name, bytes, previous) {
    assert.equal(bytes.length, previous.length)
    let diff = 0, changed = 0
    for (let i = 0; i < bytes.length; i += 4) {
      const delta = [0, 1, 2].reduce((n, k) => n + Math.abs(previous[i + k] - bytes[i + k]), 0) / 3
      diff += delta
      if (delta > 5) changed++
    }
    const n = bytes.length / 4
    console.log(width, name, 'MAE', (diff / n).toFixed(2), 'changed', changed)
    assert.ok(!bytes.equals(previous) && changed > n * .1, name + ' barely changed')
  }

  // Sample the composed page at the upper side margins, clear of the dial, cards and dock.
  async function backgroundPixels() {
    const box = await loc('#world').boundingBox()
    const png = await p.screenshot({ type: 'png', scale: 'css', clip: { ...box, height: Math.floor(box.height * .4) } })
    return Buffer.from(await p.evaluate(async encoded => {
      const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0))
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      const ctx = document.createElement('canvas').getContext('2d')
      ctx.drawImage(image, 4, 0, 24, image.height, 0, 0, 24, 108)
      ctx.drawImage(image, image.width - 28, 0, 24, image.height, 24, 0, 24, 108)
      image.close()
      return Array.from(ctx.getImageData(0, 0, 48, 108).data)
    }, png.toString('base64')))
  }

  async function graphics() {
    const scenes = new Map()
    const clearScene = async id => {
      const world = await pixels(id + ' clear 13')
      for (const file of ['S.webp', 'D.webp'])
        assert.ok(plates.has('/api/kin/scene/plate/' + id + '/' + file), id + ' missing ' + file)
      const background = await backgroundPixels()
      checkPixels(id + ' screenshot', background)
      for (const [other, sample] of scenes) {
        checkDelta(id + ' vs ' + other + ' WebGL', world, sample.world)
        checkDelta(id + ' vs ' + other + ' screenshot', background, sample.background)
      }
      scenes.set(id, { world, background })
      return world
    }
    await has('.kept-sign', '13:00')
    await clearScene('summer-1')
    await shot(desktop ? '01-desktop-presence-summer' : width === 420 ? '11-narrow-420-presence' : '12-mobile-390-presence')
    await nav('settings')
    await section('场景与天气')
    const weather = loc('button[aria-label="模拟天气"]')
    const menu = loc('.menu:not([data-gone]):not([data-finder])')
    await weather.scrollIntoViewIfNeeded()
    await weather.click()
    await shown('.menu:not([data-gone]):not([data-finder])')
    await wait(250)
    let weatherOptions = await menu.locator('.menu-item:not([aria-haspopup])').count()
    const weatherGroups = await menu.locator('.menu-item[aria-haspopup="true"]').count()
    for (let i = 0; i < weatherGroups; i++) {
      await menu.locator('.menu-item[aria-haspopup="true"]').nth(i).click()
      await shown('.menu:not([data-gone]):not([data-finder]) .menu-back')
      await wait(200)
      weatherOptions += await menu.locator('.menu-item:not([aria-haspopup])').count()
      await menu.locator('.menu-back').click()
      await hidden('.menu:not([data-gone]):not([data-finder]) .menu-back')
      await wait(200)
    }
    assert.equal(weatherOptions, 36)
    await p.keyboard.press('Escape')
    await hidden('.menu:not([data-gone]):not([data-finder])')
    assert.equal(await loc('.site').count(), 6)
    const pickWeather = async name => {
      await weather.scrollIntoViewIfNeeded()
      await weather.click()
      await shown('.menu:not([data-gone]):not([data-finder]) .menu-find')
      await wait(200)
      await menu.locator('.menu-find').fill(name)
      await menu.locator('.menu-item').filter({ has: p.locator('.menu-text', { hasText: new RegExp('^' + name + '$') }) }).first().click()
      await hidden('.menu:not([data-gone]):not([data-finder])')
    }
    await pickWeather('暴雨')
    await label('.tray[data-on] .tray-row', '撤销')
    assert.equal((await weather.innerText()).trim(), '晴')
    await hidden('.tray[data-on]')
    const changeScene = async (id, title) => {
      await loc('.site').filter({ hasText: title }).click()
      const saved = await save()
      assert.equal(saved.scene, id)
      assert.equal(saved.weatherOverride, 'clear')
      await nav('presence')
      return clearScene(id)
    }
    const changeWeather = async (name, slug) => {
      await nav('settings')
      await pickWeather(name)
      const saved = await save()
      assert.equal(saved.weatherOverride, slug)
      assert.equal((await weather.innerText()).trim(), name)
      await nav('presence')
    }
    for (const [id, title] of [['spring-1', '蒲公英小径'], ['spring-2', '春风花野'], ['summer-2', '白桦林道']]) {
      await changeScene(id, title)
      await nav('settings')
    }
    const autumn = await changeScene('autumn-1', '银杏长廊')
    await changeWeather('暴雨', 'storm_rain')
    const rain = await pixels('autumn-1 storm_rain 13', autumn)
    await shot('02-desktop-scene-autumn-rain')
    await changeWeather('暴雪', 'blizzard')
    await pixels('autumn-1 blizzard 13', rain)
    await changeWeather('晴', 'clear')
    await nav('settings')
    await changeScene('winter-1', '雪湖灯火')
    assert.equal(scenes.size, 6)
    await changeWeather('暴雪', 'blizzard')
    const orbit = loc('.orbit')
    const box = await orbit.boundingBox()
    const move = h => p.mouse.move(box.x + box.width * (.5 - .37 * Math.sin(h * Math.PI / 12)),
      box.y + box.height * (.5 + .37 * Math.cos(h * Math.PI / 12)), { steps: 6 })
    let previous
    for (const h of [6, 13, 22]) {
      await move(h - 1)
      await p.mouse.down()
      await move(h)
      await p.waitForFunction(target => {
        const el = document.querySelector('.orbit')
        const val = Number(el?.getAttribute('aria-valuenow'))
        return Number.isFinite(val) && Math.abs(val - target) <= 25
      }, h * 60)
      const minute = Number(await loc('.orbit').getAttribute('aria-valuenow'))
      const hm = [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':')
      assert.equal((await loc('.orbit').getAttribute('aria-valuetext')).split('，')[0], hm)
      previous = await pixels('winter-1 blizzard ' + h, previous)
      if (h === 22) await shot('03-desktop-scene-winter-snow-night')
      await p.mouse.up()
      await p.keyboard.press('Escape')
    }
    await has('.kept-sign', '暴雪')
  }

  async function presence() {
    const point = await loc('.cockpit').evaluate(el => {
      const box = el.getBoundingClientRect()
      for (let y = box.y + 15; y < box.bottom; y += 18) for (let x = box.x + 15; x < box.right; x += 18) {
        const target = document.elementFromPoint(x, y)
        if (el.contains(target) && !target.closest('button,a,input,textarea,[role=slider],.inst,.wave-bar,.where,.orbit,.eclipse')) return { x, y }
      }
    })
    assert.ok(point)
    await p.mouse.move(point.x, point.y)
    await p.mouse.down()
    await shown('.kin[data-outlook]')
    await p.mouse.up()
    await hidden('.kin[data-outlook]')
    for (const [card, name, terms] of [
      ['thought', '她在想', ['和她聊聊', '下次思考', /\d+.*后/]],
      ['weather', '她的心情', ['情绪效价', /精力\s*\d+/, /无聊\s*\d+/, /亲密\s*\d+/]],
      ['self', '你的状态', ['今天别猜我', '负荷', '陪伴']],
      ['next', '接下来', ['去湖边看云', '做一串玻璃风铃', '打开日历册']],
    ]) {
      if (await loc('.where').isVisible()) {
        await loc('.where-dots i[data-says="' + name + '"]').click()
        await wait(450)
      }
      await click('.inst-' + card + ' .inst-open')
      if (card === 'weather') await loc('.unfold-shell details summary').filter({ hasText: '更多详情' }).click()
      for (const term of terms) await has('.unfold-shell', term)
      if (card === 'weather') {
        await shot('04-desktop-presence-unfold')
        // An inert dock cannot intercept clicks but can still paint over the modal.
        assert.ok(await loc(kin).evaluate(root => {
          const z = s => Number(getComputedStyle(root.querySelector(s)).zIndex)
          return z('.unfold') > Math.max(z('.sheet'), z('.dock'))
        }), 'sheet or dock covers the open card')
      }
      await btn('关闭').click()
      await hidden('.unfold-shell')
    }
    await click('.kept-sign .kept-words')
    await has('.unfold-shell', '往后一天')
    assert.equal(await loc('.unfold-shell .sky-band').isVisible(), true)
    const forecast = loc('.unfold-shell .sky-band')
    assert.ok(Number(await forecast.getAttribute('aria-valuemax')) >= 23)
    for (let i = 0; i <= Number(await forecast.getAttribute('aria-valuemax')); i++) await forecast.press('ArrowRight')
    assert.equal(await forecast.getAttribute('aria-valuenow'), await forecast.getAttribute('aria-valuemax'))
    await btn('关闭').click()
    await hidden('.unfold-shell')
    console.log(width, 'presence, outlook, forecast')
  }

  async function dialogue() {
    const menu = loc('.menu:not([data-gone]):not([data-finder])')
    await shown('[data-detent=peek]')
    await click('button.eclipse-face')
    await shown('[data-detent=half]')
    await p.getByLabel('这段对话').click()
    await shown('.menu:not([data-gone]):not([data-finder])')
    await menu.getByText('放大', { exact: true }).click()
    await shown('[data-detent=full]')
    const question = '想去湖边散步吗？'
    await p.getByLabel('写给 Kin').fill(question)
    await click('.composer button.send')
    await has('.turn[data-from=me]', question)
    const turn = loc('.turn[data-from=kin]').last()
    await turn.getByText(reply).waitFor({ timeout: 20000 })
    const openTurnMenu = async () => {
      const more = turn.getByLabel('她这句话')
      if (await more.isVisible()) await more.click()
      else await turn.click({ button: 'right' })
      await shown('.menu:not([data-gone]):not([data-finder])')
      await wait(200)
    }
    await openTurnMenu()
    const provenance = await response('chat/provenance', () => menu.getByText('她想起了什么', { exact: true }).click())
    const { items, spans, messageId } = await provenance.json()
    assert.ok(messageId && Array.isArray(items) && Array.isArray(spans))
    assert.equal(new URL(provenance.url()).searchParams.get('messageId'), messageId)
    await hidden('.menu:not([data-gone]):not([data-finder])')
    await has('.kin', items.length ? /想起了/ : /没用到以前的记忆/)
    await openTurnMenu()
    await has('.menu:not([data-gone]):not([data-finder])', '记错了')
    await menu.getByText('听听别人怎么说', { exact: true }).click()
    await has('.menu:not([data-gone]):not([data-finder])', '配置帮手')
    await p.keyboard.press('Escape')
    await wait(150)
    await p.keyboard.press('Escape')
    await hidden('.menu:not([data-gone]):not([data-finder])')
    if (width === 390) await shot('13-mobile-390-dialogue')

    // Normal messages use a structured envelope. The ephemeral lane streams plain text.
    const port = env.mock.port
    await env.mock.close()
    const whisper = '把这阵风留在窗雾里，就一会儿。'
    env.mock = await startMockLlmServer({ port, sequence: ['slow_success'], successText: whisper,
      chunkSize: 2, chunkDelayMs: 90, repeatLast: true })
    await p.getByLabel('这段对话').click()
    await shown('.menu:not([data-gone]):not([data-finder])')
    await menu.locator('.menu-item', { hasText: '悄悄话' }).first().click()
    await p.getByLabel('给 Kin 的悄悄话').fill('听到风声了吗？')
    const send = response('chat/ephemeral', () => click('.composer button.send'))
    const sse = await send
    assert.match(sse.headers()['content-type'], /^text\/event-stream/)
    await has('.turn[data-whisper][data-from=kin]', whisper)
    await shot('05-desktop-dialogue-shutter')
    await btn('退出悄悄话').click()
    await hidden('.turn[data-whisper]')
    await has('.transcript', reply)
    assert.ok(!(await loc('.transcript').innerText()).includes(whisper))
    await btn('收起对话').click()
    await shown('[data-detent=peek]')
    console.log(width, 'dialogue, provenance, memory, second opinion, whisper')
  }

  async function almanac() {
    const menu = loc('.menu:not([data-gone]):not([data-finder])')
    await nav('almanac')
    await switchTab('日子')
    for (const text of ['画一页湖边速写', '给阳台浇水', '更换滤芯', '大约 28 天一轮', '前后差两天', '做一串玻璃风铃', '想弄清湖上的云'])
      await has('.almanac-days', text)
    await loc('#view-almanac').evaluate(el => el.scrollTop = 0)
    await shot('06-desktop-almanac-days')
    await loc('.cal-month[data-here] .cell:not([data-today]):not([data-out])').first().click()
    await shown('.cal-month[data-here] .cell[aria-selected=true]:not([data-today])')
    await click('.cal-month[data-here] .cell[data-today]')
    await loc('.routines .more').first().click()
    await shown('.menu:not([data-gone]):not([data-finder])')
    await response('calendar', () => menu.getByText('跳过下一次', { exact: true }).click())
    await hidden('.menu:not([data-gone]):not([data-finder])')
    assert.ok((await api.get('api/kin/calendar')).routines[0].skippedAt)
    const moment = '银杏树下的午后笔记-seed-moment-42'
    await sampleList('window-notes', 'notes', {
      enabled: true, notes: [{ id: 'note_42', created_at: iso(-20), summary: moment }],
    })
    await switchTab('书页')
    const pickShelf = async name => {
      await click('.pages-kind')
      await shown('.menu:not([data-gone]):not([data-finder])')
      await wait(150)
      await menu.locator('.menu-item').filter({ has: p.locator('.menu-text', { hasText: new RegExp('^' + name + '$') }) }).first().click()
      await hidden('.menu:not([data-gone]):not([data-finder])')
    }
    for (const [name, term] of [['手作', '湖边来信'], ['探索', '山谷里的回声'], ['表情包', '小露珠'],
      ['日记', '第一班渡船'], ['时光信', '还记得码头的风铃吗'], ['梦境', '梦见月亮'], ['便签', moment], ['性格', '爱听雨']]) {
      await pickShelf(name)
      if (name === '便签') {
        await loc('.shelf .leaf[data-paper="note"]').getByText(term, { exact: true }).waitFor()
        assert.equal(await p.getByRole('tab', { name: '书页', exact: true }).getAttribute('aria-selected'), 'true')
      } else if (name === '时光信') {
        await shown('.leaf[data-paper=letter]:not([data-opened])')
      } else {
        await has('.leaf', term)
      }
      if (name === '表情包') await loc('.leaf img').first().evaluate(img => img.decode())
      if (name === '梦境') await shot('07-desktop-almanac-pages')
      if (name === '手作' || name === '时光信') {
        await (name === '时光信' ? loc('.leaf[data-paper=letter][data-opened]') : loc('.leaf').filter({ hasText: term })).first().click()
        await has('.reader', name === '手作' ? '玻璃风铃留住了夏天' : '还记得码头的风铃吗')
        await btn('关闭').click()
        await hidden('.reader')
      }
      await layout(name)
    }
    const memory = '秋天在湖边拾起一片银杏叶-seed-recall-99'
    await sampleList('recall', 'memories', {
      memories: [{ id: 'mem_99', text: memory, at: iso(-90), who: 'Kin', basis: null, revision: 1 }],
    })
    await switchTab('记忆')
    await loc('[aria-label="想找哪件事"]').fill('湖边')
    const recall = await response('recall', () => loc('[aria-label="想找哪件事"]').press('Enter'),
      r => r.request().postDataJSON()?.query === '湖边')
    assert.equal(recall.request().postDataJSON().query, '湖边')
    assert.deepEqual((await recall.json()).memories.map(m => m.text), [memory])
    await has('.mem-list', memory)
    assert.doesNotMatch(await loc('.mem-sheet').innerText(), /没记下什么/)
    if (await loc('.mem-about').isVisible()) {
      await click('.mem-about')
      await shown('.menu:not([data-gone]):not([data-finder])')
      await p.keyboard.press('Escape')
      await hidden('.menu:not([data-gone]):not([data-finder])')
    }
    await has('.mem-side', /今晚/)
    await layout('memory')
    await switchTab('人物')
    if (!desktop) {
      await loc('.person-row').filter({ hasText: '你' }).first().click()
      await wait(300)
    }
    for (const term of ['她眼里的你', '收集明信片', '喜欢清晨的湖', '初夏去过码头', '最近在画云']) await has('#view-almanac', term)
    await loc('.person-details .fold-head').click()
    await shown('.person-details[data-open]')
    await loc('#view-almanac').evaluate(el => el.scrollTop = 0)
    await shot('08-desktop-almanac-people')
    console.log(width, 'almanac, skip-next, 8 shelves, recall, topics, sleep, impressions, contact')
  }

  async function studio() {
    const words = s => new RegExp([...s].map(c => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\u2060?'))
    await nav('studio')
    await has('.rail', words('整理风铃笔记'))
    await loc('.task-open').filter({ hasText: words('湖边散步路线') }).click()
    await has('.feed', words('一起选条适合散步的路线'))
    await shown('.answers[data-sealed] .frost')
    const unsealed = await response('work/unseal', () => btn('揭晓结果').click())
    assert.equal((await unsealed.json()).batchId, 'routes')
    await has('.blind', words('选择林荫路'))
    await has('.blind', words('北岸有树荫'))
    await shot('09-desktop-studio-room')
    if (await loc('#room-inspect').isVisible()) await click('#room-inspect')
    else {
      await click('.room-more')
      const menu = loc('.menu:not([data-gone]):not([data-finder])')
      await shown('.menu:not([data-gone]):not([data-finder])')
      await menu.locator('.menu-item').filter({ has: p.locator('.menu-text', { hasText: /^结果$/ }) }).first().click()
      await hidden('.menu:not([data-gone]):not([data-finder])')
    }
    await has('.inspector', '留下的文件')
    await has('.inspector .result', 'route.md')
    await click('.inspector .result')
    await has('.inspector', '经过风铃亭')
    await btn('收起结果').click()
    await hidden('.inspector')
    if (!desktop) await btn('返回列表').click()
    await click('#new-task')
    await shown('.launch textarea')
    await loc('.launch-back').click()
    await hidden('.launch')
    console.log(width, 'studio, blind, weave, file, launch')
  }

  async function settings() {
    await nav('settings')
    const names = ['人设与功能', '作息与回复', '场景与天气', '外观与字体', '通道与语音',
      '微信归档', '手机与外接工具', '模型配置', '协作与帮手', '状态与维护']
    for (const name of names) {
      await section(name)
      await wait(350)
      await layout(name)
      assert.equal(await loc('.set-page [role=alert]:visible').count(), 0, name)
    }
    if (await btn('返回设置').isVisible()) await btn('返回设置').click()
    await p.keyboard.press('/')
    await shown('[aria-label="搜索设置"]:focus')
    const input = p.getByLabel('搜索设置')
    await input.fill('场景选择')
    await shown('.set-index.found button')
    assert.equal(await loc('.set-index button').count(), 1)
    await input.press('Enter')
    await shown('.sites')
    await shot('10-desktop-settings')
    await section('外观与字体')
    await label('.ways', '自定义颜色')
    const drops = loc('.glass-drop')
    assert.equal(await drops.count(), 12)
    for (const i of [1, 5, 10]) {
      await drops.nth(i).click()
      assert.equal(await drops.nth(i).getAttribute('aria-checked'), 'true')
    }
    const letters = loc('.panes.letters button')
    const manifest = await api.get('api/kin/scene/manifest')
    const expectedLetters = ['晴日手笺', '霞鹜文楷', '纯净黑体',
      ...(manifest?.fonts?.['muyao-softbrush'] ? ['沐光手笺'] : []),
      ...(manifest?.fonts?.['muyao-suixin'] ? ['随心手写'] : [])]
    for (const name of expectedLetters) assert.equal(await letters.filter({ hasText: name }).count(), 1)
    await letters.filter({ hasText: '霞鹜文楷' }).click()
    const prefs = await save()
    assert.equal(prefs.colourWay, 'own')
    assert.equal(prefs.fontPack, 'wenkai')
    await shown(kin + '[data-font-pack=wenkai]')
    await response('appearance', () => label('[data-id=shell]', '切换为经典版'))
    await shown('.kin-stage .kin-shell-switch')
    assert.equal((await api.get('api/kin/appearance')).uiShell, 'classic')
    await response('appearance', () => click('.kin-shell-switch'))
    await shown(kin)
    assert.equal((await api.get('api/kin/appearance')).uiShell, 'living-glass')
    assert.ok(!new URL(p.url()).searchParams.has('shell'))
    await p.reload()
    await openKin()
    await shown(kin + '[data-font-pack=wenkai]')
    const [display, voice, numeral] = await loc(kin).evaluate(e =>
      ['display', 'voice', 'numeral'].map(role => getComputedStyle(e).getPropertyValue('--font-' + role).trim()))
    assert.match(display, /WenKai/)
    assert.match(voice, /WenKai/)
    assert.doesNotMatch(display + ',' + voice, /Songti|STSong|SimSun|FangSong|(?<!-)\bserif\b/i)
    assert.ok(numeral)
    await layout('persisted shell')
    console.log(width, '10 settings, search, drafts, swatches, font, shell reload')
  }

  try {
    await p.goto(url)
    await p.goto(new URL('/?shell=living-glass', url).href)
    await btn('Continue').click()
    await openKin()
    await graphics()
    await presence()
    await dialogue()
    await almanac()
    await studio()
    await settings()
    await click('button.eclipse-face')
    await has('.transcript', reply)
    // Open-Meteo has no warning feed. Exercise the alert separately, after the live flows.
    await p.route('**/api/kin/ambient', async route => {
      const res = await route.fetch()
      assert.equal(res.status(), 200)
      const warning = { id: 'lake', typeName: '大风', headline: '湖面大风预警', severity: 'moderate', levelLabel: '黄色' }
      await route.fulfill({ response: res, json: { ...await res.json(), warnings: [warning] } })
    })
    await p.reload()
    await openKin()
    await has('.kept-sign', '湖面大风')
    await click('.kept-sign .kept-words')
    await has('.unfold-shell', '湖面大风')
    await btn('关闭').click()
    await hidden('.unfold-shell')
    console.log(width, 'synthetic warning, PASS', checks, 'layout checks')
  } catch (error) {
    console.error(width, (await loc('body').innerText()).slice(-500))
    console.error(width, error.message.slice(0, 900))
    if (shots) await p.screenshot({ path: join(shots, 'failure-' + width + '.png') })
    throw error
  } finally {
    await p.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {})
    await p.close()
  }
  assert.deepEqual(errors, [])
}

mkdirSync(join(repo, '.dev'), { recursive: true })
const browser = await launch()
try {
  const results = await Promise.allSettled([[1440, 900], [420, 840], [390, 844]].map(async ([width, height]) => {
    const root = mkdtempSync(join(repo, '.dev/lg-'))
    let env
    try {
      env = await bootDsh({ name: root.split('/').at(-1), fresh: false, pace: 1, mockText: reply, kinFiles: fixtures(join(root, 'kin-data')) })
      await run(browser, await seed(env), width, height)
    } finally {
      if (env) await stopDsh(env)
      rmSync(root, { recursive: true, force: true })
    }
  }))
  for (const result of results) if (result.status === 'rejected') throw result.reason
} finally { await browser.close() }
