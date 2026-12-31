/* Rooms side by side. Glass loses its blur inside something that fades, so the sheets of a room come and go one by one, never the room.
   On a phone the rooms follow a finger drawn across them, and the light under their names follows the rooms. */
import { drag, isDomElement, isReducedMotion, release, rubber, stagger } from '../../../ui/motion.js'
import type { ReleaseHandle } from '../../../ui/motion.js'

/** What a room is made of, as far as it moves. */
const PIECES = '.plane, .leaf, .pages-bar, .mem-bar, .people-bar, .this-day'
const SHEETS = '.plane, .leaf'
/** Things that are drawn sideways themselves. */
const OWN_WAY = '.cal, .tube, .people-bar, .seg, .search, input, textarea, .ribbon-grip, .cycle-ring, .year, .page-head, .person-room, [data-own-way]'
const MOST = 14
const PHONE = 600
const GAP = 20
const GIVES = 90
const FAR_ENOUGH = 0.38
const GLIDE = { k: 210, c: 27 }
/** Whatever is read within this time belongs to the arrival of a room, in ms. */
const WELCOME = 900

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value))
const between = (a: number, b: number, share: number): number => a + (b - a) * share

export interface RoomsTells {
  /** This room must have its content now. */
  readonly need: (index: number) => void
  /** One has gone there by hand. */
  readonly open: (index: number) => void
}

interface Beside {
  readonly way: 1 | -1
  readonly index: number
  readonly pane: HTMLElement
}

export class Rooms {
  /** How far down each room was left. */
  private readonly heights = new Map<number, number>()
  private readonly ends: (() => void)[] = []
  private leaving: { readonly pane: HTMLElement; readonly gone: readonly Animation[] } | null = null
  private beside: Beside | null = null
  private glide: ReleaseHandle | null = null
  /** Stops looking out for pieces that come late. */
  private waiting: (() => void) | null = null
  private x = 0
  private width = 0

  constructor(
    private readonly view: HTMLElement,
    private readonly page: HTMLElement,
    private at: number,
    private readonly tell: RoomsTells,
  ) {
    this.panes.forEach((pane, index) => (pane.hidden = index !== at))
    let from = 0
    this.ends.push(drag(page, {
      onStart: (event) => {
        if (view.clientWidth >= PHONE || (event.target instanceof Element && event.target.closest(OWN_WAY))) return false
        this.settle()
        this.width = view.clientWidth
        from = this.glide?.stop().x ?? 0
        this.glide = null
        view.setAttribute('data-swipe', '')
        return true
      },
      onMove: (distance) => {
        const x = from + distance
        const way = x < 0 ? 1 : -1
        this.lay(way)
        this.move(this.beside?.way === way ? x : rubber(x, GIVES))
      },
      onEnd: (_, velocity) => this.letGo(velocity),
    }))
    const { tabs } = this
    if (tabs && typeof ResizeObserver === 'function') {
      const sizes = new ResizeObserver(() => this.shine(this.at - this.x / ((this.width || 1) + GAP), false))
      sizes.observe(tabs)
      this.ends.push(() => sizes.disconnect())
    }
    this.shine(at, false)
  }

  dispose(): void {
    this.glide?.stop()
    this.waiting?.()
    for (const end of this.ends) end()
  }

  /** One goes there by its name. */
  to(index: number): void {
    const [old, next] = [this.panes[this.at], this.panes[index]]
    if (index === this.at || !old || !next) return
    this.settle()
    this.rest()
    const { view } = this
    const way = Math.sign(index - this.at)
    const was = view.scrollTop
    this.heights.set(this.at, was)
    this.at = index
    this.shine(index, true)
    const seen = isReducedMotion() ? [] : piecesOf(old)
    next.hidden = false
    const height = this.heights.get(index) ?? 0
    if (seen.length === 0) {
      old.hidden = true
      view.scrollTop = height
      return
    }
    old.setAttribute('data-out', '')
    old.style.top = `${old.offsetTop + height - was}px`
    view.scrollTop = height
    const gone = seen.map((piece) => piece.animate([{ transform: 'none', opacity: 1 }, { transform: `translateX(${way * -26}px)`, opacity: 0 }], { duration: 110, easing: 'cubic-bezier(.3,.6,.6,1)', fill: 'forwards' }))
    const mine = { pane: old, gone }
    this.leaving = mine
    const over = (): void => {
      if (this.leaving === mine) this.settle()
    }
    Promise.all(gone.map((one) => one.finished)).then(over, over)
    this.welcome(next, way)
  }

  /** The pieces of a room come in from its side; also those that were still being read when one went there. */
  private welcome(pane: HTMLElement, way: number): void {
    this.waiting?.()
    const known = new Set<HTMLElement>()
    const began = performance.now()
    const come = (): void => {
      const fresh = piecesOf(pane).filter((piece) => !known.has(piece))
      for (const piece of fresh) known.add(piece)
      stagger(fresh, { from: way > 0 ? 'right' : 'left', distance: 34, scale: 1, delay: Math.max(0, 80 - (performance.now() - began)) }, 20)
    }
    come()
    if (typeof MutationObserver !== 'function') return
    const late = new MutationObserver(come)
    late.observe(pane, { childList: true, subtree: true })
    const timer = window.setTimeout(() => this.waiting?.(), WELCOME)
    this.waiting = () => {
      window.clearTimeout(timer)
      late.disconnect()
      this.waiting = null
    }
  }

  private get panes(): HTMLElement[] {
    return [...this.page.children].filter((node): node is HTMLElement => isDomElement(node) && node.classList.contains('pane'))
  }
  private get tabs(): HTMLElement | null {
    return this.page.querySelector<HTMLElement>('.page-head .tabs')
  }

  /** The light under the names. A place between two rooms puts it between two names. */
  private shine(place: number, glides: boolean): void {
    const { tabs } = this
    const names = tabs ? [...tabs.querySelectorAll<HTMLElement>('[role="tab"]')] : []
    const light = tabs?.querySelector<HTMLElement>('.tabs-light')
    const index = clamp(Math.floor(place), 0, names.length - 1)
    const [a, b] = [names[index], names[Math.min(index + 1, names.length - 1)]]
    if (!tabs || !light || !a || !b || a.offsetWidth === 0) return
    const share = clamp(place - index, 0, 1)
    light.style.transition = glides ? '' : 'none'
    light.style.width = `${between(a.offsetWidth, b.offsetWidth, share).toFixed(1)}px`
    light.style.transform = `translateX(${between(a.offsetLeft, b.offsetLeft, share).toFixed(1)}px)`
    names.forEach((name, i) => name.style.setProperty('--on', clamp(1 - Math.abs(place - i), 0, 1).toFixed(3)))
    const room = tabs.scrollWidth - tabs.clientWidth
    if (room > 0) tabs.scrollTo({ left: clamp(between(a.offsetLeft, b.offsetLeft, share) - 24, 0, room), behavior: glides && !isReducedMotion() ? 'smooth' : 'auto' })
  }

  /** The room next door, at the height one looks at. */
  private lay(way: 1 | -1): void {
    if (this.beside?.way === way) return
    this.clearBeside()
    const index = this.at + way
    const [here, pane] = [this.panes[this.at], this.panes[index]]
    if (!here || !pane) return
    this.tell.need(index)
    pane.hidden = false
    pane.setAttribute('data-out', '')
    pane.style.top = `${here.offsetTop + this.view.scrollTop - (this.heights.get(index) ?? 0)}px`
    this.beside = { way, index, pane }
  }

  private move(x: number): void {
    this.x = x
    const here = this.panes[this.at]
    const step = this.width + GAP
    if (here) here.style.transform = x === 0 ? '' : `translateX(${x.toFixed(1)}px)`
    if (this.beside) this.beside.pane.style.transform = `translateX(${(x + this.beside.way * step).toFixed(1)}px)`
    this.shine(this.at - x / step, false)
  }

  private letGo(velocity: number): void {
    const far = this.x + velocity * 0.2
    const goes = this.beside && Math.abs(far) > this.width * FAR_ENOUGH && Math.sign(far) === -this.beside.way ? this.beside : null
    const old = this.panes[this.at]
    if (goes && old) {
      const { view } = this
      const [was, height, left] = [view.scrollTop, this.heights.get(goes.index) ?? 0, this.at]
      this.heights.set(left, was)
      this.at = goes.index
      // the room one comes to takes the floor; the one that is left lies beside it until the movement ends
      clear(goes.pane)
      old.setAttribute('data-out', '')
      old.style.top = `${goes.pane.offsetTop + height - was}px`
      view.scrollTop = height
      this.beside = { way: goes.way === 1 ? -1 : 1, pane: old, index: left }
      this.move(this.x + goes.way * (this.width + GAP))
      this.tell.open(goes.index)
    }
    this.glide = release({ from: this.x, to: 0, velocity, ...GLIDE, onUpdate: (x) => this.move(x), onRest: () => this.rest() })
  }

  /** A swipe is over: one room, in its place. */
  private rest(): void {
    this.glide?.stop()
    this.glide = null
    if (!this.view.hasAttribute('data-swipe')) return
    this.move(0)
    this.clearBeside()
    this.view.removeAttribute('data-swipe')
  }

  /** Whatever was still on its way out is out. */
  private settle(): void {
    if (!this.leaving) return
    const { pane, gone } = this.leaving
    this.leaving = null
    pane.hidden = true
    for (const one of gone) one.cancel()
    clear(pane)
  }

  private clearBeside(): void {
    if (!this.beside) return
    this.beside.pane.hidden = true
    clear(this.beside.pane)
    this.beside = null
  }
}

function clear(pane: HTMLElement): void {
  pane.style.top = pane.style.transform = ''
  pane.removeAttribute('data-out')
}

/** The pieces of a room one sees just now, each of them once. */
function piecesOf(pane: HTMLElement): HTMLElement[] {
  const height = pane.ownerDocument.defaultView?.innerHeight ?? 0
  return [...pane.querySelectorAll<HTMLElement>(PIECES)].filter((piece) => {
    if (piece.offsetWidth === 0 || piece.parentElement?.closest(SHEETS)) return false
    const { top, bottom } = piece.getBoundingClientRect()
    return bottom > -40 && top < height + 40
  }).slice(0, MOST)
}
