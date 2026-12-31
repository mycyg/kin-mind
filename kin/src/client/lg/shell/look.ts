/* What stands in the window: what was chosen in Settings or tried just now, and otherwise what is true outside. */
import { useMemo, useState } from 'react'
import { useNowTick } from '../../api.js'
import type { AppearanceData } from '../../api.js'
import type { AmbientSnapshot } from '../../../ambient.js'
import { localDayBounds } from '../engine/astronomy.js'
import type { SceneId, WeatherSlug } from '../engine/types.js'
import { isWeatherSlug } from '../engine/weather.js'
import type { MotionMode } from '../store.js'
import { isReducedMotion } from '../ui/motion.js'
import { LG_SCENES, placeFor } from '../views/lg-fetch.js'
import { known, WORDS } from '../words.js'
import { defaultSceneForDate, weather35ToSlug, weatherSlugTo35 } from '../weather-bridge.js'

export interface Look {
  readonly scene: SceneId
  readonly weather: WeatherSlug
  /** Null while the real clock runs. */
  readonly hour: number | null
  readonly lat: number
  readonly lon: number
  readonly tz: string
  readonly motion: MotionMode
  /** What is held by hand, in words. Null while everything follows the real sky. */
  readonly kept: string | null
}

export interface LookControls {
  readonly look: Look
  readonly setScene: (scene: SceneId | null) => void
  readonly setWeather: (weather: WeatherSlug | null) => void
  readonly setHour: (hour: number | null) => void
}

const clockOf = (hour: number): string => {
  const minutes = Math.round(hour * 60) % 1440
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
}

/** 「留在林间清溪，10:41，大雪」. The first thing brings the verb along. */
function wordsFor(scene: SceneId | null, hour: number | null, weather: WeatherSlug | null): string | null {
  const place = scene && LG_SCENES.find((known) => known.id === scene)?.title
  const held = [place && ['留在', place], hour !== null && ['停在 ', clockOf(hour)], weather && ['一直是', weatherSlugTo35(weather)]].filter((one): one is string[] => Array.isArray(one))
  return held.length === 0 ? null : held.map(([verb, name], index) => (index === 0 ? verb! + name! : name!)).join('，')
}


/** What the save bar calls a value that did not bring its own words: a place, a surface, a weather. */
export function sayLook(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return known(value, WORDS.surface) ?? LG_SCENES.find((known) => known.id === value)?.title ?? (isWeatherSlug(value) ? weatherSlugTo35(value) : undefined)
}

export function useLook(appearance: AppearanceData | null | undefined, ambient: AmbientSnapshot | null): LookControls {
  const [scene, setScene] = useState<SceneId | null>(null)
  const [weather, setWeather] = useState<WeatherSlug | null>(null)
  // an hour that was tried holds only against the one that is saved
  const glass = appearance?.livingGlass
  const saved = glass?.holdHour ?? null
  const [tried, setTried] = useState<{ readonly over: number | null; readonly hour: number | null } | null>(null)
  const hour = tried !== null && tried.over === saved ? tried.hour : saved

  const place = placeFor(ambient, appearance)
  const { lat = 0, lon = 0 } = place ?? {}
  const tz = place?.tz || ambient?.astronomy?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone
  const now = useNowTick(true, 60_000)
  const { year, month, day } = useMemo(() => localDayBounds(now, tz), [now, tz])
  const pinned = scene ?? (glass?.followDate === false && glass.scene ? glass.scene : null)
  const held = weather ?? glass?.weatherOverride
  const heldWeather = isWeatherSlug(held) ? held : held ? weather35ToSlug(held) : null

  const look: Look = {
    scene: pinned ?? defaultSceneForDate(new Date(year, month - 1, day)),
    weather: heldWeather ?? weather35ToSlug(ambient?.now?.weather35),
    hour,
    lat,
    lon,
    tz,
    motion: glass?.motion ?? (isReducedMotion() ? 'still' : 'living'),
    kept: wordsFor(pinned, hour, heldWeather),
  }
  return { look, setScene, setWeather, setHour: (next) => setTried({ over: saved, hour: next }) }
}
