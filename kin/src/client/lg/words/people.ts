import { asWritten } from './guard.js'
import { known, WORDS } from './tables.js'
import { sayDay, sayHour, sayIn, sayWhen, type At, type Zone } from './time.js'

const YOU = new Set(['person:person_a', 'owner', 'you'])
type ById = Readonly<Record<string, { name?: string }>>
type Listed = readonly { id?: string; name?: string }[]
const isListed = (people: ById | Listed): people is Listed => Array.isArray(people)
/** Maya, 你, 她自己: who somebody is, from the names that came along. A stranger without a name is 对方. */
export function personName(id: string | null | undefined, people?: ById | Listed | null): string {
  if (id === 'own') return '她自己'
  if (id && YOU.has(id)) return '你'
  const found = !people || !id ? undefined : isListed(people) ? people.find((one) => one.id === id) : people[id]
  return found?.name?.trim() || '对方'
}

interface Contact {
  rules?: { enabled?: boolean; maxPerDay?: number; timeZone?: string } | null
  status?: Readonly<Record<string, { state?: string; reason?: string; error?: string }>>
  activity?: Readonly<Record<string, { reached?: readonly string[]; quietUntil?: string }>>
  people?: Readonly<Record<string, { name?: string; group?: boolean }>>
}

/** How often she may still be the first to speak today, or null when nobody counted. */
export function reachesLeft(contact: Contact, id: string, now?: At): number | null {
  const said = /还(?:可以|能).*?(\d+)\s*次/.exec(contact.status?.[id]?.reason ?? '')
  if (said) return Number(said[1])
  const most = contact.rules?.maxPerDay
  if (most == null) return null
  const zone = { tz: contact.rules?.timeZone }
  return Math.max(0, most - (contact.activity?.[id]?.reached ?? []).filter((at) => sayDay(at, now, zone) === '今天').length)
}

/** 可以主动联系，今日剩余 2 次。 or why she does not: 当前为免打扰时段。 */
export function reachSays(contact: Contact | null | undefined, id: string, now?: At): string {
  if (!contact) return ''
  if (contact.rules?.enabled === false) return '当前未开启主动联系。'
  const status = contact.status?.[id], reason = known(status?.reason, WORDS.reach)
  const until = sayWhen(contact.activity?.[id]?.quietUntil, now, { tz: contact.rules?.timeZone })
  if (status?.reason === 'asked-to-wait' && until) return `已约定 ${until} 之后再联系。`
  if (contact.people?.[id]?.group) return reason && status?.reason !== 'proactive-off' ? `${reason}。` : '仅在被提及时回复。'
  if (reason) return `${reason}。`
  if (status?.state === 'failed') return '上次联系失败，稍后重试。'
  const left = reachesLeft(contact, id, now)
  return left === null ? '可以主动联系。' : left ? `可以主动联系，今日剩余 ${left} 次。` : '今日主动次数已达上限。'
}

/** 23:00 到 08:00 */
export function quietSays(rules: { quietStart?: number; quietEnd?: number } | null | undefined): string {
  const from = sayHour(rules?.quietStart), to = sayHour(rules?.quietEnd)
  return from && to && from !== to ? `${from} 至 ${to}` : ''
}

interface Sending {
  state?: string; withdrawn?: boolean; notBefore?: string; checkAt?: string; partCount?: number; sent?: readonly { state?: string }[]
}
/** 已送达, 待发送，明天 08:00 之后, 送达状态未知: what became of something she sent. */
export function deliverySays(delivery: Sending, now?: At, zone?: Zone): string {
  const parts = delivery.sent ?? []
  if (delivery.withdrawn) return WORDS.delivery.withdrawn
  if (parts.length && parts.length === (delivery.partCount ?? parts.length) && parts.every((part) => part.state === 'accepted')) return WORDS.delivery.accepted
  if (delivery.state !== 'cancelled' && parts.some((part) => part.state === 'unknown')) return WORDS.delivery.unknown
  const word = known(delivery.state, WORDS.delivery) ?? ''
  if (delivery.state === 'pending') {
    const after = sayWhen(delivery.notBefore, now, zone)
    return after ? `${word}，${after} 之后` : word
  }
  const check = delivery.state === 'needs-review' || delivery.state === 'unknown' ? sayIn(delivery.checkAt, now, zone) : ''
  return check ? `${word}，${check}复查` : word
}

/** 建议修改为「…」, 建议移除此条: what she would like to change in what she knows of somebody. */
export function suggestionSays(suggestion: { action?: string; suggestedText?: string } | null | undefined): string {
  if (!suggestion) return ''
  if (suggestion.action === 'retire') return '建议移除此条'
  const text = asWritten(suggestion.suggestedText)
  return text && `建议修改为「${text}」`
}
