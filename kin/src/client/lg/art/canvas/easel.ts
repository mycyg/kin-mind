/* One loop paints everything that is painted by hand in this app.

   Each canvas says how many pictures a second it wants. It sleeps when it is out of sight, when its view is not the active
   one, when the tab is hidden and when nothing should move; then one still picture stands. A new colour, size or value is
   painted at once. With everything asleep there is no loop at all. */
import { isDomElement, isReducedMotion } from '../../ui/motion.js'
import { livePaneOf } from './pane.js'
import type { LivePane, Palette } from './pane.js'
import { clamp } from './tone.js'

/** What a painter gets: a cleared canvas that measures in CSS pixels, and the colours of the moment. */
export interface Brush {
  readonly ctx: CanvasRenderingContext2D
  readonly width: number
  readonly height: number
  /** Device pixels in one CSS pixel, 2 at most. */
  readonly density: number
  /** A clock that goes on while the picture moves and stands while it does not. */
  readonly seconds: number
  readonly palette: Palette
  readonly pane: LivePane
}

export type Paint = (brush: Brush) => void

export interface EaselOptions {
  readonly paint: Paint
  /** Pictures a second. 0: only when something has changed. */
  readonly fps: number | (() => number)
}

export interface EaselHandle {
  readonly pane: LivePane
  /** True when things should be where they belong at once instead of travelling there. */
  readonly quiet: boolean
  readonly change: (options: EaselOptions) => void
  /** Something it shows has changed. */
  readonly repaint: () => void
  readonly remove: () => void
}

/** Anything that has to move a little with every frame. True: it has arrived. */
export interface Mover {
  step(seconds: number): boolean
}

/** The moment that is shown when nothing moves. */
const STILL = 12
/** More pictures that merely move than this wait for the next frame, so that no frame pays for all of them. */
const AT_ONCE = 2
/** A little before a canvas scrolls into view it is awake. */
const MARGIN = '80px'
const HIDDEN_WITH_THE_CARDS = '.inst, .under'

const easels = new Set<Easel>()
const movers = new Set<Mover>()
let request = 0
let before = 0
let asleep = true

const quietIn = (pane: LivePane): boolean => pane.motion === 'still' || isReducedMotion()

export function wake(): void {
  if (request === 0 && typeof requestAnimationFrame === 'function' && !document.hidden) request = requestAnimationFrame(frame)
}

export function addMover(mover: Mover): void {
  movers.add(mover)
  wake()
}

export function dropMover(mover: Mover): void {
  movers.delete(mover)
}

function frame(now: number): void {
  request = 0
  const seconds = asleep ? 1 / 60 : clamp((now - before) / 1000, 0.001, 0.1)
  before = now
  for (const mover of [...movers]) if (mover.step(seconds)) movers.delete(mover)

  let alive = movers.size > 0
  let moving = 0
  for (const easel of [...easels]) {
    if (!easel.awake) continue
    const rate = easel.rate
    if (rate > 0) alive = true
    if (!easel.stale) {
      if (rate === 0 || now - easel.painted < 1000 / rate - 3) continue
      if (moving === AT_ONCE) continue
      moving++
      // to the end of the line: whoever had to wait is first in the next frame
      easels.delete(easel)
      easels.add(easel)
    }
    easel.draw(now)
  }
  asleep = !alive
  if (alive) wake()
}

class Easel implements Brush, EaselHandle {
  width = 0
  height = 0
  density = 0
  seconds = STILL
  stale = true
  painted = 0
  inSight = true

  readonly pane: LivePane
  private readonly view: Element | null
  private readonly withCards: boolean
  private readonly unwatch: () => void

  constructor(
    readonly canvas: HTMLCanvasElement,
    readonly ctx: CanvasRenderingContext2D,
    private options: EaselOptions,
  ) {
    this.pane = livePaneOf(canvas)
    this.view = canvas.closest('.view')
    this.withCards = canvas.closest(HIDDEN_WITH_THE_CARDS) !== null
    this.unwatch = this.pane.subscribe((change) => {
      if (change === 'colour' || !this.awake) this.stale = true
      // a page that has just become the active one shows today's picture in its very first frame
      if (this.stale && change === 'state' && this.open && this.width > 0) this.draw(performance.now())
      wake()
    })
  }

  get palette(): Palette {
    return this.pane.palette
  }

  get quiet(): boolean {
    return quietIn(this.pane)
  }

  get rate(): number {
    if (this.quiet) return 0
    const { fps } = this.options
    const wanted = typeof fps === 'function' ? fps() : fps
    return this.pane.motion === 'calm' ? wanted / 2 : wanted
  }

  private get open(): boolean {
    return (this.view === null || this.view.hasAttribute('data-active')) && !(this.withCards && this.pane.covered)
  }

  get awake(): boolean {
    return this.width > 0 && this.inSight && this.open
  }

  readonly change = (options: EaselOptions): void => {
    const other = options.paint !== this.options.paint
    this.options = options
    if (other) this.stale = true
    wake()
  }

  readonly repaint = (): void => {
    this.stale = true
    wake()
  }

  readonly remove = (): void => {
    easels.delete(this)
    this.unwatch()
    sizes?.unobserve(this.canvas)
    sights?.unobserve(this.canvas)
  }

  /** A new size empties a canvas, so it is painted again in the same breath. */
  fit(width: number, height: number): void {
    this.width = height === 0 ? 0 : width
    this.height = height
    this.density = 0
    if (this.width === 0) return
    this.draw(performance.now())
    wake()
  }

  draw(now: number): void {
    const density = Math.min(2, globalThis.devicePixelRatio || 1)
    if (this.density !== density) {
      this.density = density
      this.canvas.width = Math.round(this.width * density)
      this.canvas.height = Math.round(this.height * density)
    }
    const { ctx } = this
    if (this.quiet) this.seconds = STILL
    else this.seconds += clamp((now - this.painted) / 1000, 0, 0.3) * (this.pane.motion === 'calm' ? 0.5 : 1)
    this.painted = now
    this.stale = false
    ctx.setTransform(density, 0, 0, density, 0, 0)
    ctx.globalAlpha = 1
    ctx.globalCompositeOperation = 'source-over'
    ctx.clearRect(0, 0, this.width, this.height)
    this.options.paint(this)
  }
}

const onCanvas = new WeakMap<Element, Easel>()
let sizes: ResizeObserver | null = null
let sights: IntersectionObserver | null = null

/** What all of them listen to together. Set up with the first one, kept for good. */
function listen(): void {
  if (sizes !== null || typeof ResizeObserver !== 'function') return
  sizes = new ResizeObserver((entries) => {
    for (const { target, contentRect } of entries) onCanvas.get(target)?.fit(contentRect.width, contentRect.height)
  })
  if (typeof IntersectionObserver === 'function') {
    sights = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          const easel = onCanvas.get(target)
          if (easel) easel.inSight = isIntersecting
        }
        wake()
      },
      { rootMargin: MARGIN },
    )
  }
  document.addEventListener('visibilitychange', wake)
  matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => {
    for (const easel of easels) easel.repaint()
  })
  followDensity()
}

/** Dragged to another screen, or zoomed: the same size in CSS pixels, but not on the glass. */
function followDensity(): void {
  matchMedia(`(resolution: ${globalThis.devicePixelRatio || 1}dppx)`).addEventListener(
    'change',
    () => {
      for (const easel of easels) easel.repaint()
      followDensity()
    },
    { once: true },
  )
}

/** Puts a canvas under this loop. Null where there is nothing to paint on. */
export function mountEasel(canvas: HTMLCanvasElement | null, options: EaselOptions): EaselHandle | null {
  if (!isDomElement(canvas)) return null
  const ctx = canvas.getContext?.('2d')
  if (!ctx) return null
  listen()
  const easel = new Easel(canvas, ctx, options)
  onCanvas.set(canvas, easel)
  easels.add(easel)
  sizes?.observe(canvas)
  sights?.observe(canvas)
  return easel
}
