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
import { stamp, when } from '../render.js'
import { attachmentPathsOf, spoken, textOf, typed } from '../turn.js'
import { PLATFORMS } from './conversations.js'
import { nameOf, OWNER, type People } from './people.js'

/** How many lines of one conversation she reads by default. */
const LINES = 20
const MAX_LINES = 60
const KEEP = '谁在哪说了什么你心里清楚；要不要告诉眼前的人、说多少由你判断，别人请你别外传的话替对方守着。'
const MEDIA_TAG_RE = /\[(图片|文件|视频|语音)(?:[：:]([^\]]*))?\]\s*(\/[^\n\r]+)/g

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

export async function look(
  host: Host,
  people: People,
  sessionId: string,
  who?: string,
  deliveries: Delivery[] = [],
  query?: string,
  limit?: number,
): Promise<string> {
  const nameIn = (id = OWNER) => nameOf([...people.people, ...people.groups].find((entry) => entry.id === id))
  // Her conversations with someone: the desktop chat and the platform chats, not her own errands (steward's `own`).
  const all = Object.values(host.conversations())
    .filter((conversation) => conversation.channel === 'app' || conversation.address)
  const others = all.filter((conversation) => conversation.sessionId !== sessionId)

  if (!who?.trim()) {
    const settled = await Promise.allSettled(others.map(async (conversation) => {
      const last = lines(host, await sessionOf(host, conversation), conversation, nameIn, 1)[0]
      return `- ${nameIn(conversation.recipient)}（${whereLabel(conversation)}）：${last ? '最近一句在 ' + last.when : '还没说过话'}`
    }))
    const rows = settled.map((result, idx) => (result.status === 'fulfilled'
      ? result.value
      : `- ${nameIn(others[idx]!.recipient)}（${whereLabel(others[idx]!)}）：（对话暂不可读）`))
    return rows.length ? `你的其他对话：\n${rows.join('\n')}\n${KEEP}` : '除了这里，你还没有别的对话。'
  }

  const asked = who.trim()
  const maxLines = Math.min(MAX_LINES, Math.max(1, Number.isFinite(limit) ? Math.trunc(limit!) : LINES))
  const terms = queryTerms(query)
  const found = all.filter((conversation) => (conversation.recipient ?? OWNER) === asked || nameIn(conversation.recipient) === asked)
  if (!found.length) return `没有和「${asked}」的对话。有的是：${[...new Set(others.map((c) => nameIn(c.recipient)))].join('、') || '没有别的'}`
  const displayName = nameIn(found[0]!.recipient)
  const kin = host.ctx.get('kin')
  const settled = await Promise.allSettled(found.map(async (conversation) => {
    const session = await sessionOf(host, conversation)
    const said = lines(host, session, conversation, nameIn, maxLines, terms).reverse()
    const convKey = kin?.scopeOf(conversation.sessionId).conversation_key
    const delivered = convKey
      ? deliveries.filter((d) => d.key === convKey && d.parts.some((part) => 'file' in part))
      : []
    const deliveredPaths = new Set<string>()
    const attachLines: string[] = []
    for (const d of delivered.slice(0, maxLines)) {
      for (const [i, part] of d.parts.entries()) {
        if ('file' in part) {
          deliveredPaths.add(part.file)
          attachLines.push(`- ${stamp(d.at)} ${PART_WORDS[part.kind]} ${part.file}（${deliveryStatus(d, i)}）`)
        }
      }
    }
    const relays = deliveries.filter((d) =>
      d.key !== convKey
      && (d.fromSession === conversation.sessionId || d.id.includes(`:${conversation.sessionId}:`))
      && d.parts.some((part) => 'file' in part))
    for (const d of relays.slice(0, 12)) {
      for (const [i, part] of d.parts.entries()) {
        if ('file' in part) {
          attachLines.push(`- ${stamp(d.at)} 转给${nameIn(d.recipient)}的${PART_WORDS[part.kind]} ${part.file}（${deliveryStatus(d, i)}）`)
        }
      }
    }
    for (const item of inboundAttachments(host, session, terms).slice(0, 15)) {
      attachLines.push(item)
    }
    for (const item of toolAttachments(host, session, deliveredPaths, terms).slice(0, 10)) {
      attachLines.push(item)
    }
    const heading = terms.length
      ? `和${displayName}（${whereLabel(conversation)}）翻到与「${query!.trim()}」有关的最近的话：`
      : `和${displayName}（${whereLabel(conversation)}）最近的话：`
    return `${heading}\n${said.map((line) => `- ${line.when} ${line.text}`).join('\n') || (terms.length ? '（没翻到匹配的话）' : '（还没说过话）')}`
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

function readEventLine(host: Host, session: Session, seq: number, conversation: Conversation, nameIn: (id?: string) => string): { when: string; text: string } | undefined {
  const event = session.eventAt(SessionSeq(seq))
  let said = ''
  if (event?.type === 'assistant/message') {
    const text = textOf(event.data.message)
    said = text && '你：' + text
  } else if (event?.type === 'tool/result' && !event.data.message.isError) {
    const paths = attachmentPathsOf(event.data.message.content, host.ctx.get('attachments')).map((a) => a.path)
    if (paths.length) return { when: when(event.time), text: '工具返回的本机附件：' + paths.join('、') }
  } else if (event?.type === 'user/message') {
    const { source } = event.data
    const text = source.kind === 'user' ? typed(event.data, host.ctx.get('attachments')) : textOf(event.data)
    // What arrives from anyone but the owner in the owner's own chat already names who said it (conversations.ts).
    if (source.kind === 'kin-said') said = '你：' + source.text
    else if (source.kind === 'user' || (source.kind === 'kin-channel' && conversation.recipient === OWNER)) said = text && `${nameIn(OWNER)}：${text}`
    else if (source.kind === 'kin-channel') said = text
  }
  return said ? { when: when(event!.time), text: clip(said).replaceAll('\n', '\n  ') } : undefined
}

/** The matching or newest `limit` things said in a session, returned newest-first so callers `.reverse()` chronologically. */
function lines(host: Host, session: Session, conversation: Conversation, nameIn: (id?: string) => string, limit: number, terms: string[] = []) {
  const found: { when: string; text: string }[] = []
  if (!terms.length) {
    for (let seq = Number(session.seq) - 1; seq >= 0 && found.length < limit; seq--) {
      const entry = readEventLine(host, session, seq, conversation, nameIn)
      if (entry) found.push(entry)
    }
    return found
  }
  const all: { when: string; text: string }[] = []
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

function inboundAttachments(host: Host, session: Session, terms: string[]): string[] {
  const store = host.ctx.get('attachments')
  const userMsgs: { time: number; plain: string; items: { kind: string; path: string }[] }[] = []
  for (let seq = 0; seq < Number(session.seq); seq++) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type !== 'user/message' || !spoken(event.data)) continue
    const text = textOf(event.data)
    const found: { kind: string; path: string }[] = []
    for (const match of text.matchAll(MEDIA_TAG_RE)) {
      found.push({ kind: match[1]!, path: match[3]!.trim() })
    }
    for (const att of attachmentPathsOf(event.data.content, store)) {
      if (!found.some((x) => x.path === att.path)) found.push({ kind: att.kind === 'image' ? '图片' : '文件', path: att.path })
    }
    userMsgs.push({ time: event.time, plain: cleanCaption(text), items: found })
  }
  const rows: { line: string; searchable: string }[] = []
  const seen = new Set<string>()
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
      if (seen.has(item.path)) continue
      seen.add(item.path)
      const line = `- ${stamp(msg.time)} 收到${item.kind} ${item.path}${caption ? '（备注：' + caption + '）' : ''}`
      rows.push({ line, searchable: `${line} ${msg.plain} ${caption}`.toLowerCase() })
    }
  }
  if (!terms.length) return rows.map((r) => r.line)
  const matched = rows.filter((r) => terms.some((t) => r.searchable.includes(t)))
  return (matched.length ? matched : rows).map((r) => r.line)
}

function toolAttachments(host: Host, session: Session, deliveredPaths: Set<string>, terms: string[]): string[] {
  const store = host.ctx.get('attachments')
  const rows: { line: string; searchable: string }[] = []
  const seen = new Set<string>(deliveredPaths)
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
      if (seen.has(att.path)) continue
      seen.add(att.path)
      const line = `- ${stamp(event.time)} 生成附件 ${att.path}`
      rows.push({ line, searchable: `${line} ${note}`.toLowerCase() })
    }
  }
  rows.reverse()
  if (!terms.length) return rows.map((r) => r.line)
  const matched = rows.filter((r) => terms.some((t) => r.searchable.includes(t)))
  return (matched.length ? matched : rows).map((r) => r.line)
}

const clip = (text: string) => {
  const line = text.replace(/\n\s*\n/g, '\n')
  return line.length > 300 ? line.slice(0, 300) + '…' : line
}
