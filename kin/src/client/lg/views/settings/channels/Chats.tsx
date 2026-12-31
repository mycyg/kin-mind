/* The chats she could look at, and what she may do with each: nothing, look when asked, or remember. */
import { useRef, useState } from 'react'
import { pushToast } from '../../../store.js'
import { GlassButton, GlassIcon, Input } from '../../../ui/Controls.js'
import { More as Dots, useHeld, type MenuList } from '../../../ui/Menu.js'
import { Empty } from '../../../ui/Quiet.js'
import { asWritten, beside, known, sayAgo, WORDS } from '../../../words.js'
import { backfillWeChatArchive, getWeChatConversations, purgeWeChatArchive, setWeChatTier, type Person, type WeChatArchiveConversation as Chat } from '../../lg-fetch.js'
import type { SectionProps } from '../kit.js'
import { useDoing } from '../work/doing.js'
import { Choose, Named, optionsOf, Reading, Running, Spot, useQuestion } from '../work/parts.js'

type Tier = Chat['tier']
const TIERS = optionsOf<Tier>(WORDS.archive)
const AT_ONCE = 8
const BACK = [['最近一个月', 30], ['最近三个月', 91], ['最近一年', 365]] as const
const dayBack = (days: number): string => new Date(Date.now() - days * 86_400_000).toLocaleDateString('sv')

interface ChatsProps extends Pick<SectionProps, 'paneRef'> {
  readonly chats: { readonly data: { conversations: Chat[] } | undefined; readonly error: string; readonly reload: () => Promise<void>; readonly accept: (next: { conversations: Chat[] }) => void }
  readonly people: readonly Person[]
  readonly again: () => Promise<unknown>
}

export function Chats({ chats, people, again, paneRef }: ChatsProps) {
  const [search, setSearch] = useState('')
  const [all, showAll] = useState(false)
  const { doing, run } = useDoing()
  const list = useRef<HTMLDivElement>(null)
  const [ask, question] = useQuestion(paneRef)
  /** The days one picks by oneself, for the chat they are for. */
  const [picking, pick] = useState<string | null>(null)
  const [told, tell] = useState<Readonly<Record<string, string>>>({})
  const listed = chats.data?.conversations ?? []

  const allow = (chat: Chat, tier: Tier, linkedPersonId?: string | null) => {
    const before = chats.data!
    chats.accept({ conversations: before.conversations.map((one) => one.conv_id === chat.conv_id ? { ...one, tier, linked_person_id: linkedPersonId === undefined ? one.linked_person_id : linkedPersonId } : one) })
    void run(chat.conv_id, () => setWeChatTier({ convId: chat.conv_id, tier, linkedPersonId }).then(again, (error: unknown) => { chats.accept(before); throw error }), 'save')
  }
  const goBack = (chat: Chat, start: string, end: string) => {
    pick(null)
    return run(`back:${chat.conv_id}`, async () => {
      const { report } = await backfillWeChatArchive(chat.conv_id, start, end)
      tell((before) => ({ ...before, [chat.conv_id]: report.messages_added > 0 ? `已补充 ${report.messages_added} 条消息` : '该时段暂无新增消息' }))
      await again()
    })
  }
  const forget = (chat: Chat) => run(chat.conv_id, async () => {
    await purgeWeChatArchive({ convId: chat.conv_id })
    await again()
    pushToast(beside(asWritten(chat.display_name) || '该会话', '归档已清除'))
  })
  const menuOf = (chat: Chat): MenuList => [
    people.length > 0 && {
      label: '关联人物', end: people.find(({ id }) => id === chat.linked_person_id)?.name ?? undefined,
      items: [...people.map(({ id, name }) => ({ label: name || '未命名人物', on: id === chat.linked_person_id, run: () => allow(chat, chat.tier, id) })), '-' as const,
        { label: '取消关联', on: !chat.linked_person_id, run: () => allow(chat, chat.tier, null) }],
    },
    chat.tier !== 'off' && {
      label: '补充历史记录', items: [...BACK.map(([label, days]) => ({ label, run: () => void goBack(chat, dayBack(days), dayBack(0)) })), { label: '自定义日期', run: () => pick(chat.conv_id) }],
    },
    '-',
    { label: '清除该会话归档', danger: true, run: (anchor) => ask({
      anchor, act: '清除', run: () => void forget(chat), text: beside('将永久清除', `「${asWritten(chat.display_name) || '该会话'}」`, `中归档的 ${chat.message_count.toLocaleString('zh-CN')} 条消息，无法恢复。`),
    }) },
  ]
  useHeld(list, '.chat', (row) => { const chat = listed.find(({ conv_id: id }) => id === row.dataset.key); return chat ? menuOf(chat) : [] }, (row) => row.querySelector('b')?.textContent ?? undefined)

  const wanted = search.trim().toLowerCase()
  const found = listed.filter((chat) => chat.display_name.toLowerCase().includes(wanted))
  return <Spot id="chats" title="已授权会话" end={<Dots label="已授权会话" items={[{ label: '查找会话', run: () => void run('list', async () => chats.accept(await getWeChatConversations(true)), 'read') }]}/>}>
    <Reading read={chats} lines={3}>{() => <>
      {listed.length > 2 && <div className="search chat-search"><GlassIcon name="search"/><Input type="search" label="搜索联系人或群聊" placeholder="搜索联系人或群聊" value={search} onChange={setSearch}/></div>}
      {listed.length === 0 && <Empty text="暂无会话" action={{ label: '查找会话', run: () => void run('list', async () => chats.accept(await getWeChatConversations(true)), 'read') }}/>}
      {listed.length > 0 && found.length === 0 && <p className="quiet-line">未找到匹配会话</p>}
      <div className="chats" ref={list}>
        {(all || wanted ? found : found.slice(0, AT_ONCE)).map((chat) => <div className="chat" key={chat.conv_id} data-key={chat.conv_id} data-off={chat.tier === 'off' || undefined}>
          <div className="chat-line">
            <div><b>{asWritten(chat.display_name) || '未命名会话'}</b><small>{told[chat.conv_id] ?? lately(chat)}</small></div>
            <Choose label={`${asWritten(chat.display_name) || '该会话'}，归档权限`} value={chat.tier} options={TIERS} disabled={doing === chat.conv_id} change={(tier) => allow(chat, tier)}/>
            <Dots label={asWritten(chat.display_name) || '该会话'} items={() => menuOf(chat)}/>
          </div>
          {doing === `back:${chat.conv_id}` && <Running text="正在补充历史记录"/>}
          {picking === chat.conv_id && <Days onPick={(start, end) => void goBack(chat, start, end)} onClose={() => pick(null)}/>}
        </div>)}
      </div>
      {!all && !wanted && found.length > AT_ONCE && <GlassButton tone="bare" onClick={() => showAll(true)}>还有 {found.length - AT_ONCE} 个</GlassButton>}
    </>}</Reading>
    {question}
  </Spot>
}

/** 群聊，24 分钟前有消息。 */
function lately(chat: Chat): string {
  const kind = known(chat.kind, WORDS.chatKind) ?? '', ago = sayAgo(chat.last_message_at)
  return [kind, ago && (chat.kind === 'group' ? `${ago}有消息` : `${ago}有消息`)].filter(Boolean).join('，')
}

function Days({ onPick, onClose }: { onPick: (start: string, end: string) => void; onClose: () => void }) {
  const [start, setStart] = useState(dayBack(30))
  const [end, setEnd] = useState(dayBack(0))
  return <div className="chat-days">
    <Named label="开始日期"><Input type="date" label="开始日期" value={start} max={end} onChange={setStart}/></Named>
    <Named label="结束日期"><Input type="date" label="结束日期" value={end} min={start} max={dayBack(0)} onChange={setEnd}/></Named>
    <div className="chat-days-acts"><GlassButton disabled={!start || !end || start > end} onClick={() => onPick(start, end)}>补充记录</GlassButton><GlassButton tone="bare" onClick={onClose}>取消</GlassButton></div>
  </div>
}
