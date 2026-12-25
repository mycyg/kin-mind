/**
 * Her other conversations, as she looks at them from the one she is in: who each is with, where, and when last
 * active; or the latest of what was said in one, who said it and when, her own lines as hers. Read from the
 * conversations' DSH sessions. Looking is open to her in every conversation; what she passes on, and to whom,
 * is hers to judge (the owner's word, 2026-11-05), so the answer says so and nothing here decides it.
 */
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import type { Conversation, Host } from '../index.js'
import type { Delivery } from './deliveries.js'
import { PART_WORDS } from './deliveries.js'
import { relativeTime, stamp, when } from '../render.js'
import { attachmentPathsOf, spoken, textOf, typed } from '../turn.js'
import { PLATFORMS } from './conversations.js'
import {
  compactDialogueLines,
  isEphemeralAttachment,
  selectAllAttachments,
  selectDefaultAttachments,
  type AttachmentRecord,
  type DatedDialogueLine,
} from './look-compact.js'
import { nameOf, OWNER, type People } from './people.js'

/** How many lines of one conversation she reads by default. */
const LINES = 20
const MAX_LINES = 60
const DEFAULT_RECENT_ATTACHMENTS = 3
const DEFAULT_KEEP_RECENT_INLINE_PATHS = 4
const DEFAULT_ATTACHMENTS_LIMIT = 30
const KEEP = '谁在哪说了什么你心里清楚；要不要告诉眼前的人、说多少由你判断，别人请你别外传的话替对方守着。'
const MEDIA_TAG_RE = /\[(图片|文件|视频|语音)(?:[：:]([^\]]*))?\]\s*(\/[^\n\r]+)/g
const TOOL_ATTACH_PREFIX = '工具返回的本机附件：'

function whereLabel(conversation: Pick<Conversation, 'channel' | 'address'>) {
  return conversation.channel === 'app'
    ? '桌面聊天' : `${PLATFORMS[conversation.channel] ?? conversation.channel}${conversation.address?.kind === 'group' ? '群' : '私聊'}`
}

function deliveryStatus(d: Delivery, index: number): string {
  return d.sent[index]?.state === 'accepted'
    ? (d.sent[index]?.preview ? '平台已接收缩小的预览' : '平台已接收')
    : d.state === 'cancelled' ? '发送失败'
    : d.state === 'needs-review' ? '部分送达需核对'
    : d.state === 'pending' && d.reason ? `等待重试：${d.reason}` : '未确认送达'
}

function queryTerms(query?: string): string[] {
  return (query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)
}

function mediaTagKind(tag: string): AttachmentRecord['kind'] {
  if (tag === '图片') return 'image'
  if (tag === '视频') return 'video'
  if (tag === '语音') return 'voice'
  return 'file'
}

function baseName(path: string): string {
  const segments = path.split('/').filter(Boolean)
  return segments[segments.length - 1] ?? path
}

function datedLineOf(entry: { time: number; text: string }, now: number): DatedDialogueLine {
  const fullStamp = stamp(entry.time)
  const dateKey = fullStamp.slice(0, 10)
  const timeLabel = fullStamp.slice(-5)
  const ago = relativeTime(entry.time, now)
  const relativeSuffix = ago.includes('月') ? '' : `（${ago}）`
  return { dateKey, timeLabel, fullStamp, relativeSuffix, text: entry.text }
}

export async function look(
  host: Host,
  people: People,
  sessionId: string,
  who?: string,
  deliveries: Delivery[] = [],
  query?: string,
  limit?: number,
  attachments = false,
): Promise<string> {
  const nameIn = (id = OWNER) => nameOf([...people.people, ...people.groups].find((entry) => entry.id === id))
  // Her conversations with someone: the desktop chat and the platform chats, not her own errands (steward's `own`).
  const all = Object.values(host.conversations())
    .filter((conversation) => conversation.channel === 'app' || conversation.address)
  const others = all.filter((conversation) => conversation.sessionId !== sessionId)
  const terms = queryTerms(query)
  const kin = host.ctx.get('kin')

  // Dedicated attachment-only lookup mode: returns full verified absolute paths without chat dialogue noise.
  // Supports optional `who` (omit `who` to search across all conversations).
  if (attachments) {
    const asked = who?.trim()
    let targets = all
    let displayName = ''
    if (asked) {
      targets = all.filter((conversation) => (conversation.recipient ?? OWNER) === asked || nameIn(conversation.recipient) === asked)
      if (!targets.length) return `没有和「${asked}」的对话。有的是：${[...new Set(others.map((c) => nameIn(c.recipient)))].join('、') || '没有别的'}`
      displayName = nameIn(targets[0]!.recipient)
    }
    const settled = await Promise.allSettled(targets.map(async (conversation) => {
      const prefix = !asked
        ? `【${nameIn(conversation.recipient)}·${whereLabel(conversation)}】`
        : targets.length > 1 ? `【${whereLabel(conversation)}】` : ''
      let session: Session | undefined
      try { session = await sessionOf(host, conversation) } catch { /* still collect delivery records */ }
      return collectAttachments(host, conversation, session, deliveries, kin, nameIn, prefix)
    }))
    const records: AttachmentRecord[] = []
    for (const result of settled) {
      if (result.status === 'fulfilled') records.push(...result.value)
    }
    const effectiveLimit = Number.isFinite(limit) ? Math.trunc(limit!) : DEFAULT_ATTACHMENTS_LIMIT
    const { kept, omittedCount } = selectAllAttachments(records, terms, effectiveLimit)
    const heading = asked
      ? (terms.length ? `和${displayName}经手的与「${query!.trim()}」有关的附件（完整本机路径）：` : `和${displayName}经手的附件（完整本机路径）：`)
      : (terms.length ? `所有对话中与「${query!.trim()}」有关的附件（完整本机路径）：` : '所有对话最近经手的附件（完整本机路径）：')
    const rows = kept.map((item) => `- ${item.line}`)
    if (omittedCount > 0) {
      rows.push(`…（另有 ${omittedCount} 条较早附件未列出，可传 query 关键词或加大 limit 至多 60 查看）`)
    }
    return `${heading}\n${rows.join('\n') || (terms.length ? '（没找到匹配的附件）' : '（暂无附件记录）')}\n${KEEP}`
  }

  if (!who?.trim()) {
    const settled = await Promise.allSettled(others.map(async (conversation) => {
      const last = lines(host, await sessionOf(host, conversation), conversation, nameIn, 1)[0]
      return `- ${nameIn(conversation.recipient)}（${whereLabel(conversation)}）：${last ? '最近一句在 ' + when(last.time) : '还没说过话'}`
    }))
    const rows = settled.map((result, idx) => (result.status === 'fulfilled'
      ? result.value
      : `- ${nameIn(others[idx]!.recipient)}（${whereLabel(others[idx]!)}）：（对话暂不可读）`))
    return rows.length ? `你的其他对话：\n${rows.join('\n')}\n${KEEP}` : '除了这里，你还没有别的对话。'
  }

  const asked = who.trim()
  const maxLines = Math.min(MAX_LINES, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit!) : LINES))
  const found = all.filter((conversation) => (conversation.recipient ?? OWNER) === asked || nameIn(conversation.recipient) === asked)
  if (!found.length) return `没有和「${asked}」的对话。有的是：${[...new Set(others.map((c) => nameIn(c.recipient)))].join('、') || '没有别的'}`
  const displayName = nameIn(found[0]!.recipient)
  const now = Date.now()
  const settled = await Promise.allSettled(found.map(async (conversation) => {
    const session = await sessionOf(host, conversation)
    const rawSaid = lines(host, session, conversation, nameIn, maxLines, terms).reverse()
    const foldOlder = !terms.length
    const recentStart = Math.max(0, rawSaid.length - DEFAULT_KEEP_RECENT_INLINE_PATHS)
    const dated = rawSaid.map((entry, idx) => {
      if (foldOlder && idx < recentStart && entry.toolPaths?.length) {
        return datedLineOf({ time: entry.time, text: TOOL_ATTACH_PREFIX + entry.toolPaths.map(baseName).join('、') }, now)
      }
      return datedLineOf(entry, now)
    })
    const { lines: compactLines, shownPaths } = compactDialogueLines(dated, {
      keepRecentPaths: DEFAULT_KEEP_RECENT_INLINE_PATHS,
      foldOlderPaths: foldOlder,
      mediaTagRe: MEDIA_TAG_RE,
      formatFoldedTag: (tag, label, fileName) => `[${tag}：${label?.trim() || fileName}]`,
    })
    // Record tool-returned paths shown verbatim on recent lines so they are not duplicated in the attachment section.
    for (let idx = foldOlder ? recentStart : 0; idx < rawSaid.length; idx++) {
      for (const path of rawSaid[idx]?.toolPaths ?? []) shownPaths.add(path)
    }

    const records = collectAttachments(host, conversation, session, deliveries, kin, nameIn, '')
    const attachLines: string[] = []
    if (terms.length) {
      const abnormal = selectDefaultAttachments(records, new Set(), 0).kept
      const matched = selectAllAttachments(records, terms, DEFAULT_ATTACHMENTS_LIMIT)
      const combined = [...abnormal, ...matched.kept.filter((item) => !abnormal.some((a) => a.path === item.path))]
      if (combined.length) {
        for (const item of combined) attachLines.push(`- ${item.line}`)
        if (matched.omittedCount > 0) {
          attachLines.push(`…（另有 ${matched.omittedCount} 条匹配附件未列出，传 attachments: true 可完整查看）`)
        }
      } else {
        const fallback = selectDefaultAttachments(records, shownPaths, DEFAULT_RECENT_ATTACHMENTS)
        for (const item of fallback.kept) attachLines.push(`- ${item.line}`)
        if (fallback.omittedCount > 0) {
          attachLines.push(`…（另有 ${fallback.omittedCount} 条较早附件未列出，传 attachments: true 或 query: "关键词" 可查完整本机路径）`)
        }
      }
    } else {
      const selected = selectDefaultAttachments(records, shownPaths, DEFAULT_RECENT_ATTACHMENTS)
      for (const item of selected.kept) attachLines.push(`- ${item.line}`)
      if (selected.omittedCount > 0) {
        attachLines.push(`…（另有 ${selected.omittedCount} 条较早附件未列出，传 attachments: true 或 query: "关键词" 可查完整本机路径）`)
      }
    }

    const heading = terms.length
      ? `和${displayName}（${whereLabel(conversation)}）翻到与「${query!.trim()}」有关的最近的话：`
      : `和${displayName}（${whereLabel(conversation)}）最近的话：`
    return `${heading}\n${compactLines.map((line) => `- ${line.when} ${line.text}`).join('\n') || (terms.length ? '（没翻到匹配的话）' : '（还没说过话）')}`
      + (attachLines.length ? '\n经手的附件：\n' + attachLines.join('\n') : '')
  }))
  const parts = settled.map((result, idx) => (result.status === 'fulfilled'
    ? result.value
    : `和${displayName}（${whereLabel(found[idx]!)}）：（对话暂不可读）`))
  return `${parts.join('\n\n')}\n${KEEP}`
}

async function sessionOf(host: Host, conversation: Conversation): Promise<Session> {
  const resolved = await host.ctx.get('sessionController')!.resolveAgent(conversation.sessionId as never)
  if ('error' in resolved) throw new Error('that conversation is not open: ' + JSON.stringify(resolved.error))
  return resolved.agent.session
}

function readEventLine(
  host: Host,
  session: Session,
  seq: number,
  conversation: Conversation,
  nameIn: (id?: string) => string,
): { time: number; text: string; toolPaths?: string[] } | undefined {
  const event = session.eventAt(SessionSeq(seq))
  let said = ''
  if (event?.type === 'assistant/message') {
    const text = textOf(event.data.message)
    said = text && '你：' + text
  } else if (event?.type === 'tool/result' && !event.data.message.isError) {
    const paths = attachmentPathsOf(event.data.message.content, host.ctx.get('attachments')).map((a) => a.path)
    if (paths.length) return { time: event.time, text: TOOL_ATTACH_PREFIX + paths.join('、'), toolPaths: paths }
  } else if (event?.type === 'user/message') {
    const { source } = event.data
    const text = source.kind === 'user' ? typed(event.data, host.ctx.get('attachments')) : textOf(event.data)
    // What arrives from anyone but the owner in the owner's own chat already names who said it (conversations.ts).
    if (source.kind === 'kin-said') said = '你：' + source.text
    else if (source.kind === 'user' || (source.kind === 'kin-channel' && conversation.recipient === OWNER)) said = text && `${nameIn(OWNER)}：${text}`
    else if (source.kind === 'kin-channel') said = text
  }
  return said ? { time: event!.time, text: clip(said).replaceAll('\n', '\n  ') } : undefined
}

/** The matching or newest `limit` things said in a session, returned newest-first so callers `.reverse()` chronologically. */
function lines(host: Host, session: Session, conversation: Conversation, nameIn: (id?: string) => string, limit: number, terms: string[] = []) {
  const found: { time: number; text: string; toolPaths?: string[] }[] = []
  if (!terms.length) {
    for (let seq = Number(session.seq) - 1; seq >= 0 && found.length < limit; seq--) {
      const entry = readEventLine(host, session, seq, conversation, nameIn)
      if (entry) found.push(entry)
    }
    return found
  }
  const all: { time: number; text: string; toolPaths?: string[] }[] = []
  for (let seq = 0; seq < Number(session.seq); seq++) {
    const entry = readEventLine(host, session, seq, conversation, nameIn)
    if (entry) all.push(entry)
  }
  const keep = new Set<number>()
  for (let i = 0; i < all.length; i++) {
    const lower = all[i]!.text.toLowerCase()
    if (terms.some((t) => lower.includes(t))) {
      for (const n of [i - 1, i, i + 1]) if (n >= 0 && n < all.length) keep.add(n)
    }
  }
  return [...keep].sort((a, b) => b - a).slice(0, limit).map((i) => all[i]!)
}

function cleanCaption(text: string): string {
  return text
    .replace(MEDIA_TAG_RE, '')
    .split('\n')
    .map((line) => line.replace(/^[^@\s：:/]{1,24}：\s*/, '').trim())
    .filter((line) => line && line !== '（群里之前的话）')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function collectAttachments(
  host: Host,
  conversation: Conversation,
  session: Session | undefined,
  deliveries: Delivery[],
  kin: ReturnType<Host['ctx']['get']>,
  nameIn: (id?: string) => string,
  prefix: string,
): AttachmentRecord[] {
  const records: AttachmentRecord[] = []
  const convKey = (kin as { scopeOf?: (id: string) => { conversation_key?: string } } | undefined)?.scopeOf?.(conversation.sessionId)?.conversation_key

  if (convKey) {
    for (const d of deliveries) {
      if (d.key !== convKey) continue
      const ts = Date.parse(d.at) || 0
      for (const [i, part] of d.parts.entries()) {
        if (!('file' in part)) continue
        const abnormal = d.sent[i]?.state !== 'accepted'
        const ephemeral = isEphemeralAttachment({ kind: part.kind, stickerId: part.stickerId, abnormal })
        const line = `${stamp(d.at)} ${prefix}${PART_WORDS[part.kind]} ${part.file}（${deliveryStatus(d, i)}）`
        records.push({
          path: part.file,
          kind: part.kind,
          timestampMs: ts,
          line,
          searchable: `${line} ${part.label ?? ''}`.toLowerCase(),
          abnormal,
          ephemeral,
        })
      }
    }
  }

  for (const d of deliveries) {
    if (d.key === convKey) continue
    if (d.fromSession !== conversation.sessionId && !d.id.includes(`:${conversation.sessionId}:`)) continue
    const ts = Date.parse(d.at) || 0
    for (const [i, part] of d.parts.entries()) {
      if (!('file' in part)) continue
      const abnormal = d.sent[i]?.state !== 'accepted'
      const ephemeral = isEphemeralAttachment({ kind: part.kind, stickerId: part.stickerId, abnormal })
      const line = `${stamp(d.at)} ${prefix}转给${nameIn(d.recipient)}的${PART_WORDS[part.kind]} ${part.file}（${deliveryStatus(d, i)}）`
      records.push({
        path: part.file,
        kind: part.kind,
        timestampMs: ts,
        line,
        searchable: `${line} ${part.label ?? ''}`.toLowerCase(),
        abnormal,
        ephemeral,
      })
    }
  }

  if (session) {
    records.push(...inboundAttachmentRecords(host, session, prefix))
    records.push(...toolAttachmentRecords(host, session, prefix))
  }
  return records
}

function inboundAttachmentRecords(host: Host, session: Session, prefix: string): AttachmentRecord[] {
  const store = host.ctx.get('attachments')
  const userMsgs: { time: number; plain: string; items: { tag: string; kind: AttachmentRecord['kind']; path: string; label?: string }[] }[] = []
  for (let seq = 0; seq < Number(session.seq); seq++) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type !== 'user/message' || !spoken(event.data)) continue
    const text = textOf(event.data)
    const found: { tag: string; kind: AttachmentRecord['kind']; path: string; label?: string }[] = []
    for (const match of text.matchAll(MEDIA_TAG_RE)) {
      const tag = match[1]!
      const label = match[2]?.trim() || undefined
      found.push({ tag, kind: mediaTagKind(tag), path: match[3]!.trim(), label })
    }
    for (const att of attachmentPathsOf(event.data.content, store)) {
      if (!found.some((x) => x.path === att.path)) {
        found.push({ tag: att.kind === 'image' ? '图片' : '文件', kind: att.kind, path: att.path, label: att.name?.trim() || undefined })
      }
    }
    userMsgs.push({ time: event.time, plain: cleanCaption(text), items: found })
  }
  const rows: AttachmentRecord[] = []
  for (let i = userMsgs.length - 1; i >= 0; i--) {
    const msg = userMsgs[i]!
    if (!msg.items.length) continue
    let caption = msg.plain.slice(0, 40)
    if (!caption) {
      const next = userMsgs[i + 1]
      const prev = userMsgs[i - 1]
      if (next?.plain && Math.abs(next.time - msg.time) <= 180_000) caption = next.plain.slice(0, 40)
      else if (prev?.plain && Math.abs(msg.time - prev.time) <= 60_000) caption = prev.plain.slice(0, 40)
    }
    for (const item of msg.items) {
      const named = item.label ? `「${item.label}」` : ''
      const line = `${stamp(msg.time)} ${prefix}收到${item.tag}${named} ${item.path}${caption ? '（备注：' + caption + '）' : ''}`
      rows.push({
        path: item.path,
        kind: item.kind,
        timestampMs: msg.time,
        line,
        searchable: `${line} ${item.label ?? ''} ${msg.plain} ${caption}`.toLowerCase(),
        ephemeral: isEphemeralAttachment({ kind: item.kind }),
      })
    }
  }
  return rows
}

function toolAttachmentRecords(host: Host, session: Session, prefix: string): AttachmentRecord[] {
  const store = host.ctx.get('attachments')
  const rows: AttachmentRecord[] = []
  let lastCaption = ''
  let lastCaptionAt = 0
  for (let seq = 0; seq < Number(session.seq); seq++) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'user/message' && spoken(event.data)) {
      const plain = cleanCaption(textOf(event.data))
      if (plain) {
        lastCaption = plain
        lastCaptionAt = event.time
      }
      continue
    }
    if (event?.type !== 'tool/result' || event.data.message.isError) continue
    const note = lastCaption && Math.abs(event.time - lastCaptionAt) <= 300_000 ? lastCaption.slice(0, 40) : ''
    for (const att of attachmentPathsOf(event.data.message.content, store)) {
      const line = `${stamp(event.time)} ${prefix}生成附件 ${att.path}`
      rows.push({
        path: att.path,
        kind: att.kind,
        timestampMs: event.time,
        line,
        searchable: `${line} ${note}`.toLowerCase(),
        ephemeral: false,
      })
    }
  }
  rows.reverse()
  return rows
}

const clip = (text: string) => {
  const line = text.replace(/\n\s*\n/g, '\n')
  return line.length > 300 ? line.slice(0, 300) + '…' : line
}
