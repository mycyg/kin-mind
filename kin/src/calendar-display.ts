import type { Item } from './calendar.js'

const DAY = 86_400_000

/** What a thing on her calendar is, in a word: her page's tags, and `agenda`. */
export const KINDS = {
  reminder: '提醒', routine: '自己的打算', daily: '今日打算', cycle: '周期事项', held: '晚点回', waiting: '待发', letter: '时光信', darkroom: '暗房日记', review: '再想想',
  step: '计划的一步', plan: '计划', work: '帮手的活', wish: '心愿', promise: '约好的',
  sent: '发出的话', diary: '日记', dream: '梦', outing: '出门', period: '记着的日子', anniversary: '纪念日',
} as const
export type Kind = keyof typeof KINDS

/** When an item is, in ms; a whole-day one at its local midnight. */
export const timeOf = (item: Pick<Item, 'at'>) => Date.parse(item.at!.length === 10 ? item.at + 'T00:00:00' : item.at!)
const last = (item: Item) => timeOf(item) + (item.kind === 'dream' ? DAY - 1 : 0)
/** A day's order: what belongs to the whole day, then by the clock, and the night's dream last. */
export const inOrder = (a: Item, b: Item) => last(a) - last(b)
