/* What there is to say about the sky: what warns, what is held by hand, and the way back. */
import { api } from '../../../api.js'
import type { AmbientSnapshot, AppearanceData } from '../../../api.js'
import { isWeatherSlug } from '../../engine/weather.js'
import { known, sayHeld, sayWarning, WORDS } from '../../words.js'
import type { Tone } from '../../words.js'
import { activeWarningsOf, weatherSlugTo35 } from '../../weather-bridge.js'
import type { PlaceClock } from './clock.js'

export interface SkyNews {
  readonly id: string
  readonly text: string
  readonly tone: Tone
  readonly until: string
}

export function newsOf(ambient: AmbientSnapshot | null, { now, tz }: PlaceClock): SkyNews[] {
  return activeWarningsOf(ambient?.warnings, now).flatMap((warning) => {
    const news = sayWarning(warning, now, { tz })
    return news ? [{ id: warning.id, ...news }] : []
  })
}

type Glass = NonNullable<AppearanceData['livingGlass']>

/** What stands still because somebody wanted it so. */
export interface Held {
  readonly place: string | null
  readonly hour: number | null
  readonly weather: string | null
}

export function heldOf(glass: Glass | null | undefined, hour: number | null): Held {
  const weather = glass?.weatherOverride
  return {
    place: glass?.followDate === false ? (known(glass.scene, WORDS.scene) ?? null) : null,
    hour,
    weather: weather ? (isWeatherSlug(weather) ? weatherSlugTo35(weather) : weather) : null,
  }
}

export const heldSays = (held: Held): string => sayHeld(held)

export type HeldKey = keyof Held
/** Each of them alone, for the opened sky. */
export function heldLines(held: Held): { readonly key: HeldKey; readonly says: string }[] {
  return (['place', 'hour', 'weather'] as const).filter((key) => held[key] !== null).map((key) => ({ key, says: sayHeld({ [key]: held[key] }) }))
}

type Patch = Partial<Pick<Glass, 'followDate' | 'scene' | 'holdHour' | 'weatherOverride'>>
const LOOSE: Readonly<Record<HeldKey, Patch>> = { place: { followDate: true }, hour: { holdHour: null }, weather: { weatherOverride: null } }

/** How these things are let go, and how they were. */
export function changesFor(glass: Glass | null | undefined, keys: readonly HeldKey[]): { readonly loose: Patch; readonly before: Patch } {
  const before: Readonly<Record<HeldKey, Patch>> = {
    place: { followDate: glass?.followDate, scene: glass?.scene },
    hour: { holdHour: glass?.holdHour ?? null },
    weather: { weatherOverride: glass?.weatherOverride ?? null },
  }
  return { loose: Object.assign({}, ...keys.map((key) => LOOSE[key])) as Patch, before: Object.assign({}, ...keys.map((key) => before[key])) as Patch }
}

export const saveGlass = (livingGlass: Patch): Promise<unknown> => api('api/kin/appearance', { livingGlass })
