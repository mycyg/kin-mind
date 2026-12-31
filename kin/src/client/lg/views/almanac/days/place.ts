import { useMemo } from 'react'
import { asLgAppearance, WEATHER_ZH_TO_SLUG, type AppearanceData } from '../../lg-fetch.js'
import type { AmbientSnapshot } from '../../../../../ambient.js'
import { localDayBounds } from '../../../engine/astronomy.js'
import { nearHere } from '../../../engine/where.js'
import type { SceneId, WeatherSlug } from '../../../engine/types.js'
import { ambientStore, useStore } from '../../../store.js'
import { LG_SCENES, placeFor } from '../../lg-fetch.js'

/** Where one is, as far as a day needs it. */
export interface Spot {
  readonly scene: SceneId
  readonly lat: number
  readonly lon: number
  readonly tz: string
  /** Somebody has said where that is. Otherwise nothing is said of when the sun sets. */
  readonly known: boolean
  /** What the sky is like now. */
  readonly weather: WeatherSlug | null
}

const isScene = (name: string): name is SceneId => LG_SCENES.some(({ id }) => id === name)

export function useSpot(ambient: AmbientSnapshot | null, appearance: AppearanceData | null, now: number): Spot {
  const shown = useStore(ambientStore, (state) => state.scene)
  const glass = asLgAppearance(appearance)?.livingGlass
  const place = placeFor(ambient, appearance)
  const known = typeof place?.lat === 'number' && typeof place.lon === 'number'
  const { lat, lon } = known ? place : nearHere()
  const wanted = place?.tz || ambient?.astronomy?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone
  // a zone nobody knows is taken as the one of this device
  const tz = useMemo(() => localDayBounds(now, wanted).tz, [wanted])
  const scene = isScene(shown) ? shown : glass?.scene ?? 'summer-1'
  const weather = ambient?.now ? WEATHER_ZH_TO_SLUG[ambient.now.weather35] : null
  return useMemo(() => ({ scene, lat, lon, tz, known, weather }), [scene, lat, lon, tz, known, weather])
}
