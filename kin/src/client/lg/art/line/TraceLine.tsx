import type { CSSProperties } from 'react'
import { clamp } from '../canvas/tone.js'

export interface TraceLineProps {
  /** 0..100 */
  readonly value: number
  /** Where it usually is, 0..100: a small tick. */
  readonly usual?: number | null | undefined
}

const LINE: CSSProperties = { display: 'block' }

/** A hair line that ends in light. It is only a reading: the number beside it says it in words. */
export function TraceLine({ value, usual }: TraceLineProps) {
  const at = { '--v': clamp(value, 0, 100), ...(usual == null ? null : { '--b': clamp(usual, 0, 100) }) } as CSSProperties
  return (
    <span className="trace" style={{ ...LINE, ...at }} aria-hidden="true">
      {usual == null ? null : <i />}
    </span>
  )
}
