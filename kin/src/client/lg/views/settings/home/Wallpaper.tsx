/* A picture of one's own, hung in front of the place. */
import { useRef, useState } from 'react'
import type { DragEvent } from 'react'
import { draftStore, undoDraft, useStore } from '../../../store.js'
import { GlassButton, Slider } from '../../../ui/Controls.js'
import { WORDS } from '../../../words.js'
import type { LgAppearanceData } from '../../lg-fetch.js'
import { commitAppearance, draftValue, Row, Select, stageWhole } from '../kit.js'
import type { SectionProps } from '../kit.js'
import type { WallDisplay } from './tried-look.js'
import { KINDS, useHanging } from './useHanging.js'

const KEY = 'colour.wallpaperDisplay'

const softWord = (blur: number): string => (blur < 1 ? '清晰' : blur < 8 ? '轻微模糊' : blur < 16 ? '中度模糊' : '重度模糊')
const shadeWord = (scrim: number): string => (scrim < 35 ? '偏亮' : scrim < 60 ? '适中' : '偏暗')

export function Wallpaper({ data, props }: { readonly data: LgAppearanceData; readonly props: SectionProps }) {
  const input = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  const { picture, busy, hang, takeDown } = useHanging(data, props.onRefreshAppearance)
  const display = useStore(draftStore, (drafts) => draftValue(drafts, KEY, data.wallpaperDisplay as WallDisplay))
  const change = (patch: Partial<WallDisplay>): void => {
    const kept = data.wallpaperDisplay as WallDisplay, next = { ...display, ...patch }
    stageWhole<WallDisplay>({
      key: KEY,
      label: '自定义壁纸',
      before: kept,
      after: next,
      say: (value) => [next.position !== kept.position && WORDS.focus[value.position], next.blur !== kept.blur && softWord(value.blur), next.scrim !== kept.scrim && shadeWord(value.scrim)].filter(Boolean).join('，'),
      commit: (value) => commitAppearance({ wallpaperDisplay: value }, props.onRefreshAppearance),
    })
  }

  const takeAway = (): void => {
    const tried = display
    void takeDown(undefined, undoDraft(KEY) ? () => change(tried) : undefined)
  }
  const drop = {
    onDragOver: (event: DragEvent) => {
      event.preventDefault()
      setOver(true)
    },
    onDragLeave: () => setOver(false),
    onDrop: (event: DragEvent) => {
      event.preventDefault()
      setOver(false)
      hang(event.dataTransfer.files[0])
    },
  }
  return (
    <div className="wall-of" data-drops="" data-over={over || undefined} {...drop}>
      <input ref={input} type="file" hidden accept={KINDS.join(',')} onChange={(event) => {
        hang(event.target.files?.[0])
        event.target.value = ''
      }} />
      <Row id={KEY} label="自定义壁纸">
        {picture ? <button type="button" className="wall-pic" aria-label="更换图片" disabled={busy} style={{ backgroundImage: `url("${picture}")` }} onClick={() => input.current?.click()} /> : null}
        {picture ? <GlassButton tone="bare" disabled={busy} onClick={takeAway}>移除壁纸</GlassButton> : <GlassButton busy={busy} onClick={() => input.current?.click()}>选择图片</GlassButton>}
      </Row>
      <div className="fold" ref={(fold) => { if (fold) fold.inert = !picture }} data-open={picture ? '' : undefined}>
        <div>
          <Row label="显示区域" dirty={display.position !== data.wallpaperDisplay.position}>
            <Select label="显示区域" value={display.position} choices={WORDS.focus} change={(position) => change({ position })} />
          </Row>
          <Row label="模糊程度" dirty={display.blur !== data.wallpaperDisplay.blur}>
            <Slider label="模糊程度" value={display.blur} max={24} format={softWord} onChange={(blur) => change({ blur })} />
          </Row>
          <Row label="遮罩暗度" dirty={display.scrim !== data.wallpaperDisplay.scrim}>
            <Slider label="遮罩暗度" value={display.scrim} min={15} max={85} format={shadeWord} onChange={(scrim) => change({ scrim })} />
          </Row>
        </div>
      </div>
    </div>
  )
}
