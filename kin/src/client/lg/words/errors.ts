import { human, inOurWords, unwrap } from './guard.js'

const FAILED = { read: '读取失败，请重试', save: '保存失败，请重试', send: '发送失败，请重试', act: '操作失败，请重试' }
const GONE = '该内容已不存在'
const CHANGED = '内容刚有更新，请刷新后重试'
const NO_ANSWER = '家里电脑无响应，请稍后重试'
const BY_STATUS: Readonly<Record<number, string>> = {
  401: '无权限执行此操作', 403: '无权限执行此操作', 404: GONE, 410: GONE, 409: CHANGED, 413: '内容过大，请换个小一点的文件', 429: '请求过于频繁，请稍后重试',
  502: NO_ANSWER, 503: NO_ANSWER, 504: NO_ANSWER,
}

/** What the backend complains about, said the way one person tells another what to do. $1 and $2 are what the pattern caught. */
const COMPLAINTS: readonly (readonly [RegExp, string])[] = [
  [/^没有这[个段条]|^找不到(?:周期|这张表情)|(?:例行|提醒)已被?删除/, GONE],
  [/^写一句例行|(?:例行|打算|提醒)内容不能为空/, '写一句要做什么'],
  [/周期事项名称/, '给它起个名字'],
  [/^周期天数需在 (\d+) 到 (\d+) 天之间/, '多久一次，在 $1 到 $2 天之间选'],
  [/^只能跳过/, '它先停着，没有下一次可跳过'],
  [/^提前提醒时间/, '提前得太多了，选近一点的'],
  [/^这个提醒不是在日程页/, '这个提醒是在别处定的，得去那儿改'],
  [/^找不到提醒对象「(.+)」/, '还不认识「$1」，换个人'],
  [/没有开定时提醒/, '家里的电脑没开定时提醒'],
  [/重复(?:频率|规则|星期)|每周重复|规则里缺少|\bBY[A-Z]+/, '这样的重复还认不出，换一种试试'],
  [/^(?:时间|日期)(?:写成|格式)/, '时间格式有误，请修改后重试'],
  [/写一句这张表情|^描述不能为空/, '写一句这张表情的意思'],
  [/只支持保存|^图片格式|有效的图片/, '这张图存不了，换 PNG、JPG、WebP 或 GIF'],
  [/不能超过 (\d+) MiB/, '这张图太大了，$1 MB 以内就行'],
  [/像素之间|文件太大/, '这张图太大了，换小一点的'],
  [/专家当前不可用/, '这位帮手现在不在，换一个'],
  [/暂不支持直接复核/, '它看不了图片，换个帮手，或者去掉附件'],
  [/可复核的文字/, '这句里没有字，没法拿给别人看'],
  [/附件.*(?:不可用|不完整)/, '附件打不开，重新选一个'],
  [/审批已失效/, '这一步已经过去了'],
  [/无法确认消息|尚未送达/, '还不知道送到没有，过一会儿再看'],
  [/请求已达上限/, '今天查得够多了，明天再试'],
  [/^手机目前未开启/, '手机未连接，请稍后重试'],
  [/^证书指纹/, '证书指纹没填对，再核对一遍'],
  [/经纬度/, '经纬度没填对，再看一眼'],
  [/域名无效/, '服务地址没填对，再看一眼'],
  [/(?:更新|打开|变化).*请(?:刷新|重新选取|核对)/, CHANGED],
]
/** Nothing one could do anything about: it is between two programs. */
const BETWEEN_PROGRAMS = new RegExp([
  '编号|参数|回执|请求号|引用|对齐|字段|写入|接收|粗化|路径|模型路线|缺少|不支持的|未确认|不正确|不一致|不可用|无效|未就绪|请求失败|失败$',
  '^请指定|^请检查(?:悄悄话|消息)|^无法(?:读取|保存)',
  '[A-Z]{3,}_', '\\b(?:mode|gear|strength|channel|base64|dataURL|YYYY)',
].join('|'))

const letters = (text: string) => text.replace(/[\s。！!]/g, '')
/** The backend's own sentence, if it was written for people: one that had to be cut was not. */
function ownWords(told: string): string {
  const said = human(told)
  const whole = letters(said) === letters(inOurWords(told))
  return /[\u3400-\u9fff]/.test(said) && whole && said.length <= 40 && !BETWEEN_PROGRAMS.test(told) ? said.replace(/。$/, '') : ''
}

/** Why there is nothing to be seen yet, for a page that has never been read before: 家里的电脑歇着，醒了就能接着用. */
export function sayNothingYet(error: { readonly status?: number | undefined } | null | undefined, online = true): string {
  if (!online) return '当前无网络，联网后自动恢复'
  return error?.status !== undefined && BY_STATUS[error.status] === NO_ANSWER ? '家里电脑离线，恢复后可继续使用' : FAILED.read
}

/** One sentence for what went wrong: what happened and what to do about it. */
export function sayError(error: unknown, doing: keyof typeof FAILED = 'act'): string {
  const { name, message, error: inner, status } = (error && typeof error === 'object' ? error : { message: error }) as Record<string, unknown>
  if (name === 'AbortError') return ''
  const told = unwrap(String((typeof message === 'string' && message ? message : inner) ?? '').trim()).replace(/^Error:\s*/, '')
  for (const [complaint, words] of COMPLAINTS) {
    const found = complaint.exec(told)
    if (found) return words.replace(/\$(\d)/g, (_, i: string) => found[Number(i)] ?? '')
  }
  const own = ownWords(told)
  if (own) return own
  if (typeof status === 'number' && BY_STATUS[status]) return BY_STATUS[status]
  return /fetch|network|load failed|offline/i.test(told) ? '连接失败，请稍后重试' : FAILED[doing]
}
