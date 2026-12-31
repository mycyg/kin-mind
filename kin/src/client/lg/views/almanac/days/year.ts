/* The year behind the name of a month: twelve months, each with the light of its middle day in its own colours. */
import { computeBandDay } from '../../../engine/band.js'
import type { SceneId } from '../../../engine/types.js'
import type { MenuItem, MenuList } from '../../../ui/Menu.js'
import { firstOf, monthNumber, tupleOf, yearOf } from './dates.js'
import type { Spot } from './place.js'

const SEASONS: readonly SceneId[] = ['winter-1', 'spring-1', 'summer-1', 'autumn-1']
const seasonAt = (month: number, lat: number): number => (Math.floor((monthNumber(month) % 12) / 3) + (lat < 0 ? 2 : 0)) % 4
const nameOf = (scene: SceneId): string => scene.split('-')[0] ?? ''

/** Every third half hour is enough for a strip this small. */
const EVERY = 3

function lightOf(month: number, { scene, lat, lon, tz }: Spot): HTMLElement {
  const usual = SEASONS[seasonAt(month, lat)] ?? scene
  const [year, number] = tupleOf(firstOf(month))
  const { cols } = computeBandDay({ scene: nameOf(usual) === nameOf(scene) ? scene : usual, date: [year, number, 15], lat, lon, tz })
  const stops = cols.filter((_, index) => index % EVERY === 0).map(({ top, low }) => `rgb(${top.map((v, i) => Math.round((v + (low[i] ?? v) * 2) / 3)).join(' ')})`)
  const strip = document.createElement('i')
  strip.className = 'menu-day'
  strip.style.background = `linear-gradient(90deg, ${stops.join(', ')})`
  return strip
}

export function yearMenu(month: number, spot: Spot, go: (month: number) => void): MenuList {
  const months = (year: number): MenuItem[] =>
    Array.from({ length: 12 }, (_, index) => {
      const one = year * 12 + index
      return { label: `${index + 1}月`, value: String(one), lead: () => lightOf(one, spot), run: () => go(one) }
    })
  const year = yearOf(month)
  const other = (which: number): MenuItem => ({ label: `${which}年`, items: months(which) })
  return [...months(year), '-', other(year - 1), other(year + 1)]
}
