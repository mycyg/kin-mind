/** Work conversations Kin can look up in WeChat, and the events she follows there. */
import { useEffect, useRef, useState } from 'react'
import {
  api, invalidateApi, useApi, type WeChatArchiveConversation as Conversation,
  type WeChatArchiveEvent as ArchiveEvent, type WeChatArchiveEventDetail as EventDetail,
  type WeChatArchivePublicConfig as Config, type WeChatArchiveStatus,
} from './api.js'
import { PathPicker } from './PathPicker.js'
import { ChevronDown } from './icons.js'
import { StaleBanner } from './StaleBanner.js'
import { clock, day } from './time.js'

const ROOT = 'api/kin/wechat-archive'
const ADAPTERS: Record<Config['adapter'], string> = {
  wx4_sqlcipher: '本机微信 4.x 数据库（SQLCipher 4 只读）',
  wxr_sqlite: 'wxr 导出 SQLite',
  wx4_dir: '已解密 4.x 目录',
  moect_sqlite: 'Moect 导出 SQLite',
}
const TIERS = [
  { id: 'off', label: '关闭' }, { id: 'query', label: '按需可查' }, { id: 'memory', label: '事件化记忆' },
] as const
const STATES: Record<string, string> = { ongoing: '进行中', pending: '待处理', resolved: '已解决', archived: '已归档' }
const when = (at: string) => `${day(at)} ${clock(at)}`
const safeError = (message: string) => message.replace(/[a-f0-9]{64}/gi, '（密钥已隐藏）')

function useAction() {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string>()
  const [note, setNote] = useState<string>()
  const reset = () => { setProblem(undefined); setNote(undefined) }
  const run = async (action: () => Promise<void>, success?: string) => {
    if (busy) return
    reset()
    setBusy(true)
    try {
      await action()
      setNote(success)
    } catch (reason) {
      setProblem(safeError(reason instanceof Error ? reason.message : String(reason)))
    } finally {
      setBusy(false)
    }
  }
  const feedback = problem ? <p role="alert" className="kin-error">{problem}</p>
    : note ? <span role="status" className="kin-dim">{note}</span> : null
  return { busy, run, reset, feedback }
}

export function WeChatArchive() {
  const config = useApi<{ config: Config }>(`${ROOT}/config`)
  const status = useApi<{ status: WeChatArchiveStatus }>(`${ROOT}/status`, 30_000)
  const [showChats, setShowChats] = useState(false)
  const [showEvents, setShowEvents] = useState(false)
  const [eventStatus, setEventStatus] = useState('')
  const [search, setSearch] = useState('')
  const query = search.trim()
  const filter = (eventStatus ? '&status=' + eventStatus : '') + (query ? '&query=' + encodeURIComponent(query) : '')
  const chats = useApi<{ conversations: Conversation[] }>(showChats ? `${ROOT}/conversations` : undefined)
  const events = useApi<{ events: ArchiveEvent[] }>(showEvents ? `${ROOT}/events?limit=30${filter}` : undefined)
  // A sync or organization request can outlast the filter it started under.
  const reloadEvents = useRef(events.reload)
  useEffect(() => { reloadEvents.current = events.reload }, [events.reload])
  const rows = events.data?.events ?? []
  const sync = useAction()
  const organize = useAction()
  const current = status.data?.status
  const stats = current?.stats
  const isSyncing = sync.busy || current?.syncing === true
  const refresh = () => {
    invalidateApi(`${ROOT}/conversations`)
    invalidateApi(`${ROOT}/events`)
    return Promise.all([status.reload(), chats.reload(), reloadEvents.current()])
  }

  return (
    <section className="kin-card" style={{ overflowWrap: 'anywhere' }}>
      <div className="kin-card-bar">
        <div className="kin-channel-head">
          <h3 className="kin-card-title">微信工作上下文</h3>
          {current ? (
            <span className="kin-pill" data-state={!current.enabled ? 'stopped' : current.ready ? 'connected' : 'login-required'}>
              {!current.enabled ? '未启用' : current.ready ? '已就绪' : '未就绪'}
            </span>
          ) : null}
        </div>
        <button type="button" className="kin-btn" disabled={isSyncing} onClick={() => void sync.run(async () => {
          await api(`${ROOT}/sync`, {})
          await refresh()
        })}>{isSyncing ? '同步中…' : '立即同步'}</button>
      </div>
      <p className="kin-hint">平常聊天不主动浮现，避免污染 Kin 主记忆底色；工作、探索或你问起时通过专用接口按需查阅，支持增量事件化与历史穿透。</p>
      {current && stats ? (
        <div className="kin-channel-head">
          <span className="kin-pill">{current.last_sync_at ? `上次同步 ${when(current.last_sync_at)}` : '尚未同步'}</span>
          {current.last_eventize_at ? <span className="kin-pill">上次整理 {when(current.last_eventize_at)}</span> : null}
          {typeof stats.pending_episodes === 'number' && stats.pending_episodes > 0
            ? <span className="kin-pill">待整理片段 {stats.pending_episodes}</span> : null}
          <span className="kin-pill">按需可查 {stats.conversations_query}</span>
          <span className="kin-pill">事件化记忆 {stats.conversations_memory}</span>
          <span className="kin-pill">活跃事件 {stats.events_ongoing}</span>
          <span className="kin-pill">消息索引 {stats.messages_indexed.toLocaleString()}</span>
        </div>
      ) : null}
      {sync.feedback}
      {current?.last_error ? <StaleBanner label="上次同步出错了" error={safeError(current.last_error)} /> : null}
      {status.error ? <StaleBanner label="同步状态没读出来" error={safeError(status.error)} retry={status.reload} /> : null}
      {config.error ? <StaleBanner label="配置没读出来" error={safeError(config.error)} retry={config.reload} /> : null}
      {config.data?.config ? <ArchiveConfig initial={config.data.config} onSaved={refresh} />
        : !config.error ? <p className="kin-quiet">正在读取微信配置…</p> : null}

      <div className="kin-imp-drawer">
        <button type="button" className="kin-imp-drawer-toggle" aria-expanded={showChats} onClick={() => setShowChats(!showChats)}>
          <span className="kin-imp-drawer-title"><ChevronDown size={14} className={showChats ? 'kin-rot' : undefined} />会话白名单</span>
          {stats ? <span className="kin-dim">已授权 {stats.conversations_query + stats.conversations_memory} / {stats.conversations_total}</span> : null}
        </button>
        {showChats ? <Conversations chats={chats} onChanged={refresh} onScanned={status.reload} /> : null}
      </div>
      <div className="kin-imp-drawer">
        <button type="button" className="kin-imp-drawer-toggle" aria-expanded={showEvents} onClick={() => setShowEvents(!showEvents)}>
          <span className="kin-imp-drawer-title"><ChevronDown size={14} className={showEvents ? 'kin-rot' : undefined} />近期微信事件</span>
          {stats ? <span className="kin-dim">共 {stats.events_total} 件</span> : null}
        </button>
        {showEvents ? (
          <>
            <div className="kin-inline-form">
              <input type="search" placeholder="搜索事件标题或内容" aria-label="搜索事件标题或内容" value={search}
                onChange={(e) => setSearch(e.target.value)} />
              <button type="button" className="kin-btn" disabled={organize.busy} onClick={() => void organize.run(async () => {
                await api(`${ROOT}/eventize`, {})
                await refresh()
              }, '已整理')}>{organize.busy ? '整理中…' : '立即整理'}</button>
            </div>
            <div className="kin-channel-head" style={{ marginTop: 8 }}>
              <div role="group" aria-label="事件状态" className="kin-cal-modes" style={{ flexWrap: 'wrap', borderRadius: 16 }}>
                {Object.entries({ '': '全部', ...STATES }).map(([id, label]) => (
                  <button type="button" key={id} aria-pressed={eventStatus === id} onClick={() => setEventStatus(id)}>{label}</button>
                ))}
              </div>
              {organize.feedback}
            </div>
            {events.error ? <StaleBanner label="微信事件没读出来" error={safeError(events.error)} retry={events.reload} /> : null}
            {rows.length ? (
              <ul className="kin-list kin-list-scroll" tabIndex={0}>
                {rows.map((event) => <EventRow key={`${event.event_id}:${event.revision}`} event={event} events={rows} onChanged={refresh} />)}
              </ul>
            ) : !events.error ? <p className="kin-quiet">{!events.data ? '正在读取微信事件…' : filter ? '没找到匹配的事件' : '还没有微信事件'}</p> : null}
          </>
        ) : null}
      </div>
    </section>
  )
}

function Confirm({ label, hint, disabled, onConfirm, onCancel }: {
  label: string; hint: string; disabled: boolean; onConfirm: () => void; onCancel?: () => void
}) {
  const [confirming, setConfirming] = useState(false)
  return confirming ? (
    <span className="kin-channel-head">
      <span className="kin-dim">{hint}</span>
      <button type="button" className="kin-link kin-channel-danger" disabled={disabled}
        onClick={() => { setConfirming(false); onConfirm() }}>确认{label}</button>
      <button type="button" className="kin-link" onClick={() => setConfirming(false)}>取消</button>
    </span>
  ) : (
    <>
      <button type="button" className="kin-link" disabled={disabled} onClick={() => setConfirming(true)}>{label}</button>
      {onCancel ? <button type="button" className="kin-link" disabled={disabled} onClick={onCancel}>取消</button> : null}
    </>
  )
}

function ArchiveConfig({ initial, onSaved }: { initial: Config; onSaved: () => void }) {
  const [draft, setDraft] = useState<Config>()
  const config = draft ?? initial
  const { adapter, multimodal, eventizeMinutes = 30 } = config
  const directory = adapter === 'wx4_sqlcipher' || adapter === 'wx4_dir'
  const keyInput = useRef<HTMLInputElement>(null)
  const { busy, run, reset, feedback } = useAction()
  const edit = (change: Partial<Config>) => {
    setDraft({ ...config, ...change })
    reset()
  }
  const save = (clearKey = false) => run(async () => {
    // The password lives only in the input. A blank field leaves the local key alone.
    const keyHex = keyInput.current?.value.trim()
    const body = clearKey ? { clearKey: true } : {
      enabled: config.enabled, adapter, mediaDir: config.mediaDir.trim(),
      ...(directory ? { dbDir: config.dbDir.trim() } : { dbPath: config.dbPath.trim() }),
      pollMinutes: config.pollMinutes, eventizeMinutes, backfillDays: config.backfillDays,
      eventizeEnabled: config.eventizeEnabled, multimodal,
      ...(adapter === 'wx4_sqlcipher' && keyHex ? { keyHex } : {}),
    }
    const result = await api<{ saved: true; config: Config }>(`${ROOT}/config`, body)
    if (keyInput.current) keyInput.current.value = ''
    setDraft(clearKey ? { ...config, hasKey: result.config.hasKey } : result.config)
    invalidateApi(`${ROOT}/config`)
    onSaved()
  }, clearKey ? '密钥已清除' : '配置已保存')

  const toggle = (label: string, value: boolean, change: (next: boolean) => void, hint?: string) => (
    <div className="kin-switch-row">
      <div><p>{label}</p>{hint ? <span className="kin-dim">{hint}</span> : null}</div>
      <button type="button" className="kin-switch" role="switch" aria-checked={value} aria-label={label}
        onClick={() => change(!value)} />
    </div>
  )

  return (
    <form className="kin-channel kin-channel-form" onSubmit={(e) => { e.preventDefault(); void save() }}>
      <fieldset disabled={busy} style={{ border: 0, minWidth: 0, margin: 0, padding: 0 }}>
        <legend className="kin-lane-title">数据源与密钥</legend>
        {toggle('启用微信工作上下文', config.enabled, (enabled) => edit({ enabled }))}
        <label className="kin-inline-form">
          <span>数据源模式</span>
          <select value={adapter} onChange={(e) => edit({ adapter: e.target.value as Config['adapter'] })}>
            {Object.entries(ADAPTERS).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <div className="kin-inline-form">
          <span>{directory ? '数据库目录' : '数据库文件'}</span>
          <PathPicker key={adapter} kind={directory ? 'directory' : 'file'} purpose="wechat-db"
            buttonLabel={directory ? '选择文件夹' : '选择数据库文件'}
            inputProps={{ spellCheck: false, 'aria-label': directory ? '数据库目录' : '数据库文件' }}
            value={directory ? config.dbDir : config.dbPath}
            placeholder={directory ? '微信 4.x 数据库所在的目录' : '导出的 SQLite 文件路径'}
            onChange={path => edit(directory ? { dbDir: path } : { dbPath: path })} />
        </div>
        <div className="kin-inline-form">
          <span>媒体目录</span>
          <PathPicker kind="directory" purpose="browse-dir" value={config.mediaDir}
            inputProps={{ spellCheck: false, 'aria-label': '媒体目录' }}
            placeholder="可选，用于匹配 msg/file 明文文件与图片" onChange={mediaDir => edit({ mediaDir })} />
        </div>
        {adapter === 'wx4_sqlcipher' ? (
          <>
            <label className="kin-inline-form">
              <span>数据库密钥</span>
              <input type="password" ref={keyInput} autoComplete="off" spellCheck={false} pattern="[a-fA-F0-9]{64}"
                placeholder="64 位十六进制密钥，仅保存为本机 0600 文件，不回显" onChange={reset} />
            </label>
            {config.hasKey ? (
              <div className="kin-channel-actions">
                <span className="kin-pill" data-state="connected">密钥已配置（仅本地 0600 保存）</span>
                <Confirm label="清除密钥" hint="清除后需要重新填写才能读取加密数据库。" disabled={busy} onConfirm={() => void save(true)} />
              </div>
            ) : null}
          </>
        ) : null}
        <div className="kin-accounts">
          <label>同步间隔（分钟）
            <input className="kin-field" type="number" min={2} max={60} required value={config.pollMinutes || ''}
              onChange={(e) => edit({ pollMinutes: e.target.valueAsNumber })} />
          </label>
          <label>事件整理间隔（分钟）
            <input className="kin-field" type="number" min={10} max={240} required value={eventizeMinutes || ''}
              onChange={(e) => edit({ eventizeMinutes: e.target.valueAsNumber })} />
          </label>
          <label>首次回溯（天）
            <input className="kin-field" type="number" min={1} max={365} required value={config.backfillDays || ''}
              onChange={(e) => edit({ backfillDays: e.target.valueAsNumber })} />
          </label>
          <label>图片每日上限
            <input className="kin-field" type="number" min={0} required
              value={Number.isNaN(multimodal.imageDailyLimit) ? '' : multimodal.imageDailyLimit}
              onChange={(e) => edit({ multimodal: { ...multimodal, imageDailyLimit: e.target.valueAsNumber } })} />
          </label>
        </div>
        {toggle('启用增量事件化管理', config.eventizeEnabled, (eventizeEnabled) => edit({ eventizeEnabled }),
          '只跟进选了「事件化记忆」的会话，按整理间隔自动更新进展和未决项。')}
        {toggle('语音转写', multimodal.voiceAsr, (voiceAsr) => edit({ multimodal: { ...multimodal, voiceAsr } }),
          '将语音发给 DeepSeek 云端转写（ASR）')}
        {toggle('明文图片摘要', multimodal.imageVision, (imageVision) => edit({ multimodal: { ...multimodal, imageVision } }),
          '交给 Kin 的视觉模型（VLM）生成摘要')}
        {toggle('关联文件摘录', multimodal.fileExcerpt, (fileExcerpt) => edit({ multimodal: { ...multimodal, fileExcerpt } }))}
      </fieldset>
      <div className="kin-row-end">
        {feedback}
        <button type="submit" className="kin-btn" data-primary="" disabled={busy}>{busy ? '保存中…' : '保存配置'}</button>
      </div>
    </form>
  )
}

function Conversations({ chats, onChanged, onScanned }: {
  chats: ReturnType<typeof useApi<{ conversations: Conversation[] }>>
  onChanged: () => Promise<unknown>
  onScanned: () => void
}) {
  const [search, setSearch] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [scanning, setScanning] = useState(false)
  const query = search.trim().toLowerCase()
  const rows = (chats.data?.conversations ?? []).filter((chat) => chat.display_name.toLowerCase().includes(query))
  const visible = expanded ? rows : rows.slice(0, 8)
  const scan = () => {
    setScanning(true)
    void chats.reload(`${ROOT}/conversations?refresh=1`).then(() => onScanned()).finally(() => setScanning(false))
  }

  return (
    <>
      <div className="kin-inline-form">
        <input type="search" aria-label="搜索群名或联系人" placeholder="搜索群名或联系人" value={search}
          onChange={(e) => { setSearch(e.target.value); setExpanded(false) }} />
        <button type="button" className="kin-btn" disabled={scanning} onClick={scan}>{scanning ? '刷新中…' : '刷新会话列表'}</button>
      </div>
      {chats.error ? <StaleBanner label="会话列表没刷新出来" error={safeError(chats.error)} retry={scan} /> : null}
      {visible.length ? (
        <ul className="kin-list kin-list-scroll" tabIndex={0}>
          {visible.map((chat) => <ConversationRow key={chat.conv_id} chat={chat} onChanged={onChanged} />)}
        </ul>
      ) : !chats.error ? (
        <p className="kin-quiet">{!chats.data ? '正在读取会话…' : query ? '没找到匹配的群聊或联系人' : '还没有会话，保存数据源后刷新会话列表。'}</p>
      ) : null}
      {rows.length > 8 ? (
        <button type="button" className="kin-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : `展开全部（${rows.length} 个会话）`}
        </button>
      ) : null}
    </>
  )
}

function ConversationRow({ chat, onChanged }: { chat: Conversation; onChanged: () => Promise<unknown> }) {
  const { busy, run, feedback, reset } = useAction()
  const [editing, setEditing] = useState(false)
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const convId = chat.conv_id
  const changeTier = (tier: Conversation['tier']) => run(async () => {
    await api(`${ROOT}/tier`, { convId, tier })
    setEditing(false)
    await onChanged()
  })
  const backfill = () => run(async () => {
    await api(`${ROOT}/backfill`, { convId, start, end })
    setEditing(false)
    await onChanged()
  }, '已提交历史补建')
  const purge = () => run(async () => {
    await api(`${ROOT}/purge`, { convId })
    setEditing(false)
    await onChanged()
  }, '已清除')

  return (
    <li>
      <div className="kin-channel-head">
        <span>{chat.display_name}</span>
        <span className="kin-tag">{chat.kind === 'group' ? '群聊' : '私聊'}</span>
        <span className="kin-dim">{chat.message_count.toLocaleString()} 条 · {chat.last_message_at ? when(chat.last_message_at) : '暂无消息时间'}</span>
      </div>
      <div className="kin-channel-head" style={{ marginTop: 6 }}>
        <div className="kin-cal-modes" role="group" aria-label={`${chat.display_name} 的授权范围`}>
          {TIERS.map(({ id, label }) => (
            <button key={id} type="button" aria-pressed={chat.tier === id} disabled={busy || chat.tier === id}
              onClick={() => void changeTier(id)}>{label}</button>
          ))}
        </div>
        {chat.tier !== 'off' ? (
          <>
            <button type="button" className="kin-link" aria-expanded={editing} disabled={busy}
              onClick={() => { reset(); setEditing(!editing) }}>{editing ? '取消补建' : '补建历史'}</button>
            <Confirm label="清除" hint="清除 Kin 中这个会话的归档？" disabled={busy} onConfirm={() => void purge()} />
          </>
        ) : null}
        {feedback}
      </div>
      {chat.tier !== 'off' && editing ? (
        <form className="kin-inline-form" style={{ flexWrap: 'wrap' }} onSubmit={(e) => {
          e.preventDefault()
          if (start && end && start <= end) void backfill()
        }}>
          <label className="kin-dim">起始日期 <input type="date" required value={start} max={end || undefined}
            onChange={(e) => setStart(e.target.value)} /></label>
          <label className="kin-dim">结束日期 <input type="date" required value={end} min={start || undefined}
            onChange={(e) => setEnd(e.target.value)} /></label>
          <button type="submit" className="kin-btn" data-primary="" disabled={busy || !start || !end || start > end}>
            {busy ? '提交中…' : '确认补建'}
          </button>
        </form>
      ) : null}
    </li>
  )
}

function EventRow({ event, events, onChanged }: {
  event: ArchiveEvent; events: ArchiveEvent[]; onChanged: () => Promise<unknown>
}) {
  const { busy, run, feedback, reset } = useAction()
  const [detail, setDetail] = useState<EventDetail>()
  const [form, setForm] = useState<'edit' | 'merge'>()
  const eventId = event.event_id
  const targets = events.filter((item) => item.event_id !== eventId)
  const current = detail ?? event
  const timeline = [...(current.timeline ?? [])].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const latest = timeline.at(-1)
  const open = (edit = false) => run(async () => {
    // The list can contain just a preview. Only edit the complete timeline.
    if (!detail) {
      const result = await api<{ event: EventDetail | null }>(`${ROOT}/event?eventId=${encodeURIComponent(eventId)}`)
      if (!result.event) throw new Error('这条微信事件已不存在。')
      setDetail(result.event)
    }
    if (edit) setForm('edit')
  })
  const cancel = () => { reset(); setForm(undefined) }
  const change = (path: string, body: unknown) => run(async () => {
    await api(`${ROOT}/${path}`, body)
    setForm(undefined)
    setDetail(undefined)
    await onChanged()
  })
  return (
    <li>
      <div className="kin-channel-head">
        <span className="kin-lane-title">{current.title}</span>
        <span className="kin-pill" data-state={current.status === 'ongoing' ? 'connected' : 'stopped'}>
          {STATES[current.status] ?? current.status}
        </span>
        <span className="kin-dim">第 {current.revision} 版 · {when(current.last_at)}</span>
      </div>
      {!form ? (
        <>
          {current.summary ? <p className="kin-channel-reason">{current.summary}</p> : null}
          {!detail && latest ? <p className="kin-hint" style={{ overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
            最新进展 · {latest.note}
          </p> : null}
          {current.open_items.length ? <p className="kin-hint">未决项 · {current.open_items.join('、')}</p> : null}
          {current.related_files.length ? <p className="kin-hint">关联文件 · {current.related_files.map((file) => file.split(/[\\/]/).pop()).join('、')}</p> : null}
          <div className="kin-channel-actions">
            <button type="button" className="kin-link" aria-expanded={!!detail} disabled={busy}
              onClick={() => detail ? setDetail(undefined) : void open()}>{detail ? '收起' : '展开详情'}</button>
            <button type="button" className="kin-link" disabled={busy} onClick={() => void open(true)}>编辑</button>
            {targets.length ? <button type="button" className="kin-link" disabled={busy}
              onClick={() => { reset(); setForm('merge') }}>合并到…</button> : null}
            <Confirm label="删除" hint="删除后，后续同步也不会恢复这条事件。" disabled={busy}
              onConfirm={() => void change('purge', { eventId })} />
          </div>
          {detail ? (
            <>
              <p className="kin-lane-title">时间进展</p>
              {timeline.length ? <ProgressList entries={timeline} /> : <p className="kin-quiet">暂无进展</p>}
              {detail.key_decisions?.length ? <p className="kin-hint">关键决定 · {detail.key_decisions.join('、')}</p> : null}
              {detail.conv_names?.length ? <p className="kin-hint">相关会话 · {detail.conv_names.join('、')}</p> : null}
            </>
          ) : null}
        </>
      ) : null}
      {form === 'edit' && detail ? <EventEditor event={detail} timeline={timeline} busy={busy} onCancel={cancel}
        onSave={(body) => void change('event/update', body)} /> : null}
      {form === 'merge' ? <EventMerge targets={targets} busy={busy} onCancel={cancel}
        onMerge={(targetEventId, progressNote) => void change('event/merge', {
          targetEventId, sourceEventIds: [eventId], ...(progressNote ? { progressNote } : {}),
        })} /> : null}
      {feedback}
    </li>
  )
}

type Timeline = NonNullable<ArchiveEvent['timeline']>

function ProgressList({ entries, onRemove }: { entries: Timeline; onRemove?: (index: number) => void }) {
  return (
    <ol className="kin-list" aria-label="时间进展">
      {entries.map((entry, i) => (
        <li key={i}>
          <div className="kin-channel-head">
            <time className="kin-dim" dateTime={entry.at}>{when(entry.at)}</time>
            {entry.conv_name ? <span className="kin-tag">{entry.conv_name}</span> : null}
            {onRemove ? <button type="button" className="kin-link kin-channel-danger" onClick={() => onRemove(i)}>移除</button> : null}
          </div>
          {entry.note}
        </li>
      ))}
    </ol>
  )
}

const lines = (value: string) => value.split('\n').map((line) => line.trim()).filter(Boolean)

function EventEditor({ event, timeline, busy, onCancel, onSave }: {
  event: EventDetail; timeline: Timeline; busy: boolean; onCancel: () => void; onSave: (body: unknown) => void
}) {
  const [title, setTitle] = useState(event.title)
  const [status, setStatus] = useState(event.status)
  const [summary, setSummary] = useState(event.summary)
  const [decisions, setDecisions] = useState(event.key_decisions?.join('\n') ?? '')
  const [items, setItems] = useState(event.open_items.join('\n'))
  const [entries, setEntries] = useState(timeline)
  const [progress, setProgress] = useState('')
  return (
    <form className="kin-channel-form" onSubmit={(e) => {
      e.preventDefault()
      if (busy || !title.trim()) return
      const note = progress.trim()
      onSave({
        eventId: event.event_id, title: title.trim(), status, summary: summary.trim(),
        keyDecisions: lines(decisions), openItems: lines(items), timeline: entries,
        ...(note ? { addProgress: { note } } : {}),
      })
    }}>
      <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
        <label className="kin-inline-form"><span>标题</span>
          <input required value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label className="kin-inline-form"><span>状态</span>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            {Object.entries(STATES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <label className="kin-inline-form"><span>摘要</span>
          <textarea className="kin-imp-textarea" rows={3} value={summary} onChange={(e) => setSummary(e.target.value)} />
        </label>
        <label className="kin-inline-form"><span>关键决定</span>
          <textarea className="kin-imp-textarea" rows={2} placeholder="每行一条" value={decisions} onChange={(e) => setDecisions(e.target.value)} />
        </label>
        <label className="kin-inline-form"><span>未决项</span>
          <textarea className="kin-imp-textarea" rows={2} placeholder="每行一条" value={items} onChange={(e) => setItems(e.target.value)} />
        </label>
        {entries.length ? <ProgressList entries={entries} onRemove={(index) => setEntries(entries.filter((_, i) => i !== index))} /> : null}
        <label className="kin-inline-form"><span>补充时间进展</span>
          <input type="text" value={progress} onChange={(e) => setProgress(e.target.value)} />
        </label>
        <div className="kin-row-end">
          <button type="button" className="kin-link" onClick={onCancel}>取消</button>
          <button type="submit" className="kin-btn" data-primary="" disabled={busy || !title.trim()}>{busy ? '保存中…' : '保存'}</button>
        </div>
      </fieldset>
    </form>
  )
}

function EventMerge({ targets, busy, onCancel, onMerge }: {
  targets: ArchiveEvent[]; busy: boolean; onCancel: () => void; onMerge: (target: string, note: string) => void
}) {
  const [targetId, setTargetId] = useState(targets[0]?.event_id)
  const [note, setNote] = useState('')
  const target = targets.find((item) => item.event_id === targetId)
  return (
    <form className="kin-channel-form" onSubmit={(e) => e.preventDefault()}>
      <label className="kin-inline-form"><span>合并到</span>
        <select value={targetId} disabled={busy} onChange={(e) => setTargetId(e.target.value)}>
          {targets.map((item) => <option key={item.event_id} value={item.event_id}>{item.title}</option>)}
        </select>
      </label>
      <label className="kin-inline-form"><span>合并说明</span>
        <input type="text" placeholder="可选" value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} />
      </label>
      <div className="kin-channel-actions">
        <Confirm key={targetId} label="合并" hint={`将这条事件合并到「${target?.title}」？`} disabled={busy || !target} onCancel={onCancel}
          onConfirm={() => onMerge(targetId, note.trim())} />
      </div>
    </form>
  )
}
