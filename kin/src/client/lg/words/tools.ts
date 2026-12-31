import { GOES_ON, HAS_HAN, human, underWay, unsigned, whole } from './guard.js'
import { beside, howMany, inARow } from './names.js'

/** One thing she reached for in a conversation, as the session log keeps it. */
export interface ToolCall { name?: string; arguments?: unknown }
type Args = Readonly<Record<string, unknown>>

/** The kinds of things she does, so that several of one kind can be said at once. */
type Sort = 'think' | 'look' | 'note' | 'tell' | 'hand' | 'glance' | 'other'
interface Tool { sort: Sort; did: (args: Args) => string }

const quoted = (args: Args, ...keys: string[]): string => {
  const text = keys.map((key) => human(args[key])).find(Boolean) ?? ''
  return text && text.length <= 24 ? `「${text.replace(/[。，；]$/, '')}」` : ''
}
const PERIOD = /生理期|月经|例假|姨妈|经期/

const HERS: Readonly<Record<string, Tool>> = {
  kin_recall: { sort: 'think', did: (args) => {
    const about = human(args.about ?? args.query).replace(/的?事情?$/, '')
    return about && about.length <= 16 ? beside('想了想', about, '的事') : '想了想以前的事'
  } },
  web_search: { sort: 'look', did: (args) => `查了查${quoted(args, 'query', 'q') || '网上怎么说'}` },
  web_fetch: { sort: 'look', did: (args) => {
    const site = /^https?:\/\/(?:www\.)?([\w.-]+)/i.exec(String(args.url ?? ''))?.[1]
    return site ? `看了看 ${site}` : '看了一个网页'
  } },
  kin_remind: { sort: 'note', did: (args) => `记了个提醒${quoted(args, 'text', 'title', 'what')}` },
  kin_daily_plan: { sort: 'note', did: (args) => `记了件要做的事${quoted(args, 'text', 'title')}` },
  kin_calendar_mark: { sort: 'note', did: (args) => `在日历册上圈了几天${quoted(args, 'text', 'title')}` },
  kin_routine: { sort: 'note', did: (args) => `定了件固定的事${quoted(args, 'what', 'title')}` },
  kin_cycle: { sort: 'note', did: (args) => PERIOD.test(human(args.title)) ? '记了生理期的日子' : quoted(args, 'title') ? `记了${quoted(args, 'title')}的日子` : '记了个日子' },
  kin_quiet: { sort: 'note', did: () => '记下了什么时候别打扰' },
  kin_tell: { sort: 'tell', did: (args) => {
    const to = String(args.to_name ?? args.to ?? '').trim()
    return /^[\p{L} .-]{1,20}$/u.test(to) ? beside('给', to, '捎了句话') : '捎了句话'
  } },
  kin_send_file: { sort: 'tell', did: () => '递过来一个文件' },
  kin_delegate: { sort: 'hand', did: (args) => `把${quoted(args, 'title', 'task') || '这件事'}交给了帮手` },
  kin_background: { sort: 'hand', did: (args) => `把${quoted(args, 'title', 'task', 'goal') || '这件事'}放在后面慢慢做` },
  subagent: { sort: 'hand', did: () => '叫了个帮手' },
  send_message: { sort: 'hand', did: () => '给帮手捎了句话' },
  kin_work_tell: { sort: 'hand', did: () => '给帮手捎了句话' },
  kin_work_stop: { sort: 'hand', did: () => '停止了一个帮手' },
  kin_work_answer: { sort: 'hand', did: ({ allow }) => allow ? '替你批准了' : '替你拒绝了' },
  kin_calendar: { sort: 'glance', did: () => '翻了翻日历册' },
  kin_work: { sort: 'glance', did: () => '看了看工作室' },
  list_agents: { sort: 'glance', did: () => '看了看帮手们在忙什么' },
}

const FROM_THE_PHONE: readonly (readonly [RegExp, string])[] = [
  [/usage/, '看了看手机用了多久'], [/sleep/, '看了看睡得怎么样'], [/heart/, '看了看心率'], [/steps/, '看了看走了多少路'],
  [/location/, '看了看你在哪儿'], [/notify/, '给手机发了条通知'], [/battery/, '看了看手机还有多少电'], [/status|network/, '看了看手机在不在线'],
]

const UNKNOWN = '动手做了点事'
function toolOf(name: string): Tool | undefined {
  if (Object.hasOwn(HERS, name)) return HERS[name]
  if (!/^(?:ext|phone)_/.test(name)) return undefined
  const found = FROM_THE_PHONE.find(([pattern]) => pattern.test(name.toLowerCase()))?.[1] ?? '看了看外面的情况'
  return { sort: 'glance', did: () => found }
}
function argsOf(raw: unknown): Args {
  let args = raw
  if (typeof raw === 'string') { try { args = JSON.parse(raw) } catch { return {} } }
  return args && typeof args === 'object' ? args as Args : {}
}

/** 想了想温室的事, 查了查「弹簧阻尼」: one line of what she did. A tool nobody knows is 动手做了点事. */
export function toolWord(tool: string | null | undefined, args?: unknown): string {
  return toolOf(tool ?? '')?.did(argsOf(args)) ?? UNKNOWN
}

const TOGETHER: Readonly<Record<Sort, (n: number) => string>> = {
  think: () => '想了想以前的事', look: (n) => beside('查了', howMany(n, '样东西')), note: (n) => beside('记下了', howMany(n, '件事')), tell: () => '捎了几句话',
  hand: () => '跟帮手说了几句', glance: () => '到处看了看', other: (n) => beside('做了', howMany(n, '件事')),
}

/** 她想了想温室的事, 她查了两样东西: everything she reached for before one answer, in one line. */
export function toolsSay(calls: readonly ToolCall[] | null | undefined): string {
  const groups = new Map<Sort, string[]>()
  for (const { name = '', arguments: args } of calls ?? []) {
    const sort = toolOf(name)?.sort ?? 'other'
    groups.set(sort, [...groups.get(sort) ?? [], toolWord(name, args)])
  }
  // what nobody has a word for comes last
  const known = [...groups].sort(([a], [b]) => Number(a === 'other') - Number(b === 'other'))
  const says = known.map(([sort, did]) => new Set(did).size === 1 ? did[0]! : TOGETHER[sort](did.length))
  const [first, second] = says
  if (!second) return first ? `她${first}` : ''
  const others = known.slice(1).flatMap(([, did]) => did).length
  return `她${first}，又${says.length === 2 ? second : beside('做了', howMany(others, '件事'))}`
}

/** What a helper is doing, read after 正在 or 可以. */
const HELPERS_DO: Readonly<Record<string, string>> = {
  work_host_find: '找电脑里的材料', work_host_read: '看电脑里的材料', work_stage_file: '备材料', work_stage_note: '写任务的来龙去脉', work_recall_memory: '翻以前的记忆',
  work_read_wechat_context: '翻微信里的话', work_search_files: '找文件', work_exec_command: '跑一条命令', work_call_specialist: '叫帮手', work_room_relay: '传话',
  work_room_post: '说进展', work_room_status: '看大家的进展', work_run_gate: '检查做得对不对', work_each: '请大家各答各的', work_read_run: '看大家的回答', work_board: '看做到哪儿了',
  write: '写文件', write_file: '写文件', read_image: '看图片', view_image: '看图片', update_plan: '整理任务步骤', todo_write: '整理任务步骤', task: '叫帮手', agent: '叫帮手',
}

type Craft = 'run' | 'drop' | 'move' | 'web' | 'net' | 'data' | 'write' | 'read' | 'find' | 'send'
/** The names that tools have in Claude Code, Codex, Antigravity and Gemini. The first that fits counts. */
const CRAFTS: readonly (readonly [Craft, RegExp])[] = [
  ['run', /(?:^|_)(?:bash|z?sh|shell|ssh|exec|execute|terminal|command|cmd|powershell|git)(?:_|$)/], ['drop', /(?:^|_)(?:delete|remove|unlink|rm)(?:_|$)/], ['move', /(?:^|_)(?:move|rename)(?:_|$)/],
  ['web', /web_?search|search_?web|google/], ['net', /(?:^|_)(?:fetch|webfetch|https?|url|browse|browser|network|download|upload|curl)(?:_|$)/], ['data', /(?:^|_)(?:sql|query|database|db)(?:_|$)/],
  ['write', /(?:^|_)(?:patch|edit|write|replace|notebook|create_file|update_file)(?:_|$)|^(?:update|create)$/], ['read', /(?:^|_)(?:read|view|cat|open)(?:_|$)/],
  ['find', /(?:^|_)(?:grep|glob|find|search|list|ls|explore)(?:_|$)/], ['send', /(?:^|_)(?:mail|email|message|sms|notify)(?:_|$)/],
]
const CRAFTS_DO: Readonly<Record<Craft, string>> = {
  run: '跑一条命令', drop: '删文件', move: '挪文件', web: '上网查', net: '看网页', data: '查数据库', write: '改文件', read: '看文件', find: '找文件', send: '发消息',
}
/** web_fetch, out of WebFetch or mcp__browser__web-fetch. */
const inOneCase = (tool: string) => tool.replace(/^mcp__.+?__/, '').replace(/([a-z\d])([A-Z])/g, '$1_$2').replaceAll('-', '_').toLowerCase()
const craftOf = (name: string) => CRAFTS.find(([, names]) => names.test(name))?.[0]

const helpersDo = (name: string) => Object.hasOwn(HELPERS_DO, name) ? HELPERS_DO[name]! : ''

/** 跑一条命令, 改文件: what a tool of the helpers does, without 正在; '' for one nobody knows. */
export function toolDoes(tool: string | null | undefined): string {
  const name = inOneCase(tool ?? ''), craft = craftOf(name)
  return helpersDo(name) || (craft ? CRAFTS_DO[craft] : '')
}

/* Verbs: what may stand after 正在 and after 想 */

const VERBS: ReadonlySet<string> = new Set((
  '整理 阅读 查看 查阅 查询 查证 查找 查清 查对 查账 搜索 搜集 检索 检查 检验 检测 核对 核实 核算 核查 对比 对照 对账 比较 比对 计算 统计 分析 解析 运行 执行 启动 测试 测量 验证 ' +
  '重放 回放 重跑 重试 重启 重建 重写 重构 重做 重装 重载 重连 重新 重置 重命名 构建 编译 打包 部署 发布 下载 上传 安装 卸载 升级 更新 翻译 绘制 生成 拟合 模拟 预测 估算 推算 推导 ' +
  '收集 采集 汇总 归纳 归类 归档 总结 概括 梳理 清理 清空 清除 清点 清洗 删除 删掉 移除 移动 迁移 合并 提交 推送 推到 拉取 同步 连接 连到 访问 读取 写入 写回 加载 载入 导出 导入 转换 转成 ' +
  '压缩 解压 扫描 抓取 爬取 处理 排查 定位 调试 调整 调用 调查 优化 格式化 标注 标记 分类 分组 分配 拆分 切分 排序 排版 筛选 过滤 提取 渲染 训练 评估 评审 复核 复查 审阅 审查 审核 校对 校验 校准 ' +
  '润色 起草 草拟 撰写 编写 编辑 编排 修改 修复 修补 修正 修订 修剪 修理 规划 设计 思考 考虑 琢磨 斟酌 推敲 探索 浏览 翻看 翻阅 打开 关闭 关掉 停止 停掉 暂停 恢复 备份 还原 回滚 撤销 撤回 取消 ' +
  '监听 监控 观察 盯着 补充 补齐 补上 补全 添加 增加 加上 加入 创建 新建 搭建 建立 初始化 配置 设置 切换 切到 替换 更换 更正 追踪 跟踪 跟进 询问 请教 讨论 商量 协调 安排 通知 发送 发出 回复 回答 ' +
  '购买 支付 预订 应用 接入 接上 复制 改名 换成 改成 改写 做成 了解 学习 研究 尝试 试着 试验 完善 细化 简化 缩小 放大 裁剪 剪辑 录制 播放 朗读 抄写 列出 罗列 拼接 组装 联网 联系 上网 使用 获取 ' +
  '开启 结束 挑选 选择 解决 理清 理顺 画出 算出 找出 挪动 覆盖 开放 上线 登录 注册 注销 订阅 转发 引用 记下 记录 保存 收拾 等待 准备 确认 锁定 解锁 授权'
).split(' '))
/** 读, but not 读数: verbs of one sign, and the signs that make another word of them. */
const SHORT_VERBS: ReadonlyMap<string, string> = new Map((
  '读数者音 看来似法样起上 写法手 改动进善革 查无 找到不齐 比平较如例分起赛特 算法力 跑道 测量点 画面质布风 译文者 修 删 搬 抄 拉 推荐进特 传感统说输 连续同接着 停电车机 装置饰 拆 编号码剧 数据字值量组学目 听说众 ' +
  '想法来必起 学生校期 做法 搭 换行 挪 抓 爬 扫 问题卷 催 试图剂卷题 等级比号额你着会 盯 挑战 选项手择 翻倍 存在量储款 剪 切 理由论解想 收到入件据 建议筑 给定出 清单晰楚晨 叫做 取决消 用户时量途处例 拟'
).split(' ').map(([verb = '', ...not]) => [verb, not.join('')]))
/** 整理照片, but not 对照组. */
const isLongVerb = (text: string) => (VERBS.has(text.slice(0, 2)) || VERBS.has(text.slice(0, 3))) && !/^..[组器员者率仪师]/.test(text)
const isVerb = (text: string) => isLongVerb(text) || SHORT_VERBS.get(text[0] ?? '')?.includes(text[1] ?? ' ') === false

/* Commands: what they would do, read after 想: 删掉 data 这个文件夹. Only what is certain is said. */

/** The kinds of deeds, and how a helper's own sentence speaks of each. One that speaks of something else is not believed. */
const SPEAKS_OF = {
  drop: /删|清|去掉|移除|丢/, move: /移|挪|搬|改名|命名|复制|拷|备份|归档|放|收/, write: /写|改|更新|修|加|补|建|存|换|整理|生成|调整|设|应用|记/,
  read: /看|读|查|找|搜|列|翻|核对|确认|了解|分析|比/, install: /装|升级|更新|补齐/, check: /测|检|验|查|构建|编译|打包|跑|运行|格式/,
  start: /启动|打开|开启|运行|跑|开始/, stop: /停|关|结束/, restart: /重启|重新启动|重新加载|重载/, save: /提交|保存|存|记/, push: /推|同步|上传|提交/,
  pull: /拉|更新|同步|下载|合|切|取/, link: /连|访问|请求|下载|获取|取|查|看|拉|读|抓|调用|浏览|打开|同步/, send: /发|传|提交|请求|调用|通知|写|同步|买|订|付|回复|留言|评论|登记|预约|报/, allow: /权限|运行/,
  /** Nobody can see from here what a script will do. */
  run: /(?!)/,
} satisfies Record<string, RegExp>
type Deed = keyof typeof SPEAKS_OF
/** `does` is empty where nobody can tell. `grave`: it cannot be undone or reaches where nothing of the task lies, so nobody should have to look for it. `at`: the other computer it reaches. */
interface Act { deed: Deed; does: string; grave: boolean; at: string }
const act = (deed: Deed, does: string, grave = false, at = ''): Act => ({ deed, does, grave, at })
const UNCLEAR = act('run', ''), HIDDEN = act('run', '', true)

/** In place of what only the shell knows, such as $DIR. */
const UNSEEN = '\u0000'
/** One command of a script: its words, the files it writes and the one it reads, what is poured into it, and what else runs inside of it. */
interface Step { words: string[]; into: string[]; out: string; fed: string; piped: boolean; inside: string[] }

/** Where the bracket closes that was opened before `from`. */
function closing(text: string, from: number): number {
  let depth = 1
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === "'") i = Math.max(i, text.indexOf("'", i + 1))
    else if (text[i] === '(') depth++
    else if (text[i] === ')' && --depth === 0) return i
  }
  return text.length
}

/** <<EOF, > file or 2>&1, what ends a command, and a gap. */
const SIGNS = /^(?:<<-?[ \t]*["']?([A-Za-z_]\w*)["']?|(&?>>?(?:&(?![\d-]))?|<<<|<>?)\|?(&[\d-])?|(&&|\|\||\|&?|;+|&|[()]|\r?\n)|([ \t]+))/
/** Takes a script apart as the shell would. */
function stepsOf(script: string): Step[] {
  const fresh = (piped: boolean): Step => ({ words: [], into: [], out: '', fed: '', piped, inside: [] })
  const steps: Step[] = [], unfed: (readonly [Step, string])[] = []
  let step = fresh(false), word: string | undefined, file = '', quoted = false, i = 0
  const add = (text: string) => { word = (word ?? '') + text }
  const upTo = (sign: string, from: number) => { const at = script.indexOf(sign, from); return at < 0 ? script.length : at }
  const endWord = () => {
    if (word === undefined) return
    if (file.includes('>')) step.into.push(word)
    else if (file === '<<<') step.fed = word
    else if (file) step.out = word
    else step.words.push(word)
    word = undefined
    file = ''
  }
  const endStep = (piped: boolean) => {
    endWord()
    const isEmpty = !step.words.length && !step.into.length && !step.inside.length
    if (!isEmpty) steps.push(step)
    step = fresh(piped || isEmpty && step.piped)
  }
  while (i < script.length) {
    const sign = script[i]!, next = script[i + 1] ?? '', ahead = script.slice(i, i + 99)
    if (sign === '\\') {
      if (next !== '\n') add(quoted && !/["\\$`]/.test(next) ? sign + next : next)
      i += 2
    } else if (sign === '"') {
      quoted = !quoted
      add('')
      i++
    } else if (sign === '`' || next === '(' && (sign === '$' || !quoted && /[<>]/.test(sign))) {
      const from = sign === '`' ? i + 1 : i + 2, to = sign === '`' ? upTo('`', from) : closing(script, from)
      if (script[from] !== '(') step.inside.push(script.slice(from, to))
      add(UNSEEN)
      i = to + 1
    } else if (sign === '$') {
      const [all = '$', long, short] = /^\$(?:\{(\w+)[^}]*\}|(\w+|[@*#?$!-])|(?='))/.exec(ahead) ?? [], name = long ?? short
      add(name === 'HOME' ? '~' : name === 'PWD' ? '.' : name ? UNSEEN : '')
      i += all.length
    } else if (quoted) {
      add(sign)
      i++
    } else if (sign === "'") {
      const to = upTo("'", i + 1)
      add(script.slice(i + 1, to))
      i = to + 1
    } else if (sign === '#' && word === undefined) i = upTo('\n', i)
    else {
      const [all = sign, end, redirect, aside, stop, space] = SIGNS.exec(ahead) ?? []
      i += all.length
      if (end) unfed.push([step, end])
      else if (redirect) {
        if (/^\d$/.test(word ?? '')) word = undefined // the 2 of 2>
        endWord()
        if (!aside) file = redirect
      } else if (space) endWord()
      else if (!stop) add(all)
      else {
        endStep(/^\|&?$/.test(stop))
        if (stop.endsWith('\n')) for (const [taker, last] of unfed.splice(0)) {
          const rest = script.slice(i), over = new RegExp(`^\\s*${last}\\s*$`, 'm').exec(rest)
          taker.fed = rest.slice(0, over?.index ?? rest.length)
          i += over ? over.index + over[0].length : rest.length
        }
      }
    }
  }
  endStep(false)
  return steps
}

type Flags = ReadonlyMap<string, string>
/** -rf is r and f, --force is force. What `takes` names has its value in the word behind it. */
function sift(words: readonly string[], takes = /^$/): { flags: Flags; names: string[] } {
  const flags = new Map<string, string>(), names: string[] = []
  const set = (flag: string, value: string) => flags.set(flag, [flags.get(flag), value].filter(Boolean).join('\n'))
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!, [, long, given] = /^--?([\w-]{2,})(?:=([\s\S]*))?$/.exec(word) ?? []
    if (word === '--') return { flags, names: [...names, ...words.slice(i + 1)] }
    if (!/^-./.test(word)) names.push(word)
    else if (long && (word.startsWith('--') || takes.test(long))) set(long, given ?? (takes.test(long) ? words[++i] ?? '' : ''))
    else for (let at = 1; at < word.length; at++) {
      if (!takes.test(word[at]!)) { set(word[at]!, ''); continue }
      set(word[at]!, word.slice(at + 1) || (words[++i] ?? ''))
      break
    }
  }
  return { flags, names }
}
const has = (flags: Flags, ...any: string[]) => any.some((flag) => flags.has(flag))
const valueOf = (flags: Flags, ...any: string[]) => any.map((flag) => flags.get(flag)).find((value) => value !== undefined)
/** The words behind a program, its own options and `own` words more. */
function behind(words: readonly string[], takes = /^$/, own = 0): string[] {
  let at = 1
  while (/^-./.test(words[at] ?? '') && words[at] !== '--') at += takes.test(words[at]!.replace(/^--?/, '')) ? 2 : 1
  at += own
  return words.slice(words[at] === '--' ? at + 1 : at)
}

/** Where a script runs, and the folders that belong to the task. */
interface Here { cwd: string; roots: readonly string[]; depth: number }
const isAbsolute = (path: string) => /^(?:[/~]|[A-Za-z]:\\)/.test(path)
/** The whole path of what a script names from where it stands. */
function placed(cwd: string, path: string): string {
  const parts: string[] = []
  for (const part of (isAbsolute(path) ? path : `${cwd}/${path}`).split('/')) {
    if (part === '..' && !/^(?:\.\.)?$/.test(parts.at(-1) ?? '')) parts.pop()
    else if (part !== '.' && (part || !parts.length)) parts.push(part)
  }
  return parts.join('/')
}
const NOBODYS = /^(?:\/private)?\/tmp(?:\/|$)|^\/dev\/|^\/var\/folders\//, THE_COMPUTERS = /^(?:~|\/(?:etc|usr|bin|sbin|opt|var|root|Library|System|Applications)(?:\/|$))/
/** Outside of the task's folder. Where nobody said which that is, only what surely belongs to the computer counts. */
function isFar(path: string, { cwd, roots }: Here): boolean {
  const full = placed(cwd, path)
  if (full.startsWith(UNSEEN) || NOBODYS.test(full)) return false
  if (!isAbsolute(full) || full.startsWith('/..')) return /^\/?\.\./.test(full)
  return roots.length ? !roots.some((root) => full === root || full.startsWith(`${root}/`)) : THE_COMPUTERS.test(full)
}
const SECRET = /(?:^|\/)\.(?:ssh|aws|gnupg|kube|netrc|npmrc|env)(?![\w-])|\bid_(?:rsa|ed25519|ecdsa)\b|\.(?:pem|p12|pfx|key|keystore)$|keychain|credential|passw(?:or)?d|shadow$/i

/** data, hosts, 「旧照片」: the last name of a path, or '' if nobody could read it out. */
function named(path: string): string {
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1)!
  if (!/^[\p{L}\p{N}._@+-][\p{L}\p{N}._@+() -]{0,47}$/u.test(name) || /^[.-]+$|^(?=.*\d)[\da-f-]{12,}$/i.test(name)) return ''
  return HAS_HAN.test(name) || name.includes(' ') ? `「${name}」` : /^[\p{L}\p{N}]/u.test(name) ? name : ` ${name}`
}
const isFile = (path: string) => /[^./]\.[a-z]\w{0,7}$/i.test(path)
/** data 这个文件夹, a.txt 和 b.txt 这两个文件, 三个文件, logs 里的 .log 文件, 一些文件. */
function these(paths: readonly string[], what = '个文件'): string {
  const names = paths.map(named), [first = ''] = paths, [all, folder = '', ending] = /^(?:(.*)\/)?\*(\.\w{1,8})?$/.exec(first) ?? []
  if (paths.length === 1 && all) return beside(named(folder) || '这', ending ? `里的 ${ending} 文件` : '里的所有东西')
  if (!first || paths.some((path, at) => /[*?\u0000]/.test(path) && !names[at])) return `一些${what.slice(1)}`
  if (paths.length > 2 || !names.every(Boolean)) return howMany(paths.length, what)
  return beside(inARow(names), names.length > 1 ? `这两${what}` : `这${what}`)
}
/** report.md, src 和 tests, 三样东西: the same where nobody can tell a file from a folder. */
const things = (paths: readonly string[]) => these(paths, '样东西').replace(/ ?这两?样东西$/, '')

const OUTSIDE = '文件夹外面的'
const reads = (paths: readonly string[], here: Here) =>
  act('read', beside('看', paths.some((path) => isFar(path, here)) ? OUTSIDE : '', these(paths)), paths.some((path) => SECRET.test(path)))
/** What lies outside of the folder is not the task's to change, so that has to be seen. */
const writes = (paths: readonly string[], here: Here, how = '改', what?: string) =>
  act('write', beside(how, these(paths, what)), paths.some((path) => SECRET.test(path) || isFar(path, here)))
/** What nobody should miss: the whole computer, everything one has, this very folder. */
const EVERYTHING: readonly (readonly [RegExp, string])[] = [[/^\/\*?$/, '电脑里的所有东西'], [/^~\/?\*?$/, '你个人文件夹里的所有东西'], [/^\.\/?\*?$|^\*$/, '这个文件夹里的所有东西']]
function drops(paths: readonly string[], withFolders = false): Act {
  const all = EVERYTHING.find(([names]) => paths.some((path) => names.test(path)))?.[1]
  const what = !withFolders || paths.length > 0 && paths.every(isFile) ? '个文件' : paths.some(isFile) ? '样东西' : '个文件夹'
  return act('drop', beside('删掉', all ?? these(paths, what)), true)
}
function moves(how: '移到' | '复制到', from: readonly string[], to: string, here: Here): Act {
  const [first = ''] = from, what = beside('把', things(from)), goal = named(to), isSame = !!goal && named(first) === goal
  const folderOf = (path: string) => placed(here.cwd, path).replace(/[^/]*$/, '')
  if ([to, ...from].some((path) => path.startsWith('/dev/'))) return HIDDEN
  if (/\.Trash\b/.test(to)) return act('move', beside(what, '扔进废纸篓'))
  if (to.includes(UNSEEN) && !goal) return act('move', '')
  if (how === '移到' && from.length === 1 && !isSame && isFile(first) && isFile(to) && folderOf(first) === folderOf(to)) return act('move', beside(what, '改名成', goal))
  return act('move', beside(what, how, named(isSame ? folderOf(to) : to) || '另一个地方'), isFar(to, here))
}

/** The computer an address leads to, or '' when nobody can tell. */
function hostOf(address: string): string {
  const host = /^(?:[a-z][\w+.-]*:\/\/)?(?:[^/@\s]*@)?([\w.-]+)(?::\d+)?(?:[/?#:]|$)/i.exec(address)?.[1] ?? ''
  return /^(?:localhost|127(?:\.\d+){3}|0\.0\.0\.0)$/i.test(host) ? '这台电脑' : host.replace(/^www\./, '')
}
/** The same, but '' for this one. */
const otherOf = (address: string) => hostOf(address).replace(/^这台电脑$/, '')
const placeOf = (address: string) => hostOf(address) === '这台电脑' ? '这台电脑上的一个服务' : hostOf(address) || '一个网址'
const ENDS_AN_ADDRESS = 'com|org|net|io|dev|cn|ai|co|edu|gov|cloud|local|lan'
const ADDRESS = new RegExp(`^[a-z][\\w+.-]*://|^(?:(?:[\\w-]+\\.)+(?:${ENDS_AN_ADDRESS})|localhost|\\d+(?:\\.\\d+){3})(?::\\d+)?(?:/|$)|^(?:[\\w-]+\\.)+[a-z]{2,}:\\d+`, 'i')
const isAddress = (word: string) => ADDRESS.test(word)
/** An address that is only looked at, given something, or told to remove something. */
function links(address: string, method = '', isGiven = false): Act {
  if (/^delete$/i.test(method)) return act('drop', beside('让', placeOf(address), '删掉一样东西'), true, otherOf(address))
  return isGiven || /^(?:post|put|patch)$/i.test(method) ? act('send', beside('往', placeOf(address), '发数据'), false, otherOf(address)) : act('link', beside('连到', placeOf(address)), false, otherOf(address))
}
const uploads = (file: string, address: string) => act('send', beside('把', named(file) || '一个文件', '传到', placeOf(address)), SECRET.test(file), otherOf(address))
/** What comes down goes by the name it is kept under, or by the last one in its address. */
function downloads(address: string, goal: string, here: Here): Act {
  const name = named(goal || (/\/[^/?#]+\.\w{1,8}(?=[?#]|$)/.exec(address)?.[0] ?? ''))
  return act('link', beside('从', placeOf(address), '下载', name || '一个文件'), isFar(goal, here), otherOf(address))
}
const CURL_TAKES = /^(?:[HdFoTXAuebmwKxCrE]|data.*|header|output|form.*|request|url|user|user-agent|upload-file|json|cookie.*|max-time|retry.*|connect-timeout|write-out|proxy|cacert|cert|key)$/
const WGET_TAKES = /^(?:[OPoUatT]|output-document|directory-prefix|header|post-data|post-file|method|user|password|user-agent|tries|timeout)$/
function fetches(isWget: boolean, words: readonly string[], step: Step, here: Here): Act {
  const { flags, names } = sift(words, isWget ? WGET_TAKES : CURL_TAKES), address = flags.get('url') ?? names.find(isAddress) ?? names.at(-1) ?? ''
  const sent = valueOf(flags, 'd', 'data', 'data-raw', 'data-binary', 'data-urlencode', 'F', 'form', 'json', 'post-data', 'post-file')
  const file = isWget ? undefined : valueOf(flags, 'T', 'upload-file') ?? /(?:^|=)@([^;\n-][^;\n]*)/m.exec(sent ?? '')?.[1]
  if (file) return uploads(file, address)
  const goal = (isWget ? valueOf(flags, 'O', 'output-document') : valueOf(flags, 'o', 'output') ?? step.into[0]) ?? ''
  const isKept = isWget ? !goal.startsWith('-') : has(flags, 'O', 'remote-name') || !!goal && !/^(?:-|\/dev\/null)$/.test(goal)
  return !isKept || sent !== undefined ? links(address, valueOf(flags, 'X', 'request', 'method'), sent !== undefined) : downloads(address, goal, here)
}

const branch = (name: string) => /^[\p{L}\p{N}][\p{L}\p{N}._/#-]{0,47}$/u.test(name) && !/^HEAD\b|^[\da-f]{7,}$/.test(name) ? name : ''
const LOOKS_BACK = act('read', '看改动的记录')
const applies = (patch: string) => act('write', beside('应用', patch ? these([patch], '个补丁') : '一个补丁'))
/** git, behind the options of its own. */
function gits([verb = '', ...rest]: readonly string[]): Act {
  const { flags, names } = sift(rest, /^(?:[mbBcC]|message|branch|author|date|depth|source)$/), [first = '', second = ''] = names, to = branch(first)
  const undone = (paths: readonly string[]) => {
    const isAll = !paths.length || paths.some((path) => /^(?:\.|:\/|\*)$/.test(path))
    return act('drop', isAll ? '丢掉所有还没提交的改动' : beside('丢掉', things(paths), '里没提交的改动'), true)
  }
  switch (verb) {
    case 'push': {
      const goal = branch(second.replace(/^\+/, '').split(':').at(-1)!.replace(/^refs\/\w+\//, '')), there = goal && `${goal} 分支`
      if (has(flags, 'delete', 'd') || second.startsWith(':')) return act('drop', beside('删掉远端的', there || '一个分支'), true)
      const isForced = has(flags, 'f', 'force', 'force-with-lease', 'mirror', 'prune') || second.startsWith('+')
      return isForced ? act('push', beside('强行推送，盖掉远端的', there || '内容'), true) : act('push', beside('把改动推送到', there || '远端'))
    }
    case 'add': return act('read', '备好要提交的改动')
    case 'commit': return act('save', has(flags, 'amend') ? '改写上一次提交' : '提交这次的改动')
    case 'reset':
      if (!has(flags, 'hard', 'merge', 'keep')) return act('save', '重置 Git 状态，保留工作区改动')
      return /^(?:HEAD)?$/.test(first) ? undone([]) : act('drop', '退回另一个版本，丢掉现在的改动', true)
    case 'clean': return has(flags, 'n', 'dry-run') ? LOOKS_BACK : act('drop', '删掉没提交过的新文件', true)
    case 'checkout': case 'switch': {
      const made = valueOf(flags, 'b', 'B', 'c', 'C'), at = rest.indexOf('--')
      const files = at < 0 ? names.filter((name) => name === '.' || isFile(name)) : rest.slice(at + 1)
      if (made !== undefined) return act('save', beside('新建', branch(made), branch(made) ? '这个分支' : '一个分支'))
      return files.length ? undone(files) : has(flags, 'f', 'force', 'discard-changes') ? undone([]) : act('pull', beside('切到', to ? `${to} 分支` : '另一个版本'))
    }
    case 'restore': return has(flags, 'staged', 'S') && !has(flags, 'worktree', 'W') ? act('save', '撤回备好要提交的改动') : undone(names)
    case 'stash':
      if (/^(?:list|show)$/.test(first)) return LOOKS_BACK
      return /^(?:drop|clear)$/.test(first) ? act('drop', '删除贮藏的改动', true) : act('save', /^(?:pop|apply)$/.test(first) ? '恢复贮藏的改动' : '贮藏未提交的改动')
    case 'branch': case 'tag': {
      const what = verb === 'tag' ? '版本标签' : '分支', one = to ? `${to} 这个${what}` : `一个${what}`
      if (has(flags, 'd', 'D', 'delete')) return act('drop', beside('删掉', one), true)
      return first && !has(flags, 'l', 'list', 'contains') ? act('save', beside('新建', one)) : LOOKS_BACK
    }
    case 'pull': case 'fetch': return act('pull', '把远端的改动拉下来')
    case 'merge': return act('pull', beside('把', to || '另一个', '分支合进来'))
    case 'rebase': return act('save', beside('把改动接到', to || '另一个', '分支后面'))
    case 'revert': return act('save', '撤销先前的一次提交')
    case 'filter-branch': case 'filter-repo': return act('save', '改写以前所有的提交', true)
    case 'apply': case 'am': return applies(first)
    case 'clone': {
      const project = named(first.replace(/\.git\/?$/, ''))
      return act('link', beside('从', hostOf(first) || '网上', '下载', project, project ? '这个项目' : '一个项目'), false, otherOf(first))
    }
    case 'config': case 'remote': case 'submodule': return names.length < 2 ? LOOKS_BACK : act('write', '改 git 的设置')
    default: return /^(?:status|log|diff|show|blame|reflog|rev-parse|rev-list|ls-files|ls-remote|describe|shortlog|grep)$/.test(verb) ? LOOKS_BACK : act('run', '', DANGER.test([verb, ...rest].join(' ')))
  }
}

const SERVES: readonly (readonly [RegExp, Deed, string])[] = [
  [/restart|reload|kickstart/, 'restart', '重启'], [/^(?:stop|disable|mask|unload|bootout|delete)$/, 'stop', '停掉'], [/^(?:start|enable|unmask|load|bootstrap)$/, 'start', '启动'],
]
/** systemctl restart nginx, service nginx restart, brew services stop redis. */
function serves(words: readonly string[]): Act {
  const { names } = sift(words, /^[Hn]$/), found = SERVES.find(([verbs]) => names.some((name) => verbs.test(name)))
  if (!found) return act('read', '看服务的情况')
  const [verbs, deed, does] = found
  const [name = '', another] = names.filter((one) => !verbs.test(one) && !/^(?:gui|user)\/\d+$/.test(one)).map((one) => named(one).replace(/\.(?:service|plist)$/, ''))
  return act(deed, name === 'all' || another ? `${does}几个服务` : name ? beside(does, name, '这个服务') : `${does}一个服务`)
}

const FOR_THE_COMPUTER = /^(?:brew|apt|apt-get|yum|dnf|apk|pipx)$/, INSTALLERS = /^(?:npm|pnpm|yarn|bun|pip\d?|pipx|uv|poetry|gem|cargo|brew|apt|apt-get|yum|dnf|apk)$/
/** npm install lodash, pip install -r requirements.txt, brew upgrade; undefined for what else these programs do. */
function installs(name: string, [verb = '', ...rest]: readonly string[]): Act | undefined {
  const { flags, names } = sift(rest, /^(?:[rctCw]|requirement|target|prefix|registry|index-url|filter|group)$/)
  const forAll = FOR_THE_COMPUTER.test(name) || has(flags, 'g', 'global'), source = names.find((one) => one.includes('://'))
  const called = names.map((one) => /^@?[\w.-]+(?:\/[\w.-]+)?/.exec(one)?.[0] ?? ''), many = howMany(called.length, '样东西')
  const what = !called.every(Boolean) ? many : called.length < 4 ? inARow(called) : `${called.slice(0, 2).join('、')} 等${many}`
  if (/^(?:install|i|add|ci|sync)$/.test(verb) || name === 'yarn' && !verb) {
    if (source) return act('install', beside('从', placeOf(source.replace(/^git\+/, '')), '安装一样东西'), true)
    if (names.length && names[0] !== '.') return act('install', beside(forAll ? '在这台电脑上安装' : '安装', what))
    return forAll ? undefined : act('install', '装好这个项目要用的东西')
  }
  if (/^(?:uninstall|remove|rm|purge|autoremove)$/.test(verb)) return act('drop', beside('卸载', what || '用不着的东西'), forAll)
  if (/^(?:update|upgrade|up)$/.test(verb)) return act('install', beside('更新', what || (forAll ? '这台电脑上的软件' : '这个项目要用的东西')))
  return /^(?:list|ls|outdated|audit|view|info|show|search|why|freeze)$/.test(verb) ? act('read', '看装了哪些东西') : undefined
}

type Rule = readonly [pattern: string, deed: Deed, does: string, grave?: true]
/** NPM and TABLE stand for what comes again and again; $1 is a name out of the command. */
const ruled = (...rules: readonly Rule[]) => rules.map(([pattern, deed, does, grave]) => ({ deed, does, grave, pattern: new RegExp(`^(?:${pattern
  .replaceAll('NPM', '(?:npm|pnpm|yarn|bun|make|just)(?: run)?')
  .replace('TABLE', '(?:if (?:not )?exists )?(?:["`\\[]?\\w+["`\\]]?\\.)?["`\\[]?([\\p{L}_][\\p{L}\\p{N}_-]*)')})`, 'iu') }))
/** Commands that say themselves what they do. */
const COMMANDS = ruled(
  ['mkfs|newfs|wipefs|fdisk|diskutil (?:erase|partition|reformat)', 'drop', '格式化一块磁盘', true],
  ['(?:reboot|systemctl reboot|shutdown .*-r) ', 'restart', '重启这台电脑', true],
  ['(?:shutdown|poweroff|halt|systemctl (?:poweroff|halt|suspend)) ', 'stop', '关掉这台电脑', true],
  ['(?:defaults write|networksetup|systemsetup|pmset|sysctl|ufw|iptables|csrutil|passwd|useradd|usermod) ', 'write', '改这台电脑的设置', true],
  ['security ', 'read', '看钥匙串里的密码', true],
  ['crontab .*-r ', 'drop', '删掉所有定时要做的事', true],
  ['crontab .*-l ', 'read', '看定时要做的事'],
  ['crontab ', 'write', '改定时要做的事', true],
  ['(?:mail|mailx|sendmail|mutt) ', 'send', '发一封邮件', true],
  ['(?:NPM|cargo|poetry|uv|twine|gem) (?:publish|deploy|release|upload)(?::\\S+)? ', 'send', '把这个项目发布出去', true],
  ['docker(?: compose|-compose) down .*(?:-v|--volumes) ', 'drop', '停掉这个项目，连它的数据一起删掉', true],
  ['docker(?: compose|-compose) (?:down|stop) ', 'stop', '停掉这个项目'],
  ['docker(?: compose|-compose) up |(?:vite|nodemon|uvicorn|gunicorn|http-server|serve) |(?:next|astro) (?:dev|start) |(?:flask|cargo|flutter) run ' +
    '|python\\S* -m (?:http\\.server|flask|uvicorn) |NPM (?:start|dev|serve|preview)(?::\\S+)? ', 'start', '启动这个项目'],
  ['(?:\\S+ )+--(?:fix|write) |(?:black|isort|gofmt|rustfmt|prettier) |(?:cargo|go|ruff) (?:fmt|format) |NPM (?:format|fmt) ', 'write', '整理代码的格式'],
  ['(?:pytest|jest|vitest|mocha|rspec|phpunit|ctest|tox) |python\\S* -m (?:pytest|unittest) |node (?:\\S+ )*--test |(?:NPM|go|cargo|swift|deno|dotnet|mvn|gradlew?|xcodebuild|playwright)' +
    '(?: -\\S+)* (?:\\w+:)*(?:tests?|t|check|test\\w*UnitTest|e2e|unit)(?::\\S+)? ', 'check', '跑一遍测试'],
  ['(?:eslint|ruff|flake8|pylint|mypy|pyright|shellcheck) |tsc (?:\\S+ )*--noEmit |cargo clippy |NPM (?:lint|typecheck|type-check)(?::\\S+)? ', 'check', '检查一遍代码'],
  ['(?:tsc|webpack|rollup|esbuild|cmake|ninja|xcodebuild) |make (?:-\\S+ )*$|(?:NPM|vite|next|cargo|go|swift|mvn|gradlew?|docker|docker compose|dotnet)' +
    '(?: -\\S+)* (?:\\w+:)*(?:build|package|assemble\\w*|compile\\w*|bundle\\w*|all)(?::\\S+)? ', 'check', '构建这个项目'],
  ['(?:NPM|gradlew?) ([A-Za-z][\\w:.-]*) ', 'run', '运行 $1 这个脚本'],
  ['python\\S* -m venv (?:\\S+ )*?(\\S+) $', 'write', '新建 $1 这个运行环境'],
  ['(?:unzip|gunzip|tar (?:-\\S*x|x)\\S*) ', 'write', '解开一个压缩包'],
  ['(?:zip|gzip|tar (?:-\\S*c|c)\\S*) ', 'write', '把文件打成一个压缩包'],
  ['(?:ps|top|uname|whoami|id|hostname|date|uptime|printenv|free|df|du|sw_vers|lsof|netstat|ifconfig|journalctl|which|defaults read|docker (?:ps|images|logs|inspect)) ', 'read', '看电脑的情况'],
  ['(?:ls|tree|eza) ', 'read', '看文件夹里有什么'],
  ['(?:find|fd|locate|mdfind) ', 'read', '找文件'],
)
const STATEMENTS = ruled(
  ['drop table TABLE', 'drop', '删掉 $1 这张表', true], ['drop (?:database|schema) TABLE', 'drop', '删掉 $1 这个数据库', true], ['drop ', 'drop', '删掉数据库里的一样东西', true],
  ['truncate (?:table )?TABLE', 'drop', '清空 $1 这张表', true],
  ['delete from TABLE .*\\bwhere\\b', 'drop', '删掉 $1 这张表里的一些记录', true], ['delete from TABLE', 'drop', '删掉 $1 这张表里的所有记录', true],
  ['update TABLE .*\\bwhere\\b', 'write', '改 $1 这张表里的一些记录', true], ['update TABLE', 'write', '改 $1 这张表里的所有记录', true],
  ['alter table TABLE', 'write', '改 $1 这张表的样子', true], ['(?:insert|replace) (?:or \\w+ )?into TABLE', 'write', '往 $1 这张表里加记录'], ['create (?:\\w+ )*?table TABLE', 'write', '新建 $1 这张表'],
  ['(?:grant|revoke|(?:create|alter) (?:user|role)) ', 'allow', '改数据库的权限', true],
  ['(?:select|with) (?!.*\\b(?:delete|update|insert|drop)\\b).*?\\bfrom TABLE', 'read', '查 $1 这张表'], ['(?:select|show|describe|explain|pragma|\\\\d|\\.tables|\\.schema)', 'read', '查一查数据库'],
)
function told(line: string, rules: ReturnType<typeof ruled>): Act | undefined {
  if (line.length > LONGEST_LINE) return HIDDEN
  for (const { pattern, deed, does, grave } of rules) {
    const found = pattern.exec(line), name = named(found?.[1] ?? '').trim()
    if (found) return act(deed, !name ? does.replace(/ \$1 这/, '一') : name.startsWith('「') ? does.replace(' $1 ', () => name) : does.replace('$1', () => name), grave)
  }
  return undefined
}
const queries = (sql: string): Act[] => sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/'[^']*'/g, "''").split(';')
  .map((one) => `${one.replace(/\s+/g, ' ').trim()} `).filter((one) => !/^(?: |begin |commit |set |use |end )/i.test(one)).map((one) => told(one, STATEMENTS) ?? HIDDEN)

/** Programs that only run another one: which of their options have a value, and how many words of their own stand before it. */
const WRAPS: Readonly<Record<string, readonly [takes: RegExp, own?: number]>> = {
  sudo: [/^(?:[ugpCDRTh]|user|group|prompt|chdir)$/], doas: [/^[uC]$/], env: [/^(?:[uC]|unset|chdir)$/], nohup: [/^$/], command: [/^$/], exec: [/^a$/], time: [/^[fo]$/],
  nice: [/^(?:n|adjustment)$/], timeout: [/^(?:[ks]|signal|kill-after)$/, 1], xargs: [/^(?:[nIPLdsEa]|max-args|max-procs|delimiter)$/], npx: [/^(?:p|package)$/],
  'npm exec': [/^$/, 1], 'pnpm exec': [/^$/, 1], 'bundle exec': [/^$/, 1], 'poetry run': [/^$/, 1], 'uv run': [/^(?:with|python)$/, 1],
}
/** What stands around a command, and what does nothing that is worth a word. */
const SYNTAX = /^(?:if|then|elif|else|while|until|do|function|[!{}])$|^\w+=/
const QUIET = new RegExp(`^(?:${'cd echo printf true false : test \\[ \\[\\[ export unset set local shift return exit break continue sleep wait read fi done esac for case type seq basename dirname tr tee pbcopy'.replaceAll(' ', '|')})$`)
const SHELLS = /^(?:ba|z|da|k|fi)?sh$/, RUNNERS = /^(?:python[\d.]*|node|deno|bun|tsx|ts-node|ruby|perl|php|osascript|java|swift|go)$/
/** Programs that show files, and those whose first word says what to look for. */
const SHOWS = /^(?:cat|less|more|head|tail|wc|file|stat|strings|diff|cmp|sort|uniq|cut|md5|shasum|sha256sum)$/, SIFTS = /^(?:grep|rg|awk|sed|jq|perl)$/
/** What is dangerous by its words alone, whatever the program is. */
const DANGER = new RegExp('\\b(?:su|rm|rmi|rmdir|unlink|shred|dd|mkfs|delete|destroy|terminate|truncate|purge|prune|drop\\w*|erase|wipe|flush\\w*|clean|publish|deploy|uninstall|reset|revoke|' +
  'p?kill(?:all)?|shutdown|reboot|poweroff|halt)\\b|(?:^| )--?(?:force|hard|no-preserve-root)\\b|\\bbranch\\s-D\\b', 'i')
/** Nobody can say in one sentence what a longer script does, or a longer line of it. */
const LONGEST = 20_000, LONGEST_LINE = 4000

const programOf = (word = '') => word.split('/').at(-1)!.toLowerCase()
const isLoading = (step: Step) => /^(?:curl|wget)$/.test(programOf(step.words[0]))
/** Whether a shell runs what comes through the pipe, without anybody having seen it. */
const isTrusting = (step: Step | undefined) => !!step?.piped && SHELLS.test(programOf(step.words.find((word) => !/^(?:sudo|env|-.*)$/.test(word)))) && !step.words.some((word) => /^-[a-z]*c$/.test(word))
/** What echo hands on, word for word. */
const printed = (step: Step | undefined) => step && /^(?:echo|printf)$/.test(programOf(step.words[0])) ? step.words.slice(1).join(' ') : ''
const BLINDLY = act('run', '直接运行一段看不见内容的脚本', true)
const isSeen = (file: string) => !!named(file) || !file.includes(UNSEEN)
/** `line` is all that is said to it. */
const aScript = (file: string, line: string) => !isSeen(file) ? BLINDLY : act('run', beside('运行', these([file], isFile(file) ? '个脚本' : '个程序')), DANGER.test(line))
const elsewhere = (place: string, acts: readonly Act[], other = '') => acts.map(({ deed, does, grave, at }) => act(deed, does && beside(place, does), grave, other || at))
/** What a script does; where nothing is worth a word it still does something. */
const does = (script: string, here: Here): Act[] => { const acts = scriptDoes(script, here); return acts.length ? acts : [UNCLEAR] }

/** One command of a script. `from` is the one it gets its words from through a pipe. */
function commandDoes(step: Step, from: Step | undefined, here: Here): Act[] {
  let words: readonly string[] = step.words, isRoot = false
  for (;;) {
    while (words.length && SYNTAX.test(words[0]!)) words = words.slice(words[0] === 'function' ? 2 : 1)
    const name = programOf(words[0]), key = [name, `${name} ${words[1]}`].find((one) => Object.hasOwn(WRAPS, one))
    if (!key) break
    isRoot ||= /^(?:sudo|doas)$/.test(name)
    words = [...behind(words, ...WRAPS[key]!), ...name === 'xargs' ? [UNSEEN] : []]
  }
  const name = programOf(words[0]), acts = words.length ? programDoes(name, words, step, from, here) : []
  const files = [...step.into, ...name === 'tee' ? sift(words.slice(1)).names : []].filter((path) => !/^\/dev\/(?:null|std\w+|tty)$/.test(path))
  const onlyShows = acts.every(({ deed }) => deed === 'read')
  if (files.length && /^(?::|true)?$/.test(name)) acts.push(act('drop', beside('清空', these(files)), true))
  else if (files.length && !isLoading(step) && (onlyShows || files.some((path) => isFar(path, here)))) acts.splice(0, onlyShows ? acts.length : 0, writes(files, here))
  if (!isRoot) return acts
  return elsewhere('用管理员权限', acts.length ? acts : [UNCLEAR]).map((one) => ({ ...one, does: one.does || '用管理员权限运行一条命令', grave: true }))
}

function programDoes(name: string, words: readonly string[], step: Step, from: Step | undefined, here: Here): Act[] {
  const rest = words.slice(1), line = `${[name, ...rest].map((word) => word.replace(/\s+/g, '\u00a0')).join(' ')} `, first = rest[0] ?? '', last = rest.at(-1) ?? ''
  const heard = step.fed || printed(from), isGrave = () => DANGER.test(`${line}${heard}`)
  if (SHELLS.test(name)) {
    const at = rest.findIndex((word) => /^-[a-z]*c$/i.test(word)), { flags, names } = sift(rest, /^[oO]$/), file = flags.has('s') ? '' : names[0] || step.out
    if (at < 0 && file && isSeen(file)) return [aScript(file, line)]
    const text = at < 0 ? heard : rest[at + 1] ?? ''
    if (text && text !== UNSEEN) return does(text, here)
    const source = [...from ? [from] : [], ...step.inside.flatMap(stepsOf)].filter(isLoading).map((one) => one.words.find(isAddress))[0]
    return [source ? act('run', beside('从', placeOf(source), '下载一段脚本，直接运行'), true) : BLINDLY]
  }
  if (name === 'eval') return [BLINDLY]
  if (name.includes(UNSEEN)) return [HIDDEN]
  if (QUIET.test(name)) return []
  switch (name) {
    case 'source': case '.': return /activate$|\.env$|rc$|profile$|nvm\.sh$/.test(first) ? [] : /^\/dev\//.test(first) ? [BLINDLY] : [aScript(first, line)]
    case 'trap': return /^-?$/.test(first) ? [] : scriptDoes(first, here)
    case 'alias': return rest.flatMap((word) => scriptDoes(word.replace(/^[^=]*=?/, ''), here))
    case 'ssh': {
      const [host = '', ...said] = behind(words, /^[bcDEeFIiJLlmOopQRSWw]$/), place = hostOf(host) || '另一台电脑', text = said.join(' ') || heard
      return text ? elsewhere(`在 ${place} 上`, does(text, { ...here, cwd: '', roots: [] }), otherOf(host)) : [act('link', beside('连到', place), false, otherOf(host))]
    }
    case 'find': {
      const at = rest.findIndex((word) => /^-(?:exec|execdir|ok)$/.test(word))
      if (rest.includes('-delete')) return [drops(['*?'])]
      if (at < 0) break
      return commandDoes({ ...step, words: rest.slice(at + 1).filter((word) => !/^[;+]$/.test(word)).map((word) => word.replaceAll('{}', UNSEEN)), into: [] }, undefined, here)
    }
    case 'rm': case 'unlink': case 'rmdir': case 'rimraf': case 'shred': {
      const { flags, names } = sift(rest)
      return [drops(names, /^rmdir$|^rimraf$/.test(name) || has(flags, 'r', 'R', 'recursive'))]
    }
    case 'mv': case 'cp': {
      const { flags, names } = sift(rest, /^(?:t|target-directory)$/), to = valueOf(flags, 't', 'target-directory') ?? names.pop() ?? ''
      return [moves(name === 'mv' ? '移到' : '复制到', names, to, here)]
    }
    case 'scp': case 'rsync': {
      const { flags, names } = sift(rest, /^(?:[eiPFJlo]|exclude|include|rsh|port)$/), to = names.pop() ?? '', isAway = (path: string) => /^(?:[\w.-]+@)?[\w.-]{2,}:(?!\/\/)/.test(path)
      const source = names.find(isAway), what = things(names.map((path) => path.replace(/^[^:]*:/, ''))), isMirror = flags.has('delete'), extra = isMirror ? '，那边多出来的会删掉' : ''
      if (isAway(to)) return [act('send', beside('把', what, '传到', hostOf(to)) + extra, isMirror, otherOf(to))]
      return [act(source ? 'link' : 'move', (source ? beside('从', hostOf(source), '下载', what) : beside('把', what, '复制到', named(to) || '另一个地方')) + extra, isMirror || isFar(to, here), source && otherOf(source))]
    }
    case 'mkdir': return [writes(sift(rest, /^m$/).names, here, '新建', '个文件夹')]
    case 'touch': return [writes(sift(rest, /^[tdr]$/).names, here, '新建')]
    case 'chmod': case 'chown': {
      const { flags, names: [mode = '', ...paths] } = sift(rest), isAll = has(flags, 'R', 'recursive'), isGrave = isAll || paths.some((path) => isFar(path, here))
      if (name === 'chmod' && !isAll && /^[ugoa]*\+x$/.test(mode)) return [act('allow', beside('让', things(paths), '可以运行'), isGrave)]
      return [act('allow', beside('改', things(paths), isAll ? '里所有东西的' : '的', name === 'chmod' ? '权限' : '主人'), isGrave)]
    }
    case 'kill': case 'pkill': case 'killall': {
      const port = /\blsof\b.*?:(\d{2,5})\b/.exec(step.inside.join())?.[1], [who = ''] = sift(rest).names
      const which = port ? `占着 ${port} 端口的` : name === 'kill' ? /^\d+$/.test(who) ? '一个正在跑的' : '' : /^[\w.-]{2,40}$/.test(who) ? `所有叫 ${who} 的` : ''
      return [act('stop', `结束${which || '一些正在跑的'}程序`, true)]
    }
    case 'dd': return [act('drop', /of=\/dev\//.test(line) ? '往一块磁盘上直接写数据' : '', true)]
    case 'curl': case 'wget': return [fetches(name === 'wget', rest, step, here)]
    case 'git': return [gits(behind(words, /^(?:[Cc]|git-dir|work-tree)$/))]
    case 'patch': case 'apply_patch': {
      const text = name === 'patch' ? heard : first || heard
      return text ? patchDoes(text, here) : [applies(step.out || valueOf(sift(rest, /^i(?:nput)?$/).flags, 'i', 'input') || '')]
    }
    case 'open': return [act('start', beside('打开', isAddress(last) ? hostOf(last) : named(last) || '一样东西'))]
    case 'psql': case 'mysql': case 'sqlite3': {
      const { flags, names } = sift(rest, /^(?:[cefhpUud]|command|execute|file|host|port|user|username|dbname)$/), file = valueOf(flags, 'f', 'file') ?? step.out
      const sql = valueOf(flags, 'c', 'command', 'e', 'execute') ?? names.find((word) => /\s/.test(word)) ?? heard
      return file ? [act('run', beside('在数据库里运行', these([file])), true)] : sql ? queries(sql) : [from ? BLINDLY : act('link', '连到数据库')]
    }
    case 'service': case 'launchctl': case 'pm2': return [serves(rest)]
    case 'brew': if (first === 'services') return [serves(rest.slice(1))]
  }
  if (SHOWS.test(name)) {
    const { names } = sift(rest, /^[nckdft]$/)
    return names.length ? [reads(names, here)] : []
  }
  // awk and perl can run whatever they like
  if (SIFTS.test(name) && !/^(?:awk|perl) .*(?:system|exec|unlink)/.test(line)) {
    const { flags, names } = sift(rest, /^[efmABCF]$/), paths = names.slice(has(flags, 'e', 'f') ? 0 : 1)
    if (/^(?:grep|rg)$/.test(name)) return from ? [] : [act('read', beside('在', paths.length === 1 && named(paths[0]!) || '文件', '里找东西'))]
    if (/^(?:sed|perl)$/.test(name) && rest.some((word) => /^-[a-z]*i|^--in-place/.test(word))) return [writes(paths, here)]
    if (name !== 'perl') return paths.length ? [reads(paths, here)] : []
  }
  const isPip = /^python\S* -m pip /.test(line), known = (isPip ? installs('pip', rest.slice(2)) : INSTALLERS.test(name) ? installs(name, rest) : undefined) ?? told(line, COMMANDS)
  const isOut = rest.some((word) => isAbsolute(word) && isFar(word, here))
  if (known) return [known.deed === 'write' && isOut || known.deed === 'run' && isGrave() ? { ...known, grave: true } : known]
  if (name === 'systemctl') return [serves(rest)]
  if (/[/\\]/.test(words[0]!) || /\.(?:sh|py|js|ts|rb|command)$/.test(name)) return [aScript(words[0]!, line)]
  if (!RUNNERS.test(name)) return [act('run', '', SIFTS.test(name) || isOut || isGrave())]
  const file = sift(rest, /^(?:[mWX]|cp|require|loader)$/).names.find((word) => word !== 'run') || step.out
  if (step.fed || rest.some((word) => /^-(?:c|e|p|r|-eval)$/.test(word)) || from && !file) return [act('run', '运行一段代码', true)]
  return [file ? aScript(file, line) : UNCLEAR]
}

/** Everything in a script that is worth a word. */
function scriptDoes(script: string, here: Here): Act[] {
  if (here.depth > 4 || script.length > LONGEST) return [HIDDEN]
  let now = { ...here, depth: here.depth + 1 }
  const steps = stepsOf(script)
  return steps.flatMap((step, at) => {
    if (step.words[0] === 'cd') now = { ...now, cwd: placed(now.cwd, step.words[1] ?? '~') }
    if (isTrusting(steps[at + 1])) return []
    const inside = SHELLS.test(programOf(step.words[0])) ? [] : step.inside.flatMap((one) => scriptDoes(one, now)).filter(({ deed }) => deed !== 'read')
    return [...inside, ...commandDoes(step, step.piped ? steps[at - 1] : undefined, now)]
  })
}
/** A patch says itself which files it touches. */
function patchDoes(patch: string, here: Here): Act[] {
  const found = (how: string) => [...patch.matchAll(new RegExp(`^\\*\\*\\* ${how} File: (.+)$`, 'gm'))].map(([, path]) => path!.trim())
  const made = found('Add'), gone = found('Delete'), changed = found('Update')
  for (const [, from = '', to = ''] of patch.matchAll(/^--- (?:a\/)?(\S+).*\r?\n\+\+\+ (?:b\/)?(\S+)/gm)) {
    if (to === '/dev/null') gone.push(from)
    else (from === '/dev/null' ? made : changed).push(to)
  }
  return [...changed.length ? [writes(changed, here)] : [], ...made.length ? [writes(made, here, '新建')] : [], ...gone.length ? [drops(gone)] : []]
}

const inTurn = (all: readonly string[]) => all.length > 1 ? `${all.slice(0, -1).join('，')}，再${all.at(-1)}` : all[0] ?? ''
/** Several deeds in one sentence, '' when that would be too much for one. What cannot be undone is never left out. */
function together(acts: readonly Act[]): { does: string; grave: boolean } {
  const each = [...new Map([...acts, ...acts.filter((one) => one.grave)].map((one) => [one.does, one])).values()], isFetched = each.some((one) => one.deed === 'link' && one.does.includes('下载'))
  const grave = each.some((one) => one.grave || isFetched && one.deed === 'run')
  // looking around is not worth a word beside what comes of it
  const real = each.filter((one) => one.deed !== 'read' || one.grave || one.does.includes(OUTSIDE)), all = real.length ? real : each
  const says = inTurn(all.map((one) => one.does)), gravest = all.find((one) => one.grave && one.does)
  if (all.length < 2 || all.length < 4 && all.every((one) => one.does) && says.length <= 40) return { does: says, grave }
  return { does: gravest ? `${gravest.does}，还要做别的事` : real.length ? '' : '看一些文件', grave }
}

/* Requests: what one is asked to say yes to */

/** The labels a host puts before the parts of a request, and the names tools give them. */
const FIELDS: readonly (readonly [string, RegExp])[] = [
  ['command', /^(?:(?:要|将|即将)?(?:执行|运行)(?:的?命令|的?脚本)?|命令行?|脚本|command(?: ?line)?|cmd|run|shell|script)$/i],
  ['cwd', /^(?:(?:工作|当前|所在)?(?:目录|文件夹)|(?:working ?)?dir(?:ectory)?|work ?dir|cwd|dir ?path|folder(?: ?path)?)$/i],
  ['target', /^(?:目标(?:文件|路径|位置)?|文件(?:路径|名)?|路径|位置|写入|保存(?:到|位置|路径)|另存为|输出(?:到|文件|路径)|(?:output|save) ?(?:file|path|to|as)|(?:target ?|absolute ?|notebook ?|old ?)?(?:file|path)(?: ?path| ?name)?|target|source)$/i],
  ['to', /^(?:新位置|移到|目的地|新名字|dest(?:ination)?|new ?(?:path|name))$/i],
  ['url', /^(?:(?:请求|目标)?(?:地址|网址|链接|接口)|域名|url|uri|link|endpoint)$/i],
  ['host', /^(?:(?:目标|远程)?主机|服务器|host(?: ?name)?|server)$/i],
  ['method', /^(?:(?:请求)?方法|method)$/i],
  ['who', /^(?:收件人|收信人|发给|to|recipients?|to ?email)$/i],
  ['sql', /^(?:语句|sql|query|statement)$/i],
  ['then', /^(?:影响|后果|风险|impact|effect)$/i],
  ['args', /^(?:参数|输入|arg(?:ument)?s|input|param(?:eter)?s)$/i],
  ['tool', /^(?:工具|tool(?: ?name)?)$/i],
  ['body', /^(?:(?:新|旧)?内容|正文|请求体|数据|改动|补丁|差异|body|contents?|data|payload|diff|patch|text|message|new ?str(?:ing)?|code ?content)$/i],
  ['why', /^(?:reason|why|description|explanation|justification|purpose|notes?|risk|timeout)$/i],
]
type Fields = Record<string, string | undefined>
const fieldOf = (label: string) => FIELDS.find(([, names]) => names.test(label.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]/g, ' ').trim()))?.[0]
/** Finds "command": "rm -rf build" in what was given to a tool, also where that was cut off. Words in a list are one command. */
function inJson(text: string, fields: Fields): void {
  const read = (value: string) => { try { return String(JSON.parse(`"${value.replace(/\n/g, '\\n')}"`)) } catch { return value } }
  const quote = (word: string) => `'${read(word).replaceAll("'", `'\\''`)}'`
  for (const [, key = '', one, many = ''] of text.matchAll(/"(\w+)"\s*:\s*(?:"((?:\\.|[^"\\])*)"|\[((?:\s*"(?:\\.|[^"\\])*"\s*,?)+)\])/g)) {
    const field = fieldOf(key)
    const value = one !== undefined ? read(one) : [...many.matchAll(/"((?:\\.|[^"\\])*)"/g)].map(([, word = '']) => quote(word)).join(' ')
    if (field) fields[field] = field === 'command' && fields.command ? `${fields.command}\n${value}` : fields[field] ?? value
  }
}
/** Whether a command goes on in the next line: a quotation or a poured text is still open. */
function goesOn(command: string): boolean {
  const end = /<<-?\s*["']?(\w+)/.exec(command)?.[1]
  if (command.endsWith('\\') || end && !new RegExp(`^\\s*${end}\\s*$`, 'm').test(command)) return true
  return /["']/.test(command.replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"/g, ''))
}
const LABELLED = /^\s*(?:[-*•]\s*)?([\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z _-]{0,18}?)\s*(?:：|:(?![/\\]))\s*(.*)$/u
/** What a shell would run even in the middle of a sentence: 没什么; rm a.txt */
const RUNS_ON = /[;&|`]|\$\(/
/** A request, sorted: what stands behind a label, whole lines somebody wrote, and everything else. For a shell a line of its own is never taken for a file. */
function sorted(detail: string, isShell: boolean): { fields: Fields; said: string[]; aside: string[]; loose: string } {
  const fields: Fields = {}, said: string[] = [], aside: string[] = [], loose: string[] = []
  let last = ''
  for (const line of detail.split(/\r?\n/)) {
    const [, label = '', value = ''] = LABELLED.exec(line) ?? [], field = fieldOf(label), isHan = /^[（(「]?[\u3400-\u9fff]/.test(unsigned(line.trim())), before = fields[last] ?? ''
    if (last === 'body' || last === 'command' && (goesOn(before) || !field && !isHan)) fields[last] = `${before}\n${line}`
    else if (goesOn(loose.join('\n'))) loose.push(line)
    else if (field && !(field === 'to' && fields.who)) {
      if (field !== 'command' && RUNS_ON.test(line)) aside.push(line)
      last = field
      fields[field] = fields[field] && /^(?:command|args|target)$/.test(field) ? `${fields[field]}\n${value}` : value
    } else if (isHan) {
      if (RUNS_ON.test(line)) aside.push(line)
      last = ''
      if (!/^[^，。]{1,8}：/.test(line)) said.push(line.trim())
    } else if (!isShell && !fields.command && (last === 'args' || last === 'target' && !before)) fields[last] = `${before}\n${line}`.trim()
    else loose.push(line)
  }
  return { fields, said, aside, loose: loose.join('\n').trim() }
}

/** What to say when only the sort of thing is certain, and which deed it is. */
const SOMEHOW: Readonly<Record<Craft, readonly [Deed, string]>> = {
  run: ['run', '运行一条命令'], drop: ['drop', '删掉一样东西'], move: ['move', '挪一个文件'], web: ['read', '上网查东西'], net: ['link', '连到网上'],
  data: ['run', '用一下数据库'], write: ['write', '改一个文件'], read: ['read', '看一个文件'], find: ['read', '找文件'], send: ['send', '发一条消息'],
}
const IN_WORDS: readonly (readonly [Craft, RegExp])[] = [
  ['drop', /^(?:删|移除|清空|delete|remove)/i], ['move', /^(?:移动|挪|重命名|改名|move|rename)/i], ['read', /^(?:读|查看|阅读|看|打开|read|view|open)/i],
  ['write', /^(?:写|修改|编辑|更新|改|创建|新建|保存|覆盖|write|edit|update|modify|create|save|overwrite)/i], ['net', /^(?:访问|连接|连到|请求|下载|获取|抓取|向|往|access|connect|fetch|download|request)/i],
]
const PATHS = /(?:~|\.{1,2})?\/[^\s，。；、："'`」）)]+|[A-Za-z]:\\[^\s，。；、"'`」）)]+|[\w@.+-]+\.[a-z]\w{0,7}\b(?!\.)/gi
const A_PATCH = /^\s*(?:\*\*\* (?:Begin Patch|(?:Add|Update|Delete) File: )|diff --git |Index: |--- \S)/
const TO_RUN = /^(?:(?:执行|运行|跑|run|execute)\s*(?:(?:以下|下面的?|这条|一条)?\s*(?:shell\s*)?(?:命令|脚本|command))?|命令|command)\s*[：:]?\s*`?([^`]+?)`?$/i

/** Behind 目标 stands a file, an address, or only what somebody is after: 让读数不再丢. */
const isPath = (text: string) => /^(?:~|\.{0,2}\/|[A-Za-z]:\\)/.test(text) || isFile(text) || !/[\u3400-\u9fff\s]/.test(text)

/** A request as it comes from the host. */
export interface Request { tool?: string; summary?: string; question?: string; detail?: string; fullDetail?: string; plain?: string; means?: string }
interface Sorted { acts: Act[]; craft?: Craft; name: string; known: string; said: string[]; then: string }
/** Everything a request would do. `wish` is how the helper itself calls it. */
function requestDoes(tool: string | undefined, wish: string, detail: string, folder = ''): Sorted {
  const { fields, said, aside, loose: rest } = sorted(detail.slice(0, 2 * LONGEST), craftOf(inOneCase(tool ?? '')) === 'run'), [, called = '', given = rest] = /^([A-Z]\w+)\(([\s\S]*)\)$/.exec(rest) ?? []
  const isData = /^(?:\w+\s*)?[{[(]\s*["{]/.test(given), words = isData ? '' : given.replace(/^\s*[$%]\s+/gm, '')
  for (const text of [fields.args ?? '', isData ? given : '']) inJson(text, fields)
  const name = inOneCase(tool || fields.tool || called || /^(\w+)\s*\{/.exec(given)?.[1] || '')
  const craft = craftOf(name) ?? IN_WORDS.find(([, verbs]) => [wish, ...said].some((line) => verbs.test(line)))?.[0]
  const known = craft === 'write' || craft === 'run' ? '' : helpersDo(name)
  const { target = '', method = '', args = '', sql, body, who = '', then = '' } = fields, cwd = fields.cwd?.trim() ?? ''
  const isOnDisk = /^(?:write|read|drop|move|find)$/.test(craftOf(name) ?? ''), spots = [...new Set(target.split('\n').map((spot) => spot.trim()).filter(Boolean))]
  /** POST https://api.example.com/v1: the address in it, or ''. For a tool that works on files settings.local is one of them. */
  const linkOf = (text = '') => /^(?:[A-Z]{3,7}\s+)?(\S+)$/.exec(text)?.slice(1).find((word) => isAddress(word) && (!isOnDisk || word.includes('://'))) ?? ''
  const isFarAway = /ssh/i.test(tool ?? ''), host = (fields.host ?? (isFarAway ? target : '')).trim().replace(/^[\w.-]+@/, ''), place = isAddress(host) || isFarAway && fields.host ? hostOf(host) : ''
  // an editor is told to create or to view; anything else is a command, and whatever stands around it may run as well
  const more = /^\s*[{[]/.test(args) ? '' : args, command = craft === 'write' && /^\w+$/.test(fields.command ?? '') ? '' : [fields.command, more].filter(Boolean).join(' ')
  const script = fields.command && command || craft === 'run' ? [command, words, craft === 'run' ? body : ''].filter(Boolean).join('\n') : ''
  const home = place ? '' : folder, here: Here = { cwd: cwd || home, roots: [home, cwd].filter(isAbsolute).map((root) => root.replace(/\/+$/, '')), depth: 0 }
  const acts = (): Act[] => {
    const isSeen = (one: Act) => !!one.does || one.grave, asked = TO_RUN.exec(wish)?.[1] ?? ''
    const alsoAsked = isAddress(asked) || !adds(asked, script) ? [] : scriptDoes(asked, here).filter(isSeen)
    if (script) return [...place ? elsewhere(`在 ${place} 上`, does(script, here), otherOf(host)) : does(script, here), ...alsoAsked]
    const patch = [body, args, given].find((text) => A_PATCH.test(text ?? ''))
    if (patch) return patchDoes(patch, here)
    if (craft === 'data' && (sql || words)) return queries(sql ?? words)
    const done = craft === 'write' || isAddress(words) ? [] : scriptDoes(words, here)
    if (alsoAsked.length || done.some(isSeen)) return [...done, ...alsoAsked]
    if (craft === 'web') return [act('read', HAS_HAN.test(sql ?? '') && human(sql).length <= 20 ? `上网查「${human(sql)}」` : '上网查东西')]
    if (craft === 'send') {
      const to = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(who || `${target} ${wish}`)?.[0] ?? human(who)
      return [act('send', beside(to && to.length <= 40 ? beside('给', to) : '', /mail|邮件/i.test(name + wish) ? '发一封邮件' : '发一条消息'), true)]
    }
    const isPlace = craft === 'net' || /^\S+$/.test(given) && (isAbsolute(given) || isFile(given)), texts = [wish, ...said, isPlace ? given : '']
    const each = spots.filter((spot) => !linkOf(spot) && isPath(spot))
    const paths = each.length ? each.filter((path) => !each.some((other) => other.endsWith(`/${path}`))) : texts.flatMap((text) => text.replace(/\w+:\/\/\S+/g, '').match(PATHS) ?? []).slice(0, 1)
    const heard = craft === 'write' ? [] : texts.flatMap((text) => text.split(/[\s，。；、「」"'`（）()]+/)), address = [fields.url, host, ...spots, who, ...heard].map(linkOf).find(Boolean)
    if (address && !(isOnDisk && paths[0])) {
      const [file = ''] = paths, how = `${name} ${wish}`
      if (/(?:^|[ _])(?:upload|上传)/i.test(how)) return [file ? uploads(file, address) : links(address, 'PUT')]
      if (/(?:^|[ _])(?:download|下载)/i.test(how)) return [downloads(address, fields.to ?? file, here)]
      return [links(address, craft === 'drop' ? 'DELETE' : craft === 'write' ? 'PUT' : method || /\b(?:POST|PUT|PATCH|DELETE)\b/.exec(`${wish} ${target} ${given}`)?.[0], body !== undefined)]
    }
    if (!paths[0] && cwd && craft === 'drop') paths.push(cwd)
    if (!paths[0] && cwd && craft === 'read') return [act('read', beside('看', things([cwd]), '里有什么'))]
    if (paths[0] && craft === 'drop') return [isFile(paths[0]) ? drops(paths) : act('drop', beside('删掉', things(paths)), true)]
    if (paths[0] && craft === 'move') return [moves('移到', paths, fields.to ?? '', here)]
    if (paths[0] && craft === 'write') return [writes(paths, here)]
    if (paths[0] && (craft === 'read' || craft === 'find')) return [reads(paths, here)]
    if (craft === 'find') return [act('read', '找文件')]
    // nobody can see from here what it is about, only what sort of thing it is
    const isGrave = craft === 'drop' || DANGER.test(`${name.replaceAll('_', ' ')} ${detail}`)
    return known ? [] : craft || name || given ? [act(craft ? SOMEHOW[craft][0] : 'run', '', isGrave)] : []
  }
  // without a tool nobody can tell whether a text is only a text
  const texts = [...tool ? [] : [body, more, ...spots.filter((spot) => !linkOf(spot))].join('\n').split('\n').map((line) => LABELLED.exec(line)?.[2] ?? line), ...tool && craft !== 'run' ? [] : aside]
  const isSuspect = scriptDoes(texts.join('\n'), here).some((one) => one.grave)
  return { acts: [...acts(), ...isSuspect ? [HIDDEN] : []], craft, name, known, said, then }
}

/** What stands before the wish itself: 请求, 是否允许, 权限变更：. */
const ASKING = new RegExp('^(?:(?![\\u3400-\\u9fff]*(?:命令|脚本))[\\u3400-\\u9fff]{2,6}[：:]|(?:我|它)?(?:请求|申请|想要|要求|希望|需要|打算|准备|想|请)|是否|能否|可否|能不能|可不可以|要不要|可以|' +
  '[你您]?(?:同意|批准|授权|允许|确认)(?:我|它|Kin|Claude(?: Code)?|Codex|Antigravity|AGY|Gemini)?)\\s*', 'i')
/** Words that ask for something and do not say for what. */
const SAYS_NOTHING = new RegExp('^(?:执行|运行|使用|调用|访问|连接|写入?|修改|编辑|读取?|查看|打开|更新|删除|操作|继续|处理|应用)?(?:一?[条个些下次]|以下的?|下面的?|这[条个些])?\\s*(?:shell|bash|终端)?\\s*' +
  '(?:命令|脚本|操作|工具|文件|网络|外网|网址|目录|文件夹|(?:更多|额外)?权限|请求|步骤|程序|代码|补丁|改动)?$', 'i')
/** Words of a machine: 执行 rm -rf build, 发送 POST 请求. */
const A_MACHINES = /\b(?:GET|POST|PUT|PATCH|DELETE|HTTPS?|shell|bash)\b|(?:[：:]|^执行|^运行|^跑)\s*[\w.$/~`-]/i
const LEADS = /^(?:把|将|给|向|往|从|在|用|让|替|为|对|按|先|再|另|临时|直接|自动|批量|顺便)/
/** Whoever only wants to look does not change anything. */
const LOOKS = /^(?:看|读|阅|查|找|搜|浏览|翻[看阅找]|了解|核对|确认|检[查索]|分析|比[较对]|列)/
/** Whether a helper's own words speak of what would really be done. */
const speaksOf = (wish: string, { deed }: Act) => deed === 'run' || SPEAKS_OF[deed].test(wish) && (!LOOKS.test(wish) || /^(?:read|link|check)$/.test(deed))
/** The wish in a helper's own words, or '' where they hold none, or where a path was torn out of them. */
function ownWish(text: string): string {
  let says = whole(text, (file) => file, true).replace(/[吗么呢]?[。？?]*$/, ''), wish = ''
  for (let i = 0; i < 6; i++) {
    const next = says.replace(ASKING, ''), isAsked = i > 0 && !wish && /^[\u3400-\u9fff]/.test(says) && !/^(?:更|额外|网络|权限|[一两三这那其你我他她它])/.test(says)
    if ((isVerb(says) || LEADS.test(says) || isAsked) && !SAYS_NOTHING.test(says) && !A_MACHINES.test(says)) wish = says
    if (next === says) break
    says = next
  }
  return wish.length <= 44 ? wish : wish.split('，').reduce((said, part) => said.length + part.length < 40 ? `${said}，${part}` : said)
}
/** What cannot be undone although no command says so. */
const FOR_GOOD = /删|清空|清除|移除|抹掉|格式化|重置|强制|强行|覆盖|丢弃|卸载|注销|付款|支付|买|下单|订单|预订|订[购票位餐]|转账|汇款|退款|发布|群发|发[送出]?.{0,12}(?:邮件|短信|消息)|公开|不可恢复|找不回|管理员/
/** 期间读数会暂停一小会儿 tells what happens; 共 214 个文件 does not. */
const TELLS = /[会将要能可不把被让使得需才以便因]|之?[后前]|期间|，/
const PRIVATE = /（(?:私密的内容|内容已撤回|内容暂时无法读取)）|@kin-ref:[\w-]*|^\s*…\s*$/g
/** What of a text would be missed if it were left out. */
const core = (text: string) => text.replace(PRIVATE, '').replace(ASKING, '').replace(/^\s*(?:执行|运行|跑|(?:[\w' ]*\bto )?(?:run|use|execute)\b)\s*(?:命令|脚本|command)?\s*[：:]?/i, '')
  .replace(/[\s，。；：、！？…,.;:!?'"`「」（）()]/g, '')
const adds = (text: string, to: string) => core(text) !== '' && !core(to).includes(core(text))

export interface RequestWords {
  /** Read after 想: 删掉 data 这个文件夹 */
  does: string
  /** The consequence, where somebody wrote one. */
  then: string
  /** Word for word, everything the title does not say. */
  command: string
  /** It has to be seen from the beginning: the title is general or only what the helper claims, or it cannot be undone. */
  open: boolean
  /** It has to be asked every time and never goes for a whole task. */
  once: boolean
}
/** What a request asks for. The helper's own title counts where one can see that it speaks of what is really done. */
export function requestSays(request: Request, folder?: string, who?: string): RequestWords {
  const title = (request.summary ?? request.question ?? '').trim(), summary = unsigned(title, who).replace(PRIVATE, '').trim()
  const detail = (request.fullDetail ?? request.detail ?? '').replace(/^\s*\n|\s+$/g, '').replace(PRIVATE, '（私密的内容）')
  let asked = summary
  while (ASKING.test(asked)) asked = asked.replace(ASKING, '')
  const { acts, craft, name, known, said, then } = requestDoes(request.tool, asked, detail, folder), { does: deed, grave: isGrave } = together(acts)

  const isBelieved = (wish: string) => !!wish && acts.every((one) => speaksOf(wish, one))
  const plain = ownWish(unsigned(request.plain ?? '', who)), wish = isGrave && (deed || acts.length > 1) || deed.includes(OUTSIDE) ? '' : [plain, ownWish(summary)].find(isBelieved) ?? ''
  const somehow = craft ? SOMEHOW[craft][1] : name ? '用一个工具' : '做一件事'
  const others = inARow(acts.map((one) => one.at).filter((host) => !wish.includes(host)))
  const says = wish && others ? beside(`${wish}，要连到`, others) : (wish || deed || (acts.length > 1 ? '运行几条命令' : known || somehow)).trim()

  // what comes of a thing that was sent nobody can see from here
  const grave = isGrave || acts.every((one) => !one.does || one.deed === 'send') && FOR_GOOD.test(asked + said.join()), isGuess = wish ? acts.some((one) => !one.does || one.deed === 'run') : !deed && !known
  const hasDetail = adds(detail, says), saysNothing = SAYS_NOTHING.test(asked) || inOneCase(asked) === name
  const hasTitle = adds(unsigned(title, who), says + detail) && !(hasDetail && saysNothing)
  const lines = [hasDetail ? detail : '', hasTitle ? title.replace(PRIVATE, '（私密的内容）') : ''].filter(Boolean)
  // where the title is not certain, the tool goes by its own name
  if (lines.length && isGuess && craft !== 'run' && request.tool && !detail.includes(request.tool)) lines.unshift(request.tool)
  const sentences = said.filter((line) => line.length > 5 && unsigned(line) === line && TELLS.test(line) && !/[：:]$/.test(line) && adds(line, says)).slice(0, 3).map((line) => whole(line)).filter(Boolean)
  return {
    does: says,
    then: [request.means, wish === plain || !isBelieved(plain) ? '' : request.plain, then, sentences.join('，')].map((line) => whole(line).replace(/。$/, '')).find(Boolean) ?? '',
    command: lines.join('\n'),
    open: grave || isGuess, once: grave || acts.some((one) => one.deed === 'push'),
  }
}

/* Progress: what a helper says about its own */

/** Something is over, or that is how it stands: 构建完成, 找到 3 处, 需要更多权限. */
const STANDS = /完(?![善整全])|好了|了(?!解)|通过|失败|成功|没|不|无法|找到|需要|已(?!知)|正常|一致|一样|结束|超时|卡住|是(?!否|谁|哪|什么)|^暂?停/
/** 逐条核对, 把照片分类: how something is done, and with what, stands before the verb. */
const HOW = /^(?:逐[一条个步项页行份张层段]|一一|分别|分批|仔细|认真|快速|全面|批量|自动|手动|并行|同时|初步|进一步|再次|继续|重新|彻底|顺便|从头)地?/
const WITH = /^(?:用(?![户时量途处例])|把(?![握柄关])|给(?!定)|向(?![量来])|往(?![来往年])|从(?![前来])|跟(?!着)|对(?![话方象应错照比])|按(?![钮时])|为(?![什何了])|替(?!代)|将|根据|依照|针对|围绕|沿着)/

/** The verbs of command-line tools: what they are while they last, with nothing behind them, and once they are over. */
const ENGLISH = ([
  ['read|view|open|inspect|look(?:ing|ed)? at|load', '看', '看材料', '看过了'], ['brows|visit|navigat|fetch', '看', '看网页', '看过了'],
  ['search|grep|find|found|look(?:ing|ed)? for|locat|scan|list', '找', '找东西', '找过了'], ['analy[sz]|review|examin|explor|investigat|study', '分析', '分析', '分析过了'],
  ['edit|updat|modif|chang|patch|refactor|rewrit|improv|adjust', '改', '修改文件', '已修改'], ['writ|wrote|creat|add|draft|generat|implement', '写', '写文件', '写好了'],
  ['delet|remov|clean', '删', '清理', '删掉了'], ['run|ran|execut|launch', '跑', '做', '跑完了'], ['install', '装', '装要用的东西', '装好了'],
  ['download|pull|clon', '下载', '下载', '下载好了'], ['upload|push|publish', '上传', '上传', '上传好了'], ['(?:re)?(?:build|built|compil|bundl)', '构建', '构建', '构建好了'],
  ['lint|(?:type|double)?-?check|verif|validat|confirm', '检查', '检查', '检查过了'], ['test', '测试', '测试', '测试过了'], ['debug', '找', '找毛病', '找过毛病了'], ['fix|resolv|repair', '修', '修毛病', '修好了'],
  ['format', '整理', '整理格式', '已整理'], ['commit', '提交', '提交改动', '提交好了'], ['deploy', '部署', '部署', '部署好了'], ['translat', '翻译', '翻译', '翻译好了'],
  ['summari', '总结', '总结', '总结好了'], ['compar', '比较', '比较', '比较过了'], ['calculat|comput|count', '计算', '计算', '算好了'], ['draw|plot|render', '画', '画图', '画好了'],
  ['restart|reload', '重启', '重启', '重启好了'],
] as const).map(([stem, ...says]) => [new RegExp(`^(?:${stem})(?:[a-z]?(?:ing|ed|e)|y)?(?: for| at)?$`), ...says] as const)
const THINGS: readonly (readonly [RegExp, string])[] = [
  [/^(?:unit |integration |e2e |all |full )*(?:tests?|test suite|specs?|test cases?)$/, '测试'], [/^(?:source |existing |relevant )*(?:code(?:base)?|source|repo(?:sitory)?|implementation)$/, '代码'],
  [/^project(?: structure)?$/, '项目'], [/^(?:relevant |related |project |source |multiple |some )*files?$/, '文件'], [/^(?:docs?|documentation|readme)$/, '文档'], [/^(?:error |server )?logs?$/, '日志'],
  [/^(?:recent |local )*(?:changes|diffs?|patch(?:es)?|edits?)$/, '改动'], [/^(?:config(?:uration)?|settings)(?: file)?$/, '设置'], [/^(?:project )?(?:dependencies|packages|deps)$/, '要用的东西'],
  [/^(?:results?|output|answers?)$/, '结果'], [/^(?:images?|screenshots?)$/, '图片'],
]
/** What stands by itself. */
const SENTENCES: readonly (readonly [RegExp, string])[] = [
  [/^(?:waiting for|awaiting|needs?|requires?|requesting) (?:your |user |human )?(?:approval|permission|confirmation|review)\b|^(?:approval|permission|confirmation) (?:is )?(?:needed|required|requested)\b/, '等待审批'],
  [/^(?:waiting|idle|sleeping|paused)\b/, '正在等'], [/\bretrying\b|^(?:reconnecting|trying again)\b/, '正在再试一次'], [/^connecting\b/, '正在连接'],
  [/^(?:thinking|reasoning|pondering|considering|reflecting)\b/, '正在想'], [/^(?:planning|updat\w+ (?:the |my )?(?:plan|todos?|todo list)|creating (?:a |the )?plan)\b/, '正在想怎么做'],
  [/^(?:working|processing|running|executing|in progress|busy)(?: on it)?$/, '正在做'], [/^(?:searching the web|web search)\b/, '正在上网查'],
  [/^(?:starting|initiali[sz]ing|booting|preparing|setting up|loading)(?: (?:up|the )?(?:session|environment|context|workspace|sandbox|model|agent))?$/, '正在准备'],
  [/^(?:compacting|compressing|summari[sz]ing) (?:the |this )?(?:conversation|context|history)\b/, '正在理前面说过的话'],
  [/^(?:generating|writing|composing|drafting) (?:the |a |its |final )*(?:response|answer|reply|message)\b|^(?:generating|responding|answering)$/, '正在写回答'],
  [/^applying (?:the |a )?(?:patch|changes|edits?|diff)\b/, '正在改文件'], [/^(?:almost done|finali[sz]ing|wrapping up)\b/, '快好了'], [/^(?:queued|pending|scheduled)$/, '排着队'],
  [/^(?:(?:all|task|work|turn|everything) (?:is )?)?(?:done|finished|completed?|success(?:ful(?:ly)?)?|succeeded)(?: in \S+(?: \S+)?)?$/, '做完了'],
  [/\b[1-9]\d* (?:tests? )?fail(?:ed|ing|ures?)\b|^(?:some )?(?:tests?|checks?) fail(?:ed|ing)?\b/, '有测试没通过'],
  [/^(?:all |\d+ |\d+\/\d+ )*(?:tests?|checks|specs) (?:are |have )?(?:all )?(?:pass(?:ed|ing)?|succeeded)\b|^(?:tests?: )?(?:0 failed, )?\d+ passed\b/, '测试都通过了'],
  [/^build (?:failed|error)\b|^failed to (?:compile|build)\b/, '构建没成'], [/^build (?:succeeded|successful|completed?|passed|finished)\b|^compiled successfully\b/, '构建好了'],
  [/^(?:failed|error|fatal|exception|traceback|command failed)\b|\b(?:timed out|denied|refused|not found)$/, '这一步没成'], [/^(?:interrupted|cancell?ed|aborted|stopped)\b/, '停下了'],
]

/** What the words behind an English verb are about, in ours; '' when that is not certain. */
function thing(text: string): string {
  const said = text.replace(/^(?:(?:the|a|an|your|my|this|these|to|in|into|for|from|with|at|file|files|folder)\s+|["'`“])+|["'`”]+$/gi, '')
  const count = /^(\d+) (?:\w+ )?files?$/i.exec(said)?.[1], [first = ''] = /^\S+/.exec(said) ?? []
  if (count) return howMany(Number(count), '个文件')
  const known = THINGS.find(([names]) => names.test(said.toLowerCase().replace(/ (?:in|for|from|of|on|with|about) .*$/, '')))?.[1]
  if (known) return known
  if (/^https?:\/\//i.test(said)) return hostOf(said)
  return first === said && /[/\\]/.test(said) || isFile(first) ? underWay(first).says : HAS_HAN.test(said) && !/[A-Za-z]{2}/.test(said) ? said : ''
}
const A_COMMAND = '跑一条命令'
/** 跑一遍测试: a command somebody is at, as far as it is known. */
function atCommand(command: string): string {
  const { does: what } = together(scriptDoes(command.replace(/^(?:[`"'$\s]|(?:the |shell )?command:?\s)+|[`"'\s]+$/gi, ''), { cwd: '', roots: [], depth: 0 }))
  return what && what.length < 20 ? what : A_COMMAND
}

/** Step 2/5, (12s · esc to interrupt), I'm: what stands around the words of a tool. */
const AROUND = [
  /^(?:\[\d+\/\d+\]|(?:step|phase|turn) ?#?\d+(?: ?(?:\/|of) ?\d+)?)\s*[:.–—-]?\s*/i, /\s*[（(][^()（）]*(?:\besc\b|interrupt|tokens?|ctrl|\d ?s\b|[+-]\d+)[^()（）]*[)）]\s*$/i, /[\s.…:]+$/,
  /^(?:(?:now|next|first|ok(?:ay)?),? )?(?:(?:let me|let's|i'll|i will|i'm|i am|is|going to) (?:now |first |also |going to )*)?/i, / (?:now|first|again|next)$/i,
]
/** Bash(npm test), Read: notes.md, ReadFile notes.md, Using tool: Read. */
const CALLS = [/^([A-Za-z]\w*)\s*[(:]\s*([\s\S]*?)\)?$/, /^([A-Z][a-z]+(?:[A-Z][a-z]+)+|Shell|Bash|[a-z]+_[a-z_]+)(?:\s+([\s\S]+))?$/, /^(?:using|calling)\b[\s:]*(?:the )?(?:tool\b)?[\s:]*["'`]?([\w-]+)/i]
/** Running tests, Reading src/app.ts, Done: what the tools of the helpers say, in our words. */
function fromEnglish(text: string): string {
  const said = AROUND.reduce((left, signs) => left.replace(signs, ''), text), low = said.toLowerCase()
  if (/^\w+:\/\//.test(said)) return ''
  if (said.startsWith('$')) return `正在${atCommand(said)}`
  const [, called, given = ''] = CALLS.map((call) => call.exec(said)).find((call) => call && toolDoes(call[1])) ?? []
  if (called) {
    const name = inOneCase(called), craft = craftOf(name), what = thing(given.replace(/^\w+:\s+/, ''))
    if (craft === 'run' && given) return `正在${atCommand(given)}`
    return `正在${what && craft && /^(?:read|write|net)$/.test(craft) ? beside(craft !== 'write' ? '看' : name.startsWith('write') ? '写' : '改', what) : toolDoes(name)}`
  }
  const sentence = SENTENCES.find(([pattern]) => pattern.test(low))?.[1]
  if (sentence) return sentence
  const [, verb = '', about = ''] = /^([a-z-]+(?: (?:at|for)\b)?)\s*([\s\S]*)$/i.exec(said) ?? [], known = ENGLISH.find(([stem]) => stem.test(verb.toLowerCase()))
  if (!known) return /^[a-z.]/.test(said) && atCommand(said) !== A_COMMAND ? `正在${atCommand(said)}` : ''
  const [, doing, alone, over] = known, what = thing(about) || (doing === '装' && /^[@\w./-]+$/.test(about) ? about : '')
  const isOver = /(?:ed|ran|wrote|built|found)$/i.test(verb.split(' ')[0]!) || /^read$/i.test(verb) && !/^file\b/i.test(about)
  if (/^found$/i.test(verb) && /^\d/.test(about)) return beside('找到', howMany(parseInt(about, 10), '处'))
  if (doing === '跑' && about && !what) return isOver ? '跑完了一条命令' : `正在${atCommand(about)}`
  if (/\bweb\b|\binternet\b|\bonline\b/i.test(about)) return isOver ? '上网查过了' : '正在上网查'
  return isOver ? beside(over, what) : /^\d{1,3} ?%$/.test(about) ? `正在${alone}，${about}` : `正在${what ? beside(doing, what) : alone}`
}

/** 正在整理照片, 构建完成，全部测试通过: what a helper says it is doing. 正在 stands only before a verb. '' when nothing of it is for people. */
export function progressSays(text: string | null | undefined): string {
  const raw = text?.trim().slice(0, 1000).replace(/^(?:\[?(?:INFO|DEBUG|WARN|LOG)\]?[\s:]+|[^\p{L}\p{N}\p{Ps}\p{Pi}"'`/~.$]+)+/u, '') ?? '', tool = /^在用\s+(\S+)$/.exec(raw)?.[1]
  if (tool) return toolDoes(tool) && `正在${toolDoes(tool)}`
  const isHan = HAS_HAN.test(raw), english = !isHan || /^[a-z-]+(?:ing|ed) /i.test(raw) ? fromEnglish(raw) : ''
  if (english || !isHan) return english
  const command = /^(?:正在)?(?:运行|执行|跑)(?:命令)?\s*[：:]?\s*`?([\w./~$-]+(?: [^\u3400-\u9fff`]*)?)`?$/.exec(raw)?.[1]
  if (command) return `正在${atCommand(command)}`
  const { says: heard, isTorn } = underWay(raw.replace(/(\.\w{1,8}):\d+(?:[-:]\d+)*/g, '$1'))
  const says = heard.replace(/[，；]?[^，。；]*(?:揭晓|揭开)[^，。；]*/g, '').replace(/[。；，]$/, '').replace(/^(\d+) 个人/, (_, n: string) => howMany(Number(n), '个人')).replace(/^(第 ?\S+ ?步)[：:]\s*/, '$1，')
    .replace(/^([\u3400-\u9fff]{2,4})中(?=$|[，。：\s\d（(])\s*(.?)/, (all, verb: string, next: string) => isVerb(verb) ? `正在${verb}${next && !/[，。：（(]/.test(next) ? '，' : ''}${next}` : all)
  const what = says.replace(HOW, ''), verb = isLongVerb(what) ? what.slice(0, VERBS.has(what.slice(0, 3)) ? 3 : 2) : isVerb(what) ? what[0] : ''
  if (isTorn) return verb && !WITH.test(what) ? `正在${verb}` : ''
  return !GOES_ON.test(says) && !STANDS.test(says) && (verb || WITH.test(what)) ? `正在${says}` : HAS_HAN.test(says) ? says : ''
}

export type ToolStepStatus = 'running' | 'done' | 'error'
export interface ToolStepInput extends ToolCall {
  name: string
  id?: string
  status?: ToolStepStatus
  isError?: boolean
  resultText?: string
  durationMs?: number
}
export interface ToolStepSummary {
  id?: string
  name: string
  arguments: string
  status: ToolStepStatus
  durationMs?: number
  summary: string
  count?: number
  detail?: string
}

function clipped(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}
function observedCount(result: string, grep: boolean) {
  if (!result) return
  if (/^No (?:files|matches) found[.]?$/i.test(result)) return 0
  try {
    const data = JSON.parse(result)
    const list = Array.isArray(data) ? data : (grep ? data?.matches : data?.files ?? data?.paths) ?? data?.items ?? data?.results
    const count = data?.count ?? data?.total ?? (grep ? data?.matchCount : data?.fileCount)
    if (Number.isSafeInteger(count) && count >= 0) return Number(count)
    if (Array.isArray(list) && !list.some(row => row?.truncated))
      return list.length + (Number.isSafeInteger(data.omitted) && data.omitted > 0 ? data.omitted : 0)
  } catch { /* Tools also return plain text listings. */ }
  const n = (grep ? /(\d+)\s*(?:match(?:es)?\b|处匹配|条匹配|hits?\b)/i : /(\d+)\s*(?:files?\b|paths?\b|个文件|个项目文件)/i).exec(result)
  if (n) return Number(n[1])
  const lines = result.split(/\r?\n/).filter(Boolean)
  if (lines.length && lines.every(line => grep ? /^.+:\d+:/.test(line) : /^(?:\S+\/\S+|[\w.-]+\.\w+)$/.test(line))) return lines.length
}

export function summarizeToolStep(input: ToolStepInput): ToolStepSummary {
  const { name, id } = input
  const args = argsOf(input.arguments)
  const raw = typeof input.arguments === 'string' ? input.arguments.trim() : JSON.stringify(input.arguments ?? {})
  // Keep long argument previews parseable on the phone and on the result frame.
  let wireArgs = raw || '{}'
  if (wireArgs.length > 512) {
    const preview: Record<string, string> = {}
    for (const key of ['file_path', 'path', 'filePath', 'filename', 'description', 'command', 'query', 'pattern', 'grep']) {
      if (typeof args[key] !== 'string') continue
      const value = clipped(args[key], 160)
      if (JSON.stringify({ ...preview, [key]: value }).length <= 512) preview[key] = value
    }
    wireArgs = JSON.stringify(preview)
  }
  const status = input.isError ? 'error' : input.status ?? (input.resultText == null ? 'running' : 'done')
  const kind = inOneCase(name)
  const path = String(args.file_path ?? args.path ?? args.filePath ?? args.filename ?? '').trim()
  const target = clipped(path.split(/[\\/]/).pop() || '文件', 64)
  const result = input.resultText?.trim() ?? ''
  const grep = /^(?:grep|grep_search)$/.test(kind) || (kind === 'work_search_files' && !!args.grep)
  const search = grep || /^(?:glob|ls|search|list_files|list_directory|search_files|work_search_files|work_host_find)$/.test(kind)
  const count = search && status === 'done' ? observedCount(result, grep) : undefined
  let action = toolDoes(name) || '处理请求'
  let done = toolWord(name, args)
  if (search) {
    action = grep ? '核对匹配内容' : '检查项目文件'
    done = count == null ? (grep ? '核对了匹配内容' : '检查了项目文件') : '找到了 ' + count + (grep ? ' 处匹配' : ' 个文件')
  } else if (/^(?:read|read_file|read_image|work_host_read)$/.test(kind)) {
    action = '读取 ' + target
    done = '查看了 ' + target
  } else if (/^(?:write|edit|write_file|edit_file|apply_patch)$/.test(kind)) {
    action = '修改 ' + target
    done = '修改了 ' + target
  } else if (craftOf(kind) === 'run') {
    action = atCommand(String(args.command ?? ''))
    done = args.description ? '完成了：' + clipped(String(args.description), 80) : '执行了命令'
  } else if (kind === 'kin_recall') action = '回想以前的事'
  const summary = status === 'running' ? '正在' + action : status === 'error' ? action + '失败' : done
  const detail = clipped(result || String(path || args.command || args.query || args.pattern || raw), 360)
  return { ...(id && { id }), name, arguments: wireArgs, status, summary: summary.replace(/\s+/g, ' '),
    ...(Number.isSafeInteger(input.durationMs) && input.durationMs! >= 0 && { durationMs: input.durationMs }),
    ...(count != null && { count }), ...(detail && { detail }) }
}

export function summarizeToolSteps(steps: readonly ToolStepInput[]) {
  const items = steps.map(step => 'summary' in step ? step as ToolStepSummary : summarizeToolStep(step))
  const groups = new Map<string, ToolStepSummary[]>()
  for (const item of items) {
    const key = item.status === 'done' ? inOneCase(item.name) : item.summary
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(item)
  }
  const headlines = [...groups].map(([key, group]) => {
    const first = group[0]!
    if (group.length === 1 || first.status !== 'done') return first.summary
    if (/^(?:read|read_file|work_host_read|write|edit)$/.test(key)) {
      const paths = new Set(group.map(item => {
        const args = argsOf(item.arguments)
        return args.file_path ?? args.path ?? args.filePath
      }))
      if (!paths.has(undefined)) return (/write|edit/.test(key) ? '修改了 ' : '检查了 ') + paths.size + ' 个项目文件'
    }
    return group.every(item => item.summary === first.summary) ? first.summary + '（' + group.length + ' 次）' : '完成了 ' + group.length + ' 次操作'
  })
  return { headline: headlines.length > 3 ? [...headlines.slice(0, 2), '…', headlines.at(-1)].join(' · ') : headlines.join(' · '), items }
}

/** Keep established Studio labels and translate other tool/progress lines through the chat vocabulary. */
export function summarizeProgress(raw: string, label?: string) {
  if (label && label !== raw) return label
  const tool = /^在用\s+(\S+)$/.exec(raw.trim())?.[1]
  return tool ? summarizeToolStep({ name: tool, status: 'running' }).summary : progressSays(raw) || raw
}
