/**
 * Who she talks with: the people and groups the owner set up on her page, and who each one is on
 * each platform. Core knows them by these ids alone (`person:<id>`, `group:<id>`); the owner is
 * always `person:person_a`, whom everything unattributed in her mind belongs to.
 */
import type { Inbound } from '../channels/transport.js'

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes)
  globalThis.crypto.getRandomValues(buf)
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('')
}

export const OWNER = 'person:person_a'
export const MAX_OWNERS = 3
export const DEFAULT_OWNER_NAME = '用户'
export type PersonRole = 'owner' | 'contact'

export interface Person {
  id: string
  name: string
  /** Role in Kin's life: `'owner'` (primary `person:person_a` + up to 2 co-owners) or `'contact'`. */
  role?: PersonRole
  /** Whether she may reach out to them on her own. */
  proactive: boolean
  /** Their user id on each platform, e.g. `{ wechat: 'wxid_…', feishu: 'ou_…' }`. */
  accounts: Record<string, string>
  /** Optional short nicknames or titles (max 8, each <= 16 chars). */
  nicknames?: string[]
  /** Optional context-specific ways to refer to this person when speaking with another person/group (`{ [listenerId]: label }`). */
  calledAs?: Record<string, string>
}

export interface CallnameMutation {
  person: string
  action: 'add_nickname' | 'remove_nickname' | 'set_called_as' | 'clear_called_as'
  value?: string
  in_front_of?: string
}

const MAX_NICKNAMES = 8
const MAX_NICKNAME_CHARS = 16
const MAX_CALLED_AS_CHARS = 24
const MAX_CALLNAMES_ROSTER_CHARS = 300

export interface Group {
  id: string
  name: string
  /** The group's chat on each platform. */
  chats: Record<string, string>
  /** Whether she may chime in without being @-mentioned; otherwise she only answers an @. */
  chime: boolean
}

export interface People {
  people: Person[]
  groups: Group[]
}

export const EMPTY: People = { people: [{ id: OWNER, name: '', role: 'owner', proactive: true, accounts: {} }], groups: [] }

/** Whether a person entry or id is one of Kin's configured owners (primary `person:person_a` or co-owner). */
export function isOwner(entryOrId: Person | Group | string | undefined, directory?: People): boolean {
  if (!entryOrId) return false
  if (typeof entryOrId === 'string') {
    if (entryOrId === OWNER) return true
    return Boolean(directory?.people.some((p) => p.id === entryOrId && p.role === 'owner'))
  }
  if ('chats' in entryOrId) return false
  return entryOrId.id === OWNER || entryOrId.role === 'owner'
}

/** Configured owners in canonical order: primary host owner (`person:person_a`) first, then co-owners (max 3 total). */
export function ownersOf(directory: People): Person[] {
  const primary = directory.people.find((p) => p.id === OWNER)
  const rest = directory.people.filter((p) => p.id !== OWNER && p.role === 'owner')
  const out = [...(primary ? [primary] : []), ...rest]
  return out.slice(0, MAX_OWNERS)
}

/** Configured owner person IDs (1..3), always starting with primary `person:person_a`. */
export function ownerIdsOf(directory: People): string[] {
  const ids = ownersOf(directory).map((p) => p.id)
  return ids.includes(OWNER) ? ids : [OWNER, ...ids].slice(0, MAX_OWNERS)
}

/** Configured regular contacts (everyone in `directory.people` who is not an owner). */
export function contactsOf(directory: People): Person[] {
  return directory.people.filter((p) => !isOwner(p))
}

/** What an arrival is: whose conversation it belongs to and who said it. Unknown chats and strangers are not hers. */
export function placeOf(directory: People, message: Inbound): { recipient: Person | Group; speaker?: Person } | undefined {
  const speaker = directory.people.find((person) => person.accounts[message.transport] === message.sender)
  if (message.kind === 'group') {
    const group = directory.groups.find((entry) => entry.chats[message.transport] === message.chat)
    return group && { recipient: group, speaker }
  }
  return speaker && { recipient: speaker, speaker }
}

/** How she calls someone in her notes to herself. */
export const nameOf = (entry: Person | Group | undefined) => entry?.name.trim() || (entry?.id === OWNER ? DEFAULT_OWNER_NAME : '对方')

export const isGroup = (id: string) => id.startsWith('group:')

/** How she calls whoever an id names in her memories (Core's speaker and recipient). */
export function callOf(directory: People, id: string): string {
  const entry = [...directory.people, ...directory.groups].find((e) => e.id === id)
  if (entry) return nameOf(entry)
  if (id === OWNER) return DEFAULT_OWNER_NAME
  return isGroup(id) ? '一个群' : '有人'
}

/** Primary host owner's (`person:person_a`) configured name, or neutral `用户` when unset. */
export function primaryOwnerNameOf(directory: People): string {
  return callOf(directory, OWNER)
}

/** Display phrase joining all configured owners (e.g. `林星、周扬`, `林星`, or `用户`). */
export function ownersPhraseOf(directory: People, sep = '、'): string {
  const names = ownersOf(directory).map((p) => nameOf(p)).filter(Boolean)
  const unique = [...new Set(names)]
  return unique.length ? unique.join(sep) : DEFAULT_OWNER_NAME
}

/** Live primary owner name from a Host/Kin-like object, falling back to `用户`. */
export function ownerOf(source?: { ownerName?: () => string; ctx?: { get?: (k: any) => any }; nameOf?: (id: string) => string } | null): string {
  const direct = source?.ownerName?.()?.trim()
  if (direct) return direct
  const fromKin = source?.ctx?.get?.('kin')?.nameOf?.(OWNER)?.trim() ?? source?.nameOf?.(OWNER)?.trim()
  return fromKin || DEFAULT_OWNER_NAME
}

/** Live all-owners phrase from a Host/Kin-like object (e.g. `林星、周扬`), falling back to primary owner / `用户`. */
export function ownersLabelOf(source?: { ownersLabel?: () => string; ownerName?: () => string; ctx?: { get?: (k: any) => any }; nameOf?: (id: string) => string } | null): string {
  const direct = source?.ownersLabel?.()?.trim()
  if (direct) return direct
  const fromKin = source?.ctx?.get?.('kin')?.ownersLabel?.()?.trim()
  if (fromKin) return fromKin
  return ownerOf(source)
}

/** Configured canonical names for every named person and group (`person:*` / `group:*`), capped at 128 with owners first. */
export function peopleNamesOf(directory: People): Record<string, string> {
  const out: Record<string, string> = {}
  const ownerSet = new Set(ownerIdsOf(directory))
  const ordered = [
    ...directory.people.filter((p) => ownerSet.has(p.id)),
    ...directory.people.filter((p) => !ownerSet.has(p.id)),
    ...directory.groups,
  ]
  for (const entry of ordered) {
    if (Object.keys(out).length >= 128) break
    const clean = entry.name.trim()
    if (!clean || clean.length > 40) continue
    if (entry.id.startsWith('person:') || entry.id.startsWith('group:')) out[entry.id] = clean
  }
  return out
}

/** Owner's primary name + nicknames (max 8), synced into Core `recall_owner_aliases`. */
export function ownerAliasesOf(directory: People): string[] {
  const owner = directory.people.find((p) => p.id === OWNER)
  const primary = owner?.name.trim()
  const raw = [...(primary ? [primary] : []), ...(owner?.nicknames ?? [])]
  const out: string[] = []
  for (const item of raw) {
    const clean = String(item ?? '').trim()
    if (!clean || clean.length > 40 || out.includes(clean)) continue
    out.push(clean)
    if (out.length >= 8) break
  }
  return out
}

/** Per-person canonical name + nicknames + calledAs labels (>=2 chars), capped at 128 with owners first. */
export function peopleAliasesOf(directory: People): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  const ownerSet = new Set(ownerIdsOf(directory))
  const ordered = [
    ...directory.people.filter((p) => ownerSet.has(p.id)),
    ...directory.people.filter((p) => !ownerSet.has(p.id)),
  ]
  for (const person of ordered) {
    if (Object.keys(out).length >= 128) break
    if (!person.id.startsWith('person:')) continue
    const primary = person.name.trim()
    const raw = [...(primary ? [primary] : []), ...(person.nicknames ?? []), ...Object.values(person.calledAs ?? {})]
    const list: string[] = []
    for (const item of raw) {
      const clean = String(item ?? '').trim()
      if (clean.length < 2 || clean.length > 40 || list.includes(clean)) continue
      list.push(clean)
      if (list.length >= 16) break
    }
    if (list.length) out[person.id] = list
  }
  return out
}

function normalizeNicknames(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim().slice(0, MAX_NICKNAME_CHARS)
    if (!clean || out.includes(clean)) continue
    out.push(clean)
    if (out.length >= MAX_NICKNAMES) break
  }
  return out.length ? out : undefined
}

function normalizeCalledAs(raw: unknown, validIds?: ReadonlySet<string>): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [listenerId, label] of Object.entries(raw as Record<string, unknown>)) {
    const key = listenerId.trim()
    if (!/^(?:person|group):[A-Za-z0-9_-]{1,40}$/.test(key)) continue
    if (validIds && !validIds.has(key)) continue
    if (typeof label !== 'string') continue
    const clean = label.trim().slice(0, MAX_CALLED_AS_CHARS)
    if (!clean) continue
    out[key] = clean
  }
  return Object.keys(out).length ? out : undefined
}

/** Resolve a person or group by id, canonical name, or nickname. */
function resolveEntry(directory: People, query: string): Person | Group | undefined {
  const q = query.trim()
  if (!q) return undefined
  const all: (Person | Group)[] = [...directory.people, ...directory.groups]
  return all.find((e) => e.id === q)
    ?? all.find((e) => nameOf(e) === q)
    ?? directory.people.find((p) => p.nicknames?.includes(q))
}

/** Apply a compact nickname / context-address edit and return the revised directory plus a 1-line summary. */
export function mutateCallnames(directory: People, input: CallnameMutation): { people: People; summary: string } {
  const target = resolveEntry(directory, input.person)
  if (!target || isGroup(target.id)) throw new Error(`找不到联系人「${input.person}」`)
  const person = target as Person
  const targetLabel = nameOf(person)
  const clone: People = {
    people: directory.people.map((p) => ({
      ...p,
      accounts: { ...p.accounts },
      ...(p.nicknames ? { nicknames: [...p.nicknames] } : {}),
      ...(p.calledAs ? { calledAs: { ...p.calledAs } } : {}),
    })),
    groups: directory.groups.map((g) => ({ ...g, chats: { ...g.chats } })),
  }
  const editable = clone.people.find((p) => p.id === person.id)!
  const val = String(input.value ?? '').trim()

  if (input.action === 'add_nickname') {
    if (!val) throw new Error('外号/称号不能为空')
    const clean = val.slice(0, MAX_NICKNAME_CHARS)
    const list = [...(editable.nicknames ?? [])]
    if (!list.includes(clean)) {
      if (list.length >= MAX_NICKNAMES) throw new Error(`${targetLabel}的外号已满 ${MAX_NICKNAMES} 个，先删一个再加`)
      list.push(clean)
    }
    editable.nicknames = list
    return { people: revise(clone), summary: `已给${targetLabel}记下外号/称号「${clean}」` }
  }
  if (input.action === 'remove_nickname') {
    if (!val) throw new Error('请填要删掉的外号/称号')
    const list = (editable.nicknames ?? []).filter((n) => n !== val)
    if (list.length) editable.nicknames = list
    else delete editable.nicknames
    return { people: revise(clone), summary: `已从${targetLabel}的外号里移除「${val}」` }
  }
  const listener = resolveEntry(clone, String(input.in_front_of ?? ''))
  if (!listener) throw new Error(`找不到对话对象「${input.in_front_of ?? ''}」`)
  if (listener.id === editable.id) throw new Error('不能把对话对象设成自己')
  const listenerLabel = nameOf(listener)
  if (input.action === 'set_called_as') {
    if (!val) throw new Error('称呼不能为空')
    const clean = val.slice(0, MAX_CALLED_AS_CHARS)
    editable.calledAs = { ...(editable.calledAs ?? {}), [listener.id]: clean }
    return { people: revise(clone), summary: `已记住：在${listenerLabel}面前提起${targetLabel}时叫「${clean}」` }
  }
  if (editable.calledAs) {
    delete editable.calledAs[listener.id]
    if (!Object.keys(editable.calledAs).length) delete editable.calledAs
  }
  return { people: revise(clone), summary: `已清除在${listenerLabel}面前提起${targetLabel}的特定称呼` }
}

/** Who she knows, in her persona: every model of hers then reads the ids her memories carry as people. */
export function rosterOf(directory: People): string {
  let callnameBudget = MAX_CALLNAMES_ROSTER_CHARS
  const formatExtras = (person: Person): string => {
    const parts: string[] = []
    if (person.nicknames?.length) {
      parts.push(`外号/称号：${person.nicknames.join('、')}`)
    }
    if (person.calledAs && Object.keys(person.calledAs).length) {
      const ctxList = Object.entries(person.calledAs)
        .filter(([lid]) => lid !== person.id)
        .map(([lid, label]) => `在${callOf(directory, lid)}面前叫「${label}」`)
      if (ctxList.length) parts.push(ctxList.join('，'))
    }
    if (!parts.length || callnameBudget <= 0) return ''
    let suffix = '｜' + parts.join('｜')
    if (suffix.length > callnameBudget) {
      suffix = callnameBudget > 4 ? suffix.slice(0, callnameBudget - 1) + '…' : ''
    }
    callnameBudget = Math.max(0, callnameBudget - suffix.length)
    return suffix
  }
  const owners = ownersOf(directory)
  const multiOwner = owners.length > 1
  const roleTag = (person: Person): string => {
    if (person.id === OWNER) return multiOwner ? '（主要绑定/共同主人）' : ''
    if (person.role === 'owner') return '（共同主人）'
    return ''
  }
  const orderedPeople = [...owners, ...contactsOf(directory)]
  const lines = [
    ...orderedPeople.map((person) => `${person.id}：${nameOf(person)}${roleTag(person)}${formatExtras(person)}`),
    ...directory.groups.map((group) => `${group.id}：${nameOf(group)}（群）`),
  ]
  return '你认识的人（记忆里用这些编号记是谁说的、在和谁的对话里说的；agent:kin 是你自己）：\n' + lines.join('\n')
}

/** The owner's edit of the directory, kept as given where it is well formed: ids are made here, once. */
export function revise(next: Partial<People>): People {
  const accounts = (value: unknown) => Object.fromEntries(Object.entries(value && typeof value === 'object' ? value : {})
    .flatMap(([platform, id]) => (typeof id === 'string' && id.trim() ? [[platform, id.trim()]] : [])))
  const idOf = (kind: 'person' | 'group', id: unknown) => (typeof id === 'string' && new RegExp(`^${kind}:[A-Za-z0-9_-]{1,40}$`).test(id)
    ? id : `${kind}:${randomHex(5)}`)
  const rawPeople = (next.people ?? []).map((person) => {
    const id = idOf('person', person.id)
    const role: PersonRole = id === OWNER ? 'owner' : (person.role === 'owner' ? 'owner' : 'contact')
    return {
      id,
      name: String(person.name ?? '').trim(),
      role,
      proactive: person.proactive === true,
      accounts: accounts(person.accounts),
      rawNicknames: person.nicknames,
      rawCalledAs: person.calledAs,
    }
  })
  if (!rawPeople.some((person) => person.id === OWNER)) {
    rawPeople.unshift({ ...EMPTY.people[0]!, role: 'owner', rawNicknames: undefined, rawCalledAs: undefined })
  }
  const ownerCount = rawPeople.filter((person) => person.id === OWNER || person.role === 'owner').length
  if (ownerCount > MAX_OWNERS) {
    throw new Error(`主人最多只能设置 ${MAX_OWNERS} 位`)
  }
  const groups: Group[] = (next.groups ?? []).map((group) => ({
    id: idOf('group', group.id), name: String(group.name ?? '').trim(), chats: accounts(group.chats), chime: group.chime === true,
  }))
  const validIds = new Set([...rawPeople.map((p) => p.id), ...groups.map((g) => g.id)])
  const people: Person[] = rawPeople.map(({ rawNicknames, rawCalledAs, role, ...base }) => {
    const nicknames = normalizeNicknames(rawNicknames)
    const calledAs = normalizeCalledAs(rawCalledAs, validIds)
    if (calledAs) delete calledAs[base.id]
    return {
      ...base,
      ...(role === 'owner' ? { role: 'owner' as const } : {}),
      ...(nicknames ? { nicknames } : {}),
      ...(calledAs && Object.keys(calledAs).length ? { calledAs } : {}),
    }
  })
  for (const person of people) {
    if (person.id !== OWNER && !person.name) throw new Error(person.role === 'owner' ? '主人名字不能为空' : '联系人名字不能为空')
  }
  for (const group of groups) {
    if (!group.name) throw new Error('群名不能为空')
  }
  const seenIds = new Set<string>()
  const seenNames = new Set<string>()
  for (const entry of [...people, ...groups]) {
    if (seenIds.has(entry.id)) throw new Error(`重复的联系人编号：${entry.id}`)
    seenIds.add(entry.id)
    const label = nameOf(entry)
    if (seenNames.has(label)) throw new Error(`名字重复了：${label}`)
    seenNames.add(label)
  }
  // One platform account is one person, one chat one group: an arrival must never be two of them.
  for (const [what, entries] of [['账号', people.map((p) => p.accounts)], ['群', groups.map((g) => g.chats)]] as const) {
    const seen = new Set<string>()
    for (const [platform, id] of entries.flatMap((entry) => Object.entries(entry))) {
      if (seen.has(platform + ':' + id)) throw new Error(`同一个${what}填在了两个地方：${id}`)
      seen.add(platform + ':' + id)
    }
  }
  return { people, groups }
}
