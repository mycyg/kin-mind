/* What the day holds: drops of glass that lie on the light at their hours.

   An hour a hand has given one of them stays here until the list says the same; if it never does, the drop goes back. */
import { E, enter, isReducedMotion, leave, stagger } from '../../ui/motion.js'
import type { LeaveOptions } from '../../ui/motion.js'
import { clockOf } from '../canvas/digits.js'
import { DAY, minutesOf } from './measures.js'
import type { Measures } from './measures.js'
import type { DayItem, TubeParts, TubeSettings } from './types.js'

/** Drops that would touch take the next line up. More than three lines do not fit into the glass. */
const LINES = 3
/** From one drop to the next, and from one line to the next, in pixels. */
const ROOM = 22
const ROOM_NARROW = 19
const LINE = 20
const LINE_NARROW = 17
/** How long a given hour may wait for the list to confirm it. */
const PATIENCE = 4000

interface Given {
  readonly at: number
  /** What the list said before. */
  readonly was: number
  timer: number
}

interface Standing {
  readonly x: number
  readonly line: number
  readonly kind: string
  readonly done: boolean
}

const kindOf = (item: DayItem): string => item.kind ?? 'yours'

export class Drops {
  private readonly given = new Map<string, Given>()
  /** Where they stood last, so that one that is taken away can still leave. */
  private standing = new Map<string, Standing>()
  /** The one in the hand. It stands where the hand is. */
  held: string | null = null

  constructor(
    private readonly parts: TubeParts,
    private readonly size: Measures,
    private readonly settings: () => TubeSettings,
  ) {}

  find(id: string | null | undefined): DayItem | undefined {
    return id == null ? undefined : this.settings().items.find((item) => item.id === id)
  }
  /** The item whose drop is under a pointer. */
  under(target: EventTarget | null): DayItem | undefined {
    return target instanceof Element ? this.find(target.closest<HTMLElement>('.dew')?.dataset.id) : undefined
  }
  nodeOf(id: string): HTMLElement | null {
    return this.parts.drops.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)
  }
  minuteOf(item: DayItem): number {
    return this.given.get(item.id)?.at ?? minutesOf(item.at)
  }
  xOf(item: DayItem): number {
    return this.standing.get(item.id)?.x ?? this.size.xOf(this.minuteOf(item))
  }

  /** Each to its hour. */
  settle(): void {
    const { size } = this
    const room = size.narrow ? ROOM_NARROW : ROOM
    const minX = size.xOf(0)
    const maxX = size.xOf(DAY)
    const last = Array.from({ length: LINES }, () => -99)
    const lines: { readonly item: DayItem; readonly node: HTMLElement; readonly minutes: number; x: number }[][] = Array.from({ length: LINES }, () => [])
    this.standing = new Map()
    const inOrder = [...this.settings().items].sort((a, b) => this.minuteOf(a) - this.minuteOf(b))
    for (const item of inOrder) {
      const node = this.nodeOf(item.id)
      if (!node) continue
      const minutes = this.minuteOf(item)
      const raw = size.xOf(minutes)
      const free = last.findIndex((taken) => raw - taken >= room)
      const line = free < 0 ? last.indexOf(Math.min(...last)) : free
      const x = free < 0 ? Math.max(raw, last[line]! + room) : raw
      last[line] = x
      lines[line]!.push({ item, node, minutes, x })
    }
    for (let line = 0; line < lines.length; line++) {
      const row = lines[line]!
      for (let i = row.length - 1; i >= 0; i--) {
        const limit = i === row.length - 1 ? maxX : row[i + 1]!.x - room
        if (row[i]!.x > limit) row[i]!.x = Math.max(minX, limit)
      }
      for (const { item, node, minutes, x } of row) {
        const kind = kindOf(item)
        const done = item.done ?? false
        const tail = item.early && !done && kind === 'yours' ? Math.min((item.early / DAY) * size.span, x) : 0
        node.style.setProperty('--early', `${tail.toFixed(1)}px`)
        node.setAttribute('aria-valuenow', String(minutes))
        node.setAttribute('aria-valuetext', clockOf(minutes / 60))
        node.dataset.line = String(line)
        if (this.held !== item.id) this.put(node, x)
        this.standing.set(item.id, { x, line, kind, done })
      }
    }
  }

  put(node: HTMLElement, x: number): void {
    node.style.transform = this.spot(x, Number(node.dataset.line) || 0)
  }
  private spot(x: number, line: number): string {
    const { ground, narrow } = this.size
    return `translate(${x.toFixed(1)}px,${(ground - line * (narrow ? LINE_NARROW : LINE)).toFixed(1)}px)`
  }

  give(item: DayItem, minutes: number): void {
    const known = this.given.get(item.id)
    window.clearTimeout(known?.timer)
    this.given.set(item.id, { at: minutes, was: known?.was ?? minutesOf(item.at), timer: 0 })
    this.settle()
  }

  /** The hand has let go of it: this hour is meant. */
  keep(item: DayItem): void {
    const given = this.given.get(item.id)
    if (!given) return
    if (given.at === given.was) {
      this.forget(item.id)
      return
    }
    const goBack = (after: number): void => {
      window.clearTimeout(given.timer)
      given.timer = window.setTimeout(() => {
        if (this.given.get(item.id) !== given) return
        this.forget(item.id)
        this.settle()
      }, after)
    }
    const kept = this.settings().onMove?.(item.id, given.at / 60)
    if (kept instanceof Promise) {
      kept.then(
        () => goBack(PATIENCE),
        () => goBack(0),
      )
    } else goBack(PATIENCE)
  }

  /** The list has spoken: what it says counts again. */
  hear(items: readonly DayItem[]): void {
    for (const { id, at } of items) {
      const given = this.given.get(id)
      if (given && minutesOf(at) !== given.was) this.forget(id)
    }
  }

  private forget(id: string): void {
    window.clearTimeout(this.given.get(id)?.timer)
    this.given.delete(id)
  }

  stop(): void {
    for (const id of [...this.given.keys()]) this.forget(id)
  }

  /** The day is the same: what is new falls into the light, what is gone sinks into the ground. */
  change(): void {
    this.sinkMissing()
    const known = this.standing
    this.settle()
    for (const { id } of this.settings().items) if (!known.has(id)) this.fallIn(id)
  }

  /** Another day. way: 1 later, -1 earlier; everything passes in that direction. */
  exchange(way: number): void {
    for (const drop of this.standing.values()) this.seeOff(drop, { to: way > 0 ? 'left' : 'right', distance: 16 })
    this.settle()
    if (isReducedMotion()) return
    const coming = [...this.parts.drops.children].map((node) => node.firstElementChild).filter((drop) => drop instanceof HTMLElement)
    stagger(way > 0 ? coming : coming.reverse(), { from: way > 0 ? 'right' : 'left', distance: 30, scale: 0.7, spring: 'lens' }, 30)
  }

  private sinkMissing(): void {
    const here = new Set(this.settings().items.map((item) => item.id))
    for (const [id, drop] of this.standing) {
      if (!here.has(id)) this.seeOff(drop, { to: 'below', distance: 12, scale: 0.3 })
    }
  }

  private fallIn(id: string): void {
    const drop = this.nodeOf(id)?.firstElementChild
    if (!(drop instanceof HTMLElement)) return
    if (isReducedMotion()) enter(drop)
    else drop.animate([{ transform: 'translateY(-26px) scale(.4)', opacity: 0 }, { opacity: 1, offset: 0.3 }, { transform: 'none', opacity: 1 }], { ...E.lens })
  }

  /** The page has taken the drop away already. A likeness of it leaves in its place. */
  private seeOff({ x, line, kind, done }: Standing, way: LeaveOptions): void {
    const ghost = document.createElement('span')
    ghost.className = 'dew'
    ghost.dataset.k = kind
    ghost.toggleAttribute('data-done', done)
    ghost.style.transform = this.spot(x, line)
    const drop = document.createElement('i')
    ghost.append(drop)
    this.parts.ghosts.append(ghost)
    void leave(drop, way).then(() => ghost.remove())
  }

  /** No, with the head. */
  shake(id: string): void {
    if (isReducedMotion()) return
    const to = (x: number): Keyframe => ({ transform: `translateX(${x}px)` })
    this.nodeOf(id)?.firstElementChild?.animate([to(0), to(-4), to(3), to(0)], { duration: 240, easing: 'ease-out' })
  }
}
