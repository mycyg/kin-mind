type Table = Readonly<Record<string, string>>

/** The word for a value the backend sent, or undefined when it is one nobody has translated: then the line is left out. */
export function known(value: unknown, table: Table): string | undefined {
  return typeof value === 'string' && Object.hasOwn(table, value) ? table[value] || undefined : undefined
}

/** Every value that can reach the screen and what is said for it. Read them with known(). */
export const WORDS = {
  view: { presence: '此刻', almanac: '日历册', studio: '工作室', settings: '设置' },
  section: { now: '此刻', swarm: '工作室', chat: '对话' },
  tab: { days: '日子', pages: '书页', memories: '记忆', people: '人物' },
  shelf: {
    all: '全部', creations: '手作', outing: '探索', memes: '表情包', diary: '日记', letters: '时光信', dreams: '梦境', moments: '便签', traits: '性格',
  },
  chat: { running: '回复中', offline: '无网络', looking: '连接中', error: '打开失败，请重试' },
  connection: { online: '', looking: '连接中', asleep: '家里电脑离线，先看缓存内容', offline: '当前无网络，先看缓存内容' },

  calendar: {
    reminder: '提醒', routine: '例行事项', daily: '待办事项', cycle: '周期事项', held: '稍后回复', waiting: '待发送', letter: '时光信', darkroom: '封存日记',
    review: '主动思考', step: '计划步骤', plan: '计划', work: '工作室任务', wish: '心愿', promise: '约定', sent: '已发出', diary: '日记',
    dream: '梦境', outing: '探索', creation: '手作', period: '多日日程', mark: '多日日程', anniversary: '纪念日',
  },
  by: { owner: '你记的', kin: '她记的' },
  cycle: { predicted: '推算中', due_unconfirmed: '晚于预期', paused: '已暂停推算' },

  outing: {
    running: '探索中', complete: '探索完成', completed: '探索完成', done: '探索完成', partial: '部分完成', failed: '未找到结果', interrupted: '已中断',
  },
  making: {
    running: '制作中', complete: '已完成', completed: '已完成', done: '已完成', partial: '未完成', failed: '制作失败', interrupted: '已中断',
  },
  cadence: { waiting: '冷却中', ready: '随时可出发' },
  frequency: { 'emotion-driven': '随心情', low: '偶尔探索', normal: '适中频率', balanced: '适中频率', high: '高频探索' },
  interest: { craft: '手艺', nature: '自然', tech: '技术' },
  wish: { wanted: '想做', waiting: '等待时机', in_progress: '进行中', resolved: '已实现', done: '已实现', archived: '已放下' },
  wishKind: { contact: '想找你', explore: '想了解', create: '想创作' },
  wishMove: { archived: '已放下', deferred: '还有关联事项，完成后再放下', 'dry-run': '' },
  concern: { open: '惦记着', easing: '稍有缓解', resolved: '已放下', archived: '已放下' },
  plan: { active: '进行中', paused: '已暂停', done: '已完成', completed: '已完成', abandoned: '已取消', cancelled: '已取消' },
  step: {
    pending: '未开始', ready: '即将开始', running: '进行中', waiting: '等待时机', unconfirmed: '待确认结果', blocked: '等待前置条件',
    done: '已完成', completed: '已完成', abandoned: '已取消',
  },

  lane: { review: '主动思考', daily: '每日回顾', enrichment: '记忆整理', preparation: '提前准备' },
  beat: {
    ok: '已完成', complete: '已完成', running: '运行中', idle: '空闲', paused: '已暂停', failed: '执行失败', deferred: '稍后执行',
    waiting: '等待时机', skipped: '已跳过', disabled: '未启用', 'deepseek-foreground-priority': '等待对话结束',
  },
  phase: { awake: '清醒', settling: '渐入静谧', resting: '休息中', waking: '刚醒来' },
  reply: { always: '每条必回', autonomous: '自主决定' },
  vigour: { low: '精力偏低', normal: '精力平稳', high: '精力充沛' },
  preset: { active: '高频', balanced: '均衡', saver: '省流', custom: '自定义' },

  trait: { established: '已稳定', candidate: '观察中', needs_review: '待你确认', revoked: '已撤销' },
  traitKind: {
    temperament: '脾气', habit: '习惯', habits: '习惯', preference: '喜好', style: '说话风格', value: '价值观', values: '价值观', boundary: '分寸',
    relationship_style: '相处方式', expression_habits: '表达习惯', sharing_preferences: '分享偏好', self_description: '自我认知', rhythm: '作息',
    rhythm_preferences: '作息偏好', craft: '手艺', creative_preferences: '创作偏好', interests: '兴趣', humor: '幽默感', aesthetics: '审美',
    exploration_preferences: '探索偏好',
  },
  traitTidy: { complete: '已整理', empty: '无需整理', waiting: '稍后整理', withheld: '暂未调整' },
  traitTaken: { revoked: '已撤销', 'already-revoked': '此前已撤销' },

  basis: {
    direct: '亲口所说', explicit: '亲口所说', observed: '观察所得', inferred: '推测得出', internal_thought: '自我思考', imagined: '梦境内容',
    documented: '已有记录', log: '已有记录', studio: '工作室记录', design: '讨论设计时提到', manual: '手动记录', owner_edited: '你编辑过',
  },
  memory: { fact: '事实记录', preference: '习惯偏好', plan: '计划打算', event: '事件脉络' },
  source: { direct: '直接引用', window: '上下文联想' },
  memoryDone: { memorable: '已记住', quiet: '不再提及', unquiet: '恢复提及', correct: '已修正', delete: '已遗忘' },
  clearing: { pending: '已遗忘，正在清理副本', complete: '已遗忘' },
  sleep: { expired: '已过期', exact_duplicate: '内容重复', near_duplicate: '内容相近' },
  recall: { hybrid: '', lexical_fallback: '部分记忆尚未建立语义索引，搜索可能有遗漏' },
  event: { all: '全部', active: '进行中', ongoing: '进行中', pending: '待跟进', resolved: '已结束', archived: '已归档' },
  eventBy: { auto: '自动整理', manual: '手动添加', merge: '合并生成' },
  archive: { off: '不读取', query: '按需查询', memory: '写入记忆' },
  archiveFrom: { wx4_sqlcipher: '微信电脑版数据库', wxr_sqlite: '导出 SQLite 文件', wx4_dir: '微信数据目录', moect_sqlite: '归档数据库' },

  bucket: { fact: '事实记录', preference: '习惯偏好', dated_cue: '重要日期', recent: '近期动态' },
  suggestion: { update: '建议修改为', retire: '建议移除' },
  role: { you: '你', owner: '共同主人', contact: '联系人', group: '群聊', stranger: '未登记' },
  chatKind: { p2p: '私聊', direct: '私聊', group: '群聊' },
  reach: {
    off: '当前未开启主动联系', 'proactive-off': '未开启主动联系', 'not-acquainted': '尚未互动过', 'quiet-hours': '当前为免打扰时段',
    'asked-to-wait': '已约定暂不打扰', 'waiting-for-reply': '等待对方回复', 'just-talked': '刚刚聊过', 'enough-today': '今日主动次数已达上限',
    paused: '通道异常，已暂停', 'no-actionable-desire': '暂无需要主动说的事', 'action-appraisal-pending': '正在判断是否发消息',
    'attempt-in-progress': '消息正在发送', 'draft-decision': '考虑后决定暂不发送', 'chose-to-wait': '选择先观察', 'nothing-new': '群聊暂无新消息',
    'draft-failed': '草稿生成失败', 'Draft or delivery conditions changed': '对方刚发来消息，先等待',
  },
  delivery: {
    pending: '待发送', accepted: '已送达', unknown: '送达状态未知', 'needs-review': '需确认送达', failed: '发送失败', cancelled: '已取消', withdrawn: '已撤回',
  },
  deliveryKind: { reply: '回复', contact: '主动联系', chime: '群聊插话', relay: '转达消息', reminder: '提醒', notice: '通知' },
  deliveryMove: {
    retry: '重新发送', cancel: '取消发送', 'confirm-delivered': '确认已送达', 'confirm-not-delivered': '标记未送达', dismiss: '忽略',
  },
  speaker: { assistant: 'Kin', user: '对方' },
  transport: { app: '本应用', wechat: '微信', feishu: '飞书', group: '群聊' },
  channel: {
    connected: '已连接', reachable: '可连接', connecting: '连接中', 'login-required': '需重新扫码', qr: '需重新扫码', stopped: '未启用', failed: '连接失败',
  },
  relay: {
    wss: '已连接', poll: '已连接（轮询）', connecting: '连接中', reconnecting: '重连中', stopped: '未启用', 'configuration-error': '地址或密钥有误',
  },

  letter: { sealed: '已封存', opened: '已拆封' },
  letterKind: { letter: '时光信', diary: '日记' },

  group: { ask: '待审批', doing: '进行中', done: '已完成', away: '已归档' },
  task: { running: '进行中', done: '已完成', stopped: '已停止', failed: '执行失败', interrupted: '已中断' },
  gate: {
    pass: '已通过检查', passed: '已通过检查', needs_revision: '需要修改', worktree_merge_conflict: '代码合并冲突', failed: '检查未通过', interrupted: '检查中断',
  },
  run: {
    'waiting-slot': '等待空闲槽位', 'waiting-workspace': '等待工作区空闲', 'waiting-input': '等待输入材料', 'waiting-permission': '等待审批',
    quiet: '暂时无输出', stalled: '已停滞', 'connection-retrying': '正在重连', 'quota-limited': '配额已用尽',
    partial: '部分完成', completed: '已完成', failed: '执行失败', interrupted: '已中断',
    preflight: '准备中', queued: '排队中', starting: '启动中', running: '进行中', parked: '等待回复', ending: '即将完成', ended: '已完成' },
  runRole: { work: '执行中', audit: '审查中', polish: '润色中' },
  member: { running: '运行中', inactive: '空闲', provisioning: '启动中', failed: '启动失败' },
  crewTask: { pending: '未开始', in_progress: '进行中', completed: '已完成', deleted: '' },
  seat: { ok: '已完成', failed: '执行失败', timeout: '已超时', aborted: '已中止' },
  tier: { 'human-approve': '逐项审批', 'kin-approve': 'Kin 预审', auto: '工作区自动', yolo: '完全自动' },
  tierShort: { 'human-approve': '逐项审批', 'kin-approve': 'Kin 预审', auto: '工作区自动', yolo: '完全自动' },
  tierNote: { 'human-approve': '每步操作都需要你确认', 'kin-approve': '由 Kin 审核后放行', auto: '仅可在任务目录内自动修改', yolo: '可修改工作区外的文件' },
  permission: { 'workspace-write': '仅限工作区', auto: '自动审核', 'danger-full-access': '完全放行' },
  quota: { available: '充足', low: '余额不足', limited: '已用尽' },
  quotaWindow: { '5h': '近 5 小时', weekly: '本周' },
  quotaLimit: { 'rate-limit': '请求频率受限', 'quota-exhausted': '配额已用尽' },
  stance: { agree: '达成共识', diverge: '存在分歧', unique: '独立观点', open: '待定' },
  notice: { approval: '等待审批', question: '有待回复', completion: '已完成', stalled: '已停滞' },
  decision: { allow: '已批准', deny: '已拒绝', escalate: '交由你决定' },
  opinion: { running: '分析中', completed: '已完成', failed: '分析失败', cancelled: '已取消', withdrawn: '已撤回', 'permission-denied': '缺少权限' },
  upload: { MODEL_DOES_NOT_SUPPORT_IMAGES: '当前模型不支持查看图片', FILE_NOT_STAGED: '文件上传未完成，请重选' },

  axis: { energy: '精力', company: '陪伴', load: '负荷' },
  band: { low: '偏低', steady: '平稳', high: '偏高' },
  feelingGroup: { mood: '心情', attachment: '亲近', vigilance: '牵挂', drive: '动力' },

  place: { 'phone-bridge': '跟随手机', manual: '手动设置' },
  precision: { coarse: '粗略定位', fine: '精确定位' },
  weather: { auto: '自动选择', qweather: '和风天气', 'open-meteo': 'Open-Meteo', fallback: '按时段估算' },
  weatherKey: { none: '未配置', keychain: '已存入钥匙串', env: '来自环境变量' },
  weatherLogin: { jwt: 'JWT 密钥对', apikey: 'API Key' },

  shell: { 'living-glass': '活玻璃', classic: '经典版' },
  colourWay: { auto: '跟随场景', own: '自定义颜色' },
  second: { sky: '跟随天色', own: '自定义' },
  daylight: { system: '跟随系统', light: '浅色', dark: '深色' },
  surface: { glass: '透亮', clear: '透亮', frosted: '磨砂', solid: '纸面' },
  motion: { living: '灵动', calm: '舒缓', still: '静止' },
  font: { muyao: '沐光手笺', suixin: '随心手写', sunny: '晴日手笺', wenkai: '霞鹜文楷', clean: '纯净黑体' },
  theme: { sakura: '樱花粉', glacier: '冰川蓝', sage: '鼠尾草', terracotta: '暖陶土', aurora: '极光紫', graphite: '石墨灰', custom: '自定义' },
  focus: { center: '居中', top: '顶部', bottom: '底部', left: '左侧', right: '右侧' },
  scene: {
    'spring-1': '蒲公英小径', 'spring-2': '春风花野', 'summer-1': '林间清溪', 'summer-2': '白桦林道', 'autumn-1': '银杏长廊', 'winter-1': '雪湖灯火',
  },

  lanes: { chat: '对话模型', task: '后台任务模型' },
  effort: {
    off: '关闭', none: '关闭', minimal: '极简', low: '轻量', medium: '标准', high: '深度', xhigh: '极深', max: '最高', ultra: '最高', persistent: '持续',
  },
  provider: { deepseek: 'DeepSeek', openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google', local: '本机' },
  voice: { deepseek: '云端语音', local: '本机语音' },
  voiceName: { stella: '海星', tide: '暗潮' },
  backend: {
    'claude-cli': 'Claude Code', 'codex-cli': 'Codex', 'agy-cli': 'Antigravity', 'dsh-route': '接入模型', 'kin-ephemeral': 'Kin 临时代理',
  },
  hostRead: { off: '仅限提交的材料', 'workspace-watch': '仅限监听目录', 'full-home': '可读取用户目录' },
  wechatTo: { strict: '禁止共享原话', brokered: '由 Kin 脱敏转述' },
  kinApproval: { off: '全部由你审批', 'safe-auto': '低风险自动放行', 'commander-full': '授权 Kin 决定' },
  peerAsk: { off: '独立执行', 'via-kin': '经由 Kin 转达' },
  recovery: { ready: '已就绪', pending: '恢复中', conflict: '状态冲突，需要你确认' },
  health: { error: '异常', warn: '警告' },
  checkup: { watch: '实时监控', self: '手动检查', daily: '每日巡检' },
  pace: { gathered: '合批等待', waited: '排队等待', recall: '记忆检索', firstWord: '首字响应', sent: '送达耗时' },
  bridge: { 'phone-bridge': '手机', phone: '手机' },
  waypoint: {
    turn: '收到消息', heartbeat: '后台触发', recall: '检索记忆', tool: '调用工具', model: '模型思考', appraisal: '决策评估', swarm: '启动协作', specialist: '帮手执行', gate: '结果检查', checkpoint: '保存快照',
  },
  receipt: { '✓': '已完成', '?': '状态未知', '!': '未完成' },
} as const satisfies Record<string, Table>

/** Values that must never be read out: every code above, but not the names people know. */
export const CODES: ReadonlySet<string> = new Set(
  Object.values(WORDS).flatMap((table) => Object.keys(table)).filter((key) => /^[a-z][a-z_-]+$/.test(key)),
)
