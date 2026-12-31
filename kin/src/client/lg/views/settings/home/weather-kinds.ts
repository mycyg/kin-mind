/* The weathers in the order one looks for them: the plain ones first, then each kind with its steps. */
import type { WeatherSlug } from '../../../engine/types.js'

export const PLAIN: readonly WeatherSlug[] = ['clear', 'partly_cloudy', 'overcast']

export interface WeatherKind {
  readonly name: string
  readonly steps: readonly WeatherSlug[]
  /** The one that stands for all of them. */
  readonly face: WeatherSlug
}
export const KINDS: readonly WeatherKind[] = [
  {
    name: '降雨', face: 'moderate_rain',
    steps: ['rain', 'light_rain', 'light_to_moderate_rain', 'moderate_rain', 'moderate_to_heavy_rain', 'heavy_rain', 'heavy_to_storm_rain', 'storm_rain', 'storm_to_severe_rain', 'severe_storm_rain', 'severe_to_extreme_rain', 'extreme_storm_rain'],
  },
  { name: '阵雨与雷暴', face: 'thunderstorm', steps: ['showers', 'thunderstorm', 'thunderstorm_hail'] },
  { name: '降雪', face: 'moderate_snow', steps: ['snow', 'snow_showers', 'light_snow', 'light_to_moderate_snow', 'moderate_snow', 'moderate_to_heavy_snow', 'heavy_snow', 'heavy_to_blizzard', 'blizzard'] },
  { name: '雨夹雪与冻雨', face: 'sleet', steps: ['sleet', 'freezing_rain'] },
  { name: '雾和霾', face: 'fog', steps: ['fog', 'haze'] },
  { name: '沙尘', face: 'sandstorm', steps: ['floating_dust', 'blowing_sand', 'sandstorm', 'severe_sandstorm'] },
]

/** Where the long lists begin a new part. */
export const PARTS: Readonly<Partial<Record<WeatherSlug, string>>> = {
  light_rain: '轻度', moderate_to_heavy_rain: '中到重度', storm_rain: '暴雨', light_snow: '轻度', moderate_to_heavy_snow: '中到重度',
}
