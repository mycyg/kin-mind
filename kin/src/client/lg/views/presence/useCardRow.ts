/* The instruments in one row, where the pane is too narrow for two columns. One number, x, places them all, and the world cuts
   their glass from the same places in the same frame. It lies under the finger from the first pixel and keeps its speed. */
import { useLayoutEffect } from 'react'
import type { RefObject } from 'react'
import { hasOpenMenu } from '../../ui/menu-controller.js'
import { drag, isReducedMotion, paneOf, release, rubber } from '../../ui/motion.js'
import type { ReleaseHandle } from '../../ui/motion.js'

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))
const smooth = (t: number): number => t * t * (3 - 2 * t)
const lengthOf = (style: CSSStyleDeclaration, name: string): number => Number.parseFloat(style.getPropertyValue(name)) || 0

/** A flick of this speed goes on to the next card, however short it was. */
const FLICK = 260
const GLIDE = { k: 190, c: 25.5 }

/** `[data-card]` inside the cockpit are the cards, the points in `.where-dots` stand for them, both in the order of the row. */
export function useCardRow(kinRef: { readonly current: HTMLElement | null }, cockpitRef: RefObject<HTMLElement | null>, order: readonly string[]): void {
  useLayoutEffect(() => {
    const box = cockpitRef.current
    const kin = paneOf(kinRef, box)
    const where = box?.querySelector<HTMLElement>('.where')
    const slider = where?.querySelector<HTMLElement>('.where-dots')
    const view = box?.ownerDocument.defaultView
    if (!box || !kin || !where || !slider || !view) return undefined
    const dots = [...slider.querySelectorAll<HTMLElement>('i')]
    const cards = order.flatMap((id) => box.querySelector<HTMLElement>(`[data-card="${id}"]`) ?? [])

    let on = false
    let flat = false
    let x = 0
    let at = 0
    let stops: number[] = [0]
    let [card, gap, lead, width] = [1, 0, 0, 1]
    let glide: ReleaseHandle | null = null
    let from = 0
    let began = 0
    let caught = false
    let wheel: ReturnType<typeof setTimeout> | undefined

    const leftOf = (index: number): number => lead + index * (card + gap) - x
    const seen = (index: number): number => clamp(Math.min(leftOf(index) + card, width) - Math.max(leftOf(index), 0), 0, card) / card
    const last = (): number => stops[stops.length - 1] ?? 0
    const nearest = (value: number): number => stops.reduce((best, stop, index) => (Math.abs(stop - value) < Math.abs((stops[best] ?? 0) - value) - 0.5 ? index : best), 0)
    const halt = (): void => {
      glide?.stop()
      glide = null
    }

    const place = (value: number): void => {
      x = value
      cards.forEach((node, index) => {
        const left = leftOf(index)
        node.style.setProperty('transform', `translateX(${left.toFixed(2)}px)`, isReducedMotion() ? 'important' : '') // where it stands, not how it moves
        node.style.setProperty('--near', flat ? clamp(1 + left / (card * 0.42), 0, 1).toFixed(3) : '1')
        dots[index]?.style.setProperty('--lit', smooth(clamp((seen(index) - 0.42) / 0.5, 0, 1)).toFixed(3))
      })
    }
    const to = (index: number, velocity = 0): void => {
      at = clamp(index, 0, cards.length - 1)
      slider.setAttribute('aria-valuenow', String(at + 1))
      slider.setAttribute('aria-valuetext', dots[at]?.dataset.says ?? '')
      halt()
      const stop = stops[at] ?? 0
      if (Math.abs(stop - x) < 0.5 && velocity === 0) return place(stop)
      glide = release({ from: x, to: stop, velocity, ...GLIDE, onUpdate: place, onRest: () => (glide = null) })
    }

    const measure = (): void => {
      if (box.offsetWidth === 0) return // another page is open; it is measured on the way back
      const was = on
      on = getComputedStyle(where).display !== 'none'
      box.toggleAttribute('data-row', on)
      if (!on) {
        if (!was) return
        halt()
        for (const node of cards) {
          node.style.removeProperty('transform')
          node.style.removeProperty('--near')
        }
        return
      }
      flat = kin.dataset.form === 'flat'
      width = where.clientWidth || 1
      card = cards[0]?.offsetWidth || 1
      gap = lengthOf(getComputedStyle(box), '--card-gap') || 10
      lead = flat ? 0 : Number.parseFloat(getComputedStyle(where).paddingLeft) || 0
      const several = flat || width - lead * 2 + gap + 1 >= 2 * (card + gap)
      const end = Math.max(0, lead * 2 + cards.length * (card + gap) - gap - width)
      stops = cards.map((_, index) => clamp(several ? index * (card + gap) : lead + index * (card + gap) + card / 2 - width / 2, 0, end))
      if (glide) to(at)
      else place(stops[at] ?? 0)
    }
    measure()

    const undrag = drag(box, {
      axis: 'x',
      handle: '.inst, .where',
      onStart: () => {
        if (!on || hasOpenMenu(kin)) return false
        halt()
        caught = false
        from = x
        began = nearest(x)
        box.setAttribute('data-moving', '')
        return true
      },
      onMove: (distance) => {
        const value = from - distance
        place(value < 0 ? -rubber(-value, width * 0.5) : value > last() ? last() + rubber(value - last(), width * 0.5) : value)
      },
      onEnd: (_, velocity) => {
        box.removeAttribute('data-moving')
        let index = nearest(x - velocity * 0.15)
        if (Math.abs(velocity) > FLICK && index === began) index += velocity < 0 ? 1 : -1
        to(index, -velocity)
      },
    })

    const cardAt = (target: EventTarget | null): number => (target instanceof Element ? cards.findIndex((node) => node.contains(target)) : -1)
    /* a hand laid on the moving row stops it */
    const down = (event: PointerEvent): void => {
      if (!on || !glide || !(event.target instanceof Element) || !event.target.closest('.inst, .where')) return
      halt()
      caught = true
    }
    const up = (): void => {
      if (!caught) return
      caught = false
      to(nearest(x))
    }
    const dotAt = (x: number): number => {
      const { left, width: wide } = slider.getBoundingClientRect()
      return clamp(Math.floor(((x - left) / wide) * dots.length), 0, dots.length - 1)
    }
    /* a card that only looks in is brought in first, it does not open yet */
    const click = (event: MouseEvent): void => {
      if (on && event.target instanceof Node && slider.contains(event.target)) return to(dotAt(event.clientX))
      const index = cardAt(event.target)
      if (!on || index < 0 || seen(index) >= 0.8) return
      event.stopPropagation()
      event.preventDefault()
      to(index)
    }
    const focus = (event: FocusEvent): void => {
      box.scrollLeft = 0
      const index = cardAt(event.target)
      if (on && index >= 0 && event.target instanceof Element && event.target.matches(':focus-visible')) to(index)
    }
    const key = (event: KeyboardEvent): void => {
      const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
      const index = event.target === slider ? at : cardAt(event.target)
      const next = cards[index + step]
      if (!on || index < 0 || step === 0 || !next) return
      event.preventDefault()
      if (event.target !== slider) next.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
      to(index + step)
    }
    const roll = (event: WheelEvent): void => {
      const distance = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.shiftKey ? event.deltaY : 0
      if (!on || distance === 0) return
      event.preventDefault()
      halt()
      place(clamp(x + distance, 0, last()))
      clearTimeout(wheel)
      wheel = setTimeout(() => to(nearest(x)), 110)
    }
    box.addEventListener('pointerdown', down)
    view.addEventListener('pointerup', up)
    view.addEventListener('pointercancel', up)
    box.addEventListener('click', click, true)
    box.addEventListener('focusin', focus)
    box.addEventListener('keydown', key)
    box.addEventListener('wheel', roll, { passive: false })

    const forms = typeof MutationObserver === 'function' ? new MutationObserver(measure) : null
    forms?.observe(kin, { attributes: true, attributeFilter: ['data-form', 'data-low', 'data-short', 'data-view'] })
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    sizes?.observe(kin)
    sizes?.observe(where)
    return () => {
      halt()
      undrag()
      clearTimeout(wheel)
      forms?.disconnect()
      sizes?.disconnect()
      box.removeEventListener('pointerdown', down)
      view.removeEventListener('pointerup', up)
      view.removeEventListener('pointercancel', up)
      box.removeEventListener('click', click, true)
      box.removeEventListener('focusin', focus)
      box.removeEventListener('keydown', key)
      box.removeEventListener('wheel', roll)
    }
  }, [kinRef, cockpitRef, order])
}
