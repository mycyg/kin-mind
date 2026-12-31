/* She is one bead: large in the window on her own page, small beside the dock on every other. Between the two she travels, and she can turn round half-way. */
import type { LivingWorld } from '../engine/world.js'
import { berthsOf } from '../ui/berth.js'
import { isReducedMotion } from '../ui/motion.js'
import { worldOf } from '../ui/pane.js'
import { Spring } from '../ui/spring.js'

/** width and height of the picture of the small bead, and how large it is worn */
const SMALL = 112
const WORN = 17.5

const clamp = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value))
const lerp = (from: number, to: number, t: number): number => from + (to - from) * t
const smooth = (t: number): number => t * t * (3 - 2 * t)

export interface Flight {
  /** beside the dock, or in the window. False if she did not travel: then the page has to bring her along by itself. */
  readonly to: (goal: 'dock' | 'home') => boolean
  readonly destroy: () => void
}

export function createFlight(kin: HTMLElement): Flight {
  const doc = kin.ownerDocument
  const lens = doc.createElement('div')
  lens.className = 'fly'
  lens.setAttribute('aria-hidden', 'true')
  lens.hidden = true
  const big = doc.createElement('canvas')
  const small = doc.createElement('canvas')
  small.width = small.height = SMALL
  const face = doc.createElement('div')
  face.className = 'eclipse-face'
  lens.append(big, small, face)
  kin.append(lens)

  interface Spot { readonly x: number; readonly y: number; readonly r: number }
  let home: Spot & { readonly size: number } = { x: 0, y: 0, r: 1, size: 0 }
  let dock: Spot = { x: 0, y: 0, r: WORN }
  let flying = false
  let turn = 0
  const eclipse = (): HTMLElement | null => kin.querySelector<HTMLElement>('.eclipse')

  /** At home means: where she will be once the conversation has gone down, not where it has pushed her. */
  function findPlaces(): boolean {
    const at = eclipse()
    const cockpit = at?.closest<HTMLElement>('.cockpit')
    if (!at || !cockpit) return false
    const held = ['--q', '--hush', '--push'].map((name) => [name, cockpit.style.getPropertyValue(name)] as const)
    for (const [name] of held) cockpit.style.setProperty(name, '0')
    const pane = kin.getBoundingClientRect()
    const box = at.getBoundingClientRect()
    for (const [name, value] of held) cockpit.style.setProperty(name, value || '0')
    if (box.width === 0) return false
    const { bead } = berthsOf(kin)
    home = { x: box.left - pane.left + box.width / 2, y: box.top - pane.top + box.height / 2, r: box.width * 0.285 * 1.03, size: box.width }
    dock = { x: bead.x + 30, y: kin.clientHeight - bead.bottom - 30, r: WORN }
    return true
  }

  /** She shrinks as something shrinks that one steps away from, and lies nearly on that line. */
  function draw(): void {
    if (!flying) return
    const p = trip.value
    const r = home.r * (dock.r / home.r) ** p
    const t = p * 0.55 + ((home.r - r) / (home.r - dock.r)) * 0.45
    lens.style.transform = `translate(${(lerp(home.x, dock.x, t) - r).toFixed(2)}px,${(lerp(home.y, dock.y, t) - r).toFixed(2)}px) scale(${(r / home.r).toFixed(5)})`
    small.style.opacity = smooth(clamp((p - 0.52) / 0.36, 0, 1)).toFixed(3)
    face.style.opacity = clamp(1 - p / 0.3, 0, 1).toFixed(3)
    eclipse()?.style.setProperty('--gone', clamp(p / 0.34, 0, 1).toFixed(3))
  }

  function lift(fresh: boolean): boolean {
    const world = worldOf(kin)
    if (!world || !findPlaces() || !world.portrait(big, fresh)) return false
    const pen = small.getContext('2d')
    pen?.clearRect(0, 0, SMALL, SMALL)
    if (world.smallBead) pen?.drawImage(world.smallBead, 0, 0)
    face.replaceChildren(...[...(eclipse()?.querySelector('.eclipse-face')?.children ?? [])].map((node) => node.cloneNode(true)))
    lens.style.width = lens.style.height = `${home.r * 2}px`
    lens.style.setProperty('--S', `${home.size}px`)
    lens.hidden = false
    flying = true
    return true
  }

  function finish(): void {
    flying = false
    lens.hidden = true
    for (const animation of lens.getAnimations()) animation.cancel()
    kin.removeAttribute('data-flight')
    eclipse()?.style.removeProperty('--gone')
  }

  function land(): void {
    if (!flying) return
    const mine = ++turn
    const world = worldOf(kin)
    if (trip.target === 1 || !world) return finish()
    // at home the place draws her again; only then the picture goes
    world.setAway(false)
    const { drawn } = world
    const see = (): void => {
      if (mine !== turn || !flying) return
      if (world.drawn < drawn + 2) {
        requestAnimationFrame(see)
        return
      }
      kin.removeAttribute('data-flight')
      const done = (): void => {
        if (mine === turn) finish()
      }
      lens.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 130, fill: 'forwards' }).finished.then(done, () => undefined)
    }
    see()
  }

  /** Out of the window she goes only once the place has been drawn without her: otherwise there are two of her for a moment. */
  function setOff(world: LivingWorld, end: number): void {
    const mine = turn, first = world.drawn, latest = performance.now() + 160
    const go = (): void => {
      if (mine !== turn) return
      if (end === 0 || trip.value > 0.01 || world.drawn >= first + 2 || performance.now() > latest) trip.to(end)
      else requestAnimationFrame(go)
    }
    go()
  }

  const trip: Spring = new Spring({ k: 150, c: 23.5, near: 0.002, onUpdate: draw, onRest: land })

  return {
    to: (goal) => {
      const world = worldOf(kin)
      const end = goal === 'dock' ? 1 : 0
      turn++
      for (const animation of lens.getAnimations()) animation.cancel()
      if (isReducedMotion() || !world || kin.dataset.motion === 'still' || (!flying && !lift(goal === 'home'))) {
        world?.setAway(false)
        trip.set(end)
        if (flying) finish()
        return false
      }
      world.setAway(true)
      world.hurry(900)
      kin.setAttribute('data-flight', '')
      draw()
      setOff(world, end)
      return true
    },
    destroy: () => {
      trip.stop()
      worldOf(kin)?.setAway(false)
      finish()
      lens.remove()
    },
  }
}
