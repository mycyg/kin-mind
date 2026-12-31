/* From the page of the new task into the room: the sentence rises out of the field and is the first thing said, and the lit
   balls fly to where they stand from now on. */
import { isDomElement, isReducedMotion } from '../../../ui/motion.js'
import type { Leaving } from '../LaunchComposer.js'

const FLY = { duration: 720, easing: 'cubic-bezier(.32,.9,.28,1)', fill: 'backwards' } as const

/** Lays something where something else was a moment ago and lets it go to its own place, in a slight arc. */
function from(node: HTMLElement, was: DOMRect, delay: number): void {
  const now = node.getBoundingClientRect()
  if (!now.width) return
  const x = was.left + was.width / 2 - now.left - now.width / 2, y = was.top + was.height / 2 - now.top - now.height / 2, size = was.width / now.width
  node.animate([
    { transform: `translate(${x}px, ${y}px) scale(${size})` },
    { transform: `translate(${x * .42}px, ${y * .42 - 26}px) scale(${1 + (size - 1) * .42})`, offset: .5 },
    { transform: 'none' },
  ], { ...FLY, delay })
}

export function flyIn(room: HTMLElement, { faces, field }: Leaving): void {
  if (isReducedMotion() || typeof room.animate !== 'function') { room.animate?.([{ opacity: 0 }, { opacity: 1 }], 180); return }
  room.querySelector('.room-top')?.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 420, delay: 160, fill: 'backwards', easing: 'ease-out' })
  // in the row under the name, or close together at its side on a phone
  const seats = [...room.querySelectorAll<HTMLElement>('.seat')].filter((seat) => seat.offsetWidth > 0)
  const places = seats.length ? seats.map((seat) => ({ id: seat.dataset.helper ?? '', face: seat.querySelector<HTMLElement>('.who'), words: seat.querySelector<HTMLElement>(':scope > span:last-child') }))
    : [...room.querySelectorAll<HTMLElement>('.room-crew .who')].map((face) => ({ id: face.dataset.id ?? '', face, words: null }))
  places.forEach(({ id, face, words }, index) => {
    const was = faces.get(id)
    if (face && was) from(face, was, index * 45)
    else face?.animate([{ opacity: 0, transform: 'scale(.4)' }, { opacity: 1, transform: 'none' }], { duration: 420, delay: 260, fill: 'backwards', easing: 'ease-out' })
    words?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, delay: 420 + index * 45, fill: 'backwards' })
  })
  const said = room.querySelector<HTMLElement>('.msg[data-from="you"] .said'), now = said?.getBoundingClientRect()
  if (isDomElement(said) && now && field) {
    said.animate([
      { transform: `translate(${field.left - now.left - 18}px, ${field.top - now.top - 11}px)`, opacity: .3 },
      { opacity: 1, offset: .3 },
      { transform: 'none', opacity: 1 },
    ], { duration: 640, easing: 'cubic-bezier(.25,1.05,.32,1)', fill: 'backwards' })
  }
  room.querySelector('.room-composer')?.animate([{ opacity: 0, transform: 'translateY(-10px)' }, { opacity: 1, transform: 'none' }], { duration: 380, delay: 120, fill: 'backwards', easing: 'ease-out' })
}
