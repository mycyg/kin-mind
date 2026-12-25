import { answerText } from '../model-output.js'
/**
 * Her conversations on WeChat and Feishu, each one DSH session (a key per chat: `wechat:<chat>`, `feishu:<chat>`):
 * - what arrives is placed (whose chat, who is speaking), remembered with who said it, and, after the
 *   owner's twenty seconds of quiet (owner-input-batch.mjs), goes into the session as one message, with the
 *   pictures in it to look at and where any other file was saved; said while she is in the middle of a turn
 *   there, it reaches her at her next step rather than after the whole turn (as the old host steered it);
 * - each chat's arrivals are taken in their own order, so a voice message being transcribed holds up no other chat;
 * - in a group she answers when @-mentioned; the rest is heard and remembered, and comes with the next @;
 * - 停止任务 / 取消当前任务 / /停 stop what she is doing in that conversation;
 * - what she says there goes back out through the platform as a delivery (deliveries.ts), "typing" while she
 *   writes, and paragraph by paragraph as she writes them: a finished paragraph does not wait for the message;
 * - what she sent from outside a conversation is told to it, as her own words (`say`), and that is how
 *   her desktop chat receives a message she sends on her own.
 */
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { existsSync, statSync } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { convertHeicToJpg, imageType, isHeic } from '../channels/store.js'
import { keepVoiceFile } from '../channels/voice.js'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Address, Inbound, Part, Transport } from '../channels/transport.js'
import type { Conversation, Host } from '../index.js'
import { spoken } from '../turn.js'
import { isKinRef, KIN_REF_PREFIX } from '../sensitive-refs.js'
import { PART_WORDS, type Deliveries, type Delivery, type ManagedMedia } from './deliveries.js'
import { isGroup, nameOf, OWNER, ownerOf, placeOf, type People } from './people.js'
import { assertReceiptSurfaceReady, ReceiptSurfaceNotReadyError } from './session-head.js'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * Her own words, sent from outside this conversation (on her own, a relay), told to it once they went out;
     * or a sticker or voice message of hers in her desktop chat, with its file (in her data directory) to show.
     */
    'kin-said': {
      readonly kind: 'kin-said'; readonly id: string; readonly text: string
      readonly media?: { readonly kind: 'image' | 'voice'; readonly file: string }
      readonly attachment?: { readonly kind: 'file' | 'video'; readonly file: string; readonly name: string }
    }
  }
}

/** The quiet between bubbles that makes them one message; an @ in a group goes at once. */
const BURST_MS = 20_000
const MENTION_MS = 1_000
/** An arrival her mind could not take in is tried again this often, for this long. */
const RETAKE_MS = 60_000
const KEEP_ARRIVAL_MS = 24 * 3_600_000
const STOP = /^(停止任务|取消当前任务|\/停)$/
/** How much of a group's talk waits for her next @ or chime. */
const BACKLOG = 40
/** Maximum number of images attached to one flushed turn (burst images get priority over backlog images). */
const MAX_IMAGES = 8
/** Per-image size cap before reading into memory for attachment storage. */
const MAX_IMAGE_BYTES = 20 * 1024 * 1024

const REPLY_WINDOW_MS = 10 * 60_000
const MIN_REPLY_LENGTH = 12

/** Sørensen–Dice over character pairs, counting repeated pairs only as often as both replies contain them. */
export function isNearDuplicateReply(prev: string, next: string, threshold = 0.7): boolean {
  const chars = (text: string) => [...text.trim().replace(/\s+/g, ' ')]
  const a = chars(prev), b = chars(next)
  if (Math.min(a.length, b.length) < MIN_REPLY_LENGTH) return false
  const pairs = new Map<string, number>()
  for (let i = 1; i < a.length; i++) {
    const pair = a[i - 1] + a[i]
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1)
  }
  let overlap = 0
  for (let i = 1; i < b.length; i++) {
    const pair = b[i - 1] + b[i]
    const count = pairs.get(pair) ?? 0
    if (!count) continue
    pairs.set(pair, count - 1)
    overlap++
  }
  return 2 * overlap / (a.length + b.length - 2) >= threshold
}

function lastUserSeq(session: Session, seq: number) {
  for (let at = seq - 1; at >= 0; at--) {
    const event = session.eventAt(SessionSeq(at))
    if (event?.type === 'user/message' && spoken(event.data)) return at
  }
  return -1
}

/** One heard message, as she will read it and as Core keeps it, and the pictures that came with it. */
interface Heard {
  id: string; text: string; at: string; speaker?: string; source: string; images?: string[]; considered?: boolean
  /** When it reached this host, for her reply timeline. */
  arrived?: number
}

/** The step she is writing in a platform conversation, as its paragraphs go out. */
interface Writing {
  turn: number
  step: number
  /** The attempt followed. One made again after words already went out is not: its message, once whole, says what is left. */
  attempt: string
  /** The delivery its paragraphs join. */
  id: string
  /** Her words so far, by block. */
  blocks: Map<number, string>
  /** Paragraphs handed over so far. */
  out: number
}

interface PendingAttachment {
  id: string
  at: string
  tries: number
  payload: Record<string, unknown>
}

interface Inbox {
  /** Arrivals not taken in yet, as the platform gave them: a platform does not send one twice. */
  arriving: Inbound[]
  /** Messages waiting for the quiet that ends a burst, by conversation. */
  bursts: Record<string, Heard[]>
  /** A group's talk since she last spoke there, by conversation. */
  backlogs: Record<string, Heard[]>
  /** Platform message ids already taken in, newest last. */
  seen: string[]
  /** Who wrote to her that the owner has not placed yet, for her page. */
  strangers: (Omit<Inbound, 'text' | 'files' | 'id'>)[]
  /** Inbound attachment `artifact-observed` events whose initial write failed and must be retried. */
  pendingAttachments?: PendingAttachment[]
}

export class Conversations {
  private readonly inbox: Inbox
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly forwarded: Record<string, number>
  /** Arrivals still being taken in, by chat. */
  private readonly arrivals = new Map<string, Promise<void>>()
  private readonly sending = new Map<string, Promise<unknown>>()
  private readonly lastReplies = new Map<string, { text: string; at: number; userSeq: number; delivery: Delivery }>()
  private readonly recovering = new Map<string, Delivery[]>()
  /** What she is writing right now, by session. */
  private readonly writing = new Map<string, Writing>()
  /** Deliveries whose stray words are being told to her. */
  private readonly telling = new Set<string>()
  private retaking?: NodeJS.Timeout
  private closed = false
  /** A burst her session took whose keeping there has not held yet. */
  private readonly handed = new Map<string, { burst: Heard[]; backlog: Heard[] }>()
  /** Per-chat flush serialization so overlapping arrivals cannot double-steer or clobber `handed`. */
  private readonly flushing = new Map<string, Promise<void>>()
  private readonly flushAgain = new Set<string>()

  constructor(
    private readonly host: Host,
    private readonly directory: () => People,
    private readonly deliveries: () => Deliveries,
    private readonly transportOf: (id: string) => Transport | undefined,
    /** Someone was heard from, in this conversation. */
    private readonly heard: (recipient: string, at: string, key: string) => void,
    /** A delivery of a reply, reminder or relay, decided from the conversation that made it. */
    private readonly replyKind: (key: string, startedBy: string) => { kind: 'reply' | 'reminder'; notBefore?: string },
  ) {
    this.inbox = { arriving: [], ...host.load<Partial<Inbox>>('inbox.json', {}) } as Inbox
    for (const list of ['bursts', 'backlogs'] as const) this.inbox[list] ??= {}
    for (const list of ['seen', 'strangers'] as const) this.inbox[list] ??= []
    this.forwarded = host.load<Record<string, number>>('forwarded.json', {})
    host.onForgot?.(ids => this.eraseDeleted(ids))
    // Queue recovery ahead of a reconnect, even when forwarded.json already advanced past the reply.
    for (const delivery of deliveries().list?.() ?? []) {
      if (!delivery.id.startsWith('reply:') || delivery.erased || delivery.withdrawn) continue
      if (delivery.state !== 'pending' && delivery.state !== 'unknown' && (!delivery.written || delivery.written.known)) continue
      if (!this.recovering.has(delivery.key)) this.recovering.set(delivery.key, [])
      this.recovering.get(delivery.key)!.push(delivery)
    }
    for (const key of this.recovering.keys()) void this.queue(key, async () => {})
    this.startCatchUp()
  }

  private startupRetry?: NodeJS.Timeout
  private startupFailures = 0

  private startCatchUp() {
    clearTimeout(this.startupRetry)
    this.startupRetry = undefined
    void Promise.resolve(this.host.ready).then(async () => {
      await this.host.swarmRecoveryReady?.()
      if (this.closed) return
      for (const key of Object.keys(this.inbox.bursts)) this.schedule(key, MENTION_MS)
      for (const message of [...this.inbox.arriving]) this.receive(message)
      await this.retryPendingAttachments()
      await this.recover()
      this.startupFailures = 0
    }).catch((error: Error) => {
      this.host.log(`contact: catching up after a restart: ${error.message}`)
      if (!this.closed && !this.startupRetry) {
        const wait = Math.min(2 ** this.startupFailures++, 10) * this.host.ms(60_000)
        this.startupRetry = setTimeout(() => {
          this.startupRetry = undefined
          if (!this.closed) this.startCatchUp()
        }, wait)
        this.startupRetry.unref()
      }
    })
  }

  get pending() {
    return this.sending.size > 0
  }

  get strangers() {
    return this.inbox.strangers
  }

  backlog(key: string): Heard[] {
    return this.inbox.backlogs[key] ?? []
  }

  /** The group talk she has now thought about chiming into. */
  considered(key: string, ids: string[]) {
    for (const heard of this.backlog(key)) if (ids.includes(heard.id)) heard.considered = true
    this.save()
  }

  /** Drops pending timers, bursts, and backlogs for a retired conversation. */
  drop(key: string) {
    clearTimeout(this.timers.get(key))
    this.timers.delete(key)
    this.flushAgain.delete(key)
    this.handed.delete(key)
    for (const [id, reply] of this.lastReplies) if (reply.delivery.key === key) this.lastReplies.delete(id)
    const had = Boolean(this.inbox.bursts[key]?.length || this.inbox.backlogs[key]?.length)
    delete this.inbox.bursts[key]
    delete this.inbox.backlogs[key]
    if (had) this.save()
  }

  /** Removes strangers who have now been placed in `directory`. */
  pruneStrangers(directory: People) {
    const before = this.inbox.strangers.length
    this.inbox.strangers = this.inbox.strangers.filter((stranger) => !placeOf(directory, { ...stranger, id: '' }))
    if (this.inbox.strangers.length !== before) this.save()
  }

  close() {
    this.closed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.lastReplies.clear()
    this.flushAgain.clear()
    clearTimeout(this.retaking)
    clearTimeout(this.attachmentRetry)
    this.attachmentRetry = undefined
    clearTimeout(this.startupRetry)
    this.startupRetry = undefined
  }

  private attachmentRetry?: NodeJS.Timeout
  private retryingAttachments = false

  private queuePendingAttachment(id: string, at: string, payload: Record<string, unknown>) {
    const list = (this.inbox.pendingAttachments ??= [])
    if (!list.some((item) => item.id === id)) {
      list.push({ id, at, tries: 0, payload })
      if (list.length > 64) list.splice(0, list.length - 64)
      this.save()
    }
    if (!this.closed && !this.attachmentRetry) {
      this.attachmentRetry = setTimeout(() => {
        this.attachmentRetry = undefined
        if (!this.closed) void this.retryPendingAttachments()
      }, this.host.ms(RETAKE_MS)).unref()
    }
  }

  async retryPendingAttachments() {
    if (this.retryingAttachments || !this.inbox.pendingAttachments?.length) return
    this.retryingAttachments = true
    try {
      const batch = [...this.inbox.pendingAttachments]
      const removeIds = new Set<string>()
      let dirty = false
      for (const item of batch) {
        const inputSources = Array.isArray(item.payload.input_source_ids)
          ? (item.payload.input_source_ids as string[])
          : []
        if (inputSources.some((sid) => this.host.model?.erased?.has(sid))) {
          removeIds.add(item.id)
          dirty = true
          continue
        }
        const artPath = (item.payload.artifact as { path?: string } | undefined)?.path
        if (artPath) {
          let regular = false
          try { regular = existsSync(artPath) && statSync(artPath).isFile() } catch {}
          if (!regular) { removeIds.add(item.id); dirty = true; continue }
        }
        try {
          await this.host.mind.call('runtime-event', item.payload)
          removeIds.add(item.id)
          dirty = true
        } catch (error) {
          item.tries++
          dirty = true
          this.host.log(`contact: file observation retry failed (${item.id}, attempt ${item.tries}): ${(error as Error).message}`)
          if (item.tries >= 5 || Date.now() - Date.parse(item.at) > KEEP_ARRIVAL_MS) {
            removeIds.add(item.id)
          }
        }
      }
      if (dirty) {
        const live = (this.inbox.pendingAttachments ?? []).filter((entry) => !removeIds.has(entry.id))
        if (live.length) this.inbox.pendingAttachments = live
        else delete this.inbox.pendingAttachments
        this.save()
      }
      if (this.inbox.pendingAttachments?.length && !this.closed && !this.attachmentRetry) {
        this.attachmentRetry = setTimeout(() => {
          this.attachmentRetry = undefined
          if (!this.closed) void this.retryPendingAttachments()
        }, this.host.ms(RETAKE_MS)).unref()
      }
    } finally {
      this.retryingAttachments = false
    }
  }

  /**
   * One arrival from a platform, taken in its chat's order. It is kept until it is: her mind away for a moment
   * (a restart, a busy store) loses nothing, it is tried again each minute, for a day.
   */
  receive(message: Inbound) {
    const key = `${message.transport}:${message.chat}`
    const same = (kept: Inbound) => kept.transport === message.transport && kept.id === message.id
    if (!this.inbox.arriving.some(same)) {
      this.inbox.arriving.push(message)
      this.save()
    }
    const arrived = Date.now()
    const taken: Promise<void> = (this.arrivals.get(key) ?? Promise.resolve()).then(() => this.take(message, arrived))
      .then(() => true, (error: Error) => {
        this.host.log(`contact: an arrival on ${message.transport} was not taken in: ${error.message}`)
        return Date.now() - Date.parse(message.at) > KEEP_ARRIVAL_MS
      })
      .then((settled) => {
        if (settled) {
          this.inbox.arriving = this.inbox.arriving.filter((kept) => !same(kept))
          this.save()
        } else if (!this.closed) {
          this.retaking ??= setTimeout(() => {
            this.retaking = undefined
            for (const kept of [...this.inbox.arriving]) this.receive(kept)
          }, this.host.ms(RETAKE_MS)).unref()
        }
      })
      .finally(() => { if (this.arrivals.get(key) === taken) this.arrivals.delete(key) })
    this.arrivals.set(key, taken)
  }

  private async take(message: Inbound, arrived: number) {
    const mark = `${message.transport}:${message.id}`
    if (this.inbox.seen.includes(mark)) return
    const place = placeOf(this.directory(), message)
    if (!place) {
      const { text: _text, files: _files, id: _id, ...who } = message
      this.inbox.strangers = [who, ...this.inbox.strangers.filter((s) => s.transport !== who.transport || s.sender !== who.sender || s.chat !== who.chat)].slice(0, 8)
      return this.save()
    }
    const { recipient, speaker } = place
    const key = `${message.transport}:${message.chat}`
    const group = isGroup(recipient.id)
    for (const file of message.files ?? []) {
      if (file.kind === 'voice' && !file.transcript) {
        file.transcript = await this.host.ctx.get('kinTransports')?.hear?.(file.path)
          .catch((error: Error) => { this.host.log(`voice not transcribed: ${error.message}`); return undefined })
      }
    }
    const words = wordsOf(message)
    if (STOP.test(words) && (!group || speaker?.id === OWNER)) {
      this.inbox.seen = [...this.inbox.seen, mark].slice(-500)
      return this.stop(key)
    }
    // She knows who is speaking: anyone but the owner in the owner's own chat is named.
    const text = group || recipient.id !== OWNER ? `${speaker ? nameOf(speaker) : message.senderName || '有人'}：${words}` : words
    const conversation = await this.host.conversation(key, {
      channel: message.transport, recipient: recipient.id, address: { chat: message.chat, kind: message.kind },
      title: group ? `${nameOf(recipient)}（群）` : `和${nameOf(recipient)}的${PLATFORMS[message.transport] ?? message.transport}`,
    })
    const remembered = await this.host.mind.call<{ source_id: string }>('ingest', {
      id: mark, text, at: message.at, channel: message.transport, session: conversation.sessionId,
      recipient_person_id: recipient.id, conversation_key: key, conversation_kind: group ? 'group' : 'p2p',
      ...(speaker ? { speaker_person_id: speaker.id } : {}),
    })
    this.host.ctx.get('kin')?.linkMessage?.(mark, { owner: true, sourceId: remembered.source_id })
    for (const [idx, file] of (message.files ?? []).entries()) {
      if (file.kind === 'voice') continue
      let regular = false
      try { regular = existsSync(file.path) && statSync(file.path).isFile() } catch {}
      if (!regular) continue
      const obsPayload: Record<string, unknown> = {
        id: `${mark}:file:${idx}`, kind: 'artifact-observed', at: message.at, session: conversation.sessionId,
        channel: message.transport, conversation_key: key, conversation_kind: group ? 'group' : 'p2p',
        recipient_person_id: recipient.id, ...(speaker ? { speaker_person_id: speaker.id, actor: speaker.id } : {}),
        input_source_ids: [remembered.source_id],
        artifact: { path: file.path, ...(file.name ? { name: file.name } : {}) },
        text: `${speaker ? nameOf(speaker) : message.senderName || '对方'}发来${PART_WORDS[file.kind]}${file.name ? '（' + file.name + '）' : ''}：${file.path}${message.text?.trim() ? ' — ' + message.text.trim() : ''}`,
        no_appraisal: true,
      }
      await this.host.mind.call('runtime-event', obsPayload).catch((error: Error) => {
        this.host.log(`contact: file observation not recorded: ${error.message}`)
        this.queuePendingAttachment(String(obsPayload.id), message.at, obsPayload)
      })
    }
    this.inbox.seen = [...this.inbox.seen, mark].slice(-500)
    this.heard(recipient.id, message.at, key)
    const images = (message.files ?? []).flatMap((file) => (file.kind === 'image' ? [file.preview ?? file.path] : []))
    const heard: Heard = { id: mark, text, at: message.at, speaker: speaker?.id, source: remembered.source_id, arrived, ...(images.length ? { images } : {}) }
    if (group && !message.mentioned) {
      this.inbox.backlogs[key] = [...this.backlog(key), heard].slice(-BACKLOG)
      return this.save()
    }
    ;(this.inbox.bursts[key] ??= []).push(heard)
    this.save()
    this.schedule(key, group ? MENTION_MS : BURST_MS)
  }

  private schedule(key: string, ms: number) {
    if (this.closed) return
    clearTimeout(this.timers.get(key))
    const timer = setTimeout(() => void (async () => {
      // An arrival may still be waiting on Core. Its completed intake resets this timer.
      let arriving
      do { arriving = this.arrivals.get(key); await arriving } while (arriving !== this.arrivals.get(key))
      if (this.timers.get(key) !== timer) return
      this.timers.delete(key)
      await this.flush(key)
    })().catch((error: Error) => {
      this.host.log(`contact: ${key} did not reach her: ${error.message}`)
      // Still waiting in its burst: tried again, unless something newer already set its own time.
      if (!this.timers.has(key)) this.schedule(key, RETAKE_MS)
    }), this.host.ms(ms)).unref()
    this.timers.set(key, timer)
  }

  /** A burst into its session as one message, with the group's talk since she last spoke there. */
  private flush(key: string): Promise<void> {
    if (this.closed) return Promise.resolve()
    const active = this.flushing.get(key)
    if (active) {
      this.flushAgain.add(key)
      return active.catch(() => {})
    }
    let run!: Promise<void>
    run = (async () => {
      try {
        while (!this.closed) {
          this.flushAgain.delete(key)
          const more = await this.flushOnce(key)
          if (!more && !this.flushAgain.has(key)) break
          if (this.timers.has(key)) break
        }
      } catch (error) {
        this.flushAgain.delete(key)
        throw error
      } finally {
        if (this.flushing.get(key) === run) this.flushing.delete(key)
      }
    })()
    this.flushing.set(key, run)
    return run
  }

  private async flushOnce(key: string): Promise<boolean> {
    const conversation = this.host.conversations()[key]
    const handed = this.handed.get(key)
    const { burst, backlog } = handed ?? { burst: [...(this.inbox.bursts[key] ?? [])], backlog: [...this.backlog(key)] }
    if (!burst.length || !conversation) return false
    const agent = await this.agentOf(conversation.sessionId)
    if (!handed) {
      const text = [...(backlog.length ? ['（群里之前的话）', ...backlog.map((heard) => heard.text), ''] : []), ...burst.map((heard) => heard.text)].join('\n')
      const burstImages = burst.flatMap((heard) => heard.images ?? [])
      const backlogImages = backlog.flatMap((heard) => heard.images ?? [])
      const selectedBurst = burstImages.slice(-MAX_IMAGES)
      const backlogBudget = Math.max(0, MAX_IMAGES - selectedBurst.length)
      const selectedBacklog = backlogBudget > 0 ? backlogImages.slice(-backlogBudget) : []
      const images = await this.picturesOf([...selectedBacklog, ...selectedBurst])
      if (burst.some(row => !this.inbox.bursts[key]?.includes(row)) || backlog.some(row => !this.backlog(key).includes(row)))
        return Boolean(this.inbox.bursts[key]?.length)
      this.host.timeline.begin(conversation.sessionId, key, burst[0]!.arrived)
      // Idle, this starts her turn; in the middle of one, she reads it at her next step.
      agent.steer(createUserMessage({
        content: [{ type: 'text', text }, ...images],
        source: {
          kind: 'kin-channel', channel: conversation.channel, speaker: burst.at(-1)!.speaker ?? '',
          inputs: burst.map((heard) => heard.id), source: burst.at(-1)!.source,
        },
      }))
      // Her session has it from here: keeping it there may be tried again, giving it to her may not.
      this.handed.set(key, { burst, backlog })
    }
    await this.host.ctx.get('sessions')?.flush(agent.session)
    this.handed.delete(key)
    // What arrived meanwhile waits for its own quiet.
    this.inbox.bursts[key] = (this.inbox.bursts[key] ?? []).filter((heard) => !burst.includes(heard))
    this.inbox.backlogs[key] = this.backlog(key).filter((heard) => !backlog.includes(heard))
    this.save()
    // A second try was the quiet of whatever arrived since: that goes now.
    return Boolean(handed && (this.inbox.bursts[key]?.length ?? 0) > 0)
  }

  /** Pictures as DSH keeps them, for her to look at; HEIC/HEIF photos are converted to JPEG first; path lines stay in words either way. */
  private async picturesOf(paths: string[]): Promise<ContentBlock[]> {
    const store = this.host.ctx.get('attachments')
    const pictures = paths.filter((path) => Boolean(IMAGE_TYPES[extname(path).toLowerCase()]) || isHeic(path))
    if (!store || !pictures.length) return []
    const blocks: ContentBlock[] = []
    for (const path of pictures) {
      try {
        let actualPath = path
        if (isHeic(path)) {
          const converted = await convertHeicToJpg(path, this.host.file('shared'))
          if (!converted) {
            this.host.log(`contact: HEIC picture not converted (${path})`)
            continue
          }
          actualPath = converted
        }
        const mediaType = IMAGE_TYPES[extname(actualPath).toLowerCase()]
        if (!mediaType) continue
        const info = await stat(actualPath)
        if (!info.isFile() || info.size === 0 || info.size > MAX_IMAGE_BYTES) {
          this.host.log(`contact: skipping picture ${actualPath} (${info.isFile() ? info.size + ' bytes' : 'not a file'})`)
          continue
        }
        const data = await readFile(actualPath)
        const saved = await store.saveImages([{ data, mediaType }])
        for (const attachment of saved) blocks.push({ type: 'image' as const, attachment })
      } catch (error) {
        this.host.log(`contact: picture not shown to her (${path}): ${(error as Error).message}`)
      }
    }
    return blocks
  }

  /** The literal stop: what waits is dropped and what she is doing there ends. */
  private async stop(key: string) {
    clearTimeout(this.timers.get(key))
    this.timers.delete(key)
    this.flushAgain.delete(key)
    delete this.inbox.bursts[key]
    this.save()
    const conversation = this.host.conversations()[key]
    if (!conversation) return
    const agent = await this.agentOf(conversation.sessionId)
    agent.cancel({ kind: 'user' })
    const steward = this.host.ctx.get('kinSteward')
    for (const item of steward?.list() ?? []) {
      if (item.session === conversation.sessionId && item.state === 'running') steward!.stop(item.id)
    }
  }

  /** What is kept here of a message whose source was deleted from her mind goes too (duo-host.mjs `eraseDeleted`). */
  trackedSources() {
    return [...Object.values(this.inbox.bursts), ...Object.values(this.inbox.backlogs)].flatMap(list =>
      list.flatMap(heard => [heard.source, heard.id]))
  }

  async sweep() {
    await this.retryPendingAttachments()
    const sources = [...this.trackedSources(), ...this.deliveries().trackedSources?.() ?? []]
    if (!sources.length) return
    const { deleted } = await this.host.mind.call<{ deleted: string[] }>('deleted-sources', { source_ids: sources })
    if (!deleted.length) return
    if (this.host.forgot) await this.host.forgot(deleted)
    else this.eraseDeleted(deleted)
  }

  eraseDeleted(ids: readonly string[]) {
    const deleted = new Set(ids)
    for (const [id, { delivery }] of this.lastReplies) {
      if (delivery.erased || deleted.has(delivery.id) || delivery.sourceIds?.some(source => deleted.has(source))) this.lastReplies.delete(id)
    }
    const keep = (heard: Heard) => !deleted.has(heard.source) && !deleted.has(heard.id)
    for (const list of [this.inbox.bursts, this.inbox.backlogs]) {
      for (const key of Object.keys(list)) list[key] = list[key]!.filter(keep)
    }
    for (const [key, held] of this.handed) {
      held.burst = held.burst.filter(keep)
      held.backlog = held.backlog.filter(keep)
      if (!held.burst.length) this.handed.delete(key)
    }
    if (this.inbox.pendingAttachments?.length) {
      this.inbox.pendingAttachments = this.inbox.pendingAttachments.filter((item) => {
        const sids = Array.isArray(item.payload.input_source_ids) ? (item.payload.input_source_ids as string[]) : []
        return !deleted.has(item.id) && !sids.some((sid) => deleted.has(sid))
      })
      if (!this.inbox.pendingAttachments.length) delete this.inbox.pendingAttachments
    }
    this.save()
  }

  /** "Typing…" in a conversation's chat while she writes, where the platform has it. */
  typing(sessionId: string, on: boolean) {
    const found = this.channelConversation(sessionId)
    if (found) void this.transportOf(found[1].channel)?.typing?.(found[1].address!, on).catch(() => {})
  }

  /**
   * She is writing in a channel conversation: each paragraph goes out once it is finished (a blank line ends
   * one; the last waits for the message itself, `forward`). All of a step is one delivery, under the session
   * position the step began at.
   */
  stream(session: Session, frame: AssistantStreamFrame) {
    if (frame.type === 'start') {
      const last = this.writing.get(session.id)
      // A step written again after words of it went out is not followed: its message, once whole, says what is left.
      if (last?.out && last.turn === frame.turn && last.step === frame.step && !this.deliveries().get(last.id)?.written?.known) return
      this.rest(session.id)
      const id = `reply:${session.id}:live:${Number(session.seq)}`
      // A session position names one step; a delivery already under it is not this one's to add to.
      const found = this.channelConversation(session.id)
      if (!found || this.deliveries().get(id)) return
      // Wait for the whole follow-up before comparing it. Its first bubble cannot be recalled.
      if (this.sending.has(found[0]) || this.recentReply(session.id, lastUserSeq(session, Number(session.seq)))) return
      this.writing.set(session.id, { turn: frame.turn, step: frame.step, attempt: frame.attemptId, id, blocks: new Map(), out: 0 })
      return
    }
    const writing = this.writing.get(session.id)
    const found = this.channelConversation(session.id)
    if (frame.type !== 'chunk' || frame.chunk.type !== 'text-delta' || writing?.attempt !== frame.attemptId || !found) return
    // Sensitive answers arrive as complete handles. Forward their bubbles once, at commit.
    if (frame.chunk.text.includes(KIN_REF_PREFIX)) return
    writing.blocks.set(frame.chunk.index, (writing.blocks.get(frame.chunk.index) ?? '') + frame.chunk.text)
    const text = [...writing.blocks].sort(([a], [b]) => a - b).map(([, block]) => answerText(block)).join('\n\n')
    // The last piece may still be growing.
    const finished = partsOf(text.split(/\n\s*\n/).slice(0, -1).join('\n\n'))
    if (finished.length <= writing.out) return
    const parts = finished.slice(writing.out)
    const known = writing.out > 0
    writing.out = finished.length
    const [key, conversation] = found
    if (known) return this.go(session, key, this.deliveries().extend(writing.id, parts))
    const { kind, notBefore } = this.replyKind(key, startedBy(session, Number(session.seq) - 1))
    this.go(session, key, this.deliveries().open({
      id: writing.id, kind, key, recipient: conversation.recipient ?? OWNER, transport: conversation.channel, to: conversation.address!,
      parts, written: { session: session.id, turn: writing.turn, step: writing.step }, ...(notBefore ? { notBefore } : {}),
    }))
  }

  /** Her turn there is over, or a new step begins: words that went out from an attempt that never became a message of hers are told to her as said. */
  rest(sessionId: string) {
    const writing = this.writing.get(sessionId)
    this.writing.delete(sessionId)
    const live = writing?.out ? this.deliveries().get(writing.id) : undefined
    const found = this.channelConversation(sessionId)
    if (live && found && !live.written?.known) this.stray(sessionId, found[0], live)
  }

  private replySources(messageId: string, observation: string) {
    const link = this.host.model?.messageLinks?.get(messageId)
    if (!link?.observation) this.host.ctx.get('kin')?.linkMessage?.(messageId, { observation })
    return [messageId, observation, ...(link?.sourceId ? [link.sourceId] : [])]
  }

  private async recoverReplies(key: string, replies: Delivery[]) {
    await this.host.ready
    await this.host.swarmRecoveryReady?.()
    const sessionId = this.host.conversations()[key]?.sessionId
    if (!sessionId) return
    const { session } = await this.agentOf(sessionId)
    const deliveries = this.deliveries()
    const sources = new Set<string>()
    for (const delivery of replies) {
      if (delivery.erased || delivery.withdrawn) continue
      const written = delivery.written
      if (written && !written.known) {
        this.forward(session)
        if (!written.known) this.stray(session.id, key, delivery)
        else for (const id of delivery.sourceIds ?? []) sources.add(id)
        continue
      }
      // Legacy live IDs point to the start of the step, not to the committed message.
      if (!delivery.id.startsWith('reply:' + session.id + ':')) continue
      const start = Number(delivery.id.slice(delivery.id.lastIndexOf(':') + 1))
      const end = written ? Number(session.seq) : start + 1
      for (let seq = start; seq < end; seq++) {
        const event = session.eventAt(SessionSeq(seq))
        if (event?.type !== 'assistant/message') continue
        if (written && (event.data.turn !== written.turn || event.data.step !== written.step)) continue
        const ids = this.replySources(event.data.message.id, `${session.id}:${seq}`)
        deliveries.linkReply(delivery, ids)
        for (const id of ids) sources.add(id)
        break
      }
    }
    if (sources.size) {
      await this.host.ctx.get('kin')?.verifySources?.([...sources])
      await deliveries.eraseDeleted([])
    }
  }

  private async recover() {
    const desktop = this.host.conversations().app
    if (desktop && (existsSync(this.host.file('shared')) || existsSync(this.host.file('voice')))) {
      const { session } = await this.agentOf(desktop.sessionId)
      const deliveries = this.deliveries()
      const restored = new Set<string>()
      const voices: ManagedMedia[] = []
      for (let seq = 0; seq < Number(session.seq); seq++) {
        const event = session.eventAt(SessionSeq(seq))
        if (event?.type !== 'user/message' || event.data.source.kind !== 'kin-said') continue
        const { id, media, attachment } = event.data.source
        const file = media?.file ?? attachment?.file
        if (!file) continue
        const split = id.lastIndexOf(':')
        const parent = deliveries.get(id.slice(0, split))
        const index = parent?.transport === 'app' ? Number(id.slice(split + 1)) : 0
        const key = parent?.transport === 'app' ? parent.id : id
        let item = deliveries.mediaFor(key, index)
        if (!item?.messageId) {
          const sources = this.host.model?.messageSources?.(event.data) ?? this.host.sensitiveRefs?.sourceIdsIn(event.data) ?? []
          item = deliveries.restore(key, index, session.id, file, sources, { seq: String(seq), messageId: event.data.id })
          if (item) for (const source of [key, event.data.id, ...sources]) restored.add(source)
        }
        // Older private observations returned only the job receipt. Resolve their original keys in one batch.
        if (item && key.startsWith('voice:') && item.messageId === event.data.id) {
          const link = this.host.model?.messageLinks?.get(event.data.id)
          if (link?.sourceId && item.sourceIds.includes(link.sourceId)) continue
          if (!link?.observation) this.host.ctx.get('kin')?.linkMessage?.(event.data.id, { observation: key })
          restored.add(event.data.id)
          voices.push(item)
        }
      }
      // Register every surviving use before releasing a file shared by older messages.
      if (restored.size) {
        await this.host.ctx.get('kin')?.verifySources?.([...restored])
        await deliveries.eraseDeleted([])
        for (const item of voices) {
          const source = this.host.model?.messageLinks?.get(item.messageId!)?.sourceId
          if (source && !item.withdrawn && !item.sourceIds.includes(source)) deliveries.rememberMedia(item.id, [source])
        }
      }
    }
  }

  /**
   * What she said in a channel conversation goes out, each message once (its delivery id is the session
   * position). Called as messages are committed and again when she is done, which also catches up after a restart.
   * Paragraphs that went out as she wrote the message are not sent again: the rest joins their delivery.
   */
  forward(session: Session) {
    const found = this.channelConversation(session.id)
    if (!found) return
    const [key, conversation] = found
    const end = Number(session.seq)
    for (let seq = this.forwarded[session.id] ?? 0; seq < end; seq++) {
      const event = session.eventAt(SessionSeq(seq))
      const text = event?.type === 'assistant/message' ? textOf(event.data.message.content) : ''
      if (event?.type !== 'assistant/message' || !text) continue
      const { turn, step } = event.data
      const sourceIds = this.replySources(event.data.message.id, `${session.id}:${seq}`)
      const live = this.deliveries().written(session.id, turn, step)
      if (this.deliveries().erased(sourceIds)) {
        if (live) {
          this.deliveries().linkReply(live, sourceIds)
          void this.deliveries().eraseDeleted([]).catch(error => this.host.log(`contact: ${error.message}`))
        }
        continue
      }
      const parts = partsOf(text).flatMap(part => {
        if (!('text' in part) || !isKinRef(part.text)) return [part]
        const resolved = this.host.sensitiveRefs.resolveText(part.text)
        if (resolved.hadErased) return []
        return partsOf(resolved.text)
      })
      let same = 0
      while (live && same < live.parts.length && same < parts.length && wordsIn(live.parts[same]!) === wordsIn(parts[same]!)) same++
      // What went out as she wrote is how the message begins: the rest follows in the same delivery.
      if (live && same === live.parts.length && !live.withdrawn) {
        this.deliveries().linkReply(live, sourceIds)
        if (parts.length > same) this.go(session, key, this.deliveries().extend(live.id, parts.slice(same)), seq)
        continue
      }
      // Written again differently after a broken attempt: nothing more of the old words goes, and the message
      // leaves out only the leading paragraphs a platform already has.
      if (live) {
        same = Math.min(same, live.sent.length)
        if (!live.written?.known) this.stray(session.id, key, live, same)
      }
      if (parts.length === same) continue
      const { kind, notBefore } = this.replyKind(key, startedBy(session, seq))
      this.go(session, key, this.deliveries().open({
        id: `reply:${session.id}:${seq}`, kind, key, recipient: conversation.recipient ?? OWNER,
        transport: conversation.channel, to: conversation.address!, parts: parts.slice(same), sourceIds,
        ...(this.host.model?.sensitiveSourceIds?.has(session.id)
          ? { sensitiveSourceIds: [...this.host.model.sensitiveSourceIds.get(session.id)!] } : {}), ...(notBefore ? { notBefore } : {}),
      }), seq)
    }
    this.forwarded[session.id] = end
    this.host.save('forwarded.json', this.forwarded)
  }

  private recentReply(sessionId: string, userSeq: number) {
    const last = this.lastReplies.get(sessionId)
    if (last && last.userSeq === userSeq && Date.now() - last.at < REPLY_WINDOW_MS && !last.delivery.erased) return last
  }

  /** Check in send order, including when two completed answers reached forward() together. */
  private go(session: Session, key: string, delivery: Delivery, seq = Number(session.seq)) {
    const userSeq = lastUserSeq(session, seq)
    void this.queue(key, async () => {
      const last = this.recentReply(session.id, userSeq)
      if (last && !delivery.written && isNearDuplicateReply(last.text, delivery.parts.map(wordsIn).join('\n\n'))
          && this.deliveries().discard(delivery.id)) return
      const sent = await this.deliveries().send(delivery.id)
      if (sent.sent[0]?.state !== 'accepted') return
      this.host.timeline.landed(session.id)
      if (sent.erased || this.closed) return
      const text = sent.parts.filter((_, i) => sent.sent[i]?.state === 'accepted').map(wordsIn).join('\n\n')
      if ([...text].length < MIN_REPLY_LENGTH) this.lastReplies.delete(session.id)
      else this.lastReplies.set(session.id, { text, at: Date.now(), userSeq, delivery: sent })
    }).catch(() => {})
  }

  /**
   * Words of `live` from part `from` on are in no message of hers. What has not gone is taken back; what a
   * platform took, she said: the conversation and her memory are told so, once what was on its way has landed.
   */
  private stray(sessionId: string, key: string, live: Delivery, from = 0) {
    if (this.telling.has(live.id)) return
    this.telling.add(live.id)
    this.deliveries().withdraw(live.id)
    void this.queue(key, async () => {}).then(async () => {
      if (live.erased) return
      const went = live.parts.slice(from, live.sent.length)
      // Her memory keeps as said only what a platform took; the conversation is told of one still unsure, as unsure.
      const sure = went.filter((_part, index) => live.sent[from + index]?.state === 'accepted')
      if (went.length) {
        const unsure = sure.length < went.length ? '；最后一句还没确认对方收到' : ''
        await this.say(sessionId, 'told:' + live.id, went.map(wordsIn).join('\n\n'), '这几句在你写到一半时已经发给对方了，那一次没有写完' + unsure, undefined, undefined, { delivery: live })
      }
      if (sure.length && !live.erased) {
        await this.host.mind.call('observe', { id: live.id, text: sure.map(wordsIn).join('\n\n'), at: live.at, ...this.host.ctx.get('kin')!.scopeOf(sessionId) })
      }
      this.deliveries().mark(live.id, { written: { ...live.written!, known: true } })
    }).catch((error: Error) => this.host.log(`contact: ${live.id} not told to her: ${error.message}`))
      .finally(() => this.telling.delete(live.id))
  }

  queue(key: string, work: () => Promise<unknown>): Promise<unknown>
  queue<T>(key: string, work: () => Promise<T>, options: { propagate: true }): Promise<T>
  queue<T>(key: string, work: () => Promise<T>, options?: { propagate?: boolean }): Promise<T | undefined> {
    const prev = this.sending.get(key) ?? Promise.resolve()
    let tail!: Promise<void>
    let value: T | undefined
    let failed: unknown
    let didFail = false
    const step = prev.then(async () => {
      try {
        // A failed session read must be retried before the next reconnect can release the old queue.
        const replies = this.recovering.get(key)
        if (replies) {
          await this.recoverReplies(key, replies)
          this.recovering.delete(key)
        }
        value = await work()
      } catch (error) {
        didFail = true
        failed = error
        this.host.log(`contact: sending in ${key}: ${(error as Error).message}`)
      } finally {
        if (this.sending.get(key) === tail) this.sending.delete(key)
      }
    })
    tail = step
    this.sending.set(key, tail)
    return step.then(() => {
      if (didFail && options?.propagate) throw failed
      return value
    })
  }

  /**
   * Her words, sent from outside this conversation, told to it as hers once they went out (outward-effects.mjs),
   * between her turns. The same id is never told twice. Returns the message's place in the session.
   */
  async say(
    sessionId: string,
    id: string,
    text: string,
    note: string,
    media?: { kind: 'image' | 'voice'; file: string },
    attachment?: { kind: 'file' | 'video'; file: string; name: string },
    origin?: { item?: ManagedMedia; delivery?: Delivery; sources?: string[] },
  ): Promise<string> {
    const { item, delivery } = origin ?? {}
    const sources = item?.sourceIds ?? origin?.sources ?? delivery?.sourceIds ?? []
    const check = () => {
      if (item) this.deliveries().assertLive(item)
      if (delivery?.erased || this.deliveries().erased?.([id, ...sources])) throw new Error('来源已撤回')
    }
    check()
    const agent = await this.agentOf(sessionId)
    check()
    const session = agent.session
    const receipt = async (seq: number) => {
      const event = session.eventAt(SessionSeq(seq))
      if (event?.type !== 'user/message' || event.data.source.kind !== 'kin-said' || event.data.source.id !== id)
        throw new Error('找不到这次发送的原消息')
      if (item) this.deliveries().attach(item, String(seq), event.data.id)
      this.host.ctx.get('kin')?.linkMessage?.(event.data.id, { rests: [id, ...sources] })
      await this.host.ctx.get('sessions')?.flush(session)
      check()
      return String(seq)
    }
    let scanned = 0
    const previous = () => {
      const end = Number(session.seq)
      for (let seq = end - 1; seq >= scanned; seq--) {
        const event = session.eventAt(SessionSeq(seq))
        if (event?.type === 'user/message' && event.data.source.kind === 'kin-said' && event.data.source.id === id) return event
      }
      scanned = end
    }
    const prior = previous()
    if (prior) return receipt(Number(prior.seq))
    const message = createUserMessage({
      content: [{ type: 'text', text: `（${note}）\n${text}` }],
      source: { kind: 'kin-said', id, text, ...(media ? { media } : {}), ...(attachment ? { attachment } : {}) },
    })
    for (let tries = 0; ; tries++) {
      await agent.whenIdle()
      check()
      let seq: number
      try {
        const event = await agent.runMaintenance(async () => {
          assertReceiptSurfaceReady(session)
          check()
          return previous() ?? session.append('user/message', message, { surfaceOp: 'append' })
        })
        seq = Number(event.seq)
      } catch (error) {
        check()
        // A turn began between the idle and the append: tell it after that turn.
        if (error instanceof ReceiptSurfaceNotReadyError || tries >= 3) throw error
        continue
      }
      // Once appended, a failed disk flush must retry persistence, never append the same notice again.
      return receipt(seq)
    }
  }

  /** Her desktop chat as a platform: a message she sends there is told to that conversation. */
  readonly app: Transport = {
    id: 'app',
    start: async () => {},
    close: async () => {},
    status: () => ({ state: 'connected' }),
    send: async (_to: Address, part: Part, id: string) => {
      const split = id.lastIndexOf(':')
      const index = Number(id.slice(split + 1))
      const deliveryId = id.slice(0, split)
      const delivery = this.deliveries().get?.(deliveryId)
      const item = this.deliveries().mediaFor?.(deliveryId, index)
      const sessionId = delivery?.directDesktop?.sessionId
        ?? (await this.host.conversation('app', { channel: 'app', title: '和 KIN 的聊天' })).sessionId
      const sayId = delivery?.directDesktop && index === 0 ? delivery.directDesktop.sayId : id
      const toName = this.host.ctx.get?.('kin')?.nameOf?.(delivery?.recipient ?? OWNER) ?? ownerOf(this.host)
      let text: string
      let note = `你主动发给${toName}的消息`
      let media: { kind: 'image' | 'voice'; file: string } | undefined
      let attachment: { kind: 'file' | 'video'; file: string; name: string } | undefined
      if ('text' in part) {
        // The desktop transport appends a durable kin-said message. Keep its original handle.
        const saved = delivery?.parts[index]
        text = saved && 'text' in saved ? saved.text : part.text
      } else {
        const mediaKind = part.kind === 'image' || part.kind === 'voice' ? part.kind : undefined
        const resolvedFile = resolve(part.file)
        const sharedRoot = resolve(this.host.file('shared'))
        const allowedRoots = [resolve(this.host.file('voice')), resolve(join(this.host.file('memes'), 'originals')), sharedRoot]
        const rel = relative(resolve(this.host.config.dataDir), resolvedFile).split(sep).join('/')
        const inAllowed = Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel) && allowedRoots.some((root) => resolvedFile.startsWith(root + sep)))
        const inShared = Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel) && resolvedFile.startsWith(sharedRoot + sep))
        const displayName = part.label || basename(part.file)
        if (mediaKind && inAllowed) {
          media = { kind: mediaKind, file: rel }
          if (mediaKind === 'voice') keepVoiceFile(this.host.file('voice'), resolvedFile)
        } else if ((part.kind === 'file' || part.kind === 'video') && inShared) {
          attachment = { kind: part.kind, file: rel, name: displayName }
        }
        text = part.stickerId
          ? `[表情包：${displayName}]`
          : attachment
            ? `[${PART_WORDS[part.kind]}：${displayName}]（/api/kin/media?file=${encodeURIComponent(rel)}）`
            : `[${PART_WORDS[part.kind]}：${displayName}]`
        if (part.stickerId) note = `你主动发给${toName}的表情`
        else if (part.kind === 'voice') note = `你主动发给${toName}的语音`
        else if (part.kind === 'image') note = `你主动发给${toName}的图片`
        else note = `你主动发给${toName}的文件`
      }
      try {
        return { state: 'accepted', platformId: await this.say(sessionId, sayId, text, note, media, attachment, { item, delivery }) }
      } catch (error) {
        if (error instanceof ReceiptSurfaceNotReadyError) return { state: 'failed', reason: error.message }
        throw error
      }
    },
  }

  private channelConversation(sessionId: string): [string, Conversation] | undefined {
    const found = Object.entries(this.host.conversations()).find(([, conversation]) => conversation.sessionId === sessionId)
    return found && found[1].channel !== 'app' && found[1].address ? found : undefined
  }

  private async agentOf(sessionId: string) {
    const resolved = await this.host.ctx.get('sessionController')!.resolveAgent(sessionId as never)
    if ('error' in resolved) throw new Error('her session is not open: ' + (resolved.error.message || JSON.stringify(resolved.error)))
    return resolved.agent
  }

  private save() {
    this.host.save('inbox.json', this.inbox)
  }
}

export const PLATFORMS: Record<string, string> = { wechat: '微信', feishu: '飞书' }

/** An arrival in words: its text, a voice message's transcript, and where anything else that came with it was saved. */
function wordsOf(message: Inbound): string {
  const files = (message.files ?? []).map((file) => file.transcript ?? `[${PART_WORDS[file.kind]}${file.name ? '：' + file.name : ''}] ${file.path}`)
  return [message.text?.trim(), ...files].filter(Boolean).join('\n')
}
export const IMAGE_TYPES: Record<string, ImageMediaType> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }

const MAX_SEND_FILE_BYTES = 50 * 1024 * 1024

/** A file she sends, as its platform takes it. `named`: the owner asked for this very file (explicit-wechat.mjs). */
export async function fileOf(file: string, named: boolean): Promise<Part> {
  const info = await stat(file)
  if (!info.isFile() || info.size === 0) throw new Error('这不是一个可发送的普通文件')
  if (info.size > MAX_SEND_FILE_BYTES) throw new Error('文件超过 50 MB 上限，没法发出去')
  if (!extname(file)) {
    const handle = await open(file, 'r')
    try {
      const header = Buffer.alloc(12)
      const { bytesRead } = await handle.read(header, 0, header.length, 0)
      if (imageType(header.subarray(0, bytesRead))) return { file, kind: 'image', named }
    } finally { await handle.close() }
  }
  const kind = /\.(png|jpe?g|webp|gif|hei[cf])$/i.test(file) ? 'image' : /\.(mp4|mov|m4v|webm)$/i.test(file) ? 'video' : 'file'
  return { file, kind, named }
}

/** A message as she sends it: a blank line between paragraphs is a new bubble, as people send them. */
export function partsOf(text: string): Part[] {
  return text.split(/\n\s*\n/).map((piece) => piece.trim()).filter(Boolean).map((piece) => ({ text: piece }))
}

/** What began the turn a message of hers belongs to: a person (`kin-channel`), a reminder (`schedule`), … */
function startedBy(session: Session, seq: number): string {
  for (let at = seq; at >= 0; at--) {
    const event = session.eventAt(SessionSeq(at)) as SessionEvent | undefined
    if (event?.type === 'user/message' && event.data.source.kind !== 'kin-context') return event.data.source.kind
  }
  return 'user'
}

const wordsIn = (part: Part) => ('text' in part ? part.text : '')

function textOf(content: readonly { type: string; text?: string }[]): string {
  return content.flatMap((block) => (block.type === 'text' && block.text?.trim() ? [answerText(block.text).trim()] : [])).join('\n\n')
}
