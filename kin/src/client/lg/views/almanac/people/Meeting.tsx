/* Getting to know somebody is a short talk: she asks, you answer, and an answer can be taken back by pressing it. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { GlassButton, IconButton, Segmented } from '../../../ui/Controls.js'
import { useMenu } from '../../../ui/Menu.js'
import { enter, isDomElement } from '../../../ui/motion.js'
import { Note } from '../../../ui/Quiet.js'
import { asWritten, beside, known, sayDay, sayError, WORDS } from '../../../words.js'
import type { PeopleInput, Stranger } from '../../lg-fetch.js'
import { goTo, isGroup, isYou, nameOf, PLACES } from './book.js'
import type { Book, Someone } from './book.js'

type Question = 'who' | 'name' | 'where' | 'account' | 'first'
interface Answers {
  readonly name: string
  readonly group: boolean
  readonly place?: typeof PLACES[number]['key'] | 'none'
  readonly account: string
  readonly first?: boolean
}

interface MeetingProps {
  readonly stranger?: Stranger | undefined
  readonly everyone: readonly Someone[]
  readonly book: Book
  /** The new one is in the list now. */
  readonly onMet: (id: string) => void
}

export function Meeting({ stranger, everyone, book, onMet }: MeetingProps) {
  const menu = useMenu()
  const called = stranger ? asWritten(stranger.senderName) : ''
  const [at, setAt] = useState<Question>(stranger && stranger.kind !== 'group' ? 'who' : 'name')
  const [answers, setAnswers] = useState<Answers>({ name: '', group: stranger?.kind === 'group', account: '' })
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const { name, group, place, account } = answers
  const where = stranger ? known(stranger.transport, WORDS.transport) ?? '别处' : PLACES.find((each) => each.key === place)?.name ?? ''
  const answer = (next: Partial<Answers>, to: Question): void => { setAnswers((now) => ({ ...now, ...next })); setProblem(''); setAt(to) }

  const write = async (edit: (now: PeopleInput) => PeopleInput, idOf: (saved: PeopleInput) => string | undefined): Promise<void> => {
    setBusy(true)
    setProblem('')
    try {
      const id = idOf(await book.change(edit))
      if (id) onMet(id)
    } catch (error) {
      setProblem(sayError(error, 'save'))
    } finally { setBusy(false) }
  }
  const finish = (first: boolean): void => {
    setAnswers((now) => ({ ...now, first }))
    const found: Record<string, string> = stranger ? { [stranger.transport]: group ? stranger.chat : stranger.sender } : place && place !== 'none' && account ? { [place]: account } : {}
    void write(
      (now) => (group ? { ...now, groups: [...now.groups, { name, chats: found, chime: first }] } : { ...now, people: [...now.people, { name, role: 'contact', proactive: first, accounts: found }] }),
      (saved) => (group ? saved.groups : saved.people).at(-1)?.id,
    )
  }
  const bind = (one: Someone): void => {
    if (!stranger) return
    void write((now) => ({ ...now, people: now.people.map((each) => (each.id === one.id ? { ...each, accounts: { ...each.accounts, [stranger.transport]: stranger.sender } } : each)) }), () => one.id)
  }

  /* what has been said so far; the last question is still open */
  const hers = (key: string, words: string): ReactNode => <Line key={key} hers>{words}</Line>
  const yours = (key: Question, words: string): ReactNode => <Line key={`${key}!`}><button type="button" title="编辑" disabled={busy} onClick={() => setAt(key)}>{words}</button></Line>
  const order: readonly Question[] = stranger ? (group ? ['name', 'first'] : ['who', 'name', 'first']) : place === 'none' ? ['name', 'where', 'first'] : ['name', 'where', 'account', 'first']
  const passed = (question: Question): boolean => order.indexOf(question) < order.indexOf(at)
  const day = stranger ? sayDay(stranger.at) : ''
  const lines: ReactNode[] = []
  if (stranger) lines.push(hers('seen', group ? `${beside(day, '有个群在', where, '里说话')}。` : `${beside(day, '有人在', where, '里找我')}${called ? `，叫「${called}」` : ''}。`))
  if (order.includes('who')) { lines.push(hers('who', '是谁？')); if (passed('who')) lines.push(yours('who', '添加联系人')) }
  if (at === 'name' || passed('name')) lines.push(hers('name', stranger ? (group ? '这是哪个群？' : '怎么称呼？') : '想让我认识谁？'))
  if (passed('name')) lines.push(yours('name', name))
  if (at === 'where' || (order.includes('where') && passed('where'))) lines.push(hers('where', `${beside('在哪儿能找到', name)}？`))
  if (order.includes('where') && passed('where')) lines.push(yours('where', where || '先不说'))
  if (at === 'account' || (order.includes('account') && passed('account'))) lines.push(hers('account', group ? beside('这个群在', where, '里的编号是什么？') : beside('在', where, '上的账号是什么？')))
  if (order.includes('account') && passed('account')) lines.push(yours('account', account || '先不说'))
  if (at === 'first') lines.push(hers('first', group ? '没人叫我的时候，我也可以插句话吗？' : beside('我可以先开口找', name, '说话吗？')))

  return (
    <div className="meeting">
      <ol aria-live="polite">{lines}</ol>
      {problem ? <Note tone="warn">{problem}</Note> : null}
      {at === 'who' ? (
        <div className="meeting-choices">
          <GlassButton onClick={() => answer({}, 'name')}>添加联系人</GlassButton>
          <GlassButton disabled={busy} onClick={(event) => menu.open(event.currentTarget, { title: '是谁', width: 210, search: everyone.length > 12, items: everyone.filter((one) => !isGroup(one)).map((one) => ({ label: isYou(one) ? `${nameOf(one)}，就是我` : nameOf(one), run: () => bind(one) })) })}>认识的人</GlassButton>
        </div>
      ) : null}
      {at === 'name' ? (
        <Say key="name" label={group ? '群叫什么' : '怎么称呼'} start={name || called} onSay={(words) => answer({ name: words }, stranger ? 'first' : 'where')}>
          {stranger ? null : <Segmented label="是人还是群" value={group ? 'group' : 'person'} onChange={(kind) => setAnswers((now) => ({ ...now, group: kind === 'group' }))} options={[{ value: 'person', label: '一个人' }, { value: 'group', label: '一个群' }]} />}
        </Say>
      ) : null}
      {at === 'where' ? (
        <div className="meeting-choices">
          {PLACES.map((each) => <GlassButton key={each.key} onClick={() => answer({ place: each.key, account: place === each.key ? account : '' }, 'account')}>{each.name}</GlassButton>)}
          <GlassButton tone="bare" onClick={() => answer({ place: 'none', account: '' }, 'first')}>先不说</GlassButton>
        </div>
      ) : null}
      {at === 'account' ? <Say key="account" label={group ? '群聊编号' : '账号'} start={account} onSay={(words) => answer({ account: words }, 'first')} /> : null}
      {at === 'first' ? (
        <div className="meeting-choices">
          <GlassButton busy={busy && answers.first === true} disabled={busy} onClick={() => finish(true)}>允许</GlassButton>
          <GlassButton busy={busy && answers.first === false} disabled={busy} onClick={() => finish(false)}>{group ? '等人叫她' : '等对方先说'}</GlassButton>
        </div>
      ) : null}
      {stranger || at === 'name' ? null : <button type="button" className="meeting-leave" onClick={() => goTo(everyone[0]?.id ?? '')}>取消</button>}
    </div>
  )
}

function Line({ hers = false, children }: { readonly hers?: boolean; readonly children: ReactNode }) {
  const node = useRef<HTMLLIElement>(null)
  useLayoutEffect(() => { if (isDomElement(node.current)) enter(node.current, { from: 'below', distance: hers ? 12 : 26, scale: 1, delay: hers ? 180 : 0 }) }, [hers])
  return <li ref={node} data-hers={hers ? '' : undefined}>{children}</li>
}

/** One line to answer with. */
function Say({ label, start, onSay, children }: { readonly label: string; readonly start: string; readonly onSay: (words: string) => void; readonly children?: ReactNode }) {
  const [words, setWords] = useState(start)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => field.current?.focus({ preventScroll: true }), []) // on a phone the page it lies on is still on its way in
  const send = (event: FormEvent): void => { event.preventDefault(); if (words.trim()) onSay(words.trim()) }
  return (
    <form className="meeting-say" onSubmit={send}>
      <div>
        <input ref={field} className="input" aria-label={label} placeholder={label} autoComplete="off" spellCheck={false} enterKeyHint="send" value={words} onChange={(event) => setWords(event.target.value)} />
        <IconButton name="send" label="发送" disabled={!words.trim()} onClick={() => { if (words.trim()) onSay(words.trim()) }} />
      </div>
      {children}
    </form>
  )
}
