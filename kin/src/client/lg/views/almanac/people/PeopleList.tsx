/* Everybody she knows, as beads: you, those you know, the groups, and who has not been introduced yet. */
import { Fragment } from 'react'
import type { KeyboardEvent } from 'react'
import { GlassIcon } from '../../../ui/Controls.js'
import { useHeld } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { isThumb } from '../../../ui/pane.js'
import { useLens } from '../../../ui/useLens.js'
import { asWritten, beside, known, quietSays, sayDay, WORDS } from '../../../words.js'
import type { ContactRules, PersonImpressionCard, Stranger } from '../../lg-fetch.js'
import { Bead } from '../memory/Bead.js'
import { useCascade } from '../memory/moves.js'
import { goTo, isGroup, isOwner, isYou, nameOf, placesOf, strangerKey } from './book.js'
import type { Someone } from './book.js'

interface PeopleListProps {
  readonly people: readonly Someone[]
  readonly strangers: readonly Stranger[]
  readonly cards: readonly PersonImpressionCard[]
  readonly rules: ContactRules | undefined
  readonly at: string
  readonly menuOf: (id: string) => MenuList
}

const ROW = '.person-row'

export function PeopleList({ people, strangers, cards, rules, at, menuOf }: PeopleListProps) {
  const { groupRef, lensRef } = useLens<HTMLElement>(`:scope > [aria-current="true"]`)
  const list = groupRef
  useCascade(list, ROW, 'people')
  useHeld(list, ROW, (row) => menuOf(row.dataset.key ?? ''), (row) => row.querySelector('.person-name')?.textContent ?? undefined, { width: 224 })

  /** With a keyboard the page beside it goes along; on a phone one only walks through the names. */
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    const by = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>(ROW)], from = all.indexOf(event.target as HTMLElement)
    const next = by === undefined || from < 0 ? undefined : all[(from + by + all.length) % all.length]
    if (!next) return
    event.preventDefault()
    next.focus({ preventScroll: true })
    next.scrollIntoView({ block: 'nearest' })
    if (!isThumb()) next.click()
  }
  const row = (one: Someone) => {
    const card = cards.find((each) => each.personId === one.id)
    const wants = card?.items.some((item) => item.pendingSuggestion)
    const under = isYou(one) ? '你' : isOwner(one) ? WORDS.role.owner : placesOf(one)
    return (
      <button key={one.id} type="button" className="person-row" data-key={one.id} aria-current={at === one.id ? 'true' : undefined} onClick={() => goTo(one.id)}>
        <Bead id={one.id} name={asWritten(one.name)} group={isGroup(one)} you={isYou(one)} />
        <span><span className="person-name">{asWritten(one.name) || (isGroup(one) ? '还没有名字的群' : '还不知道名字')}</span>{under ? <small>{under}</small> : null}</span>
        {wants ? <i className="person-news" data-s="wants" role="img" title="她有句话想改" aria-label="她有句话想改" /> : card?.dirty ? <i className="person-news" role="img" title="又有新的了" aria-label="又有新的了" /> : null}
      </button>
    )
  }
  const you = people.filter(isOwner), others = people.filter((one) => !isOwner(one) && !isGroup(one)), groups = people.filter(isGroup)
  const quiet = quietSays(rules)
  return (
    <nav ref={list} className="people-list" aria-label="她认识的人" onKeyDown={onKeyDown}>
      <i ref={lensRef} className="people-lens" aria-hidden="true" />
      {you.map(row)}
      {([[WORDS.role.contact, others], [WORDS.role.group, groups]] as const).map(([name, some]) => (some.length ? <Fragment key={name}><h3>{name}</h3>{some.map(row)}</Fragment> : null))}
      {strangers.length ? <h3>{WORDS.role.stranger}</h3> : null}
      {strangers.map((one) => {
        const key = `meet ${strangerKey(one)}`
        return (
          <button key={key} type="button" className="person-row" data-key={key} data-new="" aria-current={at === key ? 'true' : undefined} onClick={() => goTo(key)}>
            <span className="bead-face" data-group={one.kind === 'group' ? '' : undefined} aria-hidden="true">?</span>
            <span><span className="person-name">{asWritten(one.senderName) || (one.kind === 'group' ? '一个群' : '有个人')}</span><small>{beside(sayDay(one.at), '在', known(one.transport, WORDS.transport) ?? '别处', '说过话')}</small></span>
          </button>
        )
      })}
      <hr />
      <button type="button" className="person-row" data-key="meet" data-new="" aria-current={at === 'meet' ? 'true' : undefined} onClick={() => goTo('meet')}>
        <span className="bead-face" aria-hidden="true"><GlassIcon name="plus" size={16} /></span>
        <span className="person-name">添加联系人</span>
      </button>
      <button type="button" className="person-row" data-key="manners" data-new="" aria-current={at === 'manners' ? 'true' : undefined} onClick={() => goTo('manners')}>
        <span className="bead-face" aria-hidden="true"><GlassIcon name="bell" size={16} /></span>
        <span><span className="person-name">主动联系设置</span>{rules?.enabled === false ? <small>现在不主动找人</small> : quiet ? <small>{quiet} 不打扰</small> : null}</span>
      </button>
    </nav>
  )
}
