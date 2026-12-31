/* 例行事项: what comes round by itself. One line each, when it comes next, and a switch. */
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { GlassButton, GlassIcon, IconButton, Switch } from '../../../ui/Controls.js'
import { More, useHeld, useMenu, type MenuItem, type MenuList } from '../../../ui/Menu.js'
import { leave } from '../../../ui/motion.js'
import { Waiting } from '../../../ui/Quiet.js'
import { useEscape } from '../../../ui/useEscape.js'
import { asWritten, beside, routineSays, ruleSays, sayDate, sayDay } from '../../../words.js'
import type { CalendarRoutine, RecipientOption } from '../../lg-fetch.js'
import { WEEK, type Day } from './dates.js'
import { nameOf, nudge } from './Editor.js'
import { HourField } from './HourField.js'
import { useGrowing, useList } from './passing.js'
import type { Postponed } from './postponed.js'
import { EVERY_DAY, fallsOn, nextOf, readRule, WORKDAYS, writeRule, type Rhythm } from './rhythm.js'
import type { Calendar } from './useCalendar.js'

export interface RoutinesProps {
  readonly calendar: Calendar
  readonly postponed: Postponed
  readonly owner: string
  readonly now: number
  readonly tz: string
  readonly today: Day
  /** What else can be begun here: 生理期, and other things that come round. */
  readonly begin: MenuList
  readonly onLights: (lights: ((day: Day) => boolean) | null) => void
  readonly onTalk: (about: string) => void
}

interface Open {
  readonly id: string | null
  readonly title: string
  readonly raw?: string
  readonly rhythm: Rhythm
  readonly who: string
}

const USUAL: Rhythm = { days: EVERY_DAY, hour: 9 }
const isOn = (routine: CalendarRoutine): boolean => routine.desiredActive ?? routine.active

export function Routines({ calendar, postponed, owner, now, tz, today, begin, onLights, onTalk }: RoutinesProps) {
  const { routines, recipients, change } = calendar
  const [open, setOpen] = useState<Open | null>(null)
  const [gone, setGone] = useState<{ readonly id: string; readonly title: string } | null>(null)
  const root = useRef<HTMLElement | null>(null)
  const list = useRef<HTMLUListElement | null>(null)
  const menu = useMenu()
  useGrowing(root)
  useList(list)

  const fresh = (): void => setOpen({ id: null, title: '', rhythm: USUAL, who: owner })
  const remove = async (routine: CalendarRoutine): Promise<void> => {
    const row = list.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(routine.id)}"]`)
    onLights(null)
    if (row) await leave(row, { to: 'right', distance: 30 })
    const title = asWritten(routine.title)
    setGone({ id: routine.id, title })
    postponed.put(`routine-${routine.id}`, { kind: 'routine', action: 'delete', id: routine.id }, { routines: { [routine.id]: 'gone' } }, () => setGone((one) => (one?.id === routine.id ? null : one)))
  }
  const skip = (routine: CalendarRoutine): void => {
    const skipped = Boolean(routine.skippedAt)
    void change({ kind: 'routine', id: routine.id, action: skipped ? 'unskip-next' : 'skip-next' }, { routines: { [routine.id]: { skippedAt: skipped ? undefined : now } } })
  }
  const turn = (routine: CalendarRoutine, active: boolean): void => void change({ kind: 'routine', action: 'toggle', id: routine.id, active }, { routines: { [routine.id]: { active, desiredActive: active, skippedAt: undefined } } })
  const rewrite = (routine: CalendarRoutine): void => setOpen({ id: routine.id, title: asWritten(routine.title), rhythm: readRule(routine.rule) ?? USUAL, who: routine.recipient ?? 'own' })
  const menuOf = (routine: CalendarRoutine): MenuList => [
    (isOn(routine) || Boolean(routine.skippedAt)) && { icon: 'earlier', label: routine.skippedAt ? '取消跳过' : '跳过下一次', run: () => skip(routine) },
    { icon: 'pencil', label: '编辑', run: () => rewrite(routine) },
    { icon: 'presence', label: '问问 Kin', run: () => onTalk(asWritten(routine.title)) },
    '-',
    { icon: 'trash', label: '移除', danger: true, run: () => void remove(routine) },
  ]
  const keep = async (one: Open): Promise<void> => {
    setOpen(null)
    // the rhythm goes along only where it was changed
    const before = routines.find(({ id }) => id === one.id), rule = one.raw?.trim() || writeRule(one.rhythm)
    const isSame = before !== undefined && writeRule(readRule(before.rule) ?? USUAL) === rule
    const fields = { title: one.title.trim(), recipient: one.who, ...(isSame ? {} : { rule }) }
    const kept = one.id === null
      ? await change({ kind: 'routine', action: 'create', active: true, ...fields, rule })
      : await change({ kind: 'routine', action: 'update', id: one.id, ...fields }, { routines: { [one.id]: { ...fields, ...(isSame ? {} : { nextAt: undefined, effectiveNextAt: undefined }) } } })
    // what was written is not lost with the connection
    if (!kept) setOpen(one)
  }
  /** Its days, from today on. */
  const light = (routine: CalendarRoutine): void => {
    const rhythm = isOn(routine) ? readRule(routine.rule) : null
    onLights(rhythm && rhythm.other === undefined ? (day) => day >= today && fallsOn(rhythm, day) : null)
  }
  const routineOf = (row: HTMLElement): CalendarRoutine | undefined => routines.find(({ id }) => id === row.dataset.key)
  useHeld(list, 'li[data-key]', (row) => {
    const routine = routineOf(row)
    return routine ? menuOf(routine) : []
  }, (row) => asWritten(routineOf(row)?.title))

  const editor = (one: Open) => <RoutineEditor key={one.id ?? 'fresh'} open={one} owner={owner} recipients={recipients} onChange={(next) => setOpen(next)} onKeep={(next) => void keep(next)} onClose={() => setOpen(null)} />
  const others = begin.filter(Boolean)
  const add = (source: HTMLElement): void => {
    if (others.length === 0) fresh()
    else menu.open(source, { title: '添加', align: 'end', width: 230, items: [{ icon: 'refresh', label: '例行事项', run: fresh }, ...others] })
  }
  return (
    <section ref={root} className="plane box routines" aria-label="例行事项">
      <header className="box-head">
        <h2 className="h2">例行事项</h2>
        <IconButton name="plus" label="添加例行事项" menu={others.length > 0} onClick={(event) => add(event.currentTarget)} />
      </header>
      <ul ref={list} className="rows" onPointerLeave={() => onLights(null)}>
        {routines.map((routine) => (
          <li key={routine.id} data-key={routine.id} data-off={isOn(routine) ? undefined : ''} onPointerEnter={(event) => event.pointerType === 'mouse' && light(routine)}>
            {open?.id === routine.id ? editor(open) : (
              <>
                <div className="grow">
                  {asWritten(routine.title)}
                  <small>{saysOf(routine, now, tz, owner, recipients)}</small>
                </div>
                <More className="dots" label={`「${asWritten(routine.title)}」能做什么`} title={asWritten(routine.title)} items={() => menuOf(routine)} width={210} />
                <Switch checked={isOn(routine)} label={asWritten(routine.title)} onChange={(active) => turn(routine, active)} />
              </>
            )}
          </li>
        ))}
        {gone ? (
          <li key="gone" data-key="gone" className="box-echo" role="status">
            「{gone.title}」已移除
            <GlassButton tone="bare" onClick={() => {
              if (postponed.take(`routine-${gone.id}`)) setGone(null)
            }}>
              撤销
            </GlassButton>
          </li>
        ) : null}
        {open !== null && open.id === null ? <li key="fresh" data-key="fresh">{editor(open)}</li> : null}
      </ul>
      {calendar.ready && routines.length === 0 && open === null && gone === null ? <p className="soft">暂无例行事项</p> : null}
      {calendar.ready || calendar.failed ? null : <Waiting lines={2} />}
    </section>
  )
}

/** 每天 08:30，下次明天. Whose it is, only if it is not yours. */
function saysOf(routine: CalendarRoutine, now: number, tz: string, owner: string, recipients: readonly RecipientOption[]): string {
  const who = routine.recipient ?? 'own'
  const whose = who === owner ? '' : who === 'own' ? '她自己的' : beside('给', nameOf(who, recipients, owner))
  const usual = routineSays(routine)
  const rhythm = readRule(routine.rule)
  const next = routine.effectiveNextAt ?? routine.nextAt ?? (rhythm && nextOf(rhythm, now, tz))
  const speaks = isOn(routine) && !routine.frozen && !routine.skippedAt && next
  const day = speaks ? sayDay(next, now, { tz }) : ''
  const when = day === '' ? '' : /天$/.test(day) ? `下次${day}` : `下次 ${sayDate(next, { tz })}`
  return [whose, usual, when].filter(Boolean).join('，')
}

function RoutineEditor({ open, owner, recipients, onChange, onKeep, onClose }: {
  readonly open: Open
  readonly owner: string
  readonly recipients: readonly RecipientOption[]
  readonly onChange: (next: Open) => void
  readonly onKeep: (open: Open) => void
  readonly onClose: () => void
}) {
  const menu = useMenu()
  const field = useRef<HTMLInputElement | null>(null)
  useEscape('question', true, onClose)
  useEffect(() => field.current?.focus({ preventScroll: true }), [])
  // the menu of the weekdays stands while several of them are pressed
  const latest = useRef(open)
  latest.current = open
  const setDays = (days: readonly number[]): void => {
    if (days.length === 0) return
    latest.current = { ...latest.current, raw: undefined, rhythm: { days, hour: latest.current.rhythm.hour } }
    onChange(latest.current)
  }
  const flip = (day: number): void => {
    const { days } = latest.current.rhythm
    setDays(days.includes(day) ? days.filter((one) => one !== day) : [...days, day])
  }
  const { days, hour, other } = open.rhythm
  const often = ruleSays(writeRule(open.rhythm)).replace(/\s?\d\d:\d\d$/, '') || '照原来的'
  const weekdays: MenuList = [
    ...(other === undefined ? [] : [{ label: often, checked: true }, '-' as const]),
    { label: '每天', run: () => setDays(EVERY_DAY) },
    { label: '工作日', run: () => setDays(WORKDAYS) },
    '-',
    ...WEEK.map((name, day): MenuItem => ({ label: `周${name}`, checked: days.includes(day), run: () => flip(day) })),
  ]
  const people = recipients.map((one): MenuItem => ({ label: nameOf(one.id, recipients, owner), hint: one.group ? '群聊' : undefined, on: one.id === open.who, run: () => onChange({ ...open, who: one.id }) }))
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (open.title.trim() === '') nudge(field.current)
    else onKeep(open)
  }
  return (
    <form className="draft-form" onSubmit={submit}>
      <input ref={field} className="input" value={open.title} aria-label="固定要做什么" placeholder="固定要做什么？" maxLength={120} enterKeyHint="done" autoComplete="off" onChange={(event) => onChange({ ...open, title: event.target.value })} />
      <details><summary>高级规则</summary>
        <input className="input" aria-label="RRULE" value={open.raw ?? writeRule(open.rhythm)} onChange={event => onChange({ ...open, raw: event.target.value, rhythm: readRule(event.target.value) ?? open.rhythm })} />
      </details>
      <div className="draft-more">
        <button type="button" className="draft-choice" aria-haspopup="menu" aria-label={`哪几天，${often}`} onClick={(event) => menu.open(event.currentTarget, { title: '哪几天', items: weekdays })}>
          {often}
          <GlassIcon name="chev-down" size={13} />
        </button>
        <HourField className="hour-field draft-hour" hour={hour} label="几点" onChange={(next) => next !== null && onChange({ ...open, raw: undefined, rhythm: { ...open.rhythm, hour: next } })} />
        <button type="button" className="draft-choice" aria-haspopup="menu" aria-label={`给谁，${nameOf(open.who, recipients, owner)}`} onClick={(event) => menu.open(event.currentTarget, { title: '给谁', items: people })}>
          {beside('给', nameOf(open.who, recipients, owner))}
          <GlassIcon name="chev-down" size={13} />
        </button>
        <span className="draft-acts">
          <GlassButton tone="bare" onClick={onClose}>
            取消
          </GlassButton>
          <GlassButton type="submit">保存</GlassButton>
        </span>
      </div>
    </form>
  )
}
