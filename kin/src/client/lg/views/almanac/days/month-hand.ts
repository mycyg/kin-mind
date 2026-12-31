/* Leafing through the months. Three of them lie side by side; they follow the finger, or two fingers on a trackpad, and keep the speed they are let go with. */
import { drag, release } from '../../../ui/motion.js'
import type { ReleaseHandle } from '../../../ui/motion.js'
import { Spring } from '../../../ui/spring.js'

/** Between one month and the next, in px. The styles know the same number. */
const GAP = 34
const GLIDE = { k: 230, c: 27 }
/** The share of a month one has to pull before it turns. */
const ENOUGH = 0.4
const ENOUGH_ON_WHEEL = 0.34
const WHEEL_ENDS = 90

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value))

export interface LeafTells {
  /** One month on, or back. */
  readonly turn: (step: 1 | -1) => void
  /** Which month is mostly seen just now, counted from the middle one. */
  readonly over: (step: -1 | 0 | 1) => void
  /** Everything lies still. */
  readonly rest: () => void
}

export class MonthHand {
  private x = 0
  private speed = 0
  private seen: -1 | 0 | 1 = 0
  private moving: ReleaseHandle | null = null
  private readonly ends: (() => void)[]

  constructor(
    private readonly box: HTMLElement,
    private readonly track: HTMLElement,
    private readonly tell: LeafTells,
  ) {
    let base = 0
    this.ends = [
      drag(box, {
        onStart: (event) => {
          if (event.target instanceof Element && event.target.closest('.ribbon-grip')) return false
          base = this.moving?.stop().x ?? this.x
          this.moving = null
          return true
        },
        onMove: (distance) => this.follow(base + distance),
        onEnd: (distance, velocity) => this.letGo(this.stepOf(base + distance, velocity), velocity),
      }),
      this.listenToWheel(),
    ]
  }

  /** From one month to the next. */
  get width(): number {
    return (this.track.offsetWidth || 1) + GAP
  }

  /** The months have changed places: what one saw stays where it was, and goes on from there. */
  arrive(way: number): void {
    this.moving?.stop()
    this.place(this.x + way * this.width)
    this.seen = 0
    this.glide(this.speed)
    this.speed = 0
  }

  dispose(): void {
    this.moving?.stop()
    for (const end of this.ends) end()
  }

  private place(x: number): void {
    this.x = x
    this.track.style.transform = x === 0 ? '' : `translateX(${x.toFixed(1)}px)`
    this.box.toggleAttribute('data-moving', x !== 0)
  }

  private glide(velocity: number): void {
    this.moving?.stop()
    this.moving = release({
      from: this.x,
      to: 0,
      velocity,
      ...GLIDE,
      onUpdate: (x) => this.place(x),
      onRest: () => {
        this.moving = null
        this.tell.rest()
      },
    })
  }

  private follow(x: number): void {
    const { width } = this
    this.place(clamp(x, -width, width))
    const seen = this.x < -width / 2 ? 1 : this.x > width / 2 ? -1 : 0
    if (seen === this.seen) return
    this.seen = seen
    this.tell.over(seen)
  }

  private stepOf(x: number, velocity: number, share = ENOUGH): -1 | 0 | 1 {
    const far = x + velocity * 0.17
    return far < -this.width * share ? 1 : far > this.width * share ? -1 : 0
  }

  private letGo(step: -1 | 0 | 1, velocity: number): void {
    if (step === 0) {
      this.seen = 0
      this.tell.over(0)
      this.glide(velocity)
      return
    }
    this.speed = velocity
    this.tell.turn(step)
  }

  private listenToWheel(): () => void {
    let quiet = 0
    let spent = false
    let last = 0
    const onWheel = (event: WheelEvent): void => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return
      event.preventDefault()
      const harder = Math.abs(event.deltaX) > Math.abs(last) + 6
      last = event.deltaX
      window.clearTimeout(quiet)
      quiet = window.setTimeout(() => {
        if (!spent) this.letGo(this.stepOf(this.x, 0), 0)
        spent = false
        last = 0
      }, WHEEL_ENDS)
      if (spent && !harder) return // the rest of the same swipe
      spent = false
      this.moving?.stop()
      this.moving = null
      this.follow(this.x - event.deltaX)
      const step = this.stepOf(this.x, 0, ENOUGH_ON_WHEEL)
      if (step === 0) return
      spent = true
      this.letGo(step, 0)
    }
    this.box.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      window.clearTimeout(quiet)
      this.box.removeEventListener('wheel', onWheel)
    }
  }
}

export interface Box {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}
const EDGES = ['left', 'top', 'right', 'bottom'] as const
const LEADS = { k: 289, c: 25 }
const FOLLOWS = { k: 172, c: 20 }
const LEAST = 20

/** A lens that travels like a drop of water: the edge that leads is quicker than the one that follows. */
export class Droplet {
  private readonly edges: Readonly<Record<(typeof EDGES)[number], Spring>>
  private placed = false

  constructor(private readonly node: HTMLElement) {
    const onUpdate = (): void => this.draw()
    const edge = (): Spring => new Spring({ near: 0.25, onUpdate })
    this.edges = { left: edge(), top: edge(), right: edge(), bottom: edge() }
  }

  /** At once, or on its way. What is already on its way there goes on. */
  to(goal: Box, quick: boolean): void {
    const { edges } = this
    if (quick && this.placed && EDGES.every((name) => !edges[name].idle || Math.abs(edges[name].target - goal[name]) < 1)) return
    if (quick || !this.placed) {
      this.placed = true
      for (const name of EDGES) edges[name].set(goal[name])
      this.draw()
      return
    }
    const [right, down] = [goal.left > edges.left.value, goal.top > edges.top.value]
    const leads = { left: !right, right, top: !down, bottom: down }
    for (const name of EDGES) {
      Object.assign(edges[name], leads[name] ? LEADS : FOLLOWS)
      edges[name].to(goal[name])
    }
  }

  /** The ground under it has moved; it keeps its place on the glass. */
  shift(by: number): void {
    this.edges.left.value += by
    this.edges.right.value += by
  }

  hide(): void {
    this.placed = false
    this.node.hidden = true
  }

  private draw(): void {
    const { left, top, right, bottom } = this.edges
    this.node.hidden = false
    this.node.style.transform = `translate(${left.value.toFixed(1)}px,${top.value.toFixed(1)}px)`
    this.node.style.width = `${Math.max(LEAST, right.value - left.value).toFixed(1)}px`
    this.node.style.height = `${Math.max(LEAST, bottom.value - top.value).toFixed(1)}px`
  }
}
