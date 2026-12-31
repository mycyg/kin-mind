/* Three questions, and it can count: when was it last, how often, how long. */
import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { GlassButton, GlassIcon, Input, Stepper } from '../../../ui/Controls.js'
import { leave } from '../../../ui/motion.js'
import { useEscape } from '../../../ui/useEscape.js'
import { isPeriod, sayDay } from '../../../words.js'
import type { CycleChange } from '../../lg-fetch.js'
import type { Day } from './dates.js'
import { useLanding } from './passing.js'
import { Pop } from './Pop.js'
import { SmallMonth } from './SmallMonth.js'

export function NewCycle({ period, today, owner, kinRef, onKeep, onClose }: {
  /** 生理期 has its name already; anything else needs one. */
  readonly period: boolean
  readonly today: Day
  readonly owner: string
  readonly kinRef: { readonly current: HTMLElement | null }
  /** Resolves to whether it was kept. */
  readonly onKeep: (change: Extract<CycleChange, { action: 'create' }>) => Promise<boolean>
  readonly onClose: () => void
}) {
  const [title, setTitle] = useState(period ? '生理期' : '')
  const [last, setLast] = useState<Day | null>(null)
  const [length, setLength] = useState(period ? 28 : 30)
  const [stays, setStays] = useState(5)
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  const key = useRef<HTMLButtonElement | null>(null)
  const root = useRef<HTMLElement | null>(null)
  useLanding(root)
  const close = (): void => void (root.current ? leave(root.current, { distance: 8 }) : Promise.resolve()).then(onClose)
  useEscape('question', true, close)
  const here = period || isPeriod(title)
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (title.trim() === '' || busy) return
    setBusy(true)
    const kept = await onKeep({ kind: 'cycle', action: 'create', title: title.trim(), recipient: owner, priorDays: length, durationDays: here ? stays : null, lastStart: last ?? undefined })
    if (kept) close()
    else setBusy(false)
  }
  return (
    <section ref={root} className="plane box cycle-new" aria-label={period ? '记生理期' : '添加周期事项'}>
      <h2 className="h2">{period ? '生理期' : '周期事项'}</h2>
      <form onSubmit={(event) => void submit(event)}>
        {period ? null : <Input value={title} onChange={setTitle} label="叫什么" placeholder="比如定期复查、猫驱虫" maxLength={40} autoFocus />}
        <div className="cycle-line">
          <span>{here ? '上次哪天来的' : '上次是哪天'}</span>
          <button ref={key} type="button" className="draft-choice" aria-haspopup="dialog" onClick={() => setPicking(true)}>
            {last ? sayDay(last, today, { tz: 'UTC' }) : '选一天'}
            <GlassIcon name="chev-down" size={13} />
          </button>
        </div>
        <div className="cycle-line">
          <span>一般多久一次</span>
          <Stepper label="一般多久一次" value={length} onChange={setLength} min={7} max={365} unit="天" />
        </div>
        {here ? (
          <div className="cycle-line">
            <span>每次几天</span>
            <Stepper label="每次几天" value={stays} onChange={setStays} min={1} max={30} unit="天" />
          </div>
        ) : null}
        <div className="cycle-acts">
          <GlassButton tone="bare" onClick={close}>取消</GlassButton>
          <GlassButton type="submit" busy={busy} disabled={title.trim() === ''}>保存</GlassButton>
        </div>
      </form>
      <Pop kinRef={kinRef} open={picking} anchorRef={key} align="end" onClose={() => setPicking(false)} label="上次是哪天" width={292}>
        <SmallMonth value={last ?? today} today={today} max={today} label="上次是哪天" onPick={(day) => {
          setLast(day)
          setPicking(false)
        }} />
      </Pop>
    </section>
  )
}
