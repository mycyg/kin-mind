/* A picture comes forward out of its place in the conversation, fills the pane, and goes back there. */
import { useCallback, useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { IconButton } from '../../ui/Controls.js'
import { drag, E, isDomElement, isReducedMotion, release } from '../../ui/motion.js'
import { useEscape } from '../../ui/useEscape.js'

export interface Viewing { readonly src: string; readonly alt: string; readonly from: HTMLElement | null }

/** Pulled this far, or let go of this fast, it is meant. */
const FAR = 90
const FAST = 520

export function Viewer({ src, alt, from, onClose }: Viewing & { readonly onClose: () => void }) {
  const root = useRef<HTMLDivElement | null>(null)
  const picture = useRef<HTMLImageElement | null>(null)
  const going = useRef(false)
  // it is opened once: a new function from outside does not begin the flight again
  const gone = useRef(onClose)
  gone.current = onClose

  const flight = useCallback((back: boolean): Animation | null => {
    const image = picture.current
    const source = from?.isConnected ? from.getBoundingClientRect() : null
    if (!isDomElement(image) || isReducedMotion() || !source || source.width === 0) return null
    image.style.transform = ''
    const own = image.getBoundingClientRect()
    if (own.width === 0) return null
    const scale = Math.max(source.width / own.width, source.height / own.height)
    const there = { transform: `translate(${source.left + source.width / 2 - own.left - own.width / 2}px, ${source.top + source.height / 2 - own.top - own.height / 2}px) scale(${scale})`, borderRadius: `${18 / scale}px` }
    const here = { transform: 'none', borderRadius: getComputedStyle(image).borderRadius }
    return back ? image.animate([here, there], { duration: 260, easing: E.settle.easing, fill: 'forwards' }) : image.animate([there, here], { ...E.sheet })
  }, [from])

  const close = useCallback((): void => {
    if (going.current) return
    going.current = true
    root.current?.removeAttribute('data-open')
    const flown = flight(true)?.finished ?? new Promise((resolve) => setTimeout(resolve, isReducedMotion() ? 120 : 180))
    const end = (): void => gone.current()
    void flown.then(end, end)
  }, [flight])
  useEscape('card', true, close)

  useLayoutEffect(() => {
    const node = root.current
    const image = picture.current
    if (!isDomElement(node) || !isDomElement(image)) return undefined
    const before = document.activeElement
    if (from) from.style.visibility = 'hidden'
    void node.offsetWidth
    node.setAttribute('data-open', '')
    node.querySelector('button')?.focus({ preventScroll: true })
    const start = (): void => void flight(false)
    if (image.complete) start()
    else image.addEventListener('load', start, { once: true })
    const put = (by: number): void => {
      image.style.transform = Math.abs(by) < 0.3 ? '' : `translateY(${by.toFixed(1)}px) scale(${(1 - Math.min(0.12, Math.abs(by) / 2600)).toFixed(4)})`
      node.style.setProperty('--shown', String(Math.max(0.3, 1 - Math.abs(by) / 420)))
    }
    const stop = drag(node, {
      axis: 'y',
      onMove: put,
      onEnd: (by, velocity) => {
        if (Math.abs(by) > FAR || Math.abs(velocity) > FAST) close()
        else release({ from: by, velocity, onUpdate: put })
      },
    })
    return () => {
      stop()
      if (from) from.style.visibility = ''
      if (isDomElement(before) && before.isConnected) before.focus({ preventScroll: true })
    }
  }, [from, flight, close])

  return (
    <div className="viewer" ref={root} role="dialog" aria-modal="true" aria-label={alt} onClick={close}>
      <img ref={picture} src={src} alt={alt} draggable={false} />
      <IconButton name="close" label="收起" className="viewer-close" />
    </div>
  )
}
