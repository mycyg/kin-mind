/**
 * KIN's own chat box over her desktop session: the session's live event window from DSH's client
 * store, drawn as a messenger. Her words stream in as she types them; what she hands to helpers or
 * looks up shows as a small note between the bubbles. Pictures and files go to her the way DSH's
 * own composer sends them: a picture as its bytes in the prompt, any other file staged on the host first.
 * What is said into the microphone is written out on her host and lands in the box, to be looked over before sending.
 */
import { KinWordmark } from './lg/art/index.js'
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISession, ISessions, PendingSubmission, SessionBinding, SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PromptContentPart } from '@deepseek-ai/dsh-api-session-controller/types'
import type { FileAttachmentRef, ImageAttachmentLimits, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { answerText } from '../model-output.js'
import { stripInternalMarkers } from '../compaction-text.js'
import { extractClientKinRefs, replaceSensitiveRefs, useApi, useSensitiveRefs, type ElsewhereTurn } from './api.js'
import { ArrowDown, Check, ChevronDown, Close, Copy, Expand, Headphones, Heart, Helper, Pause, Play, Stop } from './icons.js'
import { Orb } from './Orb.js'
import { copyText, RichText } from './RichText.js'
import { isTurnCompletionEvent, sendKeyOf } from './threadLedger.js'
import { SecondOpinion } from './SecondOpinion.js'
import type { OpinionSelection } from '../steward/swarm-contracts.js'
import { summarizeToolStep, summarizeToolSteps, type ToolStepSummary } from './lg/words/tools.js'
import { clock, day } from './time.js'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    kin: unknown
  }
}

/** A picture in a person's bubble: a preview already in the browser, or one DSH keeps, read from her session. */
interface Shot { url?: string; stored?: ImageAttachmentRef; width?: number; height?: number }
/** A bubble's picture opened large. */
interface Viewing { src: string; alt: string }
/** Words her page starts a message with; each new id puts them in again. */
interface Seed { text: string; id: number }

type Item =
  | { kind: 'day'; key: string; label: string }
  | { kind: 'me'; key: string; text: string; at: number; pictures: Shot[]; files: { name: string; bytes: number }[]; pending?: boolean; via?: string }
  | { kind: 'kin'; key: string; seq: number; text: string; at: number; selection?: OpinionSelection; live?: boolean; sensitive?: boolean; resolving?: boolean; media?: { kind: 'image' | 'voice'; file: string } }
  | { kind: 'act'; key: string; id: string; name: string; arguments: string; at: number; resultText?: string; isError?: boolean; durationMs?: number }

type DisplayRow =
  | { kind: 'day'; key: string; label: string }
  | { kind: 'act-group'; key: string; headline: string; acts: ToolStepSummary[] }
  | { kind: 'me'; key: string; text: string; at: number; pictures: Shot[]; files: { name: string; bytes: number }[]; pending?: boolean; via?: string; first: boolean }
  | (Extract<Item, { kind: 'kin' }> & { first: boolean })

function groupRows(items: Item[], resolved: Readonly<Record<string, string>>): DisplayRow[] {
  const rows: DisplayRow[] = []
  let i = 0
  while (i < items.length) {
    const item = items[i]!
    if (item.kind === 'day') {
      rows.push(item)
      i++
      continue
    }
    if (item.kind === 'act') {
      const acts: ToolStepSummary[] = []
      while (i < items.length && items[i]!.kind === 'act') {
        const cur = items[i] as Extract<Item, { kind: 'act' }>
        const step = summarizeToolStep({ ...cur, arguments: replaceSensitiveRefs(cur.arguments, resolved, '…'),
          resultText: cur.resultText == null ? undefined : replaceSensitiveRefs(cur.resultText, resolved) })
        if (step.status === 'done' && step.summary === '动手做了点事') step.summary = actOf(cur.name, cur.arguments, resolved)
        acts.push(step)
        i++
      }
      rows.push({ kind: 'act-group', key: 'ag:' + item.key, acts, headline: summarizeToolSteps(acts).headline })
      continue
    }
    const prev = items[i - 1]
    rows.push({ ...item, first: prev?.kind !== item.kind })
    i++
  }
  return rows
}

/** A file DSH has staged for her session: the receipt a prompt cites, and what it keeps. */
interface Staged { receiptId: Extract<PromptContentPart, { type: 'file' }>['receiptId']; file: FileAttachmentRef }
/** Something picked for the next message. A picture goes as its bytes; any other file is staged on the host as soon as it is picked. */
type Draft =
  | { kind: 'image'; id: number; file: File; url: string; width: number; height: number }
  | { kind: 'file'; id: number; file: File; stop: AbortController; staged?: Staged }
/** The part of DSH's upload service (`fileUpload`, mounted beside `sessions`) the chat uses. */
interface FileUpload {
  upload(sessionId: SessionId, data: Blob, name?: string, signal?: AbortSignal): Promise<{ ok: true; value: Staged } | { ok: false }>
}

const CHANNELS: Record<string, string> = { wechat: '微信', feishu: '飞书', group: '群聊' }
const SUGGESTIONS = ['今天过得怎么样？', '你在想什么呀', '帮我查点东西']
/** The pictures DSH admits (its ImageMediaType); anything else goes as a file. */
const IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
/** Why DSH turned down a message with something attached, in her page's words; any other refusal keeps DSH's own. */
const REFUSED: Record<string, string> = { MODEL_DOES_NOT_SUPPORT_IMAGES: '她现在用的模型看不了图片', FILE_NOT_STAGED: '文件得重新选一下' }
/** Drafts made so far, for telling them apart. */
let drafted = 0
/** Longest a recording runs before it stops by itself and is heard: a couple of MB, far inside a route's body cap. */
const LONGEST = 120_000

interface Observable<T> { getSnapshot(): T; subscribe(fn: () => void): () => void }
/** The parts of the session's client snapshots the chat reads. */
interface EventWindow { readonly entries: readonly SessionEventLikeEntry[]; readonly hasMore: boolean }
interface SessionView {
  readonly pendingSubmissions: readonly PendingSubmission[]
  readonly running: boolean
  readonly openState: 'cold' | 'loading' | 'open' | 'error'
  readonly loadingOlder: boolean
  readonly lastAgentError: string | null
  readonly promptError: { readonly error: { readonly message: string; readonly details?: { readonly reason?: string } } } | null
}
const NOTHING: Observable<undefined> = { getSnapshot: () => undefined, subscribe: () => () => {} }

function useObservable<T>(source: Observable<T> | undefined): T | undefined {
  const target = (source ?? NOTHING) as Observable<T | undefined>
  const subscribe = useCallback((fn: () => void) => target.subscribe(fn), [target])
  const read = useCallback(() => target.getSnapshot(), [target])
  return useSyncExternalStore(subscribe, read)
}

export function createChat(ctx: Context) {
  /** The session's shared client binding, held while the chat is on screen. */
  function useBinding(sessionId: string | undefined) {
    const [binding, setBinding] = useState<SessionBinding>()
    useEffect(() => {
      if (!sessionId) return
      const controller = new AbortController()
      // The page's `sessions` is the client store; the host's declaration of the same name does not apply here.
      const sessions = ctx.sessions as unknown as ISessions
      const reference = sessions.retain(sessionId as SessionId, { source: 'kin', signal: controller.signal })
      let held = true
      reference.ready.then((value) => { if (held) setBinding(value) }, () => {})
      return () => {
        held = false
        controller.abort()
        reference.release()
        setBinding(undefined)
      }
    }, [sessionId])
    return binding
  }

  return function Chat({ sessionId, warmth, seed, onSpeakingChange, mode, visible = mode !== 'hidden', onUnreadChange,
    onExpandFull, onCloseDrawer, backToLabel, onBackFromFull, status, speaking }: {
    visible?: boolean
    mode?: 'hidden' | 'drawer' | 'full'
    onUnreadChange?: (count: number) => void
    onExpandFull?: () => void
    onCloseDrawer?: () => void
    backToLabel?: string
    onBackFromFull?: () => void
    status?: string
    speaking?: boolean
    sessionId: string | undefined; warmth: number; seed?: Seed; onSpeakingChange?: (speaking: boolean) => void
  }) {
    const binding = useBinding(sessionId)
    const events = useObservable(binding?.eventSource as Observable<EventWindow> | undefined)
    const session = useObservable(binding?.session as Observable<SessionView> | undefined)
    const rawItems = useMemo(() => assemble(events?.entries ?? [], session?.pendingSubmissions ?? [], binding?.sessionId),
      [events, session?.pendingSubmissions, binding?.sessionId])
    const [reviewing, setReviewing] = useState<string>()
    const elsewhere = useApi<{ turns: ElsewhereTurn[] }>('api/kin/elsewhere', 30_000)
    const { resolved, resolve } = useSensitiveRefs([
      ...rawItems.map(item => item.kind === 'act' ? item.arguments : item.kind === 'day' ? undefined : item.text),
      ...(elsewhere.data?.turns ?? []).map(turn => turn.text),
    ])
    const items = useMemo(() => rawItems.map((item): Item => {
      if (item.kind === 'act' || item.kind === 'day') return item
      const refs = extractClientKinRefs(item.text)
      if (!refs.length) return item
      const text = resolve(item.text)
      return item.kind === 'kin'
        ? { ...item, text, sensitive: true, resolving: refs.some(ref => !(ref in resolved)) }
        : { ...item, text }
    }), [rawItems, resolved, resolve])
    const rows = useMemo(() => groupRows(items, resolved), [items, resolved])
    const running = session?.running ?? false
    const typing = running && items.at(-1)?.kind !== 'kin'

    const [drafts, setDrafts] = useState<Draft[]>([])
    const [notice, setNotice] = useState<string>()
    const [dropping, setDropping] = useState(false)
    const [viewing, setViewing] = useState<Viewing>()
    const [atBottom, setAtBottom] = useState(true)
    const [unreadCount, setUnreadCount] = useState(0)
    useEffect(() => { onUnreadChange?.(unreadCount) }, [unreadCount, onUnreadChange])
    const [elsewhereOpen, setElsewhereOpen] = useState(false)
    // The microphone shows only where her host can write out what is said (channels/index.ts).
    const hear = useApi<{ hearing: boolean }>('api/kin/hear')
    const hearing = hear.data?.hearing ?? false
    useEffect(() => {
      const refresh = () => void hear.reload()
      window.addEventListener('kin-voice-config', refresh)
      return () => window.removeEventListener('kin-voice-config', refresh)
    }, [hear.reload])
    const elsewhereTurns = useMemo(() => (elsewhere.data?.turns ?? []).map(turn => ({ ...turn, text: resolve(turn.text) })), [elsewhere.data, resolve])
    // A file still on its way to the host holds the message back.
    const waiting = drafts.some((draft) => draft.kind === 'file' && !draft.staged)
    // Read without `inject`, so the chat still opens where the service is not mounted: pictures only then.
    const upload: FileUpload | undefined = ctx.get('fileUpload')
    // Previews of the pictures picked here; cleaned up after settling, on session switch, or on unmount.
    const previews = useRef(new Set<string>())
    const revokeTimers = useRef(new Set<number>())
    const draftsRef = useRef<Draft[]>([])
    draftsRef.current = drafts
    const sessionIdRef = useRef(sessionId)
    sessionIdRef.current = sessionId
    const mountedRef = useRef(true)
    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        draftsRef.current.forEach((d) => { if (d.kind === 'file') d.stop.abort() })
        revokeTimers.current.forEach((id) => window.clearTimeout(id))
        revokeTimers.current.clear()
        previews.current.forEach((url) => URL.revokeObjectURL(url))
        previews.current.clear()
      }
    }, [])
    useEffect(() => {
      return () => {
        draftsRef.current.forEach((d) => { if (d.kind === 'file') d.stop.abort() })
        revokeTimers.current.forEach((id) => window.clearTimeout(id))
        revokeTimers.current.clear()
        previews.current.forEach((url) => URL.revokeObjectURL(url))
        previews.current.clear()
        setDrafts([])
        setUnreadCount(0)
      }
    }, [sessionId])

    const list = useRef<HTMLDivElement>(null)
    const stream = useRef<HTMLDivElement>(null)
    const pinned = useRef(true)
    const scrollingToBottom = useRef(false)
    const syncBottom = (element: HTMLDivElement) => {
      const near = element.scrollHeight - element.scrollTop - element.clientHeight < 64
      if (scrollingToBottom.current && !near) return
      scrollingToBottom.current = false
      pinned.current = near
      setAtBottom(near)
      if (near) setUnreadCount(0)
    }
    const olderAnchor = useRef<{ distFromBottom: number; firstKey?: string; loading: boolean } | null>(null)
    useLayoutEffect(() => {
      const element = list.current
      if (!visible || !element) return
      if (olderAnchor.current) {
        const { distFromBottom, firstKey, loading } = olderAnchor.current
        if (items[0]?.key !== firstKey) {
          element.scrollTop = element.scrollHeight - distFromBottom
          olderAnchor.current = null
        } else if (!loading) {
          olderAnchor.current = null
        }
      } else if (pinned.current) {
        element.scrollTop = element.scrollHeight
      }
      syncBottom(element)
    }, [items, typing, drafts.length, visible, mode])
    useLayoutEffect(() => {
      const element = list.current
      if (!visible || !element || !stream.current || typeof ResizeObserver === 'undefined') return
      const observer = new ResizeObserver(() => {
        if (pinned.current && !scrollingToBottom.current) element.scrollTop = element.scrollHeight
        syncBottom(element)
      })
      observer.observe(element)
      observer.observe(stream.current)
      return () => observer.disconnect()
    }, [visible])
    useEffect(() => {
      if (visible && pinned.current) setUnreadCount(0)
    }, [visible])

    const loadOlder = () => {
      if (!list.current || !binding) return
      olderAnchor.current = {
        distFromBottom: list.current.scrollHeight - list.current.scrollTop,
        firstKey: items[0]?.key,
        loading: true,
      }
      void binding.session.loadOlder().finally(() => {
        if (olderAnchor.current) olderAnchor.current.loading = false
      })
    }

    /** What was picked, pasted or dropped, readied for the next message: pictures within what her session admits, other files staged on the host. */
    const attach = async (files: File[]) => {
      if (!binding || !files.length) return
      const activeSession = sessionIdRef.current
      setNotice(undefined)
      const limits = binding.session.projections.faceOf('imageLimits').getSnapshot() as ImageAttachmentLimits | undefined
      const pictures = [...drafts.flatMap((draft) => (draft.kind === 'image' ? [draft.file] : [])), ...files.filter((file) => IMAGE_TYPES.includes(file.type))]
      if (limits && pictures.length > limits.maxImagesPerMessage) return setNotice(`一条消息最多带 ${limits.maxImagesPerMessage} 张图片`)
      if (limits && (pictures.some((file) => file.size > limits.maxImageBytes) || pictures.reduce((sum, file) => sum + file.size, 0) > limits.maxMessageImageBytes)) {
        return setNotice(`图片太大了：一张别超过 ${sizeOf(limits.maxImageBytes)}，一条消息别超过 ${sizeOf(limits.maxMessageImageBytes)}`)
      }
      for (const file of files) {
        if (IMAGE_TYPES.includes(file.type)) {
          // Its size is known before a bubble shows it, and one that will not open is turned away here rather than by the host.
          const url = URL.createObjectURL(file)
          const probe = new Image()
          probe.src = url
          if (await probe.decode().then(() => true, () => false)) {
            if (!mountedRef.current || sessionIdRef.current !== activeSession) {
              URL.revokeObjectURL(url)
              return
            }
            previews.current.add(url)
            const draft: Draft = { kind: 'image', id: ++drafted, file, url, width: probe.naturalWidth, height: probe.naturalHeight }
            setDrafts((now) => [...now, draft])
          } else {
            URL.revokeObjectURL(url)
            if (mountedRef.current && sessionIdRef.current === activeSession) setNotice(`「${file.name}」打不开，换一张试试`)
          }
        } else if (upload) {
          const draft: Extract<Draft, { kind: 'file' }> = { kind: 'file', id: ++drafted, file, stop: new AbortController() }
          setDrafts((now) => [...now, draft])
          void upload.upload(binding.sessionId, file, file.name || undefined, draft.stop.signal).catch(() => undefined).then((result) => {
            if (!mountedRef.current || draft.stop.signal.aborted || sessionIdRef.current !== activeSession) return
            if (result?.ok) return setDrafts((now) => now.map((it) => (it.id === draft.id ? { ...draft, staged: result.value } : it)))
            setDrafts((now) => now.filter((it) => it.id !== draft.id))
            setNotice(`「${file.name}」没传上去，再试一次吧`)
          })
        } else {
          setNotice('现在只能给她看图片')
        }
      }
    }

    const discard = (draft: Draft) => {
      setDrafts((now) => now.filter((it) => it.id !== draft.id))
      if (draft.kind === 'file') return draft.stop.abort()
      previews.current.delete(draft.url)
      URL.revokeObjectURL(draft.url)
    }

    /** Takes a message, or answers false when it cannot yet (her session still opening), so the box keeps it. */
    const send = (text: string, refused?: () => void): boolean => {
      if (!binding || waiting || !(text.trim() || drafts.length)) return false
      pinned.current = true
      setAtBottom(true)
      if (visible) setUnreadCount(0)
      const going = drafts
      setDrafts([])
      return submit(text, going, () => {
        setDrafts(now => [...going, ...now])
        refused?.()
      })
    }

    const submit = (text: string, going: Draft[], onFailure?: () => void): boolean => {
      if (!binding || (!going.length && !text.trim())) return false
      const goingImageUrls = going.flatMap((d) => (d.kind === 'image' ? [d.url] : []))
      setNotice(undefined)
      // While she is busy, what is said reaches her at her next step instead of waiting for the whole turn.
      const mode = running ? 'steer' : 'queue'
      const session: ISession = binding.session
      let restored = false
      const restore = () => {
        if (restored) return
        restored = true
        onFailure?.()
      }
      const handle = session.beginSubmission({
        mode, text,
        attachments: going.map((draft) => draft.kind === 'image'
          ? { type: 'image', value: { previewUrl: draft.url, name: draft.file.name || undefined, width: draft.width, height: draft.height } }
          : { type: 'file', value: draft.staged!.file }),
        // Turned down (her model cannot take pictures, say) or dropped before she read it: back into the box, not lost.
        onRetire: (end) => {
          if (end.reason === 'failed') { restore(); return }
          if (goingImageUrls.length) {
            const id = window.setTimeout(() => {
              revokeTimers.current.delete(id)
              for (const url of goingImageUrls) {
                if (previews.current.delete(url)) URL.revokeObjectURL(url)
              }
            }, 1500)
            revokeTimers.current.add(id)
          }
        },
      })
      void (async () => {
        let stage: 'read' | 'send' = 'read'
        try {
          const parts = await Promise.all(going.map(async (draft): Promise<PromptContentPart> => draft.kind === 'image'
            ? { type: 'image', mediaType: draft.file.type as ImageMediaType, data: await base64Of(draft.file), name: draft.file.name || undefined }
            : { type: 'file', receiptId: draft.staged!.receiptId }))
          stage = 'send'
          await session.prompt([...parts, ...(text ? [{ type: 'text' as const, text }] : [])], mode, undefined, handle.requestId)
        } catch {
          handle.abandon()
          restore()
          setNotice(stage === 'read' ? '图片读不出来了，重新选一下吧' : '消息没发出去，再试一次吧')
        }
      })()
      return true
    }

    const ready = binding && session?.openState === 'open'
    const refusal = session?.promptError?.error

    // Unfocused desktop notification and scrolled-up unread count when a new committed message from KIN arrives.
    const seenKinRef = useRef(-1)
    const readySessionRef = useRef<string | undefined>(undefined)
    useEffect(() => { readySessionRef.current = undefined; seenKinRef.current = -1 }, [sessionId])
    const latestCommittedKin = useMemo(
      () => [...items].reverse().find((it): it is Extract<Item, { kind: 'kin' }> => it.kind === 'kin' && !it.live && Boolean(it.text.trim())),
      [items],
    )
    useEffect(() => {
      if (!ready || !sessionId) return
      const sequence = latestCommittedKin ? latestCommittedKin.seq : -1
      if (readySessionRef.current !== sessionId) {
        readySessionRef.current = sessionId
        seenKinRef.current = sequence
        return
      }
      if (!latestCommittedKin || sequence <= seenKinRef.current) return
      const previous = seenKinRef.current
      seenKinRef.current = sequence
      if (!visible || !pinned.current) {
        // A reconnect may deliver several events, each containing multiple text blocks.
        const added = new Set<number>()
        for (const item of items) {
          if (item.kind !== 'kin' || item.live || !item.text.trim()) continue
          if (item.seq > previous) added.add(item.seq)
        }
        setUnreadCount(n => n + added.size)
      }
      let muted = false
      try { muted = typeof localStorage !== 'undefined' && localStorage.getItem('kin:desktop-notify-muted') === '1' } catch { /* ignore */ }
      if (!muted && (document.hidden || !document.hasFocus()) && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const note = new Notification('KIN', { body: latestCommittedKin.sensitive ? '有一条新消息' : latestCommittedKin.text.slice(0, 140), tag: 'kin-chat' })
        note.onclick = () => { window.focus(); note.close() }
      }
    }, [ready, sessionId, latestCommittedKin?.key, visible])

    const latestKinKey = latestCommittedKin?.key
    const latestKinText = latestCommittedKin?.resolving ? undefined : latestCommittedKin?.text
    const elsewhereChannels = useMemo(
      () => [...new Set(elsewhereTurns.map((t) => CHANNELS[t.channel.split(':')[0]!] ?? t.channel))].join(' / '),
      [elsewhereTurns],
    )

    return (
      <div className="kin-chat" data-mode={mode} onKeyDown={event => {
        if (event.key === 'Escape' && elsewhereOpen) {
          event.stopPropagation()
          setElsewhereOpen(false)
        }
      }} onDragEnter={(event) => { if (binding && event.dataTransfer.types.includes('Files')) setDropping(true) }}>
        {mode ? (
          <header className="kin-chat-head">
            <Orb size={38} warmth={warmth} speaking={speaking} />
            <div className="kin-who"><strong><KinWordmark /></strong><span>{status}</span></div>
            {mode === 'drawer' ? <>
              <button type="button" className="kin-icon-btn" aria-label="展开全屏" title="展开全屏" onClick={onExpandFull}><Expand size={18} /></button>
              <button type="button" className="kin-icon-btn" aria-label="关闭聊天" onClick={onCloseDrawer}><Close size={18} /></button>
            </> : mode === 'full' && backToLabel ? (
              <button type="button" className="kin-btn" onClick={onBackFromFull}>← {backToLabel}</button>
            ) : null}
          </header>
        ) : null}
        {elsewhereTurns.length || hearing ? (
          <div className="kin-chat-bar">
            {elsewhereTurns.length ? (
              <div className="kin-elsewhere">
                <button type="button" className="kin-elsewhere-toggle" aria-expanded={elsewhereOpen} onClick={() => setElsewhereOpen((v) => !v)}>
                  <span>最近在{elsewhereChannels}聊过 · {elsewhereTurns.length} 条</span>
                  <ChevronDown size={13} className={elsewhereOpen ? 'kin-rot' : undefined} />
                </button>
              </div>
            ) : <span />}
            {hearing ? (
              <VoiceCompanion ready={Boolean(ready)} running={running} latestKinKey={latestKinKey} latestKinText={latestKinText}
                lastAgentError={session?.lastAgentError}
                onSend={(text, refused) => submit(text, [], refused)} onSpeakingChange={onSpeakingChange} onNotice={setNotice} />
            ) : null}
          </div>
        ) : null}
        {elsewhereOpen && elsewhereTurns.length ? (
          <div className="kin-elsewhere-list" aria-label="其他渠道最近对话">
            {elsewhereTurns.map((t) => (
              <div key={t.id} className="kin-elsewhere-item">
                <span className="kin-tag">{CHANNELS[t.channel.split(':')[0]!] ?? t.channel}</span>
                <span className="kin-elsewhere-who">{t.role === 'assistant' ? '她' : '你'}</span>
                <span className="kin-elsewhere-text">{t.text.length > 84 ? t.text.slice(0, 84) + '…' : t.text}</span>
                {t.at ? <time className="kin-dim">{clock(new Date(t.at).getTime())}</time> : null}
              </div>
            ))}
          </div>
        ) : null}
        <div className="kin-chat-body">
          <div className="kin-chat-list" ref={list}
            onWheel={() => { scrollingToBottom.current = false }}
            onTouchStart={() => { scrollingToBottom.current = false }}
            onScroll={(event) => {
              if (!visible) return
              syncBottom(event.currentTarget)
            }}>
            <div className="kin-chat-stream" ref={stream}>
              {events?.hasMore ? (
                <button type="button" className="kin-older" onClick={loadOlder} disabled={session?.loadingOlder}>
                  {session?.loadingOlder ? '在翻以前的聊天…' : '看看更早的聊天'}
                </button>
              ) : null}
              {ready && items.length === 0 ? <Hello warmth={warmth} onPick={send} /> : null}
              {!ready ? (session?.openState === 'error'
                ? <div className="kin-chat-wait">聊天记录没打开，稍后再试试</div>
                : (
                  <div className="kin-chat-skeletons" aria-label="正在打开和她的聊天">
                    <span className="kin-skel-bubble" data-from="kin" style={{ width: '58%' }} />
                    <span className="kin-skel-bubble" data-from="me" style={{ width: '42%' }} />
                    <span className="kin-skel-bubble" data-from="kin" style={{ width: '68%' }} />
                    <span className="kin-skel-bubble" data-from="me" style={{ width: '36%' }} />
                  </div>
                )) : null}
              {rows.map((row) => {
                if (row.kind === 'day') return <div key={row.key} className="kin-day"><span>{row.label}</span></div>
                if (row.kind === 'act-group') return (
                  <details key={row.key} className="kin-act-group">
                    <summary className="kin-act-toggle"><Helper size={14} />{row.headline}<ChevronDown size={12} /></summary>
                    <div className="kin-act-sublist">
                      {row.acts.map((act, i) => <div key={act.id ?? i}>
                        <span>{act.summary} · {{ running: '进行中', done: '已完成', error: '失败' }[act.status]}{act.durationMs != null && ' · ' + act.durationMs + ' ms'}</span>
                        <pre>{act.name} {act.arguments}{act.detail && '\n' + act.detail}</pre>
                      </div>)}
                    </div>
                  </details>
                )
                const attached = row.kind === 'me' && row.pictures.length + row.files.length > 0
                const canCopy = Boolean(row.text.trim()) && !(row.kind === 'kin' && row.live)
                const selection = row.kind === 'kin' && !row.live && !row.media && !row.resolving && canCopy
                  && row.selection?.sessionId === sessionId ? row.selection : undefined
                const reviewKey = selection && JSON.stringify(selection)
                const choosing = !!reviewKey && reviewing === reviewKey
                return (
                  <Fragment key={row.key}>
                    <div className="kin-msg" data-from={row.kind} data-first={row.first ? '' : undefined}
                      data-pending={row.kind === 'me' && row.pending ? '' : undefined}>
                      {row.kind === 'kin' ? (row.first ? <Orb size={28} warmth={warmth} /> : <span className="kin-msg-gap" />) : null}
                      <div className="kin-bubble" title={clock(row.at)} data-attached={attached ? '' : undefined}>
                        {row.kind === 'me' && row.via ? <span className="kin-via">{row.via}</span> : null}
                        {row.kind === 'me' && attached ? <Attached pictures={row.pictures} files={row.files} text={row.text} session={binding?.session} onView={setViewing} />
                          : row.kind === 'kin' && row.media ? <Media {...row.media} words={row.text} onView={setViewing} /> : <RichText text={row.text} />}
                      </div>
                      <span className="kin-msg-meta">
                        {row.kind === 'me' && row.pending ? <span role="status">发送中…</span> : null}
                        {canCopy ? <CopyMsgBtn text={row.text} /> : null}
                        {selection && <button type="button" className="kin-msg-copy" aria-label="叫别的 Agent 看看"
                          title="叫别的 Agent 看看" aria-expanded={choosing}
                          onClick={() => setReviewing(choosing ? undefined : reviewKey)}><Helper size={14} /></button>}
                        <time className="kin-msg-time">{clock(row.at)}</time>
                      </span>
                    </div>
                    {visible && selection && <SecondOpinion key={reviewKey} selection={selection} choosing={choosing}
                      close={() => setReviewing(current => current === reviewKey ? undefined : current)} />}
                  </Fragment>
                )
              })}
              {typing ? (
                <div className="kin-msg" data-from="kin" data-first="">
                  <Orb size={28} warmth={warmth} />
                  <div className="kin-bubble kin-typing" aria-label="KIN 正在想"><i /><i /><i /></div>
                </div>
              ) : null}
              {!running && session?.lastAgentError ? <div className="kin-chat-error">她刚才没能说出来：{session.lastAgentError}</div> : null}
            </div>
          </div>
          {!atBottom && items.length > 0 ? (
            <button type="button" className="kin-to-bottom kin-glass" onClick={() => {
              pinned.current = true
              scrollingToBottom.current = true
              setAtBottom(true)
              setUnreadCount(0)
              const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
              list.current?.scrollTo({ top: list.current.scrollHeight, behavior: reduced ? 'auto' : 'smooth' })
            }}>
              <ArrowDown size={14} /> {unreadCount > 0 ? `${unreadCount} 条新消息` : '回到底部'}
            </button>
          ) : null}
        </div>
        <Composer visible={visible} running={running} drafts={drafts} waiting={waiting} picturesOnly={!upload} hearing={hearing} seed={seed}
          onAttach={attach} onDiscard={discard} onSend={send} onStop={() => void binding?.session.cancel()} onNotice={setNotice}
          error={notice ?? (refusal ? `没发出去：${REFUSED[refusal.details?.reason ?? ''] ?? refusal.message}` : undefined)} />
        {dropping ? (
          // The veil takes the drag once it is up, so leaving it is leaving the chat.
          <div className="kin-drop" onDragOver={(event) => event.preventDefault()} onDragLeave={() => setDropping(false)}
            onDrop={(event) => {
              event.preventDefault()
              setDropping(false)
              void attach([...event.dataTransfer.files])
            }}>
            <span><i><Clip size={16} /></i>松手，就给她看</span>
          </div>
        ) : null}
        {viewing ? <Viewer {...viewing} onClose={() => setViewing(undefined)} /> : null}
      </div>
    )
  }
}

function Hello({ warmth, onPick }: { warmth: number; onPick: (text: string) => void }) {
  return (
    <div className="kin-hello">
      <Orb size={64} warmth={warmth} />
      <p>和 KIN 打个招呼吧</p>
      <div className="kin-hello-picks">
        {SUGGESTIONS.map((text) => <button type="button" key={text} className="kin-chip" onClick={() => onPick(text)}>{text}</button>)}
      </div>
    </div>
  )
}

function CopyMsgBtn({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number>()
  useEffect(() => () => { if (timer.current !== undefined) window.clearTimeout(timer.current) }, [])
  return (
    <button type="button" className="kin-msg-copy" aria-label={copied ? '已复制消息' : '复制消息'} title={copied ? '已复制' : '复制'}
      onClick={() => {
        void copyText(stripInternalMarkers(text)).then((ok) => {
          if (!ok) return
          setCopied(true)
          if (timer.current !== undefined) window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => { timer.current = undefined; setCopied(false) }, 1600)
        })
      }}>
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </button>
  )
}

function Composer({ visible, running, drafts, waiting, picturesOnly, hearing, seed, onAttach, onDiscard, onSend, onStop, onNotice, error }: {
  visible: boolean; running: boolean; drafts: Draft[]; waiting: boolean; picturesOnly: boolean; hearing: boolean; seed?: Seed
  onAttach: (files: File[]) => void; onDiscard: (draft: Draft) => void
  onSend: (text: string, refused: () => void) => boolean; onStop: () => void; onNotice: (notice?: string) => void; error?: string
}) {
  const [text, setText] = useState('')
  const box = useRef<HTMLTextAreaElement>(null)
  const canFocus = useRef(visible)
  canFocus.current = visible
  const usedSeed = useRef<number>()
  const picker = useRef<HTMLInputElement>(null)
  // Auto-grow fallback where CSS `field-sizing: content` is unsupported (Safari/Firefox).
  useLayoutEffect(() => {
    const el = box.current
    if (!el || (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content'))) return
    el.style.height = 'auto'
    el.style.height = Math.min(160, el.scrollHeight) + 'px'
  }, [text, visible])
  // Words put in from elsewhere go onto the box at once too, so the caret has its place before React renders them.
  const place = (next: string, caret: number) => {
    setText(next)
    const area = box.current!
    area.value = next
    if (canFocus.current) area.focus()
    area.setSelectionRange(caret, caret)
  }
  // Her page's seed starts the message; what was already written moves down a line rather than being lost.
  useEffect(() => {
    if (!seed || seed.id === usedSeed.current || !visible) return
    usedSeed.current = seed.id
    const now = box.current!.value
    place(now.trim() ? `${seed.text}\n${now}` : seed.text, seed.text.length)
  }, [seed?.id, visible])
  // What the microphone heard joins the end (a space only between Latin words), for a look before it is sent.
  const heard = (words: string) => {
    const now = box.current!.value
    const next = now + (!now || /[\s\u3000-\u9fff\uff00-\uffef]$/.test(now) ? '' : ' ') + words
    place(next, next.length)
  }
  const empty = !text.trim() && !drafts.length
  const submit = () => {
    if (empty || waiting) return
    const said = text.trim()
    // A message turned down comes back with its words, above whatever has been written since;
    // one the chat could not take yet stays where it is.
    if (onSend(said, () => setText((now) => (said && now.trim() ? `${said}\n${now}` : now || said)))) setText('')
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      submit()
    }
  }
  const attachLabel = picturesOnly ? '给她看图片' : '给她看图片或文件'
  return (
    <div className="kin-composer">
      {error ? <div className="kin-composer-error">{error}</div> : null}
      <div className="kin-composer-box">
        {drafts.length ? (
          <div className="kin-drafts">
            {drafts.map((draft) => (
              <div key={draft.id} className="kin-draft" data-staging={draft.kind === 'file' && !draft.staged ? '' : undefined}>
                {draft.kind === 'image' ? <img src={draft.url} alt={draft.file.name} />
                  : <FileChip name={draft.file.name} note={draft.staged ? sizeOf(draft.file.size) : '正在送过去…'} />}
                <button type="button" className="kin-draft-remove" onClick={() => onDiscard(draft)} aria-label={`不发「${draft.file.name}」了`}><Close size={11} /></button>
              </div>
            ))}
          </div>
        ) : null}
        <button type="button" className="kin-attach" onClick={() => picker.current?.click()} aria-label={attachLabel} title={attachLabel}><Clip size={18} /></button>
        <input ref={picker} type="file" multiple hidden accept={picturesOnly ? IMAGE_TYPES.join(',') : undefined}
          onChange={(event) => {
            onAttach([...(event.target.files ?? [])])
            event.target.value = ''
          }} />
        <textarea ref={box} rows={1} value={text} placeholder="和 KIN 说点什么…" aria-label="给 KIN 的消息"
          onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown}
          onPaste={(event) => onAttach([...event.clipboardData.files])} />
        {hearing ? <Mic onHeard={heard} onNotice={onNotice} /> : null}
        {running && empty ? (
          <button type="button" className="kin-send" data-stop="" onClick={onStop} aria-label="让她先停一下"><Stop size={14} /></button>
        ) : (
          <button type="button" className="kin-send" onClick={submit} aria-label="发送" data-empty={empty || waiting ? '' : undefined}><Heart size={16} /></button>
        )}
      </div>
    </div>
  )
}

/**
 * The microphone: press to speak, press again and her host writes out what was said into the box; never sent by
 * itself. A recording stops by itself at LONGEST. Whatever the browser records goes as it is; the host reads it.
 */
export function Mic({ onHeard, onNotice }: { onHeard: (words: string) => void; onNotice: (notice?: string) => void }) {
  const [phase, setPhase] = useState<'asking' | 'recording' | 'hearing'>()
  const [seconds, setSeconds] = useState(0)
  const recorder = useRef<MediaRecorder>()
  const abortRef = useRef<AbortController>()
  const stop = () => { if (recorder.current?.state === 'recording') recorder.current.stop() }
  // While it records, the seconds go by, up to the longest.
  useEffect(() => {
    if (phase !== 'recording') return
    const started = Date.now()
    setSeconds(0)
    const tick = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 250)
    const cap = setTimeout(stop, LONGEST)
    return () => {
      clearInterval(tick)
      clearTimeout(cap)
    }
  }, [phase])
  // Leaving the screen lets go of the microphone, one granted only afterwards too; what was being said is not heard.
  const gone = useRef(false)
  useEffect(() => {
    gone.current = false
    return () => {
      gone.current = true
      abortRef.current?.abort()
      abortRef.current = undefined
      if (!recorder.current) return
      recorder.current.ondataavailable = null
      recorder.current.onstop = null
      try { if (recorder.current.state !== 'inactive') recorder.current.stop() } catch { /* ignore */ }
      recorder.current.stream.getTracks().forEach((track) => track.stop())
      recorder.current = undefined
    }
  }, [])

  const start = async () => {
    if (phase) return
    onNotice(undefined)
    setPhase('asking')
    let stream: MediaStream
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('no-media-devices')
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (error) {
      // No mediaDevices at all (a page not on this machine or https) lands here too.
      if (gone.current) return
      const name = (error as Error).name
      setPhase(undefined)
      return onNotice(name === 'NotAllowedError' ? '麦克风没被允许：在系统设置或浏览器里允许后再试试'
        : name === 'NotFoundError' ? '没找到麦克风' : '这里现在用不了麦克风')
    }
    if (gone.current) return stream.getTracks().forEach((track) => track.stop())
    try {
      const take = new MediaRecorder(stream)
      const chunks: Blob[] = []
      take.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data) }
      take.onstop = () => {
        stream.getTracks().forEach((track) => track.stop())
        if (recorder.current === take) recorder.current = undefined
        if (gone.current) return
        void hear(new Blob(chunks, { type: take.mimeType }))
      }
      take.start()
      recorder.current = take
      setPhase('recording')
    } catch {
      stream.getTracks().forEach((track) => track.stop())
      if (!gone.current) {
        setPhase(undefined)
        onNotice('启动录音失败，请重试')
      }
    }
  }

  const hear = async (audio: Blob) => {
    if (gone.current) return
    setPhase('hearing')
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    try {
      if (!audio.size) throw new Error('没录到声音')
      const response = await fetch('api/kin/hear', { method: 'POST', body: audio, signal: controller.signal })
      const answer: { text?: string; error?: string } = await response.json().catch(() => ({}))
      if (gone.current || controller.signal.aborted) return
      if (!response.ok) throw new Error(answer.error ?? `${response.status} ${response.statusText}`)
      if (answer.text?.trim()) onHeard(answer.text.trim())
      else onNotice('没听清说了什么，再说一次吧')
    } catch (error) {
      if (gone.current || controller.signal.aborted) return
      onNotice('没听写出来：' + (error as Error).message)
    } finally {
      if (abortRef.current === controller) abortRef.current = undefined
      if (!gone.current) setPhase(undefined)
    }
  }

  return (
    <button type="button" className="kin-mic" data-phase={phase} disabled={phase === 'asking' || phase === 'hearing'}
      onClick={phase === 'recording' ? stop : () => void start()}
      aria-label={phase === 'recording' ? '说完了' : phase === 'hearing' ? '在听写' : '语音输入'}
      title={phase === 'recording' ? '说完再按一下，最长两分钟' : phase ? undefined : '语音输入，说完再按一下'}>
      {phase === 'recording' ? <><i />{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</>
        : phase === 'hearing' ? '在听写…' : <Microphone size={18} />}
    </button>
  )
}

/** A bubble's picture, large over the chat on a veil of glass. Esc or a click puts it back, and focus returns where it was. */
export function Viewer({ src, alt, onClose }: Viewing & { onClose: () => void }) {
  const close = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    close.current?.focus()
    return () => before?.focus()
  }, [])
  return (
    <div className="kin-viewer" role="dialog" aria-modal="true" aria-label={alt} onClick={onClose}
      onKeyDown={(event) => {
        if (event.key === 'Tab') {
          event.preventDefault()
          close.current?.focus()
          return
        }
        if (event.key !== 'Escape') return
        event.stopPropagation()
        onClose()
      }}>
      <img src={src} alt={alt} onClick={(e) => e.stopPropagation()} />
      <button type="button" ref={close} className="kin-viewer-close" aria-label="收起图片" onClick={(e) => { e.stopPropagation(); onClose() }}><Close size={14} /></button>
    </div>
  )
}

/** What a person sent along with their words: pictures first, then files, then what they said. */
function Attached({ pictures, files, text, session, onView }: {
  pictures: Shot[]; files: { name: string; bytes: number }[]; text: string; session: Pick<ISession, 'readAttachment'> | undefined
  onView: (picture: Viewing) => void
}) {
  return (
    <>
      {pictures.length ? (
        <div className="kin-pictures" data-many={pictures.length > 1 ? '' : undefined}>
          {pictures.map((shot, index) => <Picture key={index} {...shot} alone={pictures.length === 1} session={session} onView={onView} />)}
        </div>
      ) : null}
      {files.map((file, index) => <FileChip key={index} name={file.name} note={sizeOf(file.bytes)} />)}
      {text ? <div className="kin-caption"><RichText text={text} /></div> : null}
    </>
  )
}

/** A picture in a bubble, opened large on a click. One DSH keeps is read through her session into an object URL, let go when the bubble leaves. */
function Picture({ url, stored, width, height, alone, session, onView }: Shot & {
  alone: boolean; session: Pick<ISession, 'readAttachment'> | undefined; onView: (picture: Viewing) => void
}) {
  // undefined while its bytes are on their way, null when they could not be read.
  const [src, setSrc] = useState<string | null | undefined>(url)
  useEffect(() => {
    if (url) { setSrc(url); return }
    if (!stored || !session) return
    let made: string | undefined
    let here = true
    void session.readAttachment(stored).then((result) => {
      if (!here) return
      if (!result.ok) return setSrc(null)
      made = URL.createObjectURL(new Blob([result.value.data as Uint8Array<ArrayBuffer>], { type: stored.mediaType }))
      setSrc(made)
    }).catch(() => { if (here) setSrc(null) })
    return () => {
      here = false
      if (made) URL.revokeObjectURL(made)
    }
  }, [url, stored, session])
  // A lone picture keeps its shape, with its room held before the bytes arrive; several sit as even tiles.
  const room = alone && width && height
    ? { width: Math.round(width * Math.min(1, 260 / width, 300 / height)), aspectRatio: `${width} / ${height}` }
    : undefined
  if (!src) return <i className="kin-picture" style={room}>{src === null ? '图片不见了' : null}</i>
  const alt = stored?.name ?? '图片'
  return (
    <button type="button" className="kin-picture-open" onClick={() => onView({ src, alt })} aria-label={`看大图：${alt}`}>
      <img className="kin-picture" style={room} src={src} alt={alt} />
    </button>
  )
}

/** A file as a small card: what it is called, and how big it is or where it is on its way to. */
function FileChip({ name, note }: { name: string; note: string }) {
  return <span className="kin-file"><i><Sheet size={16} /></i><span><b>{name}</b><small>{note}</small></span></span>
}

/** Her chat's own icons, drawn like the rest (icons.tsx): one stroke weight, round ends, a 24 grid. */
const glyph = (path: string) => function Glyph({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="kin-icon" fill="none" stroke="currentColor"
      strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>
  )
}
const Clip = glyph('M19.5 11.6l-7.3 7.3a4.9 4.9 0 0 1-6.9-6.9l7.6-7.6a3.3 3.3 0 0 1 4.6 4.6l-7.5 7.5a1.6 1.6 0 0 1-2.3-2.3l6.9-6.9')
const Sheet = glyph('M13.5 3.5H8a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V8zM13.5 3.5V8H18')
const Microphone = glyph('M12 3.5a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0v-5a3 3 0 0 1 3-3zM18.5 11a6.5 6.5 0 0 1-13 0M12 17.5v3')

/** A picture's bytes as base64, read the way DSH's own composer reads them. */
function base64Of(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = reader.result as string
      resolve(url.slice(url.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

/** A byte count the way a person reads it. */
function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 ** 2).toFixed(1).replace(/\.0$/, '')} MB`
}

/** The event window as bubbles: what a person said, what she said, and what she did in between. */
function assemble(entries: readonly SessionEventLikeEntry[], pending: readonly PendingSubmission[], sessionId?: string): Item[] {
  const items: Item[] = []
  const calls = new Map<string, Extract<Item, { kind: 'act' }>>()
  const streaming = new Map<string, Extract<Item, { kind: 'kin' }>>()
  const settled = new Set<string>()
  // DSH keeps a reply's live rows until its step ends (a tool may still be running); once the reply of that
  // turn and step is committed, its bubble is the one shown, as in DSH's own chat.
  const committed = new Set(entries.flatMap(({ event }) => (event.type === 'assistant/message' ? [`${event.data.turn}:${event.data.step}`] : [])))
  let lastDay = ''
  let lastAt = 0
  // A new day, or an hour of quiet, starts with the time it is.
  const add = (item: Exclude<Item, { kind: 'day' }>) => {
    const date = day(item.at)
    if (date !== lastDay || item.at - lastAt > 3_600_000) items.push({ kind: 'day', key: 'day:' + item.key, label: `${date} ${clock(item.at)}` })
    lastDay = date
    lastAt = item.at
    items.push(item)
  }
  for (const entry of entries) {
    const at = new Date(entry.event.time).getTime()
    if (entry.type === 'transient') {
      const { attemptId, turn, step, chunk } = entry.event.data
      if (chunk.type !== 'text-delta' || committed.has(`${turn}:${step}`)) continue
      const live = streaming.get(attemptId)
      if (live) live.text += chunk.text
      else {
        const item = { kind: 'kin' as const, seq: -1, key: 'live:' + attemptId, text: chunk.text, at, live: true }
        streaming.set(attemptId, item)
        add(item)
      }
      continue
    }
    const event = entry.event
    if (event.type === 'user/message') {
      const source = event.data.source as { kind: string; rpcId?: string; channel?: string; text?: string; media?: { kind: 'image' | 'voice'; file: string } }
      // What she sent on her own, told to this conversation, and her stickers and voice messages here: hers.
      if (source.kind === 'kin-said' && source.text) add({
        kind: 'kin', seq: event.seq, key: 'e' + event.seq, text: source.text, at, media: source.media,
        selection: sessionId && event.data.id && !source.media
          ? { sessionId, seq: event.seq, messageId: event.data.id, kind: 'kin-said' } : undefined,
      })
      if (source.kind !== 'user' && source.kind !== 'kin-channel') continue
      const content = event.data.content
      const text = textOf(content)
      const pictures = content.flatMap((block) => (block.type === 'image' ? [{ stored: block.attachment, width: block.attachment.width, height: block.attachment.height }] : []))
      const files = content.flatMap((block) => (block.type === 'file' ? [block.attachment] : []))
      if (!text && !pictures.length && !files.length) continue
      // A message sent from here keeps the key of its echo, so its bubble (and a picture's preview) stays put as it settles.
      if (source.rpcId) settled.add(source.rpcId)
      add({
        kind: 'me', key: sendKeyOf({ id: 'e' + event.seq, optimisticId: source.rpcId && 'r' + source.rpcId }), text, pictures, files, at,
        via: source.channel ? CHANNELS[source.channel.split(':')[0]!] : undefined,
      })
    } else if (event.type === 'assistant/message') {
      event.data.message.content.forEach((block, index) => {
        const key = `e${event.seq}:${index}`
        if (block.type === 'text' && answerText(block.text).trim()) add({
          kind: 'kin', seq: event.seq, key, text: answerText(block.text).trim(), at,
          selection: sessionId && event.data.message.id && !event.data.interrupted
            ? { sessionId, seq: event.seq, messageId: event.data.message.id, kind: 'assistant', blockIndex: index } : undefined,
        })
        else if (block.type === 'tool-call') {
          const call = { kind: 'act' as const, key, id: block.id, name: block.name, arguments: block.arguments, at }
          calls.set(event.data.turn + ':' + block.id, call)
          add(call)
        }
      })
    } else if (event.type === 'tool/result') {
      const message = event.data.message
      const call = calls.get(event.data.turn + ':' + (message.source?.callId ?? message.toolCallId))
      if (call) {
        call.durationMs = at - call.at
        call.isError = message.isError
        call.resultText = stripInternalMarkers(textOf(message.content))
      }
    }
  }
  for (const submission of pending) {
    // DSH lets an echo go a frame after its message lands; the message is already above.
    if (settled.has(submission.requestId)) continue
    add({
      kind: 'me', key: 'r' + submission.requestId, text: submission.text, at: submission.time, pending: true,
      pictures: submission.attachments.flatMap((it) => (it.type === 'image' ? [{ url: it.value.previewUrl, width: it.value.width, height: it.value.height }] : [])),
      files: submission.attachments.flatMap((it) => (it.type === 'file' ? [it.value] : [])),
    })
  }
  // Deltas can split the prefix or the id. The host issues 32 hex digits per id.
  for (const live of streaming.values()) {
    const start = live.text.lastIndexOf('@')
    if (start < 0) continue
    const tail = live.text.slice(start)
    if ('@kin-ref:'.startsWith(tail) || /^@kin-ref:[A-Za-z0-9_-]{1,31}$/.test(tail)) {
      live.text = live.text.slice(0, start)
    }
  }
  return items
}

/** A sticker or voice message of hers in this chat, from her media route; a voice message keeps its words under the clip. */
function Media({ kind, file, words, onView }: { kind: 'image' | 'voice'; file: string; words: string; onView?: (picture: Viewing) => void }) {
  const src = 'api/kin/media?file=' + encodeURIComponent(file)
  if (kind === 'image') return <Sticker src={src} alt={words} onView={onView} />
  return <VoiceBubble src={src} words={words} />
}

function Sticker({ src, alt, onView }: { src: string; alt: string; onView?: (picture: Viewing) => void }) {
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [src])
  if (broken) return <span className="kin-sticker-fallback">{alt || '表情加载失败'}</span>
  const img = <img className="kin-sticker" src={src} alt={alt} onError={() => setBroken(true)} />
  if (!onView) return img
  return (
    <button type="button" className="kin-picture-open" onClick={() => onView({ src, alt: alt || '表情' })} aria-label={`看大图：${alt || '表情'}`}>
      {img}
    </button>
  )
}

const WAVE_BARS = [42, 68, 52, 85, 96, 64, 48, 76, 92, 58, 44, 72, 88, 60, 50, 82, 66, 40]
const formatSec = (s: number) => (!Number.isFinite(s) || s <= 0 ? '0:00' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`)
// Only one voice message plays at a time across the chat list.
let activeVoiceAudio: HTMLAudioElement | null = null

export function VoiceBubble({ src, words }: { src: string; words: string }) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const [playing, setPlaying] = useState(false)
  const [duration, setDuration] = useState(0)
  const [current, setCurrent] = useState(0)
  const syncDuration = (d: number) => setDuration(Number.isFinite(d) && d > 0 ? d : 0)
  useEffect(() => () => {
    const el = audioRef.current
    if (el && activeVoiceAudio === el) {
      el.pause()
      activeVoiceAudio = null
    }
  }, [])
  const toggle = () => {
    const el = audioRef.current
    if (!el) return
    if (el.paused) {
      if (activeVoiceAudio && activeVoiceAudio !== el) activeVoiceAudio.pause()
      activeVoiceAudio = el
      void el.play().catch(() => {
        if (activeVoiceAudio === el) activeVoiceAudio = null
        setPlaying(false)
      })
    } else {
      el.pause()
    }
  }
  const hasDuration = Number.isFinite(duration) && duration > 0
  const ratio = hasDuration ? Math.min(1, Math.max(0, current / duration)) : 0
  const seekTo = (nextTime: number) => {
    const el = audioRef.current
    if (!el || !hasDuration) return
    const clamped = Math.max(0, Math.min(duration, nextTime))
    if (Number.isFinite(clamped)) {
      el.currentTime = clamped
      setCurrent(clamped)
    }
  }
  return (
    <div className="kin-voice-msg">
      <div className="kin-voice-pill">
        <audio ref={audioRef} preload="metadata" src={src}
          onLoadedMetadata={(e) => syncDuration(e.currentTarget.duration)}
          onDurationChange={(e) => syncDuration(e.currentTarget.duration)}
          onTimeUpdate={(e) => setCurrent(e.currentTarget.currentTime)}
          onPlay={(e) => {
            if (activeVoiceAudio && activeVoiceAudio !== e.currentTarget) activeVoiceAudio.pause()
            activeVoiceAudio = e.currentTarget
            setPlaying(true)
          }}
          onPause={(e) => {
            if (activeVoiceAudio === e.currentTarget) activeVoiceAudio = null
            setPlaying(false)
          }}
          onEnded={(e) => {
            if (activeVoiceAudio === e.currentTarget) activeVoiceAudio = null
            setPlaying(false)
            setCurrent(0)
          }} />
        <button type="button" className="kin-voice-play" onClick={toggle} aria-label={playing ? '暂停语音' : '播放语音'}>
          {playing ? <Pause size={12} /> : <Play size={12} />}
        </button>
        <div className="kin-voice-bars" role="slider" tabIndex={0} aria-label="语音进度"
          aria-valuemin={0} aria-valuemax={hasDuration ? Math.round(duration) : 0} aria-valuenow={Math.round(current)}
          onClick={(e) => {
            if (!hasDuration) return
            const rect = e.currentTarget.getBoundingClientRect()
            if (rect.width <= 0) return
            seekTo(Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * duration)
          }}
          onKeyDown={(e) => {
            if (!hasDuration) return
            if (e.key === 'ArrowRight') { e.preventDefault(); seekTo(current + 5) }
            else if (e.key === 'ArrowLeft') { e.preventDefault(); seekTo(current - 5) }
            else if (e.key === 'Home') { e.preventDefault(); seekTo(0) }
            else if (e.key === 'End') { e.preventDefault(); seekTo(duration) }
          }}>
          {WAVE_BARS.map((h, i) => (
            <i key={i} className="kin-voice-bar" style={{ height: `${h}%` }} data-played={i / WAVE_BARS.length <= ratio ? '' : undefined} />
          ))}
        </div>
        <span className="kin-voice-dur">{formatSec(playing || current > 0 ? current : duration)}</span>
      </div>
      {words ? <div className="kin-voice-words"><RichText text={words} /></div> : null}
    </div>
  )
}

type CallPhase = 'off' | 'starting' | 'listening' | 'transcribing' | 'thinking' | 'speaking'
const CALL_LABELS: Record<CallPhase, string> = {
  off: '语音陪伴',
  starting: '正在开麦…（点此取消）',
  listening: '在听你说话…（点此结束）',
  transcribing: '正在听清…（点此结束）',
  thinking: 'KIN 在想…（点此结束）',
  speaking: 'KIN 在说话…（点此结束）',
}
const THINKING_SETTLE_MS = 1200
const THINKING_START_TIMEOUT_MS = 8000
const SPEAK_COOLDOWN_MS = 350

export function VoiceCompanion({ ready, running, latestKinKey, latestKinText, lastAgentError, onSend, onSpeakingChange, onNotice }: {
  ready: boolean; running: boolean; latestKinKey?: string; latestKinText?: string; lastAgentError?: string | null
  onSend: (text: string, refused?: () => void) => boolean; onSpeakingChange?: (speaking: boolean) => void; onNotice: (msg?: string) => void
}) {
  const [phase, setPhase] = useState<CallPhase>('off')
  const [callError, setCallError] = useState<string>()
  const phaseRef = useRef<CallPhase>('off')
  const unmountedRef = useRef(false)
  const startingRef = useRef(false)
  const sessionTokenRef = useRef(0)
  const setCallPhase = useCallback((next: CallPhase) => {
    phaseRef.current = next
    if (!unmountedRef.current) setPhase(next)
  }, [])
  const sendRef = useRef(onSend)
  sendRef.current = onSend
  const latestKeyRef = useRef(latestKinKey)
  latestKeyRef.current = latestKinKey
  const runningRef = useRef(running)
  runningRef.current = running
  const lastAgentErrorRef = useRef(lastAgentError)
  lastAgentErrorRef.current = lastAgentError
  const speakRef = useRef(onSpeakingChange)
  speakRef.current = onSpeakingChange
  const noticeRef = useRef(onNotice)
  noticeRef.current = onNotice

  const streamRef = useRef<MediaStream>()
  const audioCtxRef = useRef<AudioContext>()
  const timerRef = useRef<number>()
  const thinkingTimerRef = useRef<number>()
  const recRef = useRef<MediaRecorder>()
  const abortRef = useRef<AbortController>()
  const playerRef = useRef<HTMLAudioElement>()
  const playUrlRef = useRef<string>()
  const pendingSinceRef = useRef<string>()
  const thinkingSawRunningRef = useRef(false)
  const thinkingErrorBeforeRef = useRef<string | null | undefined>(undefined)
  const cooldownUntilRef = useRef(0)

  const clearThinkingTimer = useCallback(() => {
    if (thinkingTimerRef.current !== undefined) {
      window.clearTimeout(thinkingTimerRef.current)
      thinkingTimerRef.current = undefined
    }
  }, [])

  const cleanupPlayer = useCallback(() => {
    const audio = playerRef.current
    if (audio) {
      audio.onended = null
      audio.onerror = null
      audio.pause()
      audio.src = ''
      playerRef.current = undefined
    }
    if (playUrlRef.current) {
      URL.revokeObjectURL(playUrlRef.current)
      playUrlRef.current = undefined
    }
  }, [])

  const stopAll = useCallback(() => {
    sessionTokenRef.current += 1
    startingRef.current = false
    setCallPhase('off')
    if (!unmountedRef.current) setCallError(undefined)
    clearThinkingTimer()
    if (timerRef.current !== undefined) { window.clearInterval(timerRef.current); timerRef.current = undefined }
    if (abortRef.current) { abortRef.current.abort(); abortRef.current = undefined }
    if (recRef.current) {
      recRef.current.ondataavailable = null
      recRef.current.onstop = null
      try { if (recRef.current.state !== 'inactive') recRef.current.stop() } catch { /* ignore already-stopped */ }
      recRef.current = undefined
    }
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = undefined
    void audioCtxRef.current?.close().catch(() => {})
    audioCtxRef.current = undefined
    cleanupPlayer()
    pendingSinceRef.current = undefined
    thinkingSawRunningRef.current = false
    thinkingErrorBeforeRef.current = undefined
    cooldownUntilRef.current = 0
    speakRef.current?.(false)
  }, [clearThinkingTimer, cleanupPlayer, setCallPhase])

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      stopAll()
    }
  }, [stopAll])

  const startAll = async () => {
    if (startingRef.current || phaseRef.current !== 'off') return
    if (!ready) return noticeRef.current('聊天还没准备好，稍等一下再开启语音陪伴')
    startingRef.current = true
    const token = ++sessionTokenRef.current
    noticeRef.current(undefined)
    setCallError(undefined)
    setCallPhase('starting')
    let stream: MediaStream
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('no-media-devices')
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
    } catch {
      if (sessionTokenRef.current === token) {
        startingRef.current = false
        setCallPhase('off')
        if (!unmountedRef.current) noticeRef.current('打开麦克风失败：请在系统或浏览器里允许麦克风权限')
      }
      return
    }
    if (unmountedRef.current || sessionTokenRef.current !== token) {
      stream.getTracks().forEach((t) => t.stop())
      if (sessionTokenRef.current === token) startingRef.current = false
      return
    }
    let ctxAudio: AudioContext | undefined
    let analyser: AnalyserNode
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      ctxAudio = new AudioCtx()
      const source = ctxAudio.createMediaStreamSource(stream)
      analyser = ctxAudio.createAnalyser()
      analyser.fftSize = 1024
      source.connect(analyser)
    } catch {
      stream.getTracks().forEach((t) => t.stop())
      void ctxAudio?.close().catch(() => {})
      if (sessionTokenRef.current === token) {
        startingRef.current = false
        setCallPhase('off')
        if (!unmountedRef.current) noticeRef.current('初始化麦克风音频失败，请重试')
      }
      return
    }
    streamRef.current = stream
    audioCtxRef.current = ctxAudio
    startingRef.current = false
    const buf = new Uint8Array(analyser.fftSize)
    setCallPhase('listening')

    let lastSpeechAt = 0
    let recordStartedAt = 0

    const transcribeAndSend = async (audio: Blob) => {
      const stale = () => unmountedRef.current || sessionTokenRef.current !== token || phaseRef.current === 'off'
      if (stale()) return
      setCallPhase('transcribing')
      if (!unmountedRef.current) setCallError(undefined)
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      try {
        const res = await fetch('api/kin/hear', { method: 'POST', body: audio, signal: controller.signal })
        const body = await res.json().catch(() => ({})) as { text?: string; error?: string }
        if (stale() || controller.signal.aborted) return
        if (!res.ok) throw new Error(body.error ?? `${res.status}`)
        const spoken = body.text?.trim() ?? ''
        if (!spoken) return setCallPhase('listening')
        pendingSinceRef.current = latestKeyRef.current ?? '__none__'
        thinkingSawRunningRef.current = runningRef.current
        thinkingErrorBeforeRef.current = lastAgentErrorRef.current
        setCallPhase('thinking')
        const accepted = sendRef.current(spoken, () => {
          if (stale() || phaseRef.current !== 'thinking') return
          clearThinkingTimer()
          setCallPhase('listening')
        })
        if (!accepted) setCallPhase('listening')
      } catch (err) {
        if (stale() || controller.signal.aborted) return
        noticeRef.current('语音陪伴没听清：' + (err as Error).message)
        setCallPhase('listening')
      } finally {
        if (abortRef.current === controller) abortRef.current = undefined
      }
    }

    timerRef.current = window.setInterval(() => {
      if (sessionTokenRef.current !== token || phaseRef.current !== 'listening') return
      const now = Date.now()
      if (now < cooldownUntilRef.current) return
      analyser.getByteTimeDomainData(buf)
      let sum = 0
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i]! - 128) / 128
        sum += v * v
      }
      const rms = Math.sqrt(sum / buf.length)
      if (rms > 0.028) {
        lastSpeechAt = now
        if (!recRef.current) {
          try {
            const chunks: Blob[] = []
            const take = new MediaRecorder(stream)
            recordStartedAt = now
            take.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data) }
            take.onstop = () => {
              if (recRef.current === take) recRef.current = undefined
              if (unmountedRef.current || sessionTokenRef.current !== token || phaseRef.current === 'off') return
              const elapsed = Date.now() - recordStartedAt
              const blob = new Blob(chunks, { type: take.mimeType })
              if (elapsed < 450 || blob.size < 400) {
                if (phaseRef.current === 'listening') setCallPhase('listening')
                return
              }
              void transcribeAndSend(blob)
            }
            take.start()
            recRef.current = take
          } catch {
            recRef.current = undefined
          }
        }
      } else if (recRef.current && (now - lastSpeechAt >= 950 || now - recordStartedAt >= 30_000)) {
        try { if (recRef.current.state !== 'inactive') recRef.current.stop() } catch { recRef.current = undefined }
      }
    }, 60)
  }

  // While waiting in `'thinking'`, speak when a new reply finishes or recover to `'listening'` on error/silent turn.
  useEffect(() => {
    if (phase !== 'thinking') {
      clearThinkingTimer()
      return
    }
    const token = sessionTokenRef.current
    const hasNewReply = Boolean(isTurnCompletionEvent({ generating: running })
      && latestKinKey && latestKinText?.trim() && latestKinKey !== pendingSinceRef.current)
    if (hasNewReply) {
      clearThinkingTimer()
      pendingSinceRef.current = latestKinKey
      thinkingSawRunningRef.current = false
      setCallError(undefined)
      setCallPhase('speaking')
      speakRef.current?.(true)
      const textToSpeak = latestKinText!.trim().slice(0, 1200)
      abortRef.current?.abort()
      const controller = new AbortController()
      abortRef.current = controller
      void fetch('api/kin/speak', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: textToSpeak }),
        signal: controller.signal,
      })
        .then(async (res) => {
          if (!res.ok) {
            const body = await res.json().catch(() => ({})) as { error?: string }
            throw new Error(body.error || `${res.status} ${res.statusText}`.trim())
          }
          return res.blob()
        })
        .then(async (blob) => {
          if (unmountedRef.current || controller.signal.aborted || sessionTokenRef.current !== token || phaseRef.current !== 'speaking') return
          cleanupPlayer()
          const url = URL.createObjectURL(blob)
          playUrlRef.current = url
          const audio = new Audio(url)
          playerRef.current = audio
          let finished = false
          const finish = (failed: boolean, msg?: string) => {
            if (finished) return
            finished = true
            if (playerRef.current === audio) cleanupPlayer()
            else if (playUrlRef.current === url) { URL.revokeObjectURL(url); playUrlRef.current = undefined }
            if (unmountedRef.current || sessionTokenRef.current !== token) return
            speakRef.current?.(false)
            if (failed) setCallError(`语音播报失败：${msg || '音频播放出错'}`)
            if (phaseRef.current !== 'off') {
              cooldownUntilRef.current = Date.now() + SPEAK_COOLDOWN_MS
              setCallPhase('listening')
            }
          }
          audio.onended = () => finish(false)
          audio.onerror = () => finish(true)
          await audio.play().catch((err: unknown) => {
            finish(true, err instanceof Error ? err.message : undefined)
          })
        })
        .catch((err: unknown) => {
          cleanupPlayer()
          if (unmountedRef.current || controller.signal.aborted || sessionTokenRef.current !== token) return
          speakRef.current?.(false)
          const msg = err instanceof Error && err.message ? err.message : '语音合成失败'
          setCallError(`语音播报失败：${msg}`)
          if (phaseRef.current !== 'off') {
            cooldownUntilRef.current = Date.now() + SPEAK_COOLDOWN_MS
            setCallPhase('listening')
          }
        })
        .finally(() => {
          if (abortRef.current === controller) abortRef.current = undefined
        })
      return
    }

    if (running) {
      thinkingSawRunningRef.current = true
      clearThinkingTimer()
      return
    }

    if (lastAgentError && lastAgentError !== thinkingErrorBeforeRef.current) {
      clearThinkingTimer()
      thinkingSawRunningRef.current = false
      noticeRef.current(`KIN 刚才没能回复：${lastAgentError}`)
      setCallPhase('listening')
      return
    }

    if (thinkingTimerRef.current === undefined) {
      const waitMs = thinkingSawRunningRef.current ? THINKING_SETTLE_MS : THINKING_START_TIMEOUT_MS
      thinkingTimerRef.current = window.setTimeout(() => {
        thinkingTimerRef.current = undefined
        if (unmountedRef.current || sessionTokenRef.current !== token || phaseRef.current !== 'thinking' || runningRef.current) return
        const sawRun = thinkingSawRunningRef.current
        thinkingSawRunningRef.current = false
        if (lastAgentErrorRef.current) {
          noticeRef.current(`KIN 刚才没能回复：${lastAgentErrorRef.current}`)
        } else if (!sawRun) {
          noticeRef.current('暂时没收到回复，已继续聆听')
        }
        setCallPhase('listening')
      }, waitMs)
    }
  }, [phase, running, latestKinKey, latestKinText, lastAgentError, clearThinkingTimer, cleanupPlayer, setCallPhase])

  return (
    <div className="kin-call">
      {callError ? <span className="kin-call-error" role="status" title={callError}>{callError}</span> : null}
      <button type="button" className="kin-call-btn" data-phase={phase === 'off' ? undefined : phase}
        onClick={() => { if (phase === 'off') void startAll(); else stopAll() }}>
        <Headphones size={14} />
        <span>{CALL_LABELS[phase]}</span>
      </button>
    </div>
  )
}

function textOf(content: readonly { type: string; text?: string }[]): string {
  return content.flatMap((block) => (block.type === 'text' && block.text ? [block.text] : [])).join('\n').trim()
}

/** A tool call as one line of what she did. */
export function actOf(name: string, raw: string, resolvedRefs?: Readonly<Record<string, string>>): string {
  let args: Record<string, unknown> = {}
  try { args = JSON.parse(raw) } catch { /* a call cut short keeps its name */ }
  const said = (...keys: string[]) => {
    const arg = keys.map((key) => args[key]).find((v) => typeof v === 'string' && v.trim()) as string | undefined
    const value = arg && replaceSensitiveRefs(arg, resolvedRefs ?? {}, '…')
    return value ? '：' + (value.length > 36 ? value.slice(0, 36) + '…' : value) : ''
  }
  // Core's managing tools carry what they do in their request.
  const action = () => (args.request as { action?: string } | undefined)?.action
  if (name.startsWith('ext_')) {
    const lower = name.toLowerCase()
    if (lower.includes('usage')) return '看了看应用使用时长'
    if (lower.includes('sleep')) return '看了看睡眠记录'
    if (lower.includes('heart_rate') || lower.includes('heartrate')) return '看了看心率记录'
    if (lower.includes('steps')) return '看了看步数记录'
    if (lower.includes('spo2') || lower.includes('oxygen')) return '看了看血氧记录'
    if (lower.includes('stress')) return '看了看压力记录'
    if (lower.includes('status')) return '看了看设备在线状态'
    return '查了一下外部状态'
  }
  switch (name) {
    case 'subagent': return '叫了个小帮手' + said('description', 'prompt')
    case 'send_message': return '给小帮手捎了句话' + said('message', 'text')
    case 'list_agents': return '看了看小帮手们在忙什么'
    case 'kin_delegate': return '交给帮手' + said('title', 'task')
    case 'kin_background': return '交给后台去办了' + said('title', 'task', 'goal')
    case 'kin_work': return '看了看手头的活'
    case 'kin_work_tell': return '给帮手捎了句话' + said('message')
    case 'kin_work_stop': return '叫停了一个帮手'
    case 'kin_work_answer': return args.allow ? '替你答应了帮手要做的事' : '替你回绝了帮手要做的事'
    case 'interrupt_agent': return '叫停了一个帮手'
    case 'web_search': return '去查了查' + said('query')
    case 'web_fetch': return '翻了翻网页' + said('url')
    case 'kin_recall': return '回想了一下' + said('about')
    case 'kin_calendar': return '翻了翻日程'
    case 'kin_remind': return '定了个提醒' + said('text', 'title', 'what')
    case 'kin_daily_plan': return args.action === 'add' ? '记了一条今日打算' + said('text') : args.action === 'done' ? '勾选完成了一条今日打算' : args.action === 'undone' ? '改回了一条今日打算' : args.action === 'remove' ? '去掉了一条今日打算' : '看了看今日打算'
    case 'kin_calendar_mark': return args.remove ? '从日程上去掉了一段日子' : args.text ? '在日程上记了一段日子' + said('text') : '看了看日程上记着的日子'
    case 'kin_routine': return args.action === 'add' ? '给自己定了件常做的事' + said('what') : args.action === 'remove' ? '去掉了一件常做的事' : '看了看给自己定的事'
    case 'kin_cycle': return args.action === 'log' ? '记录并校准了周期' + said('date', 'title') : args.action === 'add' ? '建了条周期追踪' + said('title') : args.action === 'remove' ? '删了条周期追踪' : '看了看周期追踪'
    case 'todo_write': return '记了个小清单'
    case 'schedule_create': return '定了个提醒' + said('title', 'prompt', 'description')
    case 'schedule_update': return '改了个提醒'
    case 'schedule_delete': return '取消了一个提醒'
    case 'schedule_list': return '看了看提醒'
    case 'kin_tell': return '帮忙带了句话' + said('to')
    case 'kin_quiet': return args.minutes === 0 ? '记下了：不用等了' : '记下了：这一阵先不打扰' + said('until')
    case 'kin_send_file': return '发了个文件过去'
    case 'kin_voice': return '用语音说' + said('text')
    case 'kin_sticker': return '发了个表情' + said('meaning')
    case 'kin_sticker_save': return '收了一张表情包' + said('description')
    case 'kin_conversations': return args.who ? '看了看和' + replaceSensitiveRefs(String(args.who), resolvedRefs ?? {}, '…') + '的对话' : '看了看别处的对话'
    case 'kin_reply': return args.choice === 'later' ? '想晚点再回' : args.choice === 'merge' ? '等你下一句一起回' : '这次先不回'
    case 'kin_note': return '在心里记了一笔'
    case 'report_private_moment': return '记下了此刻的心动'
    case 'kin_persona': return '更新自己的人设'
    case 'read_autonomous_plans': return '翻了翻自己的计划'
    case 'manage_autonomous_plan': return action() === 'create' ? '定了个计划' : '改了改计划'
    case 'manage_desire': return action() === 'create' ? '许了个心愿' : action() === 'complete' ? '了了一个心愿' : '想了想心愿'
    case 'manage_concern': return action() === 'create' ? '记下一件心事' : ['resolve', 'ease'].includes(action() ?? '') ? '放下了一件心事' : '想了想心事'
    case 'update_conversation_habits': return '记住了你的习惯'
    case 'read_affective_state': return '看了看自己的心情'
    case 'read_trait_ledger': return '想了想自己是个什么样的人'
    case 'read_self_knowledge': return '想了想自己'
    case 'record_self_claim': return '对自己多了点认识'
    case 'predict_self_behavior': return '猜了猜自己会怎么做'
    case 'assess_self_prediction': return '对了对自己的猜测'
    case 'read_graph': return '理了理记得的人和事'
    case 'read_event_thread': return '把一件事从头想了想'
    case 'read_memory': return '翻了翻原话'
    case 'read_archived_record': return '翻了翻旧事'
    case 'browse_topics': return '翻了翻聊过的话题'
    case 'read_procedure_memory': return '想了想以前的做法'
    case 'read_share_history': return '想了想跟你分享过什么'
    case 'read_work_history': return '翻了翻自己做过的东西'
    case 'mark_memorable': return '把这段记在了心上'
    case 'set_memory_quiet': return (args.request as { quiet?: boolean } | undefined)?.quiet === false ? '又可以提起那件事了' : '答应不再主动提'
    case 'revise_graph': case 'correct_memory': return '改正了记错的事'
    case 'read_private_notes': return '翻了翻心里记下的'
    case 'read_dreams': return '想起了做过的梦'
    case 'read_diary': return '翻了翻日记'
    case 'read_letters': return '看了看信箱'
    default: return '用了 ' + name
  }
}
