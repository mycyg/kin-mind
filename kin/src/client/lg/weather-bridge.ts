import { useCallback, useState } from 'react'
import type { Weather35, WeatherWarning } from '../../weather-qweather.js'
import { api, useApi, type AmbientSnapshot } from '../api.js'
import type { PlateMeta, PlateTier, PlateUrlBuilder, SceneId, WeatherSlug } from './engine/types.js'
import { isWeatherSlug } from './engine/weather.js'

// The host weather module also signs requests. Keep it out of the browser bundle.
export const WEATHER_35_TO_SLUG: Readonly<Record<Weather35, WeatherSlug>> = {
  晴: 'clear', 多云: 'partly_cloudy', 阴: 'overcast', 阵雨: 'showers', 雷阵雨: 'thunderstorm',
  雷阵雨伴有冰雹: 'thunderstorm_hail', 小雨: 'light_rain', 小到中雨: 'light_to_moderate_rain',
  中雨: 'moderate_rain', 中到大雨: 'moderate_to_heavy_rain', 大雨: 'heavy_rain',
  大到暴雨: 'heavy_to_storm_rain', 暴雨: 'storm_rain', 暴雨到大暴雨: 'storm_to_severe_rain',
  大暴雨: 'severe_storm_rain', 大暴雨到特大暴雨: 'severe_to_extreme_rain', 特大暴雨: 'extreme_storm_rain',
  冻雨: 'freezing_rain', 雨夹雪: 'sleet', 阵雪: 'snow_showers', 小雪: 'light_snow',
  小到中雪: 'light_to_moderate_snow', 中雪: 'moderate_snow', 中到大雪: 'moderate_to_heavy_snow',
  大雪: 'heavy_snow', 大到暴雪: 'heavy_to_blizzard', 暴雪: 'blizzard', 雾: 'fog', 霾: 'haze',
  浮尘: 'floating_dust', 扬沙: 'blowing_sand', 沙尘暴: 'sandstorm', 强沙尘暴: 'severe_sandstorm',
  雨: 'rain', 雪: 'snow',
}
export const WEATHER_SLUG_TO_35: Readonly<Record<WeatherSlug, Weather35>> = Object.fromEntries(
  Object.entries(WEATHER_35_TO_SLUG).map(([name, slug]) => [slug, name]),
) as Record<WeatherSlug, Weather35>

export function weather35ToSlug(name: string | null | undefined): WeatherSlug {
  return name && Object.hasOwn(WEATHER_35_TO_SLUG, name) ? WEATHER_35_TO_SLUG[name as Weather35] : 'clear'
}
export function weatherSlugTo35(slug: string | null | undefined): Weather35 {
  return isWeatherSlug(slug) ? WEATHER_SLUG_TO_35[slug] : '晴'
}

export interface SceneManifest {
  assetHash: string
  mobileTier: boolean
  thumbs: string[]
  shared: { seeds: string }
  scenes: Record<SceneId, { files: string[]; meta: PlateMeta }>
  fonts: Record<string, string>
}
export async function fetchSceneManifest(): Promise<SceneManifest | null> {
  try {
    const manifest = await api<SceneManifest>('api/kin/scene/manifest')
    return manifest.assetHash && manifest.scenes ? manifest : null
  } catch {
    // Unversioned scene URLs also work while the manifest is unavailable.
    return null
  }
}

function asset(path: string, hash?: string, tier?: PlateTier) {
  const query = new URLSearchParams()
  if (hash) query.set('v', hash)
  if (tier === 'mobile') query.set('tier', 'm')
  return 'api/kin/scene/' + path + (query.size ? '?' + query : '')
}
export function createScenePlateUrlBuilder(assetHash?: string): PlateUrlBuilder {
  return (scene, file, tier) => asset('plate/' + scene + '/' + encodeURIComponent(file), assetHash, tier)
}
export const sceneThumbUrl = (scene: SceneId, assetHash?: string) => asset('thumb/' + scene + '.jpg', assetHash)
export const sceneSharedSeedsUrl = (assetHash?: string) => asset('shared/seeds.webp', assetHash)
export const sceneFontUrl = (file: string, assetHash?: string) => asset('font/' + encodeURIComponent(file), assetHash)
export function detectSceneTier(): PlateTier {
  return typeof matchMedia === 'function' && matchMedia('(max-width: 760px), (pointer: coarse) and (max-height: 600px)').matches
    ? 'mobile' : 'full'
}
export function defaultSceneForDate(date = new Date()): SceneId {
  const month = date.getMonth() + 1
  return month >= 3 && month <= 5 ? 'spring-1' : month >= 6 && month <= 8 ? 'summer-1'
    : month >= 9 && month <= 11 ? 'autumn-1' : 'winter-1'
}

export function useAmbient(pollMs = 180_000) {
  const { data, error, reload } = useApi<AmbientSnapshot>('api/kin/ambient', pollMs)
  const [refreshing, setRefreshing] = useState(false)
  const refresh = useCallback(async (force = false) => {
    setRefreshing(true)
    try { await reload(force ? 'api/kin/ambient?force=1' : undefined) }
    finally { setRefreshing(false) }
  }, [reload])
  return { ambient: data ?? null, loading: refreshing || (!data && !error), error, refresh }
}

const severity = { extreme: 4, severe: 3, moderate: 2, minor: 1 }
export function activeWarningsOf(warnings: readonly WeatherWarning[] | null | undefined, nowMs = Date.now()) {
  return (warnings ?? []).filter(w => (!w.effectiveTime || Date.parse(w.effectiveTime) <= nowMs)
    && (!w.expireTime || nowMs <= Date.parse(w.expireTime)))
    .sort((a, b) => severity[b.severity] - severity[a.severity])
}
export function warningTone(level: WeatherWarning['severity']): 'info' | 'warn' | 'bad' {
  return level === 'minor' ? 'info' : level === 'moderate' ? 'warn' : 'bad'
}
