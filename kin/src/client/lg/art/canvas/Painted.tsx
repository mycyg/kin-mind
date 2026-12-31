import { useLayoutEffect, useRef } from 'react'
import type { CSSProperties, RefObject } from 'react'
import { mountEasel } from './easel.js'
import type { EaselHandle, EaselOptions, Paint } from './easel.js'

/** Puts the canvas behind `canvas` under the shared loop. The handle is there from the first layout effect of the caller on. */
export function useEasel(canvas: RefObject<HTMLCanvasElement | null>, options: EaselOptions): RefObject<EaselHandle | null> {
  const easel = useRef<EaselHandle | null>(null)
  const latest = useRef(options)
  latest.current = options
  useLayoutEffect(() => {
    const mounted = mountEasel(canvas.current, latest.current)
    easel.current = mounted
    return () => {
      mounted?.remove()
      easel.current = null
    }
  }, [canvas])
  const { paint, fps } = options
  useLayoutEffect(() => easel.current?.change({ paint, fps }), [paint, fps])
  return easel
}

export interface PaintedProps {
  /** Paints one picture. Keep it the same function while it paints the same thing: a new one paints at once. */
  readonly paint: Paint
  /** Pictures a second. Left out: only when something has changed. */
  readonly fps?: number | (() => number) | undefined
  /** What it shows, for the stylesheet: `canvas[data-scene]`. */
  readonly scene?: string | undefined
  readonly className?: string | undefined
  readonly style?: CSSProperties | undefined
}

export const FILL: CSSProperties = { position: 'absolute', inset: 0, width: '100%', height: '100%', borderRadius: 'inherit', pointerEvents: 'none' }

/** A canvas that fills what it stands in, keeps its own size and pace, and sleeps while nobody can see it. */
export function Painted({ paint, fps = 0, scene, className, style }: PaintedProps) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEasel(canvas, { paint, fps })
  return <canvas ref={canvas} className={className} data-scene={scene} style={style ? { ...FILL, ...style } : FILL} aria-hidden="true" />
}
