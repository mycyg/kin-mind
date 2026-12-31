/* 人物: at the left everybody she knows, at the right what she sees in one of them. On a phone the list is first, and they slide over it. */
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useStore } from '../../store.js'
import { IconButton } from '../../ui/Controls.js'
import type { MenuList } from '../../ui/Menu.js'
import { isDomElement, stagger } from '../../ui/motion.js'
import { Again, Waiting } from '../../ui/Quiet.js'
import { beside, sayError } from '../../words.js'
import { getContact, getImpressions } from '../lg-fetch.js'
import type { AlmanacViewProps } from '../types.js'
import { leaveRight, onPhone, useGrow } from './memory/moves.js'
import { useLive } from './memory/useLive.js'
import { accountsOf, goTo, isGroup, isYou, nameOf, peopleRoom, strangerKey, useBook, YOU } from './people/book.js'
import type { Someone } from './people/book.js'
import { dropRemark } from './people/Details.js'
import { Manners } from './people/Manners.js'
import { Meeting } from './people/Meeting.js'
import { PeopleList } from './people/PeopleList.js'
import { PersonPage, useGoodbye, useThinking } from './people/PersonPage.js'
import { useSlide } from './people/useSlide.js'

export function PeopleTab({ onOpenDialogue, onNavigate }: AlmanacViewProps) {
  const book = useBook()
  const contact = useLive('contact', getContact, 30_000)
  const impressions = useLive('impressions', getImpressions, 60_000)
  const { at, inside } = useStore(peopleRoom, (room) => room)
  const thinking = useThinking(impressions)
  const { leaving, leave } = useGoodbye(book, dropRemark)
  const [details, setDetails] = useState(false)
  const root = useRef<HTMLDivElement>(null), room = useRef<HTMLDivElement>(null), sheet = useRef<HTMLElement>(null)

  const back = useCallback(() => peopleRoom.setState({ inside: false }), [])
  /* the keyboard and a screen reader go along: to the name when it is there, and back to the row it came from */
  const arrived = useCallback((isInside: boolean) => {
    const at = document.activeElement
    if (isInside ? room.current?.contains(at) : at !== document.body && !room.current?.contains(at)) return
    root.current?.querySelector<HTMLElement>(isInside ? '.person h2' : '.person-row[aria-current="true"]')?.focus({ preventScroll: true })
  }, [])
  useSlide(root, room, book.data !== undefined, inside, back, arrived)

  const everyone: readonly Someone[] = [...book.data?.people ?? [], ...book.data?.groups ?? []].filter((one) => !leaving.includes(one.id))
  const strangers = (book.data?.strangers ?? []).filter((each) => !everyone.some((one) => isGroup(one) === (each.kind === 'group') && accountsOf(one)[each.transport] === (each.kind === 'group' ? each.chat : each.sender)))
  const stranger = strangers.find((each) => at === `meet ${strangerKey(each)}`)
  const one = everyone.find((each) => each.id === at) ?? everyone.find(isYou) ?? everyone[0]
  const meets = at === 'meet' || stranger !== undefined
  const shown = at === 'manners' || meets ? at : one?.id ?? ''

  /* the glass stays, what lies on it is exchanged: from below if one went down the list, from above if one went up */
  useGrow(sheet, shown)
  const order = useRef<{ at: string; places: readonly string[] }>({ at: shown, places: [] })
  useLayoutEffect(() => {
    const before = order.current
    const places = [...root.current?.querySelectorAll<HTMLElement>('.person-row') ?? []].map((row) => row.dataset.key ?? '')
    const key = root.current?.querySelector<HTMLElement>('.person-row[aria-current="true"]')?.dataset.key ?? ''
    order.current = { at: key, places }
    if (!before.at || !key || before.at === key || !isDomElement(sheet.current) || onPhone(sheet.current)) return
    const down = places.indexOf(key) > places.indexOf(before.at)
    stagger(sheet.current.querySelectorAll<HTMLElement>(':scope > *, .person-bucket'), { from: down ? 'below' : 'above', distance: 22, scale: 1 }, 24)
  }, [shown])

  const talk = useCallback((seedText: string) => onOpenDialogue({ detent: 'half', seedText }), [onOpenDialogue])
  const menuOf = (id: string): MenuList => {
    const person = everyone.find((each) => each.id === id)
    if (!person) return []
    const name = nameOf(person), group = isGroup(person), you = isYou(person)
    return [
      { icon: 'presence', label: you ? '问她怎么看你' : '和她聊聊', run: () => talk(you ? '在你眼里，我是个怎样的人？' : group ? `说说「${name}」这个群最近在聊什么` : beside('说说你眼里的', name)) },
      { icon: 'pencil', label: '编辑资料', run: () => { goTo(id); setDetails(true) } },
      !group && impressions.data?.enabled !== false && onPhone(room.current) && { icon: 'refresh', label: beside('重新整理印象', you ? '你' : name), run: () => { goTo(id); void thinking.think(id, you ? '你' : name) } },
      !group && impressions.data?.enabled !== false && { icon: 'refresh', label: '整理所有人的印象', run: () => { goTo(id); void thinking.think(id) } },
      '-',
      !you && {
        icon: 'trash', label: '移除', danger: true, run: () => {
          const row = root.current?.querySelector<HTMLElement>(`.person-row[data-key="${CSS.escape(id)}"]`)
          void leaveRight(row).then(() => {
            if (at === id) peopleRoom.setState({ at: YOU, inside: false })
            leave(person)
          })
        },
      },
    ]
  }
  if (!book.data) {
    return <div className="people"><div className="plane people-bar" data-failed={book.error !== undefined ? '' : undefined}>{book.error !== undefined ? <Again className="people-wait" onClick={() => void book.reload()} text={sayError(book.error, 'read')} /> : <Waiting className="people-wait" lines={4} height={34} />}</div></div>
  }
  return (
    <div ref={root} className="people">
      <div className="plane people-bar">
        <PeopleList people={everyone} strangers={strangers} cards={impressions.data?.enabled ? impressions.data.people : []} rules={contact.data?.rules} at={shown} menuOf={menuOf} />
      </div>
      <div ref={room} className="person-room" onScroll={(event) => event.currentTarget.toggleAttribute('data-under', event.currentTarget.scrollTop > 6)}>
        <div className="person-back glass"><IconButton name="chev-left" size={20} label="回到名单" onClick={back} /></div>
        <section ref={sheet} className="plane person" aria-label={at === 'manners' ? '主动联系设置' : meets ? '添加联系人' : one ? nameOf(one) : undefined}>
          {at === 'manners' ? <Manners contact={contact} onSettings={() => onNavigate('settings', { section: 'channels' })} />
            : meets ? <Meeting key={at} stranger={stranger} everyone={everyone} book={book} onMet={(id) => { void contact.reload(); void impressions.reload(); goTo(id) }} />
              : one ? (
                <PersonPage one={one} everyone={everyone} book={book} contact={contact} impressions={impressions} thinking={thinking} menu={() => menuOf(one.id)}
                  details={details} onDetails={setDetails} onTalk={talk} onFeatures={() => onNavigate('settings', { section: 'features' })} />
              ) : null}
        </section>
      </div>
    </div>
  )
}
