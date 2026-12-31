/* What lies on the shelf: everything she made, found, wrote or thought, each of it one page. No React in here. */
import type { IconName } from '../../../ui/icons.js'
import { activeWish } from '../../lg-fetch.js'
import type {
  CreationArtifact, CreationItem, Diary, DiaryEntry, Dreams, ExploreData, LetterItem, LettersData, MemeItem, OutingData, TraitItem, TraitsData, Wish, WindowNotes,
} from '../../lg-fetch.js'
import { asWritten, known, letterSays, msOf, sayDate, sayDay, sayTime, sayWhen, wishName, wishSays, WORDS } from '../../../words.js'
import type { Zone } from '../../../words.js'

export type Kind = 'creations' | 'outing' | 'memes' | 'diary' | 'letters' | 'dreams' | 'moments' | 'traits'
export type Shelf = 'all' | Kind

export const SHELVES: readonly (readonly [Shelf, IconName])[] = [
  ['all', 'almanac'], ['creations', 'leaf'], ['outing', 'wander'], ['memes', 'sticker'], ['diary', 'diary'],
  ['letters', 'letter'], ['dreams', 'moon'], ['moments', 'moment'], ['traits', 'person'],
]
export const iconOf = (kind: Shelf): IconName => SHELVES.find(([value]) => value === kind)?.[1] ?? 'almanac'

export type Open = { readonly id: string; readonly statement: string; readonly until: string | null; readonly expired: boolean }

/** What a page is made of decides how it looks and what it can do. */
type Paper =
  | { readonly paper: 'made'; readonly text: string; readonly files: readonly CreationArtifact[]; readonly folder?: string | undefined }
  | { readonly paper: 'wander'; readonly text: string; readonly files: readonly CreationArtifact[]; readonly folder?: string | undefined }
  | { readonly paper: 'find'; readonly text: string }
  | { readonly paper: 'wish'; readonly wish: Wish }
  | { readonly paper: 'sheet'; readonly stickers: readonly MemeItem[] }
  | { readonly paper: 'sticker'; readonly sticker: MemeItem }
  | { readonly paper: 'diary'; readonly entry: DiaryEntry }
  | { readonly paper: 'letter'; readonly letter: LetterItem }
  | { readonly paper: 'dream'; readonly text: string }
  | { readonly paper: 'note'; readonly text: string }
  | { readonly paper: 'self'; readonly text: string }
  | { readonly paper: 'trait'; readonly trait: TraitItem }
  | { readonly paper: 'guess'; readonly guess: Open }

export type Page = {
  readonly id: string
  readonly kind: Kind
  /** For the order on the shelf only. */
  readonly at: number
  /** The day it belongs to, where one can go there. */
  readonly day?: string | undefined
  /** The small line on the shelf: 今天, 还有 5 天. */
  readonly when: string
  /** The same line in the open page, where there is room for the time. */
  readonly noted: string
  readonly title: string
} & Paper

export type PageOf<P extends Paper['paper']> = Extract<Page, { paper: P }>

/** What has been read so far. A part that is missing has not come yet, or could not be read. */
export interface Everything {
  readonly creations?: readonly CreationItem[] | undefined
  readonly explore?: ExploreData | undefined
  readonly outing?: OutingData | undefined
  readonly memes?: readonly MemeItem[] | undefined
  readonly diary?: Diary | undefined
  readonly letters?: LettersData | undefined
  readonly dreams?: Dreams | undefined
  readonly notes?: WindowNotes | undefined
  readonly traits?: TraitsData | undefined
}

const DAY = 864e5

/** Her words without the marks of a program, for the small print on the shelf. */
export function plain(text: string | null | undefined): string {
  return (text ?? '')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_~`]{1,3}(?=\S)|(?<=\S)[*_~`]{1,3}/g, '')
    .replace(/\s+/g, ' ')
    .replace(/(?<=[\u3000-\u9fff\uff00-\uffef]) (?=[\u3000-\u9fff\uff00-\uffef])/g, '')
    .trim()
}

const cutter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('zh', { granularity: 'word' }) : null
/** Its words one by one, so that a line or a name never ends inside of one. */
export const wordsOf = (text: string): readonly string[] => (cutter ? [...cutter.segment(text)].map(({ segment }) => segment) : [text])

/** The first thing it says, where nobody gave it a name. */
export function opening(text: string, most = 24): string {
  const first = /^.*?[。！？!?；;\n]/.exec(plain(text) + '\n')?.[0]?.replace(/[。；;\s]+$/, '') ?? ''
  if (first.length <= most) return first
  const part = /^.*[，,、：:]/.exec(first.slice(0, most))?.[0]?.replace(/[，,、：:]$/, '')
  if (part && part.length > 6) return part
  let name = ''
  for (const word of wordsOf(first)) {
    if (name.length + word.length > most) break
    name += word
  }
  return `${name.trimEnd() || first.slice(0, most)}…`
}

/** Links that stand in a story, each once: where she has been. */
export function linksIn(text: string): readonly { readonly url: string; readonly name: string }[] {
  const found = new Map<string, string>()
  for (const [, name = '', url = ''] of text.matchAll(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g)) found.set(url, name)
  for (const [raw] of text.matchAll(/https?:\/\/[^\s)\]，。、；」）]+/g)) if (!found.has(raw)) found.set(raw, siteOf(raw))
  return [...found].map(([url, name]) => ({ url, name }))
}
function siteOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

/** A night belongs to the evening it began on. */
function nightSays(at: string, now: number, zone: Zone): string {
  const ms = msOf(at, zone)
  if (ms === null) return ''
  const day = sayDay(ms - DAY / 2, now, zone)
  return day === '今天' ? '今夜' : day === '昨天' ? '昨夜' : day && `${day}夜里`
}

/** By daylight the clock would only confuse: then the night is enough. */
function nightNoted(at: string, now: number, zone: Zone): string {
  const [night, clock] = [nightSays(at, now, zone), sayTime(at, zone)]
  const hour = Number(clock.slice(0, 2))
  return clock && (hour >= 20 || hour < 8) ? `${night} ${clock}` : night
}

const ODD_ENDS = new Set(['running', 'partial', 'failed', 'interrupted'])
/** How it ended is only worth a word if it did not simply go well. */
const oddEnd = (state: string | undefined, words: Readonly<Record<string, string>>): string => (state && ODD_ENDS.has(state) ? known(state, words) ?? '' : '')
const beside = (...parts: readonly string[]): string => parts.filter(Boolean).join('，')

/** The part of a file's path below the folder of an outing; the page of that outing shows it. */
function filesIn(folder: string | undefined, all: readonly CreationArtifact[]): CreationArtifact[] {
  const last = folder?.split('/').filter(Boolean).slice(-2).join('/')
  if (!last) return []
  return all.flatMap((file) => {
    const at = `/${file.path}`.indexOf(`/${last}/`)
    return at < 0 ? [] : [{ ...file, path: `/${file.path}`.slice(at + last.length + 2) }]
  })
}

/** Everything as pages, the newest first. */
export function pagesOf(all: Everything, now: number, zone: Zone, resolve: (text: string) => string = (text) => text): Page[] {
  const pages: Page[] = []
  const day = (at: string | null | undefined): string => sayDay(at, now, zone)
  const time = (at: string | null | undefined): string => sayWhen(at, now, zone)
  const ms = (at: string | null | undefined): number => msOf(at, zone) ?? 0

  /* 手作 */
  const made = all.creations ?? []
  const [trip, craft] = [all.outing?.exploration?.last, all.outing?.creation?.last]
  for (const item of made) {
    pages.push({
      paper: 'made', id: item.id, kind: 'creations', at: ms(item.finished_at), day: item.finished_at, when: day(item.finished_at), noted: time(item.finished_at),
      title: asWritten(item.title, now, zone), text: item.summary ?? item.step_goal ?? '', files: item.artifacts,
    })
  }
  if (craft && !made.some((item) => item.title === craft.title)) {
    const end = oddEnd(craft.state, WORDS.making)
    pages.push({
      paper: 'made', id: 'made-last', kind: 'creations', at: ms(craft.at), day: craft.at, when: beside(day(craft.at), end), noted: beside(time(craft.at), end),
      title: asWritten(craft.title, now, zone), text: craft.summary ?? '', files: filesIn(craft.folder, made.flatMap((item) => item.artifacts)), folder: craft.folder,
    })
  }

  /* 逛逛 */
  const trips = all.explore?.explorations ?? []
  for (const item of trips) {
    const text = resolve(item.text ?? ''), end = oddEnd(item.state, WORDS.outing), here = trip?.title === item.title ? trip : undefined
    pages.push({
      paper: 'wander', id: item.source_id, kind: 'outing', at: ms(item.at), day: item.at, when: beside(day(item.at), end), noted: beside(time(item.at), end),
      title: asWritten(resolve(item.title ?? ''), now, zone) || opening(text), text: [text, here?.summary && !text.includes(here.summary) ? here.summary : ''].filter(Boolean).join('\n\n'),
      files: filesIn(here?.folder, made.flatMap((one) => one.artifacts)), folder: here?.folder,
    })
  }
  if (trip && !trips.some((item) => item.title === trip.title)) {
    const end = oddEnd(trip.state, WORDS.outing)
    pages.push({
      paper: 'wander', id: 'outing-last', kind: 'outing', at: ms(trip.at), day: trip.at, when: beside(day(trip.at), end), noted: beside(time(trip.at), end),
      title: asWritten(trip.title, now, zone), text: trip.summary ?? '', files: filesIn(trip.folder, made.flatMap((item) => item.artifacts)), folder: trip.folder,
    })
  }
  const lastTrip = Math.max(0, ...pages.filter((page) => page.kind === 'outing').map((page) => page.at))
  for (const [index, find] of (all.explore?.findings ?? []).entries()) {
    const text = resolve(find.result?.summary ?? '')
    if (text) pages.push({ paper: 'find', id: find.id ?? `find-${index}`, kind: 'outing', at: lastTrip - 1 - index, when: '带回来的一句', noted: '带回来的一句', title: opening(text), text })
  }
  // a wish hangs where its deed will lie; one that is about you belongs to her thoughts, not to this shelf
  for (const [index, wish] of (all.explore?.wishes ?? []).filter(activeWish).entries()) {
    if (wish.kind === 'contact') continue
    pages.push({
      paper: 'wish', id: wish.id, kind: wish.kind === 'create' ? 'creations' : 'outing', at: now - DAY - index, when: wishSays(wish), noted: '她的心愿',
      title: resolve(wishName(wish)), wish,
    })
  }

  /* 表情 */
  for (const [index, sticker] of (all.memes ?? []).entries()) {
    pages.push({ paper: 'sticker', id: sticker.id, kind: 'memes', at: ms(sticker.addedAt) || 1e6 - index, when: useSays(sticker, all.memes ?? []), noted: '表情', title: asWritten(sticker.description, now, zone), sticker })
  }

  /* 日记、信、梦、便签 */
  for (const entry of all.diary?.entries ?? []) {
    pages.push({ paper: 'diary', id: entry.source_id, kind: 'diary', at: ms(entry.at), day: entry.at, when: day(entry.at), noted: time(entry.at), title: entry.topic || opening(entry.text, 16), entry })
  }
  for (const letter of all.letters?.items ?? []) {
    const open = letter.state === 'opened', due = msOf(letter.unlock_at, zone) ?? 0
    pages.push({
      paper: 'letter', id: letter.id, kind: 'letters', at: open ? ms(letter.opened_at ?? letter.unlock_at) : due <= now ? due : ms(letter.created_at),
      day: open ? letter.unlock_at : undefined, when: letterWrote(letter, now, zone), noted: letterWrote(letter, now, zone), title: letterSays(letter, now, zone), letter,
    })
  }
  for (const dream of all.dreams?.dreams ?? []) {
    pages.push({ paper: 'dream', id: dream.source_id, kind: 'dreams', at: ms(dream.at), day: dream.at, when: nightSays(dream.at, now, zone), noted: nightNoted(dream.at, now, zone), title: opening(dream.text), text: dream.text })
  }
  if (all.notes?.enabled) {
    for (const note of all.notes.notes) {
      const text = (note.summary ?? '').replace(/^(?:上一段对话留给自己的小便签|这是我(?:在)?上一段对话(?:里)?写给自己的便签[^：\n]*)[：:]\s*/, '')
      pages.push({ paper: 'note', id: note.id, kind: 'moments', at: ms(note.created_at), day: note.created_at, when: day(note.created_at), noted: time(note.created_at), title: opening(text), text })
    }
  }

  /* 性子 */
  for (const trait of all.traits?.traits ?? []) {
    if (trait.status === 'revoked') continue
    const word = beside(known(trait.category, WORDS.traitKind) ?? '', trait.status === 'established' ? '' : known(trait.status, WORDS.trait) ?? '')
    pages.push({ paper: 'trait', id: trait.id, kind: 'traits', at: ms(trait.updated_at), when: word, noted: word || '她眼里的自己', title: trait.text, trait })
  }
  for (const guess of all.traits?.open_predictions ?? []) {
    if (guess.compat === 'stale') continue
    const until = guess.window_ends_at ? sayWhen(guess.window_ends_at, now, zone) : ''
    const word = guess.expired ? '她猜过，还没对答案' : until ? `她猜的，${until} 见分晓` : '她猜的'
    pages.push({
      paper: 'guess', id: guess.id, kind: 'traits', at: ms(guess.made_at), when: word, noted: word, title: asWritten(guess.statement, now, zone),
      guess: { id: guess.id, statement: guess.statement, until: guess.window_ends_at, expired: guess.expired },
    })
  }
  return pages.sort((a, b) => b.at - a.at)
}

/** 12月28日封的; for one that has been opened, when it was written. */
function letterWrote(letter: LetterItem, now: number, zone: Zone): string {
  const wrote = sayDate(letter.created_at, zone)
  if (letter.state === 'opened') return `${letter.kind === 'letter' ? '你' : '她'}写于${wrote}`
  return `${letter.kind === 'letter' ? '写给' : '她封到'}${sayDay(letter.unlock_at, now, zone)}`
}

/** 常用, 还没用过: a count is nothing to look at. */
function useSays(sticker: MemeItem, all: readonly MemeItem[]): string {
  if (sticker.useCount <= 0) return '还没用过'
  const most = Math.max(...all.map((other) => other.useCount))
  return sticker.useCount >= 3 && sticker.useCount >= most * 0.75 ? '常用' : ''
}

/** What lies on the shelf for this choice. In the mixed one the stickers are one sheet, and what she thinks of herself is one page. */
export function onShelf(pages: readonly Page[], shelf: Shelf): Page[] {
  if (shelf !== 'all') return pages.filter((page) => page.kind === shelf)
  const out: Page[] = []
  const stickers = pages.flatMap((page) => (page.paper === 'sticker' ? [page.sticker] : []))
  const traits = pages.filter((page): page is PageOf<'trait'> => page.paper === 'trait')
  for (const page of pages) {
    if (page.kind === 'memes') {
      if (page.paper === 'sticker' && page.sticker === stickers[0]) out.push({ paper: 'sheet', id: 'sheet', kind: 'memes', at: page.at, when: '', noted: '', title: '表情', stickers })
    } else if (page.kind === 'traits') {
      if (page === traits[0]) out.push({ paper: 'self', id: 'self', kind: 'traits', at: page.at, when: '她眼里的自己', noted: '她眼里的自己', title: page.title, text: page.title })
    } else out.push(page)
  }
  return out
}

/** How many there are of each. */
export function countOf(pages: readonly Page[], shelf: Shelf): number {
  return shelf === 'all' ? pages.length : pages.filter((page) => page.kind === shelf).length
}
