/* Where the two of you are, in one line, with what the sky there warns of. */
import { useState } from 'react'
import { draftStore, pushToast, stageDraft, useStore } from '../../../store.js'
import { IconButton } from '../../../ui/Controls.js'
import { useMenu } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { Note } from '../../../ui/Quiet.js'
import type { NoteTone } from '../../../ui/Quiet.js'
import { sayAgo, sayError, saySky, sayWarning } from '../../../words.js'
import { asLgAppearance, useNowTick } from '../../lg-fetch.js'
import type { LivingGlassPreferences } from '../../lg-fetch.js'
import { commitAppearance, draftValue, Row, settle } from '../kit.js'
import type { SectionProps } from '../kit.js'
import { CITIES } from './cities.js'

export type ManualPlace = NonNullable<LivingGlassPreferences['manualLocation']>
export const MANUAL_KEY = 'place.manual'
const CLEAR = 'clear'

const nameOf = (place: { readonly city?: string | undefined; readonly district?: string | undefined; readonly label?: string | undefined } | null | undefined): string =>
  [place?.city, place?.district].filter(Boolean).join('，') || (place?.label ?? '').split(/[·,，/|]/).map((part) => part.trim()).filter((part) => /\p{L}/u.test(part)).join('，')

export const samePlace = (a: ManualPlace | null, b: ManualPlace | null): boolean => JSON.stringify(a) === JSON.stringify(b)

const isPhoneThere = ({ ambient }: SectionProps): boolean => ambient?.location?.source === 'phone-bridge'

/** Tries another place, or none of one's own. The sky there is asked for once it is kept. */
export function choosePlace(props: SectionProps, kept: ManualPlace | null, next: ManualPlace | null): void {
  stageDraft({
    key: MANUAL_KEY, label: '手动地点', before: kept, after: samePlace(next, kept) ? kept : next,
    say: (value) => (value ? nameOf(value as ManualPlace) : '未设置'),
    onCommit: () => settle(MANUAL_KEY, next, async () => {
      await commitAppearance({ livingGlass: { manualLocation: next } }, props.onRefreshAppearance)
      await props.onRefreshAmbient(true)
    }),
  })
}

export function WhereLine({ props }: { readonly props: SectionProps }) {
  const menu = useMenu()
  const now = useNowTick(true, 60_000)
  const [asking, setAsking] = useState(false)
  const kept = asLgAppearance(props.appearance)?.livingGlass?.manualLocation ?? null
  const manual = useStore(draftStore, (drafts) => draftValue<ManualPlace | null>(drafts, MANUAL_KEY, kept))
  const source = useStore(draftStore, drafts => draftValue(drafts, 'place.locationSource', props.appearance?.locationSource ?? 'phone_fallback_manual'))
  const tried = !samePlace(manual, kept)
  const { ambient } = props
  const location = ambient?.location ?? null
  const byPhone = isPhoneThere(props)
  const zone = { tz: location?.tz }

  const name = tried && manual && source !== 'phone' && (!byPhone || source === 'manual') ? nameOf(manual) : nameOf(location)
  const otherwise = source === 'phone_fallback_manual' && manual && nameOf(manual) !== nameOf(location) ? `备用地点${nameOf(manual)}` : ''
  const followed = byPhone ? (location?.stale ? `手机${sayAgo(location.updatedAt, now, zone)}更新` : '跟随手机') : location ? '手动设置' : ''
  const hint = tried ? (manual ? '手动地点已设为' + nameOf(manual) : '已清空手动地点') : [saySky(ambient?.now), followed, byPhone ? otherwise : ''].filter(Boolean).join('，')
  const warnings = (ambient?.warnings ?? [])
    .filter((one) => (!one.effectiveTime || Date.parse(one.effectiveTime) <= now) && (!one.expireTime || now <= Date.parse(one.expireTime)))
    .flatMap((one) => {
      const said = sayWarning(one, now, zone)
      return said ? [{ id: one.id, ...said }] : []
    })

  const again = async (): Promise<void> => {
    setAsking(true)
    try {
      await props.onRefreshAmbient(true)
    } catch (error) {
      pushToast({ message: sayError(error, 'read'), tone: 'bad' })
    } finally {
      setAsking(false)
    }
  }
  const open = (button: HTMLElement): void => {
    const items: MenuList = [
      { value: CLEAR, label: '清空手动地点' },
      { group: '手动地点' },
      ...CITIES.map(({ part, cities }) => ({
        label: part,
        items: cities.map(({ name: town, also }) => ({ value: town, label: town, also })),
      })),
    ]
    menu.open(button, {
      title: '选择手动地点',
      items,
      value: manual?.city ?? CLEAR,
      search: '搜索城市',
      align: 'end',
      width: 264,
      onPick: (value) => {
        const city = CITIES.flatMap((part) => part.cities).find((one) => one.name === value)
        choosePlace(props, kept, city ? { city: city.name, district: '', lat: city.lat, lon: city.lon, tz: city.tz } : null)
      },
    })
  }
  return (
    <>
      <Row id="ambient" label={name ? `当前位置 · ${name}` : '当前位置未知'} hint={hint} dirty={tried}>
        <IconButton name="refresh" label="刷新天气" busy={asking} onClick={() => void again()} />
        <button type="button" className="btn" aria-haspopup="menu" onClick={(event) => open(event.currentTarget)}>
          选择手动地点
        </button>
      </Row>
      {warnings.map(({ id, text, tone, until }) => (
        <Note key={id} tone={tone === 'bad' || tone === 'warn' ? (tone as NoteTone) : 'info'} className="sky-warning">
          {[text, until].filter(Boolean).join('，')}
        </Note>
      ))}
    </>
  )
}
