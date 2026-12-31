/* The year in colours. Down: the four seasons, day after day. Across: the hours, midnight to midnight. Every point has the colour the app really has at that moment,
   so the short days of winter and the long ones of summer show by themselves. First a quick sketch, then the true field, a little per frame. */
import { hex, lch, rgb255 } from '../../../engine/colour.js'
import type { Lch } from '../../../engine/colour.js'
import { seasonSky, zonedToUtc } from '../../../engine/daylight.js'
import type { DayTuple, SceneId, SeasonName, UiPalette } from '../../../engine/types.js'
import { composeLook, resolveScenePalette, sceneBaseLook } from '../../../engine/world.js'
import { fitCanvas, gloss } from './paint.js'

const DAY = 864e5

export interface YearSeason {
  readonly id: SeasonName
  readonly name: string
  readonly scene: SceneId
  readonly month: number
  readonly days: number
}
export const YEAR: readonly YearSeason[] = [
  { id: 'spring', name: '春天', scene: 'spring-1', month: 3, days: 92 },
  { id: 'summer', name: '夏天', scene: 'summer-1', month: 6, days: 92 },
  { id: 'autumn', name: '秋天', scene: 'autumn-1', month: 9, days: 91 },
  { id: 'winter', name: '冬天', scene: 'winter-1', month: 12, days: 90 },
]

/** A moment of the year: which season, how many days into it, and the hour. */
export interface Moment {
  readonly season: number
  readonly days: number
  readonly hour: number
}

export interface YearPlace {
  readonly lat: number
  readonly lon: number
  readonly tz: string
  readonly year: number
}

export interface Pane {
  readonly y: number
  readonly height: number
}

/** The colours of a season without its hours, or a grid of them. */
interface Cell {
  readonly light: string
  readonly shade: string
  /** How much light stands behind the glass: by day its light colour shows, by night its shade. */
  readonly lamp: number
}

const COLUMNS = 72
const ROWS = 8
const SKETCH = 25
/** Milliseconds of work in one frame. */
const SLICE = 6
const LATEST = 23.98

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value))
const lampAt = (altitude: number): number => {
  const t = clamp((altitude + 9) / 21, 0, 1)
  return 0.16 + 0.84 * t * t * (3 - 2 * t)
}

const seasonAt = (index: number): YearSeason => YEAR[clamp(index, 0, YEAR.length - 1)] ?? YEAR[0]!

function dateOf({ season, days }: Moment, year: number): DayTuple {
  const { month } = seasonAt(season)
  const day = new Date(Date.UTC(year, month - 1, 1) + Math.floor(days) * DAY)
  return [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()]
}

const skyOf = (moment: Moment, { lat, lon, tz, year }: YearPlace) => seasonSky(seasonAt(moment.season).id, zonedToUtc(dateOf(moment, year), Math.min(LATEST, moment.hour), tz), lat, lon)

/** What the app would wear at that moment. */
export function paletteAt(moment: Moment, place: YearPlace): UiPalette {
  const sky = skyOf(moment, place)
  return resolveScenePalette(seasonAt(moment.season).scene, sky.alt, null, { way: 'auto', hour: true, weather: true, strength: 100 }, sky)
}

export class YearColours {
  private readonly flat: Cell[]
  private readonly sketch: Cell[][]
  private readonly rows: Cell[][][] = YEAR.map(() => [])
  private readonly listeners = new Set<() => void>()
  private begun = false
  done = false

  constructor(private readonly place: YearPlace) {
    this.flat = YEAR.map(({ scene }) => {
      const { lum, depth } = sceneBaseLook(scene, 12, false).ui
      return { light: lum, shade: depth, lamp: 1 }
    })
    this.sketch = YEAR.map(({ days }, season) => this.row(season, days / 2, SKETCH))
  }

  /** Begins with the true field, once the page has arrived. Returns the way to stop listening. */
  onDone(listener: () => void): () => void {
    this.listeners.add(listener)
    if (!this.begun) {
      this.begun = true
      setTimeout(() => requestAnimationFrame(this.work), 520)
    }
    return () => this.listeners.delete(listener)
  }

  private readonly work = (): void => {
    const began = performance.now()
    while (performance.now() - began < SLICE) {
      const season = this.rows.findIndex((rows) => rows.length < ROWS)
      const rows = this.rows[season]
      if (!rows) {
        this.done = true
        for (const listener of [...this.listeners]) listener()
        return
      }
      rows.push(this.row(season, ((rows.length + 0.5) / ROWS) * seasonAt(season).days, COLUMNS))
    }
    requestAnimationFrame(this.work)
  }

  private row(season: number, days: number, columns: number): Cell[] {
    const { scene } = seasonAt(season)
    const base = sceneBaseLook(scene, 12, false)
    return Array.from({ length: columns }, (_, i) => {
      const sky = skyOf({ season, days, hour: (i / (columns - 1)) * 24 }, this.place)
      const { lum, depth } = composeLook({ ...base }, sky, null).parts.hour
      return { light: lum, shade: depth, lamp: lampAt(sky.alt) }
    })
  }

  paint(canvas: HTMLCanvasElement, panes: readonly Pane[], { hours, strength }: { readonly hours: boolean; readonly strength: number }): void {
    const sheet = fitCanvas(canvas)
    if (!sheet) return
    const { ctx, width, k } = sheet
    ctx.clearRect(0, 0, sheet.width, sheet.height)
    ctx.imageSmoothingEnabled = true
    ctx.imageSmoothingQuality = 'high'
    const known = new Map<string, readonly number[]>()
    const tinted = (colour: string): readonly number[] => {
      let made = known.get(colour)
      if (!made) {
        const own: Lch = lch(colour)
        made = rgb255(strength === 100 ? colour : hex(own.L, (own.C * strength) / 100, own.H))
        known.set(colour, made)
      }
      return made
    }
    panes.forEach((pane, season) => {
      const flat = this.flat[season]
      const rows = hours ? (this.done ? this.rows[season] : [this.sketch[season] ?? []]) : flat ? [[flat, flat]] : []
      const columns = rows?.[0]?.length ?? 0
      if (!rows || columns === 0) return
      const small = document.createElement('canvas')
      small.width = columns
      small.height = rows.length + 2
      const pen = small.getContext('2d')
      if (!pen) return
      const image = pen.createImageData(columns, rows.length + 2)
      for (let r = 0; r < rows.length + 2; r++) {
        const row = rows[clamp(r - 1, 0, rows.length - 1)] ?? []
        row.forEach(({ light, shade, lamp }, column) => {
          const [a, b] = [tinted(light), tinted(shade)]
          const at = (r * columns + column) * 4
          for (let c = 0; c < 3; c++) image.data[at + c] = (b[c] ?? 0) + ((a[c] ?? 0) - (b[c] ?? 0)) * lamp
          image.data[at + 3] = 255
        })
      }
      pen.putImageData(image, 0, 0)
      const [y, height] = [pane.y * k, pane.height * k]
      ctx.save()
      ctx.beginPath()
      ctx.roundRect(0, y, width, height, 9 * k)
      ctx.clip()
      ctx.drawImage(small, 0.5, 1, columns - 1, rows.length, 0, y, width, height)
      gloss(ctx, 0, y, width, height)
      ctx.restore()
    })
  }
}

const kept = new Map<string, YearColours>()
/** One year per place: it is worked out once and stays. */
export function yearOf(place: YearPlace): YearColours {
  const key = [place.lat.toFixed(1), place.lon.toFixed(1), place.tz, place.year].join('|')
  let known = kept.get(key)
  if (!known) {
    if (kept.size > 2) kept.clear()
    known = new YearColours(place)
    kept.set(key, known)
  }
  return known
}

/** Where a day of the calendar lies in this year. */
export function momentOf(date: DayTuple, hour: number, season: SeasonName): Moment {
  const index = YEAR.findIndex((one) => one.id === season)
  const { month, days } = seasonAt(index)
  const from = Date.UTC(date[0] - (month > date[1] ? 1 : 0), month - 1, 1)
  const passed = (Date.UTC(date[0], date[1] - 1, date[2]) - from) / DAY
  // a place that is held out of its season stands in the middle of it
  return { season: index, days: passed >= 0 && passed <= days ? passed : days / 2, hour }
}
