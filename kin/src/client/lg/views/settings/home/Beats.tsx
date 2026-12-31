/* A day of hers, midnight to midnight: a drop of light for every time she thinks of you. Choose another pace and the drops find other places. */
import { useEffect, useMemo, useRef } from 'react'
import type { CSSProperties } from 'react'
import { paintBandCanvas } from '../../../engine/band.js'
import type { BandOptions } from '../../../engine/band.js'
import type { RhythmValues } from '../../lg-fetch.js'

export interface Quiet {
  readonly from: number
  readonly until: number
}
const MOST = 72
/** A drop later than this would hang over the edge. */
const LAST = 23.6

const isQuiet = (hour: number, { from, until }: Quiet): boolean => (from <= until ? hour >= from && hour < until : hour >= from || hour < until)

/** When it may be, as hours. Not a plan: she comes a little sooner or later each time, within what is set. */
function beatsOf({ idleMinMinutes, idleMaxMinutes, idleQuietMinutes }: Pick<RhythmValues, 'idleMinMinutes' | 'idleMaxMinutes' | 'idleQuietMinutes'>, quiet: Quiet): readonly number[] {
  const beats: number[] = []
  let hour = 0.6
  let turn = 0
  while (hour < LAST && beats.length < MOST) {
    beats.push(hour)
    turn = (turn * 5 + 3) % 8 // an even walk through the eighths, always the same
    const by = isQuiet(hour, quiet) ? idleQuietMinutes : idleMinMinutes + (idleMaxMinutes - idleMinMinutes) * (0.3 + turn * 0.055)
    hour += Math.max(8, by) / 60
  }
  return beats
}

export function Beats({ values, quiet, sky }: { readonly values: Pick<RhythmValues, 'idleMinMinutes' | 'idleMaxMinutes' | 'idleQuietMinutes'>; readonly quiet: Quiet; readonly sky: BandOptions }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const { idleMinMinutes, idleMaxMinutes, idleQuietMinutes } = values
  const { from, until } = quiet
  const beats = useMemo(() => beatsOf({ idleMinMinutes, idleMaxMinutes, idleQuietMinutes }, { from, until }), [idleMinMinutes, idleMaxMinutes, idleQuietMinutes, from, until])
  /** The most there have been: those that are not needed now wait at the end, unseen. */
  const drops = useRef(0)
  drops.current = Math.max(drops.current, beats.length)

  useEffect(() => {
    const sheet = canvas.current
    if (!sheet) return undefined
    const paint = (): void => {
      if (sheet.clientWidth > 0) paintBandCanvas(sheet, sky)
    }
    paint()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(paint) : null
    observer?.observe(sheet)
    return () => observer?.disconnect()
  }, [sky])
  return (
    <div className="beats" aria-hidden="true">
      <div className="beats-sky">
        <canvas ref={canvas} />
        {Array.from({ length: drops.current }, (_, index) => {
          const hour = beats[index]
          return <i key={index} data-away={hour === undefined || undefined} style={{ '--at': (hour ?? 24) / 24, '--n': index % 7 } as CSSProperties} />
        })}
      </div>
      <div className="year-hours">
        {[0, 6, 12, 18, 24].map((hour) => (
          <span key={hour} style={{ left: `${(hour / 24) * 100}%` }}>
            {hour} 点
          </span>
        ))}
      </div>
    </div>
  )
}
