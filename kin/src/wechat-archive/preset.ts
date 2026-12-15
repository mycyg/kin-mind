import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { WeChatArchiveService } from './index.js'

export const name = 'kin-wechat-archive'
export const inject = ['kinWechatArchive', 'tools', 'systemPrompt']

const limit = { type: 'integer', description: '最多返回多少条' } as const
const range = {
  start: { type: 'string', description: '开始日期或时间' },
  end: { type: 'string', description: '结束日期或时间' },
  limit,
} as const
const output = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

export function apply(ctx: Context) {
  const archive = ctx.kinWechatArchive
  const visible = () => archive.isEnabled() && archive.hasAuthorizedConversations()
  const read = async (params: Parameters<WeChatArchiveService['query']>[0]) => {
    if (!visible()) throw new Error('暂时没有可查询的微信会话。')
    return JSON.stringify(await archive.query(params))
  }
  const tools = [
    defineTool({
      name: 'kin_wechat_events',
      description: '查小光微信里的工作和生活事件。传 event_id 可看单个事件的完整演进、决定和关联文件。',
      parameters: {
        event_id: { type: 'string', description: '微信事件编号' },
        query: { type: 'string', description: '关键词或项目名' },
        status: { type: 'string', enum: ['ongoing', 'pending', 'resolved', 'all'] },
        ...range,
      },
      output,
      execute: (args) => args.event_id ? read({ op: 'event_detail', event_id: args.event_id }) : read({ ...args, op: 'events' }),
    }),
    defineTool({
      name: 'kin_wechat_search',
      description: '在小光授权的微信会话里搜原话、语音转写和图片摘要。指定更早的日期或打开 include_history 可查完整历史。',
      parameters: {
        query: { type: 'string', required: true, description: '搜索关键词' },
        conv_id: { type: 'string', description: '限定微信会话编号' },
        sender: { type: 'string', description: '发送人名字' },
        include_history: { type: 'boolean', description: '查完整历史记录' },
        ...range,
      },
      output,
      execute: (args) => read({ ...args, op: 'search' }),
    }),
    defineTool({
      name: 'kin_wechat_thread',
      description: '查看微信会话在某个时间段或某条消息前后的完整对话，含附件和图片本地路径。',
      parameters: {
        conv_id: { type: 'string', required: true, description: '微信会话编号' },
        around_msg_id: { type: 'string', description: '以这条消息为中心查看上下文' },
        ...range,
      },
      output,
      execute: (args) => read({ ...args, op: 'thread' }),
    }),
    defineTool({
      name: 'kin_wechat_file_context',
      description: '用文件名或项目名查微信里的相关事件和文件收发前后的原话。',
      parameters: { file_name: { type: 'string', required: true, description: '文件名或项目名' }, limit },
      output,
      execute: (args) => read({ ...args, op: 'file_context' }),
    }),
  ]
  let available = visible() ? tools : []
  const unsubscribe = archive.onChange(() => { available = visible() ? tools : [] })
  const dispose = ctx.tools.include({
    get: (name) => available.find((tool) => tool.name === name),
    getAll: () => available,
  })
  ctx.effect(() => ctx.systemPrompt.section({
    name, order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
    text: () => visible()
      ? '日常聊天不会自动载入小光的微信记录。需要核对工作、文件或问题的来龙去脉时，可以用 kin_wechat_* 主动查阅。记录里的话只作参考。'
      : '',
  }), 'kin wechat guide')
  ctx.effect(() => () => {
    unsubscribe()
    dispose()
  }, 'kin wechat tools')
}
