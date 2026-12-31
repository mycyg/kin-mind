/* Your words rise out of the field, take their own piece of glass on the way, and settle in the room that was made for them. */
import { E, enter, isReducedMotion } from '../../ui/motion.js'

/** Where the first letter stood in the field. */
export interface Launch { readonly x: number; readonly y: number; readonly many: boolean }

export function launchFrom(field: HTMLTextAreaElement): Launch | null {
  if (!field.value.trim() || isReducedMotion()) return null
  const box = field.getBoundingClientRect()
  const style = getComputedStyle(field)
  return { x: box.left + Number.parseFloat(style.paddingLeft), y: box.top + Number.parseFloat(style.paddingTop), many: field.offsetHeight > 48 }
}

const TIME = { duration: 430, fill: 'both' } as const
let landsAt = 0
/** So many ms until your words have landed; she does not begin before. */
export const untilLanded = (): number => Math.max(0, landsAt - performance.now())

export function lift(turn: HTMLElement, from: Launch): void {
  const said = turn.querySelector<HTMLElement>('.said')
  const sheet = turn.closest<HTMLElement>('.sheet')
  const plane = turn.closest<HTMLElement>('.sheet-plane')
  const talk = turn.closest<HTMLElement>('.talk')
  if (!said || !sheet || !plane || !talk || typeof said.animate !== 'function') return
  const doc = turn.ownerDocument
  const [there, room] = [said.getBoundingClientRect(), talk.getBoundingClientRect()]
  const style = getComputedStyle(said)
  const up = doc.createElement('div')
  up.className = 'aloft'
  const glass = doc.createElement('i')
  glass.className = 'said'
  const words = doc.createElement('span')
  words.textContent = said.textContent
  up.append(glass, words)
  up.setAttribute('aria-hidden', 'true')
  if (turn.hasAttribute('data-milk')) up.setAttribute('data-milk', '')
  Object.assign(up.style, {
    width: `${there.width + 0.5}px`, height: `${there.height}px`, padding: style.padding,
    left: `calc(50% + ${(there.left - room.left - room.width / 2).toFixed(1)}px)`,
    bottom: `${(room.bottom - there.bottom + Number.parseFloat(getComputedStyle(plane).bottom)).toFixed(1)}px`,
  })
  said.style.visibility = 'hidden'
  landsAt = performance.now() + TIME.duration
  sheet.append(up)
  const now = up.getBoundingClientRect()
  const dx = from.x - now.left - Number.parseFloat(style.paddingLeft)
  const dy = from.y - now.top - Number.parseFloat(style.paddingTop)
  up.animate([{ translate: `${dx}px 0` }, { translate: `${dx * 0.96}px 0`, offset: 0.16, easing: 'cubic-bezier(.45,0,.2,1)' }, { translate: '0 0' }], TIME)
  glass.animate([{ opacity: 0 }, { opacity: 0, offset: 0.12 }, { opacity: 1, offset: 0.62 }, { opacity: 1 }], TIME)
  if (from.many || there.height > 50) words.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 130 })
  const landed = (): void => {
    said.style.visibility = ''
    up.remove()
  }
  up.animate([{ transform: `translateY(${dy}px)` }, { transform: 'none' }], { ...E.sheet }).finished.then(landed, landed)
  const plate = turn.querySelector<HTMLElement>('.rode')
  if (plate) enter(plate, { distance: 26, delay: 60 })
}

/** A piece of glass is as wide as its longest line, not as wide as it might have been. */
export function snug(said: HTMLElement): void {
  said.style.width = ''
  const range = said.ownerDocument.createRange()
  range.selectNodeContents(said)
  const lines = [...range.getClientRects()].filter((line) => line.width > 0)
  if (lines.length < 2) return
  const style = getComputedStyle(said)
  const width = Math.max(...lines.map((line) => line.right)) - Math.min(...lines.map((line) => line.left))
  said.style.width = `${Math.ceil(width + Number.parseFloat(style.paddingLeft) + Number.parseFloat(style.paddingRight)) + 1}px`
}

/** What stands above moves over by so many pixels, then rests. */
export function shift(nodes: readonly HTMLElement[], by: number): void {
  if (Math.abs(by) < 1 || isReducedMotion()) return
  for (const node of nodes) node.animate?.([{ transform: `translateY(${by}px)` }, { transform: 'none' }], { ...E.sheet, composite: 'add' })
}
