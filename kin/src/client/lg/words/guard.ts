import { FILE_NAME, fileKind, thisFile } from './files.js'
import { CODES } from './tables.js'
import { saySpan, sayWhen, type At, type Zone } from './time.js'

const HAN = '\\u3400-\\u9fff'
export const HAS_HAN = new RegExp(`[${HAN}]`)
/** Marks where something was put in, until the spaces around it are settled. */
const SEAM = '\u0001'
/** The same where something was taken out. */
const HOLE = '\u0003'
/** Stands for a file name, which stays whole while the rest is searched for codes. */
const KEPT = '\u0002'

const SAYING_KEYS = ['message', 'error', 'reason', 'summary', 'text', 'title', 'detail']
/** The one sentence inside an answer that arrived as JSON, or nothing. */
export function unwrap(text: string): string {
  if (!/^[[{]/.test(text)) return text
  try {
    const data: unknown = JSON.parse(text)
    const values = data && typeof data === 'object' ? data as Record<string, unknown> : {}
    const said = SAYING_KEYS.map((key) => values[key]).find((value) => typeof value === 'string' && value.trim())
    return typeof said === 'string' ? unwrap(said.trim()) : ''
  } catch { return text }
}

/** Takes out every {…} and […] that holds data, however deep, and what is left of one that was cut off. */
function withoutData(text: string): string {
  const start = text.search(/\{\s*["'}\w]|\[\s*["{[]/)
  if (start < 0) return text
  let depth = 0
  for (let i = start; i < text.length; i++) {
    if ('{['.includes(text[i]!)) depth++
    else if ('}]'.includes(text[i]!) && --depth === 0) return text.slice(0, start) + HOLE + withoutData(text.slice(i + 1))
  }
  return text.slice(0, start) + HOLE
}

const PROPER: Readonly<Record<string, string>> = {
  kin: 'Kin', claude: 'Claude', codex: 'Codex', agy: 'Antigravity', antigravity: 'Antigravity', gemini: 'Gemini', openai: 'OpenAI', anthropic: 'Anthropic',
  google: 'Google', wechat: '微信', feishu: '飞书', qweather: '和风天气',
}

const IDENTIFIERS = [
  /@kin-ref:[\w-]*/g,
  /\bsha\d{1,3}[:/-][\w+/=-]+/gi,
  /\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi,
  /\b0x[0-9a-f]+\b/gi,
  /\b(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,}\b/g,
  /\b(?:person|group|agent|session|sess|work|run|call|task|plan|wish|event|memory|message|source|batch|cycle|reminder|letter|outing)[:#][\w:.@-]+/g,
  /\b[A-Za-z][\w-]*=(?:"[^"]*"|'[^']*'|[^\s，。；、)）]*)/g,
  /@?[A-Za-z0-9]*_[A-Za-z0-9_-]*(?:\.\w+)*/g,
  /\b(?=[a-z]*\d)(?=\d*[a-z])[a-z0-9]{16,}\b/gi,
  /\b1[5-9]\d{8}(?:\d{3})?\b/g,
  /\b(?:undefined|null|NaN)\b|\[object \w+\]/g,
]
const LINK = /\b(?:https?|wss?):\/\/(?:www\.)?([\w.-]+)[^\s，。；、）)」』"']*/gi
/** An absolute path in any alphabet, or a relative one that is plainly a path. Its last name stays if it is a file's. */
const PATH = new RegExp([
  `(?<![\\w${HAN}/.:])(?:~|\\.{1,2})?(?:/[\\w.@+${HAN}-]+)+/?`, '\\bfile://[^\\s，。；、）)」』"\']*', '\\b[A-Za-z]:\\\\[^\\s，。；、）)」』"\']+',
  '\\b[\\w.-]+(?:/[\\w.-]+){2,}', '\\b[\\w.-]+/(?=[\\w.-]+\\.[A-Za-z]{2,5}\\b)',
].join('|'), 'g')
const lastName = (path: string) => path.split(/[\\/]/).at(-1)?.match(FILE_NAME)?.[0] ?? ''

const LABELS = '状态|原因|结果|类型|模式|阶段|来源|错误|代码|编号|路径|目录'
const NOT_IN_A_SENTENCE = new RegExp(`(?:^|[，。；：、·|（(:,;=]|${LABELS})\\s*$`)
const ENDS_A_PART = /^\s*(?:$|[，。；：、·|）),;.])/
/**
 * A code standing by itself: "状态：running", "已写好 · ok", or one no person would write, like quiet-hours.
 * A plain word inside a sentence stays, for people do say "把 app 打开".
 */
function isCode(word: string, at: number, whole: string): boolean {
  if (word.includes('-')) return CODES.has(word) || word.split('-').length > 2
  return CODES.has(word) && NOT_IN_A_SENTENCE.test(whole.slice(0, at)) && ENDS_A_PART.test(whole.slice(at + word.length))
}

const DATE_TIME = /(\d{4})[-/](\d{1,2})[-/](\d{1,2})((?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)/g
const CLOCK_WITH_SECONDS = /\b(\d{1,2}:\d{2}):\d{2}(?:\.\d+)?\b/g

const A_MOMENT = '一小会儿'
const numberIn = (text: string) => Number(text.replaceAll(',', ''))
const inWords = (each: string | undefined, ms: number) =>
  (each ? '每隔' : ms < 60_000 ? '' : '约 ') + (ms < 60_000 ? A_MOMENT : `${each ? ' ' : ''}${saySpan(ms)}`)
/** 2h 18m is 2 小时, 1 分 12 秒 is 1 分钟, and 10 秒 is only a moment. */
function inOneUnit(text: string): string {
  return text
    .replace(/(\d+)\s*(?:小时|h(?:ours?|rs?)?)\s*(\d+)\s*(?:分钟?|m(?:in(?:utes?)?)?\b)(?:\s*\d+\s*(?:秒钟?|s\b))?/gi,
      (_, hours: string, minutes: string) => saySpan((numberIn(hours) * 60 + numberIn(minutes)) * 60_000))
    .replace(/(\d+)\s*(?:分钟?|m(?:in)?)\s*\d+\s*(?:秒钟?|s\b)/gi, (_, minutes: string) => saySpan(Math.max(1, numberIn(minutes)) * 60_000))
    .replace(/(?<![\w.])(\d+)\s?(h|min)(?!\w)/g, (_, n: string, unit: string) => saySpan(numberIn(n) * (unit === 'h' ? 3_600_000 : 60_000)))
    .replace(/(每隔?)?\s*(?:大约|大概|约|不到|最多)?\s*(?<![\w.])(\d+(?:\.\d+)?)\s*(毫秒|ms\b|秒钟?)/g,
      (_, each: string | undefined, n: string, unit: string) => inWords(each, numberIn(n) * (unit.startsWith('秒') ? 1000 : 1)))
    .replace(new RegExp(`(?<=(?:^|[${HAN}，。：（(])\\s?)(\\d+(?:\\.\\d+)?)\\s?s(?:ec(?:ond)?s?)?(?!\\w)`, 'g'), (_, n: string) => inWords(undefined, numberIn(n) * 1000))
    .replace(new RegExp(`[（(]\\s*${A_MOMENT}\\s*[）)]`, 'g'), '')
}

/** 7.4 小时 is 7 小时 and 99.7% is 100%; below three an extra half still counts. Half a degree is somebody's fact and stays. */
function inWholeNumbers(text: string): string {
  const whole = (n: number) => String(n < 3 ? Math.round(n * 2) / 2 : Math.round(n))
  return text
    .replace(/(?<![\d.])0\.\d+\s*小时/g, (hours) => saySpan(parseFloat(hours) * 3_600_000))
    .replace(/(?<![\d.])\d+\.\d+(?=\s*(?:小时|分钟|天))/g, (n) => whole(Number(n)))
    .replace(/(?<![\d.])\d+\.\d+(?=\s*[%％])/g, (n) => String(Math.round(Number(n))))
}

/** "1,210 / 3,310 张照片" is a fraction only a program would write. */
function outOf(text: string): string {
  return text.replace(/(\d[\d,]*)(\s*\/\s*)(\d[\d,]*)\s*([张个件条封页份段篇次位名首部行步项轮卷只块天]?)([^\d\s，。；、,;（(）)]*)/g,
    (whole: string, done: string, slash: string, all: string, unit: string, rest: string) => {
      if (!unit && slash === '/') return whole
      const each = unit && ' ' + unit
      return `${done}${each}${rest}，共 ${all}${each}`
    })
}

/** What the backend's own sentences call things, in our words. Only expressions that cannot mean anything else. */
const OURS: readonly (readonly [RegExp, string])[] = [
  [/为专家分配席位/g, '分配协作帮手'], [/准备上下文/g, '准备任务上下文'],
  [/(?:独立|并行)?盲[审评](?:已?完成|结束)\s*(\d+|[二两三四五六七八九十])\s*席位?/g, '$1 位帮手已完成作答'], [/等待?你?(?:来)?拂[去开]霜雾(?:揭晓|揭开)?(?:结论|结果|答案)?/g, '等待揭晓结果'],
  [/([二两三四五六七八九十])席位?(?:专家)?的?(?=意见|看法|说法|方案|回答)/g, '$1位帮手的'],
  [/([二两三四五六七八九十])席位?(?:专家)?(?![之地话])/g, '$1位帮手'],
  [/(\d+)\s*席位?(?:专家)?/g, '$1 位帮手'],
  [/(?:协作|专家)?席位(?:专家)?|(?<=[位名请叫给为向由让]|外部)专家/g, '帮手'],
  [/(?:独立|并行)(?=盲[审评])/g, ''],
  [/(?<=[\u3400-\u9fff])的?盲[审评](?=结论|结果|答案|意见)/g, '的'], [/盲[审评](?=结论|结果|答案|意见)/g, ''],
  [/盲[审评](?=诊断|分析|判断)/g, '各自的'], [/盲[审评](?:已?完成|结束)/g, '已完成独立作答'],
  [/(?<=[\u3400-\u9fff])的?盲[审评](?=$|[，。；、！？」』）)\s])/g, '的回答'], [/盲[审评]/g, '独立作答'],
  [/形成\s*(?=\d+\s*条(?:共识|分歧|独见))/g, ''], [/独见/g, '独立观点'],
  [/(?<=任务|请求|审批|操作|件事|[项条个])(?:正在)?(?:等待|需要|等你|待)确认(?=$|[，。；、）])/g, '等待审批'], [/待处理/g, '待处理'],
  [/等待(?:重启|部署|执行|运行|发布|删除|写入|安装|合并|合入)确认|等待允许/g, '等待审批'],
  [/手作集/g, '手作'], [/例行(?=安排|内容|要|已|更新)/g, '例行事项'],
]

export const inOurWords = (text: string): string => OURS.reduce((left, [theirs, ours]) => left.replace(theirs, ours), text)

const OPENS = /[\s（(「『《“：，。；、]/
const CLOSES = /[，。；：、！？,;:!?）)」』》”]/
type Torn = (before: string, after: string) => void
/** Puts the sentence back together where things were taken out. */
function settle(text: string, torn?: Torn): string {
  return text
    .replace(new RegExp(`\\s*[${SEAM}${HOLE}][\\s${SEAM}${HOLE}]*`, 'g'), (seam: string, at: number, whole: string) => {
      const before = whole[at - 1] ?? '', after = whole[at + seam.length] ?? ''
      if (seam.includes(HOLE)) torn?.(before, after)
      if (!before || !after || OPENS.test(before) || CLOSES.test(after)) return ''
      return HAS_HAN.test(before) && HAS_HAN.test(after) ? '' : ' '
    })
    .replace(/[{}[\]]/g, '')
    .replace(/[（(][\s，、·:：；;,./|-]*[）)]|「\s*」|『\s*』|“\s*”|"\s*"/g, '')
    .replace(/(?<![\d\s])\s+[—–-]+\s+(?!\d)/g, '，').replace(/\s+[/／]\s+/g, '、')
    .replace(new RegExp(`([${HAN}])(?=[A-Za-z]{2})|([A-Za-z]{2})(?=[${HAN}])`, 'g'), '$1$2 ')
    .replace(new RegExp(`((?![第年月日周号期])[${HAN}])(?=\\d+(?![\\d年月日号点时]))|(?<!第\\d*)(\\d)(?=(?![年月日号点时])[${HAN}])`, 'g'), '$1$2 ')
    .replace(/\s+/g, ' ').replace(/ (?=[，。；：、！？）」』》])/g, '').replace(/([，。；：、（「『《]) /g, '$1')
    .replace(/[，、；：:;,]+(?=[，。；！？）」])/g, '').replace(/([，。；、])\1+/g, '$1')
    .replace(/^(?:[\s·，、:：；;,.。)）—–]|-(?!\d))+|[\s·，、:：；;,(（—–-]+$/g, '')
    .replace(/^的|^[（(]([^（()）]*)[）)]$/, '$1')
}

const A_NAME = /^[A-Z0-9][\w.+'’&-]*(?: [A-Z0-9][\w.+'’&-]*){0,4}$/
const NOT_A_NAME = /\b(?:errors?|exceptions?|fail(?:ed|ure)?|denied|invalid|unknown|unauthorized|forbidden|not found|time(?:d )?out|gateway|unavailable|aborted|refused|missing|required|https?|ok)\b|error$|^[\d.,\s]+$/i
/** ENOENT, SIGKILL: a constant, not somebody's name. */
const A_CONSTANT = /^[A-Z]{5,}\d*$/

/** Nothing that is a label, a note or a reason is longer. */
const LONGEST = 4000
const ONLY_A_LABEL = new RegExp(`^(?:当前)?(?:${LABELS}|(?:所在)?文件夹)$`)

/** What a file and a folder are called. A folder nobody calls anything is taken out, and `torn` hears where. `exact` keeps 60 秒 as they are. */
interface Calls { file: (name: string) => string; folder?: (path: string) => string; torn?: Torn; exact?: boolean }
function clean(text: unknown, calls: Calls, now?: At, zone?: Zone): string {
  if (typeof text !== 'string') return ''
  const files: string[] = []
  let left = withoutData(unwrap(text.trim())).slice(0, LONGEST)
    .replace(/^(?:[A-Z]\w*)?Error:\s*/, '')
    .replace(/^#{1,6}\s+|^\s*(?:[-*>]|\d+\.)\s+(?=\S)/gm, '').replace(/\*\*|`/g, '')
    .replace(/([，。；：！？])\s*\n+\s*/g, '$1').replace(/\s*\n+\s*/g, '，')
    .replace(LINK, `${SEAM}$1${SEAM}`)
    .replace(PATH, (path, at: number, all: string) => {
      if (path.endsWith('/') && /^[\w.-]+\.\w/.test(all.slice(at + path.length))) return SEAM // the file comes right behind it
      const name = lastName(path) || calls.folder?.(path)
      return name ? SEAM + name + SEAM : HOLE
    })
    .replace(FILE_NAME, (file) => {
      const name = calls.file(file)
      return SEAM + (HAS_HAN.test(name) ? name : KEPT + (files.push(name) - 1) + KEPT) + SEAM
    })
    .replace(DATE_TIME, (_, year: string, month: string, day: string, clock: string) =>
      `${SEAM}${sayWhen(`${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}${clock}`, now, zone)}${SEAM}`)
    .replace(CLOCK_WITH_SECONDS, '$1')
  if (!calls.exact) left = outOf(inOneUnit(inWholeNumbers(left)))
  for (const identifier of IDENTIFIERS) left = left.replace(identifier, HOLE)
  left = left
    .replace(/(?<![\w.@/-])[a-z]+(?:-[a-z]+)*(?![\w@/-]|\.\w)/g, (word, at: number, whole: string) =>
      PROPER[word] ?? (isCode(word, at, whole.replace(/[\u0001\u0003]/g, ' ')) ? HOLE : word))
    .replace(/\s*[×✕]\s*\d+|\s+x\d+$/g, '')
  left = inOurWords(left)
  if ((left.match(/ · /g)?.length ?? 0) > 1) left = left.replaceAll(' · ', '，')
  left = settle(left.replace(/(?:…|\.{2,}|[！!])+\s*$/, '').replace(/[！!]+/g, '，'), calls.torn)
    .replace(new RegExp(`${KEPT}(\\d+)${KEPT}`, 'g'), (_, i: string) => files[Number(i)] ?? '')
  if (HAS_HAN.test(left)) return ONLY_A_LABEL.test(left) ? '' : left
  return files.includes(left) || left.length <= 40 && A_NAME.test(left) && !NOT_A_NAME.test(left) && !A_CONSTANT.test(left) ? left : ''
}

/**
 * What a text from outside still says to a person: no machine times, ids, hashes, paths, codes or JSON, no seconds,
 * no counts, no dots at the end; '' when nothing for people is left. For the backend's own labels, notes, reasons and progress.
 * What somebody wrote goes through asWritten(). What she or a helper said is shown as it was said.
 */
export function human(text: unknown, now?: At, zone?: Zone): string {
  return clean(text, { file: (file) => file.includes('_') ? thisFile(file) : file }, now, zone)
}

const LEFT_BY_A_PROGRAM = new RegExp([
  '[{[]\\s*["{]', '\\[object ', '\\b(?:undefined|null|NaN)\\b', '\\d{4}-\\d{2}-\\d{2}', '\\d:\\d{2}:\\d{2}', '\\w_\\w', '@kin-ref:', '\\b[0-9a-f]{8}-[0-9a-f]{4}-',
  '\\b(?:person|group|work|run|call|task|event|memory|message|cycle):\\w', '\\w://', '(?:^|\\s)~?(?:/[\\w.-]+){2,}', '[\\w.-]+/[\\w.-]+/[\\w.-]', '\\b[A-Za-z]:\\\\',
  '^~?/[\\w.-]+$', '[a-z]>[a-z]', '^[^\\p{L}\\p{N}\\p{Extended_Pictographic}]*$',
].join('|'), 'u')

/**
 * What somebody wrote: the title of a task or of a reminder, a note, a name. It is theirs and stays word for word,
 * unless a program has left something in it.
 */
export function asWritten(text: unknown, now?: At, zone?: Zone): string {
  const own = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  return own && !LEFT_BY_A_PROGRAM.test(own) && !CODES.has(own) ? own : human(text, now, zone)
}

/** human() for a sentence about work: a file is called by what it is, 正在验证这个补丁. */
export function plainly(text: unknown, now?: At, zone?: Zone): string {
  return clean(text, { file: thisFile }, now, zone)
}

/** plainly() for a sentence that has to stand by itself: '' where a path, a code or some data was taken out of it. */
export function whole(text: unknown, file: (name: string) => string = thisFile, exact = false): string {
  let isWhole = true
  const says = clean(text, { file, exact, torn: () => { isWhole = false } })
  return isWhole ? says : ''
}

/** human() for a line about what is being done: files and folders go by their names, only a patch is 这个补丁. `isTorn` where a gap is left in the sentence: 检查 … 的输出. */
export function underWay(text: unknown): { says: string; isTorn: boolean } {
  let isTorn = false
  const says = clean(text, {
    file: (file) => file.includes('_') || fileKind(file) === 'patch' ? thisFile(file) : file,
    folder: (path) => /^[\p{L}][\p{L}\p{N}.-]{0,30}$/u.exec(path.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1)!)?.[0] ?? '',
    torn: (before, after) => { isTorn ||= /[的里中内上下外和与及、成为]/.test(after) || /[到在向往从给把将为用是叫于对和与跟及成、]/.test(before) },
  })
  return { says, isTorn }
}

export const SIGNED = /^(Kin|Claude(?: Code)?|Codex|AGY|Antigravity|Gemini|OpenAI|Opus|Astra|Neon)(?![A-Za-z])/i
/** What somebody says, without the name in front of it. Codex 和 Gemini 都写完了 is not signed. */
export function unsigned(text: string, name = ''): string {
  const own = name && text.startsWith(name) ? name : SIGNED.exec(text)?.[0] ?? '', rest = text.slice(own.length)
  return own && /^\s*[的和与跟及、，/]/.test(rest) ? text : rest.replace(/^[\s：:]+/, '')
}

/** It says itself how it goes on after a name: 正在找, 已经写好, 等你点头. Anything else needs a colon or 正在. */
export const GOES_ON = /^(?:正(?![确常式文则面好负数])|在(?![线场])|已(?!知)|刚|还(?![原款])|准备(?!工作)|等(?!级|比|待|号)|快(?![照递捷速])|都(?!市))/
