/* What the night does with her memories. One sees what would happen before it does. */
import { useRef, useState } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton } from '../../../ui/Controls.js'
import { More as Dots } from '../../../ui/Menu.js'
import { Note } from '../../../ui/Quiet.js'
import { howMany, known, nightSays, WORDS } from '../../../words.js'
import { getEmbedStatus, invalidateApi, previewMemorySleep, restoreMemorySleep, runMemorySleep, useSensitiveRefs, type MemorySleepPreview } from '../../lg-fetch.js'
import { useRead, type SectionProps } from '../kit.js'
import { nowAway, nowBack } from '../../almanac/memory/away.js'
import { useDoing } from '../work/doing.js'
import { Turning } from '../work/parts.js'

export function Night({ onNavigate }: Pick<SectionProps, 'onNavigate'>) {
  const index = useRead(getEmbedStatus)
  const { doing, run } = useDoing()
  const [plan, setPlan] = useState<MemorySleepPreview | null>(null)
  const [told, tell] = useState('')
  const shown = useRef<MemorySleepPreview | null>(null)
  if (plan) shown.current = plan
  const { resolve } = useSensitiveRefs(shown.current ? [...shown.current.archive_proposed, ...shown.current.synthesis_proposed].map(({ content }) => content) : [])
  const look = () => run('look', async () => {
    const next = await previewMemorySleep()
    const idle = next.archive_proposed.length + next.synthesis_proposed.length === 0
    setPlan(idle ? null : next)
    tell(idle ? '暂无待整理记忆' : '')
  }, 'read')
  const back = (ids: readonly string[]) => run('back', async () => { for (const id of ids) await restoreMemorySleep(id); nowBack(ids); tell(''); pushToast('已恢复') })
  const go = () => run('go', async () => {
    const done = await runMemorySleep()
    invalidateApi('api/kin/memor')
    setPlan(null)
    tell(nightSays(done))
    nowAway(done)
    const ids = done.archive_proposed.map((entry) => entry.archive_id)
    pushToast({ message: nightSays(done), tone: 'ok', action: ids.length ? { label: '恢复', run: () => void back(ids) } : undefined })
    await index.reload()
  })
  const list = shown.current
  return <div className="spot" data-id="sleep"><div className="ctl tidying">
    <div className="ctl-text"><span>记忆整理</span><Turning text={plan ? nightSays(plan) : told} live={!!plan || !!told}/></div>
    <div className="ctl-in">
      {plan ? <><GlassButton busy={doing === 'go'} onClick={() => void go()}>确认整理</GlassButton><GlassButton tone="bare" onClick={() => setPlan(null)}>取消</GlassButton></>
        : <GlassButton busy={doing === 'look'} onClick={() => void look()}>立刻整理</GlassButton>}
      <Dots label="记忆整理" items={[{ label: '查看记忆', run: () => onNavigate('almanac', { almanacTab: 'memories' }) }]}/>
    </div>
    {index.data?.degraded && <Note tone="info">{index.data.missing_vectors > 0 ? `还有${howMany(index.data.missing_vectors, '条')}记忆缺少向量索引，检索结果可能不完整` : WORDS.recall.lexical_fallback}</Note>}
    <div className="fold" data-open={plan ? '' : undefined}><div>{list && <ul className="tidying-plan">
      {list.archive_proposed.map((entry) => <li key={entry.original_id}><small>{known(entry.reason, WORDS.sleep) ?? '归档'}</small><p>{resolve(entry.content)}</p></li>)}
      {list.synthesis_proposed.map((entry) => <li key={entry.member_ids.join()}><small>合并</small><p>{resolve(entry.content)}</p></li>)}
    </ul>}</div></div>
  </div></div>
}
