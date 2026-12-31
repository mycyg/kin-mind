/* 目标模式: they go on by themselves until something is true. */
import { useState } from 'react'
import { pushToast } from '../../../store.js'
import { Area, GlassButton, Stepper } from '../../../ui/Controls.js'
import { Again, Fold, Note, Waiting } from '../../../ui/Quiet.js'
import { asWritten, goalSays, human, sayError } from '../../../words.js'
import { getGoal, updateGoal } from '../../lg-fetch.js'
import type { GoalChange, LgWork } from '../../lg-fetch.js'
import { useText } from '../TaskRail.js'
import { useRead } from './crew.js'

const RECEIPTS: Readonly<Record<NonNullable<GoalChange['action']>, string>> = { set: '目标已保存', pause: '已暂停跟踪', resume: '已继续跟踪', clear: '目标已取消' }

export function Goal({ item, refresh, open, onToggle }: { item: LgWork; refresh: () => void; open: boolean; onToggle: (open: boolean) => void }) {
  const query = useRead(() => getGoal(item.id), item.id, item.state === 'running' ? 12_000 : undefined)
  const [cleared, setCleared] = useState<string>()
  const known = query.data ? query.data.goal : item.goal
  const goal = cleared !== undefined && known?.condition === cleared ? null : known
  const resolve = useText([goal?.condition, goal?.lastReason])
  const [draft, setDraft] = useState<{ condition: string; turns: number }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const send = async (change: GoalChange) => {
    const action = change.action ?? 'set'
    setBusy(true); setError('')
    try {
      const result = await updateGoal(change)
      if (typeof result.running !== 'boolean') throw Error()
      setDraft(undefined)
      setCleared(action === 'clear' ? goal?.condition : undefined)
      query.reload(); refresh()
      const was = goal
      pushToast(action === 'clear' && was ? { message: RECEIPTS.clear, duration: 6000, action: { label: '撤销', run: () => void send({ workId: item.id, action: 'set', condition: was.condition, maxTurns: was.maxTurns }) } } : RECEIPTS[action])
    } catch (e) { setError(sayError(e, 'save')) }
    finally { setBusy(false) }
  }
  const save = () => {
    const condition = draft?.condition.trim()
    if (!condition || !draft) return
    if (condition.includes('@kin-ref:')) { setError('这里不能放私密的内容，换个说法'); return }
    void send({ workId: item.id, action: 'set', condition, maxTurns: draft.turns })
  }

  const condition = asWritten(resolve(goal?.condition)), reason = human(resolve(goal?.lastReason))
  return <Fold label="目标模式" end={goal ? goalSays(goal) : undefined} open={open} onToggle={onToggle}>
    {draft ? <form className="goal-form" onSubmit={event => { event.preventDefault(); save() }}>
      <Area label="达成条件" placeholder="输入达成条件" rows={2} maxLength={4000} autoFocus value={draft.condition} onChange={text => { setError(''); setDraft({ ...draft, condition: text }) }} />
      <div className="goal-turns"><span>最大检查次数</span><Stepper label="最大检查次数" min={1} max={99} unit="次" value={draft.turns} onChange={turns => setDraft({ ...draft, turns })} /></div>
      <div className="rare-acts"><GlassButton type="submit" busy={busy} disabled={!draft.condition.trim()}>保存目标</GlassButton><GlassButton tone="bare" disabled={busy} onClick={() => setDraft(undefined)}>取消</GlassButton></div>
    </form> : query.error && !goal ? <Again onClick={query.reload} /> : !query.data && !goal ? <Waiting lines={2} /> : goal ? <>
      <p className="goal-words">{condition || '已设置目标'}</p>
      {reason && <p className="quiet">上次检查：{reason}</p>}
      <div className="rare-acts">
        {!goal.achievedAt && <GlassButton busy={busy} onClick={() => void send({ workId: item.id, action: goal.pausedAt ? 'resume' : 'pause' })}>{goal.pausedAt ? '继续跟踪' : '暂停跟踪'}</GlassButton>}
        <GlassButton tone="bare" disabled={busy} onClick={() => setDraft({ condition: resolve(goal.condition), turns: goal.maxTurns })}>编辑</GlassButton>
        <GlassButton tone="bare" disabled={busy} onClick={() => void send({ workId: item.id, action: 'clear' })}>取消目标</GlassButton>
      </div>
    </> : <>
      <div className="rare-acts"><GlassButton onClick={() => setDraft({ condition: '', turns: 12 })}>设置目标</GlassButton></div>
    </>}
    {error && <Note tone="bad">{error}</Note>}
  </Fold>
}
