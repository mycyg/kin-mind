/* A weight on a spring. It can be sent somewhere else on the way and keeps its speed. */
import { addMover, dropMover } from './easel.js'
import type { Mover } from './easel.js'

export interface SpringShape {
  readonly stiffness: number
  readonly damping: number
}

export interface SpringOptions extends SpringShape {
  readonly value: number
  /** So close to the goal it counts as there. */
  readonly rest?: number | undefined
}

const SLICE = 1 / 240

export class Spring implements Mover {
  value: number
  target: number
  velocity = 0
  /** It has arrived, or was never sent anywhere. */
  idle = true
  shape: SpringShape
  private readonly rest: number
  private readonly listeners = new Set<(value: number) => void>()

  constructor({ value, rest = 0.001, stiffness, damping }: SpringOptions) {
    this.value = this.target = value
    this.rest = rest
    this.shape = { stiffness, damping }
  }

  /** Called with every step on the way and once more on arrival, when `idle` is true. Returns the way to stop. */
  subscribe(listener: (value: number) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  to(target: number, shape?: SpringShape): void {
    if (shape) this.shape = shape
    this.target = target
    if (this.idle && target === this.value) return
    this.idle = false
    addMover(this)
  }

  /** There at once. */
  jump(value: number): void {
    this.stop()
    if (value === this.value) return
    this.value = this.target = value
    this.tell()
  }

  /** Jumps where nothing should travel, otherwise goes there. */
  go(target: number, quiet: boolean, shape?: SpringShape): void {
    if (quiet) this.jump(target)
    else this.to(target, shape)
  }

  /** Stays where it is. */
  stop(): void {
    dropMover(this)
    this.velocity = 0
    this.idle = true
  }

  step(seconds: number): boolean {
    const slices = Math.max(1, Math.ceil(seconds / SLICE))
    const slice = seconds / slices
    const { stiffness, damping } = this.shape
    for (let i = 0; i < slices; i++) {
      this.velocity += (-stiffness * (this.value - this.target) - damping * this.velocity) * slice
      this.value += this.velocity * slice
    }
    if (Math.abs(this.value - this.target) < this.rest && Math.abs(this.velocity) < this.rest * 40) {
      this.value = this.target
      this.velocity = 0
      this.idle = true
    }
    this.tell()
    // a listener may have sent it off again
    return this.idle
  }

  private tell(): void {
    for (const listener of [...this.listeners]) listener(this.value)
  }
}
