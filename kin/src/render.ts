/** Turn Core's `memory-context` answer into a short block the model reads like a note to itself. */
import { cleanShareableUrl } from './contact/links.js'
import { capRenderedMemoryText, filterOmittedRecallIds, isNoiseMemoryText } from './recall-clean.js'

export interface Dimension {
  label: string
  baseline: number
}

/** One source a memory rests on, as Core's facts give it: when it was said, by whom, in whose conversation. */
interface Source {
  source_id?: string
  source_at?: string
  speaker_person_id?: string
  recipient_person_id?: string
}

interface Facts {
  basis?: string
  kind?: string
  created_at?: string
  valid_from?: string
  occurred_at?: string
  /** `imagined` for a dream: never something that happened. */
  content_class?: string
  artifact_paths?: string[]
  path?: string
  sources?: Source[]
  truncated?: boolean
}

/**
 * One JSON line of Core's context: a memory record, an event's digest, a graph entity, a compressed summary of
 * several, or something of her standing state (her habits with the owner, her traits, the owner's corrections).
 */
interface ContextItem {
  id?: string
  revision?: string | number
  basis?: string
  text?: string
  facts?: Facts
  summary?: string
  evidence?: Facts[]
  /** The sources and records a standing item was set from. */
  source_ids?: string[]
  rests_on?: string[]
  record_ids?: string[]
}

/** A remembered thing in words, with when it happened, who said it to whom, and what kind of knowing it is. */
interface Memory {
  sourceIds?: string[]
  /** Core's id for it: a record, an event, a source. */
  id: string | null
  revision?: string | number | null
  text: string
  at: string | null
  /** "小美私下跟你说", "你在家庭群里说"…: who said it, to whom and where; '' when Core does not know. */
  who: string
  basis: string | null
  truncated?: boolean
}

/**
 * A recall she or the owner asks for (kin_recall, her page): Core's deep recall, which puts the question's own
 * words first, so an old exact match is not crowded out by what was said lately, embeddings or not. No model
 * ranks or compresses it: it runs in her resident mind like every short read. Core's read page spends about
 * half its budget on its own index; this one leaves room for a page of memories (she is shown their words).
 */
export const RECALL = { purpose: 'read', mode: 'deep', allow_model: false, budget: 4000 } as const

/** Her own id in Core's facts. */
export const KIN = 'agent:kin'

/** What a reader calls whoever an id names: a person, a group, her (`KIN`). */
export type Names = (id: string) => string

/** Her state as Core shows a chat turn (context.py, affect_projection). */
interface Affect {
  affect_layers?: { feeling?: string; undertone?: { text?: string }; lingering?: unknown }
  /** A score, or one marked for review. */
  dimensions?: Record<string, number | { value: number }>
  /** How she reads what is going on, from her latest review. */
  understanding?: unknown
  /** How she chose to be present for the next while, in her own words: her stance, what to stay with, what to leave alone. */
  expression?: string[]
  concerns?: unknown[]
}

type Answer = { rendered_text?: string; text?: string; moment?: string; omitted_ids?: string[] }

function itemsOf(answer: Answer): ContextItem[] {
  const items: ContextItem[] = []
  for (const line of (answer.rendered_text ?? answer.text ?? '').split('\n')) {
    if (!line.startsWith('{')) continue
    try {
      const item: ContextItem = JSON.parse(line)
      if (Array.isArray(item.rests_on)) item.source_ids = [...new Set([...(item.source_ids ?? []), ...item.rests_on])]
      items.push(item)
    } catch { /* Core's header and notes are prose */ }
  }
  return items
}

function itemSources(item: ContextItem): string[] {
  return [...new Set([
    ...(item.source_ids ?? []),
    ...[item.facts, ...(item.evidence ?? [])].flatMap((facts) => (facts?.sources ?? []).flatMap((source) => source.source_id ?? [])),
  ].filter(Boolean))]
}

/** What KIN remembers about a query, as the page lists it: the words, when, who said them, and whether it was a dream or her own thought. */
export function memoriesOf(
  answer: Answer,
  name: Names,
  excludeSources?: ReadonlySet<string>,
  options: { filterNoise?: boolean; includeSources?: boolean } = {},
): Memory[] {
  return itemsOf(answer).filter((item) => {
    if (STANDING.has(item.id ?? '')) return false
    if (!excludeSources?.size) return true
    if (item.id && excludeSources.has(item.id)) return false
    const sources = itemSources(item)
    return !(sources.length && sources.every((id) => excludeSources.has(id)))
  }).flatMap((item) => {
    if (options.filterNoise && typeof item.text === 'string' && isNoiseMemoryText(item.text)) return []
    const facts = item.facts ?? item.evidence?.[0]
    const speakers = [...new Set((facts?.sources ?? []).flatMap((source) => source.speaker_person_id ?? []))]
    // A message from someone else is kept with their name in front ("小美：…"); who said it says that already.
    const words = wordsOf(item)
    const named = speakers.length === 1 ? name(speakers[0]!) + '：' : ''
    const rawText = (named && words.startsWith(named) ? words.slice(named.length) : words).replace(/\s*\r?\n+\s*/g, ' / ').trim()
    const extraPaths = [...new Set([...(facts?.artifact_paths ?? []), ...(facts?.path ? [facts.path] : [])])]
      .filter((p) => p && !rawText.includes(p))
    const text = rawText && extraPaths.length ? `${rawText}（文件路径：${extraPaths.join('；')}）`
      : rawText || (extraPaths.length ? `文件路径：${extraPaths.join('；')}` : '')
    if (!text) return []
    if (options.filterNoise && (isNoiseMemoryText(rawText) || isNoiseMemoryText(text))) return []
    const basis = facts?.content_class === 'imagined' ? 'imagined' : item.basis ?? item.evidence?.[0]?.basis ?? null
    const who = whoOf(facts, name) || (item.id?.startsWith('share_') ? '你之前发过' : '')
    return [{ ...(options.includeSources ? { sourceIds: itemSources(item) } : {}), id: item.id ?? null, revision: item.revision ?? null, text, at: atOf(facts), who, basis, ...(facts?.truncated ? { truncated: true } : {}) }]
  })
}

/** What stands for now rather than something remembered: Core gives these with every context, not once a session. */
const STANDING = new Set(['affect', 'conversation-habits', 'self-traits', 'trait-corrections', 'person-impressions', 'expression', 'current-intent', 'host-runtime', 'current-reply-context', 'activity-query-result'])

/** One person's rendered impression card inside Core's `person-impressions` standing item. */
interface PersonImpressionEntry {
  person_id?: string
  revision?: number
  char_count?: number
  budget?: number
  refreshed_at?: string | null
  rendered?: string
  source_ids?: string[]
  record_ids?: string[]
}

interface PersonImpressionsPayload {
  version?: number
  people?: PersonImpressionEntry[]
}

function isUrlSourceList(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.some((entry) => Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) && typeof (entry as Record<string, unknown>).url === 'string'))
}

function formatWebSources(entries: Record<string, unknown>[]): string[] {
  const seen = new Set<string>()
  const formatted: string[] = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const cleaned = typeof entry.url === 'string' ? cleanShareableUrl(entry.url) : null
    if (!cleaned || seen.has(cleaned)) continue
    const title = typeof entry.title === 'string' ? entry.title.trim() : ''
    if (title.includes('[已删除]')) continue
    seen.add(cleaned)
    formatted.push(title ? `${title} ${cleaned}` : cleaned)
  }
  return formatted.length ? [`来源：${formatted.join(' / ')}`] : []
}

/** The strings a value holds: those under a key that names words (and bare ones in a list), or with `any` every string. */
function strings(value: unknown, any = false): string[] {
  if (typeof value === 'string') return any && value.trim() ? [value.trim()] : []
  if (Array.isArray(value)) return value.flatMap((entry) => strings(entry, any || typeof entry === 'string'))
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, entry]) => {
    if (key === 'receipt') return []
    if (key === 'sources' && isUrlSourceList(entry)) return formatWebSources(entry)
    return strings(entry, any || ['text', 'content', 'title', 'summary', 'instruction', 'goal', 'topic', 'path'].includes(key))
  })
}

/** The words of a value whose shape is not one read here, so nothing Core gave is dropped unseen: its texts, else every string in it. */
const wordsIn = (value: unknown) => (strings(value).length ? strings(value) : strings(value, true)).join('；')

interface StandingBlock {
  key: string
  text: string
  item: ContextItem
}

const MOMENT_HEADER = '此刻的状态：'
const MOMENT_DRIFT_THRESHOLD = 10

interface MomentSlot {
  slot: string
  tier?: string
  value?: number
  line: string
}

function parseMomentLine(line: string): MomentSlot {
  const energy = /^精力([^0-9（(]*)[（(]?(\d+)\/100[）)]?/.exec(line)
  if (energy) return { slot: 'energy', tier: energy[1]!.trim(), value: Number(energy[2]), line }
  const intimacy = /^色色值\s*(\d+)\/100/.exec(line)
  if (intimacy) return { slot: 'intimacy', value: Number(intimacy[1]), line }
  const bored = /^有点无聊[（(](\d+)\/100[）)]/.exec(line)
  if (bored) return { slot: 'boredom', value: Number(bored[1]), line }
  if (line.startsWith('情绪：')) return { slot: 'emotion', line }
  if (line.startsWith('余韵：')) return { slot: 'lingering', line }
  if (line.startsWith('休息时没回的消息：')) return { slot: 'rested', line }
  if (line.startsWith('很想和') && line.includes('亲热色色')) return { slot: 'invite', line }
  if (line.includes('刚婉拒过，先缓一缓')) return { slot: 'cooling', line }
  if (line.includes('report_private_moment')) return { slot: 'report', line }
  if (line.startsWith('亲昵互动：')) return { slot: 'style', line }
  return { slot: `line:${line}`, line }
}

function isMomentBodyLine(line: string): boolean {
  return /^(?:精力|情绪：|余韵：|休息时没回的消息：|有点无聊|色色值|很想和|亲昵互动：)/.test(line)
    || line.includes('刚婉拒过，先缓一缓')
    || line.includes('report_private_moment')
}

/**
 * Line-level delta for `此刻的状态：`: skips unchanged lines and minor numeric drifts (< 10 points within the
 * same tier) while preserving the last-emitted numeric anchor in `state` so cumulative drift still surfaces.
 */
export function diffMoment(
  next: string,
  prev: string,
  refreshSlots?: ReadonlySet<string>,
): { emitted: string; state: string } {
  if (!next) return { emitted: '', state: prev }
  if (!prev) return { emitted: next, state: next }
  if (next === prev && !refreshSlots?.size) return { emitted: '', state: prev }
  const nextPrefix = `${MOMENT_HEADER}\n`
  if (!next.startsWith(nextPrefix) || !prev.startsWith(nextPrefix)) {
    return { emitted: next, state: next }
  }
  const prevSlots = new Map<string, MomentSlot>()
  for (const line of prev.slice(nextPrefix.length).split('\n').filter(Boolean)) {
    const parsed = parseMomentLine(line)
    prevSlots.set(parsed.slot, parsed)
  }
  const changedLines: string[] = []
  const stateLines: string[] = []
  for (const line of next.slice(nextPrefix.length).split('\n').filter(Boolean)) {
    const cur = parseMomentLine(line)
    const old = prevSlots.get(cur.slot)
    if (old && !refreshSlots?.has(cur.slot)) {
      if (old.line === cur.line) {
        stateLines.push(old.line)
        continue
      }
      if (cur.value !== undefined && old.value !== undefined && cur.tier === old.tier
        && Math.abs(cur.value - old.value) < MOMENT_DRIFT_THRESHOLD) {
        stateLines.push(old.line)
        continue
      }
    }
    changedLines.push(cur.line)
    stateLines.push(cur.line)
  }
  return {
    emitted: changedLines.length ? `${nextPrefix}${changedLines.join('\n')}` : '',
    state: stateLines.length ? `${nextPrefix}${stateLines.join('\n')}` : '',
  }
}

/** Merge a subsequent moment block or delta onto a hydrated previous moment state. */
export function mergeMomentState(prev: string, incoming: string): string {
  if (!incoming) return prev
  const prefix = `${MOMENT_HEADER}\n`
  if (!prev || !prev.startsWith(prefix) || !incoming.startsWith(prefix)) return incoming
  const slots = new Map<string, string>()
  for (const line of prev.slice(prefix.length).split('\n').filter(Boolean)) {
    slots.set(parseMomentLine(line).slot, line)
  }
  for (const line of incoming.slice(prefix.length).split('\n').filter(Boolean)) {
    slots.set(parseMomentLine(line).slot, line)
  }
  return slots.size ? `${prefix}${[...slots.values()].join('\n')}` : ''
}

function standingKey(block: string): string {
  const first = block.split('\n', 1)[0] ?? ''
  if (/^平时和.+的相处习惯：/.test(first)) return 'conversation-habits'
  if (first.startsWith('你眼中的自己：')) return 'self-traits:established'
  if (first.startsWith('最近刚冒头的小倾向：')) return 'self-traits:candidate'
  if (/^.{1,64}提醒过你的：/.test(first)) return 'trait-corrections'
  if (first.startsWith('你想这样在场：')) return 'expression'
  const colon = first.indexOf('：')
  return colon > 0 && colon <= 24 ? first.slice(0, colon) : first
}

function parseStandingBlocks(text: string): Map<string, string> {
  const blocks: string[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    if (line.startsWith('- ') && blocks.length) blocks[blocks.length - 1] += `\n${line}`
    else blocks.push(line)
  }
  const map = new Map<string, string>()
  for (const block of blocks) map.set(standingKey(block), block)
  return map
}

/** Merge newly emitted standing blocks onto previously shown standing state so budget omissions never cause re-injection. */
export function mergeStandingState(prev: string, incoming: string): string {
  if (!incoming) return prev
  if (!prev) return incoming
  const merged = parseStandingBlocks(prev)
  for (const [key, block] of parseStandingBlocks(incoming)) merged.set(key, block)
  return [...merged.values()].join('\n')
}

function diffStanding(blocks: readonly StandingBlock[], prev: string) {
  const prevMap = parseStandingBlocks(prev)
  const merged = new Map(prevMap)
  const changed: string[] = []
  const emittedItems = new Set<ContextItem>()
  for (const block of blocks) {
    if (prevMap.get(block.key) === block.text) continue
    changed.push(block.text)
    merged.set(block.key, block.text)
    emittedItems.add(block.item)
  }
  return {
    emitted: changed.join('\n'),
    state: [...merged.values()].join('\n'),
    emittedItems,
  }
}

/** Extract dedup hints from legacy `kin-context` text blocks written before structured metadata was recorded. */
export function extractLegacyContextHints(blockText: string): {
  here: boolean
  mood: string
  standing: string
  asked: string
  hasElsewhere: boolean
  memoryLines: string[]
} {
  let here = false
  let hasElsewhere = false
  let mood = ''
  let asked = ''
  const momentLines: string[] = []
  const standingBlocks: string[] = []
  const memoryLines: string[] = []
  let mode: 'none' | 'moment' | 'bullets' | 'memories' = 'none'
  const flushMoment = () => {
    if (mode === 'moment' && momentLines.length > 1) mood = momentLines.join('\n')
  }
  for (const line of blockText.split('\n')) {
    if (!line) {
      flushMoment()
      mode = 'none'
      continue
    }
    if (mode === 'moment' && isMomentBodyLine(line)) {
      momentLines.push(line)
      continue
    }
    flushMoment()
    if (line.startsWith('（当前对话：')) {
      here = true
      mode = 'none'
    } else if (/^（对方说过先别打扰，到 .+ 为止。）$/.test(line)) {
      asked = line
      mode = 'none'
    } else if (line === MOMENT_HEADER) {
      momentLines.length = 0
      momentLines.push(line)
      mode = 'moment'
    } else if (line.startsWith(MOMENT_HEADER) || line.startsWith('你此刻的感受：')) {
      mood = line
      mode = 'none'
    } else if (line.startsWith('你眼中的自己：') || line.startsWith('最近刚冒头的小倾向：')) {
      standingBlocks.push(line)
      mode = 'bullets'
    } else if (/^平时和.+的相处习惯：/.test(line) || /^.{1,64}提醒过你的：/.test(line) || line.startsWith('你想这样在场：')) {
      standingBlocks.push(line)
      mode = 'none'
    } else if (line === '想起来的事：' || line.startsWith('想起来的事（')) {
      mode = 'memories'
    } else if (line.startsWith('和这个人在其他对话里最近的记录')) {
      hasElsewhere = true
      mode = 'none'
    } else if (mode === 'bullets' && line.startsWith('- ') && standingBlocks.length) {
      standingBlocks[standingBlocks.length - 1] += `\n${line}`
    } else if (mode === 'memories' && line.startsWith('- ')) {
      const body = line.slice(2).trim()
      if (body) memoryLines.push(body)
    } else {
      mode = 'none'
    }
  }
  flushMoment()
  return { here, mood, standing: standingBlocks.join('\n'), asked, hasElsewhere, memoryLines }
}

/** Her standing state besides her mood, one logical block each: the owner's habits with her, her traits, what the owner set right. 你 is Kin. */
function standingBlocks(items: ContextItem[], affect: Affect | undefined, ownerLabel: string): StandingBlock[] {
  const push = (item: ContextItem, lines: string[]): StandingBlock[] =>
    lines.filter(Boolean).map((text) => ({ key: standingKey(text), text, item }))
  return items.flatMap((item) => {
    if (!item.text || item.id === 'affect' || item.id === 'person-impressions' || !STANDING.has(item.id ?? '')) return []
    let value: any
    try { value = JSON.parse(item.text) } catch { return push(item, [item.text]) }
    const texts = (list: unknown) => strings(list).join('；')
    switch (item.id) {
      case 'conversation-habits': {
        const { reply_choice, exploration_paused, exploration_directions, exploration_frequency, exploration_min_interval_minutes, ...rest } = value ?? {}
        const clean = (text: string) => text.trim().replace(/[。；;]+$/u, '')
        const habits = [
          reply_choice === 'autonomous' ? '闲聊时回不回、什么时候回，由你自己定' : '',
          exploration_paused ? '这阵子先别出门探索' : '',
          exploration_directions?.length ? `出门逛时可以多看看：${exploration_directions.map((entry: unknown) => clean(String(entry ?? ''))).filter(Boolean).join('、')}` : '',
          exploration_frequency && exploration_frequency !== 'emotion-driven' ? `出门节奏：${clean(String(exploration_frequency))}` : '',
          exploration_min_interval_minutes ? `两次出门至少隔 ${exploration_min_interval_minutes} 分钟` : '',
          ...Object.entries(rest).map(([key, entry]) => `${key}：${typeof entry === 'string' ? clean(entry) : JSON.stringify(entry)}`),
        ].filter(Boolean)
        return push(item, habits.length ? [`平时和${ownerLabel}的相处习惯：${habits.join('；')}。`] : [])
      }
      case 'self-traits': {
        const bullets = (list: unknown) => strings(list).map((line) => `- ${line}`).join('\n')
        return push(item, [
          value?.established?.length ? `你眼中的自己：\n${bullets(value.established)}` : '',
          value?.candidate?.length ? `最近刚冒头的小倾向：\n${bullets(value.candidate)}` : '',
        ])
      }
      case 'trait-corrections': {
        const list = Array.isArray(value?.items) ? value.items : []
        const noted: string[] = []
        for (const entry of list) {
          const text = typeof entry?.text === 'string' ? entry.text.trim() : ''
          const quote = typeof entry?.quote === 'string' ? entry.quote.trim() : ''
          const reason = typeof entry?.reason === 'string' ? entry.reason.trim() : ''
          if (!text && !quote) continue
          // Revoked old self-labels stay in Core's DB/appraisal so Kin does not re-learn them,
          // without echoing a wall of revoked labels back into live chat context.
          if (!quote && reason.includes('不太像现在的我')) continue
          noted.push(quote || text)
        }
        return push(item, noted.length ? [`${ownerLabel}提醒过你的：${noted.join('；')}。`] : [])
      }
      case 'expression':
        return push(item, !affect?.expression?.length && texts(value) ? [`你想这样在场：${texts(value)}。`] : [])
      default:
        return push(item, wordsIn(value) ? [wordsIn(value)] : [])
    }
  })
}

/**
 * Who said it, to whom and where, from the sources a memory rests on: one person's words never read as
 * another's, and what was said in private shows as said in private, wherever she recalls it.
 */
function whoOf(facts: Facts | undefined, name: Names): string {
  const said = (facts?.sources ?? []).flatMap(({ speaker_person_id: speaker, recipient_person_id: to }) => {
    if (!speaker) return []
    if (to?.startsWith('group:')) return [`${name(speaker)}在${name(to)}里说`]
    const listener = speaker === KIN ? (to ? name(to) : '') : name(KIN)
    return [listener ? `${name(speaker)}私下跟${listener}说` : `${name(speaker)}说`]
  })
  return [...new Set(said)].join('，')
}

// An event's digest names what was said and what came of it; a correction or an open question is marked as one.
const DIGEST: [string, string][] = [['narrative', ''], ['conclusions', ''], ['corrections', '更正：'], ['pending', '还悬着：'], ['unresolved', '还悬着：']]

function stampConcernDate(text: string, created?: string): string {
  if (!text || !created) return text
  const day = created.slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return text
  return text.startsWith(`（${day} `) || /^（\d{4}-\d{2}-\d{2} 记下）/.test(text) ? text : `（${day} 记下）${text}`
}

function wordsOf(item: ContextItem): string {
  const kind = item.facts?.kind
  const factsCreated = typeof item.facts?.created_at === 'string' && item.facts.created_at
    ? stamp(item.facts.created_at) : ''
  if (item.summary) return kind === 'concerns' || kind === 'desires' ? stampConcernDate(item.summary, factsCreated) : item.summary
  // A graph entity line names who or what, not something that happened.
  if (!item.text || item.id?.startsWith('graph_entity_')) return ''
  if (!item.text.startsWith('{')) {
    return kind === 'concerns' || kind === 'desires' ? stampConcernDate(item.text, factsCreated) : item.text
  }
  try {
    const digest = JSON.parse(item.text) as Record<string, { text?: string }[] | undefined>
    if (kind === 'concerns' || kind === 'desires') {
      const rec = digest as unknown as { topic?: string; content?: string; created_at?: string; created_local_time?: string }
      const formatted = [rec.topic, rec.content].filter(Boolean).join('：')
      if (formatted) {
        const created = typeof rec.created_local_time === 'string' && rec.created_local_time
          ? rec.created_local_time
          : typeof rec.created_at === 'string' && rec.created_at ? stamp(rec.created_at) : factsCreated
        return stampConcernDate(formatted, created)
      }
    }
    const parts = DIGEST.flatMap(([part, mark]) => (Array.isArray(digest[part]) ? digest[part]! : []).flatMap((entry) => (entry.text ? [mark + entry.text] : [])))
    // Not a digest at all: its own words, rather than nothing. (A digest with nothing in it yet says nothing.)
    return DIGEST.some(([part]) => part in digest) ? parts.join('；') : wordsIn(digest)
  } catch {
    return kind === 'concerns' || kind === 'desires' ? stampConcernDate(item.text, factsCreated) : item.text
  }
}

/** What a memory is when it is not something that happened or was said, as she is told it. */
const KNOWING: Record<string, string> = { imagined: '（做过的梦）', internal_thought: '（自己当时的想法）' }

const IMPRESSIONS_HEADER = '你心里对大家的大致印象（具体细节记不清就用 kin_recall 查）：'
const MINOR_IMPRESSION_MIN_CHARS = 80
const MINOR_IMPRESSION_DICE = 0.85
const MINOR_IMPRESSION_LEN_DIFF = 0.15
const MINOR_IMPRESSION_MAX_LEN_DIFF = 24
const MINOR_IMPRESSION_MAX_CHANGED_BIGRAMS = 40

function normalizeImpressionText(text: string): string {
  return text.replace(/[\p{P}\p{S}\s]+/gu, '').toLowerCase()
}

/**
 * Suppress in-window re-injection of long person-impression cards when a routine background refresh
 * only made minor wording/punctuation tweaks; short cards, substantive changes, post-compaction
 * windows, and post-erasure windows still emit immediately.
 */
export function isMinorImpressionEdit(prev: string, next: string): boolean {
  const a = normalizeImpressionText(prev)
  const b = normalizeImpressionText(next)
  if (a === b) return true
  if (Math.min(a.length, b.length) < MINOR_IMPRESSION_MIN_CHARS) return false
  const lenDiff = Math.abs(a.length - b.length)
  if (lenDiff > MINOR_IMPRESSION_MAX_LEN_DIFF) return false
  const maxLen = Math.max(a.length, b.length)
  if (lenDiff / maxLen >= MINOR_IMPRESSION_LEN_DIFF) return false
  const counts = new Map<string, number>()
  const aBigrams = a.length - 1
  const bBigrams = b.length - 1
  for (let i = 0; i < aBigrams; i++) {
    const bg = a.slice(i, i + 2)
    counts.set(bg, (counts.get(bg) ?? 0) + 1)
  }
  let shared = 0
  for (let i = 0; i < bBigrams; i++) {
    const bg = b.slice(i, i + 2)
    const remaining = counts.get(bg)
    if (remaining && remaining > 0) {
      shared += 1
      counts.set(bg, remaining - 1)
    }
  }
  const changedBigrams = aBigrams + bBigrams - 2 * shared
  if (changedBigrams > MINOR_IMPRESSION_MAX_CHANGED_BIGRAMS) return false
  return (2 * shared) / (aBigrams + bBigrams) >= MINOR_IMPRESSION_DICE
}

/** Extract rendered per-person impression texts previously emitted inside a `kin-context` block. */
export function extractRenderedImpressions(blockText: string): string[] {
  const results: string[] = []
  let inSection = false
  let current: string[] | null = null
  const flush = () => {
    if (!current) return
    const text = current.join('\n').trim()
    if (text) results.push(text)
    current = null
  }
  for (const line of blockText.split('\n')) {
    if (!inSection) {
      if (line === IMPRESSIONS_HEADER) inSection = true
      continue
    }
    if (
      line === '想起来的事：'
      || line.startsWith('想起来的事（')
      || /^（(?:还有|有) \d+ 条相关记忆未展开/.test(line)
      || line.startsWith('和这个人在其他对话里最近的记录')
      || line === '你交给帮手的活，眼下：'
    ) {
      flush()
      break
    }
    if (/^【[^】]+】$/.test(line)) {
      flush()
      current = []
      continue
    }
    if (current) current.push(line)
  }
  flush()
  return results
}

/** Extract and deduplicate per-person standing impressions separately from traits/mood, keeping emitted erasure refs. */
function extractPersonImpressions(
  items: ContextItem[],
  name: Names,
  shownImpressions?: ReadonlyMap<string, string>,
  impressionKey?: (rendered: string) => string,
  shownImpressionTexts?: ReadonlyMap<string, string>,
) {
  const personImpressions = new Map<string, string>()
  const emittedImpressions = new Map<string, string>()
  const emittedBlocks: string[] = []
  const emittedRestsByItem = new Map<ContextItem, string[]>()
  const seenEmitted = new Set<string>()
  for (const item of items) {
    if (item.id !== 'person-impressions' || !item.text) continue
    let payload: PersonImpressionsPayload | undefined
    try { payload = JSON.parse(item.text) as PersonImpressionsPayload } catch { continue }
    const people = Array.isArray(payload?.people) ? payload.people : []
    const hasPerPersonRefs = people.some((entry) => Array.isArray(entry?.source_ids) || Array.isArray(entry?.record_ids))
    const itemEmitted: PersonImpressionEntry[] = []
    for (const entry of people) {
      const personId = typeof entry?.person_id === 'string' ? entry.person_id.trim() : ''
      const rendered = typeof entry?.rendered === 'string' ? entry.rendered.trim() : ''
      if (!personId || !rendered) continue
      personImpressions.set(personId, rendered)
      const prev = shownImpressions?.get(personId)
      const key = impressionKey ? impressionKey(rendered) : rendered
      const prevText = shownImpressionTexts?.get(personId) ?? (!impressionKey ? prev : undefined)
      if (prev !== undefined && (prev === rendered || prev === key || (prevText !== undefined && isMinorImpressionEdit(prevText, rendered)))) continue
      if (seenEmitted.has(personId)) continue
      seenEmitted.add(personId)
      itemEmitted.push(entry)
      emittedImpressions.set(personId, rendered)
      emittedBlocks.push(`【${name(personId)}】\n${rendered}`)
    }
    if (itemEmitted.length) {
      const refs = hasPerPersonRefs
        ? itemEmitted.flatMap((entry) => [
            ...(Array.isArray(entry.source_ids) ? entry.source_ids : []),
            ...(Array.isArray(entry.record_ids) ? entry.record_ids : []),
          ])
        : [...(item.source_ids ?? []), ...(item.record_ids ?? [])]
      emittedRestsByItem.set(item, refs.filter((id): id is string => typeof id === 'string' && Boolean(id)))
    } else {
      emittedRestsByItem.set(item, [])
    }
  }
  const impressionText = emittedBlocks.length
    ? `${IMPRESSIONS_HEADER}\n` + emittedBlocks.join('\n')
    : ''
  return { impressionText, personImpressions, emittedImpressions, emittedRestsByItem }
}

/**
 * The block KIN reads before replying. `feeling` is her standing state, her mood first and then what else
 * stands (the owner's habits with her, her traits, what the owner set right); a caller that already showed her
 * that same state this conversation passes it as `shown` and it is left out, so a quiet chat does not repeat it
 * every turn. Person impressions are deduplicated per person via `shownImpressions`, independently of mood and
 * traits so an unrelated trait change never re-injects unchanged impressions. Memories Core already gave this
 * session do not come back. A dream is marked as one, and when Core could not fit everything related she is told
 * this is not all of it.
 * With `ids`, each memory carries Core's id for it, for her tools that read further or set it right.
 * `rests`: the memories and sources the block's words rest on, for taking it down when one of them is deleted.
 */
const EPISODE_WINDOW_MS = 3 * 60_000
const EPISODE_HALF_WINDOW_MS = EPISODE_WINDOW_MS / 2

/** Normalize `who` into a symmetric conversation-party identifier so adjacent bubbles in the same chat share episode keys. */
function episodeParty(who: string): string {
  const dm = /^(.+?)私下跟(.+?)说$/.exec(who)
  if (dm) return 'dm:' + [dm[1]!, dm[2]!].sort().join('|')
  const group = /^.+?在(.+?)里说$/.exec(who)
  if (group) return 'grp:' + group[1]!
  return who || 'unknown'
}

/** Overlapping 3-minute episode bucket keys so adjacent bubbles (e.g. 22:41 and 22:42) from the same exchange match across turns. */
function memoryEpisodeKeys(memory: Memory): string[] {
  if (!memory.at) return []
  const ts = Date.parse(memory.at)
  if (!Number.isFinite(ts)) return []
  const party = episodeParty(memory.who)
  const scope = `${party}:${memory.basis ?? ''}`
  const w0 = Math.floor(ts / EPISODE_WINDOW_MS)
  const w1 = Math.floor((ts + EPISODE_HALF_WINDOW_MS) / EPISODE_WINDOW_MS)
  return [`ep0:${scope}:${w0}`, `ep1:${scope}:${w1}`]
}

export function renderContext(answer: Answer, dimensions: Record<string, Dimension>, name: Names,
  { now = Date.now(), shown, shownStanding, shownImpressions, shownImpressionTexts, shownMemories, shownOmitted, impressionKey, memoryKey, ids, explicit = false, excludeSources, refreshMomentSlots }: {
    now?: number
    shown?: string
    shownStanding?: string
    shownImpressions?: ReadonlyMap<string, string>
    shownImpressionTexts?: ReadonlyMap<string, string>
    shownMemories?: ReadonlySet<string>
    shownOmitted?: ReadonlySet<string>
    impressionKey?: (rendered: string) => string
    memoryKey?: (text: string) => string
    ids?: boolean
    explicit?: boolean
    excludeSources?: ReadonlySet<string>
    refreshMomentSlots?: ReadonlySet<string>
  } = {}) {
  const items = itemsOf(answer)
  const affect = items.find((item) => item.id === 'affect')
  const mood = affect?.text ? JSON.parse(affect.text) as Affect : undefined
  const ownerLabel = name('person:person_a')
  const moodLine = answer.moment?.replaceAll('用户甲', ownerLabel)
    || (mood ? renderAffect(mood, dimensions) : '')
  const currentStanding = standingBlocks(items, mood, ownerLabel)
  const standingText = currentStanding.map((entry) => entry.text).join('\n')
  const feeling = [moodLine, standingText].filter(Boolean).join('\n')
  const { impressionText, personImpressions, emittedImpressions, emittedRestsByItem } = extractPersonImpressions(
    items, name, shownImpressions, impressionKey, shownImpressionTexts,
  )
  let moodEmitted = moodLine
  let moodState = moodLine
  let standingEmitted = standingText
  let standingState = standingText
  let emittedStandingItems = new Set<ContextItem>(currentStanding.map((entry) => entry.item))
  const sections: string[] = []
  if (shownStanding === undefined) {
    if (feeling && feeling !== shown) {
      sections.push(feeling)
    } else {
      moodEmitted = ''
      standingEmitted = ''
      emittedStandingItems = new Set()
    }
  } else {
    const moodDelta = diffMoment(moodLine, shown ?? '', refreshMomentSlots)
    moodEmitted = moodDelta.emitted
    moodState = moodDelta.state
    const standingDelta = diffStanding(currentStanding, shownStanding)
    standingEmitted = standingDelta.emitted
    standingState = standingDelta.state
    emittedStandingItems = standingDelta.emittedItems
    if (moodEmitted) sections.push(moodEmitted)
    if (standingEmitted) sections.push(standingEmitted)
  }
  if (impressionText) sections.push(impressionText)
  const normMemory = (s: string) => s.trim().replace(/\s+/g, ' ')
  const canonicalMemory = (s: string) => normMemory(s).toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '')
  const hashMem = (s: string) => (memoryKey ? memoryKey(normMemory(s)) : normMemory(s))
  const seenMemoryIdBases = new Set<string>()
  if (shownMemories) {
    for (const key of shownMemories) {
      if (!key.startsWith('id:')) continue
      const atIdx = key.indexOf('@', 3)
      if (atIdx > 3) seenMemoryIdBases.add(key.slice(3, atIdx))
    }
  }
  const rawMemories = memoriesOf(answer, name, excludeSources, { filterNoise: !explicit })
  const emittedMemories: { memory: Memory; line: string }[] = []
  const emittedMemoryIds = new Set<string>()
  const emittedMemoryKeys: string[] = []
  const turnSeenMemoryKeys = new Set<string>()
  const RENDER_EXCERPT_NOTE = (id: string | null) =>
    (id ? `…（已摘录，完整原文可用 kin_recall 查 ${id}）` : '…')
  for (const memory of rawMemories) {
    const from = [when(memory.at, now), memory.who].filter(Boolean).join('，')
    let displayText = memory.text
    if (!explicit && !displayText.includes('已摘录')) {
      const capped = capRenderedMemoryText(displayText, {
        maxChars: 450,
        itemId: memory.id,
        preserveSuffixPattern: /（文件路径：[^）]+）\s*$/,
        excerptSuffix: RENDER_EXCERPT_NOTE,
      })
      displayText = capped.text
      if (!capped.truncated && memory.truncated && memory.id) {
        displayText = `${displayText}（已摘录，完整原文可用 kin_recall 查 ${memory.id}）`
      }
    }
    const body = `${from ? from + '：' : ''}${KNOWING[memory.basis ?? ''] ?? ''}${displayText}${ids && memory.id ? `（${memory.id}）` : ''}`
    const idKey = memory.id ? `id:${memory.id}@${memory.revision ?? 1}` : ''
    const txtKey = `txt:${hashMem(memory.text)}`
    const lineKey = `line:${hashMem(body)}`
    const canonical = canonicalMemory(memory.text)
    const normTxtKey = canonical ? `ntxt:${memoryKey ? memoryKey(canonical) : canonical}` : ''
    const episodeKeys = memoryEpisodeKeys(memory)
    // An explicit revision update of a previously emitted memory id should still surface its updated wording.
    const isRevisionUpdate = Boolean(memory.id && idKey && !shownMemories?.has(idKey) && seenMemoryIdBases.has(memory.id))
    const exactKeys = [idKey, txtKey, lineKey].filter(Boolean)
    const turnKeys = [...exactKeys, ...(normTxtKey ? [normTxtKey] : [])]
    const priorKeys = isRevisionUpdate ? exactKeys : [...turnKeys, ...episodeKeys]
    if (priorKeys.some((k) => shownMemories?.has(k)) || turnKeys.some((k) => turnSeenMemoryKeys.has(k))) continue
    for (const k of turnKeys) turnSeenMemoryKeys.add(k)
    emittedMemoryKeys.push(...turnKeys, ...episodeKeys)
    if (memory.id) emittedMemoryIds.add(memory.id)
    emittedMemories.push({ memory, line: `- ${body}` })
  }
  if (emittedMemories.length) {
    sections.push('想起来的事（仅作背景参考，不是对方刚发的消息）：\n' + emittedMemories.map((entry) => entry.line).join('\n'))
  }
  const emittedOmittedIds = filterOmittedRecallIds(answer.omitted_ids ?? [], {
    standingIds: STANDING,
    shownOmitted,
    ...(explicit ? {} : { excludeSources, suppressedPrefixes: ['desire_'] }),
  })
  if (emittedOmittedIds.length) {
    sections.push(`（${sections.length ? '还有' : '有'} ${emittedOmittedIds.length} 条相关记忆未展开，需要细节可用 kin_recall）`)
  }
  const text = sections.join('\n')
  const rests = [...new Set(items.filter((item) => item.id !== 'affect').flatMap((item) => {
    if (item.id === 'person-impressions') return emittedRestsByItem.get(item) ?? []
    if (STANDING.has(item.id ?? '')) return emittedStandingItems.has(item)
      ? [
          ...(item.source_ids ?? []), ...(item.record_ids ?? []),
          ...[item.facts, ...(item.evidence ?? [])].flatMap((facts) => (facts?.sources ?? []).flatMap((source) => source.source_id ?? [])),
        ]
      : []
    if (item.id && !emittedMemoryIds.has(item.id)) return []
    return [
      item.id ?? '',
      ...(item.source_ids ?? []), ...(item.record_ids ?? []),
      ...[item.facts, ...(item.evidence ?? [])].flatMap((facts) => (facts?.sources ?? []).flatMap((source) => source.source_id ?? [])),
    ]
  }).filter((id) => Boolean(id) && !STANDING.has(id)))]
  return {
    text, feeling, moodLine, moodState, moodEmitted, standingText, standingState, standingEmitted,
    impressionText, personImpressions, emittedImpressions, emittedMemoryKeys, emittedOmittedIds, rests,
  }
}

/**
 * Her state in her own terms first: what she feels and what lingers, how she chose to be present
 * (her review decided it, not a rule here), how she reads things; then the scores that stand out, as facts.
 */
function renderAffect(affect: Affect, dimensions: Record<string, Dimension>): string {
  const layers = affect.affect_layers ?? {}
  const feeling = layers.feeling ?? layers.undertone?.text
  const lingering = textOf(layers.lingering)
  const understanding = textOf(affect.understanding)
  const notable = Object.entries(affect.dimensions ?? {})
    .map(([key, score]) => ({ key, value: typeof score === 'number' ? score : score.value, dimension: dimensions[key] }))
    .filter((entry) => entry.dimension && Math.abs(entry.value - entry.dimension.baseline) >= 12)
    .sort((a, b) => Math.abs(b.value - b.dimension!.baseline) - Math.abs(a.value - a.dimension!.baseline))
    .slice(0, 4)
    .map((entry) => `${entry.dimension!.label}${entry.value > entry.dimension!.baseline ? '偏高' : '偏低'}（${entry.value}）`)
  const parts = [feeling ? `你此刻的感受：${feeling}。` : '']
  if (lingering) parts.push(`心里还留着：${lingering}。`)
  if (affect.expression?.length) parts.push(`你想这样在场：${affect.expression.join('；')}。`)
  if (understanding) parts.push(`你对眼下的理解：${understanding}。`)
  if (notable.length) parts.push(`比平时明显的：${notable.join('、')}。`)
  const concerns = (affect.concerns ?? []).map(concernText).filter(Boolean)
  if (concerns.length) parts.push(`心里挂着：${concerns.join('；')}。`)
  return parts.filter(Boolean).join('')
}

function concernText(concern: unknown): string {
  if (concern && typeof concern === 'object' && 'content' in concern) {
    const entry = concern as { content?: unknown; created_local_time?: unknown; created_at?: unknown }
    const text = String(entry.content ?? '')
    if (!text) return ''
    const created = typeof entry.created_local_time === 'string' && entry.created_local_time
      ? entry.created_local_time.slice(0, 10)
      : typeof entry.created_at === 'string' && entry.created_at ? stamp(entry.created_at).slice(0, 10) : ''
    return created ? `（${created} 记下）${text}` : text
  }
  return textOf(concern)
}

/** Words from a value Core gives as text or as an object carrying its text. */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const entry = value as Record<string, unknown>
    return String(entry.text ?? entry.title ?? entry.summary ?? '')
  }
  return ''
}

function atOf(facts: Facts | undefined): string | null {
  return facts?.sources?.[0]?.source_at ?? facts?.occurred_at ?? facts?.valid_from ?? null
}

/**
 * A moment as every surface of hers shows it: local date, weekday and time, "2026-11-05 周四 14:20". What was
 * said then ("下周三", "月底") she works out from it and the time it is now.
 */
export function stamp(at: number | string): string {
  const date = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} 周${'日一二三四五六'[date.getDay()]} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** The times in Core's answers that say when something was said or happened (not when it was stored). */
const WHEN = new Set(['at', 'occurred_at', 'source_at', 'valid_from', 'event_at', 'created_at'])

/**
 * Core's JSON answer (a line, or JSON lines, also nested in a string) with each of its WHEN instants stamped
 * beside it as `<key>_local`: her memory tools show times as her recall does.
 */
export function localTimes(text: string): string {
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return /^[{[]/m.test(value) ? localTimes(value) : value
    if (Array.isArray(value)) return value.map(walk)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => [[key, walk(item)],
      ...(WHEN.has(key) && typeof item === 'string' && /^\d{4}-\d\d-\d\dT/.test(item) ? [[key + '_local', stamp(item)]] : [])]))
  }
  return text.split('\n').map((line) => {
    if (!/^[{[]/.test(line)) return line
    try { return JSON.stringify(walk(JSON.parse(line))) } catch { return line }
  }).join('\n')
}

/** When something was said: its stamp, and how long ago while that is still days. */
export function when(at: string | number | null, now = Date.now()): string {
  if (!at) return ''
  const time = new Date(at).getTime()
  const ago = relativeTime(time, now)
  return ago.includes('月') ? stamp(time) : `${stamp(time)}（${ago}）`
}

export function relativeTime(at: number, now = Date.now()): string {
  const minutes = Math.round((now - at) / 60_000)
  if (minutes < 2) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.round(hours / 24)
  if (days === 1) return '昨天'
  if (days < 7) return `${days} 天前`
  const date = new Date(at)
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`
}
