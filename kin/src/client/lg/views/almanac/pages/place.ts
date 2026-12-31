/* Where she is, as far as the pages need it: whose nights the dreams have, and how long the days are there. */
import { useMemo } from 'react'
import { computeBandDay } from '../../../engine/band.js'
import { zonedParts, zonedToUtc } from '../../../engine/daylight.js'
import type { SceneId } from '../../../engine/types.js'
import { ambientStore, useStore } from '../../../store.js'
import type { AmbientSnapshot } from '../../../../../ambient.js'

export interface Place {
  readonly scene: SceneId
  readonly tz: string
  readonly lat: number
  readonly lon: number
}

const SCENES: ReadonlySet<string> = new Set<SceneId>(['spring-1', 'spring-2', 'summer-1', 'summer-2', 'autumn-1', 'winter-1'])
const isScene = (scene: string): scene is SceneId => SCENES.has(scene)

export function usePlace(ambient: AmbientSnapshot | null): Place {
  const shown = useStore(ambientStore, (state) => state.scene)
  const scene = isScene(shown) ? shown : 'summer-1'
  const tz = ambient?.astronomy?.tz ?? ambient?.location?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const { lat = 35, lon = 135 } = ambient?.location ?? {}
  return useMemo(() => ({ scene, tz, lat, lon }), [scene, tz, lat, lon])
}

type Tone = readonly [number, number, number]
const lightOf = (c: Tone): number => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255
/** A full moon makes snow and mist pale; white words must still stand on it. */
function dim([r, g, b]: Tone, most: number): Tone {
  const k = Math.min(1, most / lightOf([r, g, b]))
  return [Math.round(r * k), Math.round(g * k), Math.round(b * k)]
}
const css = (tone: Tone): string => `rgb(${tone.join(' ')})`

export interface Night {
  readonly top: string
  readonly low: string
  /** 0 new, .5 full. */
  readonly phase: number
}

/** Nine in the evening of that day, there. */
export function eveningOf(ms: number, tz: string): number {
  const { year, month, day } = zonedParts(ms, tz)
  return zonedToUtc([year, month, day], 21, tz)
}

/** The sky of one certain night: its colours, and the moon as it stood. */
export function nightOf(ms: number, { scene, tz, lat, lon }: Place): Night {
  const at = zonedParts(ms, tz)
  const band = computeBandDay({ scene, date: [at.year, at.month, at.day], lat, lon, tz, weather: null })
  let column = Math.round((at.hour + at.minute / 60) * 2)
  while (column > 1 && column < 24 && (band.cols[column]?.night ?? 1) < 0.86) column-- // in June the sky pales early: a dream is dark
  while (column >= 24 && column < 48 && (band.cols[column]?.night ?? 1) < 0.86) column++
  const { top, low } = band.cols[column] ?? band.cols[0] ?? { top: [22, 44, 68] as Tone, low: [36, 72, 98] as Tone }
  return { top: css(dim(top as Tone, 0.17)), low: css(dim(low as Tone, 0.27)), phase: band.phase }
}
