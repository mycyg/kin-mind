/* The ten sections of the settings, and every row one can ask for by name. Names and groups are those of the finder. */
import { SETTINGS } from '../../../shell/places.js'
import { WORDS } from '../../../words.js'
import type { Depth } from '../kit.js'

export const SECTION_IDS = ['persona', 'rhythm', 'place', 'colour', 'channels', 'wechat-archive', 'bridges', 'models', 'swarm', 'health'] as const
export type Section = (typeof SECTION_IDS)[number]

const isSection = (name: string): name is Section => (SECTION_IDS as readonly string[]).includes(name)

export const nameOf = (id: Section): string => SETTINGS.find((place) => place.id === id)?.label ?? ''
export const orderOf = (id: Section): number => SECTION_IDS.indexOf(id)

/** The index, in five groups. */
export const GROUPS: readonly { readonly name: string; readonly sections: readonly Section[] }[] = [...new Set(SETTINGS.map((place) => place.group))].map((name) => ({
  name,
  sections: SETTINGS.filter((place) => place.group === name).map((place) => place.id).filter(isSection),
}))

/** Older addresses, still used by links from other pages. */
const ALIASES: Readonly<Record<string, Section>> = {
  her: 'persona', identity: 'persona', features: 'persona', traits: 'persona', talk: 'rhythm', heartbeat: 'rhythm',
  weather: 'place', scene: 'place', location: 'place', appearance: 'colour', color: 'colour', font: 'colour',
  connect: 'channels', voice: 'channels', wechat: 'channels', feishu: 'channels', archive: 'wechat-archive',
  relay: 'bridges', 'phone-relay': 'bridges', mcp: 'bridges', model: 'models', orchestrator: 'swarm',
  permission: 'swarm', skills: 'swarm', explore: 'swarm', memory: 'health', freeze: 'health',
}
export function sectionFor(name = ''): Section {
  if (isSection(name)) return name
  return (Object.hasOwn(ALIASES, name) ? ALIASES[name] : undefined) ?? 'persona'
}

export interface Find {
  /** The data-id of its row. */
  readonly id: string
  readonly label: string
  /** Everything else it answers to: other words, and what it is called where it is stored. */
  readonly also: string
  readonly depth: Depth
  /** The row that leads to it, for one that is only there after another choice. */
  readonly behind?: string
}
const find = (id: string, label: string, also = '', depth: Depth = 'basic', behind?: string): Find => ({ id, label, also, depth, behind })

const SCENES = Object.values(WORDS.scene).join(' ')

const FINDS: Readonly<Record<Section, readonly Find[]>> = {
  persona: [
    find('persona.text', 'Kin 人设', '她是谁 人设 设定 persona.md 名字 说话 描述'),
    find('traits', '性格特质', '性子 性格 特质 自我认识 整理 合并 撤销 traits revoke consolidate'),
    find('dreams', '梦境', '做梦 dreams'), find('diary_replies', '允许在日记下留言', '日记 回信 回复 diary'), find('sealed_entries', '时光信', '写给以后的信 封存 暗房 sealed'),
    find('anniversaries', '纪念日提醒', '纪念日 生日 重要的日子'), find('window_notes', '对话后生成便签', '窗边便签 便签 小记'),
    find('person_impressions', '人物印象卡', '记得每个人的样子 联系人 impressions'),
    find('recall_admission', '记忆相关性重排', '只想起相关的事 记忆召回准入与重排 精排 向量 rerank', 'advanced'),
  ],
  rhythm: [
    find('preset', '后台思考频率', '多久想起你一次 心跳 预设 节律 高频 均衡 省流 自定义 heartbeat'), find('talk', '允许延迟回复', '可以晚点再回你 说话方式 回复 自主 每条必回 replyChoice'),
    find('energy', '启用精力消耗', '让她会累 精力 疲劳 休息 energy'),
    find('settle', '对话防抖等待', '聊完多久开始想 聊天合批等待 防抖 interactionSettleSeconds', 'advanced'), find('idle', '白天最短间隔', '白天最快 空闲最短间隔 idleMinMinutes', 'advanced'),
    find('max', '白天最长间隔', '白天最慢 空闲最长间隔 idleMaxMinutes', 'advanced'), find('night', '夜间间隔', '夜里多久一次 夜间空闲间隔 安静 idleQuietMinutes', 'advanced'),
    find('enrich', '记忆整理延迟', '聊完多久整理记忆 记忆归档间隔 enrichmentSettleMinutes', 'advanced'), find('receipt', '合并送达回执', '送到了的攒着看 coalesceDelivery', 'advanced'),
    find('stale', '自动淡化过期挂念', '惦记的事会慢慢放下 挂念过期天数 concernStaleDays', 'expert'),
  ],
  place: [
    find('ambient', '当前位置', '你们在哪儿 位置 定位 城市 切换位置 刷新 实况 预警 手机 location'), find('place.scene', '场景选择', '六处景 四季 场景 跟随季节 真实日期 followDate ' + SCENES),
    find('place.holdHour', '时间模拟', '钟点 昼夜 时段 时间 小时 天色 日出 日落 月亮 holdHour'), find('place.weatherOverride', '模拟天气', '窗外的天气 画面天气 晴 阴 雨 雪 雾 霾 沙尘 weatherOverride'),
    find('weather', '天气数据源', '天气从哪儿来 天气服务 和风天气 Open-Meteo 测试 连接 每日请求上限 用量 dailyBudget', 'advanced'), find('manual', '手动设置位置', '自己填位置 备用位置 经纬度 纬度 经度 时区 区县 manualLocation tz', 'advanced'),
    find('qweather', '和风天气凭据', '和风天气的钥匙 凭据 密钥 私钥 API Host apiHost JWT Ed25519 API Key privateKeyPem kid sub iss', 'expert'),
  ],
  colour: [
    find('colour.colourWay', '主题色彩', '颜色从哪儿来 配色 主题 调色 跟随场景 自定义颜色 一年的颜色 colourWay theme'), find('colour.colourHour', '跟随时间变化', '随钟点变 昼夜明暗 colourHour', 'basic', 'colour.colourWay'),
    find('colour.colourWeather', '跟随天气变化', '随天气变 colourWeather', 'basic', 'colour.colourWay'), find('colour.colourStrength', '色彩浓淡', '颜色浓一点淡一点 色彩强度 饱和度 colourStrength', 'basic', 'colour.colourWay'),
    find('colour.hue', '自定义颜色', '调一种颜色 色相 主色 饱和度 暗部辅助色 OKLCH 对比度 WCAG hue vivid second hue2', 'basic', 'colour.colourWay'), find('colour.ownLight', '夜间自动变暗', '夜里暗一点 夜间模式 深色模式 暗色 随昼夜明暗 ownLight', 'basic', 'colour.colourWay'),
    find('colour.surface', '玻璃材质', '玻璃 材质 通透 透亮 磨砂 实色 纸面 透明 surface'), find('colour.fontPack', '字体', '字 字体 手写 楷体 霞鹜文楷 站酷快乐体 晴日手笺 沐光手笺 沐瑶 随心手写 纯净黑体 黑体 苹方 fontPack font'),
    find('colour.motion', '动效模式', '动静 动效 动画 灵动 舒缓 静止 省电 fps motion'), find('colour.wallpaperDisplay', '自定义壁纸', '挂一张自己的图 壁纸 背景 照片 上传 模糊 遮罩 焦点 wallpaper'),
    find('colour.defaultSection', '默认首页', '打开时先看到 启动首页 defaultSection'), find('shell', '切换为经典版', '换回经典界面 切换界面 旧版 Classic uiShell'),
    find('classic', '经典版外观', '经典界面的样子 经典主题 预设 自定义颜色 浅色 深色 明暗 恢复默认 preset colorMode customColors', 'advanced'),
  ],
  channels: [
    find('wechat', '微信', '扫码 授权 登录 二维码 iLink 检测 移除 媒体 cdnBaseUrl'), find('feishu', '飞书', '应用 App ID appId App Secret appSecret 域名 domain replyInThread 话题 检测 移除'),
    find('voice', '语音播报', '她的声音 语音合成 试听 音色 参考音频 云端 本机 voiceId referenceAudio referenceText TTS Python ffmpeg'), find('hearing', '本地语音识别', '听你说话 本地听写 听觉 识别 ASR Python ffmpeg', 'advanced'),
    find('notify', '桌面通知', '静音 提醒 轻通知'), find('contacts', '主动联系对象', '她可以先找谁 主人 联系人 群聊 陌生人 主动联系 免打扰时段', 'advanced'),
  ],
  'wechat-archive': [
    find('archive', '数据源', '从哪儿看 同步 重载 归档 密钥 凭据 恢复 数据库 目录 文件夹 dbDir dbPath mediaDir wxr_sqlite moect_sqlite wx4_dir wx4_sqlcipher'), find('chats', '已授权会话', '哪些聊天 会话白名单 授权 按需查询 事件 关联联系人 历史 清除'),
    find('events', '已整理事件', '理出来的事 事件 进展 编辑 合并 归档 删除'), find('interval', '同步频率', '多久看一次 轮询 回溯 增量 pollMinutes eventizeMinutes backfillDays', 'advanced'),
    find('media', '多媒体解析', '图片语音文件 多模态 视觉 语音转写 摘录 ASR voiceAsr imageVision imageDailyLimit fileExcerpt', 'advanced'), find('purge', '清空全部归档', '全都忘掉 清除全部归档 purge', 'expert'),
  ],
  bridges: [
    find('relay', '手机中继', '手机 中继 连接 wss poll'), find('relay.wiring', '中继连接配置', '手机怎么连的 中转地址 证书指纹 访问密钥 地址 令牌 token tlsPinSha256', 'expert'), find('mcp', '外接工具', 'MCP 桥接 地址 URL 请求头 headers 固定证书 刷新 后台'),
  ],
  models: [
    find('chat', '对话模型', '和你聊天用的 聊天 路线 供应商 推理强度 排序 测试 添加 备用 目录'), find('task', '后台任务模型', '做事用的 任务 路线 推理强度 排序 测试 添加 备用'),
    find('budget', '上下文预算', '一次能读多长 工具输入上限 长输入超时 toolInputLimit longInputWaitMs tokens 压缩', 'expert'),
  ],
  swarm: [
    find('crew', '帮手列表', '帮手们 专家 CLI 模型 推理强度 权限 检测 添加 移除 后端 可执行文件 路径 擅长 注意事项 备注 backend reasoningEffort approvalMode binaryPath strengths weaknesses notes Claude Codex AGY Gemini'),
    find('swarm', '启用多代理协作', '叫帮手一起做 工作室 蜂群 开启 桌面提醒 哨兵 swarmEnabled swarmSentinel'),
    find('together', '协作机制', '大家怎么配合 主记忆 互问 MCP 自主创作 用量 余量 配额 kinMasterMemoryRecall specialistMcp specialistPeerAsk applyToCreation quotaAwareDispatch showSpecialistQuota', 'advanced'),
    find('permission', 'Kin 自主操作权限', '她自己动手的时候 权限 仅限工作区 自动审核 完全放行 workspace-write auto danger-full-access'), find('claude', 'Claude 隐私保护', '说给 Claude 前先遮一遍 隐私过滤 改写 身份 敏感词 claudeCnDesensitize claudeSensitiveTerms claudeDesensitizeModel'),
    find('skills', '已保存技能', '存下来的做法 技能 删除 skills'), find('explore', '自主探索', '她自己出门逛 暂停 频率 间隔 方向'),
    find('workspace', '监听目录', '看哪些文件夹 工作区观察 白名单 目录 写入 编辑 时间窗口 windowHours allowWrite roots', 'advanced'), find('trees', '工作目录与隔离', '在哪儿做事 工作树 外部目录 Git Worktree 清理 上限 enableGitWorktrees maxWorktreesPerWork externalWorkRoot', 'advanced'),
    find('policy', 'Kin 自主权限', 'Kin 能替你做什么主 总指挥 微信代理 审批 只读 kinHostReadAccess wechatBrokerMode kinApprovalPolicy', 'advanced'),
    find('limits', '并发与限制', '一次能做多少 并发 预算 槽位 启动次数 时限 转发 层数 调度原则 backendSlots maxGlobalSlots maxSlotsPerWork workTotalBudgetSec maxBackendLaunchesPerWork roomRelayLimit maxRelayDepth orchestrationPrinciple', 'expert'),
    find('master', '总指挥模型', 'Kin 当总指挥时用的 主调度 路线 供应商 模型 推理强度 masterRoute', 'expert'),
  ],
  health: [
    find('health', '运行状态', '她好不好 健康 体检 立即检查 记忆进程 异常 回复 送达 worker'), find('freeze', '暂停后台', '让她歇一会儿 定时冻结 解冻 恢复 后台 无限期 freeze'),
    find('sleep', '记忆整理', '夜里整理 整理记忆 记忆睡眠 语义索引 向量 预览 归档 管理'), find('history', '近两周状态', '最近两周 体检历史 恢复 已解决', 'advanced'),
    find('rearview', '运行记录', '她走过的路 后视镜 匿名快照 导出 足迹 rearview', 'advanced'), find('latency', '回复耗时', '回你有多快 延迟 回想 开口 送达 latency', 'advanced'),
  ],
}

export interface Found {
  readonly section: Section
  readonly finds: readonly Find[]
}

/** Every row that answers to all the words, section by section. A row whose own name is meant stands before one that only knows the word. */
export function search(query: string): readonly Found[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return []
  return SECTION_IDS.map((section) => {
    const place = SETTINGS.find((one) => one.id === section)
    const home = `${place?.label ?? ''} ${place?.also ?? ''} ${place?.group ?? ''}`.toLowerCase()
    const named = (one: Find): boolean => words.every((word) => one.label.toLowerCase().includes(word))
    const finds = FINDS[section].filter((one) => {
      const text = `${one.label} ${one.also}`.toLowerCase()
      return words.every((word) => text.includes(word) || home.includes(word)) && (words.some((word) => text.includes(word)) || words.every((word) => (place?.label ?? '').toLowerCase().includes(word)))
    })
    return { section, finds: [...finds].sort((a, b) => Number(named(b)) - Number(named(a))) }
  }).filter(({ finds }) => finds.length > 0)
}

/** What one would see more of, one level further down. */
export const deeperThan = (section: Section, depth: Depth): readonly Find[] => {
  const next: Depth | undefined = depth === 'basic' ? 'advanced' : depth === 'advanced' ? 'expert' : undefined
  return next ? FINDS[section].filter((one) => one.depth === next) : []
}
