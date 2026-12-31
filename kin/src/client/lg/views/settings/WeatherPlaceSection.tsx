/* 场景与天气: where the two of you are, which place stands in the window, at what hour and in what weather. */
import { isWeatherSlug } from '../../engine/weather.js'
import { nearHere } from '../../engine/where.js'
import { draftStore, useStore } from '../../store.js'
import { asLgAppearance, placeFor, WEATHER_ZH_TO_SLUG } from '../lg-fetch.js'
import { HourOfDay } from './home/HourOfDay.js'
import { OwnPlace } from './home/OwnPlace.js'
import { Places } from './home/Places.js'
import { WeatherPick } from './home/WeatherPick.js'
import { WeatherService } from './home/WeatherService.js'
import { put } from './work/tray.js'
import { WhereLine } from './home/WhereLine.js'
import { commitAppearance, draftValue, More, Row, Select, useScene, type SectionProps } from './kit.js'

/** `part` is only for BridgesSection, which still asks for the phone here until its own has moved in. */
export function WeatherPlaceSection(props: SectionProps) {
  return <Place {...props} />
}

function Place(props: SectionProps) {
  const { ambient } = props
  const prefs = asLgAppearance(props.appearance)?.livingGlass
  const choices = { phone_fallback_manual: '优先手机，无定位时使用手动地点', phone: '仅手机定位', manual: '仅手动地点' }
  const key = 'place.locationSource'
  const before = props.appearance?.locationSource ?? 'phone_fallback_manual'
  const source = useStore(draftStore, drafts => draftValue(drafts, key, before))
  const { current: scene } = useScene(props)
  const held = useStore(draftStore, (drafts) => draftValue(drafts, 'place.weatherOverride', prefs?.weatherOverride ?? null))
  const place = placeFor(ambient, props.appearance, source)
  const tz = place?.tz || ambient?.astronomy?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone
  const outside = ambient?.now ? WEATHER_ZH_TO_SLUG[ambient.now.weather35] : null
  return (
    <>
      <WhereLine props={props} />
      <Row id={key} label="位置来源" dirty={source !== before}>
        <Select label="位置来源" choices={choices} value={source} change={after => put({
          key, label: '位置来源', before, after, say: value => choices[value],
          commit: async locationSource => {
            await commitAppearance({ locationSource }, props.onRefreshAppearance)
            await props.onRefreshAmbient(true)
          },
        })} />
      </Row>
      <Places props={props} tz={tz} />
      <HourOfDay props={props} scene={scene.id} weather={isWeatherSlug(held) ? held : outside} lat={(place ?? nearHere()).lat} lon={(place ?? nearHere()).lon} tz={tz} />
      <WeatherPick props={props} outside={outside} />
      <More depth={props.depth}>
        <WeatherService {...props} />
        <OwnPlace props={props} />
      </More>
    </>
  )
}
