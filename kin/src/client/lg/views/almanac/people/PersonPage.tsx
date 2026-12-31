/* 她眼里的 …: who it is, whether she may speak first, what she holds of them, and folded away what they are called and where. */
import { useEffect, useRef, useState } from 'react'
import { deferChange, pushToast } from '../../../store.js'
import { GlassButton } from '../../../ui/Controls.js'
import { More } from '../../../ui/Menu.js'
import type { MenuList } from '../../../ui/Menu.js'
import { Again, Waiting } from '../../../ui/Quiet.js'
import { asWritten, beside, inARow, sayAgo, sayError } from '../../../words.js'
import { impressionReason, impressionRefreshMessage, operationWords, refreshImpressions, useKinOperation } from '../../lg-fetch.js'
import type { ContactData, ImpressionRefreshResponse, ImpressionsResponse } from '../../lg-fetch.js'
import { useSecrets } from '../memory/useSecrets.js'
import { Bead } from '../memory/Bead.js'
import { sorry } from '../memory/room.js'
import type { Live } from '../memory/useLive.js'
import { isGroup, isYou, nameOf, placesOf, YOU } from './book.js'
import type { Book, Someone } from './book.js'
import { Buckets } from './Buckets.js'
import { Details } from './Details.js'
import { useFacts } from './facts.js'
import { Reach } from './Reach.js'

export function useThinking(impressions: Live<ImpressionsResponse>) {
  const [busy, setBusy] = useState<{ id: string; line: string }>()
  const [news, setNews] = useState<{ id: string; line: string; more: boolean; name?: string }>()
  const [outcome, setOutcome] = useState<ImpressionRefreshResponse>()
  const finish = (result: ImpressionRefreshResponse, id: string, name?: string) => {
    if (!result) {
      setNews({ id, name, line: '整理记录已清理，已重新读取印象。', more: false })
      void impressions.reload()
      return
    }
    setOutcome(result)
    const report = impressionRefreshMessage(result, impressions.data?.people ?? [], name === undefined)
    setNews({ id, name, line: [report.note, report.error].filter(Boolean).join('。'), more: !!(result.hasMore || result.remainingDirty || result.failed?.length) })
    void impressions.reload()
  }
  const personName = (id: string) => id ? impressions.data?.people.find(person => person.personId === id)?.name ?? '这个人' : undefined
  const progress = useKinOperation<ImpressionRefreshResponse>('impressions/refresh',
    (result, entry) => {
      const id = entry.personId === undefined && result?.details?.length === 1 ? result.details[0]!.personId : entry.personId ?? ''
      finish(result, id, personName(id))
    },
    (error, entry) => {
      const id = entry.personId ?? ''
      setNews({ id, name: personName(id), line: sayError(error, 'act'), more: true })
    })
  /** Without a name: everybody. */
  const think = async (id: string, name?: string): Promise<void> => {
    if (busy || progress) return
    setOutcome(undefined)
    setNews(undefined)
    setBusy({ id, line: name === undefined ? '正在整理所有人的印象' : name === '你' ? '她在翻你们说过的话' : `${beside('她在翻和', name, '有关的话')}` })
    try {
      const result = await refreshImpressions(name === undefined ? undefined : id)
      finish(result, id, name)
    } catch (error) {
      setNews({ id, name, line: sayError(error, 'act'), more: true })
    } finally { setBusy(undefined) }
  }
  return { busy: progress ? { id: busy?.id ?? '', line: operationWords(progress) || busy?.line || '她在整理印象' } : busy, news, think, outcome }
}
type Thinking = ReturnType<typeof useThinking>

interface PersonPageProps {
  readonly one: Someone
  readonly everyone: readonly Someone[]
  readonly book: Book
  readonly contact: Live<ContactData>
  readonly impressions: Live<ImpressionsResponse>
  readonly thinking: Thinking
  readonly menu: () => MenuList
  readonly details: boolean
  readonly onDetails: (open: boolean) => void
  readonly onTalk: (text: string) => void
  readonly onFeatures: () => void
}

export function PersonPage({ one, everyone, book, contact, impressions, thinking, menu, details, onDetails, onTalk, onFeatures }: PersonPageProps) {
  const facts = useFacts(one.id, impressions, !!thinking.busy)
  const { busy, news, think } = thinking
  const group = isGroup(one), you = isYou(one), name = nameOf(one), who = you ? '你' : name
  const card = impressions.data?.people.find((each) => each.personId === one.id)
  const on = impressions.data?.enabled !== false
  const others = group ? '' : inARow((one.nicknames ?? []).filter((each) => each !== one.name && each !== '你'))
  const from = [others && beside('也叫', others), placesOf(one) && beside(group ? '在' : '用', placesOf(one), group ? '上' : '')].filter(Boolean).join('，')
  const mine = busy && (!busy.id || busy.id === one.id) ? busy.line : ''
  const here = news && (!news.id || news.id === one.id)
  const result = thinking.outcome
  const detail = result?.details?.find(row => row.personId === one.id)
  const changes = here && result && (news?.name || (detail && result.details?.length === 1))
    ? { ...result, ...detail } : detail
  const said = mine || (here ? news.line : !group && on && card?.refreshedAt ? `${sayAgo(card.refreshedAt)}想过一遍${card.dirty ? '，又有新的了' : ''}` : '')
  return (
    <>
      <header className="person-top">
        <Bead id={one.id} name={asWritten(one.name)} group={group} you={you} className="person-bead" />
        <div>
          <h2 tabIndex={-1}>{group ? null : <span data-latin={/^[\u3400-\u9fff]/.test(who) ? undefined : ''}>她眼里的</span>}{group || /^[\u3400-\u9fff]/.test(who) ? who : ` ${who}`}</h2>
          {from ? <p>{from}</p> : null}
          {group || !on ? null : <small role="status" data-busy={mine ? '' : undefined}>{said}</small>}
        </div>
        <div className="person-tools">
          {group || !on ? null : <GlassButton tone="bare" icon="refresh" disabled={Boolean(busy)} onClick={() => void think(one.id, who)}>重新整理印象</GlassButton>}
          <More label={who} width={224} items={menu} />
        </div>
      </header>
      {changes && <Changed result={changes} />}
      {here && news.more && <GlassButton tone="bare" onClick={() => void think(one.id, news.name)}>继续整理</GlassButton>}
      {facts.error && <p role="alert">{facts.error}</p>}
      <Reach one={one} book={book} contact={contact} />
      {group ? null : !on ? <div className="person-off"><p>她现在不去留意谁是怎样的人。</p><GlassButton onClick={onFeatures}>让她留意</GlassButton></div>
        : impressions.data ? <Buckets key={one.id} id={one.id} name={who} facts={facts} onTalk={onTalk} />
          : impressions.error !== undefined ? <Again className="person-again" onClick={() => void impressions.reload()} text={sayError(impressions.error, 'read')} /> : <Waiting className="person-again" lines={3} />}
      <Details key={`${one.id} details`} one={one} everyone={everyone} book={book} open={details} onToggle={onDetails} />
    </>
  )
}

/** Taken off the list for six seconds before it is really done: afterwards the other side would not know them any more. */
export function useGoodbye(book: Book, onGone: (id: string) => void) {
  const [leaving, setLeaving] = useState<readonly string[]>([])
  const latest = useRef({ book, onGone })
  latest.current = { book, onGone }
  const back = (id: string): void => setLeaving((now) => now.filter((each) => each !== id))
  const leave = (one: Someone): void => {
    setLeaving((now) => [...now, one.id])
    const change = deferChange(() => {
      latest.current.book.change((now) => ({ people: now.people.filter((each) => each.id !== one.id), groups: now.groups.filter((each) => each.id !== one.id) }))
        .then(() => latest.current.onGone(one.id), (error: unknown) => { back(one.id); sorry(error) })
    })
    pushToast({ undoUntil: change.undoUntil, message: beside(nameOf(one), '已移除'), action: { label: '撤销', run: () => { if (change.cancel()) back(one.id) } } })
  }
  return { leaving, leave }
}

function Changed({ result }: { result: ImpressionRefreshResponse | ImpressionRefreshResponse['details'][number] }) {
  const { updatedOwnerEdited = [], retiredOwnerEdited = [], rejectedUpserts = [] } = result
  const secrets = useSecrets([...updatedOwnerEdited.flatMap(row => [row.previous_text ?? row.previousText, row.text]),
    ...retiredOwnerEdited.map(row => row.previous_text ?? row.previousText), ...rejectedUpserts.map(row => row.text)])
  const quote = (text?: string) => text ? '「' + asWritten(secrets.show(text)) + '」' : ''
  return <>
    {updatedOwnerEdited.map((row, i) => <p key={'change' + i}>你改过的{quote(row.previous_text ?? row.previousText)}，现在记成了{quote(row.text)}。</p>)}
    {retiredOwnerEdited.map((row, i) => <p key={'away' + i}>你改过的{quote(row.previous_text ?? row.previousText)}已归档。</p>)}
    {rejectedUpserts.map((row, i) => <p key={'held' + i}>{quote(row.text)}先没记下，{impressionReason(row.reason)}。</p>)}
    {!rejectedUpserts.length && 'reason' in result && result.reason && <p>{impressionReason(result.reason)}</p>}
  </>
}
