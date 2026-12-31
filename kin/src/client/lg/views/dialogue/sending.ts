/* What goes along with a message, and the way of a message from the field into the log. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISession, SessionBinding, SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PromptContentPart } from '@deepseek-ai/dsh-api-session-controller/types'
import type { FileAttachmentRef, ImageAttachmentLimits, ImageMediaType } from '@deepseek-ai/dsh-attachment/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { sayError, WORDS } from '../../words.js'
import type { Outgoing } from './turns.js'

interface Staged { readonly receiptId: Extract<PromptContentPart, { type: 'file' }>['receiptId']; readonly file: FileAttachmentRef }
interface Upload { upload(sessionId: SessionId, data: Blob, name?: string, signal?: AbortSignal): Promise<{ ok: true; value: Staged } | { ok: false }> }

export type Draft =
  | { readonly kind: 'image'; readonly id: number; readonly file: File; readonly url: string; readonly width: number; readonly height: number }
  | { readonly kind: 'file'; readonly id: number; readonly file: File; readonly stop: AbortController; readonly staged?: Staged }

export const PICTURES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

const megabytes = (bytes: number): string => `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
const uploading = (drafts: readonly Draft[]): boolean => drafts.some((draft) => draft.kind === 'file' && !draft.staged)

function base64Of(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const url = String(reader.result)
      resolve(url.slice(url.indexOf(',') + 1))
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

export interface Sending {
  readonly drafts: readonly Draft[]
  readonly uploading: boolean
  readonly outgoing: readonly Outgoing[]
  /** One sentence about something that could not be taken along. */
  readonly note: string
  readonly clearNote: () => void
  readonly attach: (files: readonly File[]) => Promise<void>
  readonly discard: (draft: Draft) => void
  /** Sends the words and what is attached. False: there was nothing to send, or nobody to send it to. The key is the one its turn will have. */
  readonly send: (text: string, bare?: boolean) => string | false
  readonly again: (id: string) => void
  /** Takes one that was lost off the page, and hands back its words. */
  readonly drop: (id: string) => string
  readonly picturesOnly: boolean
}

const NOBODY: readonly SessionEventLikeEntry[] = []
const cameFrom = ({ event }: SessionEventLikeEntry): string | undefined => (event.type === 'user/message' && 'rpcId' in event.data.source ? event.data.source.rpcId : undefined)

export function useSending(ctx: Context, binding: SessionBinding | undefined, running: boolean, entries = NOBODY): Sending {
  const [drafts, setDrafts] = useState<readonly Draft[]>([])
  const [outgoing, setOutgoing] = useState<readonly Outgoing[]>([])
  const [note, setNote] = useState('')
  const upload = ctx.get?.('fileUpload') as Upload | undefined
  const parcels = useRef(new Map<string, readonly Draft[]>())
  const previews = useRef(new Set<string>())
  const serial = useRef(0)
  const now = useRef({ binding, drafts, outgoing, running })
  now.current = { binding, drafts, outgoing, running }

  useEffect(() => () => {
    for (const draft of now.current.drafts) if (draft.kind === 'file') draft.stop.abort()
    previews.current.forEach((url) => URL.revokeObjectURL(url))
    previews.current.clear()
    parcels.current.clear()
    setDrafts([])
    setOutgoing([])
  }, [binding])

  const attach = useCallback(async (files: readonly File[]): Promise<void> => {
    const at = now.current.binding
    if (files.length === 0) return
    if (!at) return setNote('还没找到 Kin，等一下再放')
    setNote('')
    const limits = at.session.projections?.faceOf?.('imageLimits')?.getSnapshot() as ImageAttachmentLimits | undefined
    const pictures = [...now.current.drafts.flatMap((draft) => (draft.kind === 'image' ? [draft.file] : [])), ...files.filter((file) => PICTURES.includes(file.type))]
    if (limits && pictures.length > limits.maxImagesPerMessage) return setNote(`一次最多带 ${limits.maxImagesPerMessage} 张图`)
    if (limits && pictures.some((file) => file.size > limits.maxImageBytes)) return setNote(`这张图太大了，${megabytes(limits.maxImageBytes)} 以内就行`)
    if (limits && pictures.reduce((sum, file) => sum + file.size, 0) > limits.maxMessageImageBytes) return setNote('图加起来太大了，分两次发')
    for (const file of files) {
      if (PICTURES.includes(file.type)) {
        // its size is known before a bubble shows it, and one that does not open is turned away here
        const url = URL.createObjectURL(file)
        const probe = new Image()
        probe.src = url
        const opens = await probe.decode().then(() => true, () => false)
        if (!opens || now.current.binding !== at) {
          URL.revokeObjectURL(url)
          if (!opens) setNote('这张图打不开，换一张')
          continue
        }
        previews.current.add(url)
        const draft: Draft = { kind: 'image', id: ++serial.current, file, url, width: probe.naturalWidth, height: probe.naturalHeight }
        setDrafts((all) => [...all, draft])
      } else if (upload) {
        const draft: Draft = { kind: 'file', id: ++serial.current, file, stop: new AbortController() }
        setDrafts((all) => [...all, draft])
        void upload.upload(at.sessionId, file, file.name || undefined, draft.stop.signal).catch(() => undefined).then((result) => {
          if (draft.stop.signal.aborted || now.current.binding !== at) return
          if (result?.ok) return setDrafts((all) => all.map((one) => (one.id === draft.id ? { ...draft, staged: result.value } : one)))
          setDrafts((all) => all.filter((one) => one.id !== draft.id))
          setNote('有个文件没放上来，再试一次')
        })
      } else setNote('现在只能给她看图片')
    }
  }, [upload])

  const forgetPreview = (draft: Draft): void => {
    if (draft.kind === 'image' && previews.current.delete(draft.url)) URL.revokeObjectURL(draft.url)
  }
  const discard = useCallback((draft: Draft): void => {
    setDrafts((all) => all.filter((one) => one.id !== draft.id))
    if (draft.kind === 'file') draft.stop.abort()
    else forgetPreview(draft)
  }, [])

  /** The log has it. What it carried stays at hand, so that its pictures need not be fetched to be shown again. */
  const done = useCallback((id: string): void => {
    parcels.current.delete(id)
    setOutgoing((all) => all.map((one) => (one.id === id ? { ...one, landed: true } : one)))
  }, [])
  useEffect(() => {
    const under = outgoing.filter(({ landed }) => !landed)
    if (under.length === 0) return
    const known = new Set(entries.slice(-40).map(cameFrom))
    for (const { id } of under) if (known.has(id)) done(id)
  }, [entries, outgoing, done])

  const post = useCallback((text: string, going: readonly Draft[]): string | false => {
    const at = now.current.binding
    if (!at || uploading(going)) return false
    const session: ISession = at.session
    const lose = (id: string, why?: string): void => {
      if (now.current.binding === at) setOutgoing((all) => all.map((one) => (one.id === id ? { ...one, lost: { why } } : one)))
    }
    // while she is busy, what is said reaches her at her next step and does not wait for the whole turn
    const mode = now.current.running ? 'steer' : 'queue'
    let id = ''
    const handle = session.beginSubmission({
      mode, text,
      attachments: going.map((draft) => (draft.kind === 'image'
        ? { type: 'image', value: { previewUrl: draft.url, width: draft.width, height: draft.height } }
        : { type: 'file', value: draft.staged!.file })),
      onRetire: ({ reason }) => { if (reason === 'failed') lose(id); else done(id) },
    })
    id = handle.requestId
    parcels.current.set(id, going)
    setOutgoing((all) => [...all, {
      id, at: Date.now(), text,
      pictures: going.flatMap((draft) => (draft.kind === 'image' ? [{ url: draft.url, width: draft.width, height: draft.height }] : [])),
      files: going.flatMap((draft) => (draft.kind === 'file' ? [{ name: draft.file.name, bytes: draft.file.size }] : [])),
    }])
    void (async () => {
      try {
        const parts = await Promise.all(going.map(async (draft): Promise<PromptContentPart> => (draft.kind === 'image'
          ? { type: 'image', mediaType: draft.file.type as ImageMediaType, data: await base64Of(draft.file), name: draft.file.name || undefined }
          : { type: 'file', receiptId: draft.staged!.receiptId })))
        // Give the host a chance to bind Kin's preset before the first prompt locks it.
        if (entries.length === 0) {
          try { await fetch('api/kin/chat', { cache: 'no-store', signal: AbortSignal.timeout(2000) }) }
          catch { /* Direct submission can still work when the host route is offline. */ }
        }
        const result = await session.prompt([...parts, ...(text ? [{ type: 'text' as const, text }] : [])], mode, undefined, handle.requestId)
        if (result?.ok === false) lose(id, refusal(result, at.session.getSnapshot().promptError?.error))
      } catch (error) {
        lose(id, navigator.onLine === false ? undefined : refusal(error as object))
        handle.abandon()
      }
    })()
    return id
  }, [done, entries.length])

  const send = useCallback((text: string, bare = false): string | false => {
    const going = bare ? [] : now.current.drafts
    if (!now.current.binding) {
      setNote('还没找到 Kin，等一下再说')
      return false
    }
    if ((!text.trim() && going.length === 0) || uploading(going)) return false
    setNote('')
    const id = post(text, going)
    if (id && going.length > 0) setDrafts([])
    return id && 'r' + id
  }, [post])

  const again = useCallback((id: string): void => {
    const lost = now.current.outgoing.find((one) => one.id === id)
    if (!lost) return
    const going = parcels.current.get(id) ?? []
    parcels.current.delete(id)
    setOutgoing((all) => all.filter((one) => one.id !== id))
    post(lost.text, going)
  }, [post])

  const drop = useCallback((id: string): string => {
    const lost = now.current.outgoing.find((one) => one.id === id)
    parcels.current.get(id)?.forEach(forgetPreview)
    parcels.current.delete(id)
    setOutgoing((all) => all.filter((one) => one.id !== id))
    return lost?.text ?? ''
  }, [])

  const clearNote = useCallback(() => setNote(''), [])
  return { drafts, uploading: uploading(drafts), outgoing, note, clearNote, attach, discard, send, again, drop, picturesOnly: !upload }
}

/** Why it was turned down, where that can be told in a sentence; otherwise it simply did not get through. */
function refusal(...told: readonly (object | null | undefined)[]): string | undefined {
  for (const one of told) {
    const { code, details, error, message } = (one ?? {}) as { code?: string; details?: { reason?: string }; error?: unknown; message?: unknown }
    const known = WORDS.upload[(details?.reason ?? code ?? '') as keyof typeof WORDS.upload]
    if (known) return known
    const says = sayError({ message: message ?? error }, 'send')
    if (says && !/再试一次$|未连接/.test(says)) return says
  }
  return undefined
}
