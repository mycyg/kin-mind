/* The conversation: always there, at one of three heights. The glass and how it moves are in ui/GlassSheet; here is what stands in it. */
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { invalidateApi, postChatMessageMemory, extractClientKinRefs, useApi, useSensitiveRefs } from '../../api.js'
import type { ElsewhereTurn, OrchestratorStatusData } from '../../api.js'
import { copyText } from '../../RichText.js'
import { stripInternalMarkers } from '../../../compaction-text.js'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEventLikeEntry, SessionEventWindow, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { KinWordmark, BeadFace, faceNode } from '../art/index.js'
import { navigate, pushToast, setFinderOpen, useStore } from '../store.js'
import type { Posture, SheetDetent } from '../store.js'
import { GlassButton, GlassIcon, IconButton } from '../ui/Controls.js'
import { GlassPopover } from '../ui/GlassPopover.js'
import { GlassSheet } from '../ui/GlassSheet.js'
import { More, useHeld } from '../ui/Menu.js'
import type { MenuEntry, MenuList } from '../ui/Menu.js'
import { isDomElement } from '../ui/motion.js'
import { isThumb } from '../ui/pane.js'
import { Again, Waiting } from '../ui/Quiet.js'
import { SmallBead } from '../ui/SmallBead.js'
import { useEscape } from '../ui/useEscape.js'
import { helperName, howMany, sayDay, sayError, WORDS } from '../words.js'
import { useDropped, useTypeAhead } from './dialogue/anywhere.js'
import { anAnswer, apart, aSentence, handedOver, sentences, together, useShelf } from './dialogue/bring.js'
import type { Along } from './dialogue/bring.js'
import { Composer } from './dialogue/Composer.js'
import { Did } from './dialogue/Did.js'
import { Elsewhere } from './dialogue/Elsewhere.js'
import type { Launch } from './dialogue/lift.js'
import { doWithWayBack, holdBack, mark, marks } from './dialogue/marks.js'
import { Correction, MemoryNote, useRecall } from './dialogue/Memory.js'
import { useMist } from './dialogue/mist.js'
import { Opinions } from './dialogue/Opinion.js'
import type { Asked } from './dialogue/Opinion.js'
import { useSending } from './dialogue/sending.js'
import { useBinding, useLasting, useObservable, useOnline } from './dialogue/session.js'
import { Transcript } from './dialogue/Transcript.js'
import { HerTurn, MyTurn, titleOf } from './dialogue/Turn.js'
import { Answers, itemsOf, rowsOf, steady } from './dialogue/turns.js'
import type { Cleared, Hers, Item, Mine, Row } from './dialogue/turns.js'
import { useUnseen } from './dialogue/unseen.js'
import { Viewer } from './dialogue/Viewer.js'
import type { Viewing } from './dialogue/Viewer.js'
import { useVoice } from './dialogue/voice.js'
import { VoicePanel, VoiceRings } from './dialogue/VoicePanel.js'
import { useWhispers } from './dialogue/whisper.js'
import type { LgSharedProps } from './types.js'

export interface DialogueProps extends Pick<LgSharedProps, 'paneRef'> {
  work?: import('../../api.js').WorkSummary
  ctx: Context
  sessionId?: string
  chatError?: string
  retryChat?: () => void
  /** The host's own word for how it is; what matters here is found below, and said in fewer words. */
  detent: SheetDetent
  posture: Posture
  onDetentChange: (next: SheetDetent) => void
  shutterOpen: boolean
  onShutterChange: (open: boolean) => void
  seed?: { id: number; text: string }
  voiceRequest?: number
  onSpeakingChange?: (speaking: boolean) => void
}

const NONE: readonly SessionEventLikeEntry[] = []
const NOT_HELPERS = ['master', 'owner', 'kin', 'kin-approver', 'system', 'all']
/** Between her words and the end of her turn a moment may pass; only after this she is thinking again. */
const STILL_AT_IT = 700
const LEAVES = 180

const isSaid = (row: Row | Item | undefined): row is Mine | Hers => row?.kind === 'me' || row?.kind === 'kin'
const plain = (row: Mine | Hers): string => (row.kind === 'me' ? apart(row.text)?.words ?? row.text : row.text)

export function Dialogue(props: DialogueProps) {
  const { ctx, paneRef, sessionId, detent, posture, shutterOpen: secret, onDetentChange, onShutterChange, onSpeakingChange, seed, voiceRequest } = props
  const visible = detent !== 'peek'
  const head = useRef<HTMLElement | null>(null)
  const list = useRef<HTMLDivElement | null>(null)
  const sheetNow = (): HTMLElement | null => head.current?.closest<HTMLElement>('.sheet') ?? null

  /* what is on record */

  const { binding, failed, again: openAgain } = useBinding(ctx, sessionId)
  const events = useObservable<SessionEventWindow>(binding?.eventSource)
  const session = useObservable<SessionSnapshot>(binding?.session)
  const entries = events?.entries ?? NONE
  const ready = session?.openState === 'open'
  const running = session?.running ?? false
  const online = useOnline()
  const loadOlder = useCallback((): void => void binding?.session.loadOlder?.().catch(() => undefined), [binding])
  const sending = useSending(ctx, binding, running, entries)
  const elsewhere = useApi<{ turns: ElsewhereTurn[] }>(visible ? 'api/kin/elsewhere' : undefined, 30_000).data?.turns
  const others = elsewhere ?? []
  const raw = useMemo(() => itemsOf(entries, session?.pendingSubmissions ?? [], sending.outgoing, sessionId, running), [entries, session?.pendingSubmissions, sending.outgoing, sessionId, running])
  const { resolved, resolve } = useSensitiveRefs([...raw.map((item) => (item.kind === 'act' ? item.arguments : item.text)), ...others.map((turn) => turn.text)])
  const items = useMemo(() => raw.map((item): Item => {
    if (item.kind === 'act') return item
    const refs = extractClientKinRefs(item.text)
    if (refs.length === 0) return item
    const text = stripInternalMarkers(resolve(item.text))
    return item.kind === 'kin' ? { ...item, text, sensitive: true, resolving: refs.some((ref) => !(ref in resolved)) } : { ...item, text }
  }), [raw, resolved, resolve])

  /* the rows */

  const [cleared, setCleared] = useState<readonly Cleared[]>([])
  const [leaving, setLeaving] = useState<string | null>(null)
  const note = useCallback((words: string): void => { pushToast({ message: words, tone: 'warn' }) }, [])
  const whispers = useWhispers(secret, note)
  const last = items.at(-1)
  const saidIt = last?.kind === 'kin' && !last.live
  const stillAtIt = useLasting(running && saidIt, STILL_AT_IT)
  const names = useRef(new Answers())
  const { kept, quiet, gone } = useStore(marks, (state) => state)
  const before = useRef<readonly Row[]>([])
  const rows = useMemo(() => {
    const named = names.current.name(items, running && (!saidIt || stillAtIt))
    const stays = named.filter((item) => item.kind === 'act' || !item.messageId || !gone.includes(item.messageId))
    before.current = steady([...rowsOf(stays, cleared), ...whispers.rows], before.current)
    return before.current
  }, [items, running, saidIt, stillAtIt, gone, cleared, whispers.rows])
  const keys = useMemo(() => rows.map((row) => row.key), [rows])
  const now = useRef({ rows, running, detent })
  now.current = { rows, running, detent }
  const rowOf = (key: string | undefined): Mine | Hers | undefined => now.current.rows.find((row): row is Mine | Hers => isSaid(row) && row.key === key)
  /** What came before the page was opened simply stands there; what is said from now on is written. */
  const opened = useRef(Date.now())
  const answering = secret ? whispers.answering : running

  /* what has not been seen */

  const latest = items.findLast((item): item is Hers => item.kind === 'kin' && !item.live && item.text !== '')
  const atEnd = useRef(true)
  const [unseen, onSeen] = useUnseen({
    sessionId, ready, items, latest, visible, atEnd, onOpen: () => onDetentChange('half'),
    // an answer one was waiting for is told; what she says of her own accord is only a light
    onMissed: (said) => { if (!voice.on && said.selection?.kind === 'assistant') pushToast({ id: 'kin-answered', message: 'Kin 回你了', icon: 'presence', action: { label: '看看', run: () => onDetentChange('half') } }) },
  })
  useLayoutEffect(() => { sheetNow()?.toggleAttribute('data-news', unseen > 0) }, [unseen])

  /* the field, and what goes along */

  const [along, setAlong] = useState<Along | null>(null)
  const [given, setGiven] = useState<{ readonly turn: number; readonly words: string }>()
  const [viewing, setViewing] = useState<Viewing | null>(null)
  const launch = useRef<Launch | null>(null)
  const write = useCallback((): void => {
    const focus = (): void => { if (now.current.detent !== 'peek' || !isThumb()) sheetNow()?.querySelector<HTMLElement>('.composer textarea')?.focus({ preventScroll: true }) }
    focus()
    setTimeout(focus, 220)
  }, [])
  const bring = useCallback((thing: Along): void => {
    setAlong(thing)
    write()
  }, [write])
  const shelf = useShelf(visible || along !== null, bring, props.work)
  const toEnd = (): void => { list.current?.scrollTo({ top: 0 }) }
  const raise = useCallback((toWrite: boolean): void => {
    if (now.current.detent === 'peek') onDetentChange('half')
    // with a mouse one opens it to write; with a thumb the keyboard would cover half of what one came to read
    if (toWrite && !isThumb()) write()
  }, [onDetentChange, write])
  const say = (words: string, from: Launch | null): boolean => {
    voice.end()
    launch.current = from
    const taken = secret ? whispers.send(words) : sending.send(together(along, words)) !== false
    if (!taken) {
      launch.current = null
      return false
    }
    if (!secret) setAlong(null)
    toEnd()
    return true
  }
  useEffect(() => {
    if (!seed) return
    setAlong(handedOver(seed.text))
    if (!isThumb()) write()
  }, [seed, write])
  const attach = useCallback((files: readonly File[]): void => {
    if (files.length > 0) void sending.attach(files)
  }, [sending.attach])
  const rewrite = useCallback((key: string): void => {
    const words = sending.drop(key.slice(1))
    if (words) setGiven((was) => ({ turn: (was?.turn ?? 0) + 1, words }))
  }, [sending.drop])
  const sendAgain = (key: string): void => { voice.end(); sending.again(key.slice(1)) }

  /* what can be done with one sentence */

  const memory = useRecall(sessionId)
  const { recall } = memory
  const recalled = useRef(memory)
  recalled.current = memory
  const onLit = useCallback((id: string, phrase: HTMLElement): void => {
    const item = recalled.current.recall?.items.find((one) => one.id === id)
    if (item) recalled.current.open([item], phrase)
  }, [])
  const [asked, setAsked] = useState<(Asked & { readonly key: string }) | null>(null)
  const [correcting, setCorrecting] = useState<{ readonly messageId: string; readonly anchor: HTMLElement } | null>(null)
  const status = useApi<OrchestratorStatusData>(visible ? 'api/kin/orchestrator/status' : undefined).data
  const turnNode = (key: string): HTMLElement | null => list.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`) ?? null

  const helpers = useCallback((pick: (id: string) => void): readonly MenuEntry[] => {
    if (!status) return []
    const there = status.specialists.filter(({ id, enabled, backend }) => enabled && !NOT_HELPERS.includes(id.toLowerCase()) && !(status.externalExecDisabled && backend.endsWith('-cli')))
    if (!status.swarmEnabled || there.length === 0) return [{ label: '配置帮手', icon: 'settings', run: () => navigate('settings') }]
    return there.map(({ id }) => ({ label: helperName(id), lead: () => faceNode({ id, name: helperName(id) }), run: () => pick(id) }))
  }, [status])

  const keep = (messageId: string): void => {
    mark('kept', messageId, true)
    holdBack({ message: WORDS.memoryDone.memorable, icon: 'keep', route: 'api/kin/chat/message-memory', body: { sessionId, messageId, action: 'memorable' }, undo: () => mark('kept', messageId, false) })
  }
  const hush = (messageId: string, on: boolean): void => {
    if (!sessionId) return
    mark('quiet', messageId, on)
    const tell = (yes: boolean) => () => postChatMessageMemory({ sessionId, messageId, action: yes ? 'quiet' : 'unquiet' })
    void doWithWayBack({ message: WORDS.memoryDone[on ? 'quiet' : 'unquiet'], icon: 'mist', run: tell(on), back: tell(!on), undo: () => mark('quiet', messageId, !on) })
  }
  const forget = (key: string, messageId: string): void => {
    setLeaving(key)
    setTimeout(() => {
      setLeaving(null)
      mark('gone', messageId, true)
      holdBack({
        message: WORDS.memoryDone.delete, icon: 'trash', route: 'api/kin/chat/message-memory', body: { sessionId, messageId, action: 'delete' },
        undo: () => mark('gone', messageId, false), done: () => invalidateApi('api/kin/chat/provenance'),
      })
    }, LEAVES)
  }
  const copy = (words: string): void => {
    void copyText(words).then((ok) => pushToast(ok ? { message: '已复制', icon: 'copy' } : { message: '复制失败，请重试', tone: 'warn' }))
  }

  const deeds = (key: string): MenuList => {
    const row = rowOf(key)
    if (!row) return []
    const words = plain(row)
    const id = row.whisper ? undefined : row.messageId
    const hers = row.kind === 'kin' ? row : null
    if (row.kind === 'me' && row.lost) {
      return [
        { label: '再试一次', icon: 'refresh', run: () => sendAgain(key) },
        { label: '编辑', icon: 'pencil', run: () => rewrite(key) },
        '-',
        { label: '取消发送', icon: 'trash', danger: true, run: () => void sending.drop(key.slice(1)) },
      ]
    }
    const lights = recall?.key === key && recall.state === 'there'
    return [
      hers !== null && !row.whisper && words !== '' && { label: '回复', icon: 'reply', run: () => bring(anAnswer(words, key)) },
      words !== '' && !hers?.media && { label: '复制', icon: 'copy', run: () => copy(words) },
      '-',
      hers !== null && !!id && !hers.media && !hers.sensitive && { label: '她想起了什么', icon: 'earlier', checked: lights || undefined, run: () => (lights ? memory.clear() : void memory.ask(hers)) },
      hers?.selection && { label: '听听别人怎么说', icon: 'second', items: helpers((helper) => setAsked({ key, helper, consumed: () => setAsked(null) })) },
      '-',
      !!id && !(row.memory?.kept ?? kept.includes(id)) && { label: '记住这句', icon: 'keep', run: () => keep(id) },
      !!id && { label: (row.memory?.quiet ?? quiet.includes(id)) ? '可以再提' : '别再提', icon: 'mist', run: () => hush(id, !(row.memory?.quiet ?? quiet.includes(id))) },
      !!id && { label: hers ? '记错了' : '说错了', icon: 'pencil', run: () => { const anchor = turnNode(key); if (anchor) setCorrecting({ messageId: id, anchor }) } },
      !!id && { label: '忘掉这句', icon: 'trash', danger: true, run: () => forget(key, id) },
    ]
  }
  const latestDeeds = useRef(deeds)
  latestDeeds.current = deeds
  const deedsOf = useCallback((key: string): MenuList => latestDeeds.current(key), [])
  useHeld(list, '.turn', (turn) => deedsOf(turn.dataset.key ?? ''), (turn) => { const row = rowOf(turn.dataset.key); return row && titleOf(row) }, { at: 'point', width: 236 })

  /* the mist */

  const began = useRef(0)
  const clouded = useMist(sheetNow, secret, {
    begins: (on) => {
      memory.clear()
      if (on) began.current = Date.now()
    },
    // the glass is clear again: what was whispered goes now, and one line says that there was something
    rests: (is) => {
      if (is) return
      if (whispers.rows.length > 0) setCleared((all) => [...all, { kind: 'cleared', key: `cleared:${began.current}`, at: began.current, minutes: Math.round((Date.now() - began.current) / 60_000) }])
      whispers.clear()
    },
  })

  /* aloud */

  const hear = useApi<{ hearing?: boolean; configured?: boolean }>('api/kin/hear')
  const canHear = hear.data?.hearing ?? hear.data?.configured ?? false
  useEffect(() => {
    const refresh = (): void => void hear.reload()
    window.addEventListener('kin-voice-config', refresh)
    return () => window.removeEventListener('kin-voice-config', refresh)
  }, [hear.reload])
  // itemsOf keeps only text deltas and committed text blocks, with the same turn across tool steps.
  const spoken = useMemo(() => {
    const last = items.findLast((item): item is Hers => item.kind === 'kin' && item.turn !== undefined)
    if (!last) return undefined
    const parts = items.filter((item): item is Hers => item.kind === 'kin' && item.turn === last.turn)
    if (parts.some(part => part.resolving)) return undefined
    return { key: String(last.turn), text: parts.map(part => part.text).join('\n'), live: !!last.live }
  }, [items])
  const voice = useVoice(canHear, {
    conversationId: sessionId ?? '',
    send: (words) => sending.send(words, true) !== false,
    stopAnswer: () => void binding?.session.cancel(),
    answering: running,
    latest: spoken,
    onWrong: (words) => pushToast(words ? { message: words, tone: 'warn' } : { message: '请先配置语音识别', tone: 'warn', action: { label: '去设置', run: () => navigate('settings') } }),
    onEnd: (turns) => { if (turns > 0) pushToast({ message: '刚才说的都在对话里', icon: 'speak', action: { label: '看看', run: () => onDetentChange('half') } }) },
  })
  const speak = useCallback((): void => {
    if (secret) onShutterChange(false)
    voice.start()
  }, [secret, onShutterChange, voice.start])
  const handled = useRef(voiceRequest ?? 0)
  useEffect(() => {
    if (!voiceRequest || voiceRequest === handled.current || (!hear.data && !hear.error)) return
    handled.current = voiceRequest
    speak()
  }, [voiceRequest, hear.data, hear.error, speak])
  useEffect(() => onSpeakingChange?.(voice.on), [voice.on, onSpeakingChange])
  useEscape('voice', voice.on, voice.end)
  useEffect(() => {
    const kin = paneRef.current
    if (!voice.on || !isDomElement(kin)) return undefined
    // while they talk the bead, and the place around it, are there to end one's turn or to stop her, and for nothing else
    const touch = (event: MouseEvent): void => {
      if (!(event.target instanceof Element) || event.target.closest('.sheet, .toast, .menu, button, a')) return
      event.preventDefault()
      event.stopPropagation()
      voice.tap()
    }
    const mic = (event: Event): void => {
      if (event.target instanceof Element && event.target.closest('.field-mic')) voice.end()
    }
    kin.addEventListener('pointerdown', mic, true)
    kin.addEventListener('click', mic, true)
    kin.addEventListener('click', touch, true)
    return () => {
      kin.removeEventListener('pointerdown', mic, true)
      kin.removeEventListener('click', mic, true)
      kin.removeEventListener('click', touch, true)
    }
  }, [voice.on, voice.tap, voice.end, paneRef])

  /* files may be dropped anywhere, and one can simply begin to type */

  const over = useDropped(paneRef, !secret, (files) => {
    raise(false)
    attach(files)
  })
  useTypeAhead(paneRef, !voice.on && (visible || posture === 'line'), () => sheetNow()?.querySelector<HTMLElement>('.composer textarea'))
  useEffect(() => {
    if (visible) return
    memory.close()
    setCorrecting(null)
    setFromElsewhere(null)
  }, [visible])

  /* the head */

  const [fromElsewhere, setFromElsewhere] = useState<HTMLElement | null>(null)
  const looking = useLasting(!ready && !failed, 1200)
  const says = secret ? '悄悄话' : !online ? WORDS.chat.offline : looking ? WORDS.chat.looking : running ? WORDS.chat.running : ''
  const headMenu = (): MenuList => [
    !secret && { label: '悄悄话', hint: '退出后清空，不写入对话记录或记忆', icon: 'mist', run: () => onShutterChange(true) },
    secret && { label: '带着此刻的心情', icon: 'leaf', checked: whispers.mood, run: () => whispers.setMood(!whispers.mood) },
    !secret && others.length > 0 && { label: '别处说过的', icon: 'plane', run: () => setFromElsewhere(head.current?.querySelector<HTMLElement>('.more') ?? null) },
    { label: detent === 'full' ? '缩小' : '放大', icon: 'tall', run: () => onDetentChange(detent === 'full' ? 'half' : 'full') },
  ]
  const moreToBring = (): MenuList => [
    shelf.pages.length > 0 && { label: '日历册里的一页', icon: 'almanac', items: shelf.pages },
    shelf.tasks.length > 0 && { label: '工作室里的一件事', icon: 'studio', items: shelf.tasks },
    others.length > 0 && { label: '别处说过的一句', icon: 'chats', items: sentences(others, resolve, bring) },
    '-',
    { label: '全局搜索', icon: 'search', end: isThumb() ? undefined : /Mac/.test(navigator.platform) ? '⌘K' : 'Ctrl K', run: () => setFinderOpen(true) },
  ]

  /* the page */

  const lastRow = rows.findLast(isSaid)
  const lastMine = items.findLast((item): item is Mine => item.kind === 'me' && !item.lost)
  const wrong = !running && session?.lastAgentError ? sayError(session.lastAgentError, 'act') : ''
  const below = (row: Hers) => {
    const mine = recall?.key === row.key ? recall : null
    const cut = row.cut === true && row === lastRow && !answering
    if (!mine && !cut) return null // nothing below it, and nothing to draw again
    const dark = mine?.state === 'there' ? mine.items.filter((item) => !mine.lit.some((lit) => lit.memoryId === item.id)) : []
    return (
      <>
        {mine?.state === 'failed' ? <Again onClick={() => void memory.ask(row)} /> : null}
        {mine?.state === 'there' && mine.items.length === 0 ? <p className="turn-foot" data-passing="" role="status" onAnimationEnd={memory.clear}>这句没用到以前的记忆</p> : null}
        {dark.length > 0 ? <p className="turn-foot"><button type="button" className="btn" data-bare="" onClick={(event) => memory.open(dark, event.currentTarget)}>{mine && mine.lit.length > 0 ? '还' : ''}想起了{howMany(dark.length, '件事')}</button></p> : null}
        {cut ? <p className="turn-foot"><span>停在这儿了</span><button type="button" className="btn" data-bare="" onClick={() => { voice.end(); sending.send('接着说', true) }}>接着说</button></p> : null}
      </>
    )
  }

  return (
    <>
      <GlassSheet
        kinRef={paneRef} label="和 Kin 的对话" detent={detent} posture={posture} off={clouded} aloud={voice.on} onDetentChange={onDetentChange}
        bead={<SmallBead unread={unseen} onOpen={() => raise(true)} onHold={speak} />}
        voice={<VoicePanel voice={voice} />}
        footer={
          <Composer
            detent={detent} whisper={secret} answering={answering} canHear={canHear} drafts={sending.drafts} uploading={sending.uploading} along={along} note={sending.note} picturesOnly={sending.picturesOnly}
            given={given} more={moreToBring} onNote={(words) => (words ? note(words) : sending.clearNote())} onAttach={attach} onDiscard={sending.discard} onLeaveOut={() => { setAlong(null); write() }}
            onView={setViewing} onSend={say} onRaise={raise} onStop={secret ? whispers.stop : () => void binding?.session.cancel()} onSpeak={speak}
          />
        }
      >
        <header className="sheet-head" ref={head}>
          <span className="sheet-face"><BeadFace size={34} busy={answering} /></span>
          <div className="sheet-who"><strong><KinWordmark /></strong>{says ? <span role="status">{says}</span> : null}</div>
          {secret ? <GlassButton icon="mist" className="clear-glass" onClick={() => onShutterChange(false)}>退出悄悄话</GlassButton> : null}
          <More label="这段对话" size={20} width={250} items={headMenu} />
          <IconButton name="chev-down" label="收起对话" size={20} onClick={() => onDetentChange('peek')} />
        </header>
        <Transcript
          listRef={list} keys={keys} visible={visible} answering={answering} unseen={unseen} onSeen={onSeen} atEnd={atEnd}
          older={{ more: events?.hasMore ?? false, loading: session?.loadingOlder ?? false, failed: session?.historyLoadStatus === 'error', load: loadOlder }}
        >
          {failed || session?.openState === 'error' || props.chatError ? <Again text={WORDS.chat.error} onClick={!sessionId && props.retryChat ? props.retryChat : openAgain} /> : !ready ? <Waiting lines={4} /> : rows.length === 0 ? <p className="talk-empty">还没说过话，从哪儿说起都行。</p> : null}
          {rows.map((row) => {
            if (row.kind === 'day') return <h3 key={row.key} data-key={row.key} className="talk-day">{sayDay(row.at)}</h3>
            if (row.kind === 'did') return <Did key={row.key} row={row} resolve={resolve} />
            if (row.kind === 'cleared') return <p key={row.key} data-key={row.key} className="talk-day" data-mist=""><GlassIcon name="mist" size={15} />{row.minutes < 1 ? '刚才的悄悄话，没有留下' : `${row.minutes} 分钟悄悄话，没有留下`}</p>
            const common = { deedsOf, onView: setViewing, kept: row.memory?.kept ?? (row.messageId !== undefined && kept.includes(row.messageId)), leaving: leaving === row.key ? 'out' as const : undefined }
            if (row.kind === 'me') return <MyTurn key={row.key} row={row} session={binding?.session} launch={launch} onAgain={sendAgain} onRewrite={rewrite} {...common} />
            return (
              <Fragment key={row.key}>
                <HerTurn
                  row={row} fresh={row.at > opened.current} visible={visible} lit={recall?.key === row.key ? recall.lit : undefined} recalling={recall?.key === row.key && recall.state === 'asking'}
                  shown={recall?.key === row.key ? memory.note?.anchor.dataset.memory : undefined}
                  onLit={onLit} {...common}
                >
                  {below(row)}
                </HerTurn>
                {visible && row.selection && !row.resolving ? <Opinions selection={row.selection} asked={asked?.key === row.key ? asked : undefined} helpers={helpers} turnOf={() => turnNode(row.key)} /> : null}
              </Fragment>
            )
          })}
          {secret && whispers.wrong ? <p className="turn-foot" data-key="whisper-wrong" role="status"><span>{whispers.wrong}</span>{whispers.again ? <button type="button" className="btn" data-bare="" onClick={() => { voice.end(); whispers.again?.() }}>再问一次</button> : null}</p> : null}
          {!secret && wrong ? <p className="turn-foot" data-key="wrong" role="status"><span>她刚才没说出来</span>{lastMine?.text ? <button type="button" className="btn" data-bare="" onClick={() => { voice.end(); sending.send(lastMine.text, true) }}>再问一次</button> : null}</p> : null}
        </Transcript>
        {over ? <span className="drop-here" aria-hidden="true" /> : null}
      </GlassSheet>
      {voice.on ? <VoiceRings voice={voice} kin={paneRef.current} /> : null}
      {fromElsewhere ? <Elsewhere paneRef={paneRef} anchor={fromElsewhere} turns={others} resolve={resolve} onClose={() => setFromElsewhere(null)} onBring={(turn) => { setFromElsewhere(null); bring(aSentence(turn, resolve(turn.text))) }} /> : null}
      {memory.note && sessionId ? <MemoryNote paneRef={paneRef} note={memory.note} sessionId={sessionId} onClose={memory.close} putOut={memory.putOut} /> : null}
      {correcting && sessionId ? (
        <GlassPopover kinRef={paneRef} open anchor={correcting.anchor} label="编辑记忆" onClose={() => setCorrecting(null)}>
          <Correction onLeave={() => setCorrecting(null)} save={async (correction) => {
            await postChatMessageMemory({ sessionId, messageId: correcting.messageId, action: 'correct', correction })
            setCorrecting(null)
            pushToast({ message: WORDS.memoryDone.correct, icon: 'check' })
          }} />
        </GlassPopover>
      ) : null}
      {viewing ? <Viewer {...viewing} onClose={() => setViewing(null)} /> : null}
    </>
  )
}
