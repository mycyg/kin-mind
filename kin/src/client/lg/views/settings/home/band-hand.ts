/* A thing one drags along. The lens follows the finger exactly, gives way softly past the ends and keeps its speed when it is let go.
   Press anywhere and it comes to you; the arrow keys walk. */
import { isReducedMotion, release, rubber } from '../../../ui/motion.js'
import type { ReleaseHandle } from '../../../ui/motion.js'

export interface BandLook {
  readonly min: number
  readonly max: number
  readonly step: number
  /** Page up and page down. */
  readonly big: number
  readonly value: number
  readonly say: (value: number) => string
  readonly colourAt?: ((value: number) => string) | undefined
  /** Someone takes hold of it. */
  readonly onGrab?: (() => void) | undefined
  /** While it moves by hand. */
  readonly onLive?: ((value: number) => void) | undefined
  /** It has come to rest where one wants it. */
  readonly onDone: (value: number) => void
  /** Wherever it stands, by hand or not. */
  readonly onPlace?: ((value: number) => void) | undefined
}

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))
const STEPS: Readonly<Record<string, 'step' | 'big'>> = { ArrowRight: 'step', ArrowUp: 'step', ArrowLeft: 'step', ArrowDown: 'step', PageUp: 'big', PageDown: 'big' }
const BACKWARDS = new Set(['ArrowLeft', 'ArrowDown', 'PageDown'])
/** After the last key it counts as let go. */
const KEYS_REST = 420

export class BandHand {
  private value: number
  private at = 0
  private width = 0
  private half = 14
  private spring: ReleaseHandle | null = null
  private pointer: number | null = null
  private box: DOMRect | null = null
  private held = false
  private startX = 0
  private startY = 0
  private grip = 0
  private lag = 0
  private finger = 0
  private trail: (readonly [time: number, x: number])[] = []
  private aim: number | null = null
  private keys: ReturnType<typeof setTimeout> | undefined
  private readonly off = new AbortController()

  constructor(private readonly node: HTMLElement, private readonly lens: HTMLElement, private readonly look: () => BandLook) {
    this.value = look().value
    const { signal } = this.off
    node.addEventListener('pointerdown', this.down, { signal })
    node.addEventListener('pointermove', this.move, { signal })
    node.addEventListener('pointerup', this.up, { signal })
    node.addEventListener('pointercancel', this.up, { signal })
    node.addEventListener('keydown', this.key, { signal })
  }

  destroy(): void {
    this.off.abort()
    this.spring?.stop()
    clearTimeout(this.keys)
  }

  get busy(): boolean {
    return this.held || this.spring !== null || this.aim !== null
  }

  get halfLens(): number {
    return this.half
  }

  /** The band got another size. */
  fit(): void {
    this.width = this.node.clientWidth
    this.half = this.lens.offsetWidth / 2 || 14
    this.node.style.setProperty('--half', `${this.half}px`)
    this.place(this.xOf(this.value))
    this.tell()
  }

  /** The value has changed somewhere else. */
  set(value: number, softly = true): void {
    if (this.held || this.aim !== null) return
    if (this.width === 0 || !softly || isReducedMotion()) {
      this.stop()
      this.value = value
      if (this.width > 0) {
        this.place(this.xOf(value))
        this.tell()
      }
      return
    }
    if (Math.abs(value - this.value) < 1e-4) {
      if (!this.spring) this.tell()
      return
    }
    this.glide(this.xOf(value), { quietly: true, then: () => {
      this.value = value
      this.tell()
    } })
  }

  private xOf(value: number): number {
    const { min, max } = this.look()
    return this.half + ((value - min) / (max - min)) * (this.width - 2 * this.half)
  }

  private valueAt(x: number): number {
    const { min, max } = this.look()
    return clamp(min + ((x - this.half) / Math.max(1, this.width - 2 * this.half)) * (max - min), min, max)
  }

  private place(x: number): void {
    const [low, high] = [this.half, this.width - this.half]
    this.at = x
    const seen = x < low ? low - rubber(low - x, 46) : x > high ? high + rubber(x - high, 46) : x
    this.lens.style.transform = `translateX(${(seen - this.half).toFixed(2)}px)`
  }

  private tell(): void {
    const { say, colourAt, onPlace } = this.look()
    this.node.setAttribute('aria-valuenow', String(Math.round(this.value * 100) / 100))
    this.node.setAttribute('aria-valuetext', say(this.value))
    if (colourAt) this.lens.style.setProperty('--c', colourAt(this.value))
    onPlace?.(this.value)
  }

  private go(x: number, live = true): void {
    this.place(x)
    this.value = this.valueAt(x)
    this.tell()
    if (live) this.look().onLive?.(this.value)
  }

  private stop(): void {
    this.spring?.stop()
    this.spring = null
  }

  private glide(goal: number, { velocity = 0, quietly = false, then }: { velocity?: number; quietly?: boolean; then?: () => void } = {}): void {
    this.stop()
    let over = false
    const spring = release({
      from: this.at, to: goal, velocity, k: 240, c: 27,
      onUpdate: (x) => this.go(x, !quietly),
      onRest: () => {
        over = true
        this.spring = null
        then?.()
      },
    })
    if (!over) this.spring = spring
  }

  private begin(event: PointerEvent): void {
    this.held = true
    this.node.dataset.drag = ''
    try {
      this.node.setPointerCapture(event.pointerId)
    } catch {
      // the finger has already gone
    }
    this.look().onGrab?.()
    this.catchUp()
  }

  /** The lens stood somewhere else than the finger: it comes over in a few frames and follows all the while. */
  private catchUp(): void {
    if (Math.abs(this.lag) < 0.4) {
      this.lag = 0
      return
    }
    let last = performance.now()
    const step = (now: number): void => {
      if (!this.held) return
      this.lag *= Math.exp(-(now - last) / 42)
      last = now
      this.go(this.finger + this.lag)
      if (Math.abs(this.lag) > 0.4) requestAnimationFrame(step)
      else this.lag = 0
    }
    requestAnimationFrame(step)
  }

  private readonly down = (event: PointerEvent): void => {
    if (event.button !== 0 || this.pointer !== null) return
    this.stop()
    this.aim = null
    clearTimeout(this.keys)
    this.pointer = event.pointerId
    this.box = this.node.getBoundingClientRect()
    this.startX = event.clientX
    this.startY = event.clientY
    const x = event.clientX - this.box.left
    this.grip = Math.abs(x - this.at) <= this.half + 10 ? x - this.at : 0
    this.lag = this.grip !== 0 ? 0 : this.at - x
    this.finger = x - this.grip
    this.trail = [[event.timeStamp, x]]
    this.held = false
    this.node.dataset.pressed = ''
    if (event.pointerType === 'mouse') this.begin(event)
  }

  private readonly move = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointer || !this.box) return
    if (!this.held) {
      const [dx, dy] = [Math.abs(event.clientX - this.startX), Math.abs(event.clientY - this.startY)]
      if (dy > 9 && dy > dx) {
        this.pointer = null
        delete this.node.dataset.pressed
        return
      }
      if (dx < 4) return
      this.begin(event)
    }
    const x = event.clientX - this.box.left
    this.finger = x - this.grip
    this.trail.push([event.timeStamp, x])
    if (this.trail.length > 6) this.trail.shift()
    this.go(this.finger + this.lag)
  }

  private readonly up = (event: PointerEvent): void => {
    if (event.pointerId !== this.pointer || !this.box) return
    const was = this.held
    this.pointer = null
    this.held = false
    delete this.node.dataset.pressed
    delete this.node.dataset.drag
    const done = (): void => this.look().onDone(this.value)
    if (!was) {
      if (event.type === 'pointercancel') return
      this.look().onGrab?.()
      this.glide(clamp(event.clientX - this.box.left, this.half, this.width - this.half), { then: done })
      return
    }
    const [first, last] = [this.trail[0], this.trail[this.trail.length - 1]]
    const speed = first && last && last[0] > first[0] && event.timeStamp - last[0] < 80 ? ((last[1] - first[1]) / (last[0] - first[0])) * 1000 : 0
    const goal = clamp(this.finger + clamp(speed * 0.055, -90, 90), this.half, this.width - this.half)
    if (Math.abs(goal - this.at) < 0.6 && this.lag === 0) {
      done()
      return
    }
    this.lag = 0
    this.glide(goal, { velocity: speed, then: done })
  }

  private readonly key = (event: KeyboardEvent): void => {
    const { min, max, step, big, onGrab, onDone } = this.look()
    const kind = STEPS[event.key]
    const from = this.aim ?? this.value
    const by = kind === undefined ? 0 : (kind === 'big' ? big : step) * (event.shiftKey ? 5 : 1) * (BACKWARDS.has(event.key) ? -1 : 1)
    const goal = kind !== undefined ? Math.round((from + by) / step) * step : event.key === 'Home' ? min : event.key === 'End' ? max : null
    if (goal === null) return
    event.preventDefault()
    event.stopPropagation()
    onGrab?.()
    const aim = clamp(goal, min, max)
    this.aim = aim
    clearTimeout(this.keys)
    this.glide(this.xOf(aim))
    this.keys = setTimeout(() => {
      this.aim = null
      this.value = aim
      onDone(aim)
    }, KEYS_REST)
  }
}
