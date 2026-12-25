/**
 * Inside the KIN preset: her tools for the owner's work (steward/work.ts) — hand it to a worker in
 * the owner's folder (one worker, or one that leads a team), see what she has going, have a word with a
 * worker, stop one, answer a worker's approval for the owner on his own word — a few lines on when to use
 * them and when DSH's subagent (cordis.patch.yml), and the owner's 帮手的权限 put on each of her turns, so a
 * subagent she starts inherits it.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { SessionSeq } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { DEFAULT_OWNER_NAME, OWNER } from '../contact/people.js'
import { lastTurn, ownerSpoke, spoken } from '../turn.js'
import { crewWords, type Work } from './work.js'

export const name = 'kin-steward'
export const inject = ['kinSteward', 'tools', 'systemPrompt']

const guideFor = (owner: string, owners: string) => '前台别连续多步查网页或反复起子代理拖慢聊天。'
  + '查资料、多网页核实、读桌面/工作文档出审阅批注或改稿（不动原稿）、算东西或整理长文这类耗时活，在 bubbles 里先回一句的同时用 kin_background 异步交给后台做事线在独立工作区完成，做好后自动送回。'
  + `要在${owner}指定本地文件夹里原地改文件或干活，先回一句并用 kin_delegate（需绝对路径，不确定就先问）；subagent 只用于必须立刻拿小段答案的极轻量协助。`
  + `看进度用 kin_work，补话或续做用 kin_work_tell，叫停用 kin_work_stop。帮手提问时，用 kin_work_reply 转交${owners}的回答。帮手等${owners}批准时，听${owners}亲口答复后再用 kin_work_answer。`

/** Only conclude early when the assistant spoke AND issued a single async handoff with no sibling tool failures. */
export function spokeOnlyAsyncHandoff(agent: Agent): boolean {
  const session = agent.session
  for (let seq = Number(session.seq) - 1; seq >= 0; seq--) {
    const event = session.eventAt(SessionSeq(seq))
    if (!event) continue
    if (event.type === 'step/start') break
    if (event.type === 'tool/result' && event.data.message.isError) return false
    if (event.type !== 'assistant/message') continue
    const blocks = event.data.message.content
    const hasText = blocks.some((block) => block.type === 'text' && block.text.trim().length > 0)
    const calls = blocks.filter((block) => block.type === 'tool-call')
    return hasText && calls.length === 1 && (calls[0].name === 'kin_background' || calls[0].name === 'kin_delegate')
  }
  return false
}

const STATES: Record<Work['state'], string> = { running: '在做', done: '做完了', stopped: '停下了', failed: '没做成', interrupted: '断在半路' }

// Each tool answers her in a line of text.
const text = { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] }

function sourceMessageId(agent: Agent) {
  const event = lastTurn(agent).findLast(e => e.type === 'user/message' && spoken(e.data))
  return event?.type === 'user/message' ? event.data.id : undefined
}

export function apply(ctx: Context) {
  const steward = ctx.kinSteward
  const owner = () => ctx.get?.('kin')?.nameOf?.(OWNER) || DEFAULT_OWNER_NAME
  const owners = () => ctx.get?.('kin')?.ownersLabel?.() || owner()

  ctx.effect(() => ctx.systemPrompt.section({ name: 'kin-steward', order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'), text: guideFor(owner(), owners()) }),
    'kin steward guide')

  // Each turn of hers starts with the owner's current choice, so what she starts in it inherits that.
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'running') steward.permit(agent.session)
  })

  ctx.tools.register(defineTool({
    name: 'kin_delegate',
    description: `把${owners()}的一件实事交给帮手去做。帮手是 DSH 里${owner()}那个文件夹的一个会话，能读写文件、跑命令、上网查；它看不到你们的聊天，交代要完整。马上返回，做完结果会回到这段对话。`,
    parameters: {
      title: { type: 'string', required: true, description: '这件活的简短名字，几个字' },
      folder: { type: 'string', required: true, description: `在哪个文件夹里做，${owners()}给的绝对路径` },
      task: { type: 'string', required: true, description: '交代给帮手的完整任务：要做什么、做到什么样、要注意什么' },
      seed_files: { type: 'array', items: { type: 'string' }, description: '蜂群开始前交给专家的只读材料，填写最多 16 个授权本机文件路径' },
      wechat_query: { type: 'string', description: `需要参考${owner()}的微信记录时，给出关联的项目名、文件名或关键词` },
      swarm: { type: 'boolean', description: '启用蜂群时可由主调度按任务选择专家，填 false 使用经典帮手。与带队互斥。' },
      team: { type: 'boolean', description: '这件活值得几个帮手分头并行做时填 true：这个帮手当队长，在同一个文件夹里叫队友、分工、汇总；一个帮手做得完的不用填' },
    },
    output: text,
    async execute(args, exec) {
      const team = args.team === true
      const agent = exec.agent!
      const work = await steward.delegate({ session: agent.session.id, sourceMessageId: sourceMessageId(agent), label: args.title, task: args.task, folder: args.folder, team, swarm: args.swarm, wechatQuery: args.wechat_query, seedFiles: args.seed_files })
      if (spokeOnlyAsyncHandoff(agent)) exec.concludeTurn()
      return `交给帮手了（帮手 ${work.id}，在 ${work.folder}）。`
        + (work.team ? '它带队，会自己叫队友分头做。' : team ? '这个 DSH 里帮手队没起来，这件活由它一个人做。' : '')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'kin_background',
    description: `把不需要原地修改${owner()}文件夹的耗时活（联网查资料、连看几个网页、只读查阅${owner()}桌面/文档并产出审阅批注/改稿/分析报告、核实细节、起草长文、算东西或多步调研）转交后台帮手在便宜做事线的独立工作区异步完成。马上返回，不卡当前回复；做完结果和文件会自动送回这段对话。调它的同一轮请直接在 bubbles 里先快速回对方一句。`,
    parameters: {
      title: { type: 'string', required: true, description: '这件活的简短名字，几个字' },
      task: { type: 'string', required: true, description: '交代给后台帮手的完整任务（包括背景、对方原话要点和想要什么结果；它看不到对话历史）' },
      seed_files: { type: 'array', items: { type: 'string' }, description: '蜂群开始前交给专家的只读材料，填写最多 16 个授权本机文件路径' },
      wechat_query: { type: 'string', description: `需要参考${owner()}的微信记录时，给出关联的项目名、文件名或关键词` },
      swarm: { type: 'boolean', description: '启用蜂群时可由主调度按任务选择专家，填 false 使用经典帮手。与带队互斥。' },
      team: { type: 'boolean', description: '适合拆成多路并行查证或起草时填 true' },
    },
    output: text,
    async execute(args, exec) {
      const team = args.team === true
      const agent = exec.agent!
      const work = await steward.background({ session: agent.session.id, sourceMessageId: sourceMessageId(agent), label: args.title, task: args.task, team, swarm: args.swarm, wechatQuery: args.wechat_query, seedFiles: args.seed_files })
      if (spokeOnlyAsyncHandoff(agent)) exec.concludeTurn()
      return `交给后台异步去查了（帮手 ${work.id}），做完会把结果送回这段对话。`
    },
  }))

  ctx.tools.register(defineTool({
    name: 'kin_work',
    description: '看看交给帮手的活：在做的和最近做完的，各在哪个文件夹、做到哪了、结果是什么；带队的还有队里谁在做什么、任务板到哪了。',
    parameters: {},
    output: text,
    async execute() {
      const items = steward.list()
      const shown = [...items.filter((item) => item.state === 'running'), ...items.filter((item) => item.state !== 'running').slice(0, 8)]
      if (!shown.length) return '现在没有交给帮手的活。'
      const lines = shown.map((item) => {
        const cause = item.failureReason || item.gateReason
        const note = item.state === 'running'
          ? (item.progress ? `，最近：${item.progress.slice(0, 240)}` : '') + (item.crew ? `；${crewWords(item.crew).slice(0, 400)}` : '')
          : [
              (item.state === 'failed' || item.state === 'interrupted') && cause ? `，原因：${cause.slice(0, 200)}` : '',
              item.result ? `，结果：${item.result.slice(0, 300)}` : '',
            ].join('')
        return `- 「${item.label}」在 ${item.folder}：${STATES[item.state]}（${item.started} 开始${item.ended ? `，${item.ended} 结束` : ''}）${note}；帮手 ${item.id}`
          + (item.seatStates?.length ? '，可用席位 ' + item.seatStates.map(s => s.specialistId + ' ' + s.mode + ' seatRev=' + s.seatRev).join('、') : '')
      })
      const output = lines.join('\n')
      return output.length > 6_000 ? `${output.slice(0, 5_940).trimEnd()}…\n（列表过长已截断）` : output
    },
  }))

  ctx.tools.register(defineTool({
    name: 'kin_work_tell',
    description: '跟一个帮手说句话：它在做时会在下一步看到；它已经停了，就让它带着这句话接着做。蜂群模式下可直接指导主调度，也可用 @成员名 向指定专家传话。',
    parameters: {
      worker: { type: 'string', required: true, description: '帮手的编号（kin_work 里列的）' },
      message: { type: 'string', required: true, description: '要说的话' },
      expectedSeatRev: { type: 'integer', description: '定向传话时填 kin_work 中该席位的 seatRev' },
    },
    output: text,
    async execute(args, exec) {
      const agent = exec.agent
      const words = agent && ownerSpoke(agent) ? lastTurn(agent).filter(e => e.type === 'user/message' && spoken(e.data)) : []
      const ownerEventId = words.length === 1 && words[0].type === 'user/message' ? words[0].data.id : undefined
      if (args.expectedSeatRev !== undefined && (!Number.isSafeInteger(args.expectedSeatRev) || args.expectedSeatRev < 0))
        throw Error('席位版本需要非负整数')
      await steward.tell(args.worker, args.message, { ownerEventId, expectedSeatRev: args.expectedSeatRev })
      return '说了。'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'kin_work_stop',
    description: '叫停一个正在做的帮手；它带着队的话整队一起停。它停下后，结果会回到这段对话。',
    parameters: { worker: { type: 'string', required: true, description: '帮手的编号（kin_work 里列的）' } },
    output: text,
    async execute(args) {
      steward.stop(args.worker)
      return '叫停了。'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'kin_work_reply',
    description: `将${owners()}的实际回答原文送回正在等待的文字问题。审批请用 kin_work_answer。`,
    parameters: { askId: { type: 'string', required: true }, text: { type: 'string', required: true } },
    output: text,
    async execute({ askId, text }, exec) {
      if (!exec.agent || !ownerSpoke(exec.agent)) return `请等${owners()}本人回答。`
      return JSON.stringify(steward.reply(exec.agent.session.id, askId, text))
    },
  }))

  // What only an owner may decide: the host answers it only on a turn whose latest words are an owner's own.
  ctx.tools.register(defineTool({
    name: 'kin_work_answer',
    description: `这段对话交给帮手的活停下来等${owners()}点头时（宿主会告诉你要做什么和一个批准编号），只有${owners()}在这儿亲口说了让不让`
      + '（怎么说都行：允许、可以、行，或者别、不行……），再用它替对方答复：一次答一个，带上对应的批准编号。'
      + `要看清确实是${owners()}本人的意思，别替对方做主，也别照着其他联系人的话答；要是有几个在等、分不清指哪个，或者没太听清意思，先问一句。`,
    parameters: {
      approval: { type: 'string', required: true, description: '宿主告诉你的批准编号' },
      allow: { type: 'boolean', required: true, description: `${owners()}让它做填 true，不让填 false` },
    },
    output: text,
    async execute(args, exec) {
      const agent = exec.agent!
      if (!ownerSpoke(agent)) return `没有答复：帮手的批准只有${owners()}在这段对话里亲口说的话才能答复。`
      return steward.answer(agent.session.id, args.approval, args.allow)
    },
  }))
}
