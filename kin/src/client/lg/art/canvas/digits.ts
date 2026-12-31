/* A time, and digits that roll. */
import { E, isReducedMotion } from '../../ui/motion.js'

/** 16:36 */
export const clockOf = (hour: number): string => {
  const minutes = Math.round(hour * 60)
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

const shown = new WeakMap<HTMLElement, string>()

function slot(char: string): HTMLElement {
  const box = document.createElement('span')
  box.className = 'rolls'
  box.append(face(char))
  return box
}
function face(char: string): HTMLElement {
  const digit = document.createElement('i')
  digit.style.fontFamily = 'inherit' // Chinese pages set <i> in their brush hand
  digit.textContent = char
  return digit
}

/** Only the digits that change move, and they move the way time goes. `node` belongs to this function alone. */
export function roll(node: HTMLElement, text: string): void {
  const was = shown.get(node) ?? ''
  if (was === text) return
  shown.set(node, text)
  if (was.length !== text.length || isReducedMotion() || typeof node.animate !== 'function') {
    node.replaceChildren(...Array.from(text, slot))
    return
  }
  const way = text > was ? 1 : -1
  Array.from(text).forEach((char, index) => {
    const box = node.children[index]
    if (char === was[index] || box === undefined) return
    while (box.children.length > 1) box.firstElementChild?.remove()
    const old = box.firstElementChild
    const fresh = face(char)
    box.append(fresh)
    old
      ?.animate([{ transform: 'none', opacity: 1 }, { transform: `translateY(${-way * 60}%)`, opacity: 0 }], { duration: 150, easing: 'ease-out', fill: 'forwards' })
      .finished.then(
        () => old.remove(),
        () => old.remove(),
      )
    fresh.animate([{ transform: `translateY(${way * 60}%)`, opacity: 0 }, { transform: 'none', opacity: 1 }], { ...E.settle })
  })
}
