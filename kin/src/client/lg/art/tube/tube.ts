/* The day as light, under a hand. DayTube.tsx puts the parts into the page; here they answer to pointer and keys.

   The eye rests at now. It follows a pointer, and goes home when it is let go. An hour that is pressed, not only passed
   over, is held: the place outside goes there too, and a small plus stands beside it for a moment. */
import { drag, release, rubber } from '../../ui/motion.js'
import type { ReleaseHandle } from '../../ui/motion.js'
import { clamp } from '../canvas/tone.js'
import { Daylight } from './daylight.js'
import { Drops } from './drops.js'
import { Eye } from './eye.js'
import { DAY, LATEST, Measures, minutesOf } from './measures.js'
import { Outside } from './outside.js'
import type { DayItem, TubeParts, TubeSettings } from './types.js'

const DROP = { k: 300, c: 27 }
/** How far a drop gives that may not go further, in pixels. */
const GIVES = 30
const LONG_PRESS = 430
/** How long an hour stays after the hand has gone, in ms. */
const LINGER = 2600
const LINGER_WITH_DROP = 1200
const LINGER_AFTER_WORDS = 900
const LINGER_AFTER_ADDING = 600
/** Keys are pressed one after the other: the last one is meant. */
const KEYS_DONE = 700

const KEY_STEPS: Readonly<Record<string, number>> = { ArrowRight: 15, ArrowUp: 15, ArrowLeft: -15, ArrowDown: -15, PageUp: 120, PageDown: -120 }
const DROP_STEPS: Readonly<Record<string, number>> = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5 }

/** A drop in the hand, or on its way out of it. */
interface Pull {
  readonly item: DayItem
  readonly node: HTMLElement
  readonly from: number
  x: number
  swing: ReleaseHandle | null
}

export class Tube {
  private readonly size = new Measures()
  private readonly daylight: Daylight
  private readonly eye: Eye
  private readonly drops: Drops
  private readonly outside: Outside
  private readonly ends: (() => void)[] = []

  /** The minute one looked at last. */
  private looked = 0
  private pressed = false
  private pull: Pull | null = null
  /** It lingers: for a while, or until somebody says otherwise. */
  private stays: 'no' | 'a while' | 'until told' = 'no'
  private adding = false
  private menuOpen = false
  private readonly timers = { stay: 0, press: 0, keys: 0 }

  constructor(
    private readonly parts: TubeParts,
    private settings: TubeSettings,
  ) {
    const current = (): TubeSettings => this.settings
    this.daylight = new Daylight(parts, this.size, () => this.eye.stand())
    this.eye = new Eye(parts, this.size, this.daylight, (id) => this.settings.onLit?.(id))
    this.drops = new Drops(parts, this.size, current)
    this.outside = new Outside(current)
    this.listenToTrack()
    this.listenToWords()
    this.listenToDrops()
    this.ends.push(this.listenToPull())
    const sizes = new ResizeObserver(() => this.fit())
    sizes.observe(parts.root)
    this.ends.push(() => sizes.disconnect())
  }

  dispose(): void {
    for (const end of this.ends) end()
    for (const timer of Object.values(this.timers)) window.clearTimeout(timer)
    this.pull?.swing?.stop()
    this.daylight.stop()
    this.eye.stop()
    this.drops.stop()
    this.outside.stop()
  }

  /** The page knows something new, and its drops are in place already. */
  update(settings: TubeSettings): void {
    const before = this.settings
    this.settings = settings
    this.drops.hear(settings.items)
    if (this.pull && !this.drops.find(this.pull.item.id)) this.drop()
    if (this.size.width === 0) return

    this.daylight.show(settings.place, true)
    this.standAtNow()
    const way = Math.sign(dayNumber(settings) - dayNumber(before))
    if (way !== 0) {
      this.drops.exchange(way)
      this.home(true)
      return
    }
    this.drops.change()
    if (settings.lit !== before.lit) this.pointAt(settings.lit ?? null)
    else if (settings.today && !this.busy && !this.looking) this.rest(false)
  }

  private fit(): void {
    if (this.parts.root.clientWidth === 0) return
    this.size.take(this.parts)
    this.daylight.show(this.settings.place, false)
    this.standAtNow()
    this.drops.settle()
    if (!this.pressed && !this.pull) this.home(false)
  }

  private standAtNow(): void {
    const { now, today } = this.settings
    this.parts.now.hidden = !today
    this.parts.now.style.transform = `translateX(${this.size.xOf(now * 60).toFixed(1)}px)`
  }

  private get looking(): boolean {
    return this.parts.root.hasAttribute('data-look')
  }
  private get busy(): boolean {
    return this.pressed || this.pull !== null || this.stays !== 'no'
  }

  /** The hand, or a key, has something to look at. */
  private look(): void {
    this.leaveOff()
    this.parts.root.setAttribute('data-look', '')
  }
  private leaveOff(): void {
    window.clearTimeout(this.timers.stay)
    this.stays = 'no'
    this.parts.root.removeAttribute('data-stay')
  }
  private stay(ms: number | null): void {
    this.leaveOff()
    this.stays = ms === null ? 'until told' : 'a while'
    this.parts.root.setAttribute('data-stay', '')
    if (ms !== null) this.timers.stay = window.setTimeout(() => this.home(true), ms)
  }
  private home(glide: boolean): void {
    this.leaveOff()
    this.parts.root.removeAttribute('data-look')
    this.outside.home()
    this.rest(glide)
  }
  /** At now, where there is nothing to add to the time. Another day has no now. */
  private rest(glide: boolean): void {
    if (this.settings.today) this.eye.see(minutesOf(this.settings.now), { words: '', glide })
    else this.eye.close()
  }

  private seeHour(minutes: number, glide: boolean, x?: number): void {
    this.looked = minutes
    const words = this.settings.says?.(minutes / 60) || this.daylight.says(minutes / 60)
    this.eye.see(minutes, { words, glide, x })
  }
  private seeItem(item: DayItem, look: { readonly glide?: boolean; readonly x?: number; readonly words?: string } = { glide: true }): void {
    this.eye.see(this.drops.minuteOf(item), { words: item.title, id: item.id, x: this.drops.xOf(item), ...look })
  }

  /** Somewhere else one points at an item: its drop answers. */
  private pointAt(id: string | null): void {
    if (this.pressed || this.pull || id === this.eye.lit) return
    const item = this.drops.find(id)
    if (!item) {
      this.home(true)
      return
    }
    this.look()
    this.outside.home()
    this.seeItem(item)
  }

  private on<K extends keyof HTMLElementEventMap>(node: HTMLElement, types: K | readonly K[], run: (event: HTMLElementEventMap[K]) => void): void {
    for (const type of typeof types === 'string' ? [types] : types) {
      node.addEventListener(type, run)
      this.ends.push(() => node.removeEventListener(type, run))
    }
  }

  private xOf(event: MouseEvent): number {
    return event.clientX - this.parts.root.getBoundingClientRect().left
  }

  private listenToTrack(): void {
    const { root, track } = this.parts
    const hold = (event: PointerEvent, glide: boolean): void => {
      const x = this.xOf(event)
      this.seeHour(this.size.minuteAt(x), glide, this.size.inside(x))
      this.outside.go(this.looked)
    }

    this.on(track, 'pointerdown', (event) => {
      if (event.button !== 0 || !event.isPrimary) return
      this.pressed = true
      this.look()
      track.setPointerCapture(event.pointerId)
      hold(event, true)
    })
    this.on(root, 'pointermove', (event) => {
      if (this.pressed) hold(event, false)
      else this.passOver(event)
    })
    this.on(root, 'pointerleave', () => {
      if (!this.busy) this.home(true)
    })
    this.on(track, ['pointerup', 'pointercancel'], (event) => {
      if (!this.pressed) return
      this.pressed = false
      const draft = this.settings.items.find((item) => item.draft)
      if (event.type === 'pointercancel') this.home(true)
      else if (draft) this.place(draft)
      else this.stay(LINGER)
    })
    this.on(track, 'keydown', (event) => this.pressKey(event))
    this.on(track, 'blur', () => {
      // while it lingers its own clock takes it home: the plus beside it has to stand still to be pressed
      if (!this.busy && this.looking) this.home(true)
    })
  }

  /** A mouse that only passes reads; the place outside stays where it is. */
  private passOver(event: PointerEvent): void {
    if (event.pointerType !== 'mouse' || event.buttons !== 0 || this.busy) return
    if (event.target instanceof Element && event.target.closest('.tube-say')) return
    const first = !this.looking
    this.look()
    const item = this.drops.under(event.target)
    if (item) {
      if (this.eye.lit !== item.id) this.seeItem(item)
      return
    }
    const x = this.xOf(event)
    this.seeHour(this.size.minuteAt(x), first || this.eye.lit !== null, this.size.inside(x))
  }

  private pressKey(event: KeyboardEvent): void {
    const { now, today } = this.settings
    const from = this.looking ? this.looked : today ? now * 60 : DAY / 2
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      this.add(from, this.parts.track)
      return
    }
    if (event.key === 'Escape') {
      if (!this.looking) return
      event.stopPropagation()
      this.home(true)
      return
    }
    const step = KEY_STEPS[event.key]
    const to = event.key === 'Home' ? 0 : event.key === 'End' ? DAY - 1 : step === undefined ? null : clamp(Math.round((from + step) / 15) * 15, 0, DAY - 1)
    if (to === null) return
    event.preventDefault()
    this.look()
    this.seeHour(to, true)
    this.outside.go(to)
  }

  /** What is still being written takes the hour that was pressed. */
  private place(draft: DayItem): void {
    this.drops.give(draft, this.size.toStep(this.looked))
    this.drops.keep(draft)
    this.seeItem(draft)
    this.stay(LINGER_WITH_DROP)
  }

  private listenToWords(): void {
    const { say, plus } = this.parts
    this.on(say, 'pointerenter', () => {
      if (this.stays === 'a while') this.stay(null)
    })
    this.on(say, 'pointerleave', () => {
      if (this.stays === 'until told' && !this.adding) this.stay(LINGER_AFTER_WORDS)
    })
    this.on(plus, 'click', () => this.add(this.looked, plus))
  }

  private add(minutes: number, source: HTMLElement): void {
    const { onAdd } = this.settings
    if (!onAdd) return
    this.stay(null)
    this.adding = true
    const done = (): void => {
      this.adding = false
      if (this.stays === 'until told') this.stay(LINGER_AFTER_ADDING)
    }
    void Promise.resolve(onAdd(this.size.toStep(minutes) / 60, source)).then(done, done)
  }

  private listenToDrops(): void {
    const { drops } = this.parts
    this.on(drops, 'pointerdown', (event) => {
      const item = this.drops.under(event.target)
      if (!item || event.button !== 0) return
      this.menuOpen = false
      window.clearTimeout(this.timers.press)
      if (event.pointerType !== 'mouse') this.timers.press = window.setTimeout(() => this.openMenu(item), LONG_PRESS)
    })
    this.on(drops, ['pointerup', 'pointercancel'], () => window.clearTimeout(this.timers.press))
    this.on(drops, 'contextmenu', (event) => {
      const item = this.drops.under(event.target)
      if (!item || !this.settings.onMenu) return
      event.preventDefault()
      if (!this.menuOpen) this.openMenu(item)
    })
    this.on(drops, 'click', (event) => {
      const item = this.drops.under(event.target)
      if (!item) return
      if (this.menuOpen) {
        this.menuOpen = false
        return
      }
      this.look()
      this.seeItem(item)
      this.stay(LINGER)
      const node = this.drops.nodeOf(item.id)
      if (node) this.settings.onOpen?.(item.id, node)
    })
    this.on(drops, 'keydown', (event) => {
      const item = this.drops.under(event.target)
      const step = DROP_STEPS[event.key]
      if (!item || step === undefined) return
      event.preventDefault()
      if (!item.movable) {
        this.drops.shake(item.id)
        return
      }
      this.move(item, clamp(this.drops.minuteOf(item) + step * (event.shiftKey ? 6 : 1), 0, LATEST))
      this.seeItem(item)
      window.clearTimeout(this.timers.keys)
      this.timers.keys = window.setTimeout(() => this.drops.keep(item), KEYS_DONE)
    })
    this.on(drops, 'focusin', (event) => {
      const item = this.drops.under(event.target)
      if (!item || !(event.target instanceof Element) || !event.target.matches(':focus-visible')) return
      this.look()
      this.seeItem(item)
    })
    this.on(drops, 'focusout', () => {
      if (!this.busy) this.home(true)
    })
  }

  private openMenu(item: DayItem): void {
    const node = this.drops.nodeOf(item.id)
    if (!node || !this.settings.onMenu) return
    this.menuOpen = true
    navigator.vibrate?.(8)
    this.settings.onMenu(item.id, node)
  }

  private move(item: DayItem, minutes: number): void {
    if (minutes === this.drops.minuteOf(item)) return
    this.drops.give(item, minutes)
    this.settings.onMoving?.(item.id, minutes / 60)
  }

  private listenToPull(): () => void {
    return drag(this.parts.drops, {
      handle: '.dew',
      onStart: (event) => {
        const item = this.drops.under(event.target)
        const node = item && this.drops.nodeOf(item.id)
        if (!item || !node || this.menuOpen) return false
        window.clearTimeout(this.timers.press)
        this.drop()
        this.look()
        const x = this.drops.xOf(item)
        this.pull = { item, node, from: x, x, swing: null }
        this.drops.held = item.id
        node.setAttribute('data-held', '')
        this.parts.root.setAttribute('data-drag', '')
        return true
      },
      onMove: (distance) => {
        if (this.pull?.item.movable) this.pullAlong(this.pull, distance)
        else if (this.pull) this.pullInVain(this.pull, distance)
      },
      onEnd: (_distance, velocity) => {
        if (this.pull) this.letSwing(this.pull, velocity)
      },
    })
  }

  private pullAlong(pull: Pull, distance: number): void {
    const { size, drops } = this
    const wanted = pull.from + distance
    const nearest = clamp(wanted, size.xOf(0), size.xOf(LATEST))
    pull.x = nearest + rubber(wanted - nearest, GIVES)
    drops.put(pull.node, pull.x)
    const minutes = size.toStep(size.minuteAt(pull.x))
    this.move(pull.item, minutes)
    this.seeItem(pull.item, { x: pull.x })
    this.outside.go(minutes)
  }

  private pullInVain(pull: Pull, distance: number): void {
    pull.x = pull.from + rubber(distance, GIVES)
    this.drops.put(pull.node, pull.x)
    this.seeItem(pull.item, { x: pull.x, words: pull.item.kind === 'hers' ? '已经发生了' : '这件挪不动' })
  }

  private letSwing(pull: Pull, velocity: number): void {
    const { item, node } = pull
    // the spring moves it now; the transition of its style would only trail behind
    node.style.transition = 'none'
    node.removeAttribute('data-held')
    this.parts.root.removeAttribute('data-drag')
    pull.swing = release({
      from: pull.x,
      to: this.size.xOf(this.drops.minuteOf(item)),
      velocity: velocity * (item.movable ? 0.3 : 0.1),
      ...DROP,
      onUpdate: (x) => {
        this.drops.put(node, x)
        this.eye.follow(x)
      },
      onRest: () => this.drop(),
    })
    if (item.movable) this.drops.keep(item)
    this.stay(LINGER_WITH_DROP)
  }

  /** The drop is out of the hand and at its place, or has to be there now because the hand wants another one. */
  private drop(): void {
    const { pull } = this
    if (!pull) return
    this.pull = null
    this.drops.held = null
    pull.swing?.stop()
    pull.node.style.transition = ''
    pull.node.removeAttribute('data-held')
    this.parts.root.removeAttribute('data-drag')
    this.drops.settle()
  }
}

const dayNumber = ({ place: { date: [year, month, day] } }: TubeSettings): number => Date.UTC(year, month - 1, day) / 864e5
