/**
 * M6: the people she talks with, her conversations on other platforms, and reaching out on her own.
 * - people.ts: who's who (the owner sets it on her page); Core knows each by an id, and every mind call
 *   in a conversation names whose it is, so what is the owner's alone stays the owner's;
 * - conversations.ts: arrivals into her sessions, her words back out; deliveries.ts: everything sent, once;
 * - proactive.ts: her minute for reaching out, in her own voice (draft.ts), within the owner's rules (rules.ts).
 * - look.ts: her other conversations, as she looks at them from the one she is in.
 * The preset's half (preset.ts here) watches her sessions and gives her the relay, file, voice, sticker and
 * conversations tools, through `kinContact`.
 */
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { convertHeicToJpg, isHeic } from '../channels/store.js'
import type { Part, Transport, Transports } from '../channels/transport.js'
import { keepVoiceFile } from '../channels/voice.js'
import type { Host } from '../index.js'
import { Conversations, fileOf, IMAGE_TYPES, partsOf, PLATFORMS } from './conversations.js'
import { Deliveries, PART_WORDS, type Delivery } from './deliveries.js'
import { look } from './look.js'
import { EMPTY, isGroup, isOwner, mutateCallnames, nameOf, OWNER, ownersPhraseOf, revise, type CallnameMutation, type People } from './people.js'
import { Reaching, type Place } from './proactive.js'
import { asked, budget, corePolicy, DEFAULT_RULES, quiet, quietEnds, reached, reviseRules, type Activity, type Rules } from './rules.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    kinContact: ContactService
    kinTransports: Transports
  }
}

/** What the KIN preset's per-session half asks of her conversations. */
export interface ContactService {
  /** Output is queued or waiting for a platform receipt, even if the model has finished. */
  readonly sending: boolean
  /** Result-recording failures stay visible while other conversations continue normally. */
  settlementFailures(): { id: string; reason: string }[]
  /** A turn began or ended in one of her sessions. */
  status(sessionId: string, running: boolean): void
  /** Something was written in one of her sessions. */
  event(session: Session, event: SessionEvent): void
  /** She is writing in one of her sessions: on a platform, each finished paragraph goes out. */
  stream(session: Session, frame: AssistantStreamFrame): void
  observed(messageId: string, observation: string, sourceId: string): void
  /** Her words for someone else, through their conversation (`via`: which of them, when there are several); answers how it went, in words for her. */
  tell(sessionId: string, callId: string, to: string, text: string, via?: string): Promise<string>
  /** When and where someone last spoke to her: a turn nobody started (a reminder, word of her helpers) may find them elsewhere. */
  heardFrom(recipient: string): { at: string; where: string } | undefined
  /**
   * The person she is talking with asked her to leave them be: until a time (`15:00`, `2026-01-02 09:00`) or for
   * some minutes; 0 minutes takes it back. Answers what now holds, in words for her.
   */
  quiet(sessionId: string, until?: string, minutes?: number): string
  /** Until when someone asked her to leave them be, in words, while that holds. */
  askedToWait(recipient: string): string | undefined
  /** A file into the WeChat / Feishu conversation she is in; `asked`: the person she is talking with asked for it. */
  send(sessionId: string, callId: string, file: string, asked: boolean, to?: string, via?: string, original?: boolean): Promise<string>
  /** Her voice saying `text` (`style`: how she says it), in the conversation she is in. */
  voice(sessionId: string, callId: string, text: string, style?: string): Promise<string>
  /** The sticker from her meme library that best fits `meaning`, in the conversation she is in. */
  sticker(sessionId: string, callId: string, meaning: string): Promise<string>
  /** Save a received image/meme into her meme library so she can reuse it later. */
  saveSticker(sessionId: string, input: { file: string; description: string; tags?: string[]; emotions?: string[]; contexts?: string[]; ocr?: string }): string
  /** Her other conversations from the one she is in (look.ts): all of them, what was said with `who`, or full attachment paths (`attachments: true`). */
  look(sessionId: string, who?: string, query?: string, limit?: number, attachments?: boolean): Promise<string>
  /** The people and groups she can tell things to. */
  names(): string[]
  /** Add/remove a person's nickname/title or context-specific way to refer to them in front of another person/group. */
  updateCallnames(input: CallnameMutation): string
  /** Bound destinations and agendas for her main heartbeat review. */
  reviewTargets(): Promise<Record<string, unknown>>
}

/** What the host itself tells the owner when something of hers did not go through (owner-notice.mjs). Never her words. */
const NOTICES = {
  stopped: '刚才这条回复没能完成，原消息还在，不用重复发。',
  unknown: '刚才有一条回复核对并重试了几次，仍未确认送达。你可以看一下有没有收到。',
  partial: '刚才只送达了一部分，已送达的不会重发。',
  media: '刚才的附件发送失败。',
}
const HOUR = 3_600_000
const MAX_MEDIA_BYTES = 32 * 1024 * 1024
export const MAX_SEND_FILE_BYTES = 50 * 1024 * 1024
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.dsh', 'keychains'])
const SENSITIVE_FILE_RE = /^(?:\.env(?:\..+)?|.*\.env|channels\.json|\.netrc|\.npmrc|\.pypirc|id_rsa(?:\..+)?|id_ed25519(?:\..+)?|id_ecdsa(?:\..+)?|id_dsa(?:\..+)?|authorized_keys|known_hosts|credentials(?:\.json)?|.*\.(?:pem|key|p12|pfx|jks|sqlite|sqlite3|sqlite3-wal|sqlite3-shm|db|db-wal|db-shm))$/i
const SYSTEM_SECRET_PATHS = new Set(['/etc/passwd', '/etc/shadow', '/etc/sudoers', '/etc/master.passwd'])

/**
 * Validates a local path before `kin_send_file` queues it: resolves symlinks via `realpathSync`, enforces
 * regular file + 50 MiB size cap, and blocks credential/key files and Kin's internal dataDir state/config.
 */
export function validateSendFile(file: string, dataDir: string): string {
  const raw = file.trim()
  if (!raw || raw.includes('\0')) throw new Error('文件路径无效')
  let real: string
  try {
    real = realpathSync(resolve(raw))
  } catch {
    throw new Error('找不到要发送的文件')
  }
  const info = statSync(real)
  if (!info.isFile() || info.size === 0) throw new Error('只能发送非空的普通文件')
  if (info.size > MAX_SEND_FILE_BYTES) throw new Error('文件超过 50 MB 上限，没法发出去')

  const lowerReal = real.toLowerCase()
  if (SYSTEM_SECRET_PATHS.has(lowerReal)) throw new Error('不能发送系统敏感文件')
  const segments = lowerReal.split(sep).filter(Boolean)
  if (segments.some((seg) => SENSITIVE_DIR_SEGMENTS.has(seg)) || lowerReal.includes(`${sep}.config${sep}gh${sep}`)) {
    throw new Error('不能发送凭据或密钥目录里的文件')
  }
  const name = basename(real)
  if (SENSITIVE_FILE_RE.test(name)) throw new Error('不能发送凭据、密钥或数据库文件')

  const realData = safeRealpath(dataDir) ?? resolve(dataDir)
  if (real === realData || real.startsWith(realData + sep)) {
    const rel = relative(realData, real).split(sep).join('/')
    const first = rel.split('/')[0] ?? ''
    const isReceivedMedia = /^channels\/[^/]+\/media\//.test(rel)
    const isMemeOriginal = rel.startsWith('memes/originals/')
    const isCreation = rel.startsWith('KIN/creations/')
    const isVoice = rel.startsWith('voice/')
    const blockedTopDir = first === 'state' || first === 'hearing'
      || (first === 'channels' && !isReceivedMedia)
      || (first === 'memes' && !isMemeOriginal)
    const blockedInternalFile = !isReceivedMedia && !isCreation
      && (/\.(?:json|env|sqlite|sqlite3|sqlite3-wal|sqlite3-shm|db|db-wal|db-shm|log|tmp)$/i.test(name) || /^persona\./i.test(name))
    if (blockedTopDir || blockedInternalFile || (isVoice && name.startsWith('.'))) {
      throw new Error('不能发送 KIN 自己的运行配置或数据目录内部文件')
    }
  }
  return real
}
const MEDIA_TYPES: Record<string, string> = {
  ...IMAGE_TYPES,
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.webm': 'audio/webm',
}
const SHARED_FILE_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/** Whether a local file can be served via `/api/kin/media` once staged in `shared/` (matching extension + size cap). */
export function isDesktopServableFile(filePath: string, size?: number): boolean {
  const ext = extname(filePath).toLowerCase()
  if (!MEDIA_TYPES[ext] && !SHARED_FILE_TYPES[ext]) return false
  if (typeof size === 'number' && (size <= 0 || size > MAX_SEND_FILE_BYTES)) return false
  return true
}

function safeRealpath(path: string): string | undefined {
  try { return realpathSync(path) } catch { return undefined }
}

function mediaError(error: string, status: number): Response {
  return new Response(JSON.stringify({ error }), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' },
  })
}

/**
 * Serves Kin's stickers (`memes/originals/`), voice messages (`voice/`), and desktop-staged files (`shared/`)
 * with realpath symlink containment, strict extension allowlist, size limit, nosniff, immutable meme caching,
 * and HTTP Range 206 support. Accepts both `?file=` and `?path=` query parameters.
 */
export function serveMedia(request: Request, dataDir: string): Response {
  const params = new URL(request.url).searchParams
  const rel = params.get('file') ?? params.get('path') ?? ''
  if (!rel || rel.includes('\0') || isAbsolute(rel)) return mediaError('not hers to show', 403)
  const voiceDir = resolve(dataDir, 'voice')
  const memesDir = resolve(dataDir, 'memes', 'originals')
  const sharedDir = resolve(dataDir, 'shared')
  const candidate = resolve(dataDir, rel)
  if (![voiceDir, memesDir, sharedDir].some((dir) => candidate.startsWith(dir + sep))) return mediaError('not hers to show', 403)
  let target: string
  try {
    target = realpathSync(candidate)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? mediaError('media not found', 404) : mediaError('not hers to show', 403)
  }
  const voiceRoot = safeRealpath(voiceDir)
  const memesRoot = safeRealpath(memesDir)
  const sharedRoot = safeRealpath(sharedDir)
  const allowedRoots = [voiceRoot, memesRoot, sharedRoot].filter((root): root is string => Boolean(root))
  if (!allowedRoots.some((root) => target.startsWith(root + sep))) return mediaError('not hers to show', 403)
  const info = statSync(target)
  if (!info.isFile()) return mediaError('not hers to show', 403)
  const inShared = Boolean(sharedRoot && target.startsWith(sharedRoot + sep))
  if (info.size > (inShared ? MAX_SEND_FILE_BYTES : MAX_MEDIA_BYTES)) return mediaError('media file too large', 413)
  const ext = extname(target).toLowerCase()
  const inlineType = MEDIA_TYPES[ext]
  const attachmentType = !inlineType && inShared ? SHARED_FILE_TYPES[ext] : undefined
  const contentType = inlineType ?? attachmentType
  if (!contentType) return mediaError('unsupported media type', 403)
  const isHashedMeme = Boolean(memesRoot && target.startsWith(memesRoot + sep) && /^[0-9a-f]{16,64}\.[a-z0-9]+$/i.test(basename(target)))
  const baseHeaders: Record<string, string> = {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    'x-content-type-options': 'nosniff',
    'cache-control': isHashedMeme ? 'public, max-age=31536000, immutable' : 'private, max-age=3600',
    ...(attachmentType ? {
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(target))}`,
      'content-security-policy': 'sandbox',
    } : {}),
  }
  const size = info.size
  const rangeHeader = request.headers.get('range')?.trim()
  if (!rangeHeader || !/^bytes=/i.test(rangeHeader)) {
    return new Response(new Uint8Array(readFileSync(target)), {
      status: 200,
      headers: { ...baseHeaders, 'content-length': String(size) },
    })
  }
  const unsat = () => new Response(null, {
    status: 416,
    headers: { 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' },
  })
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader)
  if (!match || (!match[1] && !match[2]) || size === 0) return unsat()
  let start: number
  let end: number
  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return unsat()
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) return unsat()
  const length = end - start + 1
  const chunk = Buffer.alloc(length)
  const fd = openSync(target, 'r')
  try {
    let offset = 0
    while (offset < length) {
      const n = readSync(fd, chunk, offset, length - offset, start + offset)
      if (n <= 0) break
      offset += n
    }
    const body = offset === length ? chunk : chunk.subarray(0, offset)
    if (body.byteLength === 0) return unsat()
    return new Response(new Uint8Array(body), {
      status: 206,
      headers: {
        ...baseHeaders,
        'content-length': String(body.byteLength),
        'content-range': `bytes ${start}-${start + body.byteLength - 1}/${size}`,
      },
    })
  } finally {
    closeSync(fd)
  }
}

export function contact(host: Host) {
  let people = host.load<People & { configVersion?: number }>('people.json', EMPTY)
  const peopleVersion = () => people.configVersion ?? 1
  host.introduce(people)
  let rules: Rules = { ...DEFAULT_RULES, ...host.load<Partial<Rules>>('contact.json', {}) }
  const activities = host.load<Record<string, Activity>>('activity.json', {})
  const activity = (id: string) => activities[id] ?? {}
  const note = (id: string, change: Partial<Activity>) => {
    activities[id] = { ...activity(id), ...change }
    host.save('activity.json', activities)
  }
  // Core reads the rules beside its config, so her reviews see what holds her back.
  const writePolicy = () => host.save('proactive-policy.json', corePolicy(rules))
  writePolicy()

  let transports: Transports | undefined
  const transportOf = (id: string): Transport | undefined => (id === 'app' ? conversations.app : transports?.get?.(id))
  const deliveries = new Deliveries(host, transportOf, (delivery) => settled(delivery))
  const conversations = new Conversations(host, () => people, () => deliveries, transportOf,
    (id, at, key) => note(id, { heard: at, via: key }),
    (_key, startedBy) => (startedBy === 'schedule' ? { kind: 'reminder', ...(quiet(rules) ? { notBefore: quietEnds(rules).toISOString() } : {}) } : { kind: 'reply' }))
  const reaching = new Reaching(host, () => people, () => rules, activity, note, deliveries, conversations)
  host.ctx.effect(() => () => conversations.close(), 'kin conversations')

  const pendingDesktop = new Set<Promise<void>>()
  // Session-note appends (`conversations.say` awaits `agent.whenIdle()`) must never block inside
  // `conversations.queue` or synchronous tool calls, or a running session self-deadlocks waiting on itself.
  const deferSay = (work: () => Promise<unknown>, label: string) => {
    let pending!: Promise<void>
    pending = work().then(() => {}, (error: Error) => {
      host.log(`${label}: ${error.message}`)
    }).finally(() => { pendingDesktop.delete(pending) })
    pendingDesktop.add(pending)
  }

  // The platforms come and go with the channels module; what arrives on any of them is hers to place.
  host.ctx.inject(['kinTransports'], (ctx) => {
    transports = ctx.kinTransports
    ctx.effect(() => ctx.kinTransports.onInbound((message) => conversations.receive(message)), 'kin arrivals')
    if (ctx.kinTransports.onConnected) {
      ctx.effect(() => ctx.kinTransports.onConnected!((channel) => {
        deliveries.clearBackoff(channel)
        if (host.heartbeat.frozen) return
        void deliveries.tick((delivery) => reaching.may(delivery), (key, work) => conversations.queue(key, work))
          .catch((error: Error) => host.log(`contact: reconnect tick (${channel}): ${error.message}`))
      }), 'kin transport reconnect')
    }
    if (ctx.kinTransports.onRemoved) {
      ctx.effect(() => ctx.kinTransports.onRemoved!((channel) => {
        for (const [id, act] of Object.entries(activities)) {
          if (act.via?.startsWith(channel + ':')) note(id, { via: undefined })
        }
      }), 'kin transport removed')
    }
    ctx.effect(() => () => { transports = undefined }, 'kin transports gone')
  })

  const existingFileForPart = (delivery: Delivery, index: number) => {
    const part = delivery.parts[index]
    if (!part || !('file' in part) || part.stickerId) return undefined
    const media = deliveries.mediaFor?.(delivery.id, index)
    const candidate = media?.originPath || part.file
    try { if (existsSync(candidate) && statSync(candidate).isFile()) return candidate } catch {}
    try { if (existsSync(part.file) && statSync(part.file).isFile()) return part.file } catch {}
    return undefined
  }
  const existingFileOf = (delivery: Delivery) => {
    for (let index = 0; index < delivery.parts.length; index++) {
      if (delivery.sent[index]?.state !== 'accepted') continue
      const found = existingFileForPart(delivery, index)
      if (found) return found
    }
  }

  /** A delivery that is no longer pending: Core settles its attempt, her memory and the conversation hear what she sent. */
  async function settled(delivery: Delivery) {
    if (delivery.erased && delivery.kind !== 'contact') {
      deliveries.mark(delivery.id, { remembered: true })
      return
    }
    const acceptedEntries = delivery.parts.flatMap((part, index) => (
      delivery.sent[index]?.state === 'accepted' ? [{ part, sent: delivery.sent[index]!, index }] : []
    ))
    const accepted = acceptedEntries.map((entry) => entry.sent)
    const ids = acceptedEntries.map(({ sent, index }) => sent.platformId ?? `${delivery.id}:${index}`)
    const formatParts = (parts: Delivery['parts'], receipts?: Delivery['sent']) => parts.map((part, index) => {
      if ('text' in part) return part.text
      const preview = receipts?.[index]?.preview ? '，缩小的预览' : ''
      if (part.stickerId) return `[表情包：${part.label || basename(part.file)}${preview}]`
      if (part.label) return `[${PART_WORDS[part.kind]}：${part.label}${preview}]`
      return `[${PART_WORDS[part.kind]}：${basename(part.file)}${preview}]`
    }).join('\n\n')
    const words = formatParts(acceptedEntries.map((entry) => entry.part), accepted)
    const acceptedOriginPaths = new Set<string>()
    for (const entry of acceptedEntries) {
      if ('file' in entry.part && !entry.part.stickerId) {
        acceptedOriginPaths.add(entry.part.file)
        const media = deliveries.mediaFor?.(delivery.id, entry.index)
        if (media?.originPath) acceptedOriginPaths.add(media.originPath)
      }
    }
    const missingRequired = (delivery.requiredFiles ?? []).some((req) => !acceptedOriginPaths.has(req))
    const filePath = existingFileOf(delivery)
    const inputSources = delivery.sourceIds?.length ? { input_source_ids: delivery.sourceIds } : {}
    const scope = { recipient_person_id: delivery.recipient, conversation_key: delivery.key }
    const told = delivery.state === 'accepted' || (delivery.state === 'needs-review' && accepted.length > 0)
    if (delivery.kind === 'contact') {
      const hasUnknown = delivery.sent.some((sent) => sent.state === 'unknown')
      const state = {
        accepted: 'accepted',
        'needs-review': accepted.length ? 'accepted' : 'unconfirmed',
        unknown: 'unconfirmed',
        cancelled: accepted.length ? 'accepted' : hasUnknown ? 'unconfirmed' : 'canceled',
        pending: '',
      }[delivery.state]
      const isPartial = accepted.length < delivery.parts.length || missingRequired
      await host.mind.call('settle', {
        attempt_id: delivery.id, state, ...scope,
        ...(state === 'accepted' ? {
          message_id: ids[0], message_ids: ids, partial: isPartial,
          canceled_bubbles: Math.max(delivery.parts.length - accepted.length, missingRequired ? 1 : 0),
        } : {}),
        ...(state === 'canceled' ? { aborted_before_send: true, reason: delivery.reason ?? 'Delivery refused before sending' } : {}),
        ...(state === 'unconfirmed' ? { reason: 'Receipt requires reconciliation' } : {}),
      })
      if (state === 'canceled') {
        await host.mind.call('share-cancel', { draft_id: delivery.id })
          .catch((error: Error) => host.log(`contact: share-cancel failed for ${delivery.id}: ${error.message}`))
      }
    }
    if (delivery.erased) {
      deliveries.mark(delivery.id, { remembered: true })
      return
    }
    if (told && delivery.kind !== 'notice') {
      const recordAcceptedParts = async (origin: string, entries: typeof acceptedEntries) => {
        for (let pos = 0; pos < entries.length; pos++) {
          const entry = entries[pos]!
          const msgId = entry.sent.platformId ?? `${delivery.id}:${entry.index}`
          const partText = formatParts([entry.part], [entry.sent])
          const partArtifact = existingFileForPart(delivery, entry.index)
          const receipt = await host.mind.call('runtime-event', {
            id: pos === 0 ? delivery.id : `${delivery.id}:part:${entry.index}`,
            bubble_id: `${delivery.id}:${entry.index}`,
            kind: 'delivery', at: delivery.at, text: pos === 0 ? words : partText,
            state: 'accepted', message_id: msgId, message_ids: pos === 0 ? ids : [msgId],
            channel: delivery.transport, delivery_id: delivery.id, origin,
            expected_bubbles: delivery.parts.length,
            ...(delivery.kind === 'contact' ? { draft_id: delivery.id } : {}),
            ...(pos === 0 && delivery.references?.length ? { references: delivery.references } : {}),
            ...(partArtifact ? { artifact: { path: partArtifact } } : {}),
            ...(pos > 0 ? { no_appraisal: true } : {}),
            ...inputSources, ...scope,
          })
          if (receipt) deliveries.rememberMedia(delivery.id, [receipt.source_id, receipt.record_id])
        }
      }
      if (delivery.kind === 'reply' || delivery.kind === 'reminder') {
        const at = delivery.acceptedAt ?? delivery.at
        if (at > (activity(delivery.recipient).answered ?? '')) note(delivery.recipient, { answered: at })
        if (delivery.kind === 'reply' && delivery.parts.some(part => 'file' in part)) {
          await recordAcceptedParts('reply', acceptedEntries)
        }
      }
      else {
        if (delivery.kind === 'contact' || delivery.kind === 'chime') {
          const change = reached(activity(delivery.recipient), delivery.id, delivery.acceptedAt ?? delivery.at)
          if (change) note(delivery.recipient, change)
        }
        // Her words are hers in memory (per accepted bubble/part), and the conversation they went to knows she said them.
        await recordAcceptedParts(delivery.kind, acceptedEntries)
        // A conversation not opened in this home yet (a delivery carried over from an old one) has no session to tell.
        const session = host.conversations()[delivery.key]?.sessionId
        if (delivery.transport !== 'app' && session) {
          const note = delivery.kind === 'relay' ? '你转告给对方的话，已送达' : delivery.kind === 'chime' ? '你在群里说的话，已送达' : '你主动发给对方的消息，已送达'
          deferSay(() => conversations.say(session, 'told:' + delivery.id, words, note, undefined, undefined, { delivery }), `contact: ${delivery.kind} notice not told for ${delivery.id}`)
        }
        // After a send her review looks again.
        host.heartbeat.nudge()
      }
    } else if (!told && delivery.kind === 'relay' && (delivery.state === 'cancelled' || delivery.state === 'needs-review')) {
      const failedText = formatParts(delivery.parts)
      await host.mind.call('runtime-event', {
        id: delivery.id, kind: 'delivery', at: delivery.at,
        text: `${failedText}\n（发送失败：${delivery.reason ?? '平台拒收'}）`, state: 'canceled',
        channel: delivery.transport, delivery_id: delivery.id, origin: 'relay', expected_bubbles: delivery.parts.length,
        ...(filePath ? { artifact: { path: filePath } } : {}), no_appraisal: true, ...scope,
      })
      const targetSession = host.conversations()[delivery.key]?.sessionId
      if (delivery.fromSession && delivery.fromSession !== targetSession) {
        const fromSession = delivery.fromSession
        deferSay(() => conversations.say(
          fromSession,
          'failed:' + delivery.id,
          failedText,
          `你转给${nameOf(find(delivery.recipient))}（${whereOf(delivery.transport)}）的内容多次重试后未能送达（${delivery.reason ?? '平台拒收'}），如需补发可换对方其他可用渠道或稍后再试`,
          undefined, undefined, { delivery },
        ), 'contact: relay failure not told')
      }
    }
    if ((delivery.kind === 'reply' || delivery.kind === 'relay') && delivery.recipient === OWNER && delivery.transport !== 'app') {
      if (delivery.state === 'needs-review') notice(delivery, accepted.length ? 'partial' : 'unknown')
      if (delivery.state === 'cancelled') notice(delivery, delivery.parts.some(part => 'file' in part) ? 'media' : 'stopped')
    }
    if (told) {
      for (const [index, part] of delivery.parts.entries()) {
        if ('file' in part && part.stickerId && delivery.sent[index]?.state === 'accepted') {
          try { transports?.usedSticker(part.stickerId) } catch (error) {
            host.log(`contact: sticker usage not recorded: ${(error as Error).message}`)
          }
        }
      }
    }
    deliveries.mark(delivery.id, { remembered: true })
  }

  /**
   * The owner changed or took away someone's account, or a group's chat, on a platform: the conversation held
   * under the old one is theirs no longer, so nothing of hers goes there (a reply, a reminder, something told
   * or sent on her own), and what was waiting to go there does not go.
   */
  function retire(before: People, after: People) {
    const boundOf = (directory: People, id: string) => {
      const entry = [...directory.people, ...directory.groups].find((known) => known.id === id)
      return entry && ('accounts' in entry ? entry.accounts : entry.chats)
    }
    const stillKnown = new Set([...after.people, ...after.groups].map((entry) => entry.id))
    for (const [key, conversation] of Object.entries(host.conversations())) {
      const id = conversation.recipient ?? OWNER
      const removed = !stillKnown.has(id)
      // An account filled in for the first time changes no one's place (a chat carried over from an old home keeps its address).
      const was = boundOf(before, id)?.[conversation.channel]
      if (!conversation.address) continue
      if (!removed && (!was || was === boundOf(after, id)?.[conversation.channel])) continue
      host.leave(key)
      conversations.drop(key)
      // Where they last spoke is no longer where she would look for them (the owner is found on the desktop again).
      if (activity(id).via === key) note(id, { via: undefined })
      for (const delivery of deliveries.list()) {
        if (delivery.key === key && (delivery.state === 'pending' || delivery.state === 'unknown')) deliveries.withdraw(delivery.id)
      }
    }
    // Also clear any pending buffers/timers for accounts/groups that were removed before a conversation opened.
    for (const entry of [...before.people, ...before.groups]) {
      const bindings = 'accounts' in entry ? entry.accounts : entry.chats
      const nextBindings = boundOf(after, entry.id)
      for (const [channel, chat] of Object.entries(bindings)) {
        if (nextBindings?.[channel] !== chat) conversations.drop(`${channel}:${chat}`)
      }
    }
  }

  /** A notice to the owner where it happened, under an id of its own so it is said once. */
  function notice(about: Pick<Delivery, 'id' | 'key' | 'transport' | 'to'> & Partial<Pick<Delivery, 'parts'>>, kind: keyof typeof NOTICES) {
    const media = about.parts?.find(part => 'file' in part)
    const delivery = deliveries.open({
      id: `notice:${kind}:${about.id}`, kind: 'notice', key: about.key, recipient: OWNER, transport: about.transport, to: about.to,
      parts: [{ text: '【系统通知】' + (kind === 'media' && media
        ? `刚才的${PART_WORDS[media.kind]}未能发到${whereOf(about.transport)}。` : NOTICES[kind]) }],
    })
    void conversations.queue(about.key, () => deliveries.send(delivery.id)).catch(() => {})
  }

  function mediaSources(session: string, value: string) {
    const kin = host.ctx.get('kin')
    const target = kin?.replyTargets?.get(session) ?? host.model?.replyTargets?.get(session)
    const input = target?.inputId
    return [...new Set([...target?.sourceIds ?? [], ...input ? [input] : [],
      ...host.model?.sensitiveSourceIds?.get(session) ?? kin?.sensitiveSourceIds?.get(session) ?? [],
      ...host.sensitiveRefs?.sourceIdsIn(value) ?? []])]
  }

  /**
   * One part of hers into the conversation she is in, answered in words for her. On a platform it goes as a reply;
   * a sticker or voice message in her desktop chat is shown there once her turn is over. What a sticker or voice
   * message said joins her memory as her words.
   */
  async function here(sessionId: string, id: string, part: Part, sources: string[], generated: boolean,
    said?: { words: string; media: 'image' | 'voice' }, target?: Place & { recipient: string }) {
    const scope = host.ctx.get('kin')!.scopeOf(sessionId)
    const key = target?.key ?? scope.conversation_key
    const conversation = host.conversations()[key]
    const targetSessionId = conversation?.sessionId ?? sessionId
    const item = 'file' in part && !part.stickerId
      ? deliveries.stage(id, 0, targetSessionId, part.file, sources, !conversation?.address, generated) : undefined
    if (deliveries.erased([id, ...sources])) throw new Error('来源已撤回')
    const remember = async () => {
      if (!said || item?.withdrawn || deliveries.erased([id, ...sources])) return
      const receipt = await host.mind.call('observe', { id, text: said.words, at: new Date().toISOString(), ...scope, include_source_id: true })
        .catch((error: Error) => host.log(`contact: ${id} not remembered: ${error.message}`))
      if (receipt?.source_id) deliveries.rememberMedia(id, [receipt.source_id], receipt.source_id)
    }
    const relay = key !== scope.conversation_key
    const recipientId = target?.recipient ?? scope.recipient_person_id
    if (!conversation?.address) {
      if (!('file' in part)) throw new Error('这段对话没有附件渠道，请指定对方的微信或飞书。')
      const dispatchDesktop = (deliver: () => Promise<void>) => {
        const work = () => deliveries.using(item, deliver)
        if (targetSessionId !== sessionId) return work()
        // R2-06: keep same-session append async (avoid P0-01 deadlock), but fall back to a retryable Desktop Delivery on failure.
        deferSay(async () => {
          try {
            await work()
          } catch (error) {
            if (!item?.withdrawn && !deliveries.erased([id, ...sources]) && !deliveries.get(id)) {
              const fallbackPart: Part = {
                ...part,
                ...(item ? { file: host.file(item.file), label: basename(part.file) } : {}),
              }
              deliveries.open({
                id, kind: relay ? 'relay' : 'reply', key, recipient: recipientId, transport: 'app',
                to: { chat: 'app', kind: 'direct' }, parts: [fallbackPart], sourceIds: sources,
                directDesktop: { sessionId: targetSessionId, sayId: id },
              })
            }
            throw error
          }
        }, `contact: ${id} not shown`)
        return Promise.resolve()
      }
      if (said) {
        if (said.media === 'voice') keepVoiceFile(host.file('voice'), part.file)
        const media = { kind: said.media, file: item?.file ?? relative(host.config.dataDir, part.file).split(sep).join('/') }
        await dispatchDesktop(async () => {
          await conversations.say(targetSessionId, id, said.words, said.media === 'voice' ? '你发的语音' : '你发的表情', media, undefined, { item, sources })
          if (part.stickerId) {
            try { transports?.usedSticker(part.stickerId) } catch (error) {
              host.log(`contact: sticker usage not recorded: ${(error as Error).message}`)
            }
          }
          await remember()
        })
        return '发了。'
      }
      if (!item) throw new Error('没有找到桌面附件')
      const rel = item.file
      const name = basename(part.file)
      const isRenderableMedia = part.kind === 'image' || part.kind === 'voice'
      if (part.kind === 'voice') keepVoiceFile(host.file('voice'), host.file(rel))
      const media = isRenderableMedia ? { kind: part.kind as 'image' | 'voice', file: rel } : undefined
      const attachment = !isRenderableMedia ? { kind: part.kind as 'file' | 'video', file: rel, name } : undefined
      const text = isRenderableMedia
        ? `[${PART_WORDS[part.kind]}：${name}]`
        : `[${PART_WORDS[part.kind]}：${name}]（/api/kin/media?file=${encodeURIComponent(rel)}）`
      const recipientName = nameOf(find(recipientId))
      const noteText = part.kind === 'image' ? `你发给${recipientName}的图片` : part.kind === 'voice' ? `你发给${recipientName}的语音` : `你发给${recipientName}的文件`
      await dispatchDesktop(async () => {
        await conversations.say(targetSessionId, id, text, noteText, media, attachment, { item, sources })
        deliveries.assertLive(item)
        const receipt = await host.mind.call('runtime-event', {
          id, kind: 'delivery', at: new Date().toISOString(), text, state: 'accepted', message_id: item.messageId, message_ids: [item.messageId],
          channel: 'app', delivery_id: id, origin: relay ? 'relay' : 'reply', expected_bubbles: 1,
          artifact: { path: part.file, name }, recipient_person_id: recipientId, conversation_key: key,
        }).catch((error: Error) => host.log(`contact: desktop file delivery event not recorded: ${error.message}`))
        if (receipt) deliveries.rememberMedia(id, [receipt.source_id, receipt.record_id])
      })
      return '发到桌面聊天里了。'
    }
    const selfRelay = relay && recipientId === scope.recipient_person_id && isOwner(recipientId, people) && scope.channel !== 'own'
    const prior = deliveries.get(id)
    const pending = prior?.state === 'pending' || prior?.state === 'unknown' ? prior : undefined
    const delivery = pending || deliveries.open({
      id, kind: relay ? 'relay' : 'reply', key, recipient: recipientId, transport: conversation.channel,
      to: conversation.address, parts: [part], sourceIds: sources, ...(relay ? { fromSession: sessionId } : {}),
      ...(selfRelay ? { selfRelay: true as const } : relay && quiet(rules) ? { notBefore: quietEnds(rules).toISOString() } : {}),
    })
    const sent = pending || await conversations.queue(key, () => deliveries.send(delivery.id, () => reaching.may(delivery)), { propagate: true })
    if (sent.state === 'accepted') await remember()
    if (sent.state === 'accepted') return sent.sent[0]?.preview ? '微信已接收缩小的 JPEG 预览，原图仍在本机。' : '发过去了。'
    if (sent.state === 'unknown') return '发出去了，但还没确认对方收到；会按原来的编号核对，不用再发。'
    if (sent.state === 'pending' && !sent.reason) return '附件还在投递队列里，等渠道可用、允许投递时再发。'
    const alts = placesOf(recipientId).filter((p) => p.channel !== 'app' && p.channel !== conversation.channel).map((p) => whereOf(p.channel))
    const altHint = alts.length ? `；${nameOf(find(recipientId))}还有可用渠道：${alts.join('、')}，如急需送达可直接指定 via="${alts[0]}" 重发` : ''
    throw new Error(`附件未发出：${sent.reason ?? '平台拒收'}${sent.state === 'pending' ? '。原投递会自动退避重试' : ''}${altHint}`)
  }

  /** The names she can tell things to: every person and group, as the owner named them. */
  const everyone = () => [...people.people, ...people.groups]
  const find = (to: string) => everyone().find((entry) => entry.id === to || nameOf(entry) === to.trim())
  /** Where a conversation is, in a word: 桌面, 微信, 飞书. */
  const whereOf = (channel: string) => (channel === 'app' ? '桌面' : PLATFORMS[channel] ?? channel)
  /** Someone's conversations with her, each a place she can reach them: the desktop chat and the platform chats. */
  const placesOf = (id: string): Place[] => Object.entries(host.conversations()).flatMap(([key, conversation]): Place[] =>
    (conversation.recipient ?? OWNER) !== id ? []
      : key === 'app' ? [{ key, channel: 'app', address: { chat: 'app', kind: 'direct' } }]
        : conversation.address ? [{ key, channel: conversation.channel, address: conversation.address }] : [])

  host.ctx.provide('kinContact', {
    reviewTargets: () => reaching.reviewTargets(),
    get sending() { return conversations.pending || deliveries.sending || pendingDesktop.size > 0 },
    settlementFailures: () => deliveries.list().flatMap((delivery) =>
      delivery.settlementError ? [{ id: delivery.id, reason: delivery.settlementError }] : []),
    status(sessionId, running) {
      conversations.typing(sessionId, running)
      if (!running) conversations.rest(sessionId)
    },
    stream: (session, frame) => conversations.stream(session, frame),
    observed: (messageId, observation, sourceId) => deliveries.observed(messageId, observation, sourceId),
    event(session, event) {
      const scope = host.ctx.get('kin')!.scopeOf(session.id)
      // Her own conversations (steward's `own`) reach no one: only the app and a platform chat are places to find someone.
      const reachable = scope.channel === 'app' || Boolean(host.conversations()[scope.conversation_key]?.address)
      if (event.type === 'user/message' && event.data.source.kind === 'user' && reachable) {
        note(scope.recipient_person_id, { heard: new Date(event.time).toISOString(), via: scope.conversation_key })
      } else if (event.type === 'assistant/message') {
        conversations.forward(session)
      } else if (event.type === 'turn/end' && event.data.reason.kind === 'error' && scope.recipient_person_id === OWNER && scope.channel !== 'app') {
        const conversation = host.conversations()[scope.conversation_key]
        if (conversation?.address) notice({ id: `${session.id}:${event.seq}`, key: scope.conversation_key, transport: conversation.channel, to: conversation.address }, 'stopped')
      }
    },
    async tell(sessionId, callId, to, text, via) {
      const target = find(to)
      if (!target) return `联系人里没有「${to}」。可以转告的有：${everyone().map(nameOf).join('、')}`
      const places = placesOf(target.id)
      const place = via?.trim() ? places.find((place) => [place.channel, whereOf(place.channel)].includes(via.trim())) : reaching.placeOf(target.id)
      if (!place && via?.trim() && places.length) return `${nameOf(target)}在「${via.trim()}」没有和你的对话。能发到：${places.map((place) => whereOf(place.channel)).join('、')}`
      if (!place) return `${nameOf(target)}还没在任何地方和你说过话，现在没法转告。`
      // Told to the conversation she is in, her words would wait for this very turn to end.
      const from = host.ctx.get('kin')!.scopeOf(sessionId)
      if (place.key === from.conversation_key) return `你就在和${nameOf(target)}的这段对话里，直接说就好。`
      // Frozen by the owner, nothing she starts herself goes out: a turn of her own (a routine come due) reaches no one until the thaw.
      if (host.heartbeat.frozen && from.channel === 'own') return `${ownersPhraseOf(people)}把你的后台冻结了，这会儿不往外发；等解冻以后再说。`
      const selfRelay = target.id === from.recipient_person_id && isOwner(target.id, people) && from.channel !== 'own'
      const delivery = deliveries.open({
        id: `relay:${sessionId}:${callId}`, kind: 'relay', key: place.key, recipient: target.id, transport: place.channel, to: place.address,
        parts: partsOf(text), fromSession: sessionId,
        ...(selfRelay ? { selfRelay: true as const } : quiet(rules) ? { notBefore: quietEnds(rules).toISOString() } : {}),
      })
      const sent = await conversations.queue(place.key, () => deliveries.send(delivery.id, () => reaching.may(delivery)), { propagate: true })
      if (sent.state === 'accepted') return `已经告诉${nameOf(target)}了。`
      if (sent.state === 'unknown') return '发出去了，但还没确认对方收到；会按原来的编号核对，不用再发。'
      if (sent.state === 'cancelled' || sent.state === 'needs-review') return `没能发出去：${sent.reason ?? '对方的平台拒收了'}`
      // A wait they asked for is read each time it might go (`may`), so taking it back lets this go at the next minute.
      const wait = asked(activity(target.id))
      if (wait && !(sent.notBefore && new Date(sent.notBefore) > wait)) return `${nameOf(target)}说过先别找，${clock(wait)}以后发给${nameOf(target)}；${nameOf(target)}说不用等了就马上发。`
      if (sent.notBefore) return `现在是安静时段，${clock(new Date(sent.notBefore))}以后发给${nameOf(target)}。`
      return `${nameOf(target)}那边的渠道暂时没连上，连上就发。`
    },
    async send(sessionId, callId, file, asked, to, via, original) {
      const scope = host.ctx.get('kin')!.scopeOf(sessionId)
      const target = find(to?.trim() || scope.recipient_person_id)
      if (!target) throw new Error(`找不到联系人：${to}`)
      let place: Place | undefined
      if (to || via) {
        const allPlaces = placesOf(target.id)
        const platforms = allPlaces.filter(p => p.channel !== 'app')
        place = via
          ? allPlaces.find(p => [p.channel, whereOf(p.channel)].includes(via.trim()))
          : platforms.find(p => p.key === scope.conversation_key) ?? platforms.find(p => p.key === reaching.placeOf(target.id)?.key)
            ?? (platforms.length === 1 ? platforms[0] : allPlaces.find(p => p.channel === 'app'))
        if (!place) throw new Error(`请指定${nameOf(target)}可用的渠道：${allPlaces.map(p => whereOf(p.channel)).join('、') || '暂无'}`)
      }
      if (scope.channel === 'own' && host.heartbeat.frozen) throw new Error('后台已冻结。')
      const sources = mediaSources(sessionId, file)
      const safeFile = validateSendFile(file, host.config.dataDir)
      const isDesktopTarget = place ? place.channel === 'app' : !host.conversations()[scope.conversation_key]?.address
      let readyFile = safeFile
      if (isHeic(safeFile) && (!original || isDesktopTarget)) {
        const converted = await convertHeicToJpg(safeFile, host.file('shared'))
        if (converted) readyFile = converted
      }
      const targetChannel = place ? place.channel : host.conversations()[scope.conversation_key]?.channel
      const part = await fileOf(readyFile, asked && (target.id === OWNER || targetChannel === 'feishu'))
      if ('file' in part && original) part.original = true
      return here(sessionId, `file:${sessionId}:${callId}`, part, sources, readyFile !== safeFile, undefined, place && { ...place, recipient: target.id })
    },
    async voice(sessionId, callId, text, style) {
      const id = `voice:${sessionId}:${callId}`
      const sources = mediaSources(sessionId, text)
      // The same id speaks once: a retried call sends the audio already made.
      const file = await (transports?.speak(text, id, style) ?? Promise.reject(new Error('渠道还没起来'))).catch((error: Error) => error)
      if (file instanceof Error) return `语音没说出来：${file.message}`
      return here(sessionId, id, { file, kind: 'voice' }, sources, true, { words: text, media: 'voice' })
    },
    async sticker(sessionId, callId, meaning) {
      const scope = host.ctx.get('kin')!.scopeOf(sessionId)
      const sources = mediaSources(sessionId, meaning)
      const [best] = (await transports?.stickersAsync?.(meaning)) ?? transports?.stickers(meaning) ?? []
      if (!best) return '表情库里没有合适的，这次就不发了。'
      const conversation = host.conversations()[scope.conversation_key]
      const file = conversation?.address ? ((await transports?.prepareSticker?.(best.file)) ?? best.file) : best.file
      const answer = await here(sessionId, `sticker:${sessionId}:${callId}`,
        { file, kind: 'image', stickerId: best.id, label: best.description }, sources, false,
        { words: `[表情：${best.description}]`, media: 'image' })
      return `${answer}（${best.description}）`
    },
    saveSticker(sessionId, input) {
      if (!transports?.saveSticker) return '表情库眼下存不了图。'
      const scope = host.ctx.get('kin')!.scopeOf(sessionId)
      const saved = transports.saveSticker({ ...input, sourceChannel: scope.channel, sourceId: sessionId })
      return saved.existed
        ? `这张表情包库里已经有了，顺手把描述和标签补全了（${saved.sticker.id}：${saved.sticker.description}）。`
        : `收进表情库啦（${saved.sticker.id}：${saved.sticker.description}），以后斗图时直接用 kin_sticker 就能发。`
    },
    heardFrom(recipient) {
      const { heard, via } = activity(recipient)
      const conversation = via ? host.conversations()[via] : undefined
      if (!heard || !conversation) return
      return { at: heard, where: whereOf(conversation.channel) + (conversation.address?.kind === 'group' ? '群' : '') }
    },
    quiet(sessionId, until, minutes) {
      const { recipient_person_id: id } = host.ctx.get('kin')!.scopeOf(sessionId)
      const who = nameOf(find(id))
      if (minutes === 0) {
        note(id, { quietUntil: undefined })
        return `好，${who}那边不用等了，照常就行。`
      }
      const at = minutes ? new Date(Date.now() + minutes * 60_000) : timeOf(until)
      if (!at || !(at.getTime() > Date.now())) return '没看懂到什么时候：until 写钟点「15:00」或带日期的「2026-01-02 09:00」，或者用 minutes 写多少分钟。'
      note(id, { quietUntil: at.toISOString() })
      return `记下了：到 ${clock(at)} 为止你不主动找${who}，替别人转告的话也等到那之后；${who}来找你，你照常回。`
    },
    askedToWait(recipient) {
      const until = asked(activity(recipient))
      return until && clock(until)
    },
    look: (sessionId, who, query, limit, attachments) => look(host, people, sessionId, who, deliveries.list(), query, limit, attachments),
    names: () => everyone().map(nameOf),
    updateCallnames(input) {
      const { people: next, summary } = mutateCallnames(people, input)
      people = { ...next, configVersion: peopleVersion() + 1 }
      host.save('people.json', people)
      host.introduce(people)
      return summary
    },
  } satisfies ContactService)

  // What she already sent is kept every minute, in the middle of a reply too: receipts asked about again, what
  // waited tried again, each behind whatever is waiting to go in its conversation. Nothing new is thought here.
  host.heartbeat.every('deliveries', () => deliveries.tick((delivery) => reaching.may(delivery), (key, work) => conversations.queue(key, work)),
    { whileReplying: true })

  // Someone else's review can think for minutes, in a lane of its own.
  host.heartbeat.every('others', () => reaching.othersReview(), { everyMinutes: 2 })

  // Her minute for reaching out, and every hour the words of a deleted source leave what is kept here.
  let swept = 0
  host.heartbeat.every('contact', async () => {
    const answer = await reaching.round()
    if (Date.now() - swept > host.ms(HOUR)) {
      swept = Date.now()
      await conversations.sweep()
    }
    return answer
  })

  host.route('/api/kin/people', {
    GET: async () => ({ ...people, configVersion: peopleVersion(), strangers: conversations.strangers }),
    POST: async (request) => {
      const input = await host.body<People & { expectedConfigVersion?: number }>(request)
      if (input?.expectedConfigVersion !== undefined && input.expectedConfigVersion !== peopleVersion())
        return Response.json({ code: 'config-version-conflict', error: 'config-version-conflict', configVersion: peopleVersion() }, { status: 409 })
      const next = { ...revise(input), configVersion: peopleVersion() + 1 }
      retire(people, next)
      people = next
      conversations.pruneStrangers(people)
      host.save('people.json', people)
      host.introduce(people)
      return people
    },
  })

  // Her stickers and voice messages, for her desktop chat to show (`kin-said` media): only what lies in those two folders.
  host.route('/api/kin/media', {
    GET: async (request) => {
      const params = new URL(request.url).searchParams
      const file = params.get('file') ?? params.get('path') ?? ''
      const rel = relative(host.config.dataDir, resolve(host.config.dataDir, file)).split(sep).join('/')
      if (deliveries.withdrawn(rel)) return mediaError('media not found', 404)
      return serveMedia(request, host.config.dataDir)
    },
  })

  const publicDelivery = ({
    parts,
    sourceIds: _sourceIds,
    sensitiveSourceIds: _sensitiveSourceIds,
    pendingCore: _pendingCore,
    written: _written,
    references: _references,
    requiredFiles: _requiredFiles,
    directDesktop: _directDesktop,
    ...delivery
  }: Delivery) => ({
    ...delivery,
    partCount: parts.length,
    name: nameOf(everyone().find((e) => e.id === delivery.recipient)),
  })

  host.route('/api/kin/contact', {
    GET: async () => {
      const liveness = await host.mind.call('liveness-facts')
      return {
        rules, status: reaching.status, activity: activities,
        remaining: Object.fromEntries(everyone().map(({ id }) => [id, budget(rules, activities[id]).remaining])),
        alerts: alerts(liveness.last ?? {}),
        deliveries: deliveries.list().slice(0, 30).map(publicDelivery),
        people: Object.fromEntries(everyone().map((entry) => [entry.id, { name: nameOf(entry), group: isGroup(entry.id) }])),
      }
    },
    POST: async (request) => {
      rules = reviseRules(rules, await host.body<Rules>(request))
      host.save('contact.json', rules)
      writePolicy()
      const isQuiet = quiet(rules)
      const changed = deliveries.reconcileQuietHours(isQuiet, isQuiet ? quietEnds(rules).toISOString() : undefined)
      if (changed && !isQuiet && !host.heartbeat.frozen) {
        void deliveries.tick((delivery) => reaching.may(delivery), (key, work) => conversations.queue(key, work))
          .catch((error: Error) => host.log(`contact: quiet-hours release tick: ${error.message}`))
      }
      return rules
    },
  })

  // Manual delivery controls from Contact.tsx: retry/cancel pending or unknown items, or dismiss needs-review items.
  host.route('/api/kin/contact/delivery', {
    POST: async (request) => {
      let body: { action?: string; id?: string }
      try {
        body = await host.body(request)
      } catch {
        return mediaError('请求体格式不对', 400)
      }
      const id = typeof body.id === 'string' ? body.id.trim() : ''
      if (!id) return mediaError('缺少投递编号', 400)
      try {
        if (body.action === 'retry') {
          const delivery = deliveries.retryNow(id)
          if (!delivery) return mediaError('找不到这条投递记录', 404)
          if (delivery.state === 'pending') {
            void conversations.queue(delivery.key, () => deliveries.send(delivery.id, () => reaching.may(delivery))).catch(() => {})
          } else if (delivery.state === 'unknown') {
            void deliveries.tick((item) => reaching.may(item), (key, work) => conversations.queue(key, work)).catch(() => {})
          }
          return { ok: true, delivery: publicDelivery(deliveries.get(id) ?? delivery) }
        }
        if (body.action === 'cancel') {
          const delivery = await deliveries.cancel(id)
          if (!delivery) return mediaError('找不到这条投递记录', 404)
          return { ok: true, delivery: publicDelivery(delivery) }
        }
        if (body.action === 'confirm-delivered' || body.action === 'confirm-not-delivered') {
          const delivery = await deliveries.resolveReview(id, body.action === 'confirm-delivered')
          if (!delivery) return mediaError('找不到这条投递记录', 404)
          return { ok: true, delivery: publicDelivery(delivery) }
        }
        if (body.action === 'dismiss') {
          const existing = deliveries.get(id)
          if (!existing) return mediaError('找不到这条投递记录', 404)
          // R2-04: Never silently orphan a Core `unconfirmed` contact attempt on dismiss.
          if (existing.kind === 'contact' && existing.state === 'needs-review') {
            await deliveries.resolveReview(id, false)
          }
          const removed = deliveries.dismiss(id)
          if (!removed) return mediaError('找不到这条投递记录', 404)
          return { ok: true, id }
        }
        return mediaError('不支持的投递操作', 400)
      } catch (error) {
        const status = (error as { status?: number }).status ?? 400
        return mediaError((error as Error).message || '投递操作失败', status)
      }
    },
  })

  // The owner takes back a wait someone asked of her, from her page.
  host.route('/api/kin/contact/wait', {
    POST: async (request) => {
      const { id } = await host.body<{ id: string }>(request)
      if (id && activities[id]) note(id, { quietUntil: undefined })
      return { ok: true }
    },
  })

  return { trackedSources: () => [...deliveries.trackedSources(), ...conversations.trackedSources()] }
}

/** A time as she is told it: the clock, with the date when it is not today. */
function clock(at: Date) {
  const today = at.toDateString() === new Date().toDateString()
  return at.toLocaleString('zh-CN', { ...(today ? {} : { month: 'numeric', day: 'numeric' }), hour: '2-digit', minute: '2-digit', hour12: false })
}

/** `15:00` (today, or tomorrow once that has passed) or `2026-01-02 09:00`, local time. Strictly validates date & HH:MM. */
export function timeOf(text = ''): Date | undefined {
  const [, date, hourStr, minuteStr] = /^(?:(\d{4}-\d{1,2}-\d{1,2})[ T])?(\d{1,2})[:：](\d{2})$/.exec(text.trim()) ?? []
  if (!hourStr) return
  const hour = Number(hourStr)
  const minute = Number(minuteStr)
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) return
  const now = new Date()
  const [year, month, day] = date ? date.split('-').map(Number) : [now.getFullYear(), now.getMonth() + 1, now.getDate()]
  if (!year || !month || !day || month < 1 || month > 12 || day < 1 || day > 31) return
  const at = new Date(year, month - 1, day, hour, minute, 0, 0)
  if (at.getFullYear() !== year || at.getMonth() !== month - 1 || at.getDate() !== day || at.getHours() !== hour || at.getMinutes() !== minute) return
  if (!date && at <= now) at.setDate(at.getDate() + 1)
  return at
}

/** What has gone quiet for too long in her life (mind-host.mjs, health.mjs): no new wish in 48 hours, no exploring or reaching out in 72. */
function alerts(last: { wish_created_at?: string | null; exploration_at?: string | null; contact_sent_at?: string | null }) {
  const since = (at: string | null | undefined, hours: number) => !at || Date.now() - Date.parse(at) > hours * HOUR
  return [
    since(last.wish_created_at, 48) ? '两天没有新的心愿了' : '',
    since(last.exploration_at, 72) ? '三天没有出门探索了' : '',
    since(last.contact_sent_at, 72) ? '三天没有主动找过人了' : '',
  ].filter(Boolean)
}
