/* What she would put away and join tonight, as it is and as it will be. It can be done now, and what was put away can come back. */
import { useRef, useState } from 'react'
import { pushToast, useStore } from '../../../store.js'
import { GlassButton } from '../../../ui/Controls.js'
import { E, isReducedMotion, leave } from '../../../ui/motion.js'
import { Again, Fold, Waiting } from '../../../ui/Quiet.js'
import { howMany, known, nightSays, sayDay, sayError, WORDS } from '../../../words.js'
import { operationWords, useKinOperation, sleepArchive, lastSleep, previewMemorySleep, restoreMemorySleep, runMemorySleep } from '../../lg-fetch.js'
import type { MemorySleepRun, MemorySleepPreview, SleepArchiveEntry } from '../../lg-fetch.js'
import { awayStore, nowAway, nowBack } from './away.js'
import type { PutAway } from './away.js'
import { glow, useCascade } from './moves.js'
import { sorry } from './room.js'
import { plain } from './say.js'
import { useLive } from './useLive.js'
import { useSecrets } from './useSecrets.js'
import type { Secrets } from './useSecrets.js'

const SHOWN = 3
const wait = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

interface Change { readonly key: string; readonly before: readonly string[]; readonly after?: string; readonly why?: string }

function changesOf(plan: MemorySleepPreview): Change[] {
  const byId = new Map(plan.archive_proposed.map((entry) => [entry.original_id, entry]))
  const joined = new Set(plan.synthesis_proposed.flatMap((made) => made.member_ids))
  const alone = (entry: SleepArchiveEntry): Change => ({ key: entry.original_id, before: [entry.content], why: known(entry.reason, WORDS.sleep) })
  return [
    ...plan.synthesis_proposed.map((made, index): Change => {
      const before = made.member_ids.map((id) => byId.get(id)?.content).filter((text): text is string => Boolean(text))
      return { key: `join${index}`, before, after: made.content, why: before.length || !made.member_ids.length ? undefined : `${howMany(made.member_ids.length, '条')}合成一条` }
    }),
    ...plan.archive_proposed.filter((entry) => !joined.has(entry.original_id)).map(alone),
  ]
}

/** One can watch it: what is alike slides together, what is out of date fades. */
async function carryOut(root: HTMLElement | null): Promise<void> {
  if (!root || isReducedMotion()) return
  const rows = [...root.querySelectorAll<HTMLElement>('.mem-change')]
  await Promise.all(rows.map(async (row, index) => {
    await wait(Math.min(index, 10) * 120)
    const after = row.querySelector<HTMLElement>('.mem-after')
    const to = after?.offsetTop
    await Promise.all([...row.querySelectorAll<HTMLElement>('.mem-before, small')].map((line) => line.animate(
      to === undefined ? [{ opacity: 1, filter: 'none' }, { opacity: 0, filter: 'blur(7px)' }] : [{ opacity: 1, transform: 'none' }, { opacity: 0.7, offset: 0.7 }, { opacity: 0, transform: `translateY(${to - line.offsetTop}px)` }],
      { duration: 460, easing: 'cubic-bezier(.5,0,.3,1)', fill: 'forwards' },
    ).finished.catch(() => undefined)))
    if (after) { glow(after); await wait(260) }
  }))
}

export function Night({ onChanged }: { readonly onChanged: () => void }) {
  const live = useLive('night', previewMemorySleep)
  const local = useStore(awayStore, (state) => state.items)
  const [pages, setPages] = useState(1)
  const [archiveId, setArchiveId] = useState('')
  const archive = useLive('sleep-archive-' + pages, async () => {
    const first = await sleepArchive()
    for (let n = 1; n < pages && first.items.length < first.total; n++) {
      const page = await sleepArchive(first.items.length)
      first.items.push(...page.items)
    }
    return first
  })
  const last = useLive('sleep-last', lastSleep)
  const run = last.data?.run
  const away: readonly PutAway[] = archive.data ? archive.data.items.filter(entry => entry.restorable !== false)
    .map(entry => ({ id: entry.archive_id, at: Date.parse(entry.archived_at), content: entry.content })) : local
  const [working, setBusy] = useState(false)
  const [done, setDone] = useState('')
  const box = useRef<HTMLElement>(null)
  useCascade(box, '.mem-away > li', 'away')
  const [tail, setTail] = useState<{ first: MemorySleepPreview; plan: MemorySleepPreview; nextOffset: number }>()
  const [shown, setShown] = useState(SHOWN + 20)
  const [loading, setLoading] = useState(false)
  const plan = live.data && tail?.first === live.data ? tail.plan : live.data
  const more = async () => {
    if (loading || !plan || !live.data) return
    setLoading(true)
    try {
      if (shown + 20 > changes.length && plan.has_more) {
        const offset = tail?.first === live.data ? tail.nextOffset : plan.archive_proposed.length
        const next = await previewMemorySleep(offset)
        const rows = new Map(plan.archive_proposed.map(row => [row.original_id, row]))
        for (const row of next.archive_proposed) rows.set(row.original_id, row)
        setTail({ first: live.data, nextOffset: offset + next.archive_proposed.length, plan: { ...plan, archive_total: next.archive_total ?? plan.archive_total,
          has_more: next.has_more && next.archive_proposed.length > 0,
          archive_proposed: [...rows.values()] } })
      }
      setShown(n => n + 20)
    } catch (error) { sorry(error, 'read') } finally { setLoading(false) }
  }
  const changes = plan ? changesOf(plan) : []
  const total = plan?.archive_total ?? changes.length
  const secrets = useSecrets([...changes.flatMap((change) => [...change.before, change.after]), ...away.map((item) => item.content)])
  const today = away.filter((item) => item.content !== undefined)
  const earlier = [...new Set(away.filter((item) => item.content === undefined).map((item) => sayDay(item.at)))].map((day) => [day, away.filter((item) => item.content === undefined && sayDay(item.at) === day)] as const)

  const finish = async (result: MemorySleepRun) => {
    if (result?.archive_proposed) nowAway(result)
    setDone(nightSays(result))
    await Promise.all([live.reload(), archive.reload(), last.reload()])
    onChanged()
  }
  const progress = useKinOperation<MemorySleepRun>('memory/sleep/run', finish, error => sorry(error, 'act'))
  const busy = working || !!progress
  const tidy = async (): Promise<void> => {
    setBusy(true)
    try {
      const [result] = await Promise.all([runMemorySleep(), carryOut(box.current)])
      await finish(result)
    } catch (error) {
      for (const line of box.current?.querySelectorAll('.mem-before, .mem-change small') ?? []) line.getAnimations().forEach((animation) => animation.cancel())
      sorry(error, 'act')
    } finally { setBusy(false) }
  }
  const takeBack = async (items: readonly PutAway[], row: HTMLElement | null): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      const results = await Promise.allSettled(items.map(({ id }) => restoreMemorySleep(id)))
      const restored = results.flatMap((answer, index) => answer.status === 'fulfilled' && answer.value.restored ? [items[index]!.id] : [])
      if (restored.length === items.length && row) await leave(row, { to: 'above', distance: 18, scale: 1 })
      nowBack(restored)
      if (restored.includes(archiveId.trim())) setArchiveId('')
      const missing = items.length - restored.length
      if (missing) pushToast({ message: `还有${missing}条未恢复`, tone: 'warn' })
      else pushToast({ message: '已恢复', tone: 'ok' })
      await Promise.all([live.reload(), archive.reload()])
      if (restored.length) onChanged()
    } finally { setBusy(false) }
  }
  const words = operationWords(progress) || (done && !changes.length ? `${done}。` : plan ? `今晚${nightSays(plan)}。` : '她在整理记忆')
  return (
    <section ref={box} className="plane mem-box" aria-labelledby="mem-night-name">
      <h2 className="h2" id="mem-night-name">记忆整理</h2>
      {plan || progress ? <p className="mem-under" role="status">{words}</p> : live.error !== undefined ? <Again onClick={() => void live.reload()} text={sayError(live.error, 'read')} /> : <Waiting lines={1} />}
      {changes.length ? (
        <>
          <ul className="mem-changes">{changes.slice(0, SHOWN).map((change) => <ChangeRow key={change.key} change={change} secrets={secrets} />)}</ul>
          {total > SHOWN || changes.length > SHOWN ? (
            <Fold label={`还有${howMany(Math.max(total, changes.length) - SHOWN, '处')}`} className="mem-fold">
              <ul className="mem-changes">{changes.slice(SHOWN, shown).map((change) => <ChangeRow key={change.key} change={change} secrets={secrets} />)}</ul>
              {(shown < changes.length || plan?.has_more) && <GlassButton busy={loading} onClick={more}>加载更多</GlassButton>}
            </Fold>
          ) : null}
          <GlassButton busy={busy} onClick={() => void tidy()}>立刻整理</GlassButton>
        </>
      ) : null}
      <Fold label="整理记录" className="mem-fold">
        {run && (run.archived > 0 || run.synthesized > 0) && <p>{sayDay(run.started_at)}{nightSays(run)}。</p>}
        {(last.error || archive.error) ? <Again onClick={() => { void archive.reload(); void last.reload() }} /> : null}
        <input className="input" aria-label="归档编号" placeholder="归档编号" value={archiveId} onChange={event => setArchiveId(event.target.value)} />
        <GlassButton disabled={!archiveId.trim() || busy} onClick={() => void takeBack([{ id: archiveId.trim(), at: Date.now() }], null)}>按编号恢复</GlassButton>
      </Fold>
      {archive.data && archive.data.items.length < archive.data.total && <GlassButton tone="bare" onClick={() => setPages(value => value + 1)}>加载更多</GlassButton>}
      {away.length ? (
        <Fold key={today.length ? 'now' : 'before'} label='已归档' className="mem-fold" defaultOpen={!!done}>
          <ul className="mem-away">
            {today.map((item) => (
              <li key={item.id} data-key={item.id}>
                <span>{plain(item.content ?? '', secrets.show)}</span>
                <GlassButton tone="bare" disabled={busy} onClick={(event) => void takeBack([item], event.currentTarget.closest('li'))}>恢复</GlassButton>
              </li>
            ))}
            {earlier.map(([day, items]) => (
              <li key={day} data-key={day}>
                <span>{day}归档{howMany(items.length, '条')}</span>
                <GlassButton tone="bare" disabled={busy} onClick={(event) => void takeBack(items, event.currentTarget.closest('li'))}>恢复</GlassButton>
              </li>
            ))}
          </ul>
        </Fold>
      ) : null}
    </section>
  )
}

function ChangeRow({ change, secrets }: { readonly change: Change; readonly secrets: Secrets }) {
  const [expanded, expand] = useState(false)
  const style = expanded ? undefined : { display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical' as const, overflow: 'hidden' }
  return (
    <li className="mem-change" data-joins={change.after === undefined ? undefined : ''}>
      {change.before.map((text, index) => <p key={index} style={style} className="mem-before">{plain(text, secrets.show)}</p>)}
      {change.after === undefined ? null : <p style={style} className="mem-after">{plain(change.after, secrets.show)}</p>}
      {[...change.before, change.after].some(text => text && text.length > 60) &&
        <button type="button" className="link" aria-expanded={expanded} onClick={() => expand(!expanded)}>{expanded ? '收起' : '展开'}</button>}
      {change.why ? <small>{change.why}</small> : null}
    </li>
  )
}
