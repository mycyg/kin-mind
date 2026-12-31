/* How the older interface looks, for whoever goes back to it. */
import type { CSSProperties } from 'react'
import { DEFAULT_APPEARANCE_DATA, THEME_PRESETS } from '../../../../theme.js'
import { draftStore, useStore } from '../../../store.js'
import { GlassButton } from '../../../ui/Controls.js'
import { known, WORDS } from '../../../words.js'
import type { AppearancePatch, LgAppearanceData } from '../../lg-fetch.js'
import { commitAppearance, draftValue, Row, Select, stageWhole } from '../kit.js'
import type { SectionProps } from '../kit.js'

const KEY = 'colour.classic'
type Classic = Required<Pick<AppearancePatch, 'preset' | 'colorMode'>> & { readonly customColors: AppearancePatch['customColors'] | null }

const OWN = [['accent', '主色'], ['secondary', '辅色'], ['sky', '天空']] as const

export function ClassicLook({ data, props }: { readonly data: LgAppearanceData; readonly props: SectionProps }) {
  const kept: Classic = { preset: data.preset, colorMode: data.colorMode, customColors: data.customColors ?? null }
  const now = useStore(draftStore, (drafts) => draftValue(drafts, KEY, kept))
  const change = (patch: Partial<Classic>): void =>
    stageWhole<Classic>({
      key: KEY,
      label: '经典界面外观',
      before: kept,
      after: { ...now, ...patch },
      say: (value) => known(value.preset, WORDS.theme),
      commit: (value) => commitAppearance(value, props.onRefreshAppearance),
    })
  const preset = THEME_PRESETS.find((one) => one.id === now.preset) ?? THEME_PRESETS[0]
  const colours = now.customColors ?? { accent: preset.light.accentSolid, secondary: preset.light.accentDecorative, sky: preset.light.sky2 }
  const changed = JSON.stringify(now) !== JSON.stringify(kept)
  const fresh = now.preset === DEFAULT_APPEARANCE_DATA.preset && now.colorMode === 'system' && !now.customColors
  return (
    <Row id="classic" wide label="经典界面外观" dirty={changed}>
      <div className="classic-of">
        <div className="swatches" role="group" aria-label="预设配色">
          {THEME_PRESETS.map(({ id, light }) => (
            <button key={id} type="button" className="preset" aria-pressed={id === now.preset} onClick={() => change({ preset: id })}>
              <i style={{ '--sky-1': light.sky1, '--sky-2': light.sky2, '--sky-3': light.sky3 } as CSSProperties} />
              {known(id, WORDS.theme)}
            </button>
          ))}
        </div>
        <div className="swatches" role="group" aria-label="自定义颜色">
          {OWN.map(([key, name]) => (
            <label key={key}>
              {name}
              <input type="color" value={colours[key]} onChange={(event) => change({ preset: 'custom', customColors: { ...colours, [key]: event.target.value } })} />
            </label>
          ))}
        </div>
        <div className="classic-end">
          <Select label="明暗模式" value={now.colorMode} choices={WORDS.daylight} change={(colorMode) => change({ colorMode })} />
          {fresh ? null : (
            <GlassButton tone="bare" onClick={() => change({ preset: DEFAULT_APPEARANCE_DATA.preset, colorMode: 'system', customColors: null })}>
              恢复默认
            </GlassButton>
          )}
        </div>
      </div>
    </Row>
  )
}
