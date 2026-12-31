/* Off the record the glass clouds over from where it was touched, and clears again the same way.
   Whatever the front has passed changes from words of light to words written on pale glass, or back. It can be turned round half-way. */
import { useLayoutEffect, useRef, useState } from 'react'
import { worldOf } from '../../ui/pane.js'
import { Spring } from '../../ui/spring.js'

/** How deep the front is, in px. */
const EDGE = 190
/** What changes with the front, piece by piece. */
const PIECES = '.sheet-head > *, .composer, .to-newest, .sheet-grip, .sheet-bead, .talk > *'

interface Point { readonly x: number; readonly y: number }
interface Mist {
  readonly fill: (from: Point) => void
  readonly clear: (from: Point) => void
  readonly destroy: () => void
}

/** `onRest` hears how it ended: clouded over, or clear. */
function createMist(sheet: HTMLElement, onRest: (clouded: boolean) => void): Mist | null {
  const mist = sheet.querySelector<HTMLElement>('.sheet-mist')
  if (!mist) return null
  const world = worldOf(sheet.closest<HTMLElement>('.kin'))
  let filling = false
  let back = false
  let far = 1
  let pieces: { readonly node: HTMLElement; readonly at: number; pale?: boolean }[] = []

  const drift = (): void => {
    const reach = front.value * far
    mist.style.setProperty('--fr', `${reach.toFixed(1)}px`)
    for (const piece of pieces) {
      const pale = reach - EDGE * 0.55 > piece.at === filling
      if (piece.pale === pale) continue
      piece.pale = pale
      piece.node.toggleAttribute('data-milk', pale)
      if (!filling && !back) piece.node.toggleAttribute('data-gone', !pale && piece.node.hasAttribute('data-whisper'))
    }
    world?.update({ fog: filling ? front.value : 1 - front.value })
    world?.hurry(90)
  }
  const rest = (): void => {
    const clouded = filling !== back
    sheet.removeAttribute('data-misting')
    mist.dataset.way = clouded ? 'on' : 'none'
    if (clouded) for (const { node } of pieces) node.removeAttribute('data-gone')
    onRest(clouded)
  }
  const front = new Spring({ k: 38, c: 12, near: 0.012, onUpdate: drift, onRest: rest }) // a second for the whole glass

  const begin = (fill: boolean, from: Point): void => {
    if (!front.idle) {
      back = filling !== fill
      front.to(back ? 0 : 1)
      return
    }
    const box = sheet.getBoundingClientRect()
    const x = Math.max(0, Math.min(box.width, from.x - box.left))
    const y = Math.max(0, Math.min(box.height, from.y - box.top))
    filling = fill
    back = false
    far = Math.max(...[[0, 0], [box.width, 0], [0, box.height], [box.width, box.height]].map(([a = 0, b = 0]) => Math.hypot(a - x, b - y))) + EDGE
    pieces = Array.from(sheet.querySelectorAll<HTMLElement>(PIECES), (node) => {
      const own = node.getBoundingClientRect()
      const [left, right] = [own.left - box.left, own.right - box.left]
      const near = (Math.max(left, Math.min(right, x)) + (left + right) / 2) / 2
      node.toggleAttribute('data-milk', !fill)
      return { node, at: Math.hypot(near - x, own.top + own.height / 2 - box.top - y), pale: !fill }
    })
    mist.dataset.way = fill ? 'fill' : 'clear'
    mist.style.setProperty('--fx', `${x.toFixed(0)}px`)
    mist.style.setProperty('--fy', `${y.toFixed(0)}px`)
    sheet.setAttribute('data-misting', '')
    front.set(0)
    front.to(1)
  }
  return {
    fill: (from) => begin(true, from),
    clear: (from) => begin(false, from),
    destroy: () => front.stop(),
  }
}

/** Clouds the glass over or clears it, from where the finger was last. True while it stands clouded. */
export function useMist(sheetOf: () => HTMLElement | null, on: boolean, turn: { readonly begins: (on: boolean) => void; readonly rests: (clouded: boolean) => void }): boolean {
  const [clouded, setClouded] = useState(false)
  const mist = useRef<Mist | null>(null)
  const touched = useRef<Point | null>(null)
  const latest = useRef(turn)
  latest.current = turn
  useLayoutEffect(() => {
    const sheet = sheetOf()
    if (!sheet) return undefined
    const made = mist.current = createMist(sheet, (is) => {
      setClouded(is)
      latest.current.rests(is)
    })
    const touch = (event: PointerEvent): void => { touched.current = { x: event.clientX, y: event.clientY } }
    document.addEventListener('pointerdown', touch, true)
    return () => {
      document.removeEventListener('pointerdown', touch, true)
      made?.destroy()
    }
  }, [])
  const was = useRef(false)
  useLayoutEffect(() => {
    if (was.current === on) return
    was.current = on
    latest.current.begins(on)
    const from = touched.current ?? { x: window.innerWidth / 2, y: window.innerHeight }
    if (on) mist.current?.fill(from)
    else mist.current?.clear(from)
  }, [on])
  return clouded && on
}
