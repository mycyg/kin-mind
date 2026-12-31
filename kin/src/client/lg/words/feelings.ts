import { human } from './guard.js'
import { known, WORDS } from './tables.js'
import { sayAgo, type At, type Zone } from './time.js'

type Reading = number | null | undefined

/**
 * A reading as a whole number from 0 to 100. Some answers count from 0 to 1: one that is not above 1 is taken for a share.
 * Give the readings that came with it, and a real 1 among bigger ones stays 1.
 */
export function pct(value: number, among?: readonly Reading[]): number
export function pct(value: Reading, among?: readonly Reading[]): number | null
export function pct(value: Reading, among: readonly Reading[] = [value]): number | null {
  if (value == null || !Number.isFinite(value)) return null
  const share = among.every((other) => other == null || Math.abs(other) <= 1)
  return Math.round(Math.min(100, Math.max(0, share ? value * 100 : value)))
}

interface Way {
  /** How it is said after 比平时. The bar is where 也 goes in the second half of a sentence. */
  says: string
  /** 1 is good to hear, -1 is not, 0 goes with either. */
  feels: 1 | 0 | -1
}
interface Feeling { word: string; up: Way; down: Way; near?: string }
const way = (says: string, feels: Way['feels']): Way => ({ says, feels })

const FEELINGS: Readonly<Record<string, Feeling>> = {
  mood: { word: '心情', up: way('心情|更好', 1), down: way('心情|低落一点', -1) },
  expressive_energy: { word: '表达', up: way('|更想说话', 1), down: way('话|少一些', -1), near: 'talk' },
  anticipation: { word: '期待', up: way('|更期待', 1), down: way('|少了点期待', -1) },
  playfulness: { word: '玩心', up: way('|更想闹一闹', 1), down: way('|正经一些', 0) },
  closeness: { word: '亲近', up: way('|更想挨着你', 1), down: way('|更想自己待着', -1), near: 'you' },
  security: { word: '安心', up: way('心里|更踏实', 1), down: way('心里|少了点底', -1) },
  longing: { word: '想念', up: way('|更想你', 0), down: way('|少了点想念', 0), near: 'you' },
  care: { word: '牵挂', up: way('|更惦记你', 0), down: way('对你|放心一些', 1) },
  worry: { word: '担忧', up: way('|多了点担心', -1), down: way('心里|轻松一些', 1) },
  curiosity: { word: '好奇', up: way('|更好奇', 1), down: way('|少了点好奇', -1), near: 'interest' },
  creativity: { word: '创作', up: way('|更想动手做点什么', 1), down: way('|懒得动手', -1) },
  sharing: { word: '分享', up: way('|更想跟你说点什么', 1), down: way('|更愿意把话留在心里', -1), near: 'talk' },
  focus: { word: '专注', up: way('|更专心', 1), down: way('|容易走神', -1) },
  energy: { word: '精力', up: way('|更有精神', 1), down: way('|累一些', -1) },
  boredom: { word: '无聊', up: way('|更闲不住', 0), down: way('|充实一些', 1) },
  intimacy: { word: '依恋', up: way('|更想靠近你', 1), down: way('|更想自己静一静', -1), near: 'you' },
  calm: { word: '平稳', up: way('|更平静', 1), down: way('起伏|大一些', -1) },
  interest: { word: '兴致', up: way('|更有兴致', 1), down: way('兴致|低一些', -1), near: 'interest' },
}

/** What the backend and its documents call them, without the ending. */
const ALIASES: Readonly<Record<string, string>> = Object.fromEntries(Object.entries({
  mood: '心情 情绪', expressive_energy: '表达 表达活力', anticipation: '期待', playfulness: '玩心', closeness: '亲近', security: '安心 安全', longing: '想念 思念',
  care: '关心 牵挂 惦记', worry: '担忧 担心 忧虑 焦虑', curiosity: '好奇 探索', creativity: '创作 创造', sharing: '分享', focus: '专注', energy: '精力 活力',
  boredom: '无聊', intimacy: '亲密 依恋', calm: '平稳 平静', interest: '兴致 兴趣',
}).flatMap(([key, labels]) => labels.split(' ').map((label) => [label, key])))
const withoutEnding = (label: string) => label.length > 2 ? label.replace(/[值感欲度]$/, '') : label
const feelingOf = (keyOrLabel: string): Feeling | undefined => {
  const key = Object.hasOwn(FEELINGS, keyOrLabel) ? keyOrLabel : ALIASES[withoutEnding(keyOrLabel)]
  return key ? FEELINGS[key] : undefined
}

/** 心情, 亲近, 好奇, 期待, 创作, 牵挂, 精力 … for a key or a label. A label nobody knows only loses its ending: 勇气值 is 勇气. */
export function dimWord(keyOrLabel: string | null | undefined): string {
  const name = keyOrLabel?.trim() ?? ''
  const word = known(name, WORDS.axis) ?? feelingOf(name)?.word
  if (word) return word
  return /[\u3400-\u9fff]/.test(name) ? withoutEnding(human(name)) : ''
}

interface Dimensioned { label?: string; value?: Reading; baseline?: Reading; reason?: string }
export interface Bar {
  key: string
  word: string
  /** 0 to 100. */
  value: number
  /** Where the small mark of the usual goes, null when nobody knows the usual yet. */
  usual: number | null
  /** What it comes from, in her words, or ''. */
  why: string
}

/** Every dimension as a line that can be drawn, in the order it came; one without a name or a reading is left out. */
export function feelings(dimensions: Readonly<Record<string, Dimensioned>> | null | undefined): Bar[] {
  const entries = Object.entries(dimensions ?? {})
  const all = entries.flatMap(([, { value, baseline }]) => [value, baseline])
  return entries.flatMap(([key, dimension]) => {
    const word = feelingOf(key)?.word || dimWord(dimension.label), value = pct(dimension.value, all)
    return word && value !== null ? [{ key, word, value, usual: pct(dimension.baseline, all), why: human(dimension.reason) }] : []
  })
}

const apart = ({ value, usual }: Bar) => usual === null ? 0 : value - usual
const mostApart = (bars: readonly Bar[]) => [...bars].sort((a, b) => Math.abs(apart(b)) - Math.abs(apart(a)))

/** The few that are furthest from the usual, for the card. */
export function strongest(dimensions: Readonly<Record<string, Dimensioned>> | null | undefined, count = 4): Bar[] {
  return mostApart(feelings(dimensions)).slice(0, count)
}

const NOTICEABLE = 5
const wayOf = (bar: Bar): Way & { near?: string } => {
  const more = apart(bar) > 0, feeling = feelingOf(bar.key) ?? feelingOf(bar.word)
  return feeling ? { ...(more ? feeling.up : feeling.down), near: feeling.near } : way(`${bar.word}|${more ? '多' : '少'}一些`, 0)
}

/** 比平时更期待，也更想动手做点什么。 The one or two things that are most unlike her usual self, or 和平时差不多。 */
export function moodLine(dimensions: Readonly<Record<string, Dimensioned>> | null | undefined): string {
  const bars = feelings(dimensions).filter((bar) => bar.usual !== null)
  if (!bars.length) return ''
  const [most, ...others] = mostApart(bars).filter((bar) => Math.abs(apart(bar)) >= NOTICEABLE)
  if (!most) return '和平时差不多。'
  const first = wayOf(most)
  const next = others.find((bar) => Math.abs(apart(bar)) * 2 >= Math.abs(apart(most)) && (!first.near || wayOf(bar).near !== first.near))
  const begins = `比平时${first.says.replace('|', '')}`
  if (!next) return begins + '。'
  const second = wayOf(next)
  if (first.feels * second.feels >= 0) return `${begins}，${second.says.replace('|', '也')}。`
  return `${begins}，${first.feels > 0 ? '只是' : '不过'}${second.says.replace('|', '')}。`
}

interface Heart { rhythm?: { status?: string; phase?: string }; affect_layers?: { vitals?: { heart_rate_bpm?: number; status?: string } } }
/** How often her heart beats in a minute; undefined when she keeps no rhythm. */
export function beatsOf(state: Heart | null | undefined): number | undefined {
  const { heart_rate_bpm: beats, status } = state?.affect_layers?.vitals ?? {}
  return beats !== undefined && beats > 0 && status !== 'rhythm-disabled' ? Math.round(beats) : undefined
}
/** 心跳每分钟 66 下，慢慢静下来: her heart, and which part of the day it is for her. */
export function heartSays(state: Heart | null | undefined): string {
  const beats = beatsOf(state), phase = state?.rhythm?.status === 'disabled' ? '' : known(state?.rhythm?.phase, WORDS.phase)
  return [beats && `心跳每分钟 ${beats} 下`, phase].filter(Boolean).join('，')
}

interface OwnerReading {
  value?: Reading; band?: string | null; overriddenByOwner?: boolean; signals?: readonly { key?: string; label?: string }[]
}
interface OwnerState {
  status?: string; doNotReadToday?: boolean; reasoning?: string | null; axes?: Readonly<Record<string, OwnerReading>> | null
}
export interface AxisBar {
  key: string
  /** 精力, 陪伴, 负荷 */
  word: string
  value: number | null
  /** 低, 平稳, 高, or '' while it is not known. */
  band: string
  /** Why it reads like this, or 你说的，管 6 小时. */
  why: string
  yours: boolean
}

/** Your three waves. */
export function ownerAxes(state: OwnerState | null | undefined): AxisBar[] {
  const axes = state?.axes ?? {}
  const all = Object.values(axes).map((axis) => axis.value)
  return Object.keys(WORDS.axis).flatMap((key) => {
    const axis = axes[key]
    if (!axis) return []
    const reasons = (axis.signals ?? []).map((signal) => human(signal.label)).filter(Boolean).slice(0, 2)
    return [{
      key, word: dimWord(key), value: pct(axis.value, all), band: known(axis.band, WORDS.band) ?? '',
      why: axis.overriddenByOwner ? '手动调整，6 小时内有效' : reasons.join('，'), yours: !!axis.overriddenByOwner,
    }]
  })
}

/** 细线是你平时的样子，照过去 14 天算的。10 分钟前看的。 */
export function ownerBasis(state: { baselineReady?: boolean; baselineDays?: number; updatedAt?: string } | null | undefined, now?: At, zone?: Zone): string {
  const days = Math.round(state?.baselineDays ?? 0), when = sayAgo(state?.updatedAt, now, zone)
  return [state?.baselineReady && days > 0 && `细线是你平时的样子，照过去 ${days} 天算的。`, when && `${when}看的。`].filter(Boolean).join('')
}

/** The sentence under your three waves. */
export function ownerLine(state: OwnerState | null | undefined): string {
  if (!state) return ''
  if (state.doNotReadToday || state.status === 'opted-out') return '今日已暂停状态推测。'
  const read = Object.values(state.axes ?? {}).some((axis) => axis.value != null)
  if (!read || state.status === 'insufficient') return '正在熟悉你的节律，几天后生成基线。'
  return human(state.reasoning)
}
