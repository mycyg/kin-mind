/**
 * A message she might send on her own, drafted as herself (contact-draft.mjs): her persona, what she feels
 * and remembers in this person's own view, their recent talk, and the wishes that are ready, on her chat lane.
 * Whether to send, wait or let it go is hers; nothing here makes up a topic or a phrase. A draft that fails or
 * says nothing usable is tried once more, on the chat lane's next route.
 */
import { BlockAssembler, ReasoningEffortId, type RequestMessage } from '@deepseek-ai/dsh-llm'
import type { Host, Scope } from '../index.js'
import { PROVIDER, type Lane, type Route } from '../models.js'
import { renderContext, stamp } from '../render.js'
import { PLATFORMS } from './conversations.js'
import { coarseAmbient } from '../ambient.js'
import { DEFAULT_OWNER_NAME, isGroup, OWNER, ownerOf, ownersLabelOf } from './people.js'

export interface DialogueTurn {
  role: string; text: string; occurred_at: string; channel?: string; origin?: string
  kind?: string; state?: string; recipient_person_id?: string; source_id: string
}

export function dialogueLine(turn: DialogueTurn, who: string) {
  const place = PLATFORMS[turn.channel ?? ''] ?? (turn.channel === 'app' ? '桌面' : '')
  const speaker = turn.role === 'user' ? who : turn.origin === 'contact' ? '你主动联系对方' : '你'
  return `${stamp(turn.occurred_at)} ${place} ${speaker}：${turn.text}`
}

export interface AttachableFile {
  path: string
  name: string
  kind: 'image' | 'file' | 'video'
  creation_title?: string
  finished_at?: string
}

export interface ShareableLink {
  url: string
  title: string
  topic?: string
}

export interface Decision {
  action: 'send' | 'wait' | 'abandon'
  bubbles: string[]
  desire_ids?: string[]
  reason: string
  condition?: 'time' | 'new_evidence' | 'owner_reply' | 'review'
  retry_after_seconds?: number
  /** What she shares that Core keeps a record of (findings), as the sharing ledger names it. */
  references?: unknown[]
  /** Optional sticker meaning to attach one matching sticker from her meme library. */
  sticker?: string
  /** Optional host-verified creation/artifact paths chosen strictly from `occasion.files` to attach with the message. */
  files?: string[]
}

export interface Occasion {
  /** Who it would go to, as she knows them. */
  who: string
  scope: Scope
  /** The ready wishes she may act on (Core's claim), or none for a group she may chime into. */
  wishes: Record<string, unknown>[]
  /** Sends of unknown outcome she should know about. */
  unknown?: unknown[]
  /** A group's talk she has not answered. */
  group?: string[]
  /** Host-verified creation/artifact files that may be attached directly if she wants to share them. */
  files?: AttachableFile[]
  /** Host-verified original public URLs from related explorations that she may optionally share as bare links. */
  links?: ShareableLink[]
}

const WAIT = { min: 300, max: 259_200 }
const NAMED = /\b(?:src|mem)_[0-9a-f]{32}\b/g

export const INSTRUCTIONS = `眼下没人在等你回话。下面有你此刻的状态、想起来的事、跟对方最近聊过的话，还有准备好的联系愿望。要不要开口、怎么说，完全由你决定。

想发就用平时发微信的口吻，轻快、短促（通常一两条短气泡，每句几字到三四十字就够，别写成小作文）。可以吐槽、开玩笑、撒娇、聊刚做过的梦、逛到的趣事、做的小作品，或者就她最近折腾的工作丢一句建议或毒舌调侃；不必总落回重复的起居打卡。日常小不适或随口关心问过一两次、或隔了一两天对方已照常聊别的，就自然翻篇别反复追问；提往事时留意原时间，别把前天的事说成今天早上。
眼下没特别想说的或时机不对，选 wait（condition 可填 time 配 retry_after_seconds，或 owner_reply / new_evidence / review）；真不想做了就 abandon。
如果分享了带 activity_ref 的出门发现/活动或 finding（unit_id、version），send 里可附可选 "references"；想顺手配一张表情包可加可选 "sticker" 写表情意思；如果下面列出了可随手附发的手作产物且你想一起发给对方看，可加可选 "files" 数组（只填列表里给出的 path，最多 3 个），没用到就不写。如果聊到出门逛到的具体趣事、文章或视频且下面列出了核验过的原始链接，想让对方顺手点开看上下文时可以把对应裸链接单独换行放进气泡里（微信和飞书发纯文本，别套 Markdown 括号，也别编列表外的网址）。

最后只输出一个 JSON 对象：
{"action":"send","bubbles":["……"],"desire_ids":["回应的愿望 id，不写表示全部"],"references":[{"activity_ref":{}}],"sticker":"可选表情意思","files":["可选手作产物路径"]}
{"action":"wait","condition":"review","reason":"……"}
{"action":"abandon","reason":"……"}`

const GROUP = `群里有人在聊天，没有人 @ 你。想自然地接一句就接，不想就等；不必一条条回，拿不准就不说。只属于某个人的私事不在群里讲。`

export function ownerPrivateDraftHint(ownerName = DEFAULT_OWNER_NAME): string {
  const who = ownerName.trim() || DEFAULT_OWNER_NAME
  return `面对${who}时，平时像松弛独立又有主见的伴侣一样自然搭话——拌嘴吐槽、吃醋、分享刚做过的梦、逛到的好玩东西、小作品，或就她最近电脑里忙活的事丢一句建议或毒舌调侃；只有此刻状态里真的心痒或气氛到位（且不在冷却期）时，才顺势坏心眼言语挑逗和直白撩拨（不只停在要亲亲），三言两语像微信一样轻快；眼下没什么想说的，选 wait 留白也很好。`
}

export function coOwnerPrivateDraftHint(targetName: string, ownersLabel = DEFAULT_OWNER_NAME): string {
  const who = targetName.trim() || DEFAULT_OWNER_NAME
  const owners = ownersLabel.trim() || who
  return `面对${who}（${owners}里的一位）时，不用端着客套，像亲近自家人或铁伙伴一样自然搭话——拌嘴打趣、分享日常八卦、刚做过的梦、逛到的好玩东西或刚做好的手作小作品，三言两语像微信一样轻快自然；眼下没什么想说的，选 wait 留白也很好。`
}

export function companionPrivateDraftHint(ownersLabel = DEFAULT_OWNER_NAME): string {
  const owners = ownersLabel.trim() || DEFAULT_OWNER_NAME
  return `面对熟悉亲近的联系人时，不用端着客套，也别老是只顾着问吃没吃、睡没睡或叮嘱喝热水；像铁哥们或熟人一样随手分享日常八卦、刚逛到的好玩事、奇奇怪怪的梦，或者拉着对方一起吐槽${owners}/打小报告、发张梗图打招呼，一两条短气泡轻快自然地搭话；眼下实在没兴致或刚聊过，选 wait 留白也很好。`
}

export const OWNER_PRIVATE_DRAFT_HINT = ownerPrivateDraftHint()
export const COMPANION_PRIVATE_DRAFT_HINT = companionPrivateDraftHint()

export async function draft(host: Host, occasion: Occasion): Promise<{ decision: Decision; shown: string[] }> {
  const kin = host.ctx.get('kin')!
  const topic = occasion.wishes.map((wish) => wish.topic ?? wish.content ?? '').join('\n') || occasion.group?.join('\n') || ''
  const { channel: _channel, ...scope } = occasion.scope
  const memory = await host.mind.call('memory-context', { query: topic, purpose: 'proactive', mode: 'light', budget: 6000, recent_dialogue: 'recipient', ...scope })
  // Only this conversation's own talk: what she and someone else said stays with them.
  const recent = ((memory.recent_dialogue ?? []) as DialogueTurn[])
    .filter((turn) => (turn.recipient_person_id ?? OWNER) === occasion.scope.recipient_person_id && turn.text)
    .slice(-12).map((turn) => dialogueLine(turn, occasion.who))
  const privateView = scope.recipient_person_id === OWNER && !occasion.group
  const externalSummary = await host.ctx.get('kinMcpBridges')?.backgroundSummary(!privateView)
    .catch((error: Error) => (host.log(`contact draft external_context: ${error.message}`), '')) ?? ''
  const weather = host.ctx.get('kinAmbient')
  const ambientLine = await (privateView
    ? weather?.promptLine('draft') : weather?.snapshot?.().then(coarseAmbient))?.catch(() => '') ?? ''
  const facts = [
    `现在是 ${new Date().toLocaleString('zh-CN', { hour12: false })}。对方是${occasion.who}。`,
    host.ctx.get('kinCalendar')?.current() ?? '',
    ambientLine,
    externalSummary ? '此刻外部状态参考（仅作背景留意，注意同步时间与日期，别把旧记录或暂无同步当成此刻，对方勿扰/息屏或没必要时不必硬提）：\n' + externalSummary : '',
    renderContext(memory, kin.dimensions(), kin.nameOf).text,
    recent.length ? '你们最近的对话：\n' + recent.join('\n') : '',
    occasion.wishes.length ? '此刻准备好的联系念头（由你挑）：' + JSON.stringify(occasion.wishes.map((wish) => ({
      id: wish.id,
      ...(wish.topic ? { topic: wish.topic } : {}),
      ...(wish.content ? { content: wish.content } : {}),
      ...(wish.created_at ? { created_at: stamp(String(wish.created_at)) } : {}),
      ...(wish.recipient_person_id ? { recipient_person_id: wish.recipient_person_id } : {}),
      ...(wish.activity_ref ? { activity_ref: wish.activity_ref } : {}),
      ...(Array.isArray(wish.delivery_artifacts) && wish.delivery_artifacts.length ? { delivery_artifacts: wish.delivery_artifacts } : {}),
    }))) : '',
    occasion.files?.length ? '可随手附发给对方的近期手作产物（仅当你这次想顺手分享作品时，在 JSON 的 "files" 里填对应 path，最多 3 个；不想附文件就不写）：' + JSON.stringify(occasion.files.map((item) => ({
      path: item.path,
      name: item.name,
      kind: item.kind,
      ...(item.creation_title ? { creation_title: item.creation_title } : {}),
      ...(item.finished_at ? { finished_at: stamp(item.finished_at) } : {}),
    }))) : '',
    occasion.links?.length ? '这次提到的探索里核验过的原始链接（仅当你聊到对应具体帖子、文章、教程或视频、想让对方能顺手点开看上下文时，直接把对应的裸链接单独换行放进气泡里；别套 Markdown 括号，也别编列表外的网址；纯闲聊或没合适出处就不带）：' + JSON.stringify(occasion.links.map((item) => ({
      title: item.title,
      url: item.url,
    }))) : '',
    occasion.unknown?.length ? '结果还没确认的消息（可能已经送到，会按原来的编号核对，不要换个说法再发一遍）：' + JSON.stringify(occasion.unknown) : '',
    occasion.group?.length ? '群里的新消息：\n' + occasion.group.join('\n') : '',
  ].filter(Boolean).join('\n\n')
  const primaryOwner = ownerOf(host)
  const ownersLabel = ownersLabelOf(host)
  const isCoOwner = occasion.scope.recipient_person_id !== OWNER && Boolean(host.isOwner?.(occasion.scope.recipient_person_id))
  const relationHint = occasion.group || isGroup(occasion.scope.recipient_person_id)
    ? ''
    : (occasion.scope.recipient_person_id === OWNER
        ? ownerPrivateDraftHint(primaryOwner)
        : isCoOwner
          ? coOwnerPrivateDraftHint(occasion.who, ownersLabel)
          : companionPrivateDraftHint(ownersLabel)) + '\n\n'
  const system = kin.persona() + '\n\n' + (occasion.group ? GROUP + '\n\n' : '') + relationHint + INSTRUCTIONS
  const messages: RequestMessage[] = [{ role: 'user', content: [{ type: 'text', text: facts }] } as RequestMessage]
  const next = host.load<Record<Lane, Route[]>>('models.json', { chat: [], task: [] }).chat[1]
  let decision: Decision | undefined
  for (const route of [{ provider: PROVIDER, model: 'chat' }, next ?? { provider: PROVIDER, model: 'chat' }]) {
    decision = await ask(host, route, system, messages).then(decide, (error: Error) => (host.log(`contact draft: ${error.message}`), undefined))
    if (decision) break
  }
  if (!decision) throw new Error('contact-draft-invalid-result')
  return { decision, shown: [...new Set(JSON.stringify([memory, occasion.wishes]).match(NAMED) ?? [])] }
}

async function ask(host: Host, route: { provider: string; model: string; effort?: string }, system: string, messages: RequestMessage[]) {
  const assembler = new BlockAssembler()
  for await (const chunk of host.ctx.llm.stream({
    provider: route.provider,
    model: route.model,
    ...(route.effort ? { reasoningEffort: ReasoningEffortId(route.effort) } : {}),
    system,
    messages,
    signal: AbortSignal.timeout(host.ms?.(90_000) ?? 90_000),
  })) assembler.push(chunk)
  const finish = assembler.finish
  if (finish.kind === 'error' || finish.kind === 'aborted') throw new Error(finish.failure.message)
  return assembler.blocks().flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
}

/** Her decision: the one JSON object her answer ends with, read the safe way where a field is missing. */
export function decide(text: string): Decision | undefined {
  const value = finalObject(text) as Partial<Decision> & { text?: string } | undefined
  if (!value || !['send', 'wait', 'abandon'].includes(value.action as string)) return
  const desire_ids = Array.isArray(value.desire_ids) ? value.desire_ids.filter((id) => typeof id === 'string' && id.trim()) : []
  const reason = typeof value.reason === 'string' ? value.reason.trim().slice(0, 1200) : ''
  const common = { reason, ...(desire_ids.length ? { desire_ids } : {}) }
  if (value.action === 'send') {
    const bubbles = (Array.isArray(value.bubbles) ? value.bubbles : [value.text])
      .flatMap((bubble) => (typeof bubble === 'string' && bubble.trim() ? [bubble.trim()] : []))
    const references = Array.isArray(value.references)
      ? value.references.filter((ref): ref is Record<string, unknown> => {
          if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return false
          const item = ref as Record<string, unknown>
          const hasActivity = Boolean(item.activity_ref && typeof item.activity_ref === 'object' && !Array.isArray(item.activity_ref) && Object.keys(item.activity_ref as object).length > 0)
          const hasUnit = typeof item.unit_id === 'string' && item.unit_id.trim().length > 0 && Number.isInteger(item.version) && Number(item.version) >= 1
          return hasActivity || hasUnit
        })
      : []
    const sticker = typeof value.sticker === 'string' && value.sticker.trim() ? value.sticker.trim().slice(0, 80) : undefined
    const files = Array.isArray(value.files)
      ? [...new Set(value.files.filter((file): file is string => typeof file === 'string' && Boolean(file.trim())).map((file) => file.trim()))].slice(0, 3)
      : []
    return {
      action: 'send', bubbles, ...common,
      ...(references.length ? { references } : {}),
      ...(sticker ? { sticker } : {}),
      ...(files.length ? { files } : {}),
    }
  }
  if (value.action === 'abandon') return { action: 'abandon', bubbles: [], ...common }
  const condition = ['time', 'new_evidence', 'owner_reply', 'review'].includes(value.condition as string) ? value.condition : 'review'
  const seconds = Math.min(WAIT.max, Math.max(WAIT.min, Math.round(Number(value.retry_after_seconds) || 1800)))
  return { action: 'wait', bubbles: [], ...common, condition, ...(condition === 'time' ? { retry_after_seconds: seconds } : {}) }
}

/** The last JSON object the text ends with (allowing trailing fences/punctuation), whatever comes before it. */
function finalObject(text: string): unknown {
  const end = text.replace(/[\s`~。．.！!？?；;，,）)\]]*$/, '').length
  if (text[end - 1] !== '}') return
  for (let start = text.lastIndexOf('{', end - 1); start >= 0; start = start > 0 ? text.lastIndexOf('{', start - 1) : -1) {
    try {
      const value = JSON.parse(text.slice(start, end))
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch { /* a wider one may still be there */ }
  }
}
