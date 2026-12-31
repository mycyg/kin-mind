/* 主动联系设置: when she may speak first and how often, for everybody; and what she sent lately. */
import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { draftStore, stageDraft, useStore } from '../../../store.js'
import { Stepper, Switch } from '../../../ui/Controls.js'
import { More, useHeld } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { Again, Note, Waiting } from '../../../ui/Quiet.js'
import { asWritten, beside, human, sayError, sayHour, WORDS } from '../../../words.js'
import { saveContact } from '../../lg-fetch.js'
import type { ContactData, ContactDelivery, ContactRules } from '../../lg-fetch.js'
import { useCascade } from '../memory/moves.js'
import type { Live } from '../memory/useLive.js'
import { useSecrets } from '../memory/useSecrets.js'
import { deliveryLine, movesFor, useDeliveryMoves } from './Reach.js'

const CITIES: Readonly<Record<string, string>> = {
  'America/Vancouver': '温哥华', 'Asia/Shanghai': '上海', 'Asia/Singapore': '新加坡', 'Asia/Hong_Kong': '香港', 'Asia/Taipei': '台北', 'Asia/Tokyo': '东京',
  'Europe/London': '伦敦', 'Europe/Berlin': '柏林', 'America/New_York': '纽约', 'America/Los_Angeles': '洛杉矶', 'Australia/Sydney': '悉尼', UTC: '世界标准时间',
}
/** 温哥华, or 北美山区时间 for a zone nobody gave a name to. */
function cityOf(zone: string): string {
  if (CITIES[zone]) return CITIES[zone]
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: zone, timeZoneName: 'longGeneric' }).formatToParts().find((part) => part.type === 'timeZoneName')?.value ?? '别处'
  } catch { return '别处' }
}
const HOURS = Array.from({ length: 24 }, (_, hour) => hour)

const LINES = {
  enabled: { label: '允许主动联系', say: (on) => (on ? '允许' : '禁止') },
  waitForReply: { label: '等待对方回复后再联系', say: (on) => (on ? '等待回复' : '无需等待') },
  quietStart: { label: '免打扰开始时间', say: (hour) => sayHour(Number(hour)) },
  quietEnd: { label: '免打扰结束时间', say: (hour) => sayHour(Number(hour)) },
  maxPerDay: { label: '每人每日联系上限', say: (n) => `${n} 次` },
  minGapMinutes: { label: '最小联系间隔', say: (n) => `${n} 分钟` },
  timeZone: { label: '时区', say: (zone) => cityOf(String(zone)) },
} as const satisfies Record<keyof ContactRules, { label: string; say: (value: unknown) => string }>

function useRule<K extends keyof ContactRules>(key: K, contact: Live<ContactData>, saved: ContactRules[K]): readonly [ContactRules[K], (value: ContactRules[K]) => void] {
  const name = `contact:${key}`
  const draft = useStore(draftStore, (state) => state[name])
  const set = (value: ContactRules[K]): void => stageDraft({
    key: name, page: 'almanac', label: LINES[key].label, before: saved, after: value, say: LINES[key].say,
    onCommit: (entry) => contact.write((now) => ({ ...now, rules: { ...now.rules, [key]: entry.after } }), () => saveContact({ [key]: entry.after })),
  })
  return [draft ? draft.after as ContactRules[K] : saved, set]
}

function Line({ name, hint, children }: { readonly name: string; readonly hint?: string; readonly children: ReactNode }) {
  return <div className="person-line"><span>{name}{hint ? <small>{hint}</small> : null}</span><div>{children}</div></div>
}

export function Manners({ contact, onSettings }: { readonly contact: Live<ContactData>; readonly onSettings: () => void }) {
  const { data } = contact
  return (
    <>
      <header className="person-top">
        <div><h2>主动联系设置</h2></div>
        <div className="person-tools"><More label="主动联系设置" width={190} items={[{ icon: 'chats', label: '通道连接状态', run: onSettings }]} /></div>
      </header>
      {data ? <><Rules rules={data.rules} contact={contact} /><Sent data={data} contact={contact} /></>
        : contact.error !== undefined ? <Again onClick={() => void contact.reload()} text={sayError(contact.error, 'read')} /> : <Waiting lines={5} />}
    </>
  )
}

function Rules({ rules, contact }: { readonly rules: ContactRules; readonly contact: Live<ContactData> }) {
  const [on, setOn] = useRule('enabled', contact, rules.enabled)
  const [waits, setWaits] = useRule('waitForReply', contact, rules.waitForReply)
  const [from, setFrom] = useRule('quietStart', contact, rules.quietStart)
  const [to, setTo] = useRule('quietEnd', contact, rules.quietEnd)
  const [most, setMost] = useRule('maxPerDay', contact, rules.maxPerDay)
  const [gap, setGap] = useRule('minGapMinutes', contact, rules.minGapMinutes)
  const [zone, setZone] = useRule('timeZone', contact, rules.timeZone)
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone
  const hours = (label: string, value: number, set: (hour: number) => void) => (
    <select className="select" aria-label={label} value={value} onChange={(event) => set(Number(event.target.value))}>
      {HOURS.map((hour) => <option key={hour} value={hour}>{sayHour(hour)}</option>)}
    </select>
  )
  return (
    <div className="person-rules">
      <Line name={LINES.enabled.label}><Switch label={LINES.enabled.label} checked={on} onChange={setOn} /></Line>
      <Line name="免打扰时段" hint={from === to ? '未启用' : '提醒将延后发送'}>{hours(LINES.quietStart.label, from, setFrom)}<i>到</i>{hours(LINES.quietEnd.label, to, setTo)}</Line>
      <Line name="每人每天最多"><Stepper label={LINES.maxPerDay.label} value={most} min={0} max={24} unit="次" onChange={setMost} /></Line>
      <Line name="最小间隔"><Stepper label={LINES.minGapMinutes.label} value={gap} min={0} max={1440} step={15} unit="分钟" onChange={setGap} /></Line>
      <Line name={LINES.waitForReply.label}><Switch label={LINES.waitForReply.label} checked={waits} onChange={setWaits} /></Line>
      <Line name={LINES.timeZone.label}>
        <select className="select" aria-label={LINES.timeZone.label} value={zone} onChange={(event) => setZone(event.target.value)}>
          {[...new Set([zone, here, ...Object.keys(CITIES)])].map((each) => <option key={each} value={each}>{cityOf(each)}</option>)}
        </select>
      </Line>
    </div>
  )
}

/** What went out, the newest first. Her answers are many and mostly arrive; they stay out until one wants to see them. */
function Sent({ data, contact }: { readonly data: ContactData; readonly contact: Live<ContactData> }) {
  const [answers, setAnswers] = useState(false)
  const { move } = useDeliveryMoves(contact)
  const shown = data.deliveries.filter((each) => answers || each.kind !== 'reply').sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  const secrets = useSecrets(shown.map((each) => each.excerpt))
  const list = useRef<HTMLUListElement>(null)
  const alerts = data.alerts.map((each) => human(each)).filter(Boolean)
  const menu = (each: ContactDelivery | undefined): MenuList => (each ? movesFor(each).map((action) => ({ label: WORDS.deliveryMove[action], run: () => void move(each.id, action) })) : [])
  useCascade(list, 'li', 'sent', 'above', true)
  useHeld(list, 'li', (row) => menu(shown.find((each) => each.id === row.dataset.key)), () => '这句话', { width: 170 })
  if (!shown.length && !data.deliveries.length && !alerts.length) return null
  return (
    <section className="person-sent" aria-labelledby="person-sent-name">
      <header>
        <h3 id="person-sent-name">最近发送</h3>
        {data.deliveries.some((each) => each.kind === 'reply') ? <label>包含回复<Switch label="包含回复" checked={answers} onChange={setAnswers} /></label> : null}
      </header>
      {alerts.map((each) => <Note key={each} tone="warn">{each}</Note>)}
      <ul ref={list}>
        {shown.map((each) => {
          const said = asWritten(secrets.show(each.excerpt ?? ''))
          return (
            <li key={each.id} data-key={each.id} data-s={movesFor(each).length ? 'open' : undefined}>
              <div>{said ? <p>{said}</p> : null}<small>{beside('给', asWritten(each.name) || '对方', '，')}{deliveryLine(each)}</small></div>
              {movesFor(each).length ? <More label="这句话" width={170} items={menu(each)} className="mem-dots" /> : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
