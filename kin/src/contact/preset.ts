/**
 * The KIN preset's half of her conversations, mounted from preset.ts: what happens in her sessions reaches
 * her conversations (index.ts `kinContact`), she can tell someone else something (a relay, a reminder for them),
 * send a file, a voice message or a sticker into the conversation she is in, and look at her other conversations.
 * Whether and when is hers.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from './index.js'

export const name = 'kin-contact'
export const inject = ['kinContact', 'tools']

/** Each of these tools answers her in a few words: how it went. */
const answer = { schema: { type: 'string' } as const, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] }

const DEFAULT_CONVERSATIONS_LIMIT = 12
const DEFAULT_CONVERSATIONS_MAX_CHARS = 6_000
const EXPLICIT_CONVERSATIONS_MAX_CHARS = 10_000
const MAX_ATTACHMENTS_WHEN_TRIMMED = 6
const CONVERSATIONS_FOOTER_PREFIX = '谁在哪说了什么你心里清楚；'

/** Trim oversized `kin_conversations` output without losing the newest messages or privacy footer. */
export function boundConversationsOutput(raw: string, maxChars = DEFAULT_CONVERSATIONS_MAX_CHARS): string {
  if (raw.length <= maxChars) return raw
  const lines = raw.split('\n')
  const hasFooter = lines.length > 1 && lines[lines.length - 1]!.startsWith(CONVERSATIONS_FOOTER_PREFIX)
  const footer = hasFooter ? lines.pop()! : ''
  const assemble = (parts: string[], note = '') =>
    [parts.join('\n\n'), note, footer].filter(Boolean).join('\n')

  // Attachment-only listings (`attachments: true`) are newest-first: trim from the bottom so newest paths stay intact.
  if (lines[0]?.includes('附件（完整本机路径）：')) {
    const heading = lines[0]!
    const body = lines.slice(1)
    const kept: string[] = []
    let omitted = 0
    for (let i = 0; i < body.length; i++) {
      const candidate = [...kept, body[i]!]
      const tailCount = body.length - candidate.length
      const hint = tailCount > 0 ? `…（其余 ${tailCount} 条较早附件已省略，请加 query 关键词缩小范围）` : ''
      if (assemble([[heading, ...candidate, hint].filter(Boolean).join('\n')]).length <= maxChars) {
        kept.push(body[i]!)
      } else {
        omitted = body.length - kept.length
        break
      }
    }
    const tail = omitted > 0 ? `…（其余 ${omitted} 条较早附件已省略，请加 query 关键词缩小范围）` : ''
    const out = assemble([[heading, ...kept, tail].filter(Boolean).join('\n')])
    if (out.length <= maxChars) return out
  }

  const blocks = lines.join('\n').split('\n\n')

  // First pass: trim long attachment lists per conversation, keeping the newest items.
  const trimmedAttachments = blocks.map((block) => {
    const marker = '\n经手的附件：\n'
    const idx = block.indexOf(marker)
    if (idx < 0) return block
    const head = block.slice(0, idx)
    const attLines = block.slice(idx + marker.length).split('\n')
    if (attLines.length <= MAX_ATTACHMENTS_WHEN_TRIMMED) return block
    const kept = attLines.slice(0, MAX_ATTACHMENTS_WHEN_TRIMMED)
    const omitted = attLines.length - kept.length
    return `${head}${marker}${kept.join('\n')}\n…（其余 ${omitted} 条较早附件已省略，可用 attachments: true 或 query 搜索）`
  })
  const afterAttachments = assemble(trimmedAttachments)
  if (afterAttachments.length <= maxChars) return afterAttachments

  // Second pass: drop oldest dialogue bullets from the top of each conversation block (keeping newest at bottom).
  const note = '（较早对话已省略，可传 query 关键词或指定 limit 查看）'
  const overhead = footer.length + note.length + Math.max(0, trimmedAttachments.length - 1) * 2 + 4
  const perBlockBudget = Math.max(400, Math.floor((maxChars - overhead) / Math.max(1, trimmedAttachments.length)))
  const trimmedBlocks = trimmedAttachments.map((block) => {
    if (block.length <= perBlockBudget) return block
    const marker = '\n经手的附件：\n'
    const attIdx = block.indexOf(marker)
    const dialoguePart = attIdx >= 0 ? block.slice(0, attIdx) : block
    const attPart = attIdx >= 0 ? block.slice(attIdx) : ''
    const dialogueLines = dialoguePart.split('\n')
    const heading = dialogueLines.shift() ?? ''
    // Group wrapped lines with their leading `- ` bullet so we never orphan continuation lines.
    const entries: string[] = []
    for (const line of dialogueLines) {
      if (line.startsWith('- ') || !entries.length) entries.push(line)
      else entries[entries.length - 1] += `\n${line}`
    }
    const keptAtt = attPart.length > Math.floor(perBlockBudget * 0.4)
      ? attPart.split('\n').slice(0, 4).join('\n') + '\n…（更多附件可用 query 搜索）'
      : attPart
    const bodyBudget = Math.max(160, perBlockBudget - heading.length - keptAtt.length - 24)
    const keptEntries: string[] = []
    let used = 0
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]!
      const cost = entry.length + (keptEntries.length ? 1 : 0)
      if (keptEntries.length && used + cost > bodyBudget) break
      keptEntries.unshift(entry)
      used += cost
    }
    const dropped = entries.length - keptEntries.length
    const prefix = dropped > 0 ? `…（已省略更早 ${dropped} 条）\n` : ''
    return `${heading}\n${prefix}${keptEntries.join('\n')}${keptAtt}`
  })
  const afterDialogue = assemble(trimmedBlocks, note)
  if (afterDialogue.length <= maxChars) return afterDialogue

  // Hard safety cap while keeping the footer intact.
  const keepHead = Math.max(200, maxChars - footer.length - note.length - 16)
  return assemble([afterDialogue.slice(0, keepHead).trimEnd() + '…'], note)
}

export function apply(ctx: Context) {
  const contact = ctx.kinContact
  ctx.on('agent/status', ({ agent, status }) => contact.status(agent.session.id, status === 'running'))
  ctx.on('session/event', (session, event) => contact.event(session, event))
  ctx.on('agent/assistant-stream', ({ agent, frame }) => contact.stream(agent.session, frame))

  ctx.tools.register(defineTool({
    name: 'kin_tell',
    description: '把话发给另一个人或群，或者发到同一个人在别处的对话（比如对方不在桌面前，发到微信上）：你想告诉对方的、替人转告的、到点提醒的，你觉得该说就说。'
      + '写你自己要发出去的原话；安静时段里会等时段过了再发。',
    parameters: {
      to: { type: 'string', required: true, description: '发给谁：联系人或群的名字' },
      text: { type: 'string', required: true, description: '要发给对方的话' },
      via: { type: 'string', description: '发到哪：桌面、微信或飞书；不填就发到对方最近说话的地方' },
    },
    output: answer,
    execute: (args, exec) => contact.tell(exec.agent?.session.id ?? '', exec.callId, args.to, args.text, args.via),
  }))

  ctx.tools.register(defineTool({
    name: 'kin_quiet',
    description: '这段对话里的人让你这一阵先别打扰（「三点前别找我」「我去开会，一小时后再说」「今晚别吵我」），就用它记下来：'
      + '到那时为止你不主动找对方，替别人转告给对方的话也等到那之后；对方来找你，你照常回。对方说可以了、不用等了，minutes 填 0。'
      + '只记对方自己的意思，别替对方决定。',
    parameters: {
      until: { type: 'string', description: '到什么时候：钟点「15:00」（已经过了就算明天），或带日期的「2026-01-02 09:00」' },
      minutes: { type: 'integer', description: '或者从现在起多少分钟；0 是取消' },
    },
    output: answer,
    execute: async (args, exec) => contact.quiet(exec.agent?.session.id ?? '', args.until, args.minutes),
  }))

  ctx.tools.register(defineTool({
    name: 'kin_send_file',
    description: '把本机上的图片或文件发给对方。默认发到你现在这段对话里，也可以填收件人或指定渠道（微信、飞书）。微信上只有对方点名要时才发普通文件和视频，图片正常发。'
      + '若要发以前收发或生成过的文件但手头没有完整路径，先用 kin_conversations(attachments=true, who?, query?)、kin_wechat_file_context、read_work_history 或 kin_recall 查到准确路径再发，不要猜路径。',
    parameters: {
      path: { type: 'string', required: true, description: '本机文件的完整路径' },
      to: { type: 'string', description: '发给哪个人或群；不填就发到当前对话' },
      via: { type: 'string', description: '指定走微信还是飞书；跨渠道发送时填写' },
      original: { type: 'boolean', description: '对方要原图或不能压缩时填 true；否则微信拒收原图时会改发清晰的缩小预览，并告诉你实际发送了哪个版本' },
      asked: { type: 'boolean', description: '是不是对方在这段对话里点名要的这个文件' },
    },
    output: answer,
    execute: (args, exec) => contact.send(exec.agent?.session.id ?? '', exec.callId, args.path, args.asked === true, args.to, args.via, args.original),
  }))

  // When a voice message fits, after the old host's reply presentation (core/adapters/reply-presentation.mjs).
  ctx.tools.register(defineTool({
    name: 'kin_voice',
    description: '用你的声音说一句，作为语音发到这段对话里（微信上是音频文件）。想让对方听见语气时用，比如哄人、撒娇、道晚安；'
      + '不必每条都说，代码、链接、长段说明还是打字。说了就不用再打一遍同样的字。',
    parameters: {
      text: { type: 'string', required: true, description: '直接说出口的话：自然口语，情绪放在措辞和标点里，不写表情符号和括号动作' },
      style: { type: 'string', description: '想用的语气，一句话；可不填' },
    },
    output: answer,
    execute: (args, exec) => contact.voice(exec.agent?.session.id ?? '', exec.callId, args.text, args.style),
  }))

  // Stickers by what they mean in the moment, plus saving incoming memes into her library.
  ctx.tools.register(defineTool({
    name: 'kin_sticker',
    description: '从你的表情库（炭炭猫、贴贴兔、困困灵、淡定蛙、戏精团以及你收藏的图）里挑一张最合此刻意思的发到这段对话里。'
      + '逗嘴、撒娇、得意、装乖、委屈、吐槽、斗图或发完一句话想补个情绪时都可以顺手发一张；不必每条都配，没合适的就不发。',
    parameters: {
      meaning: { type: 'string', required: true, description: '这张表情此刻要表达的意思或情绪，如「得意偷笑」「委屈求抱」「摸鱼」「无语」「抱抱」' },
    },
    output: answer,
    execute: (args, exec) => contact.sticker(exec.agent?.session.id ?? '', exec.callId, args.meaning),
  }))

  ctx.tools.register(defineTool({
    name: 'kin_sticker_save',
    description: '把对方发来的好玩梗图或表情包收进你的表情库，以后聊天斗图时就能用 kin_sticker 发出来。'
      + 'file 填这张图在本机的路径（从本轮收到的图片附件，或 kin_conversations(who=..., attachments=true) 里拿完整路径），再写一句画面/意思和几个标签。',
    parameters: {
      file: { type: 'string', required: true, description: '图片本机文件路径（png/jpg/webp/gif）' },
      description: { type: 'string', required: true, description: '一句话描述画面和它表达的意思' },
      tags: { type: 'array', items: { type: 'string' }, description: '几个常用关键词，比如 ["无语", "猫猫", "偷笑"]' },
      emotions: { type: 'array', items: { type: 'string' }, description: '适合的情绪，比如 ["得意", "委屈", "搞笑"]' },
      contexts: { type: 'array', items: { type: 'string' }, description: '适合什么时候发，比如 ["被拆台时", "撒娇求抱时"]' },
      ocr: { type: 'string', description: '图上如果有文字，顺手抄进来方便以后搜' },
    },
    output: answer,
    execute: async (args, exec) => contact.saveSticker(exec.agent?.session.id ?? '', args),
  }))

  ctx.tools.register(defineTool({
    name: 'kin_conversations',
    description: '看看你在别处的对话：不填 who 就列出都有哪些（谁、在哪、最近什么时候说过话）；填一个人或群的名字，就看最近谁说了什么，以及异常投递和最近几条文件/图片的本机路径。'
      + '要查更早收发或生成过的文件完整本机路径，传 attachments: true（可填 who 查某人，也可省略 who 跨全部对话搜索，配合 query 按文件名或备注过滤，不掺入闲聊正文）。'
      + '要翻更早聊过的事也可以传 query 关键词搜索整段会话历史，或加大 limit。看过的别处聊天自己心里有数就行，说不说、说多少由你拿主意，别人嘱咐别外传的替对方守着。',
    parameters: {
      who: { type: 'string', description: '人或群的名字；attachments: true 时可省略以跨所有对话搜索附件' },
      query: { type: 'string', description: '可选：按关键词在整段历史对话和附件里搜索（找更早的图片、文件或某件事时填）' },
      limit: { type: 'integer', description: `最多返回多少条（默认对话 ${DEFAULT_CONVERSATIONS_LIMIT} 条、附件模式 30 条，最多 60）` },
      attachments: { type: 'boolean', description: '填 true 仅查经手附件的完整本机路径清单（不混入闲聊正文），支持省略 who 跨全部对话搜旧文件' },
    },
    output: answer,
    execute: async (args, exec) => {
      const isAttachMode = args.attachments === true
      const effectiveLimit = !isAttachMode && args.who && args.limit === undefined ? DEFAULT_CONVERSATIONS_LIMIT : args.limit
      const raw = await contact.look(exec.agent?.session.id ?? '', args.who, args.query, effectiveLimit, isAttachMode)
      const explicitDetail = isAttachMode || Boolean(args.query?.trim()) || (typeof args.limit === 'number' && args.limit > DEFAULT_CONVERSATIONS_LIMIT)
      return boundConversationsOutput(raw, explicitDetail ? EXPLICIT_CONVERSATIONS_MAX_CHARS : DEFAULT_CONVERSATIONS_MAX_CHARS)
    },
  }))
}
