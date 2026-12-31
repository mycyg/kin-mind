import type { DayPlace } from './sky.js'

export interface DayItem {
  readonly id: string
  /** The hour of the day, 0..24. */
  readonly at: number
  readonly title: string
  /** yours: a drop, planned. hers: a small bubble, something that happened. date: a day one keeps. */
  readonly kind?: 'yours' | 'hers' | 'date' | undefined
  readonly done?: boolean | undefined
  /** It can be pulled to another hour. */
  readonly movable?: boolean | undefined
  /** She says it that many minutes ahead: a tail in front of the drop. */
  readonly early?: number | undefined
  /** Being written, not kept yet. A press on the light gives it that hour. */
  readonly draft?: boolean | undefined
}

export interface TubeSettings {
  readonly place: DayPlace
  /** The hour on the clock, 0..24. */
  readonly now: number
  /** The day that is shown is today. */
  readonly today: boolean
  readonly items: readonly DayItem[]
  /** What to say about an hour: the weather then, how she felt. Without it, or when it has nothing to say, the sky speaks. */
  readonly says?: ((hour: number) => string | null) | undefined
  /** An item that is pointed at somewhere else, in the list. */
  readonly lit?: string | null | undefined
  /** An hour is held: the place outside goes there. null: back to now. */
  readonly onHour?: ((hour: number | null) => void) | undefined
  /** On the way to another hour, for a list that shows the same thing. */
  readonly onMoving?: ((id: string, hour: number) => void) | undefined
  /** Let go at another hour. If the promise fails, the drop goes back. */
  readonly onMove?: ((id: string, hour: number) => void | Promise<unknown>) | undefined
  readonly onOpen?: ((id: string, source: HTMLElement) => void) | undefined
  /** Right click or a long press. */
  readonly onMenu?: ((id: string, source: HTMLElement) => void) | undefined
  /** The plus beside an hour. It stays until the promise ends. */
  readonly onAdd?: ((hour: number, source: HTMLElement) => void | Promise<unknown>) | undefined
  /** The item under the eye, so that a list can light it. */
  readonly onLit?: ((id: string | null) => void) | undefined
}

/** The elements DayTube.tsx puts into the page. */
export interface TubeParts {
  readonly root: HTMLElement
  readonly glass: HTMLElement
  /** Two, so that one day can fade into the next. */
  readonly skies: readonly [HTMLCanvasElement, HTMLCanvasElement]
  readonly arcs: SVGSVGElement
  readonly now: HTMLElement
  readonly track: HTMLElement
  readonly eye: HTMLElement
  readonly drops: HTMLElement
  /** What has left the page and is still on its way out. */
  readonly ghosts: HTMLElement
  readonly say: HTMLElement
  readonly time: HTMLElement
  readonly words: HTMLElement
  readonly plus: HTMLElement
  readonly times: HTMLElement
}
