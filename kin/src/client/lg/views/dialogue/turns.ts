/* The session log, turned into what stands on the page: who said what, what she did in between, and where a day begins. */
import { answerText } from '../../../../model-output.js'
import { stripInternalMarkers } from '../../../../compaction-text.js'
import type { PendingSubmission, SessionEventLikeEntry } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment/types'
import type { OpinionSelection } from '../../../../steward/swarm-contracts.js'

export interface Shot {
  readonly url?: string | undefined
  readonly stored?: ImageAttachmentRef | undefined
  readonly width?: number | undefined
  readonly height?: number | undefined
}
export interface SentFile { readonly name: string; readonly bytes: number }
export interface Media { readonly kind: 'image' | 'voice'; readonly file: string }

interface Said {
  readonly sessionId?: string
  readonly rpcId?: string
  readonly turn?: number
  readonly step?: number
  readonly attemptId?: string
  readonly blockIndex?: number
  readonly memory?: { kept?: boolean; quiet?: boolean; forgotten?: boolean }
  readonly key: string
  readonly at: number
  readonly text: string
  readonly messageId?: string | undefined
  /** Said off the record: it is on the page and nowhere else. */
  readonly whisper?: boolean | undefined
}
export interface Mine extends Said {
  readonly seq?: number
  readonly kind: 'me'
  readonly pictures: readonly Shot[]
  readonly files: readonly SentFile[]
  /** 微信, 飞书 …, if it was said there. */
  readonly via?: string | undefined
  readonly sending?: boolean | undefined
  /** It did not get through; the words say what happened, where there is more to say than that. */
  readonly lost?: { readonly why?: string | undefined } | undefined
}
export interface Hers extends Said {
  readonly kind: 'kin'
  readonly seq: number
  /** Where this part begins in the whole reply; the backend counts from there. */
  readonly offset: number
  readonly live?: boolean | undefined
  /** She was stopped in the middle of it. */
  readonly cut?: boolean | undefined
  readonly selection?: OpinionSelection | undefined
  readonly media?: Media | undefined
  readonly sensitive?: boolean | undefined
  readonly resolving?: boolean | undefined
}
export interface Act { id?: string; isError?: boolean; resultText?: string; durationMs?: number; readonly kind: 'act'; readonly key: string; readonly at: number; readonly name: string; readonly arguments: string }
export type Item = Mine | Hers | Act

export interface Did { readonly kind: 'did'; readonly key: string; readonly at: number; readonly acts: readonly Act[] }
export interface Day { readonly kind: 'day'; readonly key: string; readonly at: number }
/** What is left of a whisper: that there was one. */
export interface Cleared { readonly kind: 'cleared'; readonly key: string; readonly at: number; readonly minutes: number }
export type Row = Mine | Hers | Did | Day | Cleared

/** Something of yours on its way. It stands on the page under one key until the log has it, or until it is lost. */
export interface Outgoing {
  readonly id: string
  readonly landed?: boolean | undefined
  readonly at: number
  readonly text: string
  readonly pictures: readonly Shot[]
  readonly files: readonly SentFile[]
  readonly lost?: Mine['lost']
}

const CHANNELS: Readonly<Record<string, string>> = { wechat: '微信', feishu: '飞书', group: '群里' }
/** 微信, 飞书, 群里; anything else is only 别处. */
export const channelName = (channel: string): string => CHANNELS[channel.split(':')[0] ?? ''] ?? '别处'

const REF = '@kin-ref:'
/** The start of a reference that has not arrived whole yet would flash as letters nobody can read. */
function withoutHalfReference(text: string): string {
  const start = text.lastIndexOf('@')
  if (start < 0) return text
  const tail = text.slice(start)
  return REF.startsWith(tail) || /^@kin-ref:[A-Za-z0-9_-]{1,31}$/.test(tail) ? text.slice(0, start) : text
}

export function itemsOf(entries: readonly SessionEventLikeEntry[], pending: readonly PendingSubmission[], outgoing: readonly Outgoing[], sessionId: string | undefined, running: boolean): Item[] {
  const items: Item[] = []
  const calls = new Map<string, Act>()
  const live = new Map<string, number>()
  const settled = new Set<string>()
  const sent = new Map(outgoing.map((one) => [one.id, one]))
  const keys = new Set<string>()
  const only = (key: string, otherwise: string): string => {
    const free = keys.has(key) ? otherwise : key
    keys.add(free)
    return free
  }
  // The live lines of a reply stay in the log until its step has ended; once it is on record, that is the one to show.
  const committed = new Set(entries.flatMap(({ event }) => (event.type === 'assistant/message' ? [`${event.data.turn}:${event.data.step}`] : [])))
  for (const entry of entries) {
    const at = new Date(entry.event.time).getTime()
    if (entry.type === 'transient') {
      const { attemptId, turn, step, chunk } = entry.event.data
      if (chunk.type !== 'text-delta' || committed.has(`${turn}:${step}`)) continue
      const known = live.get(attemptId)
      const before = known === undefined ? undefined : items[known]
      if (known !== undefined && before?.kind === 'kin') items[known] = { ...before, text: before.text + chunk.text }
      else {
        live.set(attemptId, items.length)
        items.push({ kind: 'kin', key: only(`say:${turn}:${step}:0`, 'live:' + attemptId), sessionId, turn, step, attemptId, seq: -1, offset: 0, at, text: chunk.text, live: running, cut: !running })
      }
      continue
    }
    const { event } = entry
    if (event.type === 'tool/result') {
      const { message, turn } = event.data
      const call = calls.get(turn + ':' + (message.source?.callId ?? message.toolCallId))
      if (call && call.resultText == null) {
        call.isError = message.isError
        call.durationMs = at - call.at
        call.resultText = stripInternalMarkers(answerText(message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')))
      }
      continue
    }
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue
    const state = event.data as { memory?: Said['memory']; withdrawn?: boolean; retracted?: boolean }
    const memory = state.memory
    if (event.type === 'user/message') {
      const { content, id } = event.data
      const source = event.data.source as { kind: string; rpcId?: string; channel?: string; text?: string; media?: Media; withdrawn?: boolean; speaker?: string }
      if (source.withdrawn || state.withdrawn || state.retracted || memory?.forgotten) {
        if (source.rpcId) settled.add(source.rpcId)
        continue
      }
      // what she sent by herself, her stickers and her voice: it arrives here as well, and it is hers
      if (source.kind === 'kin-said' && source.text) {
        items.push({
          kind: 'kin', sessionId, memory, key: 'e' + event.seq, seq: event.seq, offset: 0, at, text: source.text, messageId: id, media: source.media,
          selection: sessionId && id && !source.media ? { sessionId, seq: event.seq, messageId: id, kind: 'kin-said' } : undefined,
        })
      }
      if (source.kind !== 'user' && source.kind !== 'kin-channel') continue
      const text = content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n').trim()
      const own = source.rpcId ? sent.get(source.rpcId) : undefined
      const pictures = own?.pictures.length ? own.pictures : content.flatMap((block): Shot[] => (block.type === 'image' ? [{ stored: block.attachment, width: block.attachment.width, height: block.attachment.height }] : []))
      const files = own?.files.length ? own.files : content.flatMap((block) => (block.type === 'file' ? [block.attachment] : []))
      if (!text && pictures.length === 0 && files.length === 0) continue
      if (source.rpcId) settled.add(source.rpcId)
      items.push({
        kind: 'me', sessionId, seq: event.seq, rpcId: source.rpcId, memory, key: only(source.rpcId ? 'r' + source.rpcId : 'e' + event.seq, 'e' + event.seq), at, text, messageId: id, pictures, files,
        via: source.channel ? [channelName(source.channel), source.speaker].filter(Boolean).join(' · ') : undefined,
      })
      continue
    }
    if (state.withdrawn || state.retracted || memory?.forgotten) continue
    // the places the backend marks count through all parts of the reply, joined by a line break
    let reply = ''
    let part = 0
    const { turn, step, message, interrupted } = event.data
    message.content.forEach((block, index) => {
      if (block.type === 'tool-call') {
        const call: Act = { kind: 'act', key: `e${event.seq}:${index}`, at, id: block.id, name: block.name, arguments: block.arguments }
        if (block.id) calls.set(turn + ':' + block.id, call)
        items.push(call)
        return
      }
      if (block.type !== 'text') return
      const whole = stripInternalMarkers(answerText(block.text))
      reply = (reply + '\n' + whole).trimStart()
      const text = whole.trim()
      if (!text) return
      items.push({
        kind: 'kin', key: only(`say:${turn}:${step}:${part++}`, `e${event.seq}:${index}`), sessionId, memory, turn, step, blockIndex: index, seq: event.seq, at, text, messageId: message.id,
        offset: reply.trimEnd().length - text.length, cut: interrupted,
        selection: sessionId && message.id && !interrupted ? { sessionId, seq: event.seq, messageId: message.id, kind: 'assistant', blockIndex: index } : undefined,
      })
    })
  }
  for (const [, index] of live) {
    const item = items[index]
    if (item?.kind === 'kin') items[index] = { ...item, text: withoutHalfReference(answerText(item.text)) }
  }
  const echoes = pending.filter(({ requestId }) => !sent.has(requestId)).map((echo): Outgoing => ({
    id: echo.requestId, at: echo.time, text: echo.text,
    pictures: echo.attachments.flatMap((it) => (it.type === 'image' ? [{ url: it.value.previewUrl, width: it.value.width, height: it.value.height }] : [])),
    files: echo.attachments.flatMap((it) => (it.type === 'file' ? [it.value] : [])),
  }))
  for (const { id, lost, landed, ...said } of [...echoes, ...outgoing]) {
    if (!landed && !settled.has(id)) items.push({ kind: 'me', key: 'r' + id, ...said, lost, sending: !lost })
  }
  return items
}

/**
 * From the moment she begins to think until her words are on record it is one and the same turn on the page:
 * nothing is taken away and put back when the first word comes, or when the log replaces what was live.
 */
export class Answers {
  private readonly names = new Map<string, string>()
  private readonly known = new Set<string>()
  private next: string | null = null
  private count = 0

  /** Gives her turns their names and, while she has not said anything yet, adds the one she is thinking in. */
  name(items: readonly Item[], thinking: boolean): Item[] {
    const last = items.at(-1)
    if (this.next !== null && last?.kind === 'kin' && !this.known.has(last.key)) {
      this.names.set(last.key, this.next)
      this.next = null
    }
    const named = items.map((item): Item => {
      if (item.kind !== 'kin') return item
      this.known.add(item.key)
      const name = this.names.get(item.key)
      return name === undefined ? item : { ...item, key: name }
    })
    if (!thinking) {
      this.next = null
      return named
    }
    if (last?.kind === 'kin' && last.live) return named
    this.next ??= `now:${++this.count}`
    return [...named, { kind: 'kin', key: this.next, seq: -1, offset: 0, at: last?.at ?? Date.now(), text: '', live: true }]
  }
}

const midnight = (at: number): number => new Date(at).setHours(0, 0, 0, 0)

/** Puts what she did in a row into one line, a mark where a day begins, and what is left of whispers where they were. */
export function rowsOf(items: readonly Item[], cleared: readonly Cleared[]): Row[] {
  const rows: Row[] = []
  const left = [...cleared]
  let day = 0
  const begin = (at: number, key: string): void => {
    while (left[0] && left[0].at <= at) rows.push(left.shift() as Cleared)
    if (midnight(at) === day) return
    day = midnight(at)
    rows.push({ kind: 'day', key: 'day:' + key, at })
  }
  for (const item of items) {
    const last = rows.at(-1)
    if (item.kind === 'act' && last?.kind === 'did' && midnight(item.at) === day) {
      rows[rows.length - 1] = { ...last, acts: [...last.acts, item] }
      continue
    }
    begin(item.at, item.key)
    rows.push(item.kind === 'act' ? { kind: 'did', key: 'did:' + item.key, at: item.at, acts: [item] } : item)
  }
  return [...rows, ...left]
}

const same = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const [left, right] = [Object.entries(a), Object.entries(b)]
  return left.length === right.length && left.every(([key, value]) => same(value, (b as Record<string, unknown>)[key]))
}
/** Hands back the row of before where nothing about it is new, so that a word arriving at the end renders one turn and not all of them. */
export function steady(rows: readonly Row[], before: readonly Row[]): readonly Row[] {
  const old = new Map(before.map((row) => [row.key, row]))
  const next = rows.map((row) => {
    const was = old.get(row.key)
    return was && same(was, row) ? was : row
  })
  return next.length === before.length && next.every((row, index) => row === before[index]) ? before : next
}
