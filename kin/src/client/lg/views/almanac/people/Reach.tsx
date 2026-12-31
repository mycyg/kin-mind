/* Whether she may speak first, in one sentence with its switch, and what to do when something did not arrive. */
import { useState } from 'react'
import { GlassButton, Switch } from '../../../ui/Controls.js'
import { More } from '../../../ui/Menu.js'
import { asWritten, beside, deliverySays, known, reachSays, sayAgo, sayWhen, WORDS } from '../../../words.js'
import { clearContactWait, updateDelivery } from '../../lg-fetch.js'
import type { ContactData, ContactDelivery, DeliveryAction } from '../../lg-fetch.js'
import { sorry } from '../memory/room.js'
import type { Live } from '../memory/useLive.js'
import { useSecrets } from '../memory/useSecrets.js'
import { changing, isGroup, isYou } from './book.js'
import type { Book, Someone } from './book.js'

/** What can still be done about it, the likeliest first. */
export function movesFor({ state }: Pick<ContactDelivery, 'state'>): readonly DeliveryAction[] {
  if (state === 'needs-review') return ['confirm-delivered', 'confirm-not-delivered', 'dismiss']
  if (state === 'unknown') return ['retry', 'confirm-delivered', 'confirm-not-delivered', 'cancel']
  return state === 'pending' ? ['cancel', 'retry'] : []
}

/** 今天 09:10 捎的话，不确定送到没有. */
export function deliveryLine(delivery: ContactDelivery, now?: number): string {
  return [`${sayWhen(delivery.at, now)} ${known(delivery.kind, WORDS.deliveryKind) ?? ''}`.trim(), deliverySays(delivery, now)].filter(Boolean).join('，')
}

export function useDeliveryMoves(contact: Live<ContactData>): { readonly busy: string; readonly move: (id: string, action: DeliveryAction) => Promise<void> } {
  const [busy, setBusy] = useState('')
  const move = async (id: string, action: DeliveryAction): Promise<void> => {
    setBusy(id)
    const after = { retry: 'pending', cancel: 'cancelled', 'confirm-delivered': 'accepted', 'confirm-not-delivered': 'cancelled', dismiss: 'cancelled' } as const
    try {
      await contact.write((now) => ({ ...now, deliveries: now.deliveries.map((each) => (each.id === id ? { ...each, state: after[action], sent: action === 'confirm-delivered' ? [{ state: 'accepted' }] : each.sent } : each)) }), () => updateDelivery(id, action))
    } catch (error) { sorry(error, 'act') } finally { setBusy('') }
  }
  return { busy, move }
}

/** The sentence beside the switch. What the other side said before the switch was turned does not count any more. */
function sentence(one: Someone, contact: ContactData | undefined): string {
  if (isGroup(one)) return one.chime ? '没人叫她，她也可以插句话。' : '有人叫她，她才说话。'
  if (!one.proactive) return isYou(one) ? '你先开口，她才说话。' : '对方先开口，她才说话。'
  if (!contact) return '她可以先开口。'
  const { [one.id]: now, ...others } = contact.status
  return reachSays(now?.reason === 'proactive-off' ? { ...contact, status: others } : contact, one.id)
}

export function Reach({ one, book, contact }: { readonly one: Someone; readonly book: Book; readonly contact: Live<ContactData> }) {
  const on = isGroup(one) ? one.chime : one.proactive
  const { data } = contact
  const until = data?.activity[one.id]?.quietUntil
  const waits = until !== undefined && Date.parse(until) > Date.now()
  const last = on && !isGroup(one) ? data?.activity[one.id]?.reached?.at(-1) : undefined
  const trouble = data?.deliveries.filter((each) => each.recipient === one.id && movesFor(each).length).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]
  const turn = (next: boolean): void => {
    void book.change(changing(one.id, isGroup(one) ? { chime: next } : { proactive: next })).then(() => contact.reload(), (error: unknown) => sorry(error))
  }
  const goOn = async (): Promise<void> => {
    try {
      await contact.write((now) => ({ ...now, activity: { ...now.activity, [one.id]: { ...now.activity[one.id], quietUntil: undefined } }, status: Object.fromEntries(Object.entries(now.status).filter(([id]) => id !== one.id)) }), () => clearContactWait(one.id))
    } catch (error) { sorry(error, 'act') }
  }
  return (
    <div className="person-reach">
      <div>
        <p>{sentence(one, data)}{last && !waits ? <small>上次是{sayAgo(last)}</small> : null}</p>
        {waits && on ? <GlassButton onClick={() => void goOn()}>不用等了</GlassButton> : null}
        <Switch checked={on} label={isGroup(one) ? '可以在群里插话' : '可以先开口'} onChange={turn} />
      </div>
      {isGroup(one) && !one.chime && one.chats.wechat ? <p className="person-hint">在微信的群里，要开着她才听得见。</p> : null}
      {trouble ? <Trouble delivery={trouble} contact={contact} /> : null}
    </div>
  )
}

function Trouble({ delivery, contact }: { readonly delivery: ContactDelivery; readonly contact: Live<ContactData> }) {
  const { busy, move } = useDeliveryMoves(contact)
  const secrets = useSecrets([delivery.excerpt])
  const [first, ...rest] = movesFor(delivery)
  const said = asWritten(secrets.show(delivery.excerpt ?? ''))
  return (
    <div className="person-trouble" data-s={delivery.state === 'pending' ? 'wait' : 'warn'}>
      <p>{deliveryLine(delivery)}{said ? <span>「{said.length > 48 ? `${said.slice(0, 46)}…` : said}」</span> : null}</p>
      {first ? <GlassButton busy={busy === delivery.id} onClick={() => void move(delivery.id, first)}>{WORDS.deliveryMove[first]}</GlassButton> : null}
      {rest.length ? <More label={beside('这', '句话')} width={170} items={rest.map((action) => ({ label: WORDS.deliveryMove[action], run: () => void move(delivery.id, action) }))} /> : null}
    </div>
  )
}
