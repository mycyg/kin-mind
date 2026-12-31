/* Every place one can go to, in the words of the app. The dock's menus and the finder both read from here. */
import type { Work, WorkSummary } from '../../api.js'
import type { AlmanacTabId } from '../views/types.js'

export interface Room<Id extends string> {
  readonly id: Id
  readonly label: string
  /** Other names it answers to in the finder. */
  readonly also: string
}

export const ROOMS: readonly Room<AlmanacTabId>[] = [
  { id: 'days', label: '日子', also: '日历 日程 提醒 月历 周期 rizi rili' },
  { id: 'pages', label: '书页', also: '手作 探索 表情包 日记 时光信 梦境 便签 性格 shuye' },
  { id: 'memories', label: '记忆', also: '想起 搜索 事件脉络 记忆整理 jiyi' },
  { id: 'people', label: '人物', also: '联系人 群聊 印象 renwu' },
]

export interface SettingsPlace extends Room<string> {
  readonly group: string
}

export const SETTINGS: readonly SettingsPlace[] = [
  { group: 'Kin', id: 'persona', label: '人设与功能', also: '她是谁 人设 性格 名字 功能 persona' },
  { group: 'Kin', id: 'rhythm', label: '作息与回复', also: '作息 心跳 节律 延迟回复 精力 间隔 zuoxi' },
  { group: '外观与环境', id: 'place', label: '场景与天气', also: '景和天气 季节 位置 时间 定位 天气数据源 tianqi' },
  { group: '外观与环境', id: 'colour', label: '外观与字体', also: '颜色和玻璃 主题 字体 壁纸 材质 动效 yanse boli' },
  { group: '连接与通道', id: 'channels', label: '通道与语音', also: '聊天软件和声音 微信 飞书 语音 语音识别 通知 shengyin' },
  { group: '连接与通道', id: 'wechat-archive', label: '微信归档', also: '微信里的事 归档 群聊 同步 数据源' },
  { group: '连接与通道', id: 'bridges', label: '手机与外接工具', also: '手机和外接工具 中继 MCP 桥接 shouji' },
  { group: '模型与协作', id: 'models', label: '模型配置', also: '用哪个模型 路线 备用 供应商 推理强度 moxing' },
  { group: '模型与协作', id: 'swarm', label: '协作与帮手', also: '帮手 Claude Codex AGY Gemini 权限 隐私 技能 探索 bangshou' },
  { group: '系统状态', id: 'health', label: '状态与维护', also: '健康 体检 暂停 休眠 恢复 记忆整理 耗时 jiankang' },
]

export type TaskState = 'needs' | 'running' | 'done' | 'away'

export interface TaskPlace {
  readonly id: string
  readonly label: string
  readonly state: TaskState
}

export const STATE_WORDS: Readonly<Record<TaskState, string>> = { needs: '待审批', running: '进行中', done: '已完成', away: '已归档' }

/** What stands in place of a title that has been taken back. */
const WITHDRAWN = '（内容已撤回）'

function stateOf(work: Work): TaskState {
  if (work.archivedAt) return 'away'
  if (work.asks?.length || work.waiting?.length || work.pendingApproval || work.pendingApprovalCount || work.awaitingAdjustment) return 'needs'
  return work.state === 'running' ? 'running' : 'done'
}

/** What waits for a word stands first. A title that is a secret, or has been taken back, is not shown here. */
export function tasksOf(summary: WorkSummary | undefined): TaskPlace[] {
  const order: readonly TaskState[] = ['needs', 'running', 'done', 'away']
  return (summary?.work ?? [])
    .filter((work) => work.label.trim() !== '' && !work.tainted && !work.labelRef && !work.label.includes('@kin-ref:') && work.label !== WITHDRAWN)
    .map((work) => ({ id: work.id, label: work.label, state: stateOf(work) }))
    .sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state))
}
