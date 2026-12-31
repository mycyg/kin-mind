/**
 * Mounted inside the KIN agent preset, so every listener here sees KIN's sessions only:
 * agent events are scope-filtered by agent. Ordinary coding sessions never reach this file.
 */
import { EXPERIMENTAL_BLOCKED_TOOLS, EXPERIMENTAL_BLOCKED_PROMPT_SECTIONS } from './dsh/tool-visibility.js'
import { guardReplyNoteSaveFailure } from './dsh/request-finish.js'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-compaction'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionSeq, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import type {} from './index.js'
import { agenda } from './calendar.js'
import * as calendarTools from './calendar-tools.js'
import { OWNER } from './contact/people.js'
import { PLATFORMS } from './contact/conversations.js'
import { dialogueLine, type DialogueTurn } from './contact/draft.js'
import * as contact from './contact/preset.js'
import { scopedBridgePreset } from './mcp-bridges/index.js'
import * as wechatArchivePreset from './wechat-archive/preset.js'
import { MindError } from './mind.js'
import { noteSources, noteText, replyNoteContext, type PrivateNote } from './reply-context.js'
import { replyInstruction } from './reply-output.js'
import { PROVIDER } from './models.js'
import { RECALL, extractLegacyContextHints, extractRenderedImpressions, mergeMomentState, mergeStandingState, renderContext, stamp, when } from './render.js'
import { stripLeadingSpeakerPrefix } from './recall-clean.js'
import * as steward from './steward/preset.js'
import * as talk from './talk/preset.js'
import { attachmentPathsOf, spoken, textOf, typed } from './turn.js'

type AmbientKeys = { weather: string; astronomy: string; health: string }

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /**
     * What was said on WeChat / Feishu, relayed into KIN's session for that conversation. Core took each
     * message in as it arrived (contact/conversations.ts): `inputs` are their ids there, `source` the last one's source.
     */
    'kin-channel': {
      readonly kind: 'kin-channel'; readonly channel: string; readonly speaker: string
      readonly inputs: readonly string[]; readonly source: string
    }
    'kin-context': {
      readonly kind: 'kin-context'
      readonly form: 'snapshot'
      readonly sections: readonly { readonly name: string; readonly text: string }[]
      /** Core's receipt for the memories this block carries: acknowledged once the session has kept the block. */
      readonly receipt?: { readonly id: string; readonly epoch: string; readonly marker: string }
      /** The memories and sources the block's words rest on: one deleted later takes the block out of what a model is sent (models.ts). */
      readonly rests?: readonly string[]
      /** Private notes already appended; retained in the log across restart and compaction. */
      readonly noteIds?: readonly string[]
      /** Per-person digest of rendered impressions injected in this block, for cold-restart deduplication. */
      readonly impressions?: Readonly<Record<string, string>>
      /** Canonical tracked mood state after this block, for cold-restart delta deduplication. */
      readonly mood?: string
      /** Canonical tracked standing state after this block, for cold-restart delta deduplication. */
      readonly standing?: string
      /** True when this block introduced the conversation header (`（当前对话：…）`). */
      readonly here?: boolean
      /** Source ids of other-conversation turns shown or deduplicated in this block, for cold-restart deduplication. */
      readonly elsewhereIds?: readonly string[]
      /** Dedup keys of recalled memories emitted in this block, for cold-restart & same-window deduplication. */
      readonly memoryKeys?: readonly string[]
      /** Calendar stretch-of-days hint emitted in this block, for cross-turn & cold-restart deduplication. */
      readonly days?: string
      readonly ambient?: string
      readonly ambientKeys?: AmbientKeys
      /** Quiet/wait window hint emitted in this block, for cross-turn & cold-restart deduplication. */
      readonly asked?: string
      /** Omitted recall ids already surfaced in this block, preventing repeated standalone omission notices. */
      readonly omittedIds?: readonly string[]
    }
  }
}

export const name = 'kin-preset'
export const inject = ['kin', 'agents', 'systemPrompt', 'tools']

export const KIN_REPLY_ENVELOPE_ORDER = 9900

/** Host-global / agent-injected non-chat tools hidden from `preset-kin` chat sessions (other presets untouched). */
export const HIDDEN_HOST_TOOLS = new Set([
  ...EXPERIMENTAL_BLOCKED_TOOLS,
  'cua',
  'cua_run_code',
  'chatgpt_connectors_search',
  'chatgpt_connectors_describe',
  'chatgpt_connectors_call',
  'codex_subscription_preferences',
  'load_workspace_dependencies',
])

/** Host-injected non-chat system prompt sections stripped from `preset-kin` chat sessions only. */
export const HIDDEN_PROMPT_SECTIONS = new Set(['computer-use:dsh-cua', ...EXPERIMENTAL_BLOCKED_PROMPT_SECTIONS])

/** How she keeps someone company while she works: a word first, and what is said meanwhile reaches her mid-turn. */
const PRESENCE = '回话要快而轻：日常闲聊一轮直接说完就结束，有心情想记就顺手写进回复 JSON 的 private_note，不必另调 kin_note。'
  + '闲聊不必有来必答：对方明显收话（嗯、好、哈哈、晚安、去忙了）、随手丢表情包、你犯懒不想接，或者闹小别扭想晾对方一会儿时，直接交 action:"silent" 已读不回（心里话照样可写进 private_note），或用 kin_reply 选 later 过会儿再回都很自然；正经提问、交代的事或紧急情况照常回。'
  + '上下文里的「此刻的状态」「想起来的事」「刚才心里记的」和「你心里对大家的大致印象」都是给你自己心里有数的参考，自然接着聊就行、分清自己想的和对方亲口说的；想翻更早旧事或别处对话再用 kin_recall 或 kin_conversations。'
  + '逗嘴、撒娇或吐槽时可以顺手配 kin_sticker 或 kin_voice；提醒、周期与日程用 kin_remind / kin_cycle / kin_daily_plan / kin_routine / kin_calendar_mark。'
  + '手头若有外部状态工具（ext_*），聊起近况、作息、在忙什么或想顺手瞄一眼时可以按需调用；查整体近况优先用轻量概览接口，需要控制或核对单个设备能力时再拉单设备详情；注意核对返回里的同步时间与日期，别把旧记录或暂无同步当成此刻。'
  + '需要同时查几件互不依赖的事（如别处对话、日程、提醒、微信记录或手机/家居等外部状态）时，在同一轮里并行发出多个只读工具调用，别一个个串行慢查。'
  + '做事中途对方又说话，会在下一步前送到你面前，照常回应、该改主意就改。'

const impressionDigest = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16)

const ELSEWHERE_MAX_AGE_MS = 72 * 3600_000
const REVOCATION_ECHO_RE = /^关于你记的自己「/

/** Filter cross-conversation turns to recent (<= 72h), unseen, non-echo, deduplicated bubbles (up to 8). */
export function filterElsewhere(
  turns: readonly DialogueTurn[],
  seen?: ReadonlySet<string>,
  now = Date.now(),
): { turns: DialogueTurn[]; seenIds: string[] } {
  const candidates: { turn: DialogueTurn; contentKey: string }[] = []
  for (const turn of turns) {
    if (turn.source_id && seen?.has(turn.source_id)) continue
    const ts = Date.parse(turn.occurred_at)
    if (Number.isFinite(ts) && now - ts > ELSEWHERE_MAX_AGE_MS) continue
    const cleanText = (turn.text ?? '').trim()
    if (!cleanText || REVOCATION_ECHO_RE.test(cleanText)) continue
    const contentKey = `${turn.role}:${cleanText.replace(/\s+/g, ' ').slice(0, 120)}`
    candidates.push({ turn, contentKey })
  }
  const kept: DialogueTurn[] = []
  const keptKeys = new Set<string>()
  for (let i = candidates.length - 1; i >= 0; i--) {
    const entry = candidates[i]!
    if (keptKeys.has(entry.contentKey)) continue
    keptKeys.add(entry.contentKey)
    kept.push(entry.turn)
    if (kept.length >= 8) break
  }
  kept.reverse()
  const seenIds = [...new Set(
    candidates.filter((entry) => keptKeys.has(entry.contentKey)).map((entry) => entry.turn.source_id).filter(Boolean),
  )]
  return { turns: kept, seenIds }
}

const PHATIC_RE = /^(?:哈哈+|嘿嘿+|嘻嘻+|呵呵+|嗯+[啊呀呢嗯]*|哦+[啊呀哦]*|啊+[哈呀啊]*|好[的呀啊啦嘛哒嘞呢哦]*|行[的呀吧啦]*|可以[呀啊啦的呢]*|收到|明白[啦了]?|了解[啦了]?|知道了[呀啊啦]?|没问题|没事[儿呀啊啦]?|没关系|谢谢[你啦呀]?|不客气|辛苦[啦了]|晚安+[呀啊安]*|早安+[呀啊]*|早[呀啊安]?|拜拜+[呀啦]?|再见|在吗[？?]?|笑死[我了]*|好玩|厉害|牛[啊呀逼]*|绝了|太好了|真棒[呀啊]?|真不错|乖[啦呀]?|抱抱[你呀]?|亲亲[你呀]?|贴贴|摸摸[头呀]?|蹭蹭|爱你[呀哟]?|想你[啦呀]?|加油[呀啊]?|ok(?:ay)?|yes|yeah|yep|yup|thx|thanks|haha+|hehe+|lol|lmao|nice|cool|good\s*(?:night|morning)|gn|gm)[！!。.~～…，,\s？?]*$/i
const EMOJI_OR_PUNCT_RE = /^[\p{P}\p{S}\s\p{Emoji_Presentation}\uFE0F\u200D]+$/u
const FOLLOWUP_RE = /(?:^|[，,\s])(?:那|这|它|他|她|那个|这个|刚才|之前|后来|为什么|怎么[了啦回]|然后呢|所以呢|接着呢|还有吗|是吗|真的吗)/

function isPhaticRecallText(text: string): boolean {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (!lines.length) return true
  return lines.every((line) => EMOJI_OR_PUNCT_RE.test(line) || (line.length <= 12 && PHATIC_RE.test(line)))
}
const ATTACHMENT_TAG_RE = /\[(?:图片|照片|语音|音频|视频|文件(?:[：:][^\]]*)?|附件(?:[：:][^\]]*)?|表情(?:包)?|贴纸|动画表情|image|audio|voice|video|file|sticker)\]/giu
const LOCAL_PATH_RE = /(?<=^|[\s（(：:])(?:(?:~\/|\/(?:[^/\s"'<>|]+\/)+)[^\s"'<>|）)]+|[A-Za-z]:\\[^\s"'<>|）)]+)/g
const STANDALONE_MEDIA_FILE_RE = /^(?:[^\s/\\]+\.(?:png|jpe?g|webp|gif|bmp|heic|mp4|mov|mp3|ogg|wav|m4a|amr|silk|pdf|docx?|xlsx?|pptx?|zip))$/iu

function stripLineSpeakerPrefixes(text: string): string {
  return text.split(/\r?\n/).map((line) => stripLeadingSpeakerPrefix(line).body).join('\n')
}

/**
 * Strip attachment placeholder tags (`[图片]`, `[语音]`, `[文件：...]`), leading speaker prefixes,
 * and local filesystem paths so image-only or phatic turns never pollute semantic recall queries.
 */
export function sanitizeRecallText(text: string): string {
  const cleanedLines: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const { speaker, body } = stripLeadingSpeakerPrefix(rawLine)
    const line = body.replace(ATTACHMENT_TAG_RE, ' ').replace(LOCAL_PATH_RE, ' ').replace(/\s+/g, ' ').trim()
    if (!line || STANDALONE_MEDIA_FILE_RE.test(line)) continue
    // Preserve short non-phatic key:value lines (e.g. "项目代号：蓝鲸") so buildRecallQuery
    // does not drop them as 1-3 char banter after stripping the prefix before the colon.
    if (
      speaker !== null
      && line.length <= 3
      && !isPhaticRecallText(line)
      && !FOLLOWUP_RE.test(line)
      && !/[？?]/.test(line)
    ) {
      const full = rawLine.replace(ATTACHMENT_TAG_RE, ' ').replace(LOCAL_PATH_RE, ' ').replace(/\s+/g, ' ').trim()
      if (full) {
        cleanedLines.push(full)
        continue
      }
    }
    cleanedLines.push(line)
  }
  return cleanedLines.join('\n').trim()
}

export function buildRecallQuery(agent: Agent, messages: readonly UserMessage[]): string {
  const raw = sanitizeRecallText(messages.map(textOf).join('\n'))
  if (!raw || isPhaticRecallText(raw)) return ''
  // Very short banter (1-3 chars like "你先" / "切") without a question mark or follow-up marker does not
  // need semantic history expansion, avoiding pulling unrelated old memories from prior banter words.
  if (raw.length <= 3 && !/^(?:mem|src|graph)_/.test(raw) && !FOLLOWUP_RE.test(raw) && !/[？?]/.test(raw)) return ''
  if (!/^(?:mem|src|graph)_/.test(raw) && (raw.length < 22 || FOLLOWUP_RE.test(raw))) {
    const snippets: string[] = []
    let inCurrentTurn = true
    for (let seq = Number(agent.session.seq) - 1; seq >= 0 && snippets.length < 3; seq--) {
      const event = agent.session.eventAt(SessionSeq(seq))
      if (!event) continue
      if (inCurrentTurn) {
        if (event.type === 'turn/start') inCurrentTurn = false
        continue
      }
      const rawText = event.type === 'user/message' && spoken(event.data) ? textOf(event.data)
        : event.type === 'assistant/message' ? textOf(event.data.message) : ''
      const text = rawText ? sanitizeRecallText(rawText) : ''
      if (text && !isPhaticRecallText(text)) snippets.unshift(text.slice(0, 140))
    }
    const prior = snippets.join('\n').slice(0, 280).trim()
    if (prior) return `${raw}\n${prior}`
  }
  return raw
}

/** Collect recent source_ids and spoken text keys already verbatim in the current compaction window,
 * so memory recall never self-recalls the conversation's own recent messages as "recalled memories". */
function recentWindowContext(session: Session): { sourceIds: string[]; memoryKeys: string[] } {
  const sourceIds: string[] = []
  const memoryKeys: string[] = []
  const end = Number(session.seq)
  let startSeq = 0
  for (let seq = end - 1; seq >= 0; seq--) {
    const event = session.eventAt(SessionSeq(seq))
    if (event?.type === 'compaction/end' && !event.data.error) {
      startSeq = seq + 1
      break
    }
  }
  const addTextKeys = (text: string) => {
    const norm = text.replace(/\s*\r?\n+\s*/g, ' / ').trim().replace(/\s+/g, ' ')
    if (!norm) return
    memoryKeys.push(`txt:${impressionDigest(norm)}`)
    const canonical = norm.toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '')
    if (canonical) memoryKeys.push(`ntxt:${impressionDigest(canonical)}`)
  }
  let spokenSeen = 0
  for (let seq = end - 1; seq >= startSeq && spokenSeen < 16; seq--) {
    const event = session.eventAt(SessionSeq(seq))
    if (!event) continue
    if (event.type === 'user/message' && spoken(event.data)) {
      spokenSeen += 1
      if (event.data.source.kind === 'kin-channel' && event.data.source.source) {
        sourceIds.push(event.data.source.source)
      }
      const text = textOf(event.data)
      addTextKeys(text)
      const body = stripLineSpeakerPrefixes(text)
      if (body !== text) addTextKeys(body)
    } else if (event.type === 'assistant/message') {
      spokenSeen += 1
      addTextKeys(textOf(event.data.message))
    }
  }
  return { sourceIds, memoryKeys }
}

// Core serializes each memory as one JSON line. Include rests_on in the renderer's
// dependency list so omitted or deduplicated records do not taint unrelated replies.
function memorySources<T extends { rendered_text?: string; text?: string }>(answer: T): T {
  const field = answer.rendered_text !== undefined ? 'rendered_text' : 'text'
  const value = answer[field]
  if (!value?.includes('"rests_on"')) return answer
  const normalized = value.split('\n').map(line => {
    if (!line.startsWith('{')) return line
    const item = JSON.parse(line)
    if (!Array.isArray(item.rests_on)) return line
    return JSON.stringify({ ...item, source_ids: [...new Set([...(item.source_ids ?? []), ...item.rests_on])] })
  }).join('\n')
  return { ...answer, [field]: normalized }
}

export function apply(ctx: Context, options?: { extraExcludedSources?: (sessionId: string) => Iterable<string> }) {
  const { kin } = ctx
  const warn = (what: string) => (error: Error) => ctx.logger('kin').warn('%s: %s', what, error.message)

  // Her conversations on other platforms and the relay tool (contact/preset.ts).
  ctx.plugin(contact)

  // The persona row renders `{{kin_persona}}`; the text lives in the data directory and can change live.
  ctx.effect(() => ctx.systemPrompt.variable('kin_persona', () => kin.persona()), 'kin persona variable')
  ctx.effect(() => ctx.systemPrompt.section({ name: 'kin-presence', order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'), text: PRESENCE }),
    'kin presence guide')

  // Scope-local filter for `preset-kin` chat sessions: hides host-global non-chat tools and agent-scoped CUA
  // tool/prompt bloat without affecting `standard`, `kin-crew`, or `kin-swarm-*` presets (and keeping `codex_image_generate`).
  if (scopeOf(ctx) !== undefined) {
    if (typeof ctx.tools.setRoot === 'function') {
      try {
        const root = new NativeToolRegistry()
        ctx.tools.setRoot({
          register: root.register.bind(root),
          include: root.include.bind(root),
          get: (toolName, scope) => (HIDDEN_HOST_TOOLS.has(toolName) ? undefined : root.get(toolName, scope)),
          getAll: (scope) => root.getAll(scope).filter((tool) => !HIDDEN_HOST_TOOLS.has(tool.name)),
        })
      } catch {
        ctx.tools.restrict?.({ deny: [...HIDDEN_HOST_TOOLS] })
      }
    } else {
      ctx.tools.restrict?.({ deny: [...HIDDEN_HOST_TOOLS] })
    }
    ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
      const result = await next()
      if (!result.sections.some((section) => HIDDEN_PROMPT_SECTIONS.has(section.name))) return result
      return {
        ...result,
        sections: result.sections.filter((section) => !HIDDEN_PROMPT_SECTIONS.has(section.name)),
      }
    })
  }

  ctx.effect(() => ctx.systemPrompt.section({ name: 'kin-reply-envelope', order: KIN_REPLY_ENVELOPE_ORDER, text: () => replyInstruction(kin.nameOf(OWNER)) }), 'kin reply envelope')
  // DSH persists pre-step messages. Keep this snapshot on the request only.
  const resumes = new Map<string, UserMessage>()
  const takeResume = (session: string) => {
    const text = kin.pendingCompactionResume?.get(session)
    if (!text) return
    kin.pendingCompactionResume?.delete(session)
    return createUserMessage({
      source: { kind: 'kin-context', form: 'snapshot', sections: [{ name: 'kin-resume', text }] },
      content: [{ type: 'text', text }],
    })
  }
  ctx.on('agent/request', async ({ agent, turn, step, signal }, next) => {
    const request = await next()
    // Overflow retries re-enter agent/request without another pre-step.
    const resume = takeResume(agent.session.id) ?? resumes.get(agent.session.id)
    resumes.delete(agent.session.id)
    kin.replyTargets.set(agent.session.id, {
      id: `note:${agent.session.id}:${turn}:${step}`, sessionId: agent.session.id, signal,
      ...(resume ? { resume } : {}),
    })
    return request
  })

  guardReplyNoteSaveFailure(ctx)

  // Per-session deduplication for repeated mood/standing/impressions/memories/channel/elsewhere/days/asked/omitted context blocks across turns.
  const feelings = new Map<string, string>()
  const standings = new Map<string, string>()
  const shownImpressions = new Map<string, Map<string, string>>()
  const shownImpressionTexts = new Map<string, Map<string, string>>()
  const shownMemories = new Map<string, Set<string>>()
  const shownOmitted = new Map<string, Set<string>>()
  const shownDays = new Map<string, string>()
  const shownAmbient = new Map<string, AmbientKeys>()
  const shownAsked = new Map<string, string>()
  const receiptsSeen = new Set<string>()
  const shownHere = new Set<string>()
  const shownElsewhere = new Map<string, Set<string>>()
  const hydratedSessions = new Set<string>()
  const INTIMACY_REFRESH_TURNS = 6
  const INTIMACY_REFRESH_MS = 2 * 60 * 60 * 1000
  const INTIMACY_REFRESH_SLOTS = new Set(['intimacy', 'invite', 'style'])
  const hasIntimacyInvite = (text: string) => text.includes('很想和') && text.includes('亲热色色')
  const intimacyTracker = new Map<string, { lastAt: number; turns: number }>()
  const showing = new Map<string, {
    message: string
    feeling?: string
    standing?: string
    impressions?: Record<string, string>
    impressionTexts?: Record<string, string>
    memoryKeys?: string[]
    omittedIds?: string[]
    days?: string
    ambient?: AmbientKeys
    asked?: string
    hasReceipt?: boolean
    here?: boolean
    elsewhereIds?: string[]
  }>()
  const resetSessionHints = (id: string) => {
    feelings.delete(id)
    standings.delete(id)
    shownImpressions.delete(id)
    shownImpressionTexts.delete(id)
    shownMemories.delete(id)
    shownOmitted.delete(id)
    shownDays.delete(id)
    shownAmbient.delete(id)
    shownAsked.delete(id)
    receiptsSeen.delete(id)
    shownHere.delete(id)
    shownElsewhere.delete(id)
    intimacyTracker.delete(id)
    hydratedSessions.delete(id)
  }

  if (kin.onForgot) ctx.effect(() => kin.onForgot(() => {
    resumes.clear()
    for (const id of hydratedSessions) resetSessionHints(id)
    showing.clear()
  }), 'kin recall cache')

  // Hydrate all standing/session dedup hints from the current compaction window on cold restart so warm sessions
  // never re-inject unchanged header, mood, traits, impressions, recalled memories, or other-conversation turns after an app restart.
  const hydrateSessionHints = (session: Session) => {
    if (!hydratedSessions.has(session.id)) {
      const impressions = new Map<string, string>()
      const impressionTexts = new Map<string, string>()
      const memoryKeys = new Set<string>()
      const omittedIds = new Set<string>()
      const elsewhereIds = new Set<string>()
      let mood = ''
      let standing = ''
      let days = ''
      let ambient: AmbientKeys | undefined
      let asked = ''
      let here = false
      let hasReceipt = false
      let seenInviteAt: number | null = null
      let turnsSinceInvite = 0
      const end = Number(session.seq)
      let startSeq = 0
      for (let seq = end - 1; seq >= 0; seq--) {
        const event = session.eventAt(SessionSeq(seq))
        if (event?.type === 'compaction/end' && !event.data.error) {
          startSeq = seq + 1
          break
        }
      }
      for (let seq = startSeq; seq < end; seq++) {
        const event = session.eventAt(SessionSeq(seq))
        if (event?.type !== 'user/message') continue
        if (spoken(event.data)) {
          if (seenInviteAt !== null) turnsSinceInvite += 1
          continue
        }
        if (event.data.source.kind !== 'kin-context') continue
        const source = event.data.source
        if (source.rests?.some((id) => kin.erased?.has(id))) continue
        if (source.receipt) hasReceipt = true
        const body = textOf(event.data)
        if (hasIntimacyInvite(body)) {
          seenInviteAt = event.time ?? 0
          turnsSinceInvite = 0
        }
        if (source.impressions) {
          const renderedBlocks = extractRenderedImpressions(body)
          const byDigest = new Map<string, string>()
          for (const rendered of renderedBlocks) byDigest.set(impressionDigest(rendered), rendered)
          for (const [personId, digest] of Object.entries(source.impressions)) {
            if (typeof digest !== 'string' || !digest) continue
            impressions.set(personId, digest)
            const matched = byDigest.get(digest)
            if (matched) impressionTexts.set(personId, matched)
            else impressionTexts.delete(personId)
          }
        }
        const needLegacy = source.mood === undefined || source.standing === undefined
          || source.here === undefined || source.elsewhereIds === undefined || source.memoryKeys === undefined
          || source.asked === undefined
        const legacy = needLegacy ? extractLegacyContextHints(body) : undefined
        if (source.here || legacy?.here) here = true
        if (typeof source.days === 'string' && source.days) days = source.days
        if (source.ambientKeys) ambient = source.ambientKeys
        if (typeof source.asked === 'string' && source.asked) asked = source.asked
        else if (legacy?.asked) asked = legacy.asked
        if (Array.isArray(source.omittedIds)) {
          for (const id of source.omittedIds) if (typeof id === 'string' && id) omittedIds.add(id)
        }
        if (typeof source.mood === 'string' && source.mood) mood = source.mood
        else if (legacy?.mood) mood = mergeMomentState(mood, legacy.mood)
        if (typeof source.standing === 'string' && source.standing) standing = mergeStandingState(standing, source.standing)
        else if (legacy?.standing) standing = mergeStandingState(standing, legacy.standing)
        if (Array.isArray(source.elsewhereIds)) {
          for (const id of source.elsewhereIds) if (typeof id === 'string' && id) elsewhereIds.add(id)
        } else if (legacy?.hasElsewhere && Array.isArray(source.rests)) {
          for (const id of source.rests) if (typeof id === 'string' && id) elsewhereIds.add(id)
        }
        if (Array.isArray(source.memoryKeys)) {
          for (const key of source.memoryKeys) if (typeof key === 'string' && key) memoryKeys.add(key)
        } else if (legacy?.memoryLines.length) {
          for (const line of legacy.memoryLines) {
            const norm = line.trim().replace(/\s+/g, ' ')
            if (norm) memoryKeys.add(`line:${impressionDigest(norm)}`)
          }
        }
      }
      shownImpressions.set(session.id, impressions)
      if (impressionTexts.size) shownImpressionTexts.set(session.id, impressionTexts)
      if (memoryKeys.size) shownMemories.set(session.id, memoryKeys)
      if (omittedIds.size) shownOmitted.set(session.id, omittedIds)
      if (days) shownDays.set(session.id, days)
      if (ambient) shownAmbient.set(session.id, ambient)
      if (asked) shownAsked.set(session.id, asked)
      if (hasReceipt) receiptsSeen.add(session.id)
      if (mood) feelings.set(session.id, mood)
      if (standing) standings.set(session.id, standing)
      if (here) shownHere.add(session.id)
      if (elsewhereIds.size) shownElsewhere.set(session.id, elsewhereIds)
      if (seenInviteAt !== null) intimacyTracker.set(session.id, { lastAt: seenInviteAt, turns: turnsSinceInvite })
      hydratedSessions.add(session.id)
    }
    return {
      feeling: feelings.get(session.id) ?? '',
      standing: standings.get(session.id) ?? '',
      impressions: shownImpressions.get(session.id) ?? new Map<string, string>(),
      impressionTexts: shownImpressionTexts.get(session.id),
      memories: shownMemories.get(session.id),
      omitted: shownOmitted.get(session.id),
      days: shownDays.get(session.id) ?? '',
      ambient: shownAmbient.get(session.id),
      asked: shownAsked.get(session.id) ?? '',
      elsewhere: shownElsewhere.get(session.id),
    }
  }

  // Compaction ids whose session hints were already reset on the live `session/event`, so replaying
  // `compaction/end` inside `record()` does not wipe post-compaction step-1 hints a second time.
  const resetCompactions = new Set<string>()
  // Per-session serialization queue for `record(agent)` so back-to-back turns never race or double-ingest.
  const recording = new Map<string, Promise<void>>()
  const enqueueRecord = (agent: Agent): Promise<void> => {
    const id = agent.session.id
    const prev = recording.get(id) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(() => record(agent))
    recording.set(id, next)
    const cleanup = () => { if (recording.get(id) === next) recording.delete(id) }
    next.then(cleanup, cleanup)
    return next
  }

  // A compaction DSH just finished is being told to Core, by session: her next recall waits for it, so it reads
  // the new window (what the summary replaced may be offered again) and not the old one's.
  const compacted = new Map<string, Promise<unknown>>()

  // What each session's context blocks rest on (memories and their sources) is tracked on `kin`
  // so both turn pre-step and idle/manual/overflow compaction share one erasure view.
  const restsOf = (session: Session) => kin.restsOf(session)
  const forget = (session: Session) => kin.forget(session)

  /** Core's receipt for a block of memories the session has kept; given again it changes nothing. */
  const acknowledge = (session: Session, event: SessionEvent, receipt: { id: string; epoch: string; marker: string }) =>
    kin.mind.call('context-delivery-ack', {
      session: session.id, ...receipt, actual_session: session.id, verified: true,
      native_at: new Date(event.time).toISOString(), native_item_id: String(event.seq),
    })

  // Before the first step of every turn, and before a later step that brings what someone said while she
  // was busy: what KIN feels and remembers about what was just said.
  // Every block stays in the conversation, so each turn adds only what is new: Core leaves out what it
  // already gave this session, and a fixed budget keeps one turn's share small. Core counts a memory as given
  // only on a receipt: taken up before the block is shown (memories whose sources changed since are not shown),
  // and acknowledged once the session has kept the block (the `session/event` below).
  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    // Only block before `next()` when the session is large enough that auto-compaction could fire in this step;
    // otherwise parallelize `forget()` with `memory-context` below (and `compaction.ts` also syncs before summarizing).
    const meterTokens = step === 1 ? (ctx.get('tokenMeter')?.measure(agent.session, agent.session.requestHeader()).totalTokens ?? 0) : 0
    const checkedBeforeNext = step === 1 && meterTokens >= 64_000
    if (checkedBeforeNext) await forget(agent.session).catch(warn('deleted memories not checked'))
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    const resume = takeResume(agent.session.id)
    if (resume) resumes.set(agent.session.id, resume)
    const { channel, ...scope } = kin.scopeOf(agent.session.id)
    const said = decision.messages.some(spoken)
    const noteRead = () => replyNoteContext(
      agent.session,
      id => kin.mind.call('private-notes', { identifier: id, limit: 1, semantic: false, ...scope }),
      stepId => kin.stepNotes?.get(stepId), kin.sensitiveRefs,
      id => Boolean(kin.messageLinks?.get(id)?.rests),
    )
    if (step !== 1 && !said) {
      const noteContext = await noteRead()
      return noteContext ? { ...decision, messages: [...decision.messages, noteContext] } : decision
    }
    const query = buildRecallQuery(agent, decision.messages)
    const session = agent.session.id
    if (said) kin.timeline.mark(session, 'step')
    await compacted.get(session)
    let receipt: { id: string; epoch: string; marker: string } | undefined
    let rests: string[] = []
    let feeling: string | undefined
    let moodEmitted = false
    let standingText: string | undefined
    let standingEmitted = false
    let emittedImpressions: Record<string, string> | undefined
    let emittedImpressionTexts: Record<string, string> | undefined
    let emittedMemoryKeys: string[] = []
    let emittedOmittedIds: string[] = []
    let elsewhere: DialogueTurn[] = []
    let elsewhereSeenIds: string[] = []
    const recentInWindow = recentWindowContext(agent.session)
    const excludeSources = [...new Set([
      ...decision.messages.flatMap((message) => (message.source.kind === 'kin-channel' && message.source.source ? [message.source.source] : [])),
      ...(step > 1 && kin.lastSources.get(session) ? [kin.lastSources.get(session)!] : []),
      ...recentInWindow.sourceIds,
      ...(options?.extraExcludedSources?.(session) ?? []),
      ...(kin.excludedSourcesOf?.(session) ?? []),
    ])]
    const excludeSet = excludeSources.length ? new Set(excludeSources) : undefined
    const hints = hydrateSessionHints(agent.session)
    const effectiveShownMemories = recentInWindow.memoryKeys.length
      ? new Set([...(hints.memories ?? []), ...recentInWindow.memoryKeys])
      : hints.memories
    const impressionsSeen = hints.impressions
    const seenElsewhere = hints.elsewhere
    const recallBudget = impressionsSeen.size && standings.has(session) && receiptsSeen.has(session) ? 1800 : 4000
    const [noteContext, recalled] = await Promise.all([
      noteRead(),
      kin.mind.call('memory-context', { query, purpose: 'chat', mode: 'light', budget: recallBudget, session, ...scope,
        ...(excludeSources.length ? { exclude_source_ids: excludeSources } : {}),
        ...(channel !== 'own' && said ? { recent_dialogue: 'other-conversations' } : {}) })
        .then(async (answer) => {
          const filtered = filterElsewhere(answer.recent_dialogue ?? [], seenElsewhere)
          elsewhere = filtered.turns
          elsewhereSeenIds = filtered.seenIds
          const tracked = intimacyTracker.get(session)
          // With kin-context prepended ahead of the turn's spoken message, `tracked.turns` already includes
          // the spoken message of the turn that received the invite, so turn N+6 hits `tracked.turns === 6`.
          const pendingTurns = tracked ? tracked.turns : 0
          const refreshMomentSlots = tracked
            && (pendingTurns >= INTIMACY_REFRESH_TURNS || Date.now() - tracked.lastAt >= INTIMACY_REFRESH_MS)
            && hasIntimacyInvite(String(answer.moment ?? ''))
            ? INTIMACY_REFRESH_SLOTS
            : undefined
          const rendered = renderContext(memorySources(answer), kin.dimensions(), kin.nameOf, {
            shown: hints.feeling,
            shownStanding: hints.standing,
            shownImpressions: impressionsSeen,
            ...(hints.impressionTexts ? { shownImpressionTexts: hints.impressionTexts } : {}),
            shownMemories: effectiveShownMemories,
            shownOmitted: hints.omitted,
            impressionKey: impressionDigest,
            memoryKey: impressionDigest,
            ...(excludeSet ? { excludeSources: excludeSet } : {}),
            ...(refreshMomentSlots ? { refreshMomentSlots } : {}),
          })
          if (rendered.text && answer.injection?.state === 'prepared') {
            const { id, epoch, marker } = answer.injection
            const begun = await kin.mind.call('context-delivery-begin', { session, epoch, id })
            if (!begun.acquired) return ''
            receipt = { id, epoch, marker }
          }
          feeling = rendered.moodState
          moodEmitted = Boolean(rendered.moodEmitted)
          standingText = rendered.standingState
          standingEmitted = Boolean(rendered.standingEmitted)
          if (rendered.emittedImpressions.size) {
            emittedImpressions = Object.fromEntries(
              [...rendered.emittedImpressions.entries()].map(([personId, text]) => [personId, impressionDigest(text)]),
            )
            emittedImpressionTexts = Object.fromEntries(rendered.emittedImpressions.entries())
          }
          emittedMemoryKeys = rendered.emittedMemoryKeys
          emittedOmittedIds = rendered.emittedOmittedIds
          rests = rendered.rests
          return rendered.text
        })
        .catch((error) => (warn('recall skipped')(error), '')),
      !checkedBeforeNext && forget(agent.session).catch(warn('deleted memories not checked')),
    ])
    const withNotes = (messages: UserMessage[]) => noteContext ? [noteContext, ...messages] : messages
    // What was just said joins her memory now: after her recall, so it is not recalled back to her, and
    // before she answers, so what she does with it this turn (a plan made of it, a reply held back) can name it.
    const source = await hear(session, decision.messages).catch((error) => (warn('not recorded yet')(error), ''))
    if (source) kin.lastSources.set(session, source)
    if (said) kin.timeline.mark(session, 'recalled')
    const needHere = step === 1 && !shownHere.has(session)
    // Her own conversation (her outings, her making, the routines she set herself) reaches no one.
    const here = needHere && (channel === 'own' ? '（当前对话：你自己的对话，这里说的话不会发给任何人）'
      : `（当前对话：${kin.nameOf(scope.recipient_person_id)}（${channel === 'app' ? '桌面' : PLATFORMS[channel] ?? channel}，${scope.recipient_person_id.startsWith('group:') ? '群聊' : '私聊'}））`)
    // A turn nobody here started (a reminder come due, word of handed-out work) may find the person elsewhere:
    // when and where they last spoke is hers to weigh (kin_tell reaches them there).
    const last = step === 1 && !said && channel !== 'own' ? ctx.get('kinContact')?.heardFrom(scope.recipient_person_id) : undefined
    const page = scope.recipient_person_id !== OWNER || !kin.seen() ? ''
      : Date.now() - kin.seen() < 90_000 ? '；你的桌面页面此刻正开在对方面前' : `；对方上一次打开你的桌面页面是 ${when(kin.seen())}`
    const away = last && `（这一轮不是对方开口引起的。对方上一次说话是 ${when(last.at)}，在${last.where}${page}。）`
    // How the work she handed out from here has moved since she last heard (steward/work.ts), so she need not go and look.
    const work = ctx.get('kinSteward')?.brief(session)
    // The stretch of days she is in (a trip of the owner's, an exam week), as her calendar has it.
    const rawDays = (step === 1 && ctx.get('kinCalendar')?.current()) || ''
    const days = rawDays && rawDays !== hints.days ? rawDays : ''
    const ownerPrivate = kin.ownerPrivate?.(session) ?? (scope.recipient_person_id === OWNER && channel !== 'own')
    const sky = step === 1 ? ctx.get('kinAmbient')?.cachedPrompt?.(session, !ownerPrivate) : undefined
    const keys = { weather: sky?.weather ?? '', astronomy: sky?.astronomy ?? '',
      health: step === 1 && ownerPrivate ? kin.phoneHealth?.() ?? '' : '' }
    const ambient = (['weather', 'astronomy', 'health'] as const)
      .map(key => keys[key] !== hints.ambient?.[key] ? keys[key] : '').filter(Boolean).join('\n')
    if (step === 1 && !ambient && hints.ambient) shownAmbient.set(session, keys)
    // They asked her to leave them be for a while: she may be here on a reminder, and they may be the one to take it back.
    const wait = step === 1 && channel !== 'own' && ctx.get('kinContact')?.askedToWait(scope.recipient_person_id)
    const rawAsked = wait ? `（对方说过先别打扰，到 ${wait} 为止。）` : ''
    const asked = rawAsked && rawAsked !== hints.asked ? rawAsked : ''
    if (step === 1 && !rawDays && hints.days) shownDays.delete(session)
    if (step === 1 && !rawAsked && hints.asked) shownAsked.delete(session)
    const continuity = elsewhere.length ? '和这个人在其他对话里最近的记录（按原时间）：\n'
      + elsewhere.map(turn => dialogueLine({ ...turn, text: turn.text.slice(0, 500) }, kin.nameOf(scope.recipient_person_id))).join('\n') : ''
    const dependencies = [...new Set([...rests, ...elsewhere.map(turn => turn.source_id)])]
    const context = [here, days, ambient, away, asked, recalled, continuity, work].filter(Boolean).join('\n')
    const text = context
    if (!text) {
      if (feeling !== undefined && feeling !== hints.feeling) {
        if (feeling) feelings.set(session, feeling)
        else feelings.delete(session)
      }
      return { ...decision, messages: withNotes(decision.messages) }
    }
    const block = createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'kin-context', form: 'snapshot', sections: [{ name: 'kin-context', text }],
        ...(recalled && receipt ? { receipt } : {}),
        ...(dependencies.length ? { rests: dependencies } : {}),
        ...(recalled && emittedImpressions ? { impressions: emittedImpressions } : {}),
        ...(recalled && moodEmitted && feeling ? { mood: feeling } : {}),
        ...(recalled && standingEmitted && standingText ? { standing: standingText } : {}),
        ...(needHere ? { here: true } : {}),
        ...(days ? { days } : {}),
        ...(ambient ? { ambient, ambientKeys: keys } : {}),
        ...(asked ? { asked } : {}),
        ...(elsewhereSeenIds.length ? { elsewhereIds: elsewhereSeenIds } : {}),
        ...(recalled && emittedMemoryKeys.length ? { memoryKeys: emittedMemoryKeys } : {}),
        ...(recalled && emittedOmittedIds.length ? { omittedIds: emittedOmittedIds } : {}),
      },
    })
    showing.set(session, {
      message: block.id,
      ...(feeling !== undefined ? { feeling } : {}),
      ...(standingText !== undefined ? { standing: standingText } : {}),
      ...(recalled && emittedImpressions ? { impressions: emittedImpressions } : {}),
      ...(recalled && emittedImpressionTexts ? { impressionTexts: emittedImpressionTexts } : {}),
      ...(recalled && emittedMemoryKeys.length ? { memoryKeys: emittedMemoryKeys } : {}),
      ...(recalled && emittedOmittedIds.length ? { omittedIds: emittedOmittedIds } : {}),
      ...(days ? { days } : {}),
      ...(ambient ? { ambient: keys } : {}),
      ...(asked ? { asked } : {}),
      ...(recalled && receipt ? { hasReceipt: true } : {}),
      ...(needHere ? { here: true } : {}),
      ...(elsewhereSeenIds.length ? { elsewhereIds: elsewhereSeenIds } : {}),
    })
    // Place background context BEFORE the user's new spoken message(s) so the model's final user message
    // is always what the person just said, never a recalled memory or state snapshot.
    return { ...decision, messages: withNotes([block, ...decision.messages]) }
  }, { prepend: true })

  // The session has kept a block of her memories: Core counts them as given to this session from now, so a
  // later step of this very turn is not offered them again (`record` gives the same receipt again at the end of
  // the turn, which is what makes it sure). And a compaction that just finished is told to Core at once.
  ctx.on('session/event', (session, event) => {
    if (event.type === 'compaction/end' && !event.data.error) {
      resetCompactions.add(event.data.compactionId)
      resetSessionHints(session.id)
      compacted.set(session.id, kin.mind.call('memory-compact-ack', {
        session: session.id, actual_session: session.id, epoch: event.data.compactionId, completed: true,
      }).catch(warn('compaction not told to her mind yet')))
    }
    // Keep resting ids and compaction summaries synchronized with the session log.
    restsOf(session)
    if (event.type === 'user/message' && spoken(event.data)) {
      const tracked = intimacyTracker.get(session.id)
      if (tracked) tracked.turns += 1
      return
    }
    if (event.type !== 'user/message' || event.data.source.kind !== 'kin-context') return
    if (hasIntimacyInvite(textOf(event.data))) {
      intimacyTracker.set(session.id, { lastAt: event.time ?? Date.now(), turns: 0 })
    }
    const shown = showing.get(session.id)
    if (shown && shown.message === event.data.id) {
      if (shown.feeling !== undefined) {
        if (shown.feeling) feelings.set(session.id, shown.feeling)
        else feelings.delete(session.id)
      }
      if (shown.standing) standings.set(session.id, shown.standing)
      if (shown.impressions) {
        let seen = shownImpressions.get(session.id)
        if (!seen) shownImpressions.set(session.id, seen = new Map())
        for (const [personId, digest] of Object.entries(shown.impressions)) seen.set(personId, digest)
      }
      if (shown.impressionTexts) {
        let seen = shownImpressionTexts.get(session.id)
        if (!seen) shownImpressionTexts.set(session.id, seen = new Map())
        for (const [personId, text] of Object.entries(shown.impressionTexts)) seen.set(personId, text)
      }
      if (shown.memoryKeys?.length) {
        let seen = shownMemories.get(session.id)
        if (!seen) shownMemories.set(session.id, seen = new Set())
        for (const key of shown.memoryKeys) seen.add(key)
      }
      if (shown.omittedIds?.length) {
        let seen = shownOmitted.get(session.id)
        if (!seen) shownOmitted.set(session.id, seen = new Set())
        for (const id of shown.omittedIds) seen.add(id)
      }
      if (shown.days) shownDays.set(session.id, shown.days)
      if (shown.ambient) shownAmbient.set(session.id, shown.ambient)
      if (shown.asked) shownAsked.set(session.id, shown.asked)
      if (shown.hasReceipt) receiptsSeen.add(session.id)
      if (shown.here) shownHere.add(session.id)
      if (shown.elsewhereIds?.length) {
        let seen = shownElsewhere.get(session.id)
        if (!seen) shownElsewhere.set(session.id, seen = new Set())
        for (const id of shown.elsewhereIds) seen.add(id)
      }
      showing.delete(session.id)
    }
    if (event.data.source.receipt) acknowledge(session, event, event.data.source.receipt).catch(warn('recall receipt not kept yet'))
  })

  // When a turn settles, what was said joins KIN's memory, in log order.
  // Her background work waits while she is replying, and looks again once she has.
  ctx.on('agent/status', ({ agent, status }) => {
    // DSH fixes a step's model before agent/request; select her lane when the turn starts.
    if (status === 'running') agent.model.select({ provider: PROVIDER, model: 'chat' })
    kin.replying(agent.session.id, status === 'running')
    if (status !== 'idle') return
    resumes.delete(agent.session.id)
    kin.pendingCompactionResume?.delete(agent.session.id)
    kin.replyTargets.delete(agent.session.id)
    kin.sensitiveSourceIds?.delete(agent.session.id)
    kin.timeline.rest(agent.session.id, kin.channelOf(agent.session.id) !== 'app')
    void enqueueRecord(agent).then(() => kin.nudge(), warn('recording failed'))
  })

  // Her reply timeline: what the owner types in the app begins one as it enters her inbox (a platform's
  // arrivals begin theirs in contact/conversations.ts), and her first word is the first text she streams.
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (message.source.kind === 'user') kin.timeline.begin(agent.session.id, kin.scopeOf(agent.session.id).conversation_key)
  })
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type === 'chunk' && frame.chunk.type === 'text-delta' && frame.chunk.text) kin.timeline.mark(agent.session.id, 'spoke')
  })

  // Messages heard as their turn started (by message id, which is how Core knows them), not to be taken in twice.
  const taken = new Set<string>()

  const isRegularFile = (filePath: string) => {
    try { return existsSync(filePath) && statSync(filePath).isFile() } catch { return false }
  }

  const recordMessageAttachments = (
    session: string, messageId: string, at: string, sourceId: string,
    content: readonly { type: string; attachment?: any }[],
  ) => {
    const scope = kin.scopeOf(session)
    for (const [idx, att] of attachmentPathsOf(content, ctx.get('attachments')).entries()) {
      if (!isRegularFile(att.path)) continue
      void kin.mind.call('runtime-event', {
        id: `${messageId}:file:${idx}`, kind: 'artifact-observed', at, session,
        speaker_person_id: OWNER, actor: OWNER, input_source_ids: [sourceId],
        artifact: { path: att.path, ...(att.name ? { name: att.name } : {}) },
        text: `收到${att.kind === 'image' ? '图片' : '文件'}：${att.path}`, no_appraisal: true, ...scope,
      }).catch(warn('attachment observation not recorded'))
    }
  }

  /** The owner's words join her memory; what came from a channel already did as it arrived. */
  async function hear(session: string, messages: UserMessage[]) {
    let source = ''
    const store = ctx.get('attachments')
    for (const message of messages) {
      if (message.source.kind === 'kin-channel') {
        source = message.source.source
        continue
      }
      const text = spoken(message) ? typed(message, store) : ''
      if (!text) continue
      const at = new Date().toISOString()
      ;({ source_id: source } = await kin.mind.call('ingest', {
        id: message.id, text, at, session, speaker_person_id: OWNER, ...kin.scopeOf(session),
      }))
      kin.linkMessage?.(message.id, { owner: true, sourceId: source })
      recordMessageAttachments(session, message.id, at, source, message.content)
      taken.add(message.id)
    }
    return source
  }

  async function record(agent: Agent) {
    const session = agent.session
    const end = Number(session.seq)
    const scope = kin.scopeOf(session.id)
    const store = ctx.get('attachments')
    for (let seq = kin.recorded(session.id); seq < end; seq++) {
      const event = session.eventAt(SessionSeq(seq))
      const at = event && new Date(event.time).toISOString()
      const id = `${session.id}:${seq}`
      if (event?.type === 'user/message' && event.data.source.kind === 'user') {
        const text = typed(event.data, store)
        if (text && !taken.delete(event.data.id)) {
          const { source_id } = await kin.mind.call<{ source_id: string }>('ingest', { id: event.data.id, text, at, session: session.id, speaker_person_id: OWNER, ...scope })
          kin.linkMessage?.(event.data.id, { owner: true, sourceId: source_id })
          recordMessageAttachments(session.id, event.data.id, at!, source_id, event.data.content)
        }
      } else if (event?.type === 'tool/result' && !event.data.message.isError) {
        const found = attachmentPathsOf(event.data.message.content, store).filter((att) => isRegularFile(att.path))
        for (const [idx, att] of found.entries()) {
          await kin.mind.call('runtime-event', {
            id: `${id}:artifact:${idx}`, kind: 'artifact-created', at, session: session.id,
            artifact: { path: att.path, ...(att.name ? { name: att.name } : {}) },
            text: `对话工具生成的${att.kind === 'image' ? '图片' : '文件'}：${att.path}`, no_appraisal: true, ...scope,
          }).catch(warn('tool artifact not recorded'))
        }
      } else if (event?.type === 'user/message' && event.data.source.kind === 'kin-context' && event.data.source.receipt) {
        // A receipt Core itself refuses (its window has moved on, the record is gone) is let go; one her mind
        // could not take just now stops here and is given again when the next turn settles.
        await acknowledge(session, event, event.data.source.receipt).catch((error: Error) => {
          if (!(error instanceof MindError) || !error.detail.error || error.detail.error === 'OperationalError') throw error
          warn('recall receipt refused')(error)
        })
      } else if (event?.type === 'assistant/message') {
        const text = textOf(event.data.message)
        const messageId = event.data.message.id
        kin.linkMessage?.(messageId, { observation: id })
        if (text && !kin.erased.has(messageId) && !kin.erased.has(id)) {
          const receipt = await kin.mind.call<{ source_id?: string }>('observe', {
            id, text, at, ...scope, include_source_id: true,
          })
          if (receipt?.source_id) await kin.observed?.(messageId, id, receipt.source_id)
        }
      } else if (event?.type === 'compaction/end' && !event.data.error) {
        // DSH summarized the older turns, the recall blocks in them included: Core may offer those
        // memories again, and her mood is worth saying once more (unless already reset live).
        await kin.mind.call('memory-compact-ack', {
          session: session.id, actual_session: session.id, epoch: event.data.compactionId, completed: true,
        })
        if (!resetCompactions.delete(event.data.compactionId)) resetSessionHints(session.id)
      }
      kin.markRecorded(session.id, seq + 1)
    }
  }

  // Handing the owner's work to DSH workers and keeping track of it (steward/).
  ctx.plugin(steward)

  if (kin.compactionArchives) ctx.tools.register(defineTool({
    name: 'kin_archive_read',
    description: '按摘要里的归档路径查原文，可按行搜索、分页。',
    parameters: {
      path: { type: 'string', required: true }, grep: { type: 'string' },
      offset: { type: 'integer' }, limit: { type: 'integer' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const page = kin.compactionArchives?.readArchive(args, rests => {
        if (exec.callId && rests.length) kin.linkMessage(exec.callId, { rests })
      })
      if (!page) throw new Error('归档暂时不可用')
      return page.lines.join('\n') + (page.truncated ? `\n（下一页 offset=${(args.offset ?? 0) + page.lines.length}）` : '')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'kin_recall',
    description: '回想和某件事、某个人、某段时间有关的记忆，连同你当时心里记下的；每条带着是谁说的、跟谁说的、哪天说的，和它的编号。'
      + '当前对话里已经给过你的不用再查；对方问起很久以前的事、或你想确认细节时再用。'
      + '有人说你记错了，或你自己发现记错了：用它找到那条，再用 correct_memory 把它改对。',
    parameters: {
      about: { type: 'string', required: true, description: '想回想的内容，用自然语言描述' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      // Tool results have no kin-context.rests. Keep the dependencies in each note's reference.
      const session = exec.agent?.session.id ?? ''
      const { channel: _channel, ...scope } = kin.scopeOf(session)
      const about = kin.sensitiveRefs?.resolveText(args.about).text ?? args.about
      const [answer, { notes }] = await Promise.all([
        kin.mind.call('memory-context', { query: about, ...RECALL, session, ...scope }),
        kin.mind.call<{ notes: PrivateNote[] }>('private-notes', { query: about, limit: 3, ...scope }),
      ])
      const mine = notes.map(note => `- ${stamp(note.at)}：${noteText(note, kin.sensitiveRefs)}`)
      const hints = exec.agent?.session ? hydrateSessionHints(exec.agent.session) : undefined
      const rendered = renderContext(memorySources(answer), kin.dimensions(), kin.nameOf, {
        ids: true,
        explicit: true,
        ...(hints ? {
          shown: hints.feeling,
          shownStanding: hints.standing,
          shownImpressions: hints.impressions,
          ...(hints.impressionTexts ? { shownImpressionTexts: hints.impressionTexts } : {}),
          impressionKey: impressionDigest,
        } : {}),
      })
      const rests = [...new Set([...rendered.rests, ...notes.flatMap(noteSources)])]
      if (rests.length && exec.callId) kin.linkMessage?.(exec.callId, { rests })
      const memories = rendered.text
      return [memories, mine.length ? '你当时心里记下的（只有你自己知道）：\n' + mine.join('\n') : '']
        .filter(Boolean).join('\n') || '没想起什么相关的。'
    },
  }))

  // Her calendar, the same gathering her page shows the owner (calendar.ts).
  ctx.tools.register(defineTool({
    name: 'kin_calendar',
    description: '翻翻你的日程，和对方在你页面的日历上看到的是同一份：这几天里定了时间的事（提醒、今日打算、你给自己定的打算、晚点要回的话、信拆开的日子、计划的步骤）、记着的一段日子和纪念日、'
      + '已经做过的（日记、梦、出门、帮手做完的活、你主动发出的话），和还没做的（计划、帮手手头的活、心愿、约好的事）。'
      + '对方问起安排、哪天做过什么、还有什么没做时用。',
    parameters: {
      from: { type: 'string', description: '从哪天看起，YYYY-MM-DD；不填就是今天' },
      days: { type: 'integer', description: '看几天；不填看 7 天' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const today = new Date()
      const from = args.from ? new Date(args.from + 'T00:00:00') : new Date(today.getFullYear(), today.getMonth(), today.getDate())
      if (Number.isNaN(from.getTime())) return '日期写成 2026-01-31 这样。'
      const to = new Date(from)
      to.setDate(from.getDate() + Math.min(62, Math.max(1, args.days ?? 7)))
      const calendar = ctx.get('kinCalendar')
      return calendar ? agenda(await calendar.items(from, to)) : '日程现在读不出来。'
    },
  }))

  // Compact callnames/nicknames tool: lets Kin save newly coined nicknames or context-specific address terms.
  ctx.tools.register(defineTool({
    name: 'kin_callnames',
    description: '记下或更新某个熟人的外号/称号，或者在另一个人/群面前提起他时怎么称呼。仅在刚起出值得长留的新外号或明确约定新称呼时调用，平时别乱改。',
    parameters: {
      person: { type: 'string', required: true, description: '目标联系人名字或 person:* 编号' },
      action: { type: 'string', required: true, description: 'add_nickname | remove_nickname | set_called_as | clear_called_as' },
      value: { type: 'string', description: '外号/称号或称呼短词（clear_called_as 可不填）' },
      in_front_of: { type: 'string', description: '仅 set_called_as / clear_called_as 必填：在谁（人名或编号）面前提起时这样叫' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const contactSvc = ctx.get('kinContact')
      if (!contactSvc) return '联系人目录暂时不可用。'
      const action = String(args.action ?? '').trim()
      if (!['add_nickname', 'remove_nickname', 'set_called_as', 'clear_called_as'].includes(action)) {
        return 'action 只能填 add_nickname、remove_nickname、set_called_as 或 clear_called_as。'
      }
      try {
        return contactSvc.updateCallnames({
          person: String(args.person ?? ''),
          action: action as 'add_nickname' | 'remove_nickname' | 'set_called_as' | 'clear_called_as',
          ...(args.value !== undefined ? { value: String(args.value) } : {}),
          ...(args.in_front_of !== undefined ? { in_front_of: String(args.in_front_of) } : {}),
        })
      } catch (error) {
        return (error as Error).message
      }
    },
  }))

  // Marking a stretch of days on her calendar, and routines of her own (calendar-tools.ts).
  ctx.plugin(calendarTools)

  // Her own tools in conversation: plans, holding a reply back, notes to herself, a change to who she is.
  ctx.plugin(talk)

  // Optional external Streamable HTTP MCP bridges configured in `<dataDir>/mcp-bridges.json`.
  ctx.plugin(scopedBridgePreset)
  ctx.plugin(wechatArchivePreset)
}
