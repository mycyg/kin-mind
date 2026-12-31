import { COARSENED_COORD_BRAND, WeatherCache, WeatherUsage, type CoarsenedCoord, type QWeatherFetchResult,
  type Weather35, type WeatherDeps } from './weather-qweather.js'

type Observation = Record<string, number>
function heavyRain(mm: number): Weather35 {
  return mm >= 100 ? '特大暴雨' : mm >= 75 ? '大暴雨到特大暴雨' : mm >= 55 ? '大暴雨'
    : mm >= 40 ? '暴雨到大暴雨' : mm >= 25 ? '暴雨' : mm >= 15 ? '大到暴雨' : '大雨'
}

export function mapOpenMeteoToWeather35(current: Observation, air: Observation = {}): Weather35 {
  const { weather_code: code, precipitation: mm = 0, snowfall: snow = 0, wind_speed_10m: wind } = current
  if (current.rain > 0 && snow > 0) return '雨夹雪'
  switch (code) {
    case 45: case 48: return '雾'
    case 51: case 53: case 55: return '小雨'
    case 56: case 57: case 66: case 67: return '冻雨'
    case 61: return mm >= 2.5 ? '小到中雨' : '小雨'
    case 63: return mm >= 6 ? '中到大雨' : '中雨'
    case 65: return heavyRain(mm)
    case 80: return '阵雨'
    case 81: case 82: return mm >= 16 ? heavyRain(mm) : '阵雨'
    case 71: case 77: return snow >= .4 ? '小到中雪' : '小雪'
    case 73: return snow >= 1.2 ? '中到大雪' : '中雪'
    case 75: return snow >= 4.5 ? '暴雪' : snow >= 2.5 ? '大到暴雪' : '大雪'
    case 85: case 86: return snow >= 4.5 ? '暴雪' : snow >= 2 ? '大雪' : '阵雪'
    case 95: return '雷阵雨'
    case 96: case 99: return '雷阵雨伴有冰雹'
  }
  if (air.dust >= 800 && wind >= 35) return '强沙尘暴'
  if (air.dust >= 400 && wind >= 25) return '沙尘暴'
  if (air.dust >= 180 && wind >= 18) return '扬沙'
  if (air.dust >= 100) return '浮尘'
  if (air.pm2_5 >= 115 && current.relative_humidity_2m < 85) return '霾'
  return code === 0 ? '晴' : code === 3 ? '阴' : '多云'
}

interface Forecast {
  timezone?: string
  current: Observation
  hourly?: {
    time: string[]
    temperature_2m: number[]
    weather_code: number[]
    precipitation_probability?: number[]
    precipitation?: number[]
    wind_speed_10m?: number[]
    cloud_cover?: number[]
  }
}
export class OpenMeteoClient {
  private cache = new WeatherCache()
  private usage: WeatherUsage
  constructor(private deps: WeatherDeps = {}) { this.usage = deps.usage ?? new WeatherUsage() }
  clearFailures() { this.cache.clearFailures() }
  invalidate() { this.cache = new WeatherCache() }

  async fetch(coord: CoarsenedCoord, opts: { forceRefresh?: boolean } = {}): Promise<QWeatherFetchResult> {
    if (!coord[COARSENED_COORD_BRAND]) throw Error('天气请求需要粗化坐标')
    const time = (this.deps.now ?? Date.now)()
    if (opts.forceRefresh) this.clearFailures()
    this.usage.resetDay(time)
    const query = '?latitude=' + coord.lat.toFixed(2) + '&longitude=' + coord.lon.toFixed(2)
    const read = (name: string, minutes: number, url: string) =>
      this.cache.read(coord, name, minutes, time, !!opts.forceRefresh, async (): Promise<Forecast> => {
        this.usage.openMeteoCalls++
        const response = await (this.deps.fetch ?? fetch)(url, { signal: AbortSignal.timeout(6000), redirect: 'error' })
        if (!response.ok) throw Error('Open-Meteo 请求失败')
        const data = await response.json()
        if (!data?.current || (name === 'forecast' && !Number.isFinite(data.current.temperature_2m))) throw Error('天气实况不可用')
        return data
      })
    const [forecast, air] = await Promise.all([
      read('forecast', 30, 'https://api.open-meteo.com/v1/forecast' + query
        + '&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,rain,snowfall,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m,visibility'
        + '&hourly=temperature_2m,precipitation_probability,precipitation,weather_code,cloud_cover,wind_speed_10m&forecast_hours=24&timezone=auto'),
      read('air', 60, 'https://air-quality-api.open-meteo.com/v1/air-quality' + query
        + '&current=pm2_5,pm10,dust,european_aqi,us_aqi&timezone=auto').catch(() => null),
    ])
    const { current: obs, timezone } = forecast.value
    // The combined response refreshes current conditions twice as often as the hourly outlook.
    const hourly = (await this.cache.read(coord, 'hourly', 60, forecast.at, !!opts.forceRefresh,
      async () => forecast.value.hourly)).value
    const pollution = air?.value.current
    const weather35 = mapOpenMeteoToWeather35(obs, pollution)
    return {
      stale: forecast.stale || !!air?.stale, fetchedAt: new Date(forecast.at).toISOString(), warnings: [], alertApiSupported: false,
      geo: { tz: timezone },
      now: {
        weather35, rawText: weather35, tempC: obs.temperature_2m, feelsLikeC: obs.apparent_temperature ?? obs.temperature_2m,
        humidityPct: obs.relative_humidity_2m, windSpeedKmh: obs.wind_speed_10m, precipMm: obs.precipitation,
        visKm: obs.visibility == null ? undefined : obs.visibility / 1000, cloudPct: obs.cloud_cover,
        aqi: pollution?.us_aqi ?? pollution?.european_aqi, pm25: pollution?.pm2_5, pm10: pollution?.pm10,
      },
      hourly24: hourly?.time.slice(0, 24).map((fxTime, i) => {
        const precipMm = hourly.precipitation?.[i] ?? 0
        const state = mapOpenMeteoToWeather35({ weather_code: hourly.weather_code[i], precipitation: precipMm })
        return {
          fxTime, localHour: Number(fxTime.slice(11, 13)), tempC: hourly.temperature_2m[i], weather35: state, rawText: state,
          popPct: hourly.precipitation_probability?.[i] ?? null, precipMm, windSpeedKmh: hourly.wind_speed_10m?.[i] ?? 0,
          cloudPct: hourly.cloud_cover?.[i] ?? 0,
        }
      }) ?? [],
    }
  }
}
