/* Who she knows. The other side keeps it as one list and takes it as a whole, so changes go there one after the other,
   and each of them touches only what it is about, whatever has changed in between. */
import { useCallback } from 'react'
import { createStore } from '../../../store.js'
import { asWritten, inARow, known, WORDS } from '../../../words.js'
import { ApiError, getPeople, invalidateApi, savePeople } from '../../lg-fetch.js'
import type { PeopleData, PeopleInput, Stranger } from '../../lg-fetch.js'
import { useLive } from '../memory/useLive.js'
import type { Live } from '../memory/useLive.js'

type Person = PeopleData['people'][number]
type Group = PeopleData['groups'][number]
export type Someone = Person | Group
export type Edit = (now: PeopleInput) => PeopleInput

export const YOU = 'person:person_a'
/** Besides you, at most two may decide with you. */
export const MOST_OWNERS = 3
/** Where somebody can be reached: the name of the place, and the field the list keeps it in. */
export const PLACES = [{ key: 'wechat', name: '微信' }, { key: 'feishu', name: '飞书' }] as const

export const isGroup = (one: Someone): one is Group => 'chats' in one
export const isYou = (one: Someone): boolean => one.id === YOU
export const isOwner = (one: Someone): boolean => isYou(one) || (!isGroup(one) && one.role === 'owner')
export const accountsOf = (one: Someone): Record<string, string> => (isGroup(one) ? one.chats : one.accounts)
/** 微信和飞书: where one finds them. */
export const placesOf = (one: Someone): string => inARow(Object.entries(accountsOf(one)).filter(([, account]) => account).map(([key]) => known(key, WORDS.transport) ?? ''))
/** Their name. Somebody without one is 这个人 in a sentence. */
export const nameOf = (one: Someone): string => asWritten(one.name) || (isGroup(one) ? '这个群' : '这个人')
export const strangerKey = (one: Stranger): string => `${one.transport}:${one.chat}:${one.sender}`

/** Who is looked at: an id, 'manners', 'meet', or 'meet ' and the key of a stranger. `inside` counts on a phone only. */
export const peopleRoom = createStore<{ readonly at: string; readonly inside: boolean }>({ at: YOU, inside: false })
export const goTo = (at: string): void => peopleRoom.setState({ at, inside: true })

/** Everybody here has an id. The other side gives one to those who are new; should it have left one out, a stand-in goes along until it does. */
function withIds<T extends { readonly id?: string | undefined; readonly name: string }>(kind: 'person' | 'group', list: readonly T[]): (T & { readonly id: string })[] {
  const taken = new Set(list.map((one) => one.id))
  return list.map((one) => {
    if (one.id) return { ...one, id: one.id }
    let id = `${kind}:${one.name}`
    for (let more = 2; taken.has(id); more++) id = `${kind}:${one.name} ${more}`
    taken.add(id)
    return { ...one, id }
  })
}
const whole = <T extends PeopleInput>(book: T) => ({ ...book, people: withIds('person', book.people), groups: withIds('group', book.groups) })

let truth: PeopleInput | undefined
let line: Promise<unknown> = Promise.resolve()
let sent = 0

async function read(): Promise<PeopleData> {
  const before = sent
  const data = whole(await getPeople())
  if (before === sent) truth = { people: data.people, groups: data.groups, configVersion: data.configVersion }
  return data
}

function send(edit: Edit): Promise<PeopleInput> {
  sent++
  const mine = line.then(async () => {
    if (!truth) await read()
    if (!truth) throw new Error('')
    try {
      const { people, groups, configVersion } = whole(await savePeople({ ...edit(truth), configVersion: truth.configVersion }))
      truth = { people, groups, configVersion }
    } catch (error) {
      if ((error as { status?: number }).status === 409) {
        truth = undefined
        throw new ApiError('名单刚有变化，请刷新后再保存', 409)
      }
      throw error
    }
    for (const part of ['people', 'contact', 'calendar', 'impressions', 'world/summary']) invalidateApi(`api/kin/${part}`)
    return truth
  })
  line = mine.catch(() => undefined)
  return mine
}

export interface Book extends Pick<Live<PeopleData>, 'data' | 'error' | 'reload'> {
  /** Shown at once, then written down. The answer has the ids of those who are new. */
  readonly change: (edit: Edit) => Promise<PeopleInput>
}

export function useBook(): Book {
  const { data, error, reload, write } = useLive('people', read, 60_000)
  const change = useCallback((edit: Edit) => write((now) => ({ ...now, ...whole(edit(now)) }), () => send(edit)), [write])
  return { data, error, reload, change }
}

/** The change of one person or group, as a change of the whole list. */
export const changing = (id: string, fields: Partial<Person> | Partial<Group>): Edit => (now) => ({
  people: now.people.map((one) => (one.id === id ? { ...one, ...fields as Partial<Person> } : one)),
  groups: now.groups.map((one) => (one.id === id ? { ...one, ...fields as Partial<Group> } : one)),
})
