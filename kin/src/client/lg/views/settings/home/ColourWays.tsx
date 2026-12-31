/* Where the colour of the app comes from: the place outside, with a whole year to look at, or one colour of one's own, with twelve drops and three bands to make it. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { contrast, from, lch, make, pick, shadeOf, SWATCHES } from '../../../engine/colour.js'
import type { ColourConfig, Swatch } from '../../../engine/colour.js'
import { seasonSky, zonedParts, zonedToUtc } from '../../../engine/daylight.js'
import type { DayTuple, SceneId, SeasonName, UiKey, UiPalette, WeatherSlug } from '../../../engine/types.js'
import { composeLook, resolveScenePalette, sceneBaseLook, seasonOf } from '../../../engine/world.js'
import { useHeld } from '../../../ui/Menu.js'
import { E, isDomElement, isReducedMotion } from '../../../ui/motion.js'
import { worldOf } from '../../../ui/pane.js'
import { Note } from '../../../ui/Quiet.js'
import { useLens } from '../../../ui/useLens.js'
import { LG_SCENES, useNowTick } from '../../lg-fetch.js'
import { Toggle } from '../kit.js'
import { Strip } from './Band.js'
import { colourName, hueName, strengthWord, swatchName, swatchOf, vividWord } from './colour-names.js'
import { paintDrop, paintRibbon } from './paint.js'
import { picture } from './pictures.js'
import { walkRadios } from './radios.js'
import { passColour, wearColour } from './tried-look.js'
import { useSheetTurn } from './useSheetTurn.js'
import { momentOf, YEAR } from './year.js'
import { YearField } from './YearField.js'

export interface ColourWaysProps {
  readonly paneRef: { readonly current: HTMLElement | null }
  readonly colour: ColourConfig
  /** What is kept, to say what has changed. */
  readonly kept: ColourConfig
  readonly scene: { readonly id: SceneId; readonly title: string; readonly thumb: string }
  readonly weather: WeatherSlug | null
  /** The hour that is held, or null. */
  readonly hour: number | null
  readonly place: { readonly lat: number; readonly lon: number; readonly tz: string }
  readonly onChange: (colour: ColourConfig) => void
}

const WAYS = ['auto', 'own'] as const
const SEASONS: readonly (readonly [SeasonName, string])[] = [['spring', '春'], ['summer', '夏'], ['autumn', '秋'], ['winter', '冬']]

/** One of the colours a configuration makes, without making the other twelve. */
const oneOf = (key: UiKey, base: UiPalette, colour: ColourConfig): string => make({ [key]: base[key] } as UiPalette, colour)[key]

/** 跟随时间和天气 */
const autoWords = ({ hour, weather }: ColourConfig): string => (hour && weather ? '跟随时间和天气' : hour ? '仅跟随时间' : weather ? '仅跟随天气' : '仅跟随季节')

export function ColourWays({ paneRef, colour, kept, scene, weather, hour, place, onChange }: ColourWaysProps) {
  /** While a band is under the finger. */
  const [trying, setTrying] = useState<ColourConfig | null>(null)
  const seen = trying ?? colour
  const kin = (): HTMLElement | null => paneRef.current
  const change = (patch: Partial<ColourConfig>): void => {
    const next = { ...colour, ...patch }
    setTrying(null)
    wearColour(kin(), next)
    onChange(next)
  }
  const attempt = (patch: Partial<ColourConfig>): void => {
    const next = { ...colour, ...patch }
    setTrying(next)
    passColour(kin(), next)
  }

  /* the light of this minute, and the colours the place gives under it */
  const minute = Math.floor(useNowTick(true, 60_000) / 60_000)
  const { lat, lon, tz } = place
  const [date, now] = useMemo((): [DayTuple, number] => {
    const { year, month, day, hour: h, minute: m } = zonedParts(minute * 60_000, tz)
    return [[year, month, day], hour ?? h + m / 60]
  }, [minute, tz, hour])
  const season = seasonOf(scene.id)
  const sky = useMemo(() => seasonSky(season, zonedToUtc(date, now, tz), lat, lon), [season, date, now, tz, lat, lon])
  const parts = useMemo(() => composeLook(sceneBaseLook(scene.id, 12, false), sky, weather).parts, [scene.id, sky, weather])
  const moment = useMemo(() => momentOf(date, now, season), [date, now, season])

  const { groupRef, lensRef } = useLens(':scope > [aria-checked="true"]')
  const bead = useRef<HTMLCanvasElement>(null)
  const ownLight = (c: ColourConfig): string => oneOf('lum', pick(parts, { ...c, way: 'own' }), { ...c, way: 'own' })
  const ownShade = (c: ColourConfig): string => oneOf('depth', pick(parts, { ...c, way: 'own' }), { ...c, way: 'own' })
  const [light, shade] = [ownLight(seen), ownShade(seen)]
  useEffect(() => {
    if (bead.current) paintDrop(bead.current, light, shade, worldOf(paneRef.current)?.state.look?.sun)
  }, [light, shade, paneRef])

  const panels = useRef<HTMLDivElement>(null)
  const turn = useSheetTurn(colour.way, { glass: panels, body: panels, page: 'way-panel', axis: 'x' })
  const choose = (way: ColourConfig['way']): void => {
    if (way === colour.way) return
    turn(way === 'own' ? 1 : -1)
    change({ way })
  }

  /** The ring itself carries the colour up into the bead. */
  const keep = (palette: UiPalette, ring: HTMLElement): void => {
    const [pane, target] = [kin(), bead.current]
    if (isDomElement(pane) && isDomElement(target) && !isReducedMotion()) {
      const [home, a, b] = [pane.getBoundingClientRect(), ring.getBoundingClientRect(), target.getBoundingClientRect()]
      const fly = document.createElement('i')
      fly.className = 'year-ring'
      fly.dataset.fly = ''
      fly.style.setProperty('--c', palette.lum)
      fly.style.setProperty('--d', palette.depth)
      pane.append(fly)
      const at = (box: DOMRect, scale: number): string => `translate(${box.left - home.left + box.width / 2}px,${box.top - home.top + box.height / 2}px) scale(${scale})`
      const flight = fly.animate?.([{ transform: at(a, 1.15), opacity: 1 }, { opacity: 1, offset: 0.72 }, { transform: at(b, b.width / Math.max(1, a.width)), opacity: 0 }], { duration: 460, easing: 'cubic-bezier(.5,0,.2,1)', fill: 'forwards' })
      const gone = (): void => fly.remove()
      if (flight) void flight.finished.then(gone, gone)
      else gone()
      setTimeout(() => target.animate?.([{ transform: 'scale(1)' }, { transform: 'scale(1.16)', offset: 0.35 }, { transform: 'none' }], { ...E.lens }), 330)
    }
    turn(1)
    change({ way: 'own', light: true, ...from(palette.lum, palette.depth) })
  }

  const readable = useMemo(() => {
    const ui = resolveScenePalette(scene.id, sky.alt, weather, seen, sky)
    return contrast(ui.ink, ui.plane) >= 4.5 && contrast(ui['ink-2'], ui.plane) >= 4.5
  }, [scene.id, sky, weather, seen])

  const changed = (...keys: readonly (keyof ColourConfig)[]): boolean => keys.some((key) => colour[key] !== kept[key])
  const paintKey = [parts.full.lum, parts.place.lum, colour.hour, colour.weather, seen.light].join('|')
  return (
    <div className="ctl" data-id="colour.colourWay" data-wide="">
      <div className="ctl-in colour-of">
        <div className="ways" role="radiogroup" aria-label="主题色彩" ref={groupRef} onKeyDown={walkRadios}>
          <i className="ways-lens" ref={lensRef} aria-hidden="true" />
          {WAYS.map((way) => (
            <button key={way} type="button" className="way" role="radio" aria-checked={colour.way === way} tabIndex={colour.way === way ? 0 : -1} onClick={() => choose(way)}>
              {way === 'auto' ? (
                <i className="way-bead" data-place="" style={{ '--bead': picture(scene.thumb) } as CSSProperties} aria-hidden="true" />
              ) : (
                <canvas className="way-bead" ref={bead} aria-hidden="true" />
              )}
              <span className="way-text">
                <b>{way === 'auto' ? '跟随场景' : '自定义颜色'}</b>
                <small>{way === 'auto' ? autoWords(colour) : colourName(seen, SWATCHES)}</small>
              </span>
            </button>
          ))}
        </div>
        <div className="way-panels" ref={panels}>
          {colour.way === 'auto' ? (
            <div className="way-panel" key="auto">
              <YearField
                place={{ lat, lon, tz, year: date[0] }}
                now={moment}
                hours={colour.hour}
                strength={seen.strength}
                onPass={(palette) => passColour(kin(), palette && { way: 'own', light: true, ...from(palette.lum, palette.depth) })}
                onKeep={keep}
              />
              <div className="look-group">
                <Toggle id="colour.colourHour" label="跟随时间变化" value={colour.hour} dirty={changed('hour')} change={(value) => change({ hour: value })} />
                <Toggle id="colour.colourWeather" label="跟随天气变化" value={colour.weather} dirty={changed('weather')} change={(value) => change({ weather: value })} />
                <Strip
                  id="colour.colourStrength"
                  label="色彩浓淡"
                  dirty={changed('strength')}
                  min={30}
                  max={140}
                  step={5}
                  big={20}
                  value={colour.strength}
                  paintKey={paintKey}
                  paint={(canvas, half) => {
                    const base = pick(parts, { ...colour, way: 'auto' })
                    paintRibbon(canvas, half, (t) => oneOf('lum', base, { ...colour, way: 'auto', strength: 30 + 110 * t }), 24)
                  }}
                  colourAt={(value) => oneOf('lum', pick(parts, { ...colour, way: 'auto' }), { ...colour, way: 'auto', strength: value })}
                  say={strengthWord}
                  onLive={(value) => attempt({ strength: Math.round(value) })}
                  onDone={(value) => change({ strength: Math.abs(value - 100) < 4 ? 100 : Math.round(value) })}
                />
              </div>
            </div>
          ) : (
            <div className="way-panel" key="own">
              <Twelve colour={seen} sun={() => worldOf(paneRef.current)?.state.look?.sun} onChoose={change} />
              <div className="look-group">
                <div className="look-strips" data-id="colour.hue">
                  <Strip
                    label="主色相"
                    dirty={changed('hue')}
                    min={0}
                    max={360}
                    step={2}
                    big={20}
                    value={colour.hue}
                    paintKey={`${paintKey}|${seen.vivid}`}
                    paint={(canvas, half) => paintRibbon(canvas, half, (t) => ownLight({ ...seen, hue: t * 360 }))}
                    colourAt={(value) => ownLight({ ...seen, hue: value })}
                    say={hueName}
                    onLive={(value) => attempt({ hue: Math.round(value) % 360 })}
                    onDone={(value) => change({ hue: Math.round(value) % 360 })}
                  />
                  <Strip
                    label="饱和度"
                    dirty={changed('vivid')}
                    min={0}
                    max={100}
                    step={2}
                    big={10}
                    value={colour.vivid}
                    paintKey={`${paintKey}|${seen.hue}`}
                    paint={(canvas, half) => paintRibbon(canvas, half, (t) => ownLight({ ...seen, vivid: t * 100 }), 24)}
                    colourAt={(value) => ownLight({ ...seen, vivid: value })}
                    say={vividWord}
                    onLive={(value) => attempt({ vivid: Math.round(value) })}
                    onDone={(value) => change({ vivid: Math.round(value) })}
                  />
                  <Strip
                    label="暗部辅助色"
                    dirty={changed('second', 'hue2')}
                    min={0}
                    max={360}
                    step={2}
                    big={20}
                    value={shadeOf(colour)}
                    paintKey={`${paintKey}|${seen.vivid}|${seen.second}`}
                    paint={(canvas, half) => paintRibbon(canvas, half, (t) => ownShade({ ...seen, second: 'own', hue2: t * 360 }))}
                    colourAt={(value) => ownShade({ ...seen, second: 'own', hue2: value })}
                    say={(value) => (seen.second === 'sky' ? '跟随天色' : hueName(value))}
                    onLive={(value) => attempt({ second: 'own', hue2: Math.round(value) % 360 })}
                    onDone={(value) => change({ second: 'own', hue2: Math.round(value) % 360 })}
                    after={
                      colour.second === 'own' ? (
                        <button type="button" className="look-back" onClick={() => change({ second: 'sky' })}>
                          跟随天色
                        </button>
                      ) : null
                    }
                  />
                </div>
                <Toggle id="colour.ownLight" label="夜间自动变暗" value={colour.light} dirty={changed('light')} change={(value) => change({ light: value })} />
              </div>
            </div>
          )}
        </div>
        {!readable && <Note tone="warn">对比度偏低，文字可能不易辨认</Note>}
      </div>
    </div>
  )
}

interface TwelveProps {
  readonly colour: ColourConfig
  readonly sun: () => readonly [number, number] | null | undefined
  readonly onChoose: (patch: Partial<ColourConfig>) => void
}

const wear = (swatch: Swatch): Partial<ColourConfig> => ({ hue: swatch.hue, vivid: swatch.vivid, second: 'own', hue2: swatch.hue2 ?? swatch.hue })
const homeOf = (season: SeasonName): string => LG_SCENES.find((one) => one.id === YEAR.find((year) => year.id === season)?.scene)?.title ?? ''

/** Twelve lights, three from each place. Pointing at one says which it is; its name goes back when one leaves. */
function Twelve({ colour, sun, onChoose }: TwelveProps) {
  const [pointed, setPointed] = useState<Swatch | null>(null)
  const chosen = swatchOf(colour, SWATCHES)
  const group = useRef<HTMLDivElement>(null)
  const latestSun = useRef(sun)
  useLayoutEffect(() => {
    latestSun.current = sun
  })
  useEffect(() => {
    const box = group.current
    if (!isDomElement(box)) return undefined
    let frame = 0
    const paint = (): void => {
      const canvases = Array.from(box.querySelectorAll('canvas'))
      cancelAnimationFrame(frame)
      const step = (): void => {
        for (const canvas of canvases.splice(0, 3)) {
          const swatch = SWATCHES.find((one) => one.id === canvas.dataset.swatch)
          if (swatch && canvas.clientWidth > 0) paintDrop(canvas, swatch.a, swatch.b, latestSun.current() ?? undefined)
        }
        if (canvases.length > 0) frame = requestAnimationFrame(step)
      }
      step()
    }
    paint()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(paint) : null
    observer?.observe(box)
    return () => {
      observer?.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [])
  useHeld(group, '.glass-drop', (drop) => {
    const swatch = SWATCHES.find((one) => one.id === drop.dataset.swatch)
    return swatch ? [
      { label: '应用颜色', run: () => onChoose(wear(swatch)) },
      { label: '设为暗部辅助色', run: () => onChoose({ second: 'own', hue2: Math.round(lch(swatch.a).H) % 360 }) },
    ] : []
  }, (drop) => drop.getAttribute('aria-label') ?? undefined)

  const said = pointed ?? chosen
  const first = SWATCHES[0]
  return (
    <>
      <div className="look-moment">
        <span className="micro">预设色板</span>
        <div className="look-moment-line">
          <b className="look-moment-name">{pointed ? swatchName(pointed) : colourName(colour, SWATCHES)}</b>
          <small className="look-moment-note">{said ? `${homeOf(said.season)}配色` : '自定义颜色'}</small>
        </div>
      </div>
      <div className="twelve" role="radiogroup" aria-label="预设色板" ref={group} onKeyDown={walkRadios} onPointerLeave={() => setPointed(null)}>
        {SEASONS.map(([season, name]) => (
          <div className="twelve-group" key={season}>
            <span className="twelve-name">{name}</span>
            <div>
              {SWATCHES.filter((one) => one.season === season).map((swatch) => (
                <button
                  key={swatch.id}
                  type="button"
                  className="glass-drop"
                  role="radio"
                  data-swatch={swatch.id}
                  aria-checked={swatch === chosen}
                  tabIndex={swatch === (chosen ?? first) ? 0 : -1}
                  aria-label={swatchName(swatch)}
                  style={{ '--c': swatch.a } as CSSProperties}
                  onPointerEnter={(event) => {
                    if (event.pointerType === 'mouse') setPointed(swatch)
                  }}
                  onClick={() => {
                    setPointed(null)
                    onChoose(wear(swatch))
                  }}
                >
                  <canvas data-swatch={swatch.id} aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </>
  )
}
