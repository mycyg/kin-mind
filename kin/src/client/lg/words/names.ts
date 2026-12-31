const HELPERS: Readonly<Record<string, readonly [name: string, letter: string]>> = {
  kin: ['Kin', 'K'], master: ['Kin', 'K'], 'kin-approver': ['Kin', 'K'], owner: ['你', '你'], human: ['你', '你'], all: ['大家', '众'],
  claude: ['Claude Code', 'C'], codex: ['Codex', 'X'], agy: ['Antigravity', 'A'], gemini: ['Gemini', 'G'],
  openai: ['OpenAI', 'O'], opus: ['Opus', 'O'], astra: ['Astra', 'S'], neon: ['Neon', 'N'], lead: ['领头的', '领'],
}

/** The helpers as the settings know them, with the names you gave to those you added. */
export type Profiles = readonly { id: string; displayName?: string }[] | null
/** Claude Code, Codex, Antigravity, Kin, 你. A helper you added goes by the name you gave it; one without a name is 帮手. */
export function helperName(id: string | null | undefined, profiles?: Profiles): string {
  const key = id?.trim() ?? ''
  const given = profiles?.find((profile) => profile.id === key)?.displayName?.trim()
  if (given) return given
  if (Object.hasOwn(HELPERS, key)) return HELPERS[key]![0]
  return /^[a-z]{2,}(?:-[a-z]{2,})*$/i.test(key) ? key.split('-').map((part) => part[0]!.toUpperCase() + part.slice(1)).join(' ') : '帮手'
}

/** C, X, A, G: the letter in the glass. */
export function helperLetter(id: string | null | undefined, profiles?: Profiles): string {
  const key = id?.trim() ?? ''
  return Object.hasOwn(HELPERS, key) ? HELPERS[key]![1] : [...helperName(key, profiles)][0]!.toUpperCase()
}

const HAN = '[\\u3400-\\u9fff]', LATIN = '[A-Za-z\\d%]'
const MEET = new RegExp(`${HAN}\n${LATIN}|${LATIN}\n${HAN}`)
/** Codex 等你点头, 小助等你点头: puts pieces side by side, with the gap Chinese keeps from Latin letters and figures. */
export function beside(...pieces: readonly string[]): string {
  return pieces.filter(Boolean).reduce((left, right) => left + (MEET.test(`${left.slice(-1)}\n${right[0]}`) ? ' ' : '') + right, '')
}

/** Codex, Codex 和 Gemini, Claude Code、Codex 和 Gemini. */
export function inARow(names: readonly string[]): string {
  const all = [...new Set(names.filter(Boolean))], last = all.pop() ?? ''
  return all.length ? beside(all.join('、'), '和', last) : last
}

const DIGITS = '零一二三四五六七八九十'
/** 一个人, 两样东西, 三件事, 12 件事. */
export function howMany(n: number, measured: string): string {
  return n > 0 && n <= 10 ? `${n === 2 ? '两' : DIGITS[n]}${measured}` : `${n} ${measured}`
}
