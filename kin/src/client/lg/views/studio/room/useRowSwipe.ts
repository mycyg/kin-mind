/* On a phone a row is moved aside with the thumb. What it then does stands underneath it while it moves. */
import { useEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { iconNode } from '../../../ui/icons.js'
import type { IconName } from '../../../ui/icons.js'
import { drag, isDomElement, release, rubber } from '../../../ui/motion.js'
import { isNarrow } from './useSlide.js'

interface SwipeDeed { label: string; icon: IconName; run: () => void }

/** Past this it is meant. */
const CAUGHT = 92
const FARTHEST = 130

export function useRowSwipe(list: RefObject<HTMLElement | null>, deedOf: (id: string) => SwipeDeed | null): void {
  const latest = useRef(deedOf)
  useEffect(() => { latest.current = deedOf })
  useEffect(() => {
    const root = list.current
    if (!isDomElement(root)) return undefined
    let row: HTMLElement | null = null
    let front: HTMLElement | null = null
    let under: HTMLElement | null = null
    let deed: SwipeDeed | null = null
    let caught = false
    const put = (x: number) => {
      if (!front || !under) return
      front.style.transform = x ? `translateX(${x.toFixed(1)}px)` : ''
      const now = x < -CAUGHT
      if (now === caught) return
      caught = now
      under.toggleAttribute('data-caught', now)
      if (now) navigator.vibrate?.(6)
    }
    const clear = () => {
      if (front) front.style.transform = ''
      under?.remove()
      row?.removeAttribute('data-moved')
      row = front = under = deed = null
      caught = false
    }
    return drag(root, {
      axis: 'x',
      onStart: (event, distance) => {
        if (distance > 0 || row || !isNarrow(root)) return false
        const target = (event.target as Element).closest<HTMLElement>('.task')
        const open = target?.querySelector<HTMLElement>('.task-open')
        const found = target?.dataset.id ? latest.current(target.dataset.id) : null
        if (!target || !open || !found) return false
        const words = root.ownerDocument.createElement('span')
        words.className = 'task-under'
        words.append(iconNode(root.ownerDocument, found.icon, 18), found.label)
        target.prepend(words)
        target.setAttribute('data-moved', '')
        ;[row, front, under, deed] = [target, open, words, found]
        return true
      },
      onMove: (distance) => put(distance > 0 ? 0 : distance < -FARTHEST ? -FARTHEST + rubber(distance + FARTHEST, 120) : distance),
      onEnd: (distance, velocity) => {
        const meant = distance < -CAUGHT || velocity < -900
        const run = deed?.run
        release({
          from: Math.min(0, distance), to: meant ? -(row?.offsetWidth ?? 0) : 0, velocity, ...(meant ? { k: 210, c: 30 } : null), onUpdate: put,
          onRest: () => { clear(); if (meant) run?.() },
        })
      },
    })
  }, [list])
}
