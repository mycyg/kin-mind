/* Springs that can be sent somewhere else at any moment and keep the speed they have. All of them move on one clock,
   and a listener that several of them share is told once a frame. */
import { isReducedMotion } from './motion.js';

export interface SpringOptions {
  readonly value?: number | undefined;
  /** Stiffness, for a mass of 1. */
  readonly k?: number | undefined;
  /** Damping. */
  readonly c?: number | undefined;
  /** As near as this counts as there. */
  readonly near?: number | undefined;
  readonly onUpdate?: (() => void) | undefined;
  readonly onRest?: (() => void) | undefined;
}

const moving = new Set<Spring>();
let frame = 0;
let last = 0;

function tick(now: number): void {
  frame = 0;
  // a slow machine shows fewer pictures of the same movement, not a slower one
  const passed = last === 0 ? 1 / 60 : Math.max(0.001, Math.min(0.1, (now - last) / 1000));
  last = now;
  const updates = new Set<() => void>();
  const rested: Spring[] = [];
  for (const spring of [...moving]) {
    if (spring.step(passed)) {
      moving.delete(spring);
      rested.push(spring);
    }
    if (spring.onUpdate) updates.add(spring.onUpdate);
  }
  for (const update of updates) update();
  for (const spring of rested) if (spring.idle) spring.onRest?.();
  if (moving.size > 0) wake();
  else last = 0;
}

function wake(): void {
  if (frame === 0) frame = requestAnimationFrame(tick);
}

export class Spring {
  value: number;
  target: number;
  velocity = 0;
  idle = true;
  k: number;
  c: number;
  readonly onUpdate: (() => void) | undefined;
  readonly onRest: (() => void) | undefined;
  private readonly near: number;

  constructor({ value = 0, k = 273, c = 28, near = 0.001, onUpdate, onRest }: SpringOptions = {}) {
    this.value = this.target = value;
    this.k = k;
    this.c = c;
    this.near = near;
    this.onUpdate = onUpdate;
    this.onRest = onRest;
  }

  /** Sends it there. Without a velocity it keeps its own. */
  to(target: number, velocity?: number): void {
    this.target = target;
    if (velocity !== undefined) this.velocity = velocity;
    if (isReducedMotion() || typeof requestAnimationFrame !== 'function') {
      this.set(target);
      this.onRest?.();
      return;
    }
    this.idle = false;
    moving.add(this);
    wake();
  }

  /** Puts it there at once. */
  set(value: number): void {
    this.stop();
    this.value = this.target = value;
    this.onUpdate?.();
  }

  /** Holds it where it is. */
  stop(): void {
    this.velocity = 0;
    this.idle = true;
    moving.delete(this);
  }

  /** One frame on. True when it has arrived. */
  step(seconds: number): boolean {
    const parts = Math.max(1, Math.ceil(seconds * 240));
    const dt = seconds / parts;
    for (let i = 0; i < parts; i++) {
      this.velocity += (-this.k * (this.value - this.target) - this.c * this.velocity) * dt;
      this.value += this.velocity * dt;
    }
    if (Math.abs(this.value - this.target) >= this.near || Math.abs(this.velocity) >= this.near * 40) return false;
    this.value = this.target;
    this.velocity = 0;
    this.idle = true;
    return true;
  }
}
