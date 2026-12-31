/* 资料: what somebody is called, where they are, what they may decide. Nothing is written down before one says so on the bar below. */
import { useState } from 'react'
import type { ReactNode } from 'react'
import { draftStore, stageDraft, useStore } from '../../../store.js'
import { Area, GlassButton, Input, Segmented } from '../../../ui/Controls.js'
import { useMenu } from '../../../ui/Menu.js'
import { Fold } from '../../../ui/Quiet.js'
import { beside, WORDS } from '../../../words.js'
import { accountsOf, changing, isGroup, isOwner, isYou, MOST_OWNERS, nameOf, PLACES } from './book.js'
import type { Book, Edit, Someone } from './book.js'

const MOST_NAMES = 8, LONGEST_NAME = 16
const namesFrom = (text: string): string[] => [...new Set(text.split(/[、,，\s]+/).filter(Boolean))]

/** The value one sees: the draft, or what is written down. Setting it puts it on the bar. */
function useDraft(key: string, saved: string, stage: { readonly label: string; readonly say?: (value: string) => string | undefined; readonly keep: (value: string) => Promise<unknown> }): readonly [string, (value: string) => void] {
  const draft = useStore(draftStore, (state) => state[key])
  const set = (value: string): void => stageDraft({
    key, page: 'almanac', label: stage.label, before: saved, after: value,
    say: stage.say && ((now) => stage.say?.(String(now))),
    onCommit: (entry) => stage.keep(String(entry.after)),
  })
  return [draft ? String(draft.after) : saved, set]
}

function Row({ name, hint, children }: { readonly name: string; readonly hint?: string | undefined; readonly children: ReactNode }) {
  return <div className="person-line"><span>{name}{hint ? <small>{hint}</small> : null}</span><div>{children}</div></div>
}

interface DetailsProps {
  readonly one: Someone
  readonly everyone: readonly Someone[]
  readonly book: Book
  readonly open: boolean
  readonly onToggle: (open: boolean) => void
}

export function Details({ one, everyone, book, open, onToggle }: DetailsProps) {
  return (
    <Fold label="资料" open={open} onToggle={onToggle} className="person-details">
      <Names one={one} book={book} />
      {isYou(one) || isGroup(one) ? null : <Relation one={one} full={everyone.filter(isOwner).length >= MOST_OWNERS} book={book} />}
      {PLACES.map((place) => <Account key={place.key} one={one} place={place} book={book} />)}
      {isGroup(one) ? null : <Before one={one} everyone={everyone} book={book} />}
      <Remark one={one} />
    </Fold>
  )
}

const keyOf = (one: Someone, field: string): string => `people:${one.id}:${field}`

function Names({ one, book }: { readonly one: Someone; readonly book: Book }) {
  const who = nameOf(one)
  const [name, setName] = useDraft(keyOf(one, 'name'), one.name, { label: beside(who, '的名字'), keep: (value) => book.change(changing(one.id, { name: value.trim() })) })
  const saved = isGroup(one) ? '' : (one.nicknames ?? []).join('、')
  const [names, setNames] = useDraft(keyOf(one, 'names'), saved, { label: beside(who, '也叫什么'), keep: (value) => book.change(changing(one.id, { nicknames: namesFrom(value) })) })
  const many = namesFrom(names)
  const wrong = many.length > MOST_NAMES || many.some((each) => [...each].length > LONGEST_NAME)
  return (
    <>
      <Row name={isGroup(one) ? '群名' : '名字'}><Input label={isGroup(one) ? '群名' : '名字'} value={name} invalid={!name.trim()} onChange={setName} /></Row>
      {isGroup(one) ? null : <Row name="也叫" hint={wrong ? '最多八个，每个十六个字' : undefined}><Input label="也叫什么，用顿号隔开" placeholder="用顿号隔开" value={names} invalid={wrong} onChange={setNames} /></Row>}
    </>
  )
}

function Relation({ one, full, book }: { readonly one: Someone; readonly full: boolean; readonly book: Book }) {
  const saved = isOwner(one) ? 'owner' : 'contact'
  const say = (value: string): string => (value === 'owner' ? WORDS.role.owner : WORDS.role.contact)
  const [role, setRole] = useDraft(keyOf(one, 'role'), saved, { label: beside(nameOf(one), '和你'), say, keep: (value) => book.change(changing(one.id, { role: value === 'owner' ? 'owner' : 'contact' })) })
  return (
    <Row name="和你" hint={role === 'owner' ? '可审批和分配任务' : full ? '最多设置三位主人' : undefined}>
      <Segmented label="和你的关系" value={role} onChange={setRole} options={[{ value: 'contact', label: WORDS.role.contact }, { value: 'owner', label: WORDS.role.owner, disabled: full && saved !== 'owner' }]} />
    </Row>
  )
}

function Account({ one, place, book }: { readonly one: Someone; readonly place: typeof PLACES[number]; readonly book: Book }) {
  const accounts = accountsOf(one)
  const [value, set] = useDraft(keyOf(one, place.key), accounts[place.key] ?? '', {
    label: beside(nameOf(one), '的', place.name), say: (text) => (text ? undefined : '未填写'),
    keep: (text) => book.change((now) => {
      const next = (own: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries({ ...own, [place.key]: text.trim() }).filter(([, account]) => account))
      return { people: now.people.map((each) => (each.id === one.id ? { ...each, accounts: next(each.accounts) } : each)), groups: now.groups.map((each) => (each.id === one.id ? { ...each, chats: next(each.chats) } : each)) }
    }),
  })
  const label = isGroup(one) ? `${place.name} 群聊编号` : `${place.name} 账号`
  return <Row name={place.name}><Input label={label} placeholder={isGroup(one) ? '群聊编号' : '账号'} value={value} onChange={set} /></Row>
}

/** What she calls them in front of somebody else. Only those for whom it is another name stand here. */
function Before({ one, everyone, book }: { readonly one: Someone; readonly everyone: readonly Someone[]; readonly book: Book }) {
  const menu = useMenu()
  const [more, setMore] = useState<readonly string[]>([])
  const called = isGroup(one) ? {} : one.calledAs ?? {}
  const drafts = useStore(draftStore, (state) => Object.keys(state).filter((key) => key.startsWith(keyOf(one, 'before:'))))
  const others = everyone.filter((each) => each.id !== one.id)
  const shown = others.filter((each) => called[each.id] || more.includes(each.id) || drafts.includes(keyOf(one, `before:${each.id}`)))
  const rest = others.filter((each) => !shown.includes(each))
  return (
    <>
      {shown.map((other) => <Called key={other.id} one={one} other={other} saved={called[other.id] ?? ''} book={book} />)}
      {rest.length ? (
        <GlassButton tone="bare" icon="plus" onClick={(event) => {
          menu.open(event.currentTarget, { title: '在谁面前', width: 200, items: rest.map((each) => ({ label: isYou(each) ? '你' : nameOf(each), run: () => setMore((now) => [...now, each.id]) })) })
        }}>在别人面前换个叫法</GlassButton>
      ) : null}
    </>
  )
}

function Called({ one, other, saved, book }: { readonly one: Someone; readonly other: Someone; readonly saved: string; readonly book: Book }) {
  const who = isYou(other) ? '你' : nameOf(other)
  const edit = (value: string): Edit => (now) => ({
    ...now, people: now.people.map((each) => {
      if (each.id !== one.id) return each
      const { [other.id]: _, ...rest } = each.calledAs ?? {}
      return { ...each, calledAs: value.trim() ? { ...rest, [other.id]: value.trim() } : rest }
    }),
  })
  const [value, set] = useDraft(keyOf(one, `before:${other.id}`), saved, { label: beside('在', who, '面前怎么叫', nameOf(one)), keep: (text) => book.change(edit(text)) })
  return <Row name={beside('在', who, '面前叫')}><Input label={beside('在', who, '面前叫什么')} placeholder={nameOf(one)} maxLength={24} value={value} onChange={set} /></Row>
}

const remarkKey = (id: string): string => `kin:almanac:note:${id}`
function remarkOf(id: string): string | undefined {
  try { return (localStorage.getItem(remarkKey(id)) ?? '').replace(/@kin-ref:[\w-]*/g, '（私密内容）') } catch { return undefined }
}
export function dropRemark(id: string): void {
  try { localStorage.removeItem(remarkKey(id)) } catch { /* there was nowhere to keep one either */ }
}

/** Yours alone: it stays in this browser. */
function Remark({ one }: { readonly one: Someone }) {
  const [saved, setSaved] = useState(() => remarkOf(one.id))
  const [value, set] = useDraft(keyOf(one, 'remark'), saved ?? '', {
    label: beside(nameOf(one), '的备注'), say: (text) => (text ? undefined : '未填写'),
    keep: async (text) => {
      if (text.trim()) localStorage.setItem(remarkKey(one.id), text)
      else localStorage.removeItem(remarkKey(one.id))
      setSaved(text)
    },
  })
  if (saved === undefined) return null
  return <Row name="备注" hint="只在这台设备上"><Area label="备注，只在这台设备上" rows={2} value={value} onChange={set} /></Row>
}
