/* 作息: how often she thinks of you, when she answers, and what tires her. */
import { useMemo } from 'react'
import { zonedParts } from '../../../engine/daylight.js'
import { nearHere } from '../../../engine/where.js'
import { draftStore, stageDraft, useStore } from '../../../store.js'
import { Segmented, Stepper } from '../../../ui/Controls.js'
import { beside, howMany, known, WORDS } from '../../../words.js'
import { placeFor, getContact, getRhythm, getTalk, invalidateApi, saveRhythm, saveTalkChoices, WEATHER_ZH_TO_SLUG } from '../../lg-fetch.js'
import type { RhythmPreset, RhythmStatus, RhythmValues, TalkChoices, TalkData } from '../../lg-fetch.js'
import { draftValue, More, Row, Select, settle, stageWhole, Toggle, useRead, useScene } from '../kit.js'
import type { SectionProps } from '../kit.js'
import { Beats } from './Beats.js'
import type { Quiet } from './Beats.js'
import { sayMinutes, SpanStepper } from './SpanStepper.js'

const PACE_KEY = 'rhythm.pace'
const PACES: readonly RhythmPreset[] = ['active', 'balanced', 'saver']
/** Until it is known when she keeps still. */
const NIGHT: Quiet = { from: 23, until: 8 }

/** Between two and three things in one sentence, and never a number nobody needs. */
function sayPace({ idleMinMinutes, idleMaxMinutes, idleQuietMinutes }: RhythmValues): string {
  const usual = Math.round((idleMinMinutes + idleMaxMinutes) / 2)
  const round = usual < 50 ? Math.round(usual / 5) * 5 : Math.round(usual / 30) * 30
  return `白天大约 ${sayMinutes(Math.max(5, round))}一次，夜里 ${sayMinutes(idleQuietMinutes)}一次`
}

export function Rhythm(props: SectionProps) {
  const rhythm = useRead(getRhythm)
  return (
    <>
      {rhythm.data ? <Pace props={props} kept={rhythm.data} reload={rhythm.reload} /> : rhythm.notice}
      <Talk quiet={!rhythm.data} />
      {rhythm.data ? <Finer depth={props.depth} kept={rhythm.data} reload={rhythm.reload} /> : null}
    </>
  )
}

interface PaceProps {
  readonly kept: RhythmStatus
  readonly reload: () => Promise<void>
}

/** What is chosen now, and the way to change it. All of it is one thing on the save bar. */
function usePace({ kept, reload }: PaceProps): readonly [RhythmStatus, (patch: Partial<RhythmStatus>) => void] {
  const now = useStore(draftStore, (drafts) => draftValue(drafts, PACE_KEY, kept))
  const change = (patch: Partial<RhythmStatus>): void =>
    stageWhole<RhythmStatus>({
      key: PACE_KEY,
      label: '作息',
      before: kept,
      after: { ...now, preset: 'custom', ...patch },
      say: (value) => known(value.preset, WORDS.preset),
      commit: async ({ presets: _presets, ...values }) => {
        await saveRhythm(values)
        invalidateApi('api/kin/rhythm')
        await reload()
      },
    })
  return [now, change]
}

function Pace({ props, kept, reload }: PaceProps & { readonly props: SectionProps }) {
  const [now, change] = usePace({ kept, reload })
  const contact = useRead(getContact)
  const { quietStart = NIGHT.from, quietEnd = NIGHT.until } = contact.data?.rules ?? {}
  const quiet = useMemo((): Quiet => ({ from: quietStart, until: quietEnd }), [quietStart, quietEnd])

  const place = placeFor(props.ambient, props.appearance)
  const [lat, lon, tz] = [(place ?? nearHere()).lat, (place ?? nearHere()).lon, place?.tz || Intl.DateTimeFormat().resolvedOptions().timeZone]
  const weather = props.ambient?.now ? WEATHER_ZH_TO_SLUG[props.ambient.now.weather35] : null
  const { current: scene } = useScene(props)
  const { year, month, day } = zonedParts(Date.now(), tz)
  const sky = useMemo(() => ({ scene: scene.id, date: [year, month, day] as [number, number, number], lat, lon, tz, weather }), [scene.id, year, month, day, lat, lon, tz, weather])

  const options = [...PACES, ...(now.preset === 'custom' ? (['custom'] as const) : [])]
  return (
    <div className="ctl" data-id="preset" data-wide="" data-dirty={now.preset !== kept.preset || undefined}>
      <div className="beats-head">
        <div className="ctl-text">
          <span>后台思考频率</span>
          <small>{sayPace(now)}</small>
        </div>
        <Segmented
          label="后台思考频率"
          value={now.preset}
          options={options.map((value) => ({ value, label: WORDS.preset[value] }))}
          onChange={(preset) => {
            if (preset !== 'custom') change({ ...kept.presets[preset], preset })
          }}
        />
      </div>
      <Beats values={now} quiet={quiet} sky={sky} />
    </div>
  )
}

/** Show the configured delay even when it falls between presets. */
const PAUSES: Readonly<Record<number, string>> = { 10: '10 秒', 20: '20 秒', 30: '半分钟', 60: '一分钟', 120: '两分钟', 180: '三分钟', 300: '五分钟', 600: '十分钟' }
function pausesWith(now: number): Partial<Record<string, string>> {
  if (PAUSES[now]) return PAUSES
  const near = Object.keys(PAUSES).map(Number).reduce((best, one) => (Math.abs(one - now) < Math.abs(best - now) ? one : best), 10)
  return Object.fromEntries(Object.entries(PAUSES).map(([seconds, words]) => Number(seconds) === near ? [String(now), `${now} 秒`] : [seconds, words]))
}

function Finer({ depth, kept, reload }: PaceProps & Pick<SectionProps, 'depth'>) {
  const [now, change] = usePace({ kept, reload })
  const differs = (key: keyof RhythmValues): boolean => now[key] !== kept[key]
  const pauses = pausesWith(now.interactionSettleSeconds)
  const span = (id: string, label: string, key: 'idleMinMinutes' | 'idleMaxMinutes' | 'idleQuietMinutes' | 'enrichmentSettleMinutes', min: number, also?: (minutes: number) => Partial<RhythmValues>) => (
    <Row id={id} label={label} dirty={differs(key)}>
      <SpanStepper label={label} value={now[key]} min={min} max={1440} onChange={(minutes) => change({ [key]: minutes, ...also?.(minutes) })} />
    </Row>
  )
  return (
    <>
      <More depth={depth}>
        <div className="set-part">
          <h3 className="micro">思考间隔</h3>
          {/* the two ends push each other along, so that they never cross */}
          {span('idle', '白天最短间隔', 'idleMinMinutes', 1, (minutes) => ({ idleMaxMinutes: Math.max(minutes, now.idleMaxMinutes) }))}
          {span('max', '白天最长间隔', 'idleMaxMinutes', 1, (minutes) => ({ idleMinMinutes: Math.min(minutes, now.idleMinMinutes) }))}
          {span('night', '夜间间隔', 'idleQuietMinutes', 1)}
        </div>
        <div className="set-part">
          <h3 className="micro">对话后处理</h3>
          <Row id="settle" label="对话防抖等待" dirty={differs('interactionSettleSeconds')}>
            <Select label="对话防抖等待" value={String(now.interactionSettleSeconds)} choices={pauses} change={(seconds) => change({ interactionSettleSeconds: Number(seconds) })} />
          </Row>
          {span('enrich', '记忆整理延迟', 'enrichmentSettleMinutes', 0)}
          <Toggle id="receipt" label="合并送达回执" value={now.coalesceDelivery} dirty={differs('coalesceDelivery')} change={(coalesceDelivery) => change({ coalesceDelivery })} />
        </div>
      </More>
      <More depth={depth} expert>
        <Toggle
          id="stale"
          label="自动淡化过期挂念"
          value={now.concernStaleDays !== null}
          dirty={(now.concernStaleDays === null) !== (kept.concernStaleDays === null)}
          change={(on) => change({ concernStaleDays: on ? now.presets.balanced.concernStaleDays ?? 30 : null })}
        />
        {now.concernStaleDays === null ? null : (
          <Row label="过期天数" dirty={differs('concernStaleDays')}>
            <Stepper label="过期天数" unit="天" min={1} max={3650} value={now.concernStaleDays} onChange={(concernStaleDays) => change({ concernStaleDays })} />
          </Row>
        )}
      </More>
    </>
  )
}

const sayVigour = (tier: TalkData['energy']['tier']): string => (tier ? WORDS.vigour[tier] : '')

/** `quiet`: somebody else has already said that it cannot be read. */
export function Talk({ quiet = false }: { readonly quiet?: boolean }) {
  const talk = useRead(getTalk, 30_000)
  const drafts = useStore(draftStore, (state) => state)
  const { data } = talk
  if (!data) return quiet ? null : talk.notice
  const keep = async (choice: TalkChoices): Promise<void> => {
    await saveTalkChoices(choice)
    invalidateApi('api/kin/talk')
    await talk.reload()
  }
  const reply = draftValue(drafts, 'rhythm.reply', data.replyChoice)
  const tires = draftValue(drafts, 'rhythm.energy', data.energy.enabled)
  const waiting = data.held > 0 ? beside('待回复', howMany(data.held, '条')) : undefined
  return (
    <div className="set-part">
      <Toggle
        id="talk"
        label="允许延迟回复"
        hint={reply === 'autonomous' ? waiting : undefined}
        value={reply === 'autonomous'}
        dirty={reply !== data.replyChoice}
        change={(later) => {
          const next = later ? 'autonomous' : 'always'
          stageDraft({
            key: 'rhythm.reply', label: '允许延迟回复', before: data.replyChoice, after: next,
            say: (value) => known(value, WORDS.reply),
            onCommit: () => settle('rhythm.reply', next, () => keep({ replyChoice: next })),
          })
        }}
      />
      <Toggle
        id="energy"
        label="启用精力消耗"
        hint={tires ? sayVigour(data.energy.tier) : undefined}
        value={tires}
        dirty={tires !== data.energy.enabled}
        change={(energy) =>
          stageDraft({
            key: 'rhythm.energy', label: '启用精力消耗', before: data.energy.enabled, after: energy,
            onCommit: () => settle('rhythm.energy', energy, () => keep({ energy })),
          })
        }
      />
    </div>
  )
}
