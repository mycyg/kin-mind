/* The hand on the year: the ring follows it, the whole app wears the colour under it, and it goes home when one lets go. A press keeps the colour.
   On a phone the ring stands above the thumb, and what one held stays a moment, long enough to say yes. */
import { E, isReducedMotion } from '../../../ui/motion.js'
import type { UiPalette } from '../../../engine/types.js'
import { YEAR } from './year.js'
import type { Moment, Pane } from './year.js'

export interface YearHandOptions {
  readonly now: () => Moment
  readonly paletteAt: (moment: Moment) => UiPalette
  /** null: nobody holds it any more. */
  readonly onPass: (moment: Moment | null, palette: UiPalette | null) => void
  readonly onTell: (moment: Moment, how: YearState) => void
  readonly onKeep: (moment: Moment, palette: UiPalette) => void
}
/** now: at rest. passing: under the finger. offered: let go, and still there to be kept. */
export type YearState = 'now' | 'passing' | 'offered'

const GAP = 4
/** So far above a thumb that one sees what is under it. */
const LIFT = 44
const DWELL = 90
const HOLD = 190
const OFFERED = 3400
const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))

export class YearHand {
  panes: readonly Pane[] = []
  private width = 0
  private height = 0
  private at: Moment | null = null
  private sweeping = false
  private thumb = false
  private x = 0
  private y = 0
  private lagX = 0
  private lagY = 0
  private goalX = 0
  private goalY = 0
  private chase = 0
  private pointer: number | null = null
  private startX = 0
  private startY = 0
  private over: PointerEvent | null = null
  private dwell: ReturnType<typeof setTimeout> | undefined
  private hold: ReturnType<typeof setTimeout> | undefined
  private home: ReturnType<typeof setTimeout> | undefined
  private readonly off = new AbortController()

  constructor(private readonly field: HTMLElement, private readonly ring: HTMLElement, private readonly names: () => readonly HTMLElement[], private readonly options: () => YearHandOptions) {
    const { signal } = this.off
    field.addEventListener('pointermove', this.move, { signal })
    field.addEventListener('pointerdown', this.down, { signal })
    field.addEventListener('pointerup', this.up, { signal })
    field.addEventListener('pointercancel', this.up, { signal })
    field.addEventListener('pointerleave', this.left, { signal })
    field.addEventListener('keydown', this.key, { signal })
    field.addEventListener('blur', () => {
      if (this.sweeping && !field.matches(':hover')) this.stop()
    }, { signal })
    field.addEventListener('touchmove', (event) => {
      if (this.thumb) event.preventDefault()
    }, { signal, passive: false })
  }

  destroy(): void {
    this.off.abort()
    for (const timer of [this.dwell, this.hold, this.home]) clearTimeout(timer)
    cancelAnimationFrame(this.chase)
    if (this.sweeping) this.options().onPass(null, null)
  }

  fit(width: number, height: number): readonly Pane[] {
    this.width = width
    this.height = height
    const one = (height - (YEAR.length - 1) * GAP) / YEAR.length
    this.panes = YEAR.map((_, index) => ({ y: index * (one + GAP), height: one }))
    this.rest(false)
    return this.panes
  }

  /** The ring rests on the present moment. */
  rest(softly: boolean): void {
    if (this.sweeping || this.width === 0) return
    const now = this.options().now()
    const from = this.ring.style.transform
    const [x, y] = this.spot(now)
    this.ringAt(x, y)
    this.ring.style.removeProperty('--c')
    this.ring.style.removeProperty('--d')
    this.options().onTell(now, 'now')
    if (softly && from && !isReducedMotion()) this.ring.animate?.([{ transform: from }, { transform: this.ring.style.transform }], { ...E.lens })
  }

  /** This colour becomes the person's own. */
  keep(): void {
    const moment = this.at
    if (!moment) return
    clearTimeout(this.home)
    const palette = this.options().paletteAt(moment)
    this.sweeping = false
    this.at = null
    delete this.field.dataset.sweep
    this.options().onKeep(moment, palette)
  }

  /** Let go: the ring goes home, and the light with it. */
  stop(): void {
    clearTimeout(this.home)
    if (!this.sweeping) return
    this.sweeping = false
    this.at = null
    delete this.field.dataset.sweep
    this.rest(true)
    this.options().onPass(null, null)
  }

  private spot({ season, days, hour }: Moment): readonly [number, number] {
    const pane = this.panes[season] ?? { y: 0, height: 0 }
    const share = days / (YEAR[season]?.days ?? 90)
    return [(hour / 24) * this.width, pane.y + clamp(share, 0.04, 0.96) * pane.height]
  }

  private read(x: number, y: number): Moment {
    const found = this.panes.findIndex((pane) => y < pane.y + pane.height + GAP / 2)
    const season = found < 0 ? YEAR.length - 1 : found
    const pane = this.panes[season] ?? { y: 0, height: 1 }
    return { season, days: clamp((y - pane.y) / pane.height, 0, 1) * (YEAR[season]?.days ?? 90), hour: Math.min(23.98, Math.round(clamp(x / this.width, 0, 1) * 96) / 4) }
  }

  private ringAt(x: number, y: number): void {
    this.x = x
    this.y = y
    this.ring.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`
    // a name gives way where the ring would cover it
    const reach = 15 * (this.thumb ? 1.7 : this.sweeping ? 1.32 : 1)
    this.names().forEach((name, index) => {
      const pane = this.panes[index]
      if (pane) name.toggleAttribute('data-aside', x - reach < name.offsetWidth - 60 && Math.abs(y - pane.y - pane.height / 2) < reach + 8)
    })
  }

  private begin(): void {
    clearTimeout(this.home)
    if (this.sweeping) return
    this.sweeping = true
    this.field.dataset.sweep = ''
    this.ring.getAnimations?.().forEach((animation) => animation.cancel())
  }

  private show(moment: Moment, how: YearState): void {
    this.at = moment
    const palette = this.options().paletteAt(moment)
    this.ring.style.setProperty('--c', palette.lum)
    this.ring.style.setProperty('--d', palette.depth)
    this.options().onTell(moment, how)
    this.options().onPass(moment, palette)
  }

  private readonly follow = (): void => {
    this.chase = 0
    this.lagX *= 0.72
    this.lagY *= 0.72
    this.ringAt(this.goalX + this.lagX, this.goalY + this.lagY)
    if (Math.abs(this.lagX) + Math.abs(this.lagY) > 0.5) this.chase = requestAnimationFrame(this.follow)
    else this.lagX = this.lagY = 0
  }

  private travel(event: PointerEvent, lift: number): void {
    const fresh = !this.sweeping
    this.begin()
    const box = this.field.getBoundingClientRect()
    this.goalX = clamp(event.clientX - box.left, 0, this.width)
    this.goalY = clamp(event.clientY - box.top - lift, 0, this.height)
    if (fresh) {
      this.lagX = this.x - this.goalX
      this.lagY = this.y - this.goalY
    }
    this.show(this.read(this.goalX, this.goalY), 'passing')
    if (this.lagX !== 0 || this.lagY !== 0) {
      if (!this.chase) this.chase = requestAnimationFrame(this.follow)
    } else this.ringAt(this.goalX, this.goalY)
  }

  private take(event: PointerEvent): void {
    clearTimeout(this.hold)
    this.thumb = true
    this.field.dataset.thumb = ''
    try {
      this.field.setPointerCapture(event.pointerId)
    } catch {
      // the finger has already gone
    }
  }

  private readonly move = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse') {
      if (this.sweeping) this.travel(event, 0)
      else {
        this.over = event // passing over is not asking
        this.dwell ??= setTimeout(() => {
          this.dwell = undefined
          if (this.over) this.travel(this.over, 0)
        }, DWELL)
      }
      return
    }
    if (event.pointerId !== this.pointer) return
    if (!this.thumb) {
      const [dx, dy] = [Math.abs(event.clientX - this.startX), Math.abs(event.clientY - this.startY)]
      if (dy > 9 && dy > dx) {
        clearTimeout(this.hold)
        this.pointer = null
        return
      }
      if (dx < 5) return
      this.take(event)
    }
    this.travel(event, LIFT)
  }

  private readonly down = (event: PointerEvent): void => {
    if (event.button !== 0) return
    if (event.pointerType === 'mouse') {
      if (!this.sweeping) {
        this.forget()
        this.travel(event, 0)
      }
      this.ring.dataset.pressed = ''
      return
    }
    this.pointer = event.pointerId
    this.startX = event.clientX
    this.startY = event.clientY
    // resting a thumb starts it too, so one can begin upwards
    this.hold = setTimeout(() => {
      this.take(event)
      this.travel(event, LIFT)
    }, HOLD)
  }

  private readonly up = (event: PointerEvent): void => {
    delete this.ring.dataset.pressed
    if (event.pointerType === 'mouse') {
      if (event.type === 'pointerup' && event.button === 0 && this.sweeping) this.keep()
      return
    }
    if (event.pointerId !== this.pointer) return
    clearTimeout(this.hold)
    this.pointer = null
    const swept = this.thumb
    this.thumb = false
    delete this.field.dataset.thumb
    if (event.type === 'pointercancel') {
      this.stop()
      return
    }
    if (!swept) this.travel(event, 0) // a tap shows that moment
    if (this.at) this.options().onTell(this.at, 'offered')
    clearTimeout(this.home)
    this.home = setTimeout(() => this.stop(), OFFERED)
  }

  private forget(): void {
    clearTimeout(this.dwell)
    this.dwell = undefined
    this.over = null
  }

  private readonly left = (event: PointerEvent): void => {
    if (event.pointerType !== 'mouse') return
    this.forget()
    this.stop()
  }

  private readonly key = (event: KeyboardEvent): void => {
    if (event.key === 'Enter' && this.sweeping) {
      event.preventDefault()
      this.keep()
      return
    }
    if (event.key === 'Escape' && this.sweeping) {
      event.preventDefault()
      event.stopPropagation()
      this.stop()
      return
    }
    const step = { ArrowRight: [1, 0], ArrowLeft: [-1, 0], ArrowDown: [0, 1], ArrowUp: [0, -1] }[event.key]
    if (!step) return
    event.preventDefault()
    event.stopPropagation()
    const [hours = 0, seasons = 0] = step
    const from = this.at ?? this.options().now()
    this.begin()
    const season = (from.season + seasons + YEAR.length) % YEAR.length
    const moment: Moment = {
      season,
      days: seasons === 0 ? from.days : (YEAR[season]?.days ?? 90) / 2,
      hour: hours === 0 ? from.hour : clamp(Math.round(from.hour) + hours * (event.shiftKey ? 3 : 1), 0, 23.98),
    }
    this.show(moment, 'passing')
    const was = this.ring.style.transform
    this.ringAt(...this.spot(moment))
    if (!isReducedMotion()) this.ring.animate?.([{ transform: was }, { transform: this.ring.style.transform }], { ...E.menu })
  }
}
