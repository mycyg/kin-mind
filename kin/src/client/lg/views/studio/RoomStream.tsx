/* A room: its head, the story, what waits for a word, and the field. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import type { LgWork } from '../lg-fetch.js'
import { answerWork, apiErrorStatus, replyWork, tellWork } from '../lg-fetch.js'
import { seatOf, tellAttempt } from '../../../steward/work-helpers.js'
import type { TellAttempt } from '../../../steward/work-helpers.js'
import { GlassButton } from '../../ui/Controls.js'
import { isDomElement } from '../../ui/motion.js'
import { isThumb } from '../../ui/pane.js'
import { Empty } from '../../ui/Quiet.js'
import { takeUp } from '../../ui/take-up.js'
import { allowSays, askSays, helperName, sayError, tierWord } from '../../words.js'
import { BlindWait } from './BlindStage.js'
import type { Orchestration } from './LaunchComposer.js'
import { AskCard, foldInto, LIGHT, lightFrom, useStepUp } from './room/AskCard.js'
import type { Verdict } from './room/AskCard.js'
import { askId, askKey, asksOf, choicesIn, mayRepeat } from './room/asks.js'
import type { Ask, Choice } from './room/asks.js'
import { Composer } from './room/Composer.js'
import type { Address } from './room/Composer.js'
import { Crew } from './room/Crew.js'
import type { CrewProps } from './room/Crew.js'
import { EVERYONE } from './room/drafts.js'
import type { Drafts, Echo, Place } from './room/drafts.js'
import { isKin } from './room/faces.js'
import { Feed } from './room/Feed.js'
import { forgetRules, RoomHead, rulesOf } from './room/RoomHead.js'
import type { Where } from './room/RoomHead.js'
import { decided } from './room/story.js'
import { identity, withdrawn } from './room/text.js'
import { isAwaited } from './room/transcript.js'
import type { Transcript } from './room/transcript.js'
import { useTries } from './room/tries.js'
import type { Deeds } from './room/useDeeds.js'
import { useFollow } from './room/useFollow.js'
import { Beside } from './room/useNewLines.js'
import { whereTheyMeet, whereTheyWait } from './room/woven.js'

export { allowedProfiles } from './room/Crew.js'
export { useRoomDrafts } from './room/drafts.js'
export { canReadOutput, fileOpener } from './room/Feed.js'
export { isAwaited, useRoomTranscript } from './room/transcript.js'

export interface RoomProps {
  /** The glass all this lies on. */
  room: RefObject<HTMLElement>
  item: LgWork
  /** The same task as it was sent, private passages still as references. */
  sent: LgWork
  orchestration: Orchestration
  history: Transcript
  drafts: Drafts
  deeds: Deeds
  refresh: (config?: boolean) => void
  back: () => void
  /** Opens what came out at one of its places; without one it opens or closes. */
  inspect: (where?: Where) => void
  inspectOpen: boolean
  onOpenFile: (path: string) => void
  onOpenRunOutput: (runId: string) => void
  /** The two of them alone, about this. */
  talk: () => void
}

interface Settling {
  done: Ask
  how: 'yes' | 'no'
  /** The key that was pressed. */
  from: HTMLElement | null
  act: () => Promise<void>
  /** The line it leaves in the story. */
  told: Pick<Echo, 'kind' | 'text' | 'ok' | 'asker'>
  after?: () => void
}

const pause = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms) })
/** 重启采集服务, out of Codex 想重启采集服务. */
const wishIn = (what: string) => what.replace(/^.{0,12}?想\s*/, '')

export function RoomStream(props: RoomProps) {
  const { room, item, sent, orchestration, history, drafts, deeds, refresh, back, inspect, inspectOpen, talk } = props
  const { profiles, quotas } = orchestration
  const field = useRef<HTMLTextAreaElement>(null)
  const place = useMemo((): Place => {
    const known = drafts.places.get(item.id) ?? { pinned: true, top: 0, seen: 0 }
    drafts.places.set(item.id, known)
    return known
  }, [drafts.places, item.id])
  const { edit, echo, amend, answer } = drafts
  const tries = useTries()
  const newest = history.messages.at(-1)?.seq ?? 0

  /* what waits for a word */

  const [turn, setTurn] = useState(0)
  const [answering, setAnswering] = useState<{ key: string; how: 'yes' | 'no'; ask: Ask }>()
  const [error, setError] = useState<{ key: string; says: string }>()
  const open = asksOf(item).filter((ask) => !drafts.isAnswered(askKey(item, ask)))
  // The one that is being answered stands still until it has folded into its line, also when the next reading does not have it any more.
  const asks = answering && !open.some((one) => askId(one) === askId(answering.ask)) ? [answering.ask, ...open] : open
  const ask = answering?.ask ?? asks[turn % (asks.length || 1)]
  const key = answering?.key ?? (ask && askKey(item, ask))
  const words = ask && askSays(ask, item, profiles)
  const asker = words ? profiles.find((profile) => helperName(profile.id, profiles) === words.who)?.id ?? (ask?.kind === 'question' && !isKin(ask.specialistId) ? ask.specialistId : undefined) : undefined
  const stand = useStepUp(key)
  const asking = useMemo(() => new Set(asks.map(askId)), [asks.map(askId).join()])
  const atWork = (item.doing ?? item.activeRuns ?? []).map((run) => run.specialistId + run.state).join()
  const follow = useFollow({
    place, version: JSON.stringify([key, atWork, item.state, item.progress && !history.messages.length, drafts.echoesOf(item.id).map((one) => one.key + one.state), history.messages.length, newest]),
    ready: !isAwaited(item, history), oldest: history.messages[0]?.seq, newest,
    landing: (story) => {
      const goal = whereTheyMeet(story) ?? whereTheyWait(story)
      // what stands above it was read with it
      if (goal) place.seen = history.messages.reduce((seq, message) => message.batchId || message.weave ? Math.max(seq, message.seq) : seq, place.seen)
      return goal
    },
  })
  // whoever is here as it comes about has seen it
  useEffect(() => { if (follow.inner.current) whereTheyMeet(follow.inner.current) }, [newest, follow.inner])

  const address = useCallback((id: string | undefined, text?: string, why = false) => {
    // a word to somebody who asks first counts as a yes, so why it is a no is told to Kin, who passes it on
    const to = !id || isKin(id) || (why && seatOf(item, id)?.mode === 'human-approve') ? 'kin' : id
    edit(item.id, { target: to, why, held: undefined, ...(text === undefined ? null : { text }) })
    requestAnimationFrame(() => takeUp(field.current))
  }, [edit, item])
  /** What had the keyboard is gone; the field has it next, but on a phone that would bring the keys up. */
  const handOn = () => {
    if (isThumb()) follow.scroll.current?.focus({ preventScroll: true })
    else takeUp(field.current)
  }
  const lineOf = (echoKey: string) => follow.inner.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(echoKey)}"]`) ?? null

  /** Light from the key, the word to the backend, and then the card folds into the story. Tells whether it was heard. */
  const settle = async ({ done, how, from, act, told, after }: Settling): Promise<boolean> => {
    if (answering) return false
    const doneKey = askKey(item, done), card = stand.current?.querySelector<HTMLElement>('.ask') ?? null
    const began = performance.now(), had = !!card && card.contains(document.activeElement)
    if (card) lightFrom(card, from)
    setError(undefined)
    setAnswering({ key: doneKey, how, ask: done })
    navigator.vibrate?.(8)
    try {
      await act()
    } catch (failed) {
      setAnswering(undefined)
      setError({ key: doneKey, says: sayError(failed, 'send') })
      if (apiErrorStatus(failed) === 409) refresh()
      return false
    }
    await pause(Math.max(0, LIGHT - (performance.now() - began)))
    const line: Echo = { ...told, key: 'said-' + askId(done), state: 'there', at: Date.now(), after: newest }
    if (line.kind === 'said') follow.join() // what one says oneself is seen
    await foldInto(isDomElement(card) ? card : null, room.current, () => {
      after?.()
      answer(doneKey)
      echo(item.id, line)
      setAnswering(undefined)
      setTurn(0)
      if (had) handOn()
    }, () => {
      const told = place.pinned ? lineOf(line.key) : null // whoever reads further up stays there
      return told?.querySelector<HTMLElement>('.said') ?? told
    })
    refresh()
    return true
  }
  const decide = (verdict: Verdict, from: HTMLElement | null) => {
    if (ask?.kind !== 'approval' || !words || (verdict === 'task' && !mayRepeat(sent, rawAsk(ask), ask))) return Promise.resolve(false)
    const allow = verdict !== 'no', matter = wishIn(words.what)
    return settle({
      done: ask, how: allow ? 'yes' : 'no', from,
      told: { kind: 'decision', ok: allow, asker, text: verdict === 'task' ? `你已批准，本任务内不再询问同类操作：${matter}` : decided(allow, matter) },
      act: async () => {
        const receipt = await answerWork({ ...identity(item), approvalId: ask.id, ...(verdict === 'task' ? { allow: true, scope: 'task' } : { allow, scope: 'once' }) })
        if (receipt.answered !== true || receipt.allow !== allow) throw Error()
      },
    })
  }
  const rawAsk = (shown: Ask) => asksOf(sent).find((one) => askId(one) === askId(shown)) ?? shown
  const reply = (question: Extract<Ask, { kind: 'question' }>, text: string, how: Pick<Settling, 'from' | 'after'>, mode?: Choice['mode']) => settle({
    done: question, how: 'yes', ...how, told: { kind: 'said', text },
    act: async () => {
      const configVersion = item.configVersion ?? orchestration.config?.configVersion, { specialistId } = question
      if (mode && (!specialistId || !configVersion)) throw Error('帮手设置加载失败，请重试')
      const seat = mode && specialistId && configVersion
        ? { specialistId, mode, configVersion, expectedSeatRev: seatOf(item, specialistId)?.seatRev ?? 0 }
        : undefined
      const reply = { ...identity(item), askId: question.askId, text, seat }
      const receipt = await tries(JSON.stringify(reply), requestId => replyWork({ ...reply, requestId }))
      if (receipt.accepted !== true || receipt.askId !== question.askId) throw Error()
    },
  })

  /* what one says */

  const rise = useRef<{ key: string; from: DOMRect } | null>(null)
  const deliver = async (told: Echo, attempt: TellAttempt) => {
    const { body } = attempt
    try {
      const receipt = await tellWork(body.text === undefined
        ? { id: body.id, expectedGeneration: body.expectedGeneration ?? 1, message: body.message ?? told.text, requestId: body.requestId }
        : { ...body, expectedGeneration: body.expectedGeneration ?? 1, text: body.text, message: undefined, expectedSeatRev: body.target && body.target !== EVERYONE ? body.expectedSeatRev ?? 0 : undefined })
      if (receipt.sent !== true) throw Error()
      amend(item.id, told.key, { state: 'there', error: undefined })
      refresh()
    } catch (failed) {
      // the round or a permission has changed: the next try is a new one and asks again
      const changed = apiErrorStatus(failed) === 409
      amend(item.id, told.key, { state: 'lost', error: changed ? '任务已更新，发送失败' : '发送失败', attempt: changed ? undefined : attempt })
      refresh(true)
    }
  }
  const say = (text: string, { target, agreed = false, answers }: Address) => {
    const clear = () => edit(item.id, { text: '', why: false, held: undefined })
    if (answers && ask?.kind === 'question') { void reply(ask, text, { from: null, after: clear }); return } // until it has arrived it stays in the field
    clear()
    const attempt = tellAttempt({ ...item, generation: item.generation ?? 1 }, text, target, agreed)
    const told: Echo = { key: 'said-' + attempt.requestId, kind: 'said', text, target, at: Date.now(), after: newest, state: 'going', attempt }
    follow.join()
    const box = room.current?.querySelector('.room-line')?.getBoundingClientRect()
    rise.current = box ? { key: told.key, from: box } : null
    echo(item.id, told)
    void deliver(told, attempt)
  }
  const again = (told: Echo) => {
    const asksFirst = seatOf(item, told.target)?.mode === 'human-approve'
    if (!told.attempt && asksFirst) { amend(item.id, told.key, null); address(told.target, told.text); return } // it has to be agreed to anew
    const attempt = told.attempt ?? tellAttempt({ ...item, generation: item.generation ?? 1 }, told.text, told.target, false)
    amend(item.id, told.key, { state: 'going', error: undefined, attempt })
    void deliver(told, attempt)
  }
  // one's own words rise out of the field they were written in
  const echoes = drafts.echoesOf(item.id)
  useEffect(() => {
    const now = rise.current, line = now && lineOf(now.key), bubble = line?.querySelector<HTMLElement>('.said')
    rise.current = null
    if (!now || !line || !isDomElement(bubble)) return
    const to = bubble.getBoundingClientRect()
    line.getAnimations().forEach((one) => one.cancel())
    bubble.animate?.([{ transform: `translate(${Math.min(0, now.from.left + 90 - to.left)}px,${now.from.top - to.top}px)`, opacity: 0.4 }, { opacity: 1, offset: 0.3 }, { transform: 'none', opacity: 1 }], { duration: 450, easing: 'cubic-bezier(.24,1.02,.38,1)' })
  }, [echoes.length])

  if (item.label === withdrawn) {
    return <><GlassButton className="only-narrow room-leave" icon="chev-left" tone="bare" onClick={back}>返回列表</GlassButton><Empty text="任务已撤回。" /></>
  }
  return <Beside.Provider value={inspectOpen}>
    <RoomHead item={item} orchestration={orchestration} deeds={deeds} refresh={refresh} back={back} inspecting={inspectOpen} inspect={inspect} address={address} talk={talk} />
    {item.blind ? <div className="feed-wrap"><div className="feed"><div className="feed-in"><BlindWait blind={item.blind} {...{ item, profiles, quotas }} /></div></div></div>
      : <Feed item={item} history={history} orchestration={orchestration} drafts={drafts} follow={follow} asking={asking} refresh={refresh}
        onOpenFile={props.onOpenFile} onOpenRunOutput={props.onOpenRunOutput} address={address} again={again} />}
    <div className="asks" ref={stand} aria-live="polite">
      {ask && words && key && <AskCard key={key} ask={ask} words={words} asker={asker} profiles={profiles} quota={asker ? quotas.get(asker) : undefined}
        repeatable={mayRepeat(sent, rawAsk(ask), ask)} rest={asks.length - 1} answering={answering?.key === key ? answering.how : undefined} error={error?.key === key ? error.says : undefined}
        decide={(verdict, from) => void decide(verdict, from)}
        sayNo={(from) => void decide('no', from).then((heard) => { if (heard) address(asker, undefined, true) })}
        pick={(choice, from) => { if (ask.kind === 'question') void reply(ask, choice.mode ? `同意切换为${tierWord(choice.mode)}` : choice.label, { from }, choice.mode) }}
        next={() => setTurn((now) => now + 1)} />}
    </div>
    {item.blind ? <p className="room-hush">独立作答结束后可继续发言。</p>
      : <Composer item={item} orchestration={orchestration} draft={drafts.of(item.id)} edit={(change) => edit(item.id, change)} send={say} field={field}
        asked={ask?.kind === 'question' ? { id: ask.askId, by: ask.specialistId, keys: choicesIn(ask).length > 0 } : undefined} />}
  </Beside.Provider>
}
