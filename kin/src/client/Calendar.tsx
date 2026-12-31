/**
 * Her calendar: a month of her days, with three kinds of time on one page. Ahead, what has a time set; open,
 * what is still to do (还没做的); behind, quiet marks where a day left something. A stretch of days she or the
 * owner marked lies across its days as a soft band, an anniversary twinkles on its date. The day you pick reads
 * like a page of her life, in order; each line is a door to its place in her little world, and any of them can
 * be taken into the chat (和她说说). Today or later, the owner can leave a reminder, add a checkable daily plan
 * item, or mark some days. The same days show as a week on her collection tile and as a strip on 此刻.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { inOrder, KINDS, timeOf } from '../calendar-display.js'
import type { CycleTracker, Item, Kind } from '../calendar.js'
import { api, invalidateApi, useApi } from './api.js'
import { glide } from './glass.js'
import { Back, Bubble, Check, Close, Sparkle } from './icons.js'
import { calendarDay, clock } from './time.js'
import type { Place } from './World.js'

interface RecipientOption { id: string; name: string; group?: boolean }
export interface CalendarRoutine {
  id: string
  title: string
  rule: string
  label?: string
  active: boolean
  desiredActive?: boolean
  frozen?: boolean
  recipient?: string
  recipientLabel?: string
  nextAt?: number
}
interface Calendar { items: Item[]; partial: boolean; recipients?: RecipientOption[]; routines?: CalendarRoutine[]; cycles?: CycleTracker[] }

/** Takes a line into her chat, the composer started with it. */
type Talk = (text: string) => void

/** Three families of marks, in her colours; each kind's place in her little world, where it has one. */
type Tint = 'rose' | 'peach' | 'lilac'
const LOOK: Record<Kind, { tint: Tint; door?: Place }> = {
  reminder: { tint: 'rose' }, cycle: { tint: 'rose' }, promise: { tint: 'rose' }, held: { tint: 'rose' }, waiting: { tint: 'rose' }, sent: { tint: 'rose' },
  anniversary: { tint: 'rose' },
  letter: { tint: 'peach', door: 'letters' }, darkroom: { tint: 'peach', door: 'letters' }, diary: { tint: 'peach', door: 'diary' },
  outing: { tint: 'peach', door: 'wander' }, work: { tint: 'peach' }, period: { tint: 'peach' },
  plan: { tint: 'lilac', door: 'wishes' }, step: { tint: 'lilac', door: 'wishes' }, wish: { tint: 'lilac', door: 'wishes' },
  dream: { tint: 'lilac', door: 'dreams' }, review: { tint: 'lilac' }, routine: { tint: 'lilac' }, daily: { tint: 'lilac' },
}
const LEGEND: [Tint, string][] = [['rose', '提醒和要说的话'], ['peach', '信、日记和外面的事'], ['lilac', '打算和梦']]
const OPEN_ORDER: Kind[] = ['cycle', 'work', 'plan', 'promise', 'wish']
const WEEK = ['一', '二', '三', '四', '五', '六', '日']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const DEFAULT_RECIPIENTS: RecipientOption[] = [{ id: 'own', name: 'Kin 自己' }, { id: 'person:person_a', name: '用户' }]

const pad = (n: number) => String(n).padStart(2, '0')
/** YYYY-MM-DD of a date, in local time. */
export const dayKey = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
const dateOf = (day: string) => new Date(`${day}T00:00:00`)
const dayOf = (item: Item) => dayKey(new Date(timeOf(item)))
const shift = (date: Date, days: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
const weekday = (date: Date) => '周' + WEEK[(date.getDay() + 6) % 7]
const markOf = (item: Item) => LOOK[item.kind].tint + (item.done ? ' past' : '')
const whenOf = (item: Item) => (item.kind === 'dream' ? '夜里' : item.at!.length === 10 ? '全天' : clock(item.at!))
const routeOf = (first: Date, days: number, ahead = false) =>
  `api/kin/calendar?from=${first.toISOString()}&to=${shift(first, days).toISOString()}${ahead ? '&ahead' : ''}`

/** Her dated things by local day, each day in order; a stretch of days on each of its days, first. */
function byDay(items: Item[]): Map<string, Item[]> {
  const days = new Map<string, Item[]>()
  const put = (day: string, item: Item) => days.set(day, [...(days.get(day) ?? []), item])
  for (const item of items.filter((item) => item.at).sort(inOrder)) {
    if (!item.until) put(dayOf(item), item)
    else for (let day = item.at!; day <= item.until; day = dayKey(shift(dateOf(day), 1))) put(day, item)
  }
  return days
}

/** The stretches of days across one week: the column each starts in, how many it spans, and whether it goes on past either edge. */
function bandsOf(week: Date[], periods: Item[]) {
  const days = week.map(dayKey)
  return periods.filter((item) => item.at! <= days[6]! && item.until! >= days[0]!).map((item) => {
    const from = Math.max(0, days.indexOf(item.at!))
    const to = item.until! > days[6]! ? 6 : days.indexOf(item.until!)
    return { item, from, span: to - from + 1, before: item.at! < days[0]!, after: item.until! > days[6]! }
  })
}

/** How far a day is from today, the way a person says it. */
function near(day: string, today: string): string {
  const days = Math.round((dateOf(day).getTime() - dateOf(today).getTime()) / 86_400_000)
  return ({ '-2': '前天', '-1': '昨天', 0: '今天', 1: '明天', 2: '后天' } as Record<string, string>)[days] ?? (days > 0 ? `${days} 天后` : `${-days} 天前`)
}

/** The weeks of a month, Monday first: whole weeks, so the first and last may reach into its neighbours. */
function weeksOf(month: Date): Date[][] {
  const lead = (month.getDay() + 6) % 7
  const rows = Math.ceil((lead + new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()) / 7)
  return Array.from({ length: rows }, (_, week) => Array.from({ length: 7 }, (_, day) => shift(month, week * 7 + day - lead)))
}

export function CalendarView({ go, day, talk }: { go: (place: Place) => void; day?: string; talk: Talk }) {
  const today = dayKey(new Date())
  const [picked, setPicked] = useState(day ?? today)
  const [month, setMonth] = useState(() => new Date(dateOf(picked).getFullYear(), dateOf(picked).getMonth(), 1))
  // Which way the month last turned, so the new one glides in from that side.
  const [turned, setTurned] = useState<'next' | 'prev'>()
  const grid = useRef<HTMLDivElement>(null)
  const keyed = useRef(false)
  const weeks = useMemo(() => weeksOf(month), [month])
  const { data, error, reload } = useApi<Calendar>(routeOf(weeks[0]![0]!, weeks.length * 7), 60_000)
  const days = useMemo(() => byDay(data?.items ?? []), [data])
  const recipients = data?.recipients?.length ? data.recipients : DEFAULT_RECIPIENTS
  const periods = (data?.items ?? []).filter((item) => item.until)
  const festive = (data?.items ?? []).some((item) => item.kind === 'anniversary')
  const open = (data?.items ?? []).filter((item) => item.open).sort((a, b) => OPEN_ORDER.indexOf(a.kind) - OPEN_ORDER.indexOf(b.kind))
  const cells = weeks.flat().map(dayKey)
  const lens = cells.indexOf(picked)

  const show = (next: Date, pick?: string) => glide(() => {
    setTurned(next > month ? 'next' : 'prev')
    setMonth(next)
    if (pick) setPicked(pick)
  })
  const pick = (date: Date) => {
    const first = new Date(date.getFullYear(), date.getMonth(), 1)
    if (first.getTime() === month.getTime()) setPicked(dayKey(date))
    else show(first, dayKey(date))
  }
  // Arrow keys walk the days, across the month's edge too; the day walked to takes the focus.
  const walk = (event: KeyboardEvent) => {
    const step = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 } as Record<string, number>)[event.key]
    const from = (event.target as HTMLElement).dataset.day
    if (!step || !from) return
    event.preventDefault()
    keyed.current = true
    pick(shift(dateOf(from), step))
  }
  useEffect(() => {
    if (!keyed.current) return
    keyed.current = false
    grid.current?.querySelector<HTMLElement>(`[data-day="${picked}"]`)?.focus()
  }, [picked])

  return (
    <>
      <section className="kin-card kin-cal-month">
        <header className="kin-cal-head">
          <strong className="kin-numeral">{month.getMonth() + 1}</strong>
          <div>
            <h3 className="kin-script">{MONTHS[month.getMonth()]}</h3>
            <span>{month.getFullYear()} 年</span>
          </div>
          <nav className="kin-cal-turns" aria-label="翻月份">
            {dayKey(month).slice(0, 7) === today.slice(0, 7) && picked === today ? null
              : <button type="button" className="kin-chip" aria-label="回到今天" onClick={() => pick(dateOf(today))}>今天</button>}
            <button type="button" className="kin-cal-turn" aria-label="上个月" onClick={() => show(new Date(month.getFullYear(), month.getMonth() - 1, 1))}><Back size={18} /></button>
            <button type="button" className="kin-cal-turn" data-next="" aria-label="下个月" onClick={() => show(new Date(month.getFullYear(), month.getMonth() + 1, 1))}><Back size={18} /></button>
          </nav>
        </header>
        <div role="grid" aria-label={`${month.getFullYear()}年${month.getMonth() + 1}月`} ref={grid} onKeyDown={walk}>
          <div className="kin-cal-names" role="row">
            {WEEK.map((name) => <span key={name} role="columnheader" aria-label={'周' + name}>{name}</span>)}
          </div>
          <div className="kin-cal-weeks" role="rowgroup" key={dayKey(month)} data-from={turned}>
            {lens < 0 ? null
              : <span className="kin-cal-lens" aria-hidden="true" style={{ '--kin-cal-col': lens % 7, '--kin-cal-row': Math.floor(lens / 7) } as CSSProperties} />}
            {weeks.map((week) => (
              <div key={dayKey(week[0]!)} className="kin-cal-row" role="row">
                {bandsOf(week, periods).map(({ item, from, span, before, after }) => (
                  <span key={item.id} className="kin-cal-band" aria-hidden="true" data-by={item.by} data-done={item.done ? '' : undefined}
                    data-before={before ? '' : undefined} data-after={after ? '' : undefined}
                    style={{ '--kin-cal-from': from, '--kin-cal-span': span } as CSSProperties} />
                ))}
                {week.map((date) => {
                  const key = dayKey(date)
                  const list = days.get(key) ?? []
                  // One dot for each family of things the day holds: what is still ahead first, then what is behind.
                  // A stretch of days has its band and an anniversary its twinkle instead.
                  const marks = [...new Set(list.filter((item) => !item.until && item.kind !== 'anniversary').map(markOf))]
                    .sort((a, b) => Number(a.endsWith('past')) - Number(b.endsWith('past')))
                  return (
                    <button key={key} type="button" role="gridcell" className="kin-cal-cell" data-day={key}
                      data-out={date.getMonth() === month.getMonth() ? undefined : ''} data-today={key === today ? '' : undefined}
                      aria-selected={key === picked} aria-current={key === today ? 'date' : undefined}
                      tabIndex={key === (lens < 0 ? dayKey(month) : picked) ? 0 : -1}
                      aria-label={`${date.getMonth() + 1}月${date.getDate()}日 ${weekday(date)}${key === today ? '，今天' : ''}${list.length ? `，${list.length} 件事` : ''}`}
                      onClick={() => pick(date)}>
                      <span className="kin-numeral">{date.getDate()}</span>
                      <span className="kin-cal-dots">{marks.slice(0, 4).map((mark) => <i key={mark} className="kin-cal-dot" data-mark={mark} />)}</span>
                      {list.some((item) => item.kind === 'anniversary') ? <span className="kin-cal-spark" aria-hidden="true"><Sparkle size={10} /></span> : null}
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
        <p className="kin-cal-legend">
          {LEGEND.map(([tint, words]) => <span key={tint}><i className="kin-cal-dot" data-mark={tint} />{words}</span>)}
          <span><i className="kin-cal-dot" data-mark="rose past" />空心的已经过去</span>
          {periods.length ? <span><i className="kin-cal-swatch" />记着的日子</span> : null}
          {festive ? <span><span className="kin-cal-spark"><Sparkle size={10} /></span>纪念日</span> : null}
        </p>
      </section>

      <DayPage key={picked} day={picked} today={today} items={days.get(picked) ?? []} recipients={recipients} loading={!data && !error} go={go} talk={talk} reload={reload} />
      {error ? <p className="kin-quiet">没读出来：{error} <button type="button" className="kin-link" onClick={() => void reload()}>再试一次</button></p> : null}

      <section className="kin-card kin-cal-open">
        <h3 className="kin-card-title">还没做的</h3>
        {open.length ? (
          <ul className="kin-list kin-list-scroll" tabIndex={0} aria-label="还没做的事">
            {open.map((item) => (
              <li key={item.id}>
                <Line item={item} go={go} />
                {item.at ? <button type="button" className="kin-link" aria-label={`看 ${calendarDay(dayOf(item))} 那天`} onClick={() => pick(dateOf(dayOf(item)))}>{calendarDay(dayOf(item))}</button> : null}
                <TalkAbout item={item} talk={talk} />
              </li>
            ))}
          </ul>
        ) : <p className="kin-quiet">{data ? '眼下没有搁着的事。' : '正在看她手头还有什么…'}</p>}
      </section>
      {data ? <CyclesSection cycles={data.cycles ?? []} today={today} recipients={recipients} onSaved={reload} /> : null}
      {data ? <RoutinesSection routines={data.routines ?? []} recipients={recipients} onSaved={reload} /> : null}
      {data?.partial ? <p className="kin-footnote">有几样这次没读出来，过一会儿会再看。</p> : null}
    </>
  )
}

function CyclesSection({ cycles, today, recipients, onSaved }: {
  cycles: CycleTracker[]; today: string; recipients: RecipientOption[]; onSaved: () => unknown
}) {
  const [adding, setAdding] = useState(false)
  const [title, setTitle] = useState('')
  const [recipient, setRecipient] = useState('person:person_a')
  const [priorDays, setPriorDays] = useState('28')
  const [lastStart, setLastStart] = useState('')
  const [note, setNote] = useState('')
  const [loggingId, setLoggingId] = useState<string>()
  const [logDate, setLogDate] = useState(today)
  const [busy, setBusy] = useState<string>()
  const [problem, setProblem] = useState<string>()

  const labelOf = (id: string) => recipients.find((r) => r.id === id)?.name ?? id
  const submit = (key: string, payload: Record<string, unknown>, onOk?: () => void) => {
    if (busy) return
    setBusy(key)
    setProblem(undefined)
    void api('api/kin/calendar', { kind: 'cycle', ...payload })
      .then(() => { invalidateApi('api/kin/calendar'); onOk?.(); void onSaved() })
      .catch((reason: Error) => setProblem(reason.message))
      .finally(() => setBusy(undefined))
  }

  const create = () => {
    if (!title.trim()) return setProblem('请填写周期事项名称')
    const prior = Number(priorDays)
    if (!Number.isFinite(prior) || prior < 7 || prior > 365) return setProblem('先验周期需在 7 到 365 天之间')
    submit('create', {
      action: 'create',
      title: title.trim(),
      recipient,
      priorDays: Math.round(prior),
      ...(lastStart.trim() ? { lastStart: lastStart.trim() } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    }, () => {
      setTitle('')
      setLastStart('')
      setNote('')
      setAdding(false)
    })
  }

  return (
    <section className="kin-card kin-cal-routines">
      <div className="kin-card-bar">
        <h3 className="kin-card-title">周期推算与校准</h3>
        <button type="button" className="kin-link" onClick={() => { setAdding((v) => !v); setProblem(undefined) }}>
          {adding ? '收起' : '新增周期'}
        </button>
      </div>
      {cycles.length ? (
        <ul className="kin-list kin-list-scroll" tabIndex={0} aria-label="周期事项">
          {cycles.map((c) => {
            const last = c.history.at(-1)
            const overdue = c.state === 'due_unconfirmed'
            return (
              <li key={c.id} className="kin-routine-row" data-paused={c.state === 'paused' ? '' : undefined}>
                <div className="kin-routine-main">
                  <span>
                    <strong>{c.title}</strong>
                    <span className="kin-dim"> · {labelOf(c.recipient)}</span>
                    <span className="kin-dim"> · 约 {c.estimatedDays}±{c.stdDays} 天（提前 {c.leadDays} 天提醒）</span>
                  </span>
                  <div className="kin-dim">
                    {last ? `上次 ${last}` : '暂无起点'}
                    {c.nextPredicted ? ` · 下次推算 ${c.nextPredicted}${c.windowStart && c.windowEnd ? `（${c.windowStart.slice(5)}~${c.windowEnd.slice(5)}）` : ''}` : ''}
                    {overdue ? ' · 已过推算日待确认' : ''}
                    {c.note ? ` · ${c.note}` : ''}
                  </div>
                  {loggingId === c.id ? (
                    <div className="kin-inline-form" style={{ marginTop: 6 }}>
                      <input type="date" value={logDate} aria-label="实际开始日期" onChange={(e) => setLogDate(e.target.value)} />
                      <button type="button" className="kin-btn" data-primary="" disabled={Boolean(busy)}
                        onClick={() => submit('log:' + c.id, { action: 'log', id: c.id, date: logDate }, () => setLoggingId(undefined))}>
                        确认并校准
                      </button>
                      <button type="button" className="kin-link" onClick={() => setLoggingId(undefined)}>取消</button>
                    </div>
                  ) : null}
                </div>
                <div className="kin-routine-actions">
                  <button type="button" className="kin-link" onClick={() => { setLoggingId(c.id); setLogDate(today); setProblem(undefined) }}>
                    记实际日期
                  </button>
                  <button type="button" className="kin-link" disabled={Boolean(busy)}
                    onClick={() => submit('del:' + c.id, { action: 'delete', id: c.id })}>
                    删除
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      ) : <p className="kin-quiet">还没有追踪周期事项（生理期、复查、宠物驱虫等均可自动推算并校准）。</p>}
      {adding ? (
        <div className="kin-cal-edit-form" style={{ marginTop: 8 }}>
          <div className="kin-inline-form">
            <input value={title} maxLength={60} placeholder="名称，如 生理期 / 猫驱虫" aria-label="周期名称"
              onChange={(e) => { setTitle(e.target.value); setProblem(undefined) }} />
            <select className="kin-cal-select" value={recipient} aria-label="对象" onChange={(e) => setRecipient(e.target.value)}>
              {recipients.map((option) => <option key={option.id} value={option.id}>{option.name}{option.group ? '（群）' : ''}</option>)}
            </select>
            <input type="number" min={7} max={365} value={priorDays} aria-label="先验周期天数" style={{ width: 72 }}
              onChange={(e) => { setPriorDays(e.target.value); setProblem(undefined) }} />
            <input type="date" value={lastStart} aria-label="上次实际开始日期" onChange={(e) => setLastStart(e.target.value)} />
          </div>
          <div className="kin-inline-form" style={{ marginTop: 6 }}>
            <input value={note} maxLength={120} placeholder="备注（可选，如 提醒备好物资）" aria-label="周期备注"
              onChange={(e) => setNote(e.target.value)} />
            <button type="button" className="kin-btn" data-primary="" onClick={create} disabled={Boolean(busy)}>保存</button>
          </div>
        </div>
      ) : null}
      {problem ? <p className="kin-error">{problem}</p> : null}
    </section>
  )
}

const ROUTINE_PRESETS = [
  { label: '每天 9:00', rule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0' },
  { label: '工作日 9:00', rule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0' },
  { label: '每周日 20:00', rule: 'FREQ=WEEKLY;BYDAY=SU;BYHOUR=20;BYMINUTE=0' },
]

function RoutinesSection({ routines, recipients, onSaved }: {
  routines: CalendarRoutine[]; recipients: RecipientOption[]; onSaved: () => unknown
}) {
  const [adding, setAdding] = useState(false)
  const [title, setTitle] = useState('')
  const [rule, setRule] = useState(ROUTINE_PRESETS[0]!.rule)
  const [recipient, setRecipient] = useState('own')
  const [editingId, setEditingId] = useState<string>()
  const [editTitle, setEditTitle] = useState('')
  const [editRule, setEditRule] = useState('')
  const [editRecipient, setEditRecipient] = useState('own')
  const [busy, setBusy] = useState<string>()
  const [problem, setProblem] = useState<string>()

  const submit = (key: string, payload: Record<string, unknown>, onOk?: () => void) => {
    if (busy) return
    setBusy(key)
    setProblem(undefined)
    void api('api/kin/calendar', { kind: 'routine', ...payload })
      .then(() => { invalidateApi('api/kin/calendar'); onOk?.(); void onSaved() })
      .catch((reason: Error) => setProblem(reason.message))
      .finally(() => setBusy(undefined))
  }

  const create = () => {
    if (!title.trim() || !rule.trim()) return setProblem('请填写例行事项标题和重复规则')
    submit('create', { action: 'create', title: title.trim(), rule: rule.trim(), recipient, active: true }, () => {
      setTitle('')
      setAdding(false)
    })
  }

  const startEdit = (r: CalendarRoutine) => {
    setEditingId(r.id)
    setEditTitle(r.title)
    setEditRule(r.rule)
    setEditRecipient(r.recipient ?? 'own')
    setProblem(undefined)
  }

  const saveEdit = (id: string) => {
    if (!editTitle.trim() || !editRule.trim()) return setProblem('标题和规则不能为空')
    submit('edit:' + id, { action: 'update', id, title: editTitle.trim(), rule: editRule.trim(), recipient: editRecipient }, () => {
      setEditingId(undefined)
    })
  }

  return (
    <section className="kin-card kin-cal-routines">
      <div className="kin-card-bar">
        <h3 className="kin-card-title">例行</h3>
        <button type="button" className="kin-link" onClick={() => { setAdding((v) => !v); setProblem(undefined) }}>
          {adding ? '收起' : '加一条例行'}
        </button>
      </div>
      {routines.length ? (
        <ul className="kin-list kin-list-scroll" tabIndex={0} aria-label="例行日程">
          {routines.map((r) => (
            <li key={r.id} className="kin-routine-row" data-paused={r.active ? undefined : ''}>
              {editingId === r.id ? (
                <div className="kin-cal-edit-form">
                  <div className="kin-inline-form">
                    <input value={editTitle} aria-label="例行标题" placeholder="例行事项…" onChange={(e) => setEditTitle(e.target.value)} />
                    <select className="kin-cal-select" value={editRecipient} aria-label="例行对象" onChange={(e) => setEditRecipient(e.target.value)}>
                      {recipients.map((o) => <option key={o.id} value={o.id}>{o.name}{o.group ? '（群）' : ''}</option>)}
                    </select>
                  </div>
                  <div className="kin-inline-form">
                    <input value={editRule} aria-label="重复规则" placeholder="RRULE，例如 FREQ=DAILY;BYHOUR=9;BYMINUTE=0" spellCheck={false}
                      onChange={(e) => setEditRule(e.target.value)} />
                    <button type="button" className="kin-btn" data-primary="" disabled={Boolean(busy)} onClick={() => saveEdit(r.id)}>保存</button>
                    <button type="button" className="kin-link" disabled={Boolean(busy)} onClick={() => setEditingId(undefined)}>取消</button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="kin-routine-main">
                    <p className="kin-routine-title">
                      <span>{r.title}</span>
                      {r.recipientLabel ? <span className="kin-cal-who">{r.recipientLabel}</span> : null}
                      {r.frozen ? <span className="kin-tag">{r.desiredActive ? '解冻后恢复' : '解冻后保持暂停'}</span>
                        : !r.active ? <span className="kin-tag">已暂停</span> : null}
                    </p>
                    <span className="kin-dim">
                      {r.label ?? r.rule}
                      {r.nextAt ? ` · 下次 ${calendarDay(dayKey(new Date(r.nextAt)))} ${clock(r.nextAt)}` : ''}
                    </span>
                  </div>
                  <div className="kin-routine-acts">
                    <button type="button" role="switch" aria-checked={r.desiredActive ?? r.active} aria-label={r.frozen ? `解冻后启用例行「${r.title}」` : r.active ? `暂停例行「${r.title}」` : `恢复例行「${r.title}」`}
                      className="kin-switch kin-switch-sm" disabled={Boolean(busy)}
                      onClick={() => submit('toggle:' + r.id, { action: 'toggle', id: r.id, active: !(r.desiredActive ?? r.active) })} />
                    <button type="button" className="kin-link" disabled={Boolean(busy)} onClick={() => startEdit(r)}>编辑</button>
                    <button type="button" className="kin-icon-btn" aria-label={`删除例行「${r.title}」`} disabled={Boolean(busy)}
                      onClick={() => submit('del:' + r.id, { action: 'delete', id: r.id })}><Close size={14} /></button>
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="kin-quiet">还没有例行日程。每天或每周固定要做的事，可以记在这里。</p>
      )}
      {adding ? (
        <div className="kin-cal-edit-form">
          <div className="kin-meme-tags">
            {ROUTINE_PRESETS.map((p) => (
              <button key={p.rule} type="button" className="kin-chip" data-active={rule === p.rule ? '' : undefined}
                onClick={() => setRule(p.rule)}>{p.label}</button>
            ))}
          </div>
          <div className="kin-inline-form">
            <input value={title} placeholder="做什么（例如：早起喝水、每周整理读书笔记）" aria-label="新例行标题"
              onChange={(e) => { setTitle(e.target.value); setProblem(undefined) }} />
            <select className="kin-cal-select" value={recipient} aria-label="新例行对象" onChange={(e) => setRecipient(e.target.value)}>
              {recipients.map((o) => <option key={o.id} value={o.id}>{o.name}{o.group ? '（群）' : ''}</option>)}
            </select>
          </div>
          <div className="kin-inline-form">
            <input value={rule} placeholder="重复规则（RRULE）" aria-label="新例行规则" spellCheck={false}
              onChange={(e) => { setRule(e.target.value); setProblem(undefined) }} />
            <button type="button" className="kin-btn" data-primary="" disabled={Boolean(busy)} onClick={create}>
              {busy === 'create' ? '添加中…' : '添加'}
            </button>
          </div>
        </div>
      ) : null}
      {problem ? <p className="kin-error">{problem}</p> : null}
    </section>
  )
}

/** One day as a page of her life: what it holds, in order; today or later, a reminder, daily plan, or stretch of days. */
function DayPage({ day, today, items, recipients, loading, go, talk, reload }: {
  day: string; today: string; items: Item[]; recipients: RecipientOption[]; loading: boolean; go: (place: Place) => void; talk: Talk; reload: () => unknown
}) {
  const date = dateOf(day)
  const [problem, setProblem] = useState<string>()
  const [toggling, setToggling] = useState<Record<string, boolean>>({})
  const [removing, setRemoving] = useState<Record<string, boolean>>({})
  const [editing, setEditing] = useState<{
    id: string; entryKind: 'daily' | 'reminder' | 'mark'; title: string; date: string; time: string; lead: string; recipient: string
  }>()
  const [savingEdit, setSavingEdit] = useState(false)
  const ahead = items.filter((item) => !item.done).length
  const editableOf = (item: Item): { id: string; entryKind: 'daily' | 'reminder' | 'mark' } | undefined => {
    if (item.daily) return { id: item.daily, entryKind: 'daily' }
    if (item.reminderId) return { id: item.reminderId, entryKind: 'reminder' }
    if (item.mark) return { id: item.mark, entryKind: 'mark' }
    return undefined
  }
  const beginEdit = (item: Item) => {
    const info = editableOf(item)
    if (!info) return
    const itemDay = item.at ? (item.at.length === 10 ? item.at : dayOf(item)) : day
    const itemTime = item.at && item.at.length > 10 ? clock(item.at) : ''
    setProblem(undefined)
    setEditing({
      ...info,
      title: item.title,
      date: itemDay,
      time: itemTime,
      lead: item.remindBeforeMinutes ? String(item.remindBeforeMinutes) : '',
      recipient: item.recipient ?? (info.entryKind === 'daily' ? 'own' : 'person:person_a'),
    })
  }
  const saveEdit = () => {
    if (!editing || savingEdit) return
    if (!editing.title.trim()) return setProblem('标题不能为空')
    const leadNum = editing.lead.trim() ? Number(editing.lead) : 0
    if (!Number.isFinite(leadNum) || leadNum < 0 || leadNum > 1440) return setProblem('提前提醒分钟数需在 0 到 1440 之间')
    const payload: Record<string, unknown> = {
      kind: 'edit',
      id: editing.id,
      entryKind: editing.entryKind,
      title: editing.title.trim(),
      date: editing.date,
    }
    if (editing.entryKind === 'reminder') {
      if (!editing.time) return setProblem('请填写提醒时间')
      payload.at = new Date(`${editing.date}T${editing.time}`).toISOString()
      payload.remindBeforeMinutes = Math.round(leadNum)
      payload.recipient = editing.recipient
    } else if (editing.entryKind === 'daily') {
      payload.at = editing.time ? `${editing.date}T${editing.time}` : ''
      payload.remindBeforeMinutes = editing.time ? Math.round(leadNum) : 0
      payload.recipient = editing.recipient
    }
    setSavingEdit(true)
    setProblem(undefined)
    void api('api/kin/calendar', payload)
      .then(() => { setEditing(undefined); invalidateApi('api/kin/calendar'); void reload() })
      .catch((reason: Error) => setProblem('没改成功：' + reason.message))
      .finally(() => setSavingEdit(false))
  }
  const remove = (key: string, what: { remove: string } | { removeReminder: string } | { unmark: string } | { removeDaily: string }) => {
    if (removing[key]) return
    setRemoving((prev) => ({ ...prev, [key]: true }))
    void api('api/kin/calendar', what)
      .then(() => { setProblem(undefined); invalidateApi('api/kin/calendar'); void reload() })
      .catch((reason: Error) => setProblem('没取消掉：' + reason.message))
      .finally(() => setRemoving((prev) => { const next = { ...prev }; delete next[key]; return next }))
  }
  const toggleDaily = (id: string, done: boolean) => {
    if (toggling[id]) return
    setToggling((prev) => ({ ...prev, [id]: true }))
    void api('api/kin/calendar', { toggleDaily: id, done })
      .then(() => { setProblem(undefined); invalidateApi('api/kin/calendar'); void reload() })
      .catch((reason: Error) => setProblem('没改成功：' + reason.message))
      .finally(() => setToggling((prev) => { const next = { ...prev }; delete next[id]; return next }))
  }
  return (
    <section className="kin-card kin-cal-day" aria-label={`${calendarDay(day)}这一天`}>
      <header className="kin-cal-day-head">
        <strong className="kin-numeral">{date.getDate()}</strong>
        <div>
          <h3>{calendarDay(day)} · {weekday(date)}</h3>
          <span>{[near(day, today), ahead ? `还有 ${ahead} 件在前面` : '', items.length - ahead ? `留下了 ${items.length - ahead} 件` : ''].filter(Boolean).join(' · ')}</span>
        </div>
      </header>
      {items.length ? (
        <ol className="kin-cal-line">
          {items.map((item) => (
            <li key={item.id} className="kin-cal-entry">
              <span className="kin-numeral kin-cal-when">{whenOf(item)}</span>
              {item.kind === 'anniversary' ? <span className="kin-cal-spark" aria-hidden="true"><Sparkle size={12} /></span>
                : <i className="kin-cal-dot" data-mark={item.until ? 'band' + (item.done ? ' past' : '') : markOf(item)} data-by={item.by} />}
              <Line item={item} go={go} onToggleDaily={item.daily ? (done) => toggleDaily(item.daily!, done) : undefined} busyDaily={Boolean(item.daily && toggling[item.daily])} />
              <span className="kin-cal-acts">
                <TalkAbout item={item} talk={talk} />
                {editableOf(item) ? (
                  <button type="button" className="kin-link kin-cal-edit-btn" aria-label={`编辑「${item.title}」`} onClick={() => beginEdit(item)}>编辑</button>
                ) : null}
                {item.daily ? <button type="button" className="kin-icon-btn" aria-label="去掉这条今日打算" disabled={Boolean(removing['d:' + item.daily])} onClick={() => remove('d:' + item.daily!, { removeDaily: item.daily! })}><Close size={14} /></button> : null}
                {item.reminderId ? <button type="button" className="kin-icon-btn" aria-label="取消这个提醒" disabled={Boolean(removing['r:' + item.reminderId])} onClick={() => remove('r:' + item.reminderId!, { removeReminder: item.reminderId! })}><Close size={14} /></button>
                  : item.schedule ? <button type="button" className="kin-icon-btn" aria-label="取消这个提醒" disabled={Boolean(removing['s:' + item.schedule])} onClick={() => remove('s:' + item.schedule!, { remove: item.schedule! })}><Close size={14} /></button> : null}
                {item.mark ? <button type="button" className="kin-icon-btn" aria-label="把这段日子从日程上去掉" disabled={Boolean(removing['m:' + item.mark])} onClick={() => remove('m:' + item.mark!, { unmark: item.mark! })}><Close size={14} /></button> : null}
              </span>
            </li>
          ))}
        </ol>
      ) : <p className="kin-quiet">{loading ? '正在翻这一天…' : day < today ? '这一天没留下什么。' : day === today ? '今天还没有什么事。' : '这一天还空着。'}</p>}
      {editing ? (
        <div className="kin-cal-edit-form" aria-label="编辑日程条目">
          <div className="kin-inline-form kin-cal-remind">
            <input type="date" className="kin-cal-date" value={editing.date} aria-label="编辑日期"
              onChange={(e) => setEditing((now) => (now ? { ...now, date: e.target.value } : now))} />
            {editing.entryKind !== 'mark' ? (
              <input type="time" className="kin-cal-time" value={editing.time} aria-label="编辑时间"
                onChange={(e) => setEditing((now) => (now ? { ...now, time: e.target.value } : now))} />
            ) : null}
            {editing.entryKind !== 'mark' ? (
              <select className="kin-cal-select" value={editing.recipient} aria-label="编辑对象"
                onChange={(e) => setEditing((now) => (now ? { ...now, recipient: e.target.value } : now))}>
                {recipients.map((o) => <option key={o.id} value={o.id}>{o.name}{o.group ? '（群）' : ''}</option>)}
              </select>
            ) : null}
            {editing.entryKind !== 'mark' && (editing.entryKind === 'reminder' || editing.time) ? (
              <label className="kin-cal-lead">
                提前
                <input type="number" min={0} max={1440} step={5} value={editing.lead} placeholder="0" aria-label="编辑提前分钟数"
                  onChange={(e) => setEditing((now) => (now ? { ...now, lead: e.target.value } : now))} />
                分
              </label>
            ) : null}
            <input value={editing.title} maxLength={120} aria-label="编辑标题"
              onChange={(e) => setEditing((now) => (now ? { ...now, title: e.target.value } : now))}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) saveEdit(); if (e.key === 'Escape') setEditing(undefined) }} />
            <button type="button" className="kin-btn" data-primary="" disabled={savingEdit} onClick={saveEdit}>{savingEdit ? '保存中…' : '保存'}</button>
            <button type="button" className="kin-link" disabled={savingEdit} onClick={() => setEditing(undefined)}>取消</button>
          </div>
        </div>
      ) : null}
      {problem ? <p className="kin-error">{problem}</p> : null}
      {day >= today ? <Leave day={day} today={today} recipients={recipients} onSaved={reload} /> : null}
    </section>
  )
}

/** What one thing is, in a line or two. Her own words keep their material (a diary line on paper, a dream on night glass); one with a place in her little world leads there. */
function Line({ item, go, onToggleDaily, busyDaily }: { item: Item; go: (place: Place) => void; onToggleDaily?: (done: boolean) => void; busyDaily?: boolean }) {
  const { door } = LOOK[item.kind]
  const slip = item.kind === 'diary' ? ' kin-cal-slip kin-paper' : item.kind === 'dream' ? ' kin-cal-slip kin-dream' : ''
  const checked = item.kind === 'daily' && Boolean(item.checked)
  const note = [item.note, item.by && (item.by === 'kin' ? '她记的' : '你记的')].filter(Boolean).join(' · ')
  const showWho = (item.kind === 'daily' || item.kind === 'reminder') && item.recipientName
  const meta = (item.remindBeforeMinutes || showWho) ? (
    <span className="kin-cal-meta">
      {showWho ? <span className="kin-cal-who" data-self={item.recipient === 'own' ? '' : undefined}>{item.recipient === 'own' ? item.recipientName : `给 ${item.recipientName}`}</span> : null}
      {item.remindBeforeMinutes ? <span className="kin-cal-pill">提前 {item.remindBeforeMinutes} 分钟提醒</span> : null}
    </span>
  ) : null
  const body = (
    <>
      <span className="kin-cal-title">
        {item.kind === 'daily' && onToggleDaily ? (
          <button
            type="button"
            role="checkbox"
            aria-checked={checked}
            aria-label={checked ? `取消勾选「${item.title}」` : `勾选完成「${item.title}」`}
            className="kin-cal-check"
            data-checked={checked ? '' : undefined}
            disabled={busyDaily}
            onClick={() => onToggleDaily(!checked)}
          >
            {checked ? <Check size={11} /> : null}
          </button>
        ) : null}
        <span className="kin-tag">{KINDS[item.kind]}</span>
        <span className="kin-cal-text">{item.title}</span>
      </span>
      {meta}
      {note ? <span className="kin-dim">{note}</span> : null}
      {item.folder ? <span className="kin-cal-where" title={item.folder}>在 …/{item.folder.split('/').filter(Boolean).slice(-2).join('/')}</span> : null}
    </>
  )
  return door
    ? <button type="button" className={'kin-cal-what kin-cal-door' + slip} data-kind={item.kind} data-done={item.done ? '' : undefined} onClick={() => go(door)}>{body}</button>
    : <div className="kin-cal-what" data-kind={item.kind} data-done={item.done ? '' : undefined} data-checked={checked ? '' : undefined}>{body}</div>
}

/** 和她说说: opens her chat with a line about this thing, for the owner to go on with. */
function TalkAbout({ item, talk }: { item: Item; talk: Talk }) {
  return (
    <button type="button" className="kin-icon-btn kin-cal-talk" data-label="和她说说" aria-label={`和她说说「${item.title}」`}
      onClick={() => talk(`关于日程上的「${item.title}」：`)}>
      <Bubble size={14} />
    </button>
  )
}

type LeaveMode = 'remind' | 'daily' | 'mark'

/** What the owner can leave on a day today or later: a reminder, a checkable daily plan, or a stretch of days. */
function Leave({ day, today, recipients, onSaved }: { day: string; today: string; recipients: RecipientOption[]; onSaved: () => unknown }) {
  const [mode, setMode] = useState<LeaveMode>('remind')
  return (
    <div className="kin-cal-leave">
      <div className="kin-cal-modes" role="group" aria-label="在这天留点什么">
        <button type="button" aria-pressed={mode === 'remind'} onClick={() => setMode('remind')}>提醒</button>
        <button type="button" aria-pressed={mode === 'daily'} onClick={() => setMode('daily')}>今日打算</button>
        <button type="button" aria-pressed={mode === 'mark'} onClick={() => setMode('mark')}>记一段日子</button>
      </div>
      {mode === 'mark' ? <MarkDays day={day} onSaved={onSaved} />
        : mode === 'daily' ? <AddDaily day={day} recipients={recipients} onSaved={onSaved} />
        : <Remind day={day} today={today} recipients={recipients} onSaved={onSaved} />}
    </div>
  )
}

/** Some days the owner marks, from this one on: they lie across the month, and she hears of them now, in the owner's words. */
function MarkDays({ day, onSaved }: { day: string; onSaved: () => unknown }) {
  const [from, setFrom] = useState(day)
  const [to, setTo] = useState(day)
  const [text, setText] = useState('')
  const [problem, setProblem] = useState<string>()
  const [saving, setSaving] = useState(false)
  const save = () => {
    if (saving) return
    if (!text.trim()) return setProblem('先写一句，这几天是什么日子')
    if (!from || !to) return setProblem('选好从哪天到哪天')
    setSaving(true)
    api('api/kin/calendar', { from, to, text: text.trim() })
      // Words typed while it was on its way stay.
      .then(() => { setText((now) => (now === text ? '' : now)); setProblem(undefined); invalidateApi('api/kin/calendar'); void onSaved() })
      .catch((reason: Error) => setProblem('没记上：' + reason.message))
      .finally(() => setSaving(false))
  }
  return (
    <>
      <div className="kin-inline-form kin-cal-remind">
        <span className="kin-cal-range">
          <input type="date" className="kin-cal-date" value={from} aria-label="从哪天"
            onChange={(event) => { setFrom(event.target.value); if (to < event.target.value) setTo(event.target.value); setProblem(undefined) }} />
          <i aria-hidden="true" />
          <input type="date" className="kin-cal-date" value={to} min={from} aria-label="到哪天"
            onChange={(event) => { setTo(event.target.value); setProblem(undefined) }} />
        </span>
        <input value={text} maxLength={120} placeholder="这几天是…出差、考试周、放假" aria-label="这几天是什么日子"
          onChange={(event) => { setText(event.target.value); setProblem(undefined) }}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) save() }} />
        <button type="button" className="kin-btn" data-primary="" onClick={save} disabled={saving}>记下</button>
      </div>
      {problem ? <p className="kin-error">{problem}</p> : null}
    </>
  )
}

/** A checkable daily plan item on this day, optionally timed with a pre-due reminder and recipient. */
function AddDaily({ day, recipients, onSaved }: { day: string; recipients: RecipientOption[]; onSaved: () => unknown }) {
  const [text, setText] = useState('')
  const [time, setTime] = useState('')
  const [lead, setLead] = useState('')
  const [recipient, setRecipient] = useState('own')
  const [problem, setProblem] = useState<string>()
  const [saving, setSaving] = useState(false)
  const save = () => {
    if (saving) return
    if (!text.trim()) return setProblem('先写一句，打算做什么')
    const leadNum = time && lead.trim() ? Number(lead) : 0
    if (!Number.isFinite(leadNum) || leadNum < 0 || leadNum > 1440) return setProblem('提前提醒分钟数需在 0 到 1440 之间')
    setSaving(true)
    api('api/kin/calendar', {
      daily: {
        day,
        text: text.trim(),
        ...(time ? { time } : {}),
        ...(time && leadNum > 0 ? { remindBeforeMinutes: Math.round(leadNum) } : {}),
        recipient,
      },
    })
      .then(() => { setText((now) => (now === text ? '' : now)); setProblem(undefined); invalidateApi('api/kin/calendar'); void onSaved() })
      .catch((reason: Error) => setProblem('没记上：' + reason.message))
      .finally(() => setSaving(false))
  }
  return (
    <>
      <div className="kin-inline-form kin-cal-remind">
        <input type="time" className="kin-cal-time" value={time} aria-label="可选：几点做" title="可选：不填为全天"
          onChange={(event) => { setTime(event.target.value); setProblem(undefined) }} />
        <select className="kin-cal-select" value={recipient} aria-label="打算对象" onChange={(event) => setRecipient(event.target.value)}>
          {recipients.map((option) => <option key={option.id} value={option.id}>{option.name}{option.group ? '（群）' : ''}</option>)}
        </select>
        {time ? (
          <label className="kin-cal-lead">
            提前
            <input type="number" min={0} max={1440} step={5} value={lead} placeholder="0" aria-label="提前提醒分钟数"
              onChange={(event) => { setLead(event.target.value); setProblem(undefined) }} />
            分
          </label>
        ) : null}
        <input value={text} maxLength={120} placeholder="这天打算做什么…" aria-label="打算做什么"
          onChange={(event) => { setText(event.target.value); setProblem(undefined) }}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) save() }} />
        <button type="button" className="kin-btn" data-primary="" onClick={save} disabled={saving}>记下</button>
      </div>
      {problem ? <p className="kin-error">{problem}</p> : null}
    </>
  )
}

/** A line the owner leaves her for a time on this day, with optional pre-due lead time and recipient selection. */
function Remind({ day, today, recipients, onSaved }: { day: string; today: string; recipients: RecipientOption[]; onSaved: () => unknown }) {
  const [text, setText] = useState('')
  // Later today, the coming hour; another day, the morning.
  const [time, setTime] = useState(() => (day === today ? (new Date().getHours() < 23 ? `${pad(new Date().getHours() + 1)}:00` : '23:59') : '09:00'))
  const [lead, setLead] = useState('')
  const [recipient, setRecipient] = useState('person:person_a')
  const [problem, setProblem] = useState<string>()
  const [saving, setSaving] = useState(false)
  const save = () => {
    if (saving) return
    const at = new Date(`${day}T${time}`)
    if (!text.trim()) return setProblem('先写一句，到时候要提醒什么')
    if (!(at.getTime() > Date.now())) return setProblem('选一个还没到的时间')
    const leadNum = lead.trim() ? Number(lead) : 0
    if (!Number.isFinite(leadNum) || leadNum < 0 || leadNum > 1440) return setProblem('提前提醒分钟数需在 0 到 1440 之间')
    setSaving(true)
    api('api/kin/calendar', {
      at: at.toISOString(),
      text: text.trim(),
      recipient,
      ...(leadNum > 0 ? { remindBeforeMinutes: Math.round(leadNum) } : {}),
    })
      // Words typed while it was on its way stay.
      .then(() => { setText((now) => (now === text ? '' : now)); setProblem(undefined); invalidateApi('api/kin/calendar'); void onSaved() })
      .catch((reason: Error) => setProblem('没定上：' + reason.message))
      .finally(() => setSaving(false))
  }
  return (
    <>
      <div className="kin-inline-form kin-cal-remind">
        <input type="time" className="kin-cal-time" value={time} aria-label="几点提醒" onChange={(event) => { setTime(event.target.value); setProblem(undefined) }} />
        <select className="kin-cal-select" value={recipient} aria-label="提醒对象" onChange={(event) => setRecipient(event.target.value)}>
          {recipients.map((option) => <option key={option.id} value={option.id}>{option.name}{option.group ? '（群）' : ''}</option>)}
        </select>
        <label className="kin-cal-lead">
          提前
          <input type="number" min={0} max={1440} step={5} value={lead} placeholder="0" aria-label="提前提醒分钟数"
            onChange={(event) => { setLead(event.target.value); setProblem(undefined) }} />
          分
        </label>
        <input value={text} maxLength={120} placeholder="到时候提醒什么…" aria-label="提醒什么"
          onChange={(event) => { setText(event.target.value); setProblem(undefined) }}
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) save() }} />
        <button type="button" className="kin-btn" data-primary="" onClick={save} disabled={saving}>定下</button>
      </div>
      {problem ? <p className="kin-error">{problem}</p> : null}
    </>
  )
}

/** This week for her collection tile: its seven days with a dot where something is ahead, and a word on what is next. */
export function useWeek(): { note: string; art: ReactNode } {
  const now = new Date()
  const monday = shift(now, -((now.getDay() + 6) % 7))
  const { data } = useApi<Calendar>(routeOf(monday, 7, true), 60_000)
  const today = dayKey(now)
  const days = byDay((data?.items ?? []).filter((item) => !item.done && item.at && (item.until ?? dayOf(item)) >= today))
  const left = days.get(today)?.length
  const next = [...days.keys()].sort().find((day) => day > today)
  return {
    note: left ? `今天还有 ${left} 件事` : next ? `下一件在${weekday(dateOf(next))}` : '这一周前面还空着',
    art: (
      <i className="kin-cal-strip" aria-hidden="true">
        {Array.from({ length: 7 }, (_, index) => shift(monday, index)).map((date, index) => (
          <b key={index} data-today={dayKey(date) === today ? '' : undefined} data-past={dayKey(date) < today ? '' : undefined}>
            <small>{WEEK[index]}</small>
            <span className="kin-numeral">{date.getDate()}</span>
            <i className="kin-cal-dot" data-mark={dayKey(date) >= today && days.has(dayKey(date)) ? 'rose' : 'none'} />
          </b>
        ))}
      </i>
    ),
  }
}

/** 此刻's quiet strip: what is still ahead today, and the next thing after it. Nothing on an empty day. */
export function Today({ open }: { open: () => void }) {
  const start = dateOf(dayKey(new Date()))
  const { data } = useApi<Calendar>(routeOf(start, 14, true), 60_000)
  const today = dayKey(start)
  const ahead = (data?.items ?? []).filter((item) => item.at && !item.done).sort(inOrder)
  // A stretch of days is on each of its days; unchecked daily plans stay visible today until checked off.
  const left = ahead.filter((item) => (item.until ? item.at! <= today && today <= item.until : dayOf(item) === today)
    && (item.at!.length === 10 || item.kind === 'daily' || timeOf(item) >= Date.now()))
  const next = ahead.find((item) => dayOf(item) > today)
  if (!left.length && !next) return null
  return (
    <button type="button" className="kin-glass kin-cal-today" onClick={open} title="打开日程">
      <span className="kin-cal-today-date"><strong className="kin-numeral">{start.getDate()}</strong><small>今天</small></span>
      <span className="kin-cal-today-lines">
        {left.length ? left.slice(0, 2).map((item) => (
          <span key={item.id}>
            <b className="kin-numeral">{whenOf(item)}</b>
            {KINDS[item.kind]}
            {item.recipient && item.recipient !== 'own' && item.recipientName ? ` · 给${item.recipientName}` : ''}
            {' · '}
            {item.title}
          </span>
        )) : <span className="kin-dim">今天余下还空着</span>}
        {next ? <span className={left.length ? 'kin-dim' : undefined}>之后：{near(dayOf(next), today)}{next.at!.length === 10 ? '' : ' ' + whenOf(next)} · {KINDS[next.kind]} · {next.title}</span> : null}
      </span>
    </button>
  )
}
