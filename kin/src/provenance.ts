import { SessionSeq, type SessionId } from '@deepseek-ai/dsh-session'
import { z } from 'zod'
import { BadRequestError, type Host } from './index.js'
import { PROVIDER } from './models.js'
import { textOf } from './turn.js'
import { stripInternalMarkers } from './compaction-text.js'
import { WITHDRAWN } from './sensitive-refs.js'

const memoryId = z.string().regex(/^(?:mem|graph|src)_[A-Za-z0-9_-]+$/)
const key = z.string().trim().min(1)
const exclusion = z.strictObject({ sessionId: key, memoryId, exclude: z.boolean() })
const query = z.object({ sessionId: key, messageId: key, align: z.enum(['none', 'lexical', 'semantic']).default('lexical') })
const file = 'chat-exclusions.json'

export class ChatExclusionStore {
  private sessions: Map<string, string[]>
  constructor(private host: Pick<Host, 'load' | 'save' | 'onForgot'>) {
    this.sessions = new Map(Object.entries(host.load<Record<string, string[]>>(file, {})))
    host.onForgot(ids => {
      const erased = new Set(ids)
      let changed = false
      for (const [session, list] of this.sessions) {
        const kept = list.filter(id => !erased.has(id))
        if (kept.length === list.length) continue
        changed = true
        if (kept.length) this.sessions.set(session, kept)
        else this.sessions.delete(session)
      }
      if (changed) this.save()
    })
  }
  private save() { this.host.save(file, Object.fromEntries(this.sessions)) }
  excludedSourcesOf = (sessionId: string) => this.sessions.get(sessionId)?.slice() ?? []
  update(sessionId: string, id: string, exclude: boolean) {
    const ids = new Set(this.sessions.get(sessionId))
    if (exclude) ids.add(id)
    else ids.delete(id)
    if (ids.size) this.sessions.set(sessionId, [...ids].slice(-200))
    else this.sessions.delete(sessionId)
    this.save()
    return this.excludedSourcesOf(sessionId)
  }
}

export interface ResolvedMemory {
  id: string; record_id?: string; source_id?: string; kind: string; text: string; speaker_person_id?: string
  at?: string; basis?: string; quiet: boolean; memorable: boolean; can_correct: boolean; can_quiet: boolean; can_delete: boolean
}
interface Span {
  start: number; end: number; memoryId: string; confidence: 'high' | 'medium'; method: 'lexical' | 'semantic'
}
type Excerpt = { id: string; text: string }
function terms(text: string) {
  const words = text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []
  const grams = new Set(words.flatMap(word => /^[a-z0-9]/.test(word) ? [word]
    : Array.from({ length: word.length - 1 }, (_, i) => word.slice(i, i + 2))))
  const entities: string[] = text.match(/\d{1,4}(?:[-/.年月:]\d{1,2})+[日号]?|\d+[月日号]|[A-Z][a-zA-Z0-9_-]{2,}|[《「“][^》」”]+[》」”]/g) ?? []
  return { grams, entities }
}
export function lexicalSpans(reply: string, items: Excerpt[]) {
  const spans: Span[] = []
  const memories = items.map(item => ({ ...terms(item.text), id: item.id }))
  for (const clause of reply.matchAll(/[^，。！？、；：,.!?;:\n]+/g)) {
    const value = clause[0].trim()
    if (!value) continue
    const start = clause.index + clause[0].indexOf(value)
    const { grams, entities } = terms(value)
    for (const m of memories) {
      const hits = [...grams].filter(g => m.grams.has(g)).length
      const score = hits / (grams.size + m.grams.size - hits || 1)
      const exact = entities.some(e => m.entities.includes(e))
      if (exact || score >= 0.28) spans.push({ start, end: start + value.length, memoryId: m.id,
        confidence: exact || score >= 0.5 ? 'high' : 'medium', method: 'lexical' })
    }
  }
  return spans
}

const alignment = z.strictObject({ spans: z.array(z.strictObject({ quote: z.string().min(1), memoryId })) })
async function align(host: Host, reply: string, items: Excerpt[], signal: AbortSignal): Promise<Span[]> {
  const source = host.ctx.llm.stream({ provider: PROVIDER, model: 'task', purpose: 'provenance-alignment', maxTokens: 256, signal,
    system: '只把回复中确实源于给定记忆的原文短语对应到记忆编号。仅返回 JSON {"spans":[{"quote":"逐字摘录","memoryId":"编号"}]}。没有就返回空数组。',
    messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify({ reply, items }) }] }] })
  let response = ''
  for await (const chunk of source) {
    if (chunk.type === 'text-delta') response += chunk.text
    if (chunk.type === 'finish' && chunk.reason.kind !== 'stop') throw Error('alignment-incomplete')
  }
  return alignment.parse(JSON.parse(response)).spans.flatMap(({ quote, memoryId }) => {
    const start = reply.indexOf(quote)
    return start < 0 || !items.some(m => m.id === memoryId) ? []
      : [{ start, end: start + quote.length, memoryId, confidence: 'medium', method: 'semantic' }]
  })
}

export function provenance(host: Host, store: ChatExclusionStore, nameOf: (id: string) => string) {
  const { model, sensitiveRefs } = host
  const erased = (id: string) => model.erased.has(id) || sensitiveRefs.isErased([id])
  let cache = new Map<string, Span[]>()
  host.onForgot(() => { cache = new Map() })
  host.route('/api/kin/chat/provenance/exclude', { POST: async request => {
    const parsed = exclusion.safeParse(await host.body(request))
    if (!parsed.success || erased(parsed.data.memoryId)) throw new BadRequestError('会话或记忆编号无效')
    const { sessionId, memoryId, exclude } = parsed.data
    return { ok: true, sessionId, memoryId, excluded: exclude, excludedIds: store.update(sessionId, memoryId, exclude) }
  } })
  host.route('/api/kin/chat/provenance', { GET: async request => {
    const parsed = query.safeParse(Object.fromEntries(new URL(request.url).searchParams))
    if (!parsed.success) throw new BadRequestError('请指定会话、消息和对齐方式')
    const { sessionId, messageId, align: mode } = parsed.data
    const session = host.ctx.get('agents')?.get(sessionId as SessionId)?.session
    const groups: string[][] = []
    let reply = '', found = false
    for (let n = Number(session?.seq) - 1; session && n >= 0; n--) {
      const event = session.eventAt(SessionSeq(n))
      if (!found) {
        if (event?.type === 'assistant/message' && event.data.message.id === messageId) {
          found = true
          if (!erased(messageId)) reply = stripInternalMarkers(textOf(event.data.message))
        }
        continue
      }
      if (event?.type === 'turn/start') break
      const rests = event?.type === 'user/message' && event.data.source.kind === 'kin-context' ? event.data.source.rests
        : event?.type === 'tool/result' ? model.messageLinks.get(event.data.message.source.callId)?.rests : []
      if (rests?.length) groups.push([...rests])
    }
    const direct = new Set(groups.reverse().flat())
    const links = model.messageLinks
    const window = (links.get(messageId)?.rests ?? []).filter(id => !links.get(id)?.owner)
    const candidates = [...new Set([...direct, ...window])].filter(id => memoryId.safeParse(id).success)
    const hidden = new Set(erased(messageId) ? candidates : candidates.filter(erased))
    const ids = candidates.filter(id => !hidden.has(id)).slice(0, 32)
    const resolved = ids.length ? await host.mind.call<{ items: ResolvedMemory[]; redacted_ids: string[] }>('provenance-resolve', { ids })
      : { items: [], redacted_ids: [] }
    for (const id of resolved.redacted_ids) hidden.add(id)
    const excluded = store.excludedSourcesOf(sessionId)
    const items = ids.flatMap(id => {
      const row = resolved.items.find(m => m.id === id)
      if (!row || erased(messageId) || hidden.has(id) || [id, row.record_id, row.source_id].some(k => k && erased(k))) {
        hidden.add(id)
        return []
      }
      const speaker = row.speaker_person_id
      const who = speaker && /^(person|agent):/.test(speaker) ? nameOf(speaker) : ''
      return [{ id, kind: row.kind, tier: direct.has(id) ? 'direct' : 'window',
        text: stripInternalMarkers(row.text).replace(/@kin-ref:[\w-]+/g, WITHDRAWN).slice(0, 320),
        who: who && who !== speaker ? who : row.kind === 'diary' ? '她在日记里写' : '对话中',
        at: row.at ?? null, basis: row.basis ?? null, quiet: row.quiet, memorable: row.memorable,
        excludedInSession: excluded.includes(id), actions: { canCorrect: row.can_correct, canQuiet: row.can_quiet,
          canDelete: row.can_delete, canExcludeInSession: true } }]
    })
    const spans = mode === 'none' ? [] : lexicalSpans(reply, items)
    const missing = items.filter(m => direct.has(m.id) && !spans.some(s => s.memoryId === m.id)).map(({ id, text }) => ({ id, text }))
    let alignmentState = mode === 'none' ? 'none' : 'lexical'
    if (mode === 'semantic' && missing.length && reply && !erased(messageId)) {
      const lru = cache
      const key = JSON.stringify([sessionId, messageId, missing.map(m => m.id)])
      try {
        const extra = lru.get(key) ?? await align(host, reply, missing, request.signal)
        lru.delete(key)
        lru.set(key, extra)
        if (lru.size > 64) lru.delete(lru.keys().next().value!)
        spans.push(...extra)
        alignmentState = 'semantic'
      } catch { host.log('provenance: 语义对齐未完成，保留原文匹配') }
      if (cache !== lru) throw Object.assign(Error('记忆已经更新，请刷新'), { status: 409 })
    }
    return Response.json({ sessionId, messageId, replyTextLength: reply.length, redactedCount: hidden.size,
      items, spans, alignmentState }, { headers: { 'Cache-Control': 'no-store' } })
  } })
}
