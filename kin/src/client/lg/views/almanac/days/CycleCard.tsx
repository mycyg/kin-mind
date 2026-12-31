/* 生理期, and whatever else comes round: when does it come next? One ring, one sentence, one thing to press. */
import { useRef, useState } from 'react'
import type { CSSProperties, FormEvent } from 'react'
import { GlassButton, Input, Stepper } from '../../../ui/Controls.js'
import { More, type MenuItem, type MenuList } from '../../../ui/Menu.js'
import { Fold } from '../../../ui/Quiet.js'
import { useEscape } from '../../../ui/useEscape.js'
import { cycleAct, cycleGuess, cycleHabit, cycleLead, cycleName, cycleOther, cycleRing, cycleSays, cycleTurns, howMany, isPeriod, sayTime } from '../../../words.js'
import type { CycleChange, CycleTracker, RecipientOption } from '../../lg-fetch.js'
import { CycleRing } from './CycleRing.js'
import { clock, readClock, shiftDay, type Day } from './dates.js'
import { nameOf } from './Editor.js'
import { HourField } from './HourField.js'
import { useGrowing } from './passing.js'
import { Pop } from './Pop.js'
import { SmallMonth } from './SmallMonth.js'

export interface CycleCardProps {
  readonly cycle: CycleTracker
  readonly today: Day
  readonly owner: string
  readonly recipients: readonly RecipientOption[]
  readonly kinRef: { readonly current: HTMLElement | null }
  /** Just written down, and still to be taken back. */
  readonly noted: boolean
  readonly onNote: (cycle: CycleTracker, day: Day) => void
  /** Nothing began on that day. */
  readonly onStrike: (cycle: CycleTracker, day: Day) => void
  readonly onTakeBack: (cycle: CycleTracker) => void
  readonly onChange: (cycle: CycleTracker, change: Omit<Extract<CycleChange, { action: 'update' }>, 'kind' | 'action' | 'id'>) => void
  readonly onDelete: (cycle: CycleTracker) => void
  readonly onLights: (lit: boolean) => void
  /** The day the light is being turned to. */
  readonly onAsk: (day: Day | null) => void
}

/** 撤销 comes up where 今天来了 was: what is pressed within this time was meant for the other. */
const STEPPED_UP = 420

type Question = 'day' | 'length' | 'stays' | 'hour' | 'words' | 'delete'
const AHEAD = [0, 1, 2, 3, 5] as const

export function CycleCard({ cycle, today, owner, recipients, kinRef, noted, onNote, onStrike, onTakeBack, onChange, onDelete, onLights, onAsk }: CycleCardProps) {
  const [guess, setGuess] = useState<number | null>(null)
  const [asking, setAsking] = useState<Question | null>(null)
  const root = useRef<HTMLElement | null>(null)
  const dots = useRef<HTMLSpanElement | null>(null)
  const cameUp = useRef(0)
  useGrowing(root)

  const ring = cycleRing(cycle, today, { tz: 'UTC' })
  const period = isPeriod(cycle)
  const name = cycleName(cycle)
  const whose = cycle.recipient === owner || cycle.recipient === 'own' ? '' : `${nameOf(cycle.recipient, recipients, owner)} 的`
  const turned = guess === null ? null : shiftDay(today, 1 - guess)
  const turn = (day: number | null): void => {
    setGuess(day)
    onAsk(day === null ? null : shiftDay(today, 1 - day))
  }
  useEscape('question', guess !== null, () => turn(null))
  const paused = cycle.state === 'paused'
  const never = cycle.history.length === 0
  const says = turned ? cycleGuess(cycle, turned, today, { tz: 'UTC' }) : noted ? '已保存。' : cycleSays(cycle, today, { tz: 'UTC' })
  const other = cycleOther(cycle, ring.here)
  const turns = cycleTurns(cycle)
  const longest = Math.max(1, ...turns.map((turn) => turn.days))
  const habit = cycleHabit(cycle)
  const stays = cycle.durationDays
  const change = (fields: Parameters<typeof onChange>[1]): void => {
    setAsking(null)
    onChange(cycle, fields)
  }
  const keep = (day: Day): void => {
    setAsking(null)
    cameUp.current = performance.now()
    turn(null)
    onNote(cycle, day)
  }

  const ahead: MenuItem[] = [
    { label: '自动推算', on: cycle.pinnedLeadDays === undefined, run: () => change({ leadDays: null }) },
    ...AHEAD.map((days): MenuItem => ({ label: days === 0 ? '当天' : `提前${howMany(days, '天')}`, on: cycle.pinnedLeadDays === days, run: () => change({ leadDays: days }) })),
    { icon: 'clock', label: '几点', end: sayTime(cycle.remindTime), run: () => setAsking('hour') },
  ]
  const items = (): MenuList => [
    { icon: 'almanac', label: other, run: () => setAsking('day') },
    '-',
    { icon: 'refresh', label: '多久一次', end: `${cycle.priorDays} 天`, run: () => setAsking('length') },
    period && { icon: 'ribbon', label: '每次几天', end: stays ? `${stays} 天` : undefined, run: () => setAsking('stays') },
    { icon: 'bell', label: '提前提醒', end: cycleLead(cycle).replace(/，.*$/, ''), items: ahead },
    { icon: 'person', label: '给谁记的', end: nameOf(cycle.recipient, recipients, owner), items: recipients.map((one): MenuItem => ({ label: nameOf(one.id, recipients, owner), on: one.id === cycle.recipient, run: () => change({ recipient: one.id }) })) },
    { icon: 'pencil', label: '名字和备注', run: () => setAsking('words') },
    '-',
    { icon: paused ? 'play' : 'pause', label: paused ? '恢复推算' : '暂停推算', run: () => change({ paused: !paused }) },
    { icon: 'trash', label: '删除', danger: true, run: () => setAsking('delete') },
  ]

  return (
    <section ref={root} className="plane box cycle-box" data-near={ring.near ? '' : undefined} aria-label={whose + name}>
      <header className="box-head">
        <h2 className="h2">{whose}{name}</h2>
        <span ref={dots}>
          <More label={`${name}还能做什么`} title={name} items={items} width={236} />
        </span>
      </header>
      <div className="cycle">
        <CycleRing ring={ring} guess={guess} onGuess={turn} onPoint={onLights} label={period ? '这一轮的第几天' : '过了几天'} />
        <div className="cycle-says">
          {says ? <p aria-live="polite">{says}</p> : null}
          <div className="cycle-acts">
            {turned ? (
              <>
                <GlassButton onClick={() => keep(turned)}>保存</GlassButton>
                <GlassButton tone="bare" onClick={() => turn(null)}>取消</GlassButton>
              </>
            ) : noted ? (
              <GlassButton icon="undo" onClick={() => { if (performance.now() - cameUp.current > STEPPED_UP) onTakeBack(cycle) }}>撤销</GlassButton>
            ) : paused ? (
              <GlassButton onClick={() => change({ paused: false })}>恢复推算</GlassButton>
            ) : (
              <>
                {ring.here ? null : <GlassButton onClick={() => keep(today)}>{cycleAct(cycle)}</GlassButton>}
                <GlassButton tone="bare" onClick={() => setAsking('day')}>{other}</GlassButton>
              </>
            )}
          </div>
        </div>
      </div>
      {turns.length > 0 ? (
        <Fold label="最近几次" className="cycle-past">
          <ul className="cycle-turns">
            {turns.map((turn) => (
              <li key={turn.from}>
                <span>{turn.day}</span>
                <i style={{ '--long': turn.days / longest, '--stay': period && stays ? stays / turn.days : 0 } as CSSProperties} aria-hidden="true" />
                <span>{turn.span}</span>
                <More label={`${turn.day}还能做什么`} title={turn.day} items={() => [{ icon: 'undo', label: period ? '不是这天来的' : '不是这天', run: () => onStrike(cycle, turn.from) }]} />
              </li>
            ))}
          </ul>
          {habit ? <p className="soft">{habit}</p> : null}
        </Fold>
      ) : null}
      <Pop kinRef={kinRef} open={asking !== null} anchorRef={dots} align="end" onClose={() => setAsking(null)} label={name} width={asking === 'day' ? 292 : 268} className="cycle-ask">
        {asking === 'day' ? <SmallMonth value={today} today={today} max={today} label={period ? '哪天来的' : '哪一天'} onPick={keep} /> : null}
        {asking === 'length' ? <Count label="多久一次" value={cycle.priorDays} min={7} max={365} onKeep={(days) => change({ priorDays: days })} /> : null}
        {asking === 'stays' ? <Count label="每次几天" value={stays ?? 5} min={1} max={30} onKeep={(days) => change({ durationDays: days })} other={{ label: '不记这个', run: () => change({ durationDays: null }) }} /> : null}
        {asking === 'hour' ? <Hour value={readClock(cycle.remindTime) ?? 9.5} onKeep={(hour) => change({ remindTime: clock(hour) })} /> : null}
        {asking === 'words' ? <Words cycle={cycle} onKeep={change} /> : null}
        {asking === 'delete' ? (
          <>
            <p>{never ? '删除后无法恢复。' : `删除以后，记下的${howMany(cycle.history.length, '次')}也没有了。`}</p>
            <div className="pop-acts">
              <GlassButton tone="bare" onClick={() => setAsking(null)}>保留</GlassButton>
              <GlassButton tone="bare" danger onClick={() => {
                setAsking(null)
                onDelete(cycle)
              }}>删除</GlassButton>
            </div>
          </>
        ) : null}
      </Pop>
    </section>
  )
}

function Count({ label, value, min, max, onKeep, other }: {
  readonly label: string
  readonly value: number
  readonly min: number
  readonly max: number
  readonly onKeep: (value: number) => void
  readonly other?: { readonly label: string; readonly run: () => void }
}) {
  const [now, setNow] = useState(value)
  return (
    <>
      <div className="cycle-line">
        <span>{label}</span>
        <Stepper label={label} value={now} onChange={setNow} min={min} max={max} unit="天" />
      </div>
      <div className="pop-acts">
        {other ? <GlassButton tone="bare" onClick={other.run}>{other.label}</GlassButton> : null}
        <span className="gap" />
        <GlassButton onClick={() => onKeep(now)}>保存</GlassButton>
      </div>
    </>
  )
}

function Hour({ value, onKeep }: { readonly value: number; readonly onKeep: (hour: number) => void }) {
  const [now, setNow] = useState(value)
  return (
    <form onSubmit={(event) => {
      event.preventDefault()
      onKeep(now)
    }}>
      <div className="cycle-line">
        <span>几点提醒</span>
        <HourField className="hour-field draft-hour" hour={now} label="几点提醒" onChange={(hour) => hour !== null && setNow(hour)} />
      </div>
      <div className="pop-acts">
        <span className="gap" />
        <GlassButton type="submit">保存</GlassButton>
      </div>
    </form>
  )
}

function Words({ cycle, onKeep }: { readonly cycle: CycleTracker; readonly onKeep: (fields: { title: string; note: string }) => void }) {
  const [title, setTitle] = useState(cycle.title)
  const [note, setNote] = useState(cycle.note ?? '')
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (title.trim() !== '') onKeep({ title: title.trim(), note: note.trim() })
  }
  return (
    <form className="cycle-words" onSubmit={submit}>
      <Input value={title} onChange={setTitle} label="名字" placeholder="名字" maxLength={40} />
      <Input value={note} onChange={setNote} label="备注" placeholder="可选" maxLength={80} />
      <div className="pop-acts">
        <span className="gap" />
        <GlassButton type="submit" disabled={title.trim() === ''}>保存</GlassButton>
      </div>
    </form>
  )
}
