/* The weather outside the window: the real one, or one that stays. Whatever one rests on in the menu, the window tries at once. */
import { useEffect, useRef } from 'react'
import type { WeatherSlug } from '../../../engine/types.js'
import { isWeatherSlug } from '../../../engine/weather.js'
import { draftStore, useStore } from '../../../store.js'
import { IconButton } from '../../../ui/Controls.js'
import { useMenu } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { asLgAppearance, WEATHER_SLUG_TO_ZH } from '../../lg-fetch.js'
import { draftValue, Row } from '../kit.js'
import type { SectionProps } from '../kit.js'
import { hold } from './outside.js'
import { skyWindow } from './paint.js'
import { KINDS, PARTS, PLAIN } from './weather-kinds.js'

const KEY = 'place.weatherOverride'
/** What the menu hands over for the real sky. */
const REAL = 'real'

export function WeatherPick({ props, outside }: { readonly props: SectionProps; readonly outside: WeatherSlug | null }) {
  const menu = useMenu()
  const wish = asLgAppearance(props.appearance)?.livingGlass?.weatherOverride
  const kept = isWeatherSlug(wish) ? wish : null
  const held = useStore(draftStore, (drafts) => draftValue<WeatherSlug | null>(drafts, KEY, kept))
  const window = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    window.current?.replaceChildren(skyWindow(held ?? outside))
  }, [held, outside])

  const show = (weather: WeatherSlug | null | undefined): void => props.onWeatherOverride?.(weather === undefined ? null : weather ?? outside)
  const pick = (value: WeatherSlug | null): void =>
    hold<WeatherSlug>({
      key: KEY, label: '模拟天气', kept,
      say: (weather) => (weather ? WEATHER_SLUG_TO_ZH[weather] : '跟随实时天气'),
      patch: (weatherOverride) => ({ livingGlass: { weatherOverride } }),
      show,
      refresh: props.onRefreshAppearance,
    }, value)
  const open = (button: HTMLElement): void => {
    const one = (weather: WeatherSlug): MenuList => [{ value: weather, label: WEATHER_SLUG_TO_ZH[weather], also: weather.replaceAll('_', ' '), lead: () => skyWindow(weather) }]
    const items: MenuList = [
      { value: REAL, label: '跟随实时天气', also: '实时 现在 real', lead: () => skyWindow(outside) },
      '-',
      ...PLAIN.flatMap(one),
      ...KINDS.map(({ name, steps, face }) => ({
        label: name,
        lead: () => skyWindow(face),
        items: steps.flatMap((weather) => [...(PARTS[weather] ? [{ group: PARTS[weather] }] : []), ...one(weather)]).filter((entry) => entry !== null && entry !== undefined && entry !== false),
      })),
    ]
    menu.open(button, {
      title: '模拟天气',
      items,
      value: held ?? REAL,
      search: '搜索天气',
      width: 280,
      align: 'end',
      onAim: (value) => {
        const drafted = draftStore.getSnapshot()[KEY]
        if (value === undefined) show(drafted ? (drafted.after as WeatherSlug | null) : undefined)
        else show(isWeatherSlug(value) ? value : null)
      },
      onPick: (value) => pick(isWeatherSlug(value) ? value : null),
    })
  }
  return (
    <Row id={KEY} label="模拟天气" hint={held ? '仅影响画面效果，气象预警保持实时' : undefined}>
      {held ? <IconButton name="undo" label="跟随实时天气" onClick={() => pick(null)} /> : null}
      <button type="button" className="select look-pick" aria-haspopup="menu" aria-label="模拟天气" onClick={(event) => open(event.currentTarget)}>
        <span className="look-pick-lead" ref={window} aria-hidden="true" />
        <span className="look-pick-text">{held ? WEATHER_SLUG_TO_ZH[held] : '跟随实时天气'}</span>
      </button>
    </Row>
  )
}
