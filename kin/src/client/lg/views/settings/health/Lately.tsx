/* Looking back: how quickly she answered, how the last two weeks were, and the way things went through her. */
import { useRef, useState } from 'react'
import { copyText } from '../../../../RichText.js'
import { pushToast } from '../../../store.js'
import { GlassButton } from '../../../ui/Controls.js'
import { asWritten, beside, healthDaySays, howMany, human, known, paceWord, sayDay, sayRange, sayWhen, traceSays, WORDS } from '../../../words.js'
import { exportRearview, getRearview, type HealthData, type RearviewData, type RearviewEntry } from '../../lg-fetch.js'
import { Row, useRead, type SectionProps } from '../kit.js'
import { useDoing } from '../work/doing.js'
import { Deep, Reading, Spot } from '../work/parts.js'

type Reply = HealthData['replies'][number]
const DAY = 86_400_000
const STEPS = ['gathered', 'waited', 'recall', 'firstWord', 'sent'] as const

/** One quiet line: how it usually goes. */
export function Pace({ replies }: { replies: readonly Reply[] }) {
  const word = paceWord([...replies].map(({ total }) => total).sort((a, b) => a - b)[replies.length >> 1])
  return word ? <p className="pace-line">近期回复{word}。</p> : null
}

export function Lately({ health }: { health: HealthData } & Pick<SectionProps, 'paneRef'>) {
  return <>
    <Fortnight health={health}/>
    <WayBack health={health}/>
    {health.replies.length > 0 && <Deep id="latency" label="回复耗时" end={paceWord(health.replies[0]?.total)}>
      <ul className="replies-of">{health.replies.map((reply) => <Answer key={reply.at + reply.key} reply={reply}/>)}</ul>
    </Deep>}
  </>
}

/** What she did between hearing and speaking: how long each part took, against the others. */
function Answer({ reply }: { reply: Reply }) {
  const steps = STEPS.flatMap((step) => reply[step] ? [{ step, word: WORDS.pace[step], share: reply[step]! / Math.max(1, reply.total) }] : [])
  const longest = [...steps].sort((a, b) => b.share - a.share)[0]
  const place = known(reply.key.split(':')[0], WORDS.transport)
  return <li>
    <div><b>{sayWhen(reply.at)}</b><small>{[place && (place === WORDS.transport.app ? '应用内' : beside('在', place)), paceWord(reply.total), longest && `耗时最长的环节为${longest.word}`].filter(Boolean).join('，')}</small></div>
    <span className="answer-steps" role="img" aria-label={steps.map(({ word }) => word).join('，')}>{steps.map(({ step, word, share }) => <i key={step} data-step={step} title={word} style={{ flexGrow: share }}/>)}</span>
  </li>
}

function Fortnight({ health }: { health: HealthData }) {
  const days = [...health.days].slice(0, 14).sort((a, b) => a.at.localeCompare(b.at))
  const [at, look] = useState<number | null>(null)
  const chosen = at === null ? null : days[at]
  const troubled = days.filter(({ ok }) => !ok)
  const says = chosen ? `${sayDay(chosen.at)}，${healthDaySays(chosen)}` : days.length === 0 ? '暂无记录' : troubled.length === 0 ? '运行正常' : `${howMany(troubled.length, '天')}出现异常`
  return <Spot id="history" title="近两周状态">
    <div className="fortnight">
      {days.length > 0 && <div className="days-lights" role="group" aria-label="近两周每日状态" onPointerLeave={() => look(null)}>
        {days.map((day, i) => <button key={day.at} type="button" aria-label={`${sayDay(day.at)}，${healthDaySays(day)}`} data-s={day.ok ? 'ok' : 'warn'} aria-pressed={i === at} onPointerEnter={() => look(i)} onFocus={() => look(i)} onBlur={() => look(null)} onClick={() => look(i)}/>)}
      </div>}
      <p aria-live="polite">{says}</p>
    </div>
    {health.resolved.length > 0 && <ul className="mended">{health.resolved.map((one) => <li key={one.title + one.until}><p>{human(one.title)}</p><small>{sayRange(one.since, one.until)}，已恢复</small></li>)}</ul>}
    {(health.worker?.ends.length ?? 0) > 0 && <p className="quiet-line">记忆进程重启{howMany(health.worker!.ends.length, '次')}，上次是{sayWhen(health.worker!.ends[0]?.at)}。</p>}
  </Spot>
}

/** The newest thirty, or the whole of the last day where those do not reach that far. */
async function readWay(): Promise<RearviewData> {
  const way = await getRearview()
  const oldest = way.recent.at(-1)
  if (!oldest || way.stats.total <= way.recent.length || Date.parse(oldest.at) < Date.now() - DAY) return way
  try {
    const { snapshot } = await exportRearview()
    const lines = snapshot.split('\n').map((line) => line.split('  ')).filter((parts) => parts.length >= 4 && !Number.isNaN(Date.parse(parts[0]!)))
      .map(([at, id, chain, receipt]) => ({ at, id, chain, receipt, local: {} }) as RearviewEntry)
    return lines.length > way.recent.length ? { ...way, recent: lines } : way
  } catch {
    return way
  }
}

function WayBack({ health }: { health: HealthData }) {
  const read = useRead(readWay, 30_000)
  const { doing, run } = useDoing()
  const way = read.data ?? health.rearview
  const link = useRef<HTMLAnchorElement>(null)
  const take = () => run('take', async () => {
    const { snapshot } = await exportRearview()
    if (!snapshot) return void pushToast('暂无快照')
    if (await copyText(snapshot)) return void pushToast({ message: '已复制快照，不含姓名和原文', tone: 'ok' })
    const url = URL.createObjectURL(new Blob([snapshot], { type: 'text/plain;charset=utf-8' }))
    if (link.current) { link.current.href = url; link.current.click() }
    setTimeout(() => URL.revokeObjectURL(url), 1_000)
    pushToast({ message: '已下载快照，不含姓名和原文', tone: 'ok' })
  })
  const recent = (way?.recent ?? []).filter(({ at }) => Date.parse(at) >= Date.now() - DAY)
  const { ok = 0, unknown = 0, fail = 0 } = way?.stats ?? {}
  return <Spot id="rearview" title="运行记录">
    <Row label="执行统计" hint={[ok > 0 && beside('成功', howMany(ok, '件')), unknown > 0 && beside(howMany(unknown, '件'), '结果未知'), fail > 0 && beside(howMany(fail, '件'), '失败')].filter(Boolean).join('，')}>
      <GlassButton busy={doing === 'take'} onClick={() => void take()}>复制快照</GlassButton>
      <a ref={link} hidden download="Kin 走过的路.txt">下载</a>
    </Row>
    <Deep label="近 24 小时" end={recent.length > 0 ? howMany(recent.length, '件') : undefined}>
      <Reading read={{ data: way, error: read.error, reload: read.reload }}>{() => recent.length === 0 ? <p className="quiet-line">暂无记录</p> : <ol className="trail">{recent.map((entry) => <li key={entry.id}>
        <small>{sayWhen(entry.at)}</small><p>{traceSays(entry.chain) || asWritten('未命名操作')}</p>{entry.receipt !== '✓' && <span className="state" data-s={entry.receipt === '!' ? 'bad' : 'warn'}>{known(entry.receipt, WORDS.receipt)}</span>}
      </li>)}</ol>}</Reading>
    </Deep>
  </Spot>
}
