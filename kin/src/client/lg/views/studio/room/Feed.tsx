/* The talk about a task: what each of them answered alone, where they meet, and then everybody with everybody. Whoever is at work now is writing at the end of it. */
import { KinWordmark } from '../../../art/index.js'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent, ReactNode } from 'react'
import { copyText, RichText } from '../../../../RichText.js'
import type { RichTextOptions } from '../../../../RichText.js'
import { activeWorkersOf } from '../../../../steward/work-helpers.js'
import type { LgWork, LgWorkRoomMessage as Message, WorkFile } from '../../lg-fetch.js'
import { cancelWorkRun, workFileUrl } from '../../lg-fetch.js'
import { pushToast } from '../../../store.js'
import { Fence } from '../../../ui/Fence.js'
import { GlassIcon } from '../../../ui/Controls.js'
import { useHeld } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { Again, Empty, Waiting } from '../../../ui/Quiet.js'
import { beside, gateSays, helperName, needsYou, plainly, runSays, sayDay, sayError, taskSays, taskTone } from '../../../words.js'
import type { Profiles } from '../../../words.js'
import { BlindStage, visibleEvent } from '../BlindStage.js'
import type { Orchestration } from '../LaunchComposer.js'
import type { Drafts, Echo } from './drafts.js'
import { FaceOf, isKin } from './faces.js'
import { AtWork, Board, countIn, Decided, Decision, Did, Own, Said, Tally, Tile } from './lines.js'
import { useArrival } from './softly.js'
import { addressOf, filesByMessage, goesOn, speakerOf, tell } from './story.js'
import { concealed, identity, keepTogether, letGo, useSpoken, withdrawn } from './text.js'
import { isAwaited } from './transcript.js'
import type { Transcript } from './transcript.js'
import type { Follow } from './useFollow.js'
import { useWriting } from './useWriting.js'

const NO_FILES: readonly WorkFile[] = []

/** The whole of what a run gave out can be read, not only what was said of it here. */
export function canReadOutput(item: LgWork, message: Message, resolve: (text?: string) => string) {
  return !concealed(item) && visibleEvent(item, message) && resolve(message.message) !== withdrawn && message.generation === (item.generation ?? 1)
    && !!message.runId && !message.approval && !message.weave && message.kind === 'speech' && (!message.seatOutcome || message.seatOutcome === 'ok')
    && !['owner', 'kin', 'master', 'kin-approver'].includes(message.specialistId)
}

/** A file named in what somebody says opens when it is one of this task's. */
export function fileOpener(item: Pick<LgWork, 'files'>, open: (path: string) => void) {
  return (path: string, label: string) => {
    const plain = path.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '').replaceAll('\\', '/')
    const files = item.files ?? []
    const named = files.filter((file) => file.name === label || file.name === plain || plain.endsWith('/' + file.name))
    const found = files.find((file) => file.path === plain) ?? files.filter((file) => plain.endsWith('/' + file.path))
      .sort((a, b) => b.path.length - a.path.length)[0] ?? (named.length === 1 ? named[0] : undefined)
    return found ? () => open(found.path) : undefined
  }
}

interface FeedProps {
  item: LgWork
  history: Transcript
  orchestration: Orchestration
  drafts: Drafts
  follow: Follow
  /** What waits for a word stands below and speaks for itself. */
  asking: ReadonlySet<string>
  refresh: () => void
  onOpenFile: (path: string) => void
  onOpenRunOutput: (runId: string) => void
  address: (id: string | undefined, words?: string, why?: boolean) => void
  again: (echo: Echo) => void
}

const copyClean = (event: ClipboardEvent<HTMLElement>) => {
  const text = String(getSelection()), plain = letGo(text)
  if (plain === text) return
  event.preventDefault()
  event.clipboardData.setData('text/plain', plain)
}

const nameless = (says: string, name: string) => says.startsWith(name) ? says.slice(name.length).trim() : says

/** Drawn inside its fence, so that one odd line does not take the whole talk with it. */
const Line = ({ draw }: { readonly draw: () => ReactNode }) => <>{draw()}</>

export function Feed(props: FeedProps) {
  const { item, history, orchestration, drafts, follow, asking, refresh, address, again } = props
  const { messages, ready, more, loading, error } = history
  const { profiles, quotas } = orchestration
  const live = useRef(props)
  useEffect(() => { live.current = props })
  const openFile = useCallback((path: string) => live.current.onOpenFile(path), [])

  const talk = useSpoken(useMemo(() => messages.filter((message) => !message.batchId), [messages]))
  const spoken = useMemo(() => {
    const bySeq = new Map(talk.map((message) => [message.seq, message]))
    return messages.flatMap((message) => {
      const said = bySeq.get(message.seq) ?? message
      // what she makes of sealed answers would give them away
      return message.weave && !message.retracted && message.message !== withdrawn && !visibleEvent(item, message) ? [] : [said]
    })
  }, [messages, talk, item.blindBatches, item.unsealedBatches])

  const filesKey = JSON.stringify(item.files?.map(({ name, path }) => [name, path]))
  const files = useMemo(() => filesByMessage(item, spoken), [filesKey, spoken])
  const rich = useMemo((): RichTextOptions => ({
    mentions: new Map([['kin', 'Kin'], ['master', 'Kin'], ['claude', 'Claude Code'], ['claude code', 'Claude Code'], ['agy', 'Antigravity'], ['antigravity', 'Antigravity'], ['大家', '大家'],
      ...profiles.flatMap(({ id }) => [[id.toLowerCase(), helperName(id, profiles)], [helperName(id, profiles).toLowerCase(), helperName(id, profiles)]] as [string, string][])]),
    openFile: fileOpener({ files: item.files }, openFile),
  }), [profiles, filesKey, openFile])

  const workers = activeWorkersOf(item)
  const atWork = workers.map((worker) => worker.runId).join()
  const echoes = drafts.echoesOf(item.id)
  const parts = useMemo(() => tell(spoken, echoes, new Set(atWork.split(','))), [spoken, echoes, atWork])
  const bySeq = useMemo(() => new Map(spoken.map((message) => [message.seq, message])), [spoken])

  const jump = useCallback((seq: number) => {
    const line = follow.inner.current?.querySelector<HTMLElement>(`[data-seq="${seq}"]`), node = follow.scroll.current
    if (!line || !node) return
    follow.stay()
    follow.rollTo(node.scrollTop + line.getBoundingClientRect().top - node.getBoundingClientRect().top - 40)
    line.focus({ preventScroll: true })
    line.animate?.([{ filter: 'brightness(1.5)' }, { filter: 'none' }], { duration: 900, delay: 220, easing: 'ease-out' })
  }, [follow.inner, follow.scroll, follow.stay, follow.rollTo])

  const [reference, seek] = useState<number>()
  useEffect(() => {
    if (reference == null || loading) return
    if (bySeq.has(reference)) jump(reference)
    else if (more && !error && reference < (messages[0]?.seq ?? 0)) {
      history.earlier()
      return
    }
    seek(undefined)
  }, [reference, loading, bySeq, jump, more, error, history, messages])

  const copy = async (text: string) => { pushToast(await copyText(text) ? '已复制' : { message: '复制失败，请重试', tone: 'warn' }) }
  const menuOf = useCallback((message: Message): MenuList => {
    const now = live.current, name = helperName(message.specialistId, now.orchestration.profiles), text = message.message
    return speakerOf(message) === 'you' ? [
      { label: '重新编辑', icon: 'pencil', run: () => now.address(message.target, text) },
      { label: '复制', icon: 'copy', run: () => void copy(text) },
    ] : [
      { label: beside('回复', name), icon: 'reply', run: () => now.address(isKin(message.specialistId) ? undefined : message.specialistId) },
      { label: '复制', icon: 'copy', run: () => void copy(text) },
      canReadOutput(now.item, message, (said = '') => said) && { label: '查看原文', icon: 'file', run: () => now.onOpenRunOutput(message.runId) },
    ]
  }, [])
  useHeld(follow.inner, '.msg:not(.worker) .says, .said, .tile, .worker', (thing) => {
    const run = activeWorkersOf(live.current.item).find((worker) => worker.specialistId === thing.dataset.helper)
    if (run) return haltMenu(run.runId, helperName(run.specialistId, live.current.orchestration.profiles))
    const path = thing.dataset.path, file = live.current.item.files?.find((one) => one.path === path)
    if (file) {
      return [
        { label: '打开', icon: 'file', run: () => openFile(file.path) },
        { label: '下载', icon: 'keep', run: () => { Object.assign(document.createElement('a'), { href: workFileUrl(live.current.item.id, file.path), download: file.name }).click() } },
      ]
    }
    const message = bySeq.get(Number(thing.closest<HTMLElement>('[data-seq]')?.dataset.seq))
    return message ? menuOf(message) : []
  }, (thing) => thing.dataset.helper ? helperName(thing.dataset.helper, profiles) : thing.dataset.path ?? '这句话', { width: 236 })

  const haltMenu = (runId: string, name: string): MenuList => [{ label: '停止当前任务', icon: 'pause', danger: true, run: () => void halt(runId, name) }]
  const halt = async (runId: string, name: string) => {
    try {
      const receipt = await cancelWorkRun({ ...identity(item), runId })
      if (receipt.cancelled !== true || receipt.runId !== runId) throw Error()
      pushToast(beside(name, '已停止当前任务'))
    } catch (failed) { pushToast({ message: sayError(failed, 'act'), tone: 'warn' }) }
    finally { refresh() }
  }

  // what she makes of the answers is told here, right after them, and need not stand there as well
  const staged = { quotas, kinSays: false }
  const drawn: ReactNode[] = []
  let day = sayDay(Date.now()), before: (typeof parts)[number] | undefined
  for (const part of parts) {
    const now = sayDay(part.at)
    if (now && now !== day) drawn.push(<p className="day" key={'day-' + part.key}>{now}</p>)
    const goes = now === day && !!before && goesOn(before, part)
    drawn.push(<Fence key={part.key} says={null} of={part}><Line draw={() => lineOf(part, goes)} /></Fence>)
    if (now) day = now
    before = part
  }

  function lineOf(part: (typeof parts)[number], more: boolean): ReactNode {
    switch (part.kind) {
      case 'apart': {
        const [first] = part.answers
        return <div className="apart" data-key={part.key} data-quiet="" onClick={follow.stay}>
          <BlindStage item={item} batchId={part.batch} answers={part.answers} profiles={profiles} refresh={refresh} onThaw={follow.stay} onOpenRunOutput={props.onOpenRunOutput} {...rich} {...staged}
            weaves={messages.flatMap((message) => message.generation === first?.generation && message.weave?.batchId === part.batch && !message.retracted && message.message !== withdrawn ? [message.weave] : [])} />
        </div>
      }
      case 'did': return <Did id={part.key} steps={part.steps} profiles={profiles} />
      case 'decision': {
        const { echo, message } = part
        return <Decided id={part.key} message={message} says={echo?.text} profiles={profiles} action={sayWhy(echo)} />
      }
      case 'echo': {
        const { echo } = part
        if (echo.kind === 'decision') return <Decided id={echo.key} ok={!!echo.ok} says={echo.text} profiles={profiles} action={sayWhy(echo)} />
        return <Own id={echo.key} goesOn={more} target={echo.target} at={part.at} text={keepTogether(echo.text)} profiles={profiles} rich={rich} lost={echo.state === 'lost' ? echo.error || '发送失败' : undefined}
          again={() => again(echo)} back={() => { drafts.amend(item.id, echo.key, null); address(echo.target, echo.text) }} />
      }
      case 'said': {
        const { message } = part
        if (message.retracted || message.message === withdrawn) return <p className="receipt" data-key={part.key} data-seq={message.seq}>消息已撤回</p>
        if (speakerOf(message) === 'you') return <Own id={part.key} goesOn={more} seq={message.seq} target={addressOf(message)} at={message.timestamp} text={keepTogether(message.message)} profiles={profiles} rich={rich} />
        const source = message.source_seq == null ? undefined : bySeq.get(message.source_seq)
        const quoted = source && !source.retracted && visibleEvent(item, source) && source.message !== withdrawn ? source : undefined
        return <>{!source && history.more && message.source_seq != null && message.source_seq < messages[0]!.seq &&
          <button type="button" className="link" onClick={() => seek(message.source_seq)}>查看上一条</button>}
          <Said id={part.key} goesOn={more && !quoted} message={message} text={keepTogether(message.message)} profiles={profiles} files={files.bySeq.get(message.seq) ?? NO_FILES}
          quotedBy={quoted && helperName(quoted.specialistId, profiles)} quoted={quoted && plainly(quoted.message)} quotedSeq={quoted?.seq} quotedId={quoted?.specialistId}
          rich={rich} jump={jump} openFile={openFile} menuOf={menuOf} /></>
      }
    }
  }
  /** After a no, there is room for a reason, if one has one. */
  function sayWhy(echo: Echo | undefined) {
    return echo && echo.ok === false && echo === echoes.at(-1) ? { label: '说明拒绝原因', run: () => address(echo.asker, undefined, true) } : undefined
  }

  const told = !isAwaited(item, history) || drawn.length > 0 // how it goes on is said after what was said before
  useArrival(follow.inner, ':scope > *', told)
  const unread = messages.reduce((count, message) => count + (message.seq > follow.seen && speakerOf(message) !== 'you' ? 1 : 0), 0)
  const empty = ready !== false && !drawn.length
  return <div className="feed-wrap">
    <div className="feed" ref={follow.scroll} tabIndex={0} role="region" aria-label="任务记录" onScroll={() => {
      follow.onScroll()
      if (more && !loading && (follow.scroll.current?.scrollTop ?? 999) < 240) history.earlier()
    }}>
      <div className="feed-in" ref={follow.inner} role="log" aria-live="polite" aria-relevant="additions" onCopy={copyClean}>
        {more && !loading && <button type="button" className="link" onClick={history.earlier}>加载更早</button>}
        {more && loading && <Waiting lines={2} />}
        {error && !messages.length && <Again onClick={history.reload} />}
        {drawn}
        {told && <>
          <Closing item={item} messages={messages} rest={files.rest} profiles={profiles} rich={rich} openFile={openFile} />
          <Working item={item} messages={messages} asking={asking} orchestration={orchestration} haltMenu={haltMenu} />
        </>}
        {empty && ready && item.state === 'done' && taskTone(item) !== 'bad' && !item.result && !files.rest.length && <Empty text="这里还没有人说话。" />}
      </div>
    </div>
    <button type="button" className="newest glass" data-on={follow.far ? '' : undefined} tabIndex={follow.far ? 0 : -1} aria-hidden={follow.far ? undefined : true}
      aria-label={unread ? `有 ${unread} 句没看过，回到最新` : '回到最新'} onClick={follow.toEnd}>
      <GlassIcon name="chev-down" size={17} />{unread > 0 && <span>{unread}</span>}
    </button>
  </div>
}

/** What came of it, once it is over. */
function Closing({ item, messages, rest, profiles, rich, openFile }: { item: LgWork; messages: readonly Message[]; rest: readonly WorkFile[]; profiles: Profiles; rich: RichTextOptions; openFile: (path: string) => void }) {
  if (item.state === 'running') return null
  const { result } = item
  const told = !!result && messages.some((message) => visibleEvent(item, message) && message.message === result)
  const reason = plainly(item.failureReason) || plainly(item.gateReason)
  const bad = taskTone(item) === 'bad'
  return <>
    {(result && !told || rest.length > 0) && <article className="msg" data-from="kin" data-by="kin" data-key="result" tabIndex={-1}>
      <FaceOf profiles={profiles} /><header><b><KinWordmark /></b></header>
      <div className="says">
        {result && !told && <div className="msg-text"><RichText text={keepTogether(result)} {...rich} /></div>}
        {rest.map((file) => <Tile key={file.path} file={file} open={() => openFile(file.path)} />)}
      </div>
    </article>}
    {(bad || item.state === 'stopped') && <Decision id="ending" ok={bad ? false : null} says={[taskSays(item, profiles), reason].filter(Boolean).join('，')} />}
  </>
}

/** Who is at it right now. Whoever waits for your word has a card of its own below. */
function Working({ item, messages, asking, orchestration, haltMenu }: { item: LgWork; messages: readonly Message[]; asking: ReadonlySet<string>; orchestration: Orchestration; haltMenu: (runId: string, name: string) => MenuList }) {
  const writing = useWriting(item, messages)
  if (item.state !== 'running') return null
  const { profiles, quotas } = orchestration
  const workers = writing.filter((worker) => !worker.waits.some((wait) => wait.kind === 'permission' && asking.has(wait.approvalId)))
  const count = countIn(item.progress), [alone] = !item.swarm && item.allowedSpecialists?.length === 1 ? item.allowedSpecialists : []
  const adjusting = item.awaitingAdjustment || !!item.adjustment
  return <>
    {count && <Tally count={count} />}
    {item.crew && <Board crew={item.crew} profiles={profiles} />}
    <div className="workers">
      {workers.map((worker) => {
        const name = helperName(worker.specialistId, profiles)
        return <AtWork key={worker.specialistId} id={worker.specialistId} name={name} says={nameless(runSays(worker, item, profiles), name)} profiles={profiles} quota={quotas.get(worker.specialistId)} menu={haltMenu(worker.runId, name)} />
      })}
      {adjusting ? <AtWork id="kin" name="Kin" says={['在想别的办法', gateSays({ ...item, gateVerdict: undefined })].filter(Boolean).join('，')} profiles={profiles} />
        : !messages.some((message) => speakerOf(message) !== 'you') && !workers.length && !asking.size && !count && !needsYou(item) && <AtWork id={alone ?? 'kin'} name={helperName(alone ?? 'kin', profiles)} says={nameless(runSays({ specialistId: alone ?? 'kin', state: 'running', progress: { text: item.progress ?? '' } }, item, profiles), helperName(alone ?? 'kin', profiles))} profiles={profiles} />}
    </div>
  </>
}
