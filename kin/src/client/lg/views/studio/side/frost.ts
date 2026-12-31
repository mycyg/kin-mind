/* Frost on the inside of the panes of a sealed round: milk with the light of the place in it, and behind it the shadow of
   writing. All panes are one sheet of glass. The light clears them from its own side, or a finger wipes them, and the words
   that come through stand where they stood all the time. */
import { livePaneOf, mix, rgba } from '../../../art/index.js'
import type { LivePane, Palette } from '../../../art/index.js'
import { ambientStore } from '../../../store.js'
import { isReducedMotion } from '../../../ui/motion.js'
import { DISSOLVE } from '../room/softly.js'

/** One cell of the hole is so many pixels wide. */
const CELL = 3
/** How wide the melting edge is and how ragged, as shares of the whole way. */
const SOFT = .17
const RAGGED = .3
const SPAN = 1500
const CLOSING = 520
/** As far as the light comes before it is certain that the words are there. */
const THRESHOLD = .14
/** What stands behind the milk while nobody may know the words. Blurred beyond reading. */
const SCRIBBLE = '风从西边来的时候窗上先有一层白光然后才看见远处的山和水面我们把灯放在桌子中间等它慢慢亮起来'

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))
const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const smooth = (t: number) => t * t * (3 - 2 * t)
const nextSeed = (seed: number) => seed * 16807 % 2147483647
const share = (seed: number) => seed / 2147483647

const GRID = 64
const grid = new Float32Array(GRID * GRID)
for (let i = 0, seed = 7; i < grid.length; i++) { seed = nextSeed(seed); grid[i] = share(seed) }
const knot = (x: number, y: number) => grid[((y % GRID + GRID) % GRID) * GRID + (x % GRID + GRID) % GRID]!
function noise(x: number, y: number): number {
  const left = Math.floor(x), top = Math.floor(y), u = smooth(x - left), v = smooth(y - top)
  return lerp(lerp(knot(left, top), knot(left + 1, top), u), lerp(knot(left, top + 1), knot(left + 1, top + 1), u), v)
}
function ragged(x: number, y: number): number {
  const u = noise(x * .7 + 31, y * .7 + 8) * 1.5, v = noise(x * .7 + 4, y * .7 + 19) * 1.5
  return noise(x + u, y + v) * .6 + noise(x * 2.1 + v + 11, y * 2.1 + u + 5) * .29 + noise(x * 4.1 + 3, y * 4.1 + 17) * .11
}

const sheetOf = (width = 1, height = 1) => Object.assign(document.createElement('canvas'), { width, height })
const brushOf = (canvas: HTMLCanvasElement) => canvas.getContext('2d')!

let grit: HTMLCanvasElement | null = null
function gritOf(): HTMLCanvasElement {
  if (grit) return grit
  grit = sheetOf(160, 160)
  const brush = brushOf(grit), grains = brush.createImageData(160, 160)
  for (let i = 0, seed = 11; i < grains.data.length; i += 4) {
    seed = nextSeed(seed)
    grains.data.fill(share(seed) > .5 ? 255 : 0, i, i + 3)
    grains.data[i + 3] = Math.abs(share(seed) - .5) * 34
  }
  brush.putImageData(grains, 0, 0)
  return grit
}

/** In winter it is real ice: a few ferns grow in from the edges. */
function fernsOf(width: number, height: number, start: number): HTMLCanvasElement {
  const canvas = sheetOf(width, height), brush = brushOf(canvas)
  let seed = start * 7919 + 13
  const chance = () => share(seed = nextSeed(seed))
  brush.strokeStyle = '#fff'
  brush.lineCap = 'round'
  const fern = (fromX: number, fromY: number, heading: number, length: number, thick: number, alpha: number, deep: number, bend: number) => {
    const steps = Math.max(4, Math.round(length / 5))
    let x = fromX, y = fromY, angle = heading
    for (let i = 0; i < steps; i++) {
      const u = i / steps
      angle += bend / steps + (chance() - .5) * .03
      const toX = x + Math.cos(angle) * length / steps, toY = y + Math.sin(angle) * length / steps
      brush.globalAlpha = alpha * (1 - u * .6)
      brush.lineWidth = thick * (1 - u * .75)
      brush.beginPath(); brush.moveTo(x, y); brush.lineTo(toX, toY); brush.stroke()
      if (deep && u > .04) for (const side of [-1, 1]) if (chance() > .12) {
        fern(toX, toY, angle + side * (.82 + chance() * .16), length * .34 * Math.sin(Math.PI * Math.min(1, u * .86 + .12)) * (.6 + chance() * .5), thick * .6, alpha * .7, deep - 1, -side * .3)
      }
      x = toX; y = toY
    }
  }
  for (let i = 0; i < 15; i++) {
    const side = i % 3, u = chance() < .5 ? chance() * .24 : 1 - chance() * .24
    const [x, y, heading] = side === 0 ? [u * width, height + 3, -Math.PI / 2] : side === 1 ? [-3, height * (.45 + .55 * u), 0] : [width + 3, height * (.45 + .55 * u), Math.PI]
    fern(x!, y!, heading! + (chance() - .5) * 1.1, 34 + chance() * 62, 1.1, .5, 2, (chance() - .5) * 1.4)
  }
  return canvas
}

interface Light { readonly x: number; readonly y: number }
/** The way the light goes over the panes: across, a little downwards, away from the side the sun is on. */
function lightOver(node: Element): Light {
  const angle = (parseFloat(getComputedStyle(node).getPropertyValue('--rim-a')) || 205) * Math.PI / 180
  const x = Math.sin(angle)
  return { x: (x < 0 ? -1 : 1) * Math.max(.86, Math.abs(x)), y: -Math.cos(angle) * .55 }
}
/** Whether the light of the place comes from the left. */
export const lightFromLeft = (node: Element) => lightOver(node).x > 0

interface Glyph { readonly sign: string; readonly x: number; readonly y: number; readonly font: string }
/** What stands in one line and looks the same. */
interface Line { text: string; readonly x: number; readonly y: number; readonly font: string; readonly colour: string }

/** Every letter that stands in sight, exactly where the page has put it: by themselves for their shadows, and line by line for the writing. */
function writingIn(words: HTMLElement, pane: DOMRect, density: number): { readonly glyphs: Glyph[]; readonly lines: Line[] } {
  const brush = brushOf(sheetOf()), range = words.ownerDocument.createRange(), glyphs: Glyph[] = [], lines: Line[] = []
  const walker = words.ownerDocument.createTreeWalker(words, NodeFilter.SHOW_TEXT), whole = (length: number) => Math.round(length * density) / density // like the page, on whole points of the screen
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const style = getComputedStyle(node.parentElement ?? words)
    const font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
    brush.font = font
    const ascent = whole(brush.measureText('x').fontBoundingBoxAscent)
    let line: Line | undefined, i = 0
    for (const sign of node.data) {
      range.setStart(node, i); range.setEnd(node, i += sign.length)
      const at = range.getBoundingClientRect()
      if (!at.width) continue
      if (at.top > pane.bottom) return { glyphs, lines }
      const x = at.left - pane.left, y = whole(at.top + ascent) - pane.top
      if (line?.y !== y) lines.push(line = { text: '', x, y, font, colour: style.color })
      line.text += sign
      if (/\S/.test(sign)) glyphs.push({ sign, x, y, font })
    }
  }
  return { glyphs, lines }
}

/** Lines nobody has read yet. */
function scribbleIn(words: HTMLElement, pane: DOMRect, start: number): Glyph[] {
  const style = getComputedStyle(words), size = parseFloat(style.fontSize), line = parseFloat(style.lineHeight) || size * 1.6
  const box = words.getBoundingClientRect(), left = box.left - pane.left + parseFloat(style.paddingLeft), top = box.top - pane.top + parseFloat(style.paddingTop)
  const width = box.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight), glyphs: Glyph[] = []
  let seed = start * 131 + 17
  for (let y = top + size; y < pane.height - 10; y += line) {
    seed = nextSeed(seed)
    const signs = Math.floor(width * (share(seed) < .24 ? .5 : .84 + share(seed) * .16) / size)
    for (let i = 0; i < signs; i++) glyphs.push({ sign: SCRIBBLE[(seed + i) % SCRIBBLE.length]!, x: left + i * size, y, font: `500 ${size}px ${style.fontFamily}` })
  }
  return glyphs
}

/** One pane of the sheet. */
class Pane {
  private width = 0
  private height = 0
  private density = 1
  private tall = 0
  private cols = 0
  private rows = 0
  private readonly milk = sheetOf()
  private readonly ink = sheetOf()
  private readonly shown = sheetOf()
  private readonly hole = sheetOf()
  private readonly seen = sheetOf()
  private readonly glow = sheetOf()
  private field = new Float32Array(0)
  rubbed = new Float32Array(0)
  private glyphs: Glyph[] = []
  private lines: Line[] = []
  /** Where there is more than the pane can show it fades out at the foot, now as later. */
  private foot: CanvasGradient | null = null
  private ferns: HTMLCanvasElement | null = null
  private crown = 40
  private across = { width: 1, height: 1, x: 0 }
  private light: Light = { x: 1, y: .5 }
  private look = ''
  readonly warm = { x: 0, y: 0, now: 0, goal: 0 }

  constructor(readonly node: HTMLElement, readonly words: HTMLElement, readonly canvas: HTMLCanvasElement, private readonly seed: number) {}

  fit(row: DOMRect, light: Light, winter: boolean, written: boolean): void {
    this.width = this.node.clientWidth
    this.height = this.node.clientHeight
    if (!this.width || !this.height) return
    const place = this.node.getBoundingClientRect(), density = this.density = Math.min(3, this.node.ownerDocument.defaultView?.devicePixelRatio ?? 1)
    const [left, top, right, bottom] = [place.left, place.top, place.right, place.bottom].map(edge => Math.round(edge * density) / density) as [number, number, number, number]
    const box = new DOMRect(left, top, right - left, bottom - top) // where the browser lays the canvas down
    this.tall = place.height
    this.cols = Math.ceil(this.width / CELL) + 1
    this.rows = Math.ceil(this.height / CELL) + 1
    for (const sheet of [this.canvas, this.ink, this.shown]) { sheet.width = Math.round(box.width * density); sheet.height = Math.round(box.height * density) }
    this.milk.width = this.width; this.milk.height = this.height
    for (const sheet of [this.hole, this.seen, this.glow]) { sheet.width = this.cols; sheet.height = this.rows }
    this.crown = this.words.offsetTop
    this.light = light
    this.across = { width: row.width, height: row.height, x: box.left - row.left }
    const ends = [[0, 0], [row.width, 0], [0, row.height], [row.width, row.height]].map(([x, y]) => x! * light.x + y! * light.y)
    const low = Math.min(...ends), high = Math.max(...ends)
    this.field = new Float32Array(this.cols * this.rows)
    if (this.rubbed.length !== this.field.length) this.rubbed = new Float32Array(this.field.length)
    for (let y = 0, k = 0; y < this.rows; y++) for (let x = 0; x < this.cols; x++, k++) {
      this.field[k] = ((this.across.x + x * CELL) * light.x + y * CELL * light.y - low) / (high - low) + (ragged(x * CELL / 40 + this.seed * 9, y * CELL / 40 + this.seed * 4) - .5) * RAGGED
    }
    const { glyphs, lines } = written ? writingIn(this.words, box, density) : { glyphs: scribbleIn(this.words, box, this.seed), lines: [] }
    this.glyphs = glyphs
    this.lines = lines
    this.ferns = winter ? fernsOf(this.width, this.height, this.seed) : null
    this.look = ''
  }

  /** The milk, and how much of the writing is there yet, 0 to 1. */
  dress(palette: Palette, written: number): void {
    const count = Math.round(written * this.glyphs.length), look = [palette.spec, palette.lum, count].join()
    if (!this.width || look === this.look) return
    this.look = look
    const { width, height, across, light, crown } = this, brush = brushOf(this.milk)
    const reach = Math.abs(across.width * light.x) + Math.abs(across.height * light.y), x = across.width / 2 - across.x, y = across.height / 2
    const sweep = brush.createLinearGradient(x - light.x * reach / 2, y - light.y * reach / 2, x + light.x * reach / 2, y + light.y * reach / 2)
    sweep.addColorStop(0, rgba(mix(palette.spec, palette.lum, .12), .78))
    sweep.addColorStop(.22, rgba(mix(palette.spec, palette.lum, .34), .56))
    sweep.addColorStop(.62, rgba(mix(palette.spec, palette.lum, .62), .36))
    sweep.addColorStop(1, rgba(mix(palette.lum, palette.depth, .5), .3))
    brush.globalCompositeOperation = 'source-over'
    brush.clearRect(0, 0, width, height)
    brush.fillStyle = sweep
    brush.fillRect(0, 0, width, height)
    const grains = brush.createPattern(gritOf(), 'repeat')
    if (grains) { brush.globalAlpha = .55; brush.fillStyle = grains; brush.fillRect(0, 0, width, height); brush.globalAlpha = 1 }
    if (this.ferns) { brush.globalAlpha = .62; brush.drawImage(this.ferns, 0, 0); brush.globalAlpha = 1 }
    brush.save()
    brush.shadowColor = rgba(palette.void, .82)
    brush.shadowOffsetX = 4000
    brush.fillStyle = '#000'
    for (const { sign, x: left, y: base, font } of this.glyphs.slice(0, count)) {
      brush.font = font
      brush.shadowBlur = (parseFloat(font.split(' ')[1]!) || 13) * .62
      for (let twice = 0; twice < 2; twice++) brush.fillText(sign, left - 4000, base)
    }
    brush.restore()
    // it thins out below the name
    brush.globalCompositeOperation = 'destination-in'
    const thin = brush.createLinearGradient(0, crown - 8, 0, crown + 46)
    thin.addColorStop(0, 'rgba(0,0,0,0)'); thin.addColorStop(.5, 'rgba(0,0,0,.72)'); thin.addColorStop(1, '#000')
    brush.fillStyle = thin
    brush.fillRect(0, 0, width, height)

    // written on the canvas that stands in the page: only there letters get the edges the page gives to its own
    const page = brushOf(this.canvas), ink = brushOf(this.ink), { density, words } = this
    page.save()
    page.globalCompositeOperation = 'source-over'
    page.clearRect(0, 0, this.canvas.width, this.canvas.height)
    page.scale(density, density)
    for (const { text, x: left, y: base, font, colour } of this.lines) { page.font = font; page.fillStyle = colour; page.fillText(text, left, base) }
    page.restore()
    ink.globalCompositeOperation = 'copy'
    ink.drawImage(this.canvas, 0, 0)
    const end = (words.offsetTop + words.offsetHeight) * density, more = (parseFloat(getComputedStyle(words).getPropertyValue('--below')) || 0) * density
    this.foot = more ? ink.createLinearGradient(0, end - more, 0, end) : null
    this.foot?.addColorStop(0, '#000')
    this.foot?.addColorStop(1, 'rgba(0,0,0,0)')
  }

  /** at: how far the light has come. legible: whether what lies under the frost may be read. */
  draw(at: number, palette: Palette, legible: boolean): void {
    if (!this.width) return
    const out = brushOf(this.canvas), { width: w, height: h } = this.canvas, { cols, rows, warm, field, rubbed } = this
    out.globalCompositeOperation = 'copy'
    out.drawImage(this.milk, 0, 0, w, h)
    const wiped = rubbed.some(value => value > .01)
    if (at <= 0 && warm.now < .01 && !wiped) return
    const holes = brushOf(this.hole).createImageData(cols, rows), clear = brushOf(this.seen).createImageData(cols, rows), lights = brushOf(this.glow).createImageData(cols, rows)
    const front = at * (1 + SOFT + RAGGED) - (SOFT + RAGGED) / 2, blaze = Math.sin(Math.min(1, at * 1.05) * Math.PI) * 190
    const [red, green, blue] = palette.spec
    for (let y = 0, k = 0; y < rows; y++) for (let x = 0; x < cols; x++, k++) {
      const sun = at <= 0 ? 0 : smooth(clamp((front - field[k]!) / SOFT + .5, 0, 1)), hand = smooth(rubbed[k]!)
      const open = Math.max(sun, hand)
      let thin = open
      if (warm.now > .01) {
        const dx = x * CELL - warm.x, dy = y * CELL - warm.y
        thin = Math.max(open, Math.min(.86, Math.exp(-(dx * dx + dy * dy) / 2600) * warm.now * (.8 + (field[k]! % .13) * 2.4)))
      }
      const i = k * 4
      holes.data[i + 3] = thin * 255
      clear.data[i + 3] = open * 255
      lights.data[i] = red; lights.data[i + 1] = green; lights.data[i + 2] = blue
      lights.data[i + 3] = (4 * sun * (1 - sun) * blaze + 4 * hand * (1 - hand) * 120) * .17
    }
    brushOf(this.hole).putImageData(holes, 0, 0)
    brushOf(this.seen).putImageData(clear, 0, 0)
    brushOf(this.glow).putImageData(lights, 0, 0)
    const over = [0, 0, cols * CELL * this.density, rows * CELL * this.density] as const
    out.imageSmoothingQuality = 'high'
    out.globalCompositeOperation = 'destination-out'
    out.drawImage(this.hole, ...over)
    if (legible && (at > 0 || wiped)) {
      const shown = brushOf(this.shown)
      shown.globalCompositeOperation = 'copy'
      shown.drawImage(this.ink, 0, 0)
      shown.globalCompositeOperation = 'destination-in'
      shown.drawImage(this.seen, ...over)
      if (this.foot) { shown.fillStyle = this.foot; shown.fillRect(0, 0, w, h) }
      out.globalCompositeOperation = 'source-over'
      out.drawImage(this.shown, 0, 0)
    }
    out.globalCompositeOperation = 'lighter'
    out.drawImage(this.glow, ...over)
  }

  /** The page's own words stand where they were drawn. The drawn ones dissolve into them, and with them come the marks and bullets that are not letters. */
  melt(): void {
    const { node, words, ink } = this, pane = node.getBoundingClientRect(), around = words.getBoundingClientRect(), gone = () => ink.remove()
    Object.assign(ink.style, { position: 'absolute', left: `${pane.left - around.left}px`, top: `${pane.top - around.top}px`, width: `${pane.width}px`, height: `${this.tall}px`, mixBlendMode: 'plus-lighter', pointerEvents: 'none' })
    ink.setAttribute('aria-hidden', 'true')
    words.append(ink)
    ink.animate({ opacity: 0 }, { duration: DISSOLVE, fill: 'forwards' }).finished.then(gone, gone)
    words.querySelector('.kin-rt')?.animate([{ opacity: 0, offset: 0 }], { duration: DISSOLVE })
  }

  /** A finger goes over it. */
  rub(x: number, y: number, radius: number): void {
    const near = Math.ceil(radius * 1.6 / CELL), col = Math.round(x / CELL), row = Math.round(y / CELL)
    for (let j = Math.max(0, row - near); j < Math.min(this.rows, row + near); j++) for (let i = Math.max(0, col - near); i < Math.min(this.cols, col + near); i++) {
      const k = j * this.cols + i, away = Math.hypot(i * CELL - x, j * CELL - y) / radius + (this.field[k]! % .11) * 2
      this.rubbed[k] = Math.max(this.rubbed[k]!, clamp((1.5 - away) / .6, 0, 1))
    }
  }
  /** How much of the pane is wiped clear, 0 to 1. */
  get cleared(): number {
    let sum = 0
    for (const value of this.rubbed) sum += value
    return this.rubbed.length ? sum / this.rubbed.length : 0
  }
}

interface FrostedPane { readonly node: HTMLElement; readonly words: HTMLElement; readonly canvas: HTMLCanvasElement }

/** All panes of one round. */
export class FrostSheet {
  private readonly panes: Pane[]
  private readonly live: LivePane
  private readonly unsubscribe: () => void
  private at = 0
  private frame = 0
  private last = 0
  private thawing: { certain: boolean; done: () => void } | null = null
  private closing = false
  private written: readonly number[] = []
  /** Whether the words behind it are the real ones. */
  private legible = false

  constructor(private readonly row: HTMLElement, panes: readonly FrostedPane[]) {
    this.live = livePaneOf(row)
    this.panes = panes.map(({ node, words, canvas }, i) => new Pane(node, words, canvas, i + 1))
    this.unsubscribe = this.live.subscribe(change => { if (change === 'colour') this.paint() })
  }

  /** Measures everything anew. written: how much of each answer is there; legible: whether the page holds the real words. */
  fit(written: readonly number[], legible: boolean): void {
    this.written = written
    this.legible = legible
    const row = this.row.getBoundingClientRect(), light = lightOver(this.row)
    const winter = ambientStore.getSnapshot().scene.startsWith('winter')
    for (const pane of this.panes) pane.fit(row, light, winter, legible)
    this.paint()
  }
  write(written: readonly number[]): void {
    this.written = written
    this.paint()
  }
  private paint(): void {
    this.panes.forEach((pane, i) => pane.dress(this.live.palette, this.written[i] ?? 1))
    this.draw()
  }
  private draw(): void {
    for (const pane of this.panes) pane.draw(this.at, this.live.palette, this.legible)
  }

  private paneAt(clientX: number, clientY: number) {
    for (const pane of this.panes) {
      const box = pane.node.getBoundingClientRect()
      if (clientX >= box.left && clientX <= box.right && clientY >= box.top && clientY <= box.bottom) return { pane, x: clientX - box.left, y: clientY - box.top }
    }
    return null
  }
  /** Something warm near the glass: the frost thins under it and closes again. force 0: it is gone. */
  warm(clientX: number, clientY: number, force: number): void {
    if (this.thawing) return
    const under = force > 0 ? this.paneAt(clientX, clientY) : null
    for (const pane of this.panes) {
      pane.warm.goal = pane === under?.pane ? force : 0
      if (under && pane === under.pane) { pane.warm.x = under.x; pane.warm.y = under.y }
    }
    this.go()
  }
  /** A finger wipes. Returns how much of all the frost it has taken away, 0 to 1. */
  wipe(clientX: number, clientY: number, radius: number): number {
    const under = this.paneAt(clientX, clientY)
    this.closing = false
    if (under) { under.pane.warm.goal = 0; under.pane.rub(under.x, under.y, radius); this.go() }
    return this.panes.reduce((sum, pane) => sum + pane.cleared, 0) / Math.max(1, this.panes.length)
  }
  melt(): void { for (const pane of this.panes) pane.melt() }
  /** Not enough: what was wiped freezes over again. */
  close(): void {
    this.closing = true
    this.go()
  }

  /** The light comes over the panes. It waits near the edge until settle(true) says that the words are there; false: it goes back. */
  thaw(done: () => void): void {
    this.thawing = { certain: false, done }
    for (const pane of this.panes) pane.warm.goal = 0
    this.go()
  }
  settle(good: boolean): void {
    if (!this.thawing) return
    if (good) this.thawing.certain = true
    else { this.thawing = null; this.closing = true }
    this.go()
  }

  private go(): void {
    if (this.frame) return
    this.last = performance.now()
    this.frame = requestAnimationFrame(this.step)
  }
  private readonly step = (now: number): void => {
    this.frame = 0
    const passed = Math.min(80, now - this.last), quiet = isReducedMotion()
    this.last = now
    let moving = false
    for (const { warm } of this.panes) {
      warm.now = quiet ? warm.goal : warm.now + (warm.goal - warm.now) * (1 - Math.exp(-passed / 110))
      if (Math.abs(warm.goal - warm.now) > .008) moving = true
      else warm.now = warm.goal
    }
    if (this.thawing) {
      const limit = this.thawing.certain ? 1 : THRESHOLD
      this.at = quiet && this.thawing.certain ? 1 : Math.min(limit, this.at + passed / SPAN)
      if (this.at >= 1) { const { done } = this.thawing; this.thawing = null; this.draw(); done(); return }
      moving = this.at < limit
    } else if (this.closing) {
      const back = quiet ? 1 : passed / CLOSING
      this.at = Math.max(0, this.at - back)
      let left = this.at
      for (const { rubbed } of this.panes) for (let k = 0; k < rubbed.length; k++) { rubbed[k] = Math.max(0, rubbed[k]! - back); left = Math.max(left, rubbed[k]!) }
      if (left > 0) moving = true
      else this.closing = false
    }
    this.draw()
    if (moving) this.go()
  }

  remove(): void {
    cancelAnimationFrame(this.frame)
    this.unsubscribe()
  }
}
