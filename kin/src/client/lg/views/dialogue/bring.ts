/* What can be brought along: a page, a task, a sentence from somewhere else, something she said. It goes with the message as its first line,
   quoted, so that she can read what is meant; on the page that line is a small plate and never a quotation mark. */
import { useEffect, useMemo, useState } from 'react'
import { useApi } from '../../../api.js'
import type { CreationItem, Diary, Dreams, ElsewhereTurn, WorkSummary } from '../../../api.js'
import { tasksOf } from '../../shell/places.js'
import type { IconName } from '../../ui/icons.js'
import type { MenuEntry } from '../../ui/Menu.js'
import { asWritten, beside, sayDay, sayWhen, taskName, taskSays } from '../../words.js'
import { channelName } from './turns.js'

export interface Along {
  /** The line she reads. */
  readonly line: string
  /** What the plate says: where it is from, and what it is. */
  readonly kind: string
  readonly label: string
  readonly icon: IconName
  /** If nothing is added to it. */
  readonly alone: string
  /** Something she said, to be found again on the page. */
  readonly key?: string | undefined
}

const LONG = 90
/** Shortened where one would draw breath; only a sentence without a pause is broken off. */
export const clip = (text: string, most = LONG): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= most) return flat
  const start = flat.slice(0, most)
  const pause = Math.max(...Array.from(start.matchAll(/[，。；：！？!?;]/g), ({ index }) => index))
  return pause > most * 0.35 ? start.slice(0, pause) : start.slice(0, -1).trimEnd() + '…'
}

const KINDS: readonly (readonly [RegExp, string, IconName])[] = [
  [/^日历册里的/, '日历册里的', 'almanac'],
  [/^工作室里的/, '工作室里的', 'studio'],
  [/^你说的/, '回复', 'reply'],
  [/^(?:微信|飞书|群里|别处)/, '别处说过的', 'plane'],
]
const within = (line: string): string => /「(.+)」/s.exec(line)?.[1] ?? line
function plateOf(line: string): Pick<Along, 'kind' | 'label' | 'icon'> {
  const known = KINDS.find(([start]) => start.test(line))
  return { kind: known?.[1] ?? '想聊的', icon: known?.[2] ?? 'presence', label: within(line) }
}
const alongOf = (line: string, alone = '说说这个'): Along => ({ line, alone, ...plateOf(line) })

const aPage = (title: string): Along => alongOf(`日历册里的「${clip(title)}」`)
const aTask = (title: string): Along => alongOf(`工作室里的「${clip(title)}」`, '这件事怎么样了')
export const anAnswer = (words: string, key: string): Along => ({ ...alongOf(`你说的「${clip(words)}」`, '再多说一点'), key })
export const aSentence = (turn: ElsewhereTurn, words: string): Along => {
  const place = channelName(turn.channel)
  const where = /^[A-Z]/.test(place) ? `${place} 上` : place
  return alongOf(`${where}${turn.role === 'assistant' ? '你说的' : '有人说的'}「${clip(words)}」`)
}
/** Another page hands something over in a sentence of its own. Sent as it is, that sentence is the message. */
export function handedOver(seed: string): Along {
  const line = seed.trim()
  const about = line.replace(/[，,]?\s*(?:我?想和你聊聊(?:这个)?|聊聊(?:这个)?)[。.]?$/, '').replace(/[。.]$/, '')
  return { line: about || line, alone: line, kind: '想聊的', icon: 'presence', label: within(line) }
}

/** What is sent: the quoted line, and the words under it. Without words it is the sentence that belongs to the thing. */
export function together(along: Along | null, words: string): string {
  if (!along) return words
  if (!words) return along.alone.includes(along.label) ? along.alone : `> ${along.line}\n\n${along.alone}`
  return `> ${along.line}\n\n${words}`
}
export interface Carried extends Pick<Along, 'kind' | 'label' | 'icon'> { readonly words: string }
export function apart(text: string): Carried | null {
  const found = /^> ([^\n]+)\n\s*\n([\s\S]+)$/.exec(text)
  return found?.[1] && found[2] ? { ...plateOf(found[1]), words: found[2].trim() } : null
}

/* The lists in the menu of the field */

const FEW = 7
/** The lists are read once the page has settled, so that the menu is whole before a conversation is opened, and again with each opening. */
const SETTLED = 2500, OFTEN = 5 * 60_000
export interface Shelf { readonly pages: readonly MenuEntry[]; readonly tasks: readonly MenuEntry[] }

export function useShelf(isOpen: boolean, bring: (along: Along) => void, work?: WorkSummary): Shelf {
  const [settled, setSettled] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(true), SETTLED)
    return () => clearTimeout(timer)
  }, [])
  const from = (route: string): string | undefined => (isOpen || settled ? route : undefined), often = isOpen ? OFTEN : undefined
  const made = useApi<{ creations: CreationItem[] }>(from('api/kin/creations'), often)
  const diary = useApi<Diary>(from('api/kin/diary'), often)
  const dreams = useApi<Dreams>(from('api/kin/dreams'), often)
  return useMemo(() => {
    const pages = [
      ...(made.data?.creations ?? []).map(({ title, finished_at }) => ({ title, at: finished_at, icon: 'wander' as const })),
      ...(diary.data?.entries ?? []).map(({ topic, text, at }) => ({ title: topic || clip(text, 18), at, icon: 'diary' as const })),
      ...(dreams.data?.dreams ?? []).map(({ text, at }) => ({ title: clip(text, 18), at, icon: 'moon' as const })),
    ].filter((page) => asWritten(page.title)).sort((a, b) => Date.parse(b.at ?? '') - Date.parse(a.at ?? ''))
    return {
      pages: pages.slice(0, FEW).map(({ title, at, icon }) => ({ label: asWritten(title), icon, end: sayDay(at), run: () => bring(aPage(asWritten(title))) })),
      tasks: tasksOf(work).slice(0, FEW).flatMap(({ id }) => {
        const task = work?.work.find((one) => one.id === id)
        return task ? [{ label: taskName(task), hint: taskSays(task), run: () => bring(aTask(taskName(task))) }] : []
      }),
    }
  }, [made.data, diary.data, dreams.data, work, bring])
}

export function sentences(turns: readonly ElsewhereTurn[], resolve: (text: string) => string, bring: (along: Along) => void): readonly MenuEntry[] {
  return turns.slice(0, FEW).map((turn) => {
    const words = resolve(turn.text)
    return { label: clip(words, 60), icon: 'plane', hint: `${beside(channelName(turn.channel), turn.role === 'assistant' ? '她说的' : '对方说的')}，${sayWhen(turn.at)}`, run: () => bring(aSentence(turn, words)) }
  })
}
