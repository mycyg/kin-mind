/* 外观与字体: what the app wears. Everything is seen at once, on every page, and kept by the save bar. */
import { normalizeFontPack } from '../../../../font-packs.js'
import { useManifest } from '../../shell/world.js'
import { DEFAULT_APPEARANCE_DATA } from '../../../theme.js'
import { SWATCHES } from '../../engine/colour.js'
import type { ColourConfig } from '../../engine/colour.js'
import { isWeatherSlug } from '../../engine/weather.js'
import { nearHere } from '../../engine/where.js'
import { draftStore, pushToast, useStore } from '../../store.js'
import type { MotionMode } from '../../store.js'
import { GlassButton, Segmented } from '../../ui/Controls.js'
import { sayError, WORDS } from '../../words.js'
import { asLgAppearance, placeFor, WEATHER_ZH_TO_SLUG } from '../lg-fetch.js'
import type { LgAppearanceData } from '../lg-fetch.js'
import { ClassicLook } from './home/ClassicLook.js'
import { colourName, strengthWord } from './home/colour-names.js'
import { ColourWays } from './home/ColourWays.js'
import { GlassSamples, LetterSamples } from './home/Samples.js'
import { COLOUR_KEY, colourOf, colourPatch, keptColour, surfaceOf } from './home/tried-look.js'
import type { FontPack } from './home/tried-look.js'
import { Wallpaper } from './home/Wallpaper.js'
import { commitAppearance, draftValue, More, Row, Select, stageWhole, tryAppearance, useScene, type SectionProps } from './kit.js'

const MOTIONS: readonly MotionMode[] = ['living', 'calm', 'still']

/** For the save bar: 跟随场景, 柿子, 跟随场景，淡一点. */
function sayColour(colour: ColourConfig): string {
  if (colour.way === 'own') return colourName(colour, SWATCHES)
  const own = [!colour.hour && '不随时间变化', !colour.weather && '不随天气变化', strengthWord(colour.strength) !== '刚好' && strengthWord(colour.strength)].filter(Boolean)
  return [WORDS.colourWay.auto, ...own].join('，')
}

export function ColourAppearanceSection(props: SectionProps) {
  const data = asLgAppearance(props.appearance) ?? (DEFAULT_APPEARANCE_DATA as LgAppearanceData)
  const prefs = data.livingGlass
  const drafts = useStore(draftStore, (state) => state)
  const { current: scene } = useScene(props)
  const kept = keptColour(prefs)

  const place = placeFor(props.ambient, data)
  const tz = place?.tz || props.ambient?.astronomy?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone
  const held = draftValue(drafts, 'place.weatherOverride', prefs?.weatherOverride ?? null)
  const outside = props.ambient?.now ? WEATHER_ZH_TO_SLUG[props.ambient.now.weather35] : null

  const surface = draftValue(drafts, 'colour.surface', surfaceOf(data.surface))
  const manifest = useManifest()
  const font = draftValue<FontPack>(drafts, 'colour.fontPack', normalizeFontPack(prefs?.fontPack, manifest?.fonts))
  const motion = draftValue<MotionMode>(drafts, 'colour.motion', prefs?.motion ?? 'living')
  const first = draftValue(drafts, 'colour.defaultSection', data.defaultSection)

  return (
    <>
      <ColourWays
        paneRef={props.paneRef}
        colour={colourOf(prefs, drafts)}
        kept={kept}
        scene={scene}
        weather={isWeatherSlug(held) ? held : outside}
        hour={draftValue(drafts, 'place.holdHour', prefs?.holdHour ?? null)}
        place={{ ...(place ?? nearHere()), tz }}
        onChange={(after) =>
          stageWhole<ColourConfig>({
            key: COLOUR_KEY,
            label: '主题色彩',
            before: kept,
            after,
            say: sayColour,
            commit: (value) => commitAppearance({ livingGlass: colourPatch(kept, value) }, props.onRefreshAppearance),
          })
        }
      />
      <Row wide id="colour.surface" label="玻璃材质">
        <GlassSamples
          view={scene.thumb}
          value={surface}
          onChange={(next) => tryAppearance(props, 'colour.surface', '玻璃材质', surface, next, (value) => ({ surface: value === 'clear' ? 'glass' : value }), undefined, (value) => WORDS.surface[value])}
        />
      </Row>
      <Row wide id="colour.fontPack" label="字体">
        <LetterSamples manifest={manifest}
          value={font}
          onChange={(next) => tryAppearance(props, 'colour.fontPack', '字体', font, next, (fontPack) => ({ livingGlass: { fontPack } }), undefined, (value) => WORDS.font[value])}
        />
      </Row>
      <Row id="colour.motion" label="动效模式">
        <Segmented
          label="动效模式"
          value={motion}
          options={MOTIONS.map((value) => ({ value, label: WORDS.motion[value] }))}
          onChange={(next) => tryAppearance(props, 'colour.motion', '动效模式', motion, next, (value) => ({ livingGlass: { motion: value } }), undefined, (value) => WORDS.motion[value])}
        />
      </Row>
      <Wallpaper data={data} props={props} />
      <div className="set-part">
        <Row id="colour.defaultSection" label="默认首页">
          <Select
            label="默认首页"
            value={first}
            choices={WORDS.section}
            change={(next) => tryAppearance(props, 'colour.defaultSection', '默认首页', first, next, (defaultSection) => ({ defaultSection }), undefined, (value) => WORDS.section[value])}
          />
        </Row>
        <Row id="shell" label="经典界面">
          <GlassButton onClick={() => void props.onSwitchShell('classic').catch((error: unknown) => pushToast({ message: sayError(error, 'act'), tone: 'bad' }))}>切换为经典版</GlassButton>
        </Row>
      </div>
      <More depth={props.depth}>
        <ClassicLook data={data} props={props} />
      </More>
    </>
  )
}
