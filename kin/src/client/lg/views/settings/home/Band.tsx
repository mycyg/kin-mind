/* A band of light with a lens on it: an hour, a colour, how much of it. What lies under the lens is what one gets. */
import { useEffect, useLayoutEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { isDomElement } from '../../../ui/motion.js'
import { BandHand } from './band-hand.js'
import type { BandLook } from './band-hand.js'

export interface BandProps extends Omit<BandLook, 'step' | 'big'> {
  readonly label: string
  readonly step?: number | undefined
  readonly big?: number | undefined
  readonly kind?: 'colour' | 'day' | undefined
  /** half: half of the lens. Called again whenever paintKey or the size changes. */
  readonly paint: (canvas: HTMLCanvasElement, half: number) => void
  readonly paintKey: string
  /** Lies over the painting and under the lens. */
  readonly over?: ReactNode
  /** What the lens carries. */
  readonly inLens?: ReactNode
  /** False: it stands there at once, for a value that runs by itself. */
  readonly glides?: boolean | undefined
}

export function Band(props: BandProps) {
  const { label, kind = 'colour', min, max, value, paintKey, over, inLens, glides = true } = props
  const node = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const lens = useRef<HTMLElement>(null)
  const hand = useRef<BandHand | null>(null)
  const latest = useRef(props)
  useLayoutEffect(() => {
    latest.current = props
  })

  useEffect(() => {
    if (!isDomElement(node.current) || !isDomElement(lens.current)) return undefined
    const made = new BandHand(node.current, lens.current, () => {
      const { step = 1, big, ...look } = latest.current
      return { ...look, step, big: big ?? step * 10 }
    })
    hand.current = made
    const fit = (): void => {
      made.fit()
      if (canvas.current && canvas.current.clientWidth > 0) latest.current.paint(canvas.current, made.halfLens)
    }
    fit()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null
    observer?.observe(node.current)
    return () => {
      observer?.disconnect()
      made.destroy()
      hand.current = null
    }
  }, [])

  useEffect(() => {
    if (canvas.current && hand.current && canvas.current.clientWidth > 0) latest.current.paint(canvas.current, hand.current.halfLens)
    // the colour in the lens comes from the same painting
    if (hand.current && !hand.current.busy) hand.current.set(latest.current.value, false)
  }, [paintKey])
  useEffect(() => {
    hand.current?.set(value, glides)
  }, [value, glides])

  return (
    <div ref={node} className="look-band" data-kind={kind} role="slider" tabIndex={0} aria-label={label} aria-valuemin={min} aria-valuemax={max} aria-valuenow={Math.round(value * 100) / 100}>
      <canvas ref={canvas} aria-hidden="true" />
      {over}
      <i ref={lens} className="look-lens" aria-hidden="true">
        <b>{inLens}</b>
      </i>
    </div>
  )
}

export interface StripProps extends BandProps {
  /** Beside the band: what it says now. */
  readonly after?: ReactNode
  readonly id?: string | undefined
  readonly dirty?: boolean | undefined
}

/** A band with its name on the left and, in words, where it stands on the right. */
export function Strip({ after, id, dirty, ...band }: StripProps) {
  const reading = useRef<HTMLOutputElement>(null)
  const place = (value: number): void => {
    const words = band.say(value)
    if (reading.current && reading.current.textContent !== words) reading.current.textContent = words
    band.onPlace?.(value)
  }
  return (
    <div className="look-strip" data-id={id} data-dirty={dirty || undefined}>
      <span className="look-name">{band.label}</span>
      <Band {...band} onPlace={place} />
      <span className="look-end">
        <output ref={reading} />
        {after}
      </span>
    </div>
  )
}
