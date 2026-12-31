/* What this page says about a memory, a story or a chat, put together from the shared words. */
import { asWritten, beside, known, plainly, sayDay, sayWhen, WORDS } from '../../../words.js'
import type { At } from '../../../words.js'
import type { RecalledMemory } from '../../lg-fetch.js'

const HER_OWN: ReadonlySet<string> = new Set(['imagined', 'internal_thought'])

/** What you told her yourself needs no word about where it comes from. */
const FROM_YOU = /^你(?:私下)?跟她说的?$/

/** 昨天，温室自动化小组: the day, and where it was said if not simply by you. */
export function whence(memory: Pick<RecalledMemory, 'at' | 'who' | 'basis'>, show: (text: string) => string): string {
  const own = memory.basis && HER_OWN.has(memory.basis)
  const said = own ? '' : asWritten(show(memory.who ?? ''))
  if (FROM_YOU.test(said)) return sayDay(memory.at)
  return [sayDay(memory.at), said ? said.replace(/说$/, '说的') : known(memory.basis, WORDS.basis)].filter(Boolean).join('，')
}

/** 昨天到今天, or only the one day. */
export function spanOf(from: At, until: At): string {
  const first = sayDay(from), last = sayDay(until)
  return !first || !last || first === last ? last || first : `${first}到${last}`
}

/** 今天 10:50，她在微信里说. */
export function saidWhere(at: At, channel: string, hers: boolean): string {
  const place = known(channel, WORDS.transport)
  const where = !place ? '在别处' : place === '群里' ? '在群里' : beside('在', place, '里')
  return [sayWhen(at), beside(hers ? '她' : '对方', where, '说')].filter(Boolean).join('，')
}

/** 4.5°C is a fact somebody agreed on. The shared words round such numbers, as they should for readings; here they stay. */
const POINT = '\u2024'
/** What a program wrote down, for a person: files by what they are, no codes. */
export const plain = (text: string | null | undefined, show: (text: string) => string = String): string =>
  plainly(show(text ?? '').replace(/(\d)\.(?=\d)/g, `$1${POINT}`)).replaceAll(POINT, '.')

/** The first words of something, to begin a talk about it. */
export function aboutThis(text: string): string {
  const short = text.length > 40 ? `${text.slice(0, 38)}…` : text
  return `说说这件事：「${short.replace(/[。，；]$/, '')}」`
}
