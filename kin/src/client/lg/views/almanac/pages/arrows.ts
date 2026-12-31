import type { KeyboardEvent } from 'react'

const WAYS: Readonly<Record<string, readonly [x: number, y: number]>> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }

/** The arrows go to the page that lies next in that direction, whatever its number on the shelf is. */
export function walkTheShelf(event: KeyboardEvent<HTMLElement>, selector: string): void {
  const way = WAYS[event.key]
  const from = event.target instanceof Element ? event.target.closest<HTMLElement>(selector) : null
  if (!way || !from || event.altKey || event.metaKey || event.ctrlKey) return
  const [ax, ay] = middleOf(from)
  let best: { readonly node: HTMLElement; readonly far: number } | null = null
  for (const node of event.currentTarget.querySelectorAll<HTMLElement>(`${selector}:not(.passing)`)) {
    if (node === from) continue
    const [bx, by] = middleOf(node)
    const along = (bx - ax) * way[0] + (by - ay) * way[1]
    const across = Math.abs((bx - ax) * way[1] + (by - ay) * way[0])
    if (along <= 8 || across > along * 1.6) continue
    const far = along + across * 2.4
    if (!best || far < best.far) best = { node, far }
  }
  if (!best) return
  event.preventDefault()
  best.node.focus({ preventScroll: true })
  best.node.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}
const middleOf = (node: HTMLElement): readonly [number, number] => [node.offsetLeft + node.offsetWidth / 2, node.offsetTop + node.offsetHeight / 2]
