/**
 * Her minute for reaching out (core/adapters/owner-host.mjs, the contact half): for each person who may hear
 * from her, the owner's rules first, then Core's claim → her draft → check → pending → send → settle, all in
 * that person's own view of her mind; for a group she may chime into, whether to say something about what
 * was said there. A send of unknown outcome or a message under way is finished by its delivery, never
 * drafted again. Technical failures in a row hold new drafts, up to two hours apart.
 */
import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, extname, join, sep } from 'node:path'
import { ambientExternalSnapshot } from '../ambient.js'
import type { Part } from '../channels/transport.js'
import type { Answer } from '../heartbeat.js'
import type { Host } from '../index.js'
import type { Deliveries, Delivery } from './deliveries.js'
import { draft, type AttachableFile, type Decision, type ShareableLink } from './draft.js'
import { isDesktopServableFile, validateSendFile } from './index.js'
import { cleanShareableUrl, rankShareableLinks, unwrapProxyUrlsInText } from './links.js'
import { isGroup, nameOf, OWNER, type Group, type People, type Person } from './people.js'
import { asked, budget, day, hold, quiet, type Activity, type Hold, type Rules } from './rules.js'
import { fileOf, type Conversations } from './conversations.js'

const PAUSE_MAX_MINUTES = 120
const CREATION_SHARE_WINDOW_MS = 7 * 24 * 60 * 60_000
const HELPER_SCRIPT_RE = /^(?:check|test|verify|probe|render)[._-].*\.(?:m?js|cjs|ts|py|sh)$/i
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i
const VIDEO_EXT_RE = /\.(?:mp4|mov|m4v|webm)$/i

interface CandidateFile {
  file: AttachableFile
  sourceIds: string[]
}

/** Why she did or did not reach someone this minute, for her page. */
export interface Reach extends Answer {
  at: string
}

export interface Place {
  key: string
  channel: string
  address: { chat: string; kind: 'direct' | 'group' }
}

export class Reaching {
  readonly status: Record<string, Reach> = {}
  private readonly lastGate = new Map<string, string>()
  /** Round-robin cursor across secondary contacts/co-owners/groups in `othersReview()`. */
  private reviewCursor = 0
  /** Targets with an active in-process `reach()` drafting session, distinguishing live drafts from orphans. */
  private readonly activeDrafts = new Set<string>()

  constructor(
    private readonly host: Host,
    private readonly directory: () => People,
    private readonly rules: () => Rules,
    private readonly activity: (id: string) => Activity,
    private readonly note: (id: string, change: Partial<Activity>) => void,
    private readonly deliveries: Deliveries,
    private readonly conversations: Conversations,
  ) {}

  /** One minute: each person and group in turn. What she already sent, and someone else's review, have lanes of their own (index.ts). */
  async round(): Promise<Answer> {
    const { people, groups } = this.directory()
    for (const target of [...people, ...groups]) {
      const answer = await this.reach(target).catch((error: Error) => ({ state: 'failed', reason: error.message }))
      this.status[target.id] = { ...answer, at: new Date().toISOString() }
    }
    return this.status[OWNER]!
  }

  /** Where she would reach someone: prefers healthy connected channels, failing over from dead (`login-required`/`failed`/`stopped`) transports. */
  placeOf(id: string): Place | undefined {
    const transports = this.host.ctx.get('kinTransports')
    const present = (channel: string) => channel === 'app' || !transports || Boolean(transports.get(channel))
    const healthy = (channel: string) => {
      if (channel === 'app' || !transports) return true
      const transport = transports.get(channel)
      if (!transport) return false
      const state = transport.status?.().state
      return state !== 'login-required' && state !== 'failed' && state !== 'stopped'
    }
    const key = this.activity(id).via ?? (id === OWNER ? 'app' : undefined)
    const conversation = key ? this.host.conversations()[key] : undefined
    if (key === 'app') return { key, channel: 'app', address: { chat: 'app', kind: 'direct' } }
    if (conversation?.address && healthy(conversation.channel)) {
      return { key: key!, channel: conversation.channel, address: conversation.address }
    }
    for (const [altKey, alt] of Object.entries(this.host.conversations())) {
      if ((alt.recipient ?? OWNER) !== id || altKey === 'app') continue
      if (alt.address && healthy(alt.channel)) return { key: altKey, channel: alt.channel, address: alt.address }
    }
    if (id === OWNER) return { key: 'app', channel: 'app', address: { chat: 'app', kind: 'direct' } }
    if (conversation?.address && present(conversation.channel)) {
      return { key: key!, channel: conversation.channel, address: conversation.address }
    }
    for (const [altKey, alt] of Object.entries(this.host.conversations())) {
      if ((alt.recipient ?? OWNER) !== id || altKey === 'app') continue
      if (alt.address && present(alt.channel)) return { key: altKey, channel: alt.channel, address: alt.address }
    }
  }

  /** Only known people with a matching, still-bound conversation can receive cross-person wishes. */
  async reviewTargets(): Promise<Record<string, unknown>> {
    const { people, groups } = this.directory()
    const routes = Object.fromEntries([...people, ...groups].flatMap((target) => {
      const place = this.placeOf(target.id)
      if (!place) return []
      if (place.key === 'app') {
        if (target.id !== OWNER) return []
      } else {
        const conversation = this.host.conversations()[place.key]
        const bindings = isGroup(target.id) ? (target as Group).chats : (target as Person).accounts
        if (conversation?.recipient !== target.id || !bindings[place.channel]
          || (isGroup(target.id) && bindings[place.channel] !== place.address.chat)) return []
      }
      return [[target.id, { person_id: target.id, conversation_key: place.key, channel: place.channel }]]
    }))
    // Companion agenda expansion uses Core's one-shot host entry, not its resident action set.
    const targets = await this.host.mind.run<Record<string, Record<string, unknown>>>('companion-targets', { routes })
    // What her calendar holds (daily plans, reminders, marks, routines, and the next two days with IDs & recipients)
    // goes with the owner's entry: a review she is having anyway can read and update it cleanly.
    const now = new Date()
    const calendar = targets[OWNER] && (await this.host.ctx.get('kinCalendar')?.reviewContext(now)
      .catch((error: Error) => (this.host.log('contact: her calendar was not read for her review: ' + error.message), '')))
    if (calendar) targets[OWNER]!.calendar = calendar
    // Who asked her to leave them be for a while, and until when.
    for (const [id, target] of Object.entries(targets)) {
      const known = [...people, ...groups].find((item) => item.id === id)
      target.contact_availability = { ...budget(this.rules(), this.activity(id), now),
        reason: known ? this.held(known, isGroup(id)) ?? null : 'proactive-off', decided_by: 'host' }
      const until = asked(this.activity(id))
      if (until) target.asked_to_wait = `对方说过先别找他，到 ${until.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })} 为止`
    }
    return targets
  }

  /**
   * Whether one of her own messages may go out now; a reply may always. Someone who asked her to leave them be
   * for a while hears nothing she starts or passes on until then; a reminder set for them still comes when set.
   */
  may(delivery: Delivery): boolean {
    const rules = this.rules()
    if (delivery.kind === 'reply' || delivery.kind === 'notice') return true
    if (delivery.kind === 'relay' && delivery.selfRelay) return true
    if (quiet(rules)) return false
    if (delivery.kind === 'reminder') return true
    if (asked(this.activity(delivery.recipient))) return false
    if (delivery.kind === 'relay') return true
    return rules.enabled && !this.host.replying() && this.allowed(delivery.recipient)
  }

  private allowed(id: string) {
    const { people, groups } = this.directory()
    return people.find((person) => person.id === id)?.proactive ?? groups.find((group) => group.id === id)?.chime ?? false
  }

  private held(target: Person | Group, chime = false): Hold | 'proactive-off' | 'paused' | undefined {
    if (!this.allowed(target.id)) return 'proactive-off'
    const activity = this.activity(target.id)
    const failures = activity.failures
    if (failures && Date.now() < Date.parse(failures.at) + this.host.ms(Math.min(PAUSE_MAX_MINUTES, 2 ** (failures.count - 1)) * 60_000)) return 'paused'
    return hold(this.rules(), activity, new Date(), { chime })
  }

  private async reach(target: Person | Group): Promise<Answer> {
    const group = isGroup(target.id)
    const place = this.placeOf(target.id)
    if (group && !place) return this.chime(target as Group)
    const call = <T = any>(action: string, args: object = {}) =>
      this.host.mind.call<T>(action, { ...args, recipient_person_id: target.id, conversation_key: place?.key ?? 'app' })
    // The rules hold what is new; a message under way or of unknown outcome is its delivery's to finish.
    const held = this.held(target, group)
    // Record even a pre-draft hold, skipping redundant identical reports on quiet idle minutes.
    const gateBudget = budget(this.rules(), this.activity(target.id))
    const gateSig = `${held ?? ''}|${gateBudget.sent_today}|${gateBudget.max_per_day}`
    if (this.lastGate.get(target.id) !== gateSig) {
      await call('contact-gate', { reason: held ?? null, ...gateBudget })
      this.lastGate.set(target.id, gateSig)
    }
    if (held) return { state: 'waiting', reason: held }
    const epoch = this.activity(target.id).heard ?? ''
    // Waits she set herself (a time, their reply) come round.
    await call('reconsider', { owner_epoch: epoch })
    let candidate = await call('candidate')
    // P0-03: Reconcile an orphaned Core `pending` attempt whose local Host delivery no longer exists.
    if (!candidate.eligible && candidate.state === 'pending' && candidate.outbound?.id && !this.deliveries.get(candidate.outbound.id)) {
      this.host.log(`contact: reconciling orphaned Core pending attempt ${candidate.outbound.id} for ${target.id}`)
      await call('settle', {
        attempt_id: candidate.outbound.id, state: 'canceled', aborted_before_send: true,
        reason: 'Host has no local delivery for pending attempt',
      }).catch((error: Error) => this.host.log(`contact: orphan pending cancel failed: ${error.message}`))
      await this.host.mind.call('share-cancel', { draft_id: candidate.outbound.id }).catch(() => {})
      candidate = await call('candidate')
    }
    // P0-03-A: Reconcile an orphaned Core `drafting` attempt with no active drafter in this process.
    if (!candidate.eligible && candidate.state === 'drafting' && candidate.attempt_id && !this.activeDrafts.has(target.id)) {
      this.host.log(`contact: reconciling orphaned Core drafting attempt ${candidate.attempt_id} for ${target.id}`)
      await call('settle', {
        attempt_id: candidate.attempt_id, state: 'canceled', aborted_before_send: true,
        reason: 'Host has no active drafter for drafting attempt',
      }).catch((error: Error) => this.host.log(`contact: orphan drafting cancel failed: ${error.message}`))
      await this.host.mind.call('share-cancel', { draft_id: candidate.attempt_id }).catch(() => {})
      candidate = await call('candidate')
    }
    if (!candidate.eligible) {
      if (group) return this.chime(target as Group)
      return { state: candidate.state === 'pending' ? 'pending' : 'idle', reason: candidate.reason }
    }
    this.activeDrafts.add(target.id)
    let attempt: any
    try {
      attempt = await call('claim', { owner_epoch: epoch })
    } catch (error) {
      this.activeDrafts.delete(target.id)
      throw error
    }
    if (attempt.state !== 'drafting') {
      this.activeDrafts.delete(target.id)
      if (group) return this.chime(target as Group)
      return { state: attempt.state, reason: attempt.reason }
    }
    let attemptClosed = false
    const cancel = async (reason: string, extra: object = {}) => {
      await call('settle', { attempt_id: attempt.id, state: 'canceled', reason, ...extra })
      attemptClosed = true
      return { state: 'idle', reason }
    }
    const cancelShare = async () => {
      shareReserved = false
      await this.host.mind.call('share-cancel', { draft_id: attempt.id })
        .catch((error: Error) => this.host.log(`contact: share-cancel failed for ${attempt.id}: ${error.message}`))
    }

    let shareReserved = false
    let read: { shown_ids?: string[] } = {}
    let settlingPending = false
    try {
      const candidates = place ? await this.collectAttachableFiles(target.id, place, attempt) : new Map<string, CandidateFile>()
      const offeredFiles = [...candidates.values()].map((entry) => entry.file)
      const offeredSourceIds = [...new Set([...candidates.values()].flatMap((entry) => entry.sourceIds))]
      const { links: offeredLinks, sourceIds: offeredLinkSourceIds, byUrl: linkSourcesByUrl } = await this.collectShareableLinks(target.id, place, attempt)

      let decision: Decision, shown: string[]
      try {
        ({ decision, shown } = await draft(this.host, {
          who: group ? `群「${nameOf(target)}」里的人` : this.who(target),
          scope: { channel: place?.channel ?? 'app', recipient_person_id: target.id, conversation_key: place?.key ?? 'app' },
          wishes: offered(attempt), unknown: attempt.unconfirmed,
          ...(offeredFiles.length ? { files: offeredFiles } : {}),
          ...(offeredLinks.length ? { links: offeredLinks } : {}),
        }))
      } catch (error) {
        this.failed(target.id)
        return cancel('draft-failed', { failure: { category: 'model-unavailable', stage: 'contact-draft', code: 'contact-draft-failed', retry_condition: 'backoff' } })
      }
      this.note(target.id, { failures: undefined })
      if (decision.action === 'send') {
        decision.bubbles = decision.bubbles.map(unwrapProxyUrlsInText)
        const today = day(this.rules(), new Date())
        const priors = this.deliveries.list().filter(row => row.kind === 'contact' && row.recipient === target.id
          && (row.acceptedAt ?? row.at) > epoch
          && day(this.rules(), new Date(row.acceptedAt ?? row.at)) === today
          && row.sent.some(sent => sent.state === 'accepted'))
        const acceptedTexts = new Set<string>()
        for (const row of priors) {
          row.parts.forEach((part, idx) => {
            if (row.sent[idx]?.state === 'accepted' && 'text' in part && part.text.trim()) acceptedTexts.add(part.text.trim())
          })
        }
        // Two separate wishes can produce the same opening or repeat earlier accepted bubbles before the person replies.
        let remaining = [...decision.bubbles]
        for (const row of priors) {
          const acceptedParts = row.parts.filter((_, idx) => row.sent[idx]?.state === 'accepted')
          let matched = 0
          for (const part of acceptedParts) {
            if (!('text' in part) || part.text.trim() !== remaining[matched]) break
            matched++
          }
          if (matched) remaining = remaining.slice(matched)
        }
        remaining = remaining.filter(bubble => !acceptedTexts.has(bubble.trim()))
        decision.bubbles = remaining
        if (!decision.bubbles.length) decision = { ...decision, action: 'wait', condition: 'new_evidence', reason: '这些话已经发给对方了。' }
      }
      const chosen = decision.desire_ids ? { desire_ids: decision.desire_ids } : {}
      const text = decision.bubbles.join('\n\n')
      const checked = await call('check', { attempt_id: attempt.id, owner_epoch: epoch, ...chosen, ...(text ? { text } : {}) })
      read = { shown_ids: [...new Set([...shown, ...offeredSourceIds, ...offeredLinkSourceIds])] }
      if (checked.reason === 'desire-not-offered') {
        return cancel('draft-failed', { ...read, failure: { category: 'model-output', stage: 'contact-draft-output', code: 'contact-draft-unknown-desire', retry_condition: 'deepseek-decision' } })
      }
      if (!checked.eligible || epoch !== (this.activity(target.id).heard ?? '')) return cancel('Draft or delivery conditions changed', read)
      if (decision.action !== 'send') {
        const { action, reason, condition, retry_after_seconds } = decision
        return cancel('draft-decision', { ...read, ...chosen, decision: { action, reason, ...(condition ? { condition } : {}), ...(retry_after_seconds ? { retry_after_seconds } : {}) } })
      }
      if (!text) return cancel('draft-failed', { ...read, failure: { category: 'model-output', stage: 'contact-draft-output', code: 'contact-draft-empty-output', retry_condition: 'deepseek-decision' } })
      if (!place || this.held(target, group)) return cancel('Delivery conditions changed before sending', read)
      // What she shares from what she found out is kept per person, so the same thing is not told twice.
      if (decision.references?.length) {
        shareReserved = true
        await call('sharing-preflight', { draft_id: attempt.id, recipient: target.id, references: decision.references })
      }
      // Kept before Core hears of it, so a restart finishes it; the minute that keeps deliveries waits for Core's answer.
      const transports = this.host.ctx.get('kinTransports')
      const pickedSticker = decision.sticker
        ? ((await transports?.stickersAsync?.(decision.sticker))?.[0] ?? transports?.stickers(decision.sticker)[0])
        : undefined
      const stickerFile = pickedSticker
        ? (place.channel !== 'app' ? (await transports?.prepareSticker?.(pickedSticker.file)) ?? pickedSticker.file : pickedSticker.file)
        : undefined
      const offeredWishes = (attempt.desires ?? [attempt.desire]).filter(Boolean) as Record<string, unknown>[]
      const chosenWishes = decision.desire_ids?.length
        ? offeredWishes.filter((w) => typeof w.id === 'string' && decision.desire_ids!.includes(w.id))
        : offeredWishes
      // R2-02: Identify explicit plan-required delivery_artifacts on chosen wishes so they are never silently dropped.
      const requiredSpecs: Array<{ rawPath: string; canonicalPath?: string; name?: string; sourceIds: string[] }> = []
      const seenReq = new Set<string>()
      for (const wish of chosenWishes) {
        const arts = Array.isArray(wish.delivery_artifacts) ? wish.delivery_artifacts as Record<string, unknown>[] : []
        for (const art of arts) {
          if (typeof art?.path !== 'string' || !art.path.trim() || art.sensitive === true) continue
          const rawPath = art.path.trim()
          let canon: string | undefined
          try { canon = validateSendFile(rawPath, this.host.config.dataDir) } catch {}
          const keyPath = canon ?? rawPath
          if (seenReq.has(keyPath)) continue
          seenReq.add(keyPath)
          const sids = [
            ...(Array.isArray(art.source_ids) ? art.source_ids.filter((x): x is string => typeof x === 'string') : []),
            ...(typeof art.artifact_source_id === 'string' ? [art.artifact_source_id] : []),
          ]
          requiredSpecs.push({ rawPath, canonicalPath: canon, name: typeof art.name === 'string' ? art.name : undefined, sourceIds: sids })
        }
      }
      // If a required artifact for the owner cannot travel on WeChat (e.g. PDF/HTML), fail over to Desktop `app`.
      let deliveryPlace = place
      if (target.id === OWNER && deliveryPlace.channel === 'wechat' && requiredSpecs.some((spec) =>
        spec.canonicalPath && !IMAGE_EXT_RE.test(extname(spec.canonicalPath).toLowerCase()) && isDesktopServableFile(spec.canonicalPath),
      )) {
        deliveryPlace = { key: 'app', channel: 'app', address: { chat: 'app', kind: 'direct' } }
      }
      const chosenFiles: Array<{ part: Part; sourceIds: string[] }> = []
      const chosenPathSet = new Set<string>()
      const attachmentSources = new Set<string>()
      for (const [url, sids] of linkSourcesByUrl) {
        if (text.includes(url)) {
          for (const sid of sids) attachmentSources.add(sid)
        }
      }
      const attachFile = async (rawPath: string, sourceIds: string[], label?: string) => {
        if (sourceIds.length && this.deliveries.erased(sourceIds)) return
        try {
          const safePath = validateSendFile(rawPath, this.host.config.dataDir)
          if (chosenPathSet.has(safePath)) return
          if (deliveryPlace.channel === 'app' && !isDesktopServableFile(safePath)) return
          const part = await fileOf(safePath, false)
          if (!('file' in part)) return
          if (deliveryPlace.channel === 'wechat' && part.kind !== 'image') return
          part.label = label?.trim() || basename(safePath)
          chosenPathSet.add(safePath)
          chosenFiles.push({ part, sourceIds })
          for (const sid of sourceIds) attachmentSources.add(sid)
        } catch (error) {
          this.host.log(`contact: skipped proactive attachment ${rawPath}: ${(error as Error).message}`)
        }
      }
      // Always auto-attach every eligible plan-required delivery artifact (not clipped by the 3-file optional cap).
      for (const spec of requiredSpecs) {
        if (spec.canonicalPath) await attachFile(spec.canonicalPath, spec.sourceIds, spec.name)
      }
      for (const chosenPath of (decision.files ?? []).slice(0, 3)) {
        const candidate = candidates.get(chosenPath)
        if (!candidate) continue
        await attachFile(candidate.file.path, candidate.sourceIds, candidate.file.name)
      }
      const requiredFiles = requiredSpecs.map((spec) => spec.canonicalPath ?? spec.rawPath)
      const desktopSessionId = deliveryPlace.channel === 'app' && chosenFiles.length
        ? (await this.host.conversation('app', { channel: 'app', title: '和 KIN 的聊天' })).sessionId
        : undefined
      const [delivery, pending] = await this.deliveries.prepare(attempt.id, async () => {
        let delivery: Delivery | undefined
        try {
          const parts: Part[] = decision.bubbles.map((bubble) => ({ text: bubble }))
          if (pickedSticker && stickerFile) {
            parts.push({ file: stickerFile, kind: 'image' as const, stickerId: pickedSticker.id, label: pickedSticker.description })
          }
          for (const item of chosenFiles) {
            const part = { ...item.part }
            if (deliveryPlace.channel === 'app' && desktopSessionId && 'file' in part) {
              const staged = this.deliveries.stage(attempt.id, parts.length, desktopSessionId, part.file, item.sourceIds, true, false)
              if (staged) part.file = this.host.file(staged.file)
            }
            parts.push(part)
          }
          const sourceIds = [...attachmentSources]
          const pendingCore = { ...chosen, ...read, text, bubbles: decision.bubbles }
          delivery = this.deliveries.open({
            id: attempt.id, kind: 'contact', key: deliveryPlace.key, recipient: target.id, transport: deliveryPlace.channel,
            to: deliveryPlace.address, parts, pendingCore,
            ...(sourceIds.length ? { sourceIds } : {}),
            ...(requiredFiles.length ? { requiredFiles } : {}),
            ...(decision.references?.length ? { references: decision.references } : {}),
          })
          settlingPending = true
          const pending = await call('settle', { attempt_id: attempt.id, state: 'pending', ...chosen, ...read, text, outbound: { id: attempt.id, text, bubbles: decision.bubbles } })
          attemptClosed = true
          if (pending.state === 'canceled') {
            this.deliveries.mark(delivery.id, { pendingCore: undefined, state: 'cancelled', remembered: true, reason: pending.reason })
            this.deliveries.discardMedia(delivery.id)
            if (shareReserved) await cancelShare()
          } else {
            this.deliveries.mark(delivery.id, { pendingCore: undefined })
          }
          return [delivery, pending] as const
        } catch (error) {
          if (settlingPending && delivery) {
            // Reconcile whether Core already committed `pending` before discarding our local delivery!
            const probe = await call('candidate').catch(() => undefined)
            if (probe?.state === 'pending' && probe.outbound?.id === attempt.id) {
              this.deliveries.mark(delivery.id, { pendingCore: undefined })
              attemptClosed = true
              return [delivery, { state: 'pending' }] as const
            }
            if (!probe) {
              // Core unreachable: keep local delivery WITH `pendingCore` so Deliveries confirms with Core before sending.
              attemptClosed = true
              throw error
            }
            this.deliveries.discard(delivery.id)
          } else {
            if (delivery) this.deliveries.discard(delivery.id)
            else this.deliveries.discardMedia(attempt.id)
          }
          if (shareReserved) await cancelShare()
          throw error
        }
      })
      if (pending.state === 'canceled') return { state: 'idle', reason: pending.reason }
      const sent = await this.conversations.queue(deliveryPlace.key, () => this.deliveries.send(delivery.id, () => this.may(delivery)), { propagate: true })
      return { state: sent.state === 'accepted' ? 'complete' : sent.state, reason: sent.reason }
    } catch (error) {
      if (!attemptClosed) {
        this.deliveries.discardMedia(attempt.id)
        if (shareReserved) await cancelShare()
        await cancel('prepare-failed', { ...read, aborted_before_send: true })
          .catch((cancelError: Error) => this.host.log(`contact: cancel after failure failed for ${attempt.id}: ${cancelError.message}`))
      }
      throw error
    } finally {
      this.activeDrafts.delete(target.id)
    }
  }

  /** A group she may chime into: what was said there since she last thought about it, and whether to say something. */
  private async chime(group: Group): Promise<Answer> {
    const held = this.held(group, true)
    if (held) return { state: 'waiting', reason: held }
    const place = this.placeOf(group.id)
    const fresh = place ? this.conversations.backlog(place.key).filter((heard) => !heard.considered) : []
    if (!place || !fresh.length) return { state: 'idle', reason: 'nothing-new' }
    const { decision } = await draft(this.host, {
      who: `群「${nameOf(group)}」里的人`, wishes: [], group: fresh.map((heard) => heard.text),
      scope: { channel: place.channel, recipient_person_id: group.id, conversation_key: place.key },
    }).catch((error) => {
      this.failed(group.id)
      throw error
    })
    this.note(group.id, { failures: undefined })
    // Re-check whether an @-mention already flushed these messages while drafting, or rules changed.
    const currentBacklog = new Set(this.conversations.backlog(place.key).map((heard) => heard.id))
    const stillPresent = fresh.filter((heard) => currentBacklog.has(heard.id))
    this.conversations.considered(place.key, stillPresent.map((heard) => heard.id))
    if (!stillPresent.length) return { state: 'idle', reason: 'already-handled' }
    if (this.held(group, true)) return { state: 'waiting', reason: this.held(group, true) }
    if (decision.action !== 'send' || !decision.bubbles.length) return { state: 'idle', reason: 'chose-to-wait' }
    const transports = this.host.ctx.get('kinTransports')
    const pickedSticker = decision.sticker
      ? ((await transports?.stickersAsync?.(decision.sticker))?.[0] ?? transports?.stickers(decision.sticker)[0])
      : undefined
    const stickerFile = pickedSticker
      ? (place.channel !== 'app' ? (await transports?.prepareSticker?.(pickedSticker.file)) ?? pickedSticker.file : pickedSticker.file)
      : undefined
    const delivery = this.deliveries.open({
      id: `chime:${place.key}:${stillPresent.at(-1)!.id}`, kind: 'chime', key: place.key, recipient: group.id,
      transport: place.channel, to: place.address, parts: [
        ...decision.bubbles.map((bubble) => ({ text: unwrapProxyUrlsInText(bubble) })),
        ...(pickedSticker && stickerFile ? [{ file: stickerFile, kind: 'image' as const, stickerId: pickedSticker.id, label: pickedSticker.description }] : []),
      ],
    })
    const sent = await this.conversations.queue(place.key, () => this.deliveries.send(delivery.id, () => this.may(delivery)), { propagate: true })
    return { state: sent.state === 'accepted' ? 'complete' : sent.state }
  }

  /** Review other people's and bound groups' pending evidence with round-robin fairness so later targets never starve. */
  async othersReview() {
    const dir = this.directory()
    const entries: Array<Person | Group> = [
      ...dir.people.filter((person) => person.id !== OWNER),
      ...dir.groups,
    ]
    if (!entries.length) return
    const total = entries.length
    const start = this.reviewCursor % total
    let fallback: Answer | undefined
    for (let offset = 0; offset < total; offset++) {
      const idx = (start + offset) % total
      const entry = entries[idx]!
      const key = this.activity(entry.id).via ?? this.placeOf(entry.id)?.key
      if (!key) continue
      const scope = { recipient_person_id: entry.id, conversation_key: key }
      // Advance cursor before remote calls and isolate per-target failures so one failing contact never stalls the rest.
      this.reviewCursor = (idx + 1) % total
      try {
        const due = await this.host.mind.call('review-due', scope)
        if (due.action !== true) continue
        const bridges = this.host.ctx?.get?.('kinMcpBridges')
        const external = await Promise.resolve()
          .then(() => this.host.ctx ? ambientExternalSnapshot(this.host.ctx, true) : (bridges?.backgroundSnapshot?.() ?? null))
          .catch(() => null)
        const externalToolsEnabled = Boolean(bridges?.hasBackgroundBridges?.())
        const rawArchive = this.host.ctx?.get?.('kinWechatArchive')
        const archive = rawArchive?.isEnabled?.() ? rawArchive : undefined
        const wechat = archive
          ? await Promise.resolve().then(() => archive.pulseSnapshot?.() ?? null).catch(() => null)
          : null
        const wechatAuthorized = Boolean(archive?.hasAuthorizedConversations?.())
        const rawRecentChats = wechatAuthorized
          ? await Promise.resolve().then(() => archive?.recentChatsSnapshot?.() ?? null).catch(() => null)
          : null
        const unifiedTargets = await this.reviewTargets()
        const archiveStillActive = Boolean(
          archive && archive === this.host.ctx?.get?.('kinWechatArchive') && archive.isEnabled?.(),
        )
        const wechatEnabled = Boolean(archiveStillActive && archive?.hasAuthorizedConversations?.())
        const recentChats = wechatEnabled && rawRecentChats
          && Array.isArray((rawRecentChats as { conversations?: unknown[] }).conversations)
          && (rawRecentChats as { conversations: unknown[] }).conversations.length > 0
          ? rawRecentChats
          : null
        const answer = await this.host.mind.run<Answer>('review', {
          ...scope,
          unified_targets: unifiedTargets,
          ...(external ? { external_context: external } : {}),
          ...(externalToolsEnabled ? { external_tools_enabled: true } : {}),
          ...(archiveStillActive && wechat ? { wechat_events_pulse: wechat } : {}),
          ...(recentChats ? { wechat_recent_chats: recentChats } : {}),
          ...(wechatEnabled ? { wechat_archive_enabled: true } : {}),
        })
        const changes = answer.state === 'complete' ? answer.result?.calendar_changes : undefined
        if (Array.isArray(changes) && changes.length) {
          const eventId = answer.result?.event_id ?? answer.id ?? `review:${entry.id}:${new Date().toISOString()}`
          const applied = await this.host.ctx.get('kinCalendar')?.applyChanges(eventId, changes)
            .catch((error: Error) => (this.host.log(`contact: others review calendar_changes: ${error.message}`), undefined))
          if (applied?.errors?.length) {
            this.host.log(`contact: others review calendar_changes partial errors (${eventId}): ${applied.errors.join('; ')}`)
          }
        }
        this.status['review:' + entry.id] = { ...answer, at: new Date().toISOString() }
        if (answer.state === 'busy' || answer.state === 'waiting' || answer.state === 'idle') {
          fallback ??= answer
          continue
        }
        return answer
      } catch (error) {
        this.host.log(`contact: othersReview failed for ${entry.id}: ${(error as Error).message}`)
        this.status['review:' + entry.id] = { state: 'failed', reason: (error as Error).message, at: new Date().toISOString() }
        continue
      }
    }
    return fallback
  }

  private failed(id: string) {
    const failures = this.activity(id).failures
    this.note(id, { failures: { count: (failures?.count ?? 0) + 1, at: new Date().toISOString() } })
  }

  private async collectAttachableFiles(recipientId: string, place: Place, attempt: { desires?: Record<string, unknown>[]; desire?: Record<string, unknown> }) {
    const found = new Map<string, CandidateFile>()
    const configuredRoot = this.host.load<{ creation_directory?: string }>('mind-config.json', {}).creation_directory?.trim()
    const rawRoot = configuredRoot || join(this.host.config.dataDir, 'KIN', 'creations')
    let creationRoot: string | undefined
    try { if (existsSync(rawRoot)) creationRoot = realpathSync(rawRoot) } catch {}
    // P1-06: Only count parts whose individual receipt is `accepted`, matched by canonical path (never bare basename!).
    const sentPaths = new Set<string>()
    for (const row of this.deliveries.list()) {
      if (row.recipient !== recipientId || row.erased) continue
      row.parts.forEach((part, idx) => {
        if (row.sent[idx]?.state !== 'accepted') return
        if ('file' in part && !part.stickerId) {
          sentPaths.add(part.file)
          const media = this.deliveries.mediaFor?.(row.id, idx)
          if (media?.originPath) sentPaths.add(media.originPath)
        }
      })
    }
    const addCandidate = (rawPath: string, meta: { name?: string; title?: string; finishedAt?: string; sourceIds?: string[]; explicit?: boolean }) => {
      if (found.size >= 6 || !rawPath || rawPath.includes('.kin-sensitive')) return
      const sourceIds = [...new Set((meta.sourceIds ?? []).filter((id): id is string => typeof id === 'string' && Boolean(id)))]
      if (sourceIds.length && this.deliveries.erased(sourceIds)) return
      let realPath: string
      try {
        realPath = validateSendFile(rawPath, this.host.config.dataDir)
      } catch {
        return
      }
      if (creationRoot && !meta.explicit && realPath !== creationRoot && !realPath.startsWith(creationRoot + sep)) return
      const name = meta.name?.trim() || basename(realPath)
      if (!meta.explicit && HELPER_SCRIPT_RE.test(name)) return
      if (!meta.explicit && sentPaths.has(realPath)) return
      const ext = extname(realPath).toLowerCase()
      const kind: AttachableFile['kind'] = IMAGE_EXT_RE.test(ext) ? 'image' : VIDEO_EXT_RE.test(ext) ? 'video' : 'file'
      if (place.channel === 'wechat' && kind !== 'image') return
      try {
        const st = statSync(realPath)
        if (!st.isFile() || st.size === 0) return
        if (place.channel === 'app' && !isDesktopServableFile(realPath, st.size)) return
      } catch {
        return
      }
      if (!found.has(realPath)) {
        found.set(realPath, {
          file: {
            path: realPath,
            name,
            kind,
            ...(meta.title ? { creation_title: meta.title } : {}),
            ...(meta.finishedAt ? { finished_at: meta.finishedAt } : {}),
          },
          sourceIds,
        })
      }
    }
    for (const wish of (attempt.desires ?? [attempt.desire]).filter(Boolean)) {
      const arts = Array.isArray(wish!.delivery_artifacts) ? wish!.delivery_artifacts as Record<string, unknown>[] : []
      for (const art of arts) {
        if (typeof art?.path !== 'string' || art.sensitive === true) continue
        const sids = [
          ...(Array.isArray(art.source_ids) ? art.source_ids.filter((x): x is string => typeof x === 'string') : []),
          ...(typeof art.artifact_source_id === 'string' ? [art.artifact_source_id] : []),
        ]
        addCandidate(art.path, { name: typeof art.name === 'string' ? art.name : undefined, title: typeof wish!.topic === 'string' ? wish!.topic : undefined, sourceIds: sids, explicit: true })
      }
    }
    const creationsRes = await this.host.mind.call<{ creations?: Array<{
      id?: string; title?: string; finished_at?: string; source_ids?: string[]
      artifacts?: Array<{ path?: string; abs_path?: string; name?: string; source_ids?: string[] }>
    }> }>('creations', { limit: 8, include_provenance: true }).catch(() => undefined)
    const now = Date.now()
    for (const item of creationsRes?.creations ?? []) {
      const finishedMs = item.finished_at ? Date.parse(item.finished_at) : NaN
      if (Number.isFinite(finishedMs) && now - finishedMs > CREATION_SHARE_WINDOW_MS) continue
      const itemSources = Array.isArray(item.source_ids) ? item.source_ids : []
      const sorted = [...(item.artifacts ?? [])].sort((a, b) => Number(IMAGE_EXT_RE.test(b.name ?? '')) - Number(IMAGE_EXT_RE.test(a.name ?? '')))
      let perCreation = 0
      for (const art of sorted) {
        if (perCreation >= 2 || found.size >= 6) break
        const candidatePath = art.abs_path || (creationRoot && art.path ? join(creationRoot, art.path) : '')
        if (!candidatePath) continue
        const before = found.size
        addCandidate(candidatePath, {
          name: art.name,
          title: item.title,
          finishedAt: item.finished_at,
          sourceIds: [...itemSources, ...(art.source_ids ?? [])],
        })
        if (found.size > before) perCreation++
      }
    }
    return found
  }

  private async collectShareableLinks(
    recipientId: string,
    place: Place | undefined,
    attempt: { desires?: Record<string, unknown>[]; desire?: Record<string, unknown> },
  ): Promise<{ links: ShareableLink[]; sourceIds: string[]; byUrl: Map<string, string[]> }> {
    const empty = { links: [] as ShareableLink[], sourceIds: [] as string[], byUrl: new Map<string, string[]>() }
    const wishes = (attempt.desires ?? [attempt.desire]).filter((w): w is Record<string, unknown> => Boolean(w && typeof w === 'object'))
    if (!wishes.length) return empty
    const explorationIds = new Set<string>()
    const sourceIds = new Set<string>()
    const addSourceId = (value: unknown) => {
      if (typeof value !== 'string') return
      const id = value.trim()
      if (!id || this.deliveries?.erased?.([id])) return
      sourceIds.add(id)
    }
    const addExplorationId = (value: unknown) => {
      if (typeof value !== 'string') return
      const id = value.trim()
      if (id) explorationIds.add(id)
    }
    for (const wish of wishes) {
      addExplorationId(wish.exploration_id)
      const activityRef = wish.activity_ref
      if (activityRef && typeof activityRef === 'object' && !Array.isArray(activityRef)) {
        const ref = activityRef as Record<string, unknown>
        if (ref.kind === 'exploration') addExplorationId(ref.id)
        if (!ref.kind || ref.kind === 'exploration') addSourceId(ref.source_id)
      }
      if (Array.isArray(wish.evidence)) {
        for (const ev of wish.evidence) {
          if (typeof ev === 'string') {
            addSourceId(ev)
          } else if (ev && typeof ev === 'object' && !Array.isArray(ev)) {
            const ref = ev as Record<string, unknown>
            if (ref.erased === true) continue
            if (typeof ref.source_id === 'string' && ref.source_id.trim()) {
              addSourceId(ref.source_id)
            } else if (ref.namespace === 'kin-exploration') {
              addExplorationId(ref.source_key)
            }
          }
        }
      }
      if (Array.isArray(wish.source_ids)) {
        for (const sid of wish.source_ids) addSourceId(sid)
      }
      if (Array.isArray(wish.evidence_ids)) {
        for (const sid of wish.evidence_ids) addSourceId(sid)
      }
    }
    if (!explorationIds.size && !sourceIds.size) return empty
    const res = await this.host.mind.call<{
      links?: Array<{
        url?: string
        title?: string
        exploration_id?: string
        source_id?: string
        topic?: string
        occurred_at?: string
      }>
      source_ids?: string[]
    }>('exploration-links', {
      exploration_ids: [...explorationIds],
      source_ids: [...sourceIds],
      limit: 24,
      recipient_person_id: recipientId,
      conversation_key: place?.key ?? 'app',
    }).catch(() => undefined)
    if (!Array.isArray(res?.links) || !res.links.length) return empty
    const candidates: Array<{ url: string; title?: string; topic?: string; source_id?: string }> = []
    for (const item of res.links) {
      if (!item || typeof item !== 'object' || typeof item.url !== 'string') continue
      const sid = typeof item.source_id === 'string' && item.source_id.trim() ? item.source_id.trim() : undefined
      if (sid && this.deliveries?.erased?.([sid])) continue
      const cleaned = cleanShareableUrl(item.url)
      if (!cleaned) continue
      candidates.push({
        url: cleaned,
        ...(typeof item.title === 'string' ? { title: item.title } : {}),
        ...(typeof item.topic === 'string' && item.topic.trim() ? { topic: item.topic.trim() } : {}),
        ...(sid ? { source_id: sid } : {}),
      })
    }
    if (!candidates.length) return empty
    const queryText = wishes
      .map((wish) => [wish.topic, wish.content].filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).join(' '))
      .filter(Boolean)
      .join('\n')
    const ranked = rankShareableLinks(candidates, queryText, 8)
    if (!ranked.length) return empty
    const shownSources = new Set<string>()
    const byUrl = new Map<string, string[]>()
    let missingPerLinkSource = false
    for (const item of ranked) {
      if (item.source_id) {
        shownSources.add(item.source_id)
        byUrl.set(item.url, [item.source_id])
      } else {
        missingPerLinkSource = true
      }
    }
    if (missingPerLinkSource && Array.isArray(res.source_ids)) {
      const fallbackSources = res.source_ids
        .filter((sid): sid is string => typeof sid === 'string' && Boolean(sid.trim()) && !this.deliveries?.erased?.([sid.trim()]))
        .map((sid) => sid.trim())
      for (const sid of fallbackSources) shownSources.add(sid)
      for (const item of ranked) {
        if (!byUrl.has(item.url) && fallbackSources.length) byUrl.set(item.url, fallbackSources)
      }
    }
    return {
      links: ranked.map(({ url, title, topic }) => ({ url, title, ...(topic ? { topic } : {}) })),
      sourceIds: [...shownSources],
      byUrl,
    }
  }

  private who(target: Person | Group) {
    return nameOf(target)
  }
}

/** The ready wishes a claim offers her, as a draft reads them. */
function offered(attempt: { desires?: Record<string, unknown>[]; desire?: Record<string, unknown> }) {
  return (attempt.desires ?? [attempt.desire]).filter(Boolean).map((wish) => Object.fromEntries(
    ['id', 'topic', 'content', 'completion', 'strength', 'expires_at', 'exploration_id', 'activity_ref', 'delivery_artifacts'].flatMap((key) => (wish![key] !== undefined ? [[key, wish![key]]] : [])),
  ))
}
