import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { renderMoonSvg } from '../../engine/band.js'
import { GlassIcon } from '../../ui/Controls.js'
import { isDomElement } from '../../ui/motion.js'
import { minutesOf } from './measures.js'
import { bandOf, placeKey } from './sky.js'
import { Tube } from './tube.js'
import type { DayItem, TubeParts, TubeSettings } from './types.js'

export type DayTubeProps = TubeSettings

const HORIZON = ['M3.5 17.5h17', 'M7.2 17.5a4.8 4.8 0 0 1 9.6 0']
const RISES = [...HORIZON, 'M12 9.5V4.5', 'M9.3 6.9 12 4.3l2.7 2.6']
const SETS = [...HORIZON, 'M12 4.3v5', 'M9.3 6.9 12 9.5l2.7-2.6']

function SunSign({ paths }: { paths: readonly string[] }) {
  return (
    <svg className="i" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths.map((path) => (
        <path key={path} d={path} />
      ))}
    </svg>
  )
}

/** The moon as it stands that day, in the colour of the words around it. */
export function MoonSign({ phase, size = 13 }: { readonly phase: number; readonly size?: number | undefined }) {
  return <i className="tube-phase" dangerouslySetInnerHTML={{ __html: renderMoonSvg(phase, size) }} />
}

function Drop({ item }: { item: DayItem }) {
  return (
    <button
      type="button"
      className="dew"
      data-id={item.id}
      data-k={item.kind ?? 'yours'}
      data-done={item.done ? '' : undefined}
      data-draft={item.draft ? '' : undefined}
      role={item.movable ? 'slider' : undefined}
      aria-label={item.title}
      aria-valuemin={item.movable ? 0 : undefined}
      aria-valuemax={item.movable ? 1435 : undefined}
    >
      <i />
    </button>
  )
}

/** One day as light in a tube of glass. Its styles are the `.tube` and `.dew` of the almanac, so it belongs into `#view-almanac`. */
export function DayTube(props: DayTubeProps) {
  const clip = useId()
  const root = useRef<HTMLDivElement>(null)
  const tube = useRef<Tube | null>(null)
  const latest = useRef(props)
  latest.current = props

  useLayoutEffect(() => {
    const parts = partsOf(root.current)
    if (!parts || typeof ResizeObserver !== 'function') return undefined
    const made = new Tube(parts, latest.current)
    tube.current = made
    return () => {
      made.dispose()
      tube.current = null
    }
  }, [])
  useLayoutEffect(() => tube.current?.update(props))

  const { place, items } = props
  // the eye says the hour from here on
  const [first] = useState(() => minutesOf(props.now))
  const key = placeKey(place)
  const phase = useMemo(() => bandOf(latest.current.place).phase, [key])
  return (
    <div className="tube" ref={root}>
      <div className="tube-glass">
        <canvas aria-hidden="true" />
        <canvas aria-hidden="true" />
        <svg className="tube-arcs" aria-hidden="true">
          <defs>
            <clipPath id={clip}>
              <rect x="0" y="0" width="100%" />
            </clipPath>
          </defs>
          <path className="tube-ground" />
          <g clipPath={`url(#${clip})`}>
            <path className="tube-moon" />
            <path className="tube-sun" />
          </g>
        </svg>
      </div>
      <i className="tube-now" aria-hidden="true" />
      <div className="tube-touch" role="slider" tabIndex={0} aria-label="这一天的钟点" aria-valuemin={0} aria-valuemax={1439} aria-valuenow={first} />
      <i className="tube-eye" aria-hidden="true" />
      <div className="tube-drops" data-ghosts="" aria-hidden="true" />
      <div className="tube-drops">
        {items.map((item) => (
          <Drop key={item.id} item={item} />
        ))}
      </div>
      <div className="tube-say">
        <b className="numeral" />
        <span />
        <button type="button" className="icon-btn tube-plus" aria-label="在这个钟点添一件">
          <GlassIcon name="plus" size={15} />
        </button>
      </div>
      <div className="tube-marks" aria-hidden="true">
        <span data-m="sunrise">
          <SunSign paths={RISES} />
          <b />
        </span>
        <span data-m="sunset">
          <SunSign paths={SETS} />
          <b />
        </span>
        <span data-m="moon">
          <MoonSign phase={phase} />
          <b />
        </span>
      </div>
    </div>
  )
}

function partsOf(root: HTMLDivElement | null): TubeParts | null {
  if (!isDomElement(root)) return null
  const one = <T extends Element>(selector: string): T | null => root.querySelector<T>(selector)
  const [below, above] = root.querySelectorAll('canvas')
  const parts = {
    glass: one<HTMLElement>('.tube-glass'),
    arcs: one<SVGSVGElement>('.tube-arcs'),
    now: one<HTMLElement>('.tube-now'),
    track: one<HTMLElement>('.tube-touch'),
    eye: one<HTMLElement>('.tube-eye'),
    drops: one<HTMLElement>('.tube-drops:not([data-ghosts])'),
    ghosts: one<HTMLElement>('.tube-drops[data-ghosts]'),
    say: one<HTMLElement>('.tube-say'),
    time: one<HTMLElement>('.tube-say > b'),
    words: one<HTMLElement>('.tube-say > span'),
    plus: one<HTMLElement>('.tube-plus'),
    times: one<HTMLElement>('.tube-marks'),
  }
  if (!below || !above || Object.values(parts).some((part) => part === null)) return null
  return { ...(parts as { [K in keyof typeof parts]: NonNullable<(typeof parts)[K]> }), root, skies: [below, above] }
}
