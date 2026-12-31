/* A place no list knows: by its name and where it lies. */
import { useState } from 'react'
import { draftStore, useStore } from '../../../store.js'
import { GlassButton } from '../../../ui/Controls.js'
import { Note } from '../../../ui/Quiet.js'
import { asLgAppearance } from '../../lg-fetch.js'
import { draftValue, Field, Row } from '../kit.js'
import type { SectionProps } from '../kit.js'
import { choosePlace, MANUAL_KEY, samePlace } from './WhereLine.js'
import type { ManualPlace } from './WhereLine.js'

interface Written {
  readonly city: string
  readonly district: string
  readonly lat: string
  readonly lon: string
  readonly tz: string
}
const FIELDS: readonly (readonly [keyof Written, string])[] = [['city', '城市'], ['district', '区县'], ['lat', '纬度'], ['lon', '经度'], ['tz', '时区']]

const write = (place: ManualPlace | null): Written => ({
  city: place?.city ?? '', district: place?.district ?? '', lat: place ? String(place.lat) : '', lon: place ? String(place.lon) : '',
  tz: place?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone,
})

function knowsZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('zh', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

function wrongWith({ lat, lon, tz }: Written): string {
  const [north, east] = [Number(lat), Number(lon)]
  if (!lat.trim() || !lon.trim()) return '请填写经纬度'
  if (!(Math.abs(north) <= 90)) return '纬度在 −90 到 90 之间'
  if (!(Math.abs(east) <= 180)) return '经度在 −180 到 180 之间'
  return knowsZone(tz) ? '' : '时区无效，请使用 Asia/Tokyo 等时区名称'
}

const placeOf = ({ city, district, lat, lon, tz }: Written): ManualPlace => ({ city: city.trim(), district: district.trim(), lat: Number(lat), lon: Number(lon), tz: tz.trim() })

export function OwnPlace({ props }: { readonly props: SectionProps }) {
  const kept = asLgAppearance(props.appearance)?.livingGlass?.manualLocation ?? null
  const now = useStore(draftStore, (drafts) => draftValue<ManualPlace | null>(drafts, MANUAL_KEY, kept))
  /** The very letters, for as long as one is writing: "49." is on its way to a number. */
  const [own, setOwn] = useState<Written | null>(null)
  const written = own ?? write(now)
  const wrong = own ? wrongWith(own) : ''
  const change = (patch: Partial<Written>): void => {
    const next = { ...written, ...patch }
    setOwn(next)
    choosePlace(props, kept, wrongWith(next) ? kept : placeOf(next))
  }
  return (
    <Row id="manual" wide label="手动设置位置" dirty={!samePlace(now, kept)}>
      <div
        className="set-fields"
        onBlur={(event) => {
          if (!wrong && !event.currentTarget.contains(event.relatedTarget)) setOwn(null)
        }}
      >
        {FIELDS.map(([key, label]) => (
          <Field key={key} label={label} value={written[key]} change={(value) => change({ [key]: value })} />
        ))}
        {wrong ? (
          <div className="set-keys">
            <Note tone="warn">{wrong}</Note>
            <GlassButton tone="bare" onClick={() => setOwn(null)}>
              取消
            </GlassButton>
          </div>
        ) : null}
      </div>
    </Row>
  )
}
