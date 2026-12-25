/**
 * Everything she sends, kept in her data directory before it goes out: a reply in a conversation, a
 * message she decided to send on her own, a relay, a reminder, a system notice. Each delivery has one id
 * for good and each of its parts the id `<delivery>:<n>`, so a restart or a retry never sends anything
 * under a new name (PARITY "搬的时候最容易出事" 1):
 * - an unknown part is checked after a minute, then retried under its own id at most three times;
 *   confirmed parts never repeat, and only exhausted retries ask the owner to look;
 * - a delivery that began is finished: the parts after it go once the earlier ones are settled;
 * - one that never got a part out is cancelled after a few refused tries; one cut short half way needs review;
 * - a reply on a platform goes out paragraph by paragraph as she writes it: one delivery for the step she is
 *   writing, each finished paragraph its next part (`extend`), and the finished message finds it by that step.
 */
import { WeChat } from '../channels/wechat.js'
import { Store } from '../channels/store.js'
import type { Address, Part, Sent, Transport } from '../channels/transport.js'
import { randomUUID } from 'node:crypto'
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { creationRevision, isKinRef, KIN_REF_PREFIX, WITHDRAWN } from '../sensitive-refs.js'
import type { Host } from '../index.js'

export type State = 'pending' | 'accepted' | 'unknown' | 'cancelled' | 'needs-review'
export type Kind = 'reply' | 'contact' | 'chime' | 'relay' | 'reminder' | 'notice'

export interface Delivery {
  id: string
  kind: Kind
  /** The conversation it goes to, and whose it is. */
  key: string
  recipient: string
  /** A platform, or `app` for her desktop chat. */
  transport: string
  to: Address
  parts: Part[]
  sourceIds?: string[]
  sensitiveSourceIds?: string[]
  erased?: true
  /** What became of each part tried so far, in order. */
  sent: Sent[]
  state: State
  at: string
  /** When the platform first confirmed a part; settlement retries keep this timestamp. */
  acceptedAt?: string
  /** Session where a cross-conversation relay/tell originated, for failure feedback and history lookup. */
  fromSession?: string
  /** Waits until then: quiet hours. */
  notBefore?: string
  /** Active owner turn relaying to owner across channels: bypasses quiet-hours deferral. */
  selfRelay?: true
  /** Retry backoff deadline before the next attempt on transient failures. */
  retryAt?: string
  /** An unknown outcome is asked about again then. */
  checkAt?: string
  checks?: number
  /** Retries of the current uncertain part, persisted before each attempt. */
  retries?: number
  /** Refusals of the next part so far. */
  tries?: number
  reason?: string
  /** Settled with Core (a contact attempt) or in her memory (what she sent). */
  remembered?: boolean
  /** Delivery succeeded or stopped, but recording its result still needs a retry. */
  settlementError?: string
  /** Its first words, for her page. */
  excerpt?: string
  /**
   * The step of her turn it was written in, when it went out as she wrote it: how the finished message finds it.
   * `known` once its words are in a message of hers, or were told to her as said.
   */
  written?: { session: string; turn: number; step: number; known?: true }
  /** Taken back (her message was written again, or never finished): nothing of it that has not gone goes now. */
  withdrawn?: true
  /** Contact delivery opened locally before Core confirmed `settle(state='pending')`. Must confirm before sending. */
  pendingCore?: {
    desire_ids?: string[]
    shown_ids?: string[]
    text: string
    bubbles: string[]
  }
  /** Plan-required delivery artifact canonical paths that must receive accepted receipts before step completion. */
  requiredFiles?: string[]
  /** Model-selected sharing references (`sharing-preflight`) to settle in Core memory on accepted delivery. */
  references?: unknown[]
  /** Fallback Desktop retry identity matching the initial `conversations.say()` call (R3-11). */
  directDesktop?: { sessionId: string; sayId: string }
}

const MINUTE = 60_000
/** A file part in words: what it is. */
export const PART_WORDS = { image: '图片', voice: '语音', video: '视频', file: '文件' }
const TRIES = 3
const BACKOFF_MIN = [1, 2, 5, 10, 20]
const RETRY_BACKOFF_MIN = [1, 2]
const PERMANENT_FAILURE = /ENOENT|no such file|[微飞][信书]上只发|还没在微信上找过|不支持|超过 50 MB|不能发送/
const TRANSIENT_FAILURE = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|fetch failed|暂停|离线|未连/i
const KEEP_MS = 7 * 24 * 60 * MINUTE
const KEEP_REVIEW_MS = 30 * 24 * 60 * MINUTE
const FILE = 'deliveries.json'
const MEDIA = 'delivery-media.json'

// These receipts outlive delivery history. Only copies made by Kin have an entry.
export interface ManagedMedia {
  id: string
  part: number
  fileId: string
  file: string
  /** Original source path when staged by copying (host-only metadata for exact dedup). */
  originPath?: string
  sessionId: string
  sourceIds: string[]
  revision?: string
  seq?: string
  messageId?: string
  withdrawn?: true
}

const mediaIds = (item: ManagedMedia) => [item.id, item.id + ':' + item.part, ...item.sourceIds,
  ...(item.messageId ? [item.messageId] : []), ...(item.seq ? [item.sessionId + ':' + item.seq] : [])]
const ownedPath = (file: string) => /^(?:voice|shared)\/[^/\\]+$/.test(file) && !['.', '..'].includes(basename(file))

export const partId = (delivery: Delivery, index: number) => `${delivery.id}:${index}`

export class Deliveries {
  private readonly all: Record<string, Delivery>
  private readonly media: ManagedMedia[]
  private readonly users = new Map<string, number>()
  private readonly busy = new Map<string, Promise<Delivery>>()
  private readonly remembering = new Map<string, Promise<void>>()
  /** Opened, with something to settle before it may go (Core's record of the attempt): the minute leaves these alone. */
  private readonly preparing = new Set<string>()

  constructor(
    private readonly host: Host,
    private readonly transportOf: (id: string) => Transport | undefined,
    /** Told once a delivery reaches a state that is not `pending`: accepted, unknown, cancelled, needs review. */
    private readonly settled: (delivery: Delivery) => Promise<void>,
  ) {
    this.all = host.load<Record<string, Delivery>>(FILE, {})
    this.media = host.load<ManagedMedia[]>(MEDIA, [])
    // Recover older channel copies while the delivery still identifies its exact part.
    for (const delivery of Object.values(this.all)) this.indexParts(delivery, 0)
    host.onForgot?.(ids => this.eraseDeleted(ids))
  }

  trackedSources() {
    return [...new Set([...this.media.flatMap(mediaIds), ...this.list().flatMap(d => this.dependencies(d))])]
  }

  private dependencies(delivery: Delivery) {
    return [delivery.id, ...delivery.sourceIds ?? delivery.sensitiveSourceIds ?? [],
      ...this.host.sensitiveRefs?.sourceIdsIn(delivery.parts) ?? []]
  }

  erased(ids: string[]) {
    return ids.some(id => this.host.model?.erased?.has(id)) || this.host.sensitiveRefs?.isErased(ids)
  }

  mediaFor(id: string, part = 0) {
    return this.media.find(item => item.id === id && item.part === part)
  }

  private indexParts(delivery: Delivery, start: number) {
    for (let index = start; index < delivery.parts.length; index++) {
      const part = delivery.parts[index]!
      if (!('file' in part) || part.stickerId || this.mediaFor(delivery.id, index) || !existsSync(part.file)) continue
      const file = relative(realpathSync(this.host.config.dataDir), realpathSync(part.file)).split(sep).join('/')
      const session = this.host.conversations?.()[delivery.key]?.sessionId ?? delivery.fromSession ?? delivery.written?.session
      if (session) this.restore(delivery.id, index, session, file, this.dependencies(delivery))
    }
  }

  /** Reserve the destination durably before making the desktop copy. A retry uses that reservation. */
  stage(id: string, part: number, sessionId: string, file: string, sources: string[], copy: boolean, generated = false) {
    const root = realpathSync(this.host.config.dataDir)
    const realFile = realpathSync(file)
    const rel = relative(root, realFile).split(sep).join('/')
    let item = this.mediaFor(id, part)
    if (!item) {
      const existing = this.media.find(row => row.file === rel && row.revision === creationRevision(file))
      const managed = Boolean(existing) || (generated && ownedPath(rel))
      if (!managed && !copy) return
      const fileId = existing?.fileId ?? randomUUID()
      const name = basename(file).replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').replace(/^\.+/, '_').slice(-96)
      item = { id, part, fileId, file: managed ? rel : 'shared/' + fileId + '-' + name,
        ...(!managed ? { originPath: realFile } : {}),
        sessionId, sourceIds: [...new Set(sources)], revision: managed ? creationRevision(file) : undefined }
      this.host.save(MEDIA, [...this.media, item])
      this.media.push(item)
    }
    this.assertLive(item)
    const path = join(root, item.file)
    if (!item.revision) {
      if (!existsSync(path) && copy) {
        const dir = join(root, 'shared')
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        if (realpathSync(dir) !== dir) throw new Error('附件目录已变更')
        copyFileSync(file, path, constants.COPYFILE_EXCL)
        chmodSync(path, 0o600)
      }
      item.revision = creationRevision(path)
      this.host.save(MEDIA, this.media)
    }
    if (!item.revision || item.revision !== creationRevision(path)) throw new Error('托管附件已变更')
    return item
  }

  rememberMedia(id: string, sources: string[], observedSource?: string) {
    const items = this.media.filter(item => item.id === id && !item.withdrawn)
    if (!items.length) return
    for (const item of items) item.sourceIds = [...new Set([...item.sourceIds, ...sources.filter(Boolean)])]
    this.host.save(MEDIA, this.media)
    for (const item of items) {
      this.assertLive(item)
      if (item.messageId) this.host.ctx.get('kin')?.linkMessage?.(item.messageId, {
        rests: [id, ...item.sourceIds], ...(observedSource && { observation: id, sourceId: observedSource }),
      })
    }
  }

  /** The session's original event, including replays of a successful append whose flush failed. */
  attach(item: ManagedMedia, seq: string, messageId: string) {
    item.seq = seq
    item.messageId = messageId
    this.host.save(MEDIA, this.media)
    this.assertLive(item)
  }

  restore(id: string, part: number, sessionId: string, file: string, sources: string[], receipt?: { seq: string; messageId: string }) {
    if (!ownedPath(file)) return
    const path = this.host.file(file)
    if (!existsSync(path) || realpathSync(path) !== join(realpathSync(this.host.config.dataDir), file)) return
    const known = this.mediaFor(id, part)
    if (known?.messageId || (known && known.file !== file)) return
    const revision = creationRevision(path)
    if (!revision || (known?.revision && known.revision !== revision)) return
    const existing = this.media.find(row => row.file === file && row.revision === revision)
    // Only the old staging names and generated voice events establish ownership without a receipt.
    if (!existing && !known && !/^shared\/(?:[a-f0-9]{12}-|heic-[a-f0-9]{20}\.jpg$)/.test(file)
        && !(id.startsWith('voice:') && file.startsWith('voice/'))) return
    const item = known ?? { id, part, fileId: existing?.fileId ?? randomUUID(), file, sessionId, sourceIds: [] }
    Object.assign(item, receipt, { revision, sourceIds: [...new Set([...item.sourceIds, ...sources])] })
    if (!known) this.media.push(item)
    this.host.save(MEDIA, this.media)
    return item
  }

  withdrawn(file: string) {
    const matches = this.media.filter(item => item.file === file)
    return matches.length > 0 && matches.every(item => item.withdrawn || this.erased(mediaIds(item)))
  }

  assertLive(item: ManagedMedia) {
    if (item.withdrawn || this.erased(mediaIds(item))) {
      item.withdrawn = true
      this.cleanup()
      throw new Error(WITHDRAWN)
    }
  }

  async using<T>(item: ManagedMedia | undefined, work: () => Promise<T>): Promise<T> {
    if (!item) return work()
    this.assertLive(item)
    this.users.set(item.file, (this.users.get(item.file) ?? 0) + 1)
    try {
      return await work()
    } finally {
      const remaining = this.users.get(item.file)! - 1
      if (remaining) this.users.set(item.file, remaining)
      else {
        this.users.delete(item.file)
        this.cleanup()
      }
    }
  }

  private cleanup() {
    const removed = new Set<ManagedMedia>()
    for (const item of this.media) {
      if (!item.withdrawn || this.users.has(item.file)) continue
      const path = this.host.file(item.file)
      if (!this.media.some(other => !other.withdrawn && other.file === item.file)
          && ownedPath(item.file) && existsSync(path)
          && realpathSync(path) === join(realpathSync(this.host.config.dataDir), item.file)
          && (!item.revision || item.revision === creationRevision(path))) unlinkSync(path)
      removed.add(item)
    }
    if (removed.size) {
      const kept = this.media.filter(item => !removed.has(item))
      this.host.save(MEDIA, kept)
      this.media.splice(0, this.media.length, ...kept)
    }
  }

  async eraseDeleted(ids: readonly string[]) {
    const gone = new Set(ids)
    const affected = new Set<string>()
    const hit = (deps: string[]) => deps.some(id => gone.has(id)) || this.erased(deps)
    for (const item of this.media) {
      if (!hit(mediaIds(item))) continue
      item.withdrawn = true
      affected.add(item.id)
    }
    const cancelled: Promise<unknown>[] = []
    for (const delivery of this.list()) {
      if (!delivery.erased && !affected.has(delivery.id) && !hit(this.dependencies(delivery)) &&
          !delivery.parts.some((_, index) => gone.has(partId(delivery, index)))) continue
      affected.add(delivery.id)
      if (delivery.erased) continue
      delivery.erased = true
      delivery.parts = delivery.parts.map(() => ({ text: WITHDRAWN }))
      delivery.excerpt = WITHDRAWN
      delete delivery.sourceIds
      delete delivery.sensitiveSourceIds
      delete delivery.settlementError
      delete delivery.reason
      if (delivery.state === 'pending' || delivery.state === 'unknown') {
        // An app append may be waiting for the very turn that is deleting it.
        if (this.busy.has(delivery.id)) {
          delivery.withdrawn = true
          delivery.reason = WITHDRAWN
        } else cancelled.push(this.cancel(delivery.id, WITHDRAWN))
      }
    }
    const requests = new Set([...gone, ...affected])
    this.eraseRequests(requests)
    if (requests.size) {
      const wechat = this.transportOf('wechat')
      if (wechat?.eraseRequests) wechat.eraseRequests(requests)
      else if (this.host.file) WeChat.eraseOfflineRequests(this.host.file(join('channels', 'wechat')), requests)
    }
    this.save()
    if (this.media.some(item => item.withdrawn)) this.host.save(MEDIA, this.media)
    this.cleanup()
    await Promise.all(cancelled)
  }

  private eraseRequests(requests: ReadonlySet<string>) {
    const feishu = this.transportOf('feishu')
    if (feishu?.eraseRequests) feishu.eraseRequests(requests)
    else if (this.host.file) {
      const file = this.host.file(join('channels', 'feishu', 'state.json'))
      if (existsSync(file)) new Store(file, { seen: {}, sent: {} }, true).eraseRequests(requests)
    }
  }

  private protect(parts: Part[], session?: string, dependencies: string[] = []): { parts: Part[]; sourceIds?: string[]; sensitiveSourceIds?: string[] } {
    const store = this.host.sensitiveRefs
    const active = session ? this.host.model?.sensitiveSourceIds?.get(session) : undefined
    const sourceIds = [...new Set([...dependencies, ...(active ?? []), ...(store?.sourceIdsIn(parts) ?? [])])]
    if (!sourceIds.length) return { parts }
    return { parts, sourceIds }
  }

  /** Core may acknowledge the observation after the final paragraph has joined a live delivery. */
  observed(messageId: string, observation: string, sourceId: string) {
    for (const delivery of Object.values(this.all)) {
      if (delivery.erased || !delivery.id.startsWith('reply:')) continue
      if (delivery.id !== 'reply:' + observation && !delivery.sourceIds?.includes(messageId)) continue
      this.linkReply(delivery, [messageId, observation, sourceId])
    }
  }

  linkReply(delivery: Delivery, sources: string[]) {
    if (delivery.erased) return
    const ids = new Set(delivery.sourceIds ?? delivery.sensitiveSourceIds)
    for (const id of sources) ids.add(id)
    if (ids.size === delivery.sourceIds?.length && (!delivery.written || delivery.written.known)) return
    delivery.sourceIds = [...ids]
    if (delivery.written) delivery.written.known = true
    this.save()
  }

  private async verifyReply(delivery: Delivery) {
    if (delivery.sourceIds?.length) await this.host.ctx.get('kin')?.verifySources?.(delivery.sourceIds)
  }

  private outbound(delivery: Delivery, index: number): Part | undefined {
    if (delivery.erased || this.erased([delivery.id, ...delivery.sourceIds ?? delivery.sensitiveSourceIds ?? []])) return
    const part = delivery.parts[index]!
    if (!('text' in part) || !part.text.includes(KIN_REF_PREFIX)) return part
    const resolved = this.host.sensitiveRefs.resolveText(part.text)
    if (resolved.hadErased || resolved.text.includes(KIN_REF_PREFIX)) return
    return { text: resolved.text }
  }

  get sending() {
    return this.busy.size > 0
  }

  get(id: string): Delivery | undefined {
    return this.all[id]
  }

  list(): Delivery[] {
    return Object.values(this.all).sort((a, b) => b.at.localeCompare(a.at))
  }

  /** A delivery under its own id: made once, and the same one when asked again. Its words change only while none has gone out. */
  open(given: Pick<Delivery, 'id' | 'kind' | 'key' | 'recipient' | 'transport' | 'to' | 'parts'> & Pick<Delivery, 'fromSession' | 'notBefore' | 'written' | 'selfRelay' | 'sourceIds' | 'sensitiveSourceIds' | 'pendingCore' | 'requiredFiles' | 'references' | 'directDesktop'>): Delivery {
    const known = this.all[given.id]
    if (known && (known.sent.length || known.state !== 'pending')) return known
    const safe = this.protect(given.parts, given.fromSession ?? given.written?.session,
      [...given.sourceIds ?? [], ...given.sensitiveSourceIds ?? []])
    const firstRef = safe.parts.find(part => 'text' in part && isKinRef(part.text))
    const excerpt = firstRef && 'text' in firstRef ? firstRef.text : safe.parts.map((part) => (
      'text' in part ? part.text
        : part.stickerId ? `[表情包${part.label ? '：' + part.label : ''}]`
        : `[${PART_WORDS[part.kind]}]`
    )).join(' ').slice(0, 80)
    this.all[given.id] = { ...given, ...safe, sent: [], state: 'pending', at: known?.at ?? new Date().toISOString(), excerpt }
    this.indexParts(this.all[given.id]!, 0)
    this.save()
    return this.all[given.id]!
  }

  /** Withdraw and delete any un-sent staged desktop copies for `id` (e.g. stage or prepare aborted). */
  discardMedia(id: string): void {
    let changed = false
    for (const item of this.media) {
      if (item.id !== id || item.withdrawn) continue
      item.withdrawn = true
      changed = true
    }
    if (changed) {
      this.host.save(MEDIA, this.media)
      this.cleanup()
    }
  }

  /** Rolls back a newly opened delivery that was never settled or sent (e.g. Core settle(pending) failed). */
  discard(id: string): boolean {
    const delivery = this.all[id]
    if (!delivery || delivery.state !== 'pending' || delivery.sent.length > 0) return false
    delete this.all[id]
    this.save()
    this.discardMedia(id)
    return true
  }

  /** What must be settled between opening a delivery and sending it, kept from the minute's own sending meanwhile. */
  async prepare<T>(id: string, work: () => Promise<T>): Promise<T> {
    this.preparing.add(id)
    try {
      return await work()
    } finally {
      this.preparing.delete(id)
    }
  }

  /** The delivery of what she wrote in one step of a turn, when it went out as she wrote it. */
  written(session: string, turn: number, step: number): Delivery | undefined {
    return Object.values(this.all).findLast(({ written }) => written?.session === session && written.turn === turn && written.step === step)
  }

  /**
   * More of a message she is still writing: its next parts join the delivery, which goes on from where it was.
   * One whose earlier part is uncertain goes on once that is confirmed; one that was stopped stays stopped.
   */
  extend(id: string, parts: Part[]): Delivery {
    const delivery = this.all[id]!
    if (!parts.length || delivery.withdrawn || delivery.erased) return delivery
    const safe = this.protect(parts, delivery.fromSession ?? delivery.written?.session, delivery.sourceIds ?? delivery.sensitiveSourceIds)
    delivery.parts.push(...safe.parts)
    if (safe.sensitiveSourceIds) {
      delivery.sourceIds = safe.sourceIds
      delivery.sensitiveSourceIds = safe.sensitiveSourceIds
      const ref = safe.parts.find(part => 'text' in part && isKinRef(part.text))
      if (ref && 'text' in ref && !isKinRef(delivery.excerpt)) delivery.excerpt = ref.text
    }
    this.indexParts(delivery, delivery.parts.length - parts.length)
    if (delivery.state === 'accepted') delivery.state = 'pending'
    this.save()
    return delivery
  }

  /**
   * Takes back what has not gone to a platform: her message was written again, or never finished. A part on its
   * way right now lands or not; one of unknown outcome is asked about, never sent again.
   */
  withdraw(id: string) {
    const delivery = this.all[id]!
    delivery.withdrawn = true
    if (delivery.state === 'unknown') delivery.retries = TRIES
    this.save()
    if (delivery.state === 'pending') void this.send(id)
  }

  /** Sends what is left of it, part by part; `may` is asked before each part (her conversation's rules). One run per delivery at a time. */
  send(id: string, may: () => boolean = () => true): Promise<Delivery> {
    const running = this.busy.get(id)
    if (running) return running
    const run = this.run(this.all[id]!, may).finally(() => this.busy.delete(id))
    this.busy.set(id, run)
    return run
  }

  /** Updates or clears `notBefore` on pending quiet-held deliveries whenever the owner changes quiet-hours rules. */
  reconcileQuietHours(isQuiet: boolean, endsAt?: string): boolean {
    let changed = false
    for (const delivery of Object.values(this.all)) {
      if (delivery.state !== 'pending') continue
      if (delivery.kind === 'reply' || delivery.kind === 'notice' || delivery.selfRelay) continue
      if (!isQuiet) {
        if (delivery.notBefore) {
          delete delivery.notBefore
          changed = true
        }
      } else if (endsAt && delivery.notBefore && delivery.notBefore !== endsAt) {
        delivery.notBefore = endsAt
        changed = true
      }
    }
    if (changed) this.save()
    return changed
  }

  /** Clears backoff/quiet holds on a pending or unknown delivery so the owner can retry it immediately. */
  retryNow(id: string): Delivery | undefined {
    const delivery = this.all[id]
    if (!delivery) return undefined
    if (delivery.state !== 'pending' && delivery.state !== 'unknown') {
      throw Object.assign(new Error('只能重试待发送或未确认的投递'), { status: 400 })
    }
    if (delivery.state === 'pending') {
      delete delivery.retryAt
      delete delivery.notBefore
      delivery.tries = 0
    } else {
      delivery.checkAt = new Date().toISOString()
      delivery.retries = 0
    }
    this.save()
    return delivery
  }

  /** Cancels a pending or unknown delivery from the owner's page and settles Core state cleanly. */
  async cancel(id: string, reason = '已被手动取消'): Promise<Delivery | undefined> {
    const delivery = this.all[id]
    if (!delivery) return undefined
    if (delivery.state !== 'pending' && delivery.state !== 'unknown') {
      throw Object.assign(new Error('只能取消待发送或未确认的投递'), { status: 400 })
    }
    delivery.withdrawn = true
    delivery.reason = reason
    delete delivery.retryAt
    delete delivery.notBefore
    if (delivery.state === 'unknown') {
      delivery.retries = TRIES
      return this.finish(delivery, 'cancelled')
    }
    if (this.busy.has(id) || delivery.sent.length > 0) {
      this.save()
      return this.send(id)
    }
    return this.finish(delivery, 'cancelled')
  }

  /** Dismisses a `needs-review` or `cancelled` delivery item from the owner's list. */
  dismiss(id: string): boolean {
    const delivery = this.all[id]
    if (!delivery) return false
    if (delivery.state !== 'needs-review' && delivery.state !== 'cancelled') {
      throw Object.assign(new Error('只能忽略需人工核对或已取消的投递'), { status: 400 })
    }
    if (delivery.transport === 'feishu') this.eraseRequests(new Set([id]))
    delete this.all[id]
    this.save()
    return true
  }

  /** Manual reconciliation exit for `needs-review` or `unknown` deliveries: settles Core & memory cleanly. */
  async resolveReview(id: string, delivered: boolean): Promise<Delivery | undefined> {
    const delivery = this.all[id]
    if (!delivery) return
    if (delivery.state !== 'needs-review' && delivery.state !== 'unknown') {
      throw Object.assign(new Error('只能核对需人工确认或状态不明的投递'), { status: 400 })
    }
    delete delivery.pendingCore
    delete delivery.checkAt
    delete delivery.retryAt
    if (delivered) {
      for (let i = 0; i < delivery.sent.length; i++) {
        const cur = delivery.sent[i]
        if (cur?.state === 'unknown') {
          delivery.sent[i] = { state: 'accepted', platformId: cur.platformId ?? `manual:${delivery.id}:${i}` }
        }
      }
      delivery.state = 'accepted'
      delivery.acceptedAt ??= new Date().toISOString()
      delivery.reason = '已人工确认送达'
    } else {
      for (let i = 0; i < delivery.sent.length; i++) {
        if (delivery.sent[i]?.state === 'unknown') {
          delivery.sent[i] = { state: 'failed', reason: '已人工确认未送达' }
        }
      }
      delivery.state = 'cancelled'
      delivery.reason = '已人工确认未送达'
      this.discardMedia(delivery.id)
    }
    delivery.remembered = false
    this.save()
    await this.remember(delivery)
    return delivery
  }

  /** Clears backoff timers for deliveries waiting on a transport that just reconnected. */
  clearBackoff(transport: string) {
    let changed = false
    const now = new Date().toISOString()
    for (const delivery of Object.values(this.all)) {
      if (delivery.transport !== transport) continue
      if (delivery.state === 'pending' && delivery.retryAt) {
        delete delivery.retryAt
        changed = true
      } else if (delivery.state === 'unknown' && delivery.checkAt && delivery.checkAt > now) {
        delivery.checkAt = now
        changed = true
      }
    }
    if (changed) this.save()
  }

  /**
   * What is due: unknown outcomes asked about again, and what waited (quiet hours, a channel that was down, a
   * refusal) tried again. Distinct conversation keys advance concurrently while preserving FIFO order per key.
   */
  async tick(may: (delivery: Delivery) => boolean, line: (key: string, work: () => Promise<unknown>) => Promise<unknown> = (_key, work) => work()) {
    const now = new Date().toISOString()
    const byKey = new Map<string, Delivery[]>()
    for (const delivery of Object.values(this.all)) {
      if (this.preparing.has(delivery.id)) continue
      const list = byKey.get(delivery.key)
      if (list) list.push(delivery)
      else byKey.set(delivery.key, [delivery])
    }
    await Promise.allSettled([...byKey.values()].map(async (group) => {
      for (const delivery of group) {
        if (this.preparing.has(delivery.id)) continue
        try {
          if (delivery.state === 'unknown' && delivery.checkAt! <= now) {
            await line(delivery.key, async () => { if (delivery.state === 'unknown') await this.check(delivery, () => may(delivery)) })
          } else if (delivery.state === 'pending' && !this.busy.has(delivery.id) && (!delivery.retryAt || delivery.retryAt <= now)) {
            await line(delivery.key, () => this.send(delivery.id, () => may(delivery)))
          } else if (delivery.state !== 'pending' && !delivery.remembered) {
            await this.remember(delivery)
          }
        } catch (error) {
          this.host.log(`contact: tick delivery ${delivery.id}: ${(error as Error).message}`)
        }
      }
    }))
  }

  /** Notes what became of a delivery outside its sending (settled with Core, cancelled before it went). */
  mark(id: string, changes: Partial<Delivery>) {
    Object.assign(this.all[id]!, changes)
    this.save()
  }

  private async confirmPendingCore(delivery: Delivery): Promise<'ready' | 'wait' | 'cancelled'> {
    const pendingCore = delivery.pendingCore
    if (!pendingCore || delivery.kind !== 'contact') return 'ready'
    const scope = { recipient_person_id: delivery.recipient, conversation_key: delivery.key }
    let probe: { state?: string; reason?: string; attempt_id?: string; outbound?: { id?: string } }
    try {
      probe = await this.host.mind.call('candidate', scope)
    } catch {
      return 'wait'
    }
    if (probe?.state === 'pending' && probe.outbound?.id === delivery.id) {
      delete delivery.pendingCore
      this.save()
      return 'ready'
    }
    if (probe?.reason === 'contact-preference-needs-review' || probe?.reason === 'action-policy-needs-review' || probe?.reason === 'action-appraisal-pending') {
      return 'wait'
    }
    const cancelAlreadySettled = async (reason?: string) => {
      delete delivery.pendingCore
      delivery.state = 'cancelled'
      delivery.remembered = true
      delivery.reason = reason ?? 'Core contact attempt is no longer active'
      delete delivery.checkAt
      this.discardMedia(delivery.id)
      this.save()
      await this.host.mind.call('share-cancel', { draft_id: delivery.id }).catch(() => {})
      return 'cancelled' as const
    }
    if (probe?.state === 'drafting' && probe.attempt_id === delivery.id) {
      try {
        const res = await this.host.mind.call<{ state?: string; reason?: string }>('settle', {
          attempt_id: delivery.id, state: 'pending', ...scope,
          ...(pendingCore.desire_ids ? { desire_ids: pendingCore.desire_ids } : {}),
          ...(pendingCore.shown_ids ? { shown_ids: pendingCore.shown_ids } : {}),
          text: pendingCore.text,
          outbound: { id: delivery.id, text: pendingCore.text, bubbles: pendingCore.bubbles },
        })
        if (res?.state === 'canceled') return cancelAlreadySettled(res.reason)
        delete delivery.pendingCore
        this.save()
        return 'ready'
      } catch {
        return 'wait'
      }
    }
    return cancelAlreadySettled('Core contact attempt is no longer active')
  }

  private async run(delivery: Delivery, may: () => boolean): Promise<Delivery> {
    if (delivery.state !== 'pending') return delivery
    if (delivery.withdrawn) return this.close(delivery)
    if (delivery.notBefore && delivery.notBefore > new Date().toISOString()) return delivery
    if (delivery.pendingCore) {
      const confirmed = await this.confirmPendingCore(delivery)
      if (confirmed !== 'ready') return delivery
    }
    const transport = this.transportOf(delivery.transport)
    // Its channel is not up: nothing went out, and it waits without burning retries.
    if (!transport) return delivery
    const status = transport.status?.()
    if (status && status.state !== 'connected') {
      if (status.reason && delivery.reason !== status.reason) {
        delivery.reason = status.reason
        this.save()
      }
      return delivery
    }
    // A withdrawal may have happened in Core while this channel was offline.
    if (delivery.id.startsWith('reply:')) await this.verifyReply(delivery)
    if (delivery.withdrawn) return this.close(delivery)
    const startIndex = delivery.sent.length
    const naturalPacing = delivery.transport !== 'app' && process.env.KIN_FAST_PACING !== '1' && this.host.ms(1000) >= 1000
    for (let index = startIndex; index < delivery.parts.length; index++) {
      if (delivery.withdrawn) return this.close(delivery)
      if (!may()) return delivery
      if (index > startIndex && naturalPacing) {
        const part = delivery.parts[index]!
        const delay = 'text' in part
          ? Math.min(950, Math.max(350, 350 + Math.round(part.text.length * 14)))
          : 450
        void transport.typing?.(delivery.to, true).catch(() => {})
        await new Promise<void>((resolve) => setTimeout(resolve, delay))
        if (delivery.withdrawn) return this.close(delivery)
        if (!may()) return delivery
      }
      const part = this.outbound(delivery, index)
      if (!part) {
        delivery.withdrawn = true
        delivery.reason = WITHDRAWN
        return this.close(delivery)
      }
      const sent: Sent = await this.using(this.mediaFor(delivery.id, index), () => transport.send(delivery.to, part, partId(delivery, index)))
        .catch((error: Error) => ({ state: 'unknown', reason: error.message }))
      if (delivery.erased) {
        if (sent.state === 'accepted' || sent.state === 'unknown') {
          delivery.sent.push({
            state: sent.state,
            ...(sent.platformId ? { platformId: sent.platformId } : {}),
            ...(sent.preview ? { preview: sent.preview } : {}),
            ...(sent.expired ? { expired: true } : {}),
          })
          if (sent.state === 'accepted') delivery.acceptedAt ??= new Date().toISOString()
        }
        return this.finish(delivery, 'cancelled')
      }
      if (sent.state === 'failed') {
        if (delivery.withdrawn) return this.close(delivery)
        const isPermanent = Boolean(sent.reason && PERMANENT_FAILURE.test(sent.reason))
        const isTransient = !isPermanent && Boolean(sent.reason && TRANSIENT_FAILURE.test(sent.reason))
        const schedule = delivery.kind === 'relay' || isTransient ? BACKOFF_MIN : RETRY_BACKOFF_MIN
        const maxTries = delivery.kind === 'relay' || isTransient ? BACKOFF_MIN.length + 1 : TRIES
        delivery.tries = isPermanent ? maxTries : (delivery.tries ?? 0) + 1
        delivery.reason = sent.reason
        if (delivery.tries < maxTries) {
          const mins = schedule[Math.min(delivery.tries - 1, schedule.length - 1)]!
          delivery.retryAt = new Date(Date.now() + this.host.ms(mins * MINUTE)).toISOString()
          return this.save(), delivery
        }
        delete delivery.retryAt
        return this.finish(delivery, delivery.sent.length ? 'needs-review' : 'cancelled')
      }
      delivery.sent.push(sent)
      if (delivery.withdrawn && sent.state === 'unknown' && delivery.reason === WITHDRAWN) {
        return this.finish(delivery, 'cancelled')
      }
      if (sent.state === 'accepted') delivery.acceptedAt ??= new Date().toISOString()
      delivery.tries = 0
      delete delivery.retryAt
      if (sent.state === 'unknown') {
        if (sent.expired) {
          delivery.reason = sent.reason
          return this.finish(delivery, 'needs-review')
        }
        delivery.checks = 0
        delivery.checkAt = new Date(Date.now() + this.host.ms(MINUTE)).toISOString()
        delivery.reason = sent.reason
        if (delivery.withdrawn) delivery.retries = TRIES
        return this.finish(delivery, 'unknown')
      }
      this.save()
    }
    return this.finish(delivery, 'accepted')
  }

  /**
   * A withdrawn delivery ends with what went. Nothing did: a reply is as if it never was, and no one is told it
   * stopped; anything else is settled as cancelled (Core's attempt behind a contact must end).
   */
  private async close(delivery: Delivery) {
    if (delivery.sent.length) return this.finish(delivery, 'accepted')
    if (delivery.kind !== 'reply' && delivery.kind !== 'reminder') return this.finish(delivery, 'cancelled')
    if (delivery.transport === 'feishu') this.eraseRequests(new Set([delivery.id]))
    delivery.state = 'cancelled'
    delivery.remembered = true
    this.save()
    return delivery
  }

  /** Check an uncertain part before a bounded retry under the same id; only confirmed parts let the rest go. */
  private async check(delivery: Delivery, may: () => boolean) {
    const index = delivery.sent.length - 1
    const transport = this.transportOf(delivery.transport)
    const status = transport?.status?.()
    const connected = !status || status.state === 'connected'
    let answer: Sent = transport?.check
      ? await transport.check(delivery.to, partId(delivery, index)).catch(() => ({ state: 'unknown' as const }))
      : { state: 'unknown' }
    if (delivery.state !== 'unknown') return
    if (answer.state === 'unknown' && answer.expired) {
      if (answer.reason) delivery.reason = answer.reason
      return void await this.finish(delivery, 'needs-review')
    }
    if (answer.state === 'unknown' && !connected) {
      delivery.checkAt = new Date(Date.now() + this.host.ms(MINUTE)).toISOString()
      return this.save()
    }
    if (answer.state === 'unknown' && transport && may() && (delivery.retries ?? 0) < TRIES) {
      if (delivery.id.startsWith('reply:')) await this.verifyReply(delivery)
      if (delivery.state !== 'unknown' || delivery.withdrawn) return
      delivery.retries = (delivery.retries ?? 0) + 1
      this.save()
      const part = this.outbound(delivery, index)
      if (!part) return void await this.cancel(delivery.id, WITHDRAWN)
      const retried = await this.using(this.mediaFor(delivery.id, index), () => transport.send(delivery.to, part, partId(delivery, index), true))
        .catch((error: Error): Sent => ({ state: 'unknown', reason: error.message }))
      if (delivery.state !== 'unknown') {
        if (retried.state === 'accepted') {
          delivery.sent[index] = {
            state: 'accepted',
            ...(retried.platformId ? { platformId: retried.platformId } : {}),
            ...(retried.preview ? { preview: retried.preview } : {}),
          }
          delivery.acceptedAt ??= new Date().toISOString()
          delivery.remembered = false
          this.save()
          const prior = this.remembering.get(delivery.id)
          if (prior) await prior.catch(() => {})
          await this.remember(delivery)
        }
        return
      }
      if (retried.state === 'unknown' && retried.expired) {
        if (retried.reason) delivery.reason = retried.reason
        return void await this.finish(delivery, 'needs-review')
      }
      // A refused retry cannot prove the original uncertain attempt never arrived.
      if (retried.state === 'accepted') answer = retried
      else if (retried.reason) delivery.reason = retried.reason
    }
    if (answer.state === 'unknown') {
      delivery.checks = (delivery.checks ?? 0) + 1
      if ((delivery.retries ?? 0) >= TRIES) return void await this.finish(delivery, 'needs-review')
      delivery.checkAt = new Date(Date.now() + this.host.ms(MINUTE)).toISOString()
      return this.save()
    }
    delete delivery.retries
    if (answer.state === 'accepted') {
      delivery.sent[index] = answer
      delivery.acceptedAt ??= new Date().toISOString()
    }
    else delivery.sent.pop()
    delivery.state = 'pending'
    delivery.remembered = false
    delete delivery.checkAt
    await this.send(delivery.id, may)
  }

  private async finish(delivery: Delivery, state: State) {
    if (state !== 'unknown' && delivery.transport === 'feishu') this.eraseRequests(new Set([delivery.id]))
    delivery.state = state
    delivery.remembered = false
    if (state === 'accepted' || state === 'cancelled' || state === 'needs-review') delete delivery.checkAt
    this.save()
    await this.remember(delivery)
    return delivery
  }

  /** A missing conversation must not block other deliveries or turn an accepted send into a retry. */
  private remember(delivery: Delivery): Promise<void> {
    const running = this.remembering.get(delivery.id)
    if (running) return running
    const run = Promise.resolve().then(() => this.settled(delivery)).then(() => {
      if (delivery.settlementError && this.all[delivery.id]) this.mark(delivery.id, { settlementError: undefined })
    }, (error: Error) => {
      const reason = error.message || String(error)
      if (delivery.settlementError !== reason) this.host.log(`contact: recording ${delivery.id}: ${reason}`)
      this.mark(delivery.id, { settlementError: reason })
    }).finally(() => this.remembering.delete(delivery.id))
    this.remembering.set(delivery.id, run)
    return run
  }

  private save() {
    const old = new Date(Date.now() - KEEP_MS).toISOString()
    const oldReview = new Date(Date.now() - KEEP_REVIEW_MS).toISOString()
    for (const [id, delivery] of Object.entries(this.all)) {
      if ((delivery.state === 'accepted' || delivery.state === 'cancelled') && delivery.remembered && delivery.at < old) delete this.all[id]
      else if (delivery.state === 'needs-review' && delivery.at < oldReview) delete this.all[id]
    }
    this.host.save(FILE, this.all)
  }
}
