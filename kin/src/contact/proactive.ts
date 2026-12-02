/**
 * Her minute for reaching out (core/adapters/owner-host.mjs, the contact half): for each person who may hear
 * from her, the owner's rules first, then Core's claim → her draft → check → pending → send → settle, all in
 * that person's own view of her mind; for a group she may chime into, whether to say something about what
 * was said there. A send of unknown outcome or a message under way is finished by its delivery, never
 * drafted again. Technical failures in a row hold new drafts, up to two hours apart.
 */
import type { Answer } from '../heartbeat.js'
import type { Host } from '../index.js'
import type { Deliveries, Delivery } from './deliveries.js'
import { draft, type Decision } from './draft.js'
import { isGroup, nameOf, OWNER, type Group, type People, type Person } from './people.js'
import { asked, budget, day, hold, quiet, type Activity, type Hold, type Rules } from './rules.js'
import type { Conversations } from './conversations.js'

const PAUSE_MAX_MINUTES = 120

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
    if (isGroup(target.id)) return this.chime(target as Group)
    const place = this.placeOf(target.id)
    const call = <T = any>(action: string, args: object = {}) =>
      this.host.mind.call<T>(action, { ...args, recipient_person_id: target.id, conversation_key: place?.key ?? 'app' })
    // The rules hold what is new; a message under way or of unknown outcome is its delivery's to finish.
    const held = this.held(target)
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
    const candidate = await call('candidate')
    if (!candidate.eligible) return { state: candidate.state === 'pending' ? 'pending' : 'idle', reason: candidate.reason }
    const attempt = await call('claim', { owner_epoch: epoch })
    if (attempt.state !== 'drafting') return { state: attempt.state, reason: attempt.reason }
    const cancel = (reason: string, extra: object = {}) =>
      call('settle', { attempt_id: attempt.id, state: 'canceled', reason, ...extra }).then(() => ({ state: 'idle', reason }))

    let decision: Decision, shown: string[]
    try {
      ({ decision, shown } = await draft(this.host, {
        who: this.who(target), scope: { channel: place?.channel ?? 'app', recipient_person_id: target.id, conversation_key: place?.key ?? 'app' },
        wishes: offered(attempt), unknown: attempt.unconfirmed,
      }))
    } catch (error) {
      this.failed(target.id)
      return cancel('draft-failed', { failure: { category: 'model-unavailable', stage: 'contact-draft', code: 'contact-draft-failed', retry_condition: 'backoff' } })
    }
    this.note(target.id, { failures: undefined })
    if (decision.action === 'send') {
      const today = day(this.rules(), new Date())
      const priors = this.deliveries.list().filter(row => row.kind === 'contact' && row.recipient === target.id
        && (row.acceptedAt ?? row.at) > epoch
        && day(this.rules(), new Date(row.acceptedAt ?? row.at)) === today
        && row.sent.some(sent => sent.state === 'accepted'))
      const acceptedTexts = new Set<string>()
      for (const row of priors) {
        const acceptedCount = row.sent.filter(sent => sent.state === 'accepted').length
        for (const part of row.parts.slice(0, acceptedCount)) {
          if ('text' in part && part.text.trim()) acceptedTexts.add(part.text.trim())
        }
      }
      // Two separate wishes can produce the same opening or repeat earlier accepted bubbles before the person replies.
      let remaining = [...decision.bubbles]
      for (const row of priors) {
        const acceptedCount = row.sent.filter(sent => sent.state === 'accepted').length
        let matched = 0
        for (const part of row.parts.slice(0, acceptedCount)) {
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
    const read = { shown_ids: shown }
    if (checked.reason === 'desire-not-offered') {
      return cancel('draft-failed', { ...read, failure: { category: 'model-output', stage: 'contact-draft-output', code: 'contact-draft-unknown-desire', retry_condition: 'deepseek-decision' } })
    }
    if (!checked.eligible || epoch !== (this.activity(target.id).heard ?? '')) return cancel('Draft or delivery conditions changed', read)
    if (decision.action !== 'send') {
      const { action, reason, condition, retry_after_seconds } = decision
      return cancel('draft-decision', { ...read, ...chosen, decision: { action, reason, ...(condition ? { condition } : {}), ...(retry_after_seconds ? { retry_after_seconds } : {}) } })
    }
    if (!text) return cancel('draft-failed', { ...read, failure: { category: 'model-output', stage: 'contact-draft-output', code: 'contact-draft-empty-output', retry_condition: 'deepseek-decision' } })
    if (!place || this.held(target)) return cancel('Delivery conditions changed before sending', read)
    const cancelShare = () => this.host.mind.call('share-cancel', { draft_id: attempt.id })
      .catch((error: Error) => this.host.log(`contact: share-cancel failed for ${attempt.id}: ${error.message}`))
    // What she shares from what she found out is kept per person, so the same thing is not told twice.
    let shareReserved = false
    if (decision.references?.length) {
      try {
        await call('sharing-preflight', { draft_id: attempt.id, recipient: target.id, references: decision.references })
        shareReserved = true
      } catch (error) {
        await cancelShare()
        throw error
      }
    }
    // Kept before Core hears of it, so a restart finishes it; the minute that keeps deliveries waits for Core's answer.
    const transports = this.host.ctx.get('kinTransports')
    const pickedSticker = decision.sticker
      ? ((await transports?.stickersAsync?.(decision.sticker))?.[0] ?? transports?.stickers(decision.sticker)[0])
      : undefined
    const stickerFile = pickedSticker
      ? (place.channel !== 'app' ? (await transports?.prepareSticker?.(pickedSticker.file)) ?? pickedSticker.file : pickedSticker.file)
      : undefined
    const [delivery, pending] = await this.deliveries.prepare(attempt.id, async () => {
      let delivery: Delivery | undefined
      try {
        delivery = this.deliveries.open({
          id: attempt.id, kind: 'contact', key: place.key, recipient: target.id, transport: place.channel,
          to: place.address, parts: [
            ...decision.bubbles.map((bubble) => ({ text: bubble })),
            ...(pickedSticker && stickerFile ? [{ file: stickerFile, kind: 'image' as const, stickerId: pickedSticker.id, label: pickedSticker.description }] : []),
          ],
        })
        const pending = await call('settle', { attempt_id: attempt.id, state: 'pending', ...chosen, ...read, text, outbound: { id: attempt.id, text, bubbles: decision.bubbles } })
        if (pending.state === 'canceled') {
          this.deliveries.mark(delivery.id, { state: 'cancelled', remembered: true, reason: pending.reason })
          if (shareReserved) await cancelShare()
        }
        return [delivery, pending] as const
      } catch (error) {
        if (delivery) this.deliveries.discard(delivery.id)
        if (shareReserved) await cancelShare()
        throw error
      }
    })
    if (pending.state === 'canceled') return { state: 'idle', reason: pending.reason }
    const sent = await this.conversations.queue(place.key, () => this.deliveries.send(delivery.id, () => this.may(delivery)), { propagate: true })
    return { state: sent.state === 'accepted' ? 'complete' : sent.state, reason: sent.reason }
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
        ...decision.bubbles.map((bubble) => ({ text: bubble })),
        ...(pickedSticker && stickerFile ? [{ file: stickerFile, kind: 'image' as const, stickerId: pickedSticker.id, label: pickedSticker.description }] : []),
      ],
    })
    const sent = await this.conversations.queue(place.key, () => this.deliveries.send(delivery.id, () => this.may(delivery)), { propagate: true })
    return { state: sent.state === 'accepted' ? 'complete' : sent.state }
  }

  /** Review one other person’s pending evidence in its origin, with the same bound agendas as the main heartbeat. */
  async othersReview() {
    for (const person of this.directory().people) {
      const key = this.activity(person.id).via
      if (person.id === OWNER || !key) continue
      const scope = { recipient_person_id: person.id, conversation_key: key }
      const due = await this.host.mind.call('review-due', scope)
      if (due.action !== true) continue
      const answer = await this.host.mind.run<Answer>('review', { ...scope, unified_targets: await this.reviewTargets() })
      const changes = answer.state === 'complete' ? answer.result?.calendar_changes : undefined
      if (Array.isArray(changes) && changes.length) {
        const eventId = answer.result?.event_id ?? answer.id ?? `review:${person.id}:${new Date().toISOString()}`
        await this.host.ctx.get('kinCalendar')?.applyChanges(eventId, changes)
          .catch((error: Error) => this.host.log(`contact: others review calendar_changes: ${error.message}`))
      }
      this.status['review:' + person.id] = { ...answer, at: new Date().toISOString() }
      return answer
    }
  }

  private failed(id: string) {
    const failures = this.activity(id).failures
    this.note(id, { failures: { count: (failures?.count ?? 0) + 1, at: new Date().toISOString() } })
  }

  private who(target: Person | Group) {
    return nameOf(target)
  }
}

/** The ready wishes a claim offers her, as a draft reads them. */
function offered(attempt: { desires?: Record<string, unknown>[]; desire?: Record<string, unknown> }) {
  return (attempt.desires ?? [attempt.desire]).filter(Boolean).map((wish) => Object.fromEntries(
    ['id', 'topic', 'content', 'completion', 'strength', 'expires_at', 'exploration_id', 'activity_ref'].flatMap((key) => (wish![key] !== undefined ? [[key, wish![key]]] : [])),
  ))
}
