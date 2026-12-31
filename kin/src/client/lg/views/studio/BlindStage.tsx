/* The same question, answered apart: written behind frost, opened together, and then held against each other. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { copyText } from '../../../RichText.js'
import type { RichTextOptions } from '../../../RichText.js'
import { KinWordmark, BeadFace } from '../../art/index.js'
import { pushToast } from '../../store.js'
import { GlassButton } from '../../ui/Controls.js'
import type { MenuList } from '../../ui/Menu.js'
import { Note } from '../../ui/Quiet.js'
import { beside, howMany, human, inARow, known, runSays, sayError, WORDS } from '../../words.js'
import { unsealWork } from '../lg-fetch.js'
import type { LgWork, LgWorkRoomMessage as Message, SpecialistQuota, WeaveData } from '../lg-fetch.js'
import { dissolve, Softly } from './room/softly.js'
import { Answers } from './side/Answers.js'
import type { Answer, AnswersHandle, Round } from './side/Answers.js'
import { nameOf } from './side/crew.js'
import type { Profile } from './side/crew.js'
import { Weave } from './side/Weave.js'
import { tieOf, unclear } from './side/weave-words.js'
import { identity, useText, withdrawn } from './TaskRail.js'

export function opened(item: LgWork, batchId: string) {
  return !!item.unsealedBatches?.[batchId] || item.blindBatches?.some(b => b.batchId === batchId && b.sealed === false)
}

export function visibleEvent(item: LgWork, m: Message) {
  const batch = m.batchId ?? m.weave?.batchId
  return !m.retracted && m.message !== withdrawn && (!batch || opened(item, batch))
}

const people = (count: number) => howMany(count, '个人')
const noop = () => {}

/** How much stands behind the frost after a while: quick at first, then slower, never quite all of it. */
function writtenAfter(started: string | undefined, now: number): number {
  const minutes = Math.max(0, now - (Date.parse(started ?? '') || now)) / 60_000
  return .12 + .76 * (1 - Math.exp(-minutes / 5))
}

interface WaitProps { blind: NonNullable<LgWork['blind']>; item?: LgWork; profiles?: readonly Profile[]; quotas?: ReadonlyMap<string, SpecialistQuota> }

/** They are still writing. Nobody sees anything but the shadow of it. */
export function BlindWait({ blind, item, profiles = [], quotas }: WaitProps) {
  const [now, setNow] = useState(() => Date.now())
  const [tight, setTight] = useState(false)
  const says = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) setNow(Date.now()) }, 1800)
    return () => clearInterval(timer)
  }, [])
  const runs = item?.doing?.filter(run => run.state !== 'ended') ?? []
  const writing = new Set(runs.map(run => run.specialistId))
  const done = [...new Set([...item?.spokenSpecialists ?? [], ...item?.allowedSpecialists ?? []])].filter(id => !writing.has(id)).slice(0, blind.completed)
  const named = [...done, ...writing]
  const seats = [...named, ...Array.from({ length: Math.max(0, blind.total - named.length) }, (_, i) => 'somebody-' + i)].slice(0, Math.max(blind.total, 1))
  const left = blind.total - blind.completed
  const answers: Answer[] = seats.map((id, i) => {
    const run = runs.find(entry => entry.specialistId === id), busy = run ? true : i >= blind.completed
    const name = named.includes(id) ? nameOf(id, profiles) : ''
    return { key: id, id, name, text: '', writing: busy, written: busy ? writtenAfter(run?.startedAt ?? item?.started, now) : 1,
      says: run ? runSays(run, item, profiles).replace(name, '').replace(/^[\s：，]+/, '').trim() : busy ? '还在写' : '写完了' }
  })
  const names = answers.filter(answer => answer.writing && named.includes(answer.id)).map(answer => answer.name)
  return <section className="blind" aria-label="独立作答" data-tight={tight ? '' : undefined}>
    <div className="blind-head"><p role="status" ref={says}>
      {left <= 0 ? '全部作答完成' : left === blind.total ? '都在作答' : names.length === left ? beside(inARow(names), '还在作答') : `还有${people(left)}在作答`}
    </p></div>
    <Answers hold={null} answers={answers} profiles={profiles} quotas={quotas} round="writing" certain={false} onThaw={noop} onOpened={noop}
      onEarly={() => says.current?.animate?.([{ opacity: 1 }, { opacity: .35 }, { opacity: 1 }], { duration: 420 })}
      full={false} onFull={noop} tight={tight} onTight={setTight} lit={null} menuOf={() => []} />
  </section>
}

interface Props extends RichTextOptions {
  item: LgWork; batchId: string; answers: Message[]; weaves: WeaveData[]; profiles: Profile[]
  refresh: () => void; onOpenRunOutput: (runId: string) => void
  quotas?: ReadonlyMap<string, SpecialistQuota>
  /** false where the room itself shows what Kin says about it. */
  kinSays?: boolean
  /** The frost is about to go. */
  onThaw?: () => void
}

export function BlindStage(props: Props) {
  const { item, answers } = props
  if (item.blind) return <BlindWait blind={item.blind} item={item} profiles={props.profiles} quotas={props.quotas} />
  if (!answers.length) return null
  if (answers.every(answer => answer.retracted || answer.message === withdrawn)) return <p className="quiet">这一轮的回答收回了</p>
  return <OpenRound {...props} />
}

function OpenRound({ item, batchId, answers: messages, weaves, profiles, refresh, onOpenRunOutput, quotas, kinSays = true, onThaw, ...rich }: Props) {
  const isOpen = !!opened(item, batchId)
  const current = (messages[0]?.generation ?? item.generation) === (item.generation ?? 1)
  const [round, setRound] = useState<Round>(isOpen ? 'open' : 'ready')
  const [fresh, setFresh] = useState(false)
  const [error, setError] = useState('')
  const [full, setFull] = useState(false)
  const [tight, setTight] = useState(false)
  const [aimed, aim] = useState<string>()
  const [chosen, choose] = useState<string>()
  const hold = useRef<AnswersHandle>(null)
  const stage = useRef<HTMLElement>(null)
  const asking = useRef(false)

  const resolve = useText([
    ...messages.filter(m => !m.retracted).map(m => m.message),
    ...isOpen ? weaves.flatMap(w => [w.consensus, ...w.claims.flatMap(c => [c.summary, ...c.ev.map(e => e.quote)]), ...w.unresolved ?? []]) : [],
  ])
  const answers: Answer[] = messages.map(m => {
    const gone = m.retracted || resolve(m.message) === withdrawn
    return { key: String(m.seq), id: m.specialistId, name: nameOf(m.specialistId, profiles), writing: false, written: 1,
      text: gone ? '' : resolve(m.message), says: gone && isOpen ? '收回了' : m.seatOutcome && m.seatOutcome !== 'ok' ? known(m.seatOutcome, WORDS.seat) ?? '' : '' }
  })
  const certain = isOpen && answers.some(answer => answer.text !== '')

  // Opened somewhere else, or in another window: the frost goes here as well.
  useEffect(() => { if (isOpen) setRound(was => was === 'ready' ? 'thawing' : was) }, [isOpen])

  const thaw = async () => {
    if (round !== 'ready' || !current || asking.current) return
    asking.current = true
    setError('')
    setRound('thawing')
    onThaw?.()
    hold.current?.sight()
    try {
      const result = await unsealWork({ ...identity(item), batchId })
      if (!result.ok || result.batchId !== batchId || !result.unsealedAt) throw Error()
    } catch (e) {
      setError(sayError(e, 'act'))
      setRound('ready')
    } finally { asking.current = false; refresh() }
  }
  const onOpened = useCallback(() => { setFresh(true); setRound('open') }, [])
  useEffect(() => { if (round === 'open' && fresh) hold.current?.sight(stage.current) }, [round, fresh])

  /* What they agree on */
  const seats = [...new Set([...messages.map(m => m.specialistId), ...weaves.flatMap(w => w.claims.flatMap(c => c.seats))])]
  const claims = weaves.flatMap((w, i) => w.claims.map(claim => ({ claim, tie: tieOf(claim, i, seats, profiles, resolve) })))
  const lit = aimed ?? chosen
  const touched = claims.find(({ tie }) => tie.key === lit)?.claim
  const words = touched ? messages.map(m => touched.ev.filter(e => e.seatSeq === m.seq && e.runId === m.runId && e.specialistId === m.specialistId).map(e => resolve(e.quote)).filter(Boolean)) : null
  /** Where only one answer is in front, it is one that holds the words of the knot. */
  const turnToWordsOf = (key: string | undefined) => {
    const claim = claims.find(({ tie }) => tie.key === key)?.claim
    if (claim && (tight || full)) hold.current?.turnTo(messages.flatMap((m, i) => claim.ev.some(e => e.seatSeq === m.seq) ? [i] : []))
  }
  const point = (key: string | undefined) => { aim(key); turnToWordsOf(key) }
  const pick = (key: string | undefined, knot: HTMLElement) => {
    choose(key)
    turnToWordsOf(key)
    if (key) requestAnimationFrame(() => hold.current?.sight(knot))
  }

  const menuOf = (index: number): MenuList => {
    const message = messages[index], answer = answers[index]
    if (!message || !answer?.text) return []
    return [
      { label: full ? (tight ? '收起' : '并排对比') : '查看全文', icon: full ? 'apart' : 'tall', run: () => { hold.current?.turnTo([index]); setFull(!full) } },
      { label: '复制', icon: 'copy', run: () => { void copyText(answer.text).then(ok => pushToast(ok ? '已复制' : { message: '复制失败，请重试', tone: 'bad' })) } },
      current && !!message.runId && (!message.seatOutcome || message.seatOutcome === 'ok') && { label: '查看全部原文', icon: 'file', run: () => onOpenRunOutput(message.runId) },
    ]
  }

  const count = answers.length, name = answers[0]!.name
  const says = error || (round === 'open' || round === 'thawing' && certain ? (count > 1 ? '同一个问题，独立作答' : beside(name, '一个人答的'))
    : !current ? '那一轮的回答没有揭开' : count > 1 ? `${people(count)}已完成独立作答` : beside(name, '写完了'))
  const line = useRef<HTMLSpanElement>(null), said = useRef(says)
  useLayoutEffect(() => {
    if (line.current && said.current !== says) dissolve(line.current, '', said.current)
    said.current = says
  }, [says])
  const consensus = kinSays ? weaves.map(w => human(resolve(w.consensus))).filter(Boolean) : []
  return <section className="blind" ref={stage} aria-label="独立作答" data-tight={tight ? '' : undefined}>
    <div className="blind-head">
      {error ? <Note tone="bad">{says}</Note> : <p role="status"><span ref={line}>{says}</span></p>}
      <div className="blind-acts">
        {round === 'ready' && current ? <Softly><GlassButton className="lens-btn" onClick={() => void thaw()}>揭晓结果</GlassButton></Softly>
          : round === 'open' && full && !tight ? <GlassButton icon="apart" onClick={() => setFull(false)}>并排对比</GlassButton> : null}
      </div>
    </div>
    <Answers hold={hold} answers={answers} profiles={profiles} quotas={quotas} round={round} certain={certain} onThaw={() => void thaw()} onOpened={onOpened} onEarly={noop}
      full={full} onFull={setFull} tight={tight} onTight={setTight} lit={words} menuOf={menuOf} {...rich} />
    {round === 'open' && claims.length > 0 && <Weave seats={seats} names={seats.map(id => nameOf(id, profiles))} profiles={profiles} ties={claims.map(({ tie }) => tie)} fresh={fresh}
      unclear={unclear(weaves.flatMap(w => w.unresolved ?? []).map(resolve))} lit={lit} chosen={chosen} onAim={point} onChoose={pick} />}
    {round === 'open' && consensus.map(text => <div className="weave-said" key={text}><BeadFace /><p><b><KinWordmark /></b>{text}</p></div>)}
  </section>
}
