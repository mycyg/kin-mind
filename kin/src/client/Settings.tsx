/** KIN's settings, on her own page: who she is, which models she speaks and works with, which inner-life parts are on. */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { api, invalidateApi, useApi, type Feature, type McpBridgeEdit, type McpBridgeStatus, type Route, type Settings as Data, type TraitItem, type WorkspaceWatchStatus } from './api.js'
import type { AppearanceData } from './api.js'
import { AppearanceSettings } from './AppearanceSettings.js'
import { PathPicker } from './PathPicker.js'
import { Channels } from './Channels.js'
import { Health } from './Health.js'
import { Bell, Close, Grip } from './icons.js'
import { ContactRules, People } from './People.js'
import { OrchestratorSettings, useOrchestratorEditor } from './steward/OrchestratorSettings.js'
import { Permission } from './steward/Permission.js'
import { TalkSettings } from './Talk.js'
import { StaleBanner } from './StaleBanner.js'
import { WeChatArchive } from './WeChatArchive.js'
import { ago } from './time.js'

type Lane = keyof Data['models']['lanes']
type Catalog = Data['models']['catalog']
export type SettingsTab = 'her' | 'appearance' | 'models' | 'connect' | 'health'

const TABS: { id: SettingsTab; label: string }[] = [
  { id: 'her', label: '她自己' },
  { id: 'appearance', label: '外观' },
  { id: 'models', label: '模型与权限' },
  { id: 'connect', label: '消息与人' },
  { id: 'health', label: '健康检查' },
]

const LANES: { lane: Lane; title: string; hint: string; answered: string }[] = [
  { lane: 'chat', title: '聊天的她', hint: '回你消息时用，挑有感情、会说话的', answered: '刚刚是它在和你说话' },
  { lane: 'task', title: '做事的她', hint: '帮手、探索、心跳和后台整理用，挑稳、能干活的', answered: '刚刚是它在做事' },
]

// How hard a route thinks before answering. Unset, the chat lane thinks lightly (models.ts).
const EFFORTS: Record<string, string> = {
  off: '不想', none: '不想', minimal: '极简', low: '少想', medium: '想一想', high: '多想', xhigh: '极深想', max: '使劲想',
}

function formatIdleDuration(ms: number | undefined): string {
  const valid = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : 60 * 60_000
  const minutes = Math.max(1, Math.round(valid / 60_000))
  return minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`
}

const FEATURES: { key: Feature; title: string; hint: string; defaultOn?: boolean }[] = [
  { key: 'dreams', title: '会做梦', hint: '安静的夜里她也许会做个梦，第二天还记得' },
  { key: 'diary_replies', title: '日记可以回复', hint: '你可以在她的日记下面回她，她会读到' },
  { key: 'sealed_entries', title: '时光信与暗房', hint: '写一封到某天才能拆的信；她也能把日记锁到某天' },
  { key: 'anniversaries', title: '记得纪念日', hint: '记得你们之间重要的日子' },
  { key: 'window_notes', title: '这一段的我们', hint: '一段聊天过去后，她给这一段写个小记' },
  { key: 'recall_admission', title: '记忆精准把关', hint: '用本地向量与精排模型筛掉不沾边的旧事，每轮只带最相关的几条' },
  {
    key: 'person_impressions',
    title: '人物印象卡',
    hint: '后台为每个人整理 800 字以内的常驻印象（持久事实、关键日期、近期状态与检索线索），新会话首轮带入不重复占上下文；更多旧事仍去记忆库找',
    defaultOn: true,
  },
]

export function Settings({ tabRequest, appearance, onAppearanceChange, onAppearancePreview }: {
  tabRequest?: { tab: SettingsTab; id: number }
  appearance?: AppearanceData
  onAppearanceChange?: (next: AppearanceData) => void
  onAppearancePreview?: (draft: AppearanceData | null) => void
} = {}) {
  const orchEditor = useOrchestratorEditor()
  const { data, error, reload } = useApi<Data>('api/kin/settings')
  const [tab, setTab] = useState<SettingsTab>(tabRequest?.tab ?? 'her')
  const [refreshing, setRefreshing] = useState(false)
  useEffect(() => {
    if (tabRequest) setTab(tabRequest.tab)
  }, [tabRequest?.id, tabRequest?.tab])
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  useEffect(() => {
    tabRefs.current[tab]?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
  }, [tab, !!data])
  const onTabKeyDown = (index: number, event: KeyboardEvent) => {
    const move = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : event.key === 'Home' ? -index : event.key === 'End' ? TABS.length - 1 - index : 0
    if (!move) return
    event.preventDefault()
    const next = TABS[(index + move + TABS.length) % TABS.length]!
    setTab(next.id)
    tabRefs.current[next.id]?.focus()
  }
  const refreshCatalog = () => {
    setRefreshing(true)
    void reload('api/kin/settings?refresh=1').finally(() => setRefreshing(false))
  }
  const head = (
    <header className="kin-collection-head">
      <h2>设置</h2>
      <span>她的偏好、外观、模型与消息</span>
    </header>
  )
  if (!data) {
    if (error) {
      return (
        <div className="kin-scroll kin-settings">
          {head}
          <p className="kin-quiet" role="alert">
            设置没读出来：{error}{' '}
            <button type="button" className="kin-link" onClick={() => void reload()}>重试</button>
          </p>
        </div>
      )
    }
    return (
      <div className="kin-scroll kin-settings kin-skeletons" aria-label="正在读取设置">
        {head}
        <div className="kin-card kin-skeleton-card">
          <span className="kin-skeleton-line" style={{ width: '26%' }} />
          <span className="kin-skeleton-line" style={{ width: '92%' }} />
          <span className="kin-skeleton-line" style={{ width: '80%' }} />
        </div>
        <div className="kin-card kin-skeleton-card">
          <span className="kin-skeleton-line" style={{ width: '34%' }} />
          <span className="kin-skeleton-line" style={{ width: '72%' }} />
        </div>
      </div>
    )
  }
  return (
    <div className="kin-scroll kin-settings">
      {head}
      {error ? <StaleBanner error={error} retry={reload} label="设置暂时没刷新出来" /> : null}
      <div className="kin-tabs" style={{ '--kin-tab-count': TABS.length } as React.CSSProperties} role="tablist" aria-label="设置分类">
        {TABS.map((item, index) => (
          <button key={item.id} ref={(el) => { tabRefs.current[item.id] = el }}
            id={`kin-settings-tab-${item.id}`} type="button" role="tab" className="kin-tab"
            aria-selected={tab === item.id} aria-controls={`kin-settings-panel-${item.id}`}
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => setTab(item.id)} onKeyDown={(e) => onTabKeyDown(index, e)}>
            {item.label}
          </button>
        ))}
      </div>
      {tab === 'her' ? (
        <div role="tabpanel" id="kin-settings-panel-her" aria-labelledby="kin-settings-tab-her" className="kin-tabpanel">
          <Persona text={data.persona} onSaved={() => { invalidateApi('api/kin/settings'); void reload() }} />
          <SelfPortrait />
          <Features features={data.features} onSaved={reload} />
          <RhythmSettings />
          <TalkSettings />
        </div>
      ) : null}
      {tab === 'appearance' ? (
        <div role="tabpanel" id="kin-settings-panel-appearance" aria-labelledby="kin-settings-tab-appearance" className="kin-tabpanel">
          <AppearanceSettings value={appearance} onSaved={onAppearanceChange} onPreview={onAppearancePreview} />
        </div>
      ) : null}
      {tab === 'models' ? (
        <div role="tabpanel" id="kin-settings-panel-models" aria-labelledby="kin-settings-tab-models" className="kin-tabpanel">
          <section className="kin-card">
            <div className="kin-card-bar">
              <h3 className="kin-card-title">她用的模型</h3>
              <button type="button" className="kin-btn" disabled={refreshing} onClick={refreshCatalog}>
                {refreshing ? '刷新中…' : '刷新模型目录'}
              </button>
            </div>
            <p className="kin-hint">每条线按顺序试：开始回复前超时或报错，就换下一个。拖动排序；模型的密钥和地址在 DSH 的设置里配。</p>
            {data.models.budget && (
              <p className="kin-hint">
                上下文预算 {data.models.budget.inputWindow.toLocaleString()} tokens，活跃对话约 {data.models.budget.compactAt.toLocaleString()} 时压缩（90%，保护热缓存）；会话静置满 {formatIdleDuration(data.models.budget.idleCompactMs)}且超过 {(data.models.budget.idleCompactAt ?? 168_000).toLocaleString()} tokens 时，由后台做事线自动静默压缩。回复空间另行预留；模型实际容量较小时会提前压缩。
              </p>
            )}
            {LANES.map((lane) => (
              <RouteLane key={lane.lane} {...lane} data={data.models.lanes[lane.lane]} catalog={data.models.catalog} onSaved={reload} />
            ))}
          </section>
          <Permission />
          <OrchestratorSettings editor={orchEditor} />
          <WorkspaceAccess />
        </div>
      ) : null}
      {tab === 'connect' ? (
        <div role="tabpanel" id="kin-settings-panel-connect" aria-labelledby="kin-settings-tab-connect" className="kin-tabpanel">
          <DesktopNotifyCard />
          <Channels />
          <ExternalBridges />
          <WeChatArchive />
          <People />
          <ContactRules />
        </div>
      ) : null}
      {tab === 'health' ? (
        <div role="tabpanel" id="kin-settings-panel-health" aria-labelledby="kin-settings-tab-health" className="kin-tabpanel">
          <Health />
          <p className="kin-footnote">她的心智住在 {data.dataDir}</p>
        </div>
      ) : null}
    </div>
  )
}

const TRAIT_CATEGORIES: Record<string, string> = {
  temperament: '性格', habit: '习惯', habits: '习惯', preference: '偏好', style: '说话方式', value: '在意的事', values: '在意的事', boundary: '分寸',
  relationship_style: '相处方式', expression_habits: '表达习惯', sharing_preferences: '分享倾向', self_description: '自我认识',
  rhythm_preferences: '作息节奏', creative_preferences: '创作偏好', interests: '兴趣', humor: '幽默感', aesthetics: '审美', exploration_preferences: '探索偏好',
}

export const DESKTOP_NOTIFY_MUTE_KEY = 'kin:desktop-notify-muted'
export function isDesktopNotifyMuted(): boolean {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(DESKTOP_NOTIFY_MUTE_KEY) === '1' } catch { return false }
}

function SelfPortrait() {
  const { data, error, reload } = useApi<{ traits: TraitItem[] }>('api/kin/traits', 60_000)
  const [busyId, setBusyId] = useState<string>()
  const [revokingId, setRevokingId] = useState<string>()
  const [revokeReason, setRevokeReason] = useState('')
  const [consolidating, setConsolidating] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [status, setStatus] = useState<string>()
  const [note, setNote] = useState<string>()
  const traits = (data?.traits ?? []).filter((t) => t.status === 'established' || t.status === 'candidate')
  const visible = expanded ? traits : traits.slice(0, 8)

  const revoke = (item: TraitItem, reason?: string) => {
    setBusyId(item.id)
    setNote(undefined)
    const trimmed = reason?.trim()
    void api('api/kin/traits/revoke', { id: item.id, revision: item.revision, text: item.text, ...(trimmed ? { reason: trimmed } : {}) })
      .then(() => {
        setRevokingId(undefined)
        setRevokeReason('')
        invalidateApi('api/kin/traits')
        void reload()
      }, (err: Error) => setNote(err.message))
      .finally(() => setBusyId(undefined))
  }

  const consolidate = () => {
    if (consolidating || traits.length < 2) return
    setConsolidating(true)
    setNote(undefined)
    setStatus(undefined)
    void api<{ state?: string; merged?: number; faded_merged?: number; faded_stale?: number; active_remaining?: number }>('api/kin/traits/consolidate', {})
      .then((res) => {
        if (res.state === 'waiting') {
          setStatus('后台正在忙，稍后再试')
          return
        }
        invalidateApi('api/kin/traits')
        void reload()
        const removed = (res.faded_merged ?? 0) + (res.faded_stale ?? 0)
        setStatus(removed > 0 ? `已精简合并 ${removed} 条` : '已经挺精炼啦')
      }, (err: Error) => setNote(err.message))
      .finally(() => setConsolidating(false))
  }

  return (
    <section className="kin-card">
      <div className="kin-card-bar">
        <h3 className="kin-card-title">她眼中的自己 {traits.length ? <span className="kin-dim">· {traits.length}</span> : null}</h3>
        <button type="button" className="kin-btn" disabled={consolidating || traits.length < 2} onClick={consolidate}>
          {consolidating ? '整理中…' : '整理精简'}
        </button>
      </div>
      <p className="kin-hint">她平时攒下的自我认识，攒多了会在后台定期自动合并精简；哪条走偏了也可以撤掉。</p>
      {!data ? (
        error ? (
          <p className="kin-error">
            没读出来：{error}{' '}
            <button type="button" className="kin-link" onClick={() => void reload()}>重试</button>
          </p>
        ) : <p className="kin-quiet">正在听她介绍自己…</p>
      ) : (
        <>
          {error ? <StaleBanner error={error} retry={reload} label="自我认识暂时没刷新出来" /> : null}
          {!traits.length ? <p className="kin-quiet">她还在慢慢认识自己</p> : (
            <>
              <ul className="kin-list kin-list-scroll" tabIndex={0}>
                {visible.map((t) => (
                  <li key={t.id} className="kin-trait-item">
                    <div className="kin-trait-row">
                      <div className="kin-trait-body">
                        <span className="kin-tag">{TRAIT_CATEGORIES[t.category] ?? t.category}</span>
                        <span>{t.text}</span>
                        <span className="kin-dim"> · {t.status === 'established' ? '已成型' : '还在想'}</span>
                      </div>
                      <button type="button" className="kin-link kin-trait-revoke" disabled={busyId === t.id}
                        onClick={() => {
                          if (revokingId === t.id) { setRevokingId(undefined); setRevokeReason('') }
                          else { setRevokingId(t.id); setRevokeReason('') }
                        }}>
                        {busyId === t.id ? '撤回中…' : revokingId === t.id ? '收起' : '不是这样'}
                      </button>
                    </div>
                    {revokingId === t.id ? (
                      <div className="kin-inline-form">
                        <input value={revokeReason} placeholder="可选：说说哪里不像现在的她（留空也可直接撤回）" aria-label="撤回原因"
                          onChange={(e) => setRevokeReason(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) revoke(t, revokeReason); if (e.key === 'Escape') setRevokingId(undefined) }} />
                        <button type="button" className="kin-btn" data-primary="" disabled={busyId === t.id} onClick={() => revoke(t, revokeReason)}>确认撤回</button>
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
              {traits.length > 8 ? (
                <p className="kin-footnote">
                  <button type="button" className="kin-link" onClick={() => setExpanded(!expanded)}>
                    {expanded ? '收起' : `展开全部（${traits.length} 条）`}
                  </button>
                </p>
              ) : null}
            </>
          )}
        </>
      )}
      {status ? <p className="kin-hint">{status}</p> : null}
      {note ? <p className="kin-error">{note}</p> : null}
    </section>
  )
}

function DesktopNotifyCard() {
  const supported = typeof Notification !== 'undefined'
  const [perm, setPerm] = useState<NotificationPermission>(supported ? Notification.permission : 'denied')
  const [muted, setMuted] = useState<boolean>(isDesktopNotifyMuted)
  const ask = async () => {
    if (!supported) return
    const next = await Notification.requestPermission()
    setPerm(next)
  }
  const toggleMute = () => {
    const next = !muted
    setMuted(next)
    try { localStorage.setItem(DESKTOP_NOTIFY_MUTE_KEY, next ? '1' : '0') } catch { /* ignore storage restrictions */ }
  }
  return (
    <section className="kin-card">
      <h3 className="kin-card-title"><Bell size={15} /> 桌面轻通知</h3>
      <div className="kin-switch-row">
        <div>
          <p>{perm === 'granted' ? (muted ? '已暂时静音通知' : '已开启通知') : perm === 'denied' ? '通知已被关闭' : '窗口在后台时提醒你'}</p>
          <span className="kin-dim">
            {!supported ? '当前环境不支持桌面通知'
              : perm === 'granted' ? (muted ? '浏览器已授权，但应用内已暂时静音；打开开关即可恢复提醒' : '你没看着桌面窗口时，她发来消息会轻轻弹出通知')
              : perm === 'denied' ? '如需开启，请在浏览器或系统通知设置里允许本页面通知'
              : '只有当你切走窗口、她主动找你或回复完成时才轻声提醒'}
          </span>
        </div>
        {supported && perm === 'granted' ? (
          <button type="button" role="switch" aria-checked={!muted} aria-label="开启桌面轻通知" className="kin-switch" onClick={toggleMute} />
        ) : supported && perm !== 'denied' ? (
          <button type="button" className="kin-btn" data-primary="" onClick={() => void ask()}>允许通知</button>
        ) : null}
      </div>
    </section>
  )
}

function BridgeEditor({ bridge, close, saved }: { bridge: McpBridgeStatus; close(): void; saved(): Promise<void> }) {
  const [urlAction, setUrlAction] = useState<McpBridgeEdit['urlAction']>(bridge.hasUrl ? 'keep' : 'replace')
  const [headerAction, setHeaderAction] = useState(bridge.hasHeaders ? 'keep' : 'clear')
  const [url, setUrl] = useState('')
  const [headers, setHeaders] = useState('')
  const [enabled, setEnabled] = useState(bridge.enabled)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string>()

  const save = async () => {
    const edit: McpBridgeEdit = { id: bridge.id, urlAction, enabled }
    if (urlAction === 'replace') edit.url = url.trim()
    if (urlAction === 'clear' || headerAction === 'clear') edit.clearHeaders = true
    else if (headerAction === 'replace') {
      try {
        const parsed = JSON.parse(headers)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
            Object.values(parsed).some(v => typeof v !== 'string')) throw Error()
        edit.headers = parsed
      } catch { return setProblem('请输入 JSON 对象，每个请求头的值都要用双引号括起来。') }
    }
    setBusy(true)
    setProblem(undefined)
    try {
      await api('api/kin/mcp-bridges', { bridge: edit })
      await saved()
      close()
    } catch (reason) { setProblem((reason as Error).message) }
    finally { setBusy(false) }
  }

  return (
    <div style={{ display: 'grid', gap: 10, paddingBottom: 12 }}>
      <label>连接地址 <select value={urlAction} onChange={event => {
        const action = event.target.value as McpBridgeEdit['urlAction']
        setUrlAction(action)
        setHeaderAction(action === 'keep' && bridge.hasHeaders ? 'keep' : 'clear')
      }}>
        {bridge.hasUrl ? <option value="keep">沿用完整地址</option> : null}
        <option value="replace">替换地址</option>
        {bridge.hasUrl ? <option value="clear">清除地址</option> : null}
      </select></label>
      {urlAction === 'replace' ? <input className="kin-field" type="password" autoComplete="off" aria-label="新的完整地址"
        placeholder="输入完整地址，含路径和必要的认证参数" value={url} onChange={event => setUrl(event.target.value)} /> : null}
      {urlAction === 'clear' ? <p className="kin-hint">清除地址会同时清除请求头并停用这条连接。</p> : <>
        <label>认证请求头 <select value={headerAction} onChange={event => setHeaderAction(event.target.value)}>
          {urlAction === 'keep' && bridge.hasHeaders ? <option value="keep">沿用请求头</option> : null}
          <option value="replace">替换请求头</option>
          <option value="clear">{bridge.hasHeaders ? '清除请求头' : '不使用请求头'}</option>
        </select></label>
        {headerAction === 'replace' ? <input className="kin-field" type="password" autoComplete="off" aria-label="新的认证请求头"
          placeholder="输入 JSON 对象，空对象会清除请求头" value={headers} onChange={event => setHeaders(event.target.value)} /> : null}
        <label><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} /> 启用连接</label>
      </>}
      {problem ? <p className="kin-error">{problem}</p> : null}
      <div className="kin-row-end">
        <button type="button" className="kin-btn" disabled={busy} onClick={close}>取消</button>
        <button type="button" className="kin-btn" data-primary="" disabled={busy || (urlAction === 'replace' && !url.trim())}
          onClick={() => void save()}>{busy ? '保存中…' : '保存连接'}</button>
      </div>
    </div>
  )
}

function ExternalBridges() {
  const { data, error, reload } = useApi<{ bridges: McpBridgeStatus[] }>('api/kin/mcp-bridges', 30_000)
  const [refreshing, setRefreshing] = useState(false)
  const [problem, setProblem] = useState<string>()
  const [editing, setEditing] = useState<string>()
  const bridges = data?.bridges ?? []
  if (!bridges.length && !error && !problem) return null
  const refresh = () => {
    if (refreshing) return
    setRefreshing(true)
    setProblem(undefined)
    void api('api/kin/mcp-bridges/refresh', {})
      .then(() => { invalidateApi('api/kin/mcp-bridges'); return reload() })
      .catch((reason: Error) => setProblem(reason.message))
      .finally(() => setRefreshing(false))
  }
  return (
    <section className="kin-card">
      <div className="kin-card-bar">
        <h3 className="kin-card-title">外部桥接</h3>
        <button type="button" className="kin-btn" disabled={refreshing || !!editing} onClick={refresh}>
          {refreshing ? '刷新中…' : '刷新连接'}
        </button>
      </div>
      <p className="kin-hint">在数据目录的 mcp-bridges.json 中添加连接。这里只显示站点地址，替换地址时请重新填写所需的认证请求头。</p>
      {error ? <StaleBanner error={error} retry={reload} label="桥接状态暂时没刷新出来" /> : null}
      {bridges.map((bridge) => {
        const stateText = !bridge.enabled
          ? '已停用'
          : bridge.connected
            ? `已连接 · ${bridge.toolCount} 个工具`
            : bridge.lastError
              ? '连接异常'
              : '等待首次发现'
        const meta = [
          bridge.url || (bridge.hasUrl ? '已配置地址' : '未配置地址'),
          bridge.hasHeaders ? '已配置请求头' : '',
          bridge.backgroundEnabled ? '后台状态感知已开' : '',
          bridge.pinnedTls ? '证书固定' : '',
        ].filter(Boolean).join(' · ')
        return (
          <div key={bridge.id}>
            <div className="kin-switch-row">
              <div style={{ overflowWrap: 'anywhere' }}>
                <p>{bridge.id} <span className="kin-dim">· {stateText}</span></p>
                <span className="kin-dim">{meta}</span>
                {bridge.enabled && bridge.lastError ? <p className="kin-error">{bridge.lastError}</p> : null}
              </div>
              <button type="button" className="kin-btn" disabled={refreshing || !!editing || !!error}
                onClick={() => setEditing(bridge.id)}>编辑连接</button>
            </div>
            {editing === bridge.id ? <BridgeEditor bridge={bridge} close={() => setEditing(undefined)}
              saved={() => { invalidateApi('api/kin/mcp-bridges'); return reload() }} /> : null}
          </div>
        )
      })}
      {problem ? <p className="kin-error">{problem}</p> : null}
    </section>
  )
}

function WorkspaceAccess() {
  const { data, error, reload } = useApi<WorkspaceWatchStatus>('api/kin/explore/workspace', 30_000)
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState<string>()
  const roots = data?.rootStatus ?? (data?.roots ?? []).map((path) => ({ path, exists: true, readable: true }))
  const paths = data?.roots ?? roots.map(item => item.path)
  const access = data?.allowWrite ? '允许后台编辑与新增文件' : '仅只读浏览'
  const update = (patch: Partial<Pick<WorkspaceWatchStatus, 'enabled' | 'allowWrite' | 'roots'>>) => {
    if (saving) return
    setSaving(true)
    setProblem(undefined)
    void api('api/kin/explore/workspace', patch)
      .then(() => { invalidateApi('api/kin/explore/workspace'); return reload() })
      .catch((reason: Error) => setProblem(reason.message))
      .finally(() => setSaving(false))
  }
  return (
    <section className="kin-card">
      <h3 className="kin-card-title">后台桌面与文件权限</h3>
      {data && <p className="kin-hint">白名单目录权限 · {access}。{!data.enabled && '后台目录感知已关闭。'}</p>}
      {error ? <StaleBanner error={error} retry={reload} label="目录权限暂时没刷新出来" /> : null}
      {data ? (
        <>
          <div className="kin-switch-row">
            <div>
              <p>启用后台白名单目录感知</p>
              <span className="kin-dim">她可以查看近期变动，按需查阅白名单里的文件。</span>
            </div>
            <button type="button" role="switch" aria-checked={Boolean(data.enabled)} aria-label="启用后台白名单目录感知"
              className="kin-switch" disabled={saving} onClick={() => update({ enabled: !data.enabled })} />
          </div>
          <div className="kin-switch-row">
            <div>
              <p>允许后台编辑与新增文件</p>
              <span className="kin-dim">开启后，她可以在白名单里新建带后缀副本或整理笔记，但严格禁止覆盖、编辑或删除已有原文件。</span>
            </div>
            <button type="button" role="switch" aria-checked={Boolean(data.allowWrite)} aria-label="允许后台编辑与新增文件"
              className="kin-switch" disabled={saving || !data.enabled} onClick={() => update({ allowWrite: !data.allowWrite })} />
          </div>
          {!roots.length && <p className="kin-dim">还没有添加文件夹。</p>}
          {roots.map((item) => (
            <div key={item.path} className="kin-switch-row">
              <div>
                <p style={{ overflowWrap: 'anywhere' }}>{item.path}</p>
                <span className={item.readable ? 'kin-dim' : 'kin-error'}>
                  {item.readable ? access : item.exists ? '暂无系统访问权限（可在系统设置 → 隐私与安全性 → 完全磁盘访问权限授权）' : '目录不存在'}
                </span>
              </div>
              <button type="button" className="kin-link" disabled={saving} aria-label={'移除 ' + item.path}
                onClick={() => update({ roots: paths.filter(path => path !== item.path) })}>移除</button>
            </div>
          ))}
          <PathPicker kind="directory" purpose="browse-dir" inputMode="pill" buttonLabel="+ 添加文件夹"
            value="" disabled={saving} onChange={path => {
              if (paths.includes(path)) setProblem('这个文件夹已经在白名单里了。')
              else update({ roots: [...paths, path] })
            }} />
        </>
      ) : null}
      {problem ? <p className="kin-error">{problem}</p> : null}
    </section>
  )
}

interface RhythmStatus {
  preset: 'active' | 'balanced' | 'saver' | 'custom'
  interactionSettleSeconds: number
  idleMinMinutes: number
  idleMaxMinutes: number
  idleQuietMinutes: number
  coalesceDelivery: boolean
  enrichmentSettleMinutes: number
  concernStaleDays: number | null
}

const RHYTHM_PRESET_LABELS: { id: 'active' | 'balanced' | 'saver'; label: string; desc: string }[] = [
  { id: 'active', label: '积极', desc: '防抖 60s · 空闲 ≥30m · 归档 45m' },
  { id: 'balanced', label: '均衡', desc: '防抖 180s · 空闲 ≥60m · 合并回执 · 归档 90m' },
  { id: 'saver', label: '省流', desc: '防抖 300s · 空闲 ≥120m · 合并回执 · 归档 180m' },
]

function RhythmSettings() {
  const { data, error, reload } = useApi<RhythmStatus>('api/kin/rhythm')
  const [saving, setSaving] = useState(false)
  const [problem, setProblem] = useState<string>()
  const [savedNotice, setSavedNotice] = useState(false)

  const inFlight = useRef<Partial<RhythmStatus>>()
  const queued = useRef<Partial<RhythmStatus>>()
  const confirmed = useRef<Partial<RhythmStatus>>({})
  useEffect(() => { confirmed.current = data ?? {} }, [data])
  const applyPatch = async (patch: Partial<RhythmStatus>) => {
    if (inFlight.current) {
      queued.current = { ...queued.current, ...patch }
      return
    }
    setSaving(true)
    setProblem(undefined)
    setSavedNotice(false)
    let failed = false
    inFlight.current = patch
    while (inFlight.current) {
      try {
        await api('api/kin/rhythm', inFlight.current)
        confirmed.current = { ...confirmed.current, ...inFlight.current }
        invalidateApi('api/kin/rhythm')
        if (!queued.current) await reload()
      } catch (reason) {
        failed = true
        setProblem(reason instanceof Error ? reason.message : String(reason))
      }
      inFlight.current = queued.current
      queued.current = undefined
    }
    setSavedNotice(!failed)
    setSaving(false)
  }

  const saveNumber = (key: 'interactionSettleSeconds' | 'idleMinMinutes' | 'idleQuietMinutes' | 'enrichmentSettleMinutes', raw: string) => {
    if (!raw.trim()) return
    const value = Number(raw)
    const previous = queued.current?.[key] ?? inFlight.current?.[key] ?? confirmed.current[key] ?? data?.[key]
    if (Number.isFinite(value) && value !== previous) void applyPatch({ [key]: value })
  }

  return (
    <section className="kin-card">
      <div className="kin-card-bar">
        <h3 className="kin-card-title">后台思考节奏</h3>
        {savedNotice ? <span className="kin-dim">已保存</span> : null}
      </div>
      <p className="kin-hint">控制后台反思、聊完合批和记忆归档的频率，降低无谓唤醒和 token 消耗（不影响前台实时回复）。</p>
      {error ? <StaleBanner error={error} retry={reload} label="后台节奏没读出来" /> : null}
      {data ? (
        <>
          <div className="kin-row-end" style={{ justifyContent: 'flex-start', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
            {RHYTHM_PRESET_LABELS.map((p) => (
              <button key={p.id} type="button" className="kin-btn" disabled={saving}
                data-primary={data.preset === p.id ? '' : undefined}
                title={p.desc}
                onClick={() => applyPatch({ preset: p.id })}>
                {p.label}
              </button>
            ))}
          </div>
          <div className="kin-rhythm-fields">
            <label><span>聊完合批防抖（秒）</span>
              <input className="kin-field" type="number" min={10} max={600} defaultValue={data.interactionSettleSeconds}
                key={`settle-${data.interactionSettleSeconds}`}
                onBlur={(e) => saveNumber('interactionSettleSeconds', e.target.value)} /></label>
            <label><span>平时空闲最短（分）</span>
              <input className="kin-field" type="number" min={15} max={720} defaultValue={data.idleMinMinutes}
                key={`idle-${data.idleMinMinutes}`}
                onBlur={(e) => saveNumber('idleMinMinutes', e.target.value)} /></label>
            <label><span>夜间空闲最短（分）</span>
              <input className="kin-field" type="number" min={30} max={720} defaultValue={data.idleQuietMinutes}
                key={`quiet-${data.idleQuietMinutes}`}
                onBlur={(e) => saveNumber('idleQuietMinutes', e.target.value)} /></label>
            <label><span>记忆归档间隔（分）</span>
              <input className="kin-field" type="number" min={0} max={720} defaultValue={data.enrichmentSettleMinutes}
                key={`enrich-${data.enrichmentSettleMinutes}`}
                onBlur={(e) => saveNumber('enrichmentSettleMinutes', e.target.value)} /></label>
          </div>
          <div className="kin-switch-row">
            <div>
              <p>合并正常送达回执</p>
              <span className="kin-dim">正常送达的消息随下次聊天或空闲回顾一起查看，不再单独唤醒一次后台思考（发送失败仍会立即处理）</span>
            </div>
            <button type="button" role="switch" aria-checked={data.coalesceDelivery} aria-label="合并正常送达回执"
              className="kin-switch" disabled={saving} onClick={() => applyPatch({ coalesceDelivery: !data.coalesceDelivery })} />
          </div>
        </>
      ) : null}
      {problem ? <p className="kin-error">{problem}</p> : null}
    </section>
  )
}

function Persona({ text: loaded, onSaved }: { text: string; onSaved?: () => void }) {
  // What her host has: the text the page loaded, then whatever was saved here since.
  const [saved, setSaved] = useState(loaded)
  const [text, setText] = useState(loaded)
  const [saving, setSaving] = useState(false)
  const [state, setState] = useState<'idle' | 'saved' | string>('idle')
  const current = useRef(text)
  current.current = text
  useEffect(() => {
    setSaved(loaded)
    setText(value => value === saved ? loaded : value)
  }, [loaded])
  const save = () => {
    if (saving || text.trim() === saved.trim()) return
    setSaving(true)
    setState('idle')
    const submitted = text
    void api('api/kin/persona', { text: submitted })
      .then(() => {
        setSaved(submitted)
        if (current.current === submitted) setState('saved')
        onSaved?.()
      })
      .catch((reason: Error) => setState(reason.message))
      .finally(() => setSaving(false))
  }
  const isError = state !== 'idle' && state !== 'saved'
  return (
    <section className="kin-card">
      <h3 className="kin-card-title">她是谁</h3>
      <textarea className="kin-persona" value={text} rows={10} aria-label="KIN 的人设"
        onChange={(event) => { setText(event.target.value); setState('idle') }} />
      <div className="kin-row-end">
        <span className={isError ? 'kin-error' : 'kin-dim'}>
          {saving ? '保存中…' : state === 'saved' ? '记住啦，从她的下一句话开始' : state !== 'idle' ? state : ''}
        </span>
        <button type="button" className="kin-btn" data-primary="" onClick={save} disabled={saving || text.trim() === saved.trim()}>
          {saving ? '保存中…' : '保存'}
        </button>
      </div>
    </section>
  )
}

function RouteLane({ lane, title, hint, answered, data, catalog, onSaved }: {
  lane: Lane; title: string; hint: string; answered: string
  data: Data['models']['lanes'][Lane]; catalog: Catalog; onSaved: () => void
}) {
  const [routes, setRoutes] = useState(data.routes)
  const [dragging, setDragging] = useState<number | null>(null)
  const [choice, setChoice] = useState('')
  const [problem, setProblem] = useState<string>()
  const latest = useRef(routes)
  latest.current = routes
  const committed = useRef(data.routes)
  committed.current = data.routes
  const from = useRef<number | null>(null)
  const rows = useRef(new Map<string, HTMLLIElement>())
  const before = useRef(new Map<string, DOMRect>())
  useEffect(() => setRoutes(data.routes), [data.routes])

  // Rows glide from where they were to where they are now.
  useLayoutEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) {
      before.current.clear()
      return
    }
    for (const [key, row] of rows.current) {
      const was = before.current.get(key)
      const now = row.getBoundingClientRect()
      if (was && Math.abs(was.top - now.top) > 1) {
        row.animate([{ transform: `translateY(${was.top - now.top}px)` }, { transform: 'none' }],
          { duration: 180, easing: 'cubic-bezier(.2,.8,.3,1)' })
      }
    }
    before.current.clear()
  }, [routes])

  const save = (next: Route[]) => api('api/kin/models', { lane, routes: next })
    .then(() => { setProblem(undefined); invalidateApi('api/kin/settings'); onSaved(); return true })
    .catch((reason: Error) => { setRoutes(committed.current); setProblem(reason.message); return false })
  const move = (index: number, to: number): Route[] | undefined => {
    if (to < 0 || to >= latest.current.length || index === to) return
    for (const [key, row] of rows.current) before.current.set(key, row.getBoundingClientRect())
    const next = [...latest.current]
    next.splice(to, 0, ...next.splice(index, 1))
    setRoutes(next)
    return next
  }
  const changed = () => keyOf(latest.current) !== keyOf(data.routes)
  const add = () => {
    if (!choice) return
    const [provider, model] = JSON.parse(choice) as [string, string]
    const next = [...routes, { provider, model }]
    setRoutes(next)
    setChoice('')
    void save(next)
  }
  const has = (provider: string, model: string) => routes.some((r) => r.provider === provider && r.model === model)
  const failed = (route: Route) => data.last?.failed.find((f) => same(f.route, route))
  // 测一下: a tiny call through exactly this route; what it said stays on the row.
  const [tests, setTests] = useState<Record<string, 'testing' | Probe>>({})
  const [applying, setApplying] = useState(false)
  const [editingKey, setEditingKey] = useState<string>()
  const [limitInput, setLimitInput] = useState('')
  const [waitInput, setWaitInput] = useState('')
  const openAdvanced = (key: string, route: Route) => {
    if (editingKey === key) return setEditingKey(undefined)
    setEditingKey(key)
    setLimitInput(route.toolInputLimit ? String(route.toolInputLimit) : '')
    setWaitInput(route.longInputWaitMs ? String(route.longInputWaitMs / 1000) : '')
    setProblem(undefined)
  }
  const saveAdvanced = (index: number) => {
    const rawLimit = limitInput.trim()
    const rawWait = waitInput.trim()
    const toolInputLimit = rawLimit ? Number(rawLimit) : undefined
    const waitSec = rawWait ? Number(rawWait) : undefined
    if (toolInputLimit !== undefined && (!Number.isSafeInteger(toolInputLimit) || toolInputLimit < 8193)) {
      return setProblem('工具输入上限需要填写不小于 8193 的整数')
    }
    const waitMs = waitSec === undefined ? undefined : Math.round(waitSec * 1000)
    if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs / 1000 !== waitSec || waitMs < 60000 || waitMs > 300000)) {
      return setProblem('长输入等待应为 60 至 300 秒，最多精确到毫秒')
    }
    const next = routes.map((r, i) => {
      if (i !== index) return r
      const updated: Route = { provider: r.provider, model: r.model, ...(r.effort ? { effort: r.effort } : {}) }
      if (toolInputLimit !== undefined) updated.toolInputLimit = toolInputLimit
      if (waitMs !== undefined) updated.longInputWaitMs = waitMs
      return updated
    })
    setRoutes(next)
    setApplying(true)
    void save(next).then(ok => {
      setApplying(false)
      if (ok) setEditingKey(current => current === editingKey ? undefined : current)
    })
  }
  const test = (key: string, route: Route) => {
    setTests((all) => ({ ...all, [key]: 'testing' }))
    api<Probe>('api/kin/models/test', route)
      .catch((reason: Error) => ({ ok: false, ms: 0, reason: reason.message }))
      .then((result) => setTests((all) => ({ ...all, [key]: result })))
  }

  return (
    <div className="kin-lane">
      <div className="kin-lane-head">
        <span className="kin-lane-title">{title}</span>
        <span className="kin-dim">{hint}</span>
      </div>
      {routes.length ? (
        <ol className="kin-routes">
          {routes.map((route, index) => {
            const key = route.provider + '/' + route.model
            const testKey = `${key}/${route.effort ?? ''}`
            const miss = failed(route)
            return (
              <li key={key} ref={(row) => { if (row) rows.current.set(key, row); else rows.current.delete(key) }}
                className="kin-route" draggable tabIndex={0} data-dragging={dragging === index ? '' : undefined}
                aria-label={`第 ${index + 1} 条：${nameOf(route, catalog)}。按住 Alt 加上下方向键移动`}
                onDragStart={(event) => {
                  from.current = index
                  setDragging(index)
                  event.dataTransfer.effectAllowed = 'move'
                  event.dataTransfer.setData('text/plain', key)
                }}
                onDragOver={(event) => {
                  event.preventDefault()
                  const at = from.current
                  if (at === null || at === index) return
                  // Only once the pointer is past this row's middle: the row that just gave way glides back
                  // under the pointer, and must not trade places again on its way.
                  const box = event.currentTarget.getBoundingClientRect()
                  const middle = box.top + box.height / 2
                  if (at < index ? event.clientY < middle : event.clientY > middle) return
                  move(at, index)
                  from.current = index
                  setDragging(index)
                }}
                onDragEnd={() => {
                  from.current = null
                  setDragging(null)
                  if (changed()) void save(latest.current)
                }}
                onKeyDown={(event) => {
                  if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
                  event.preventDefault()
                  const next = move(index, index + (event.key === 'ArrowUp' ? -1 : 1))
                  if (next) void save(next)
                }}>
                <span className="kin-grip"><Grip size={14} /></span>
                <span className="kin-route-n">{index + 1}</span>
                <span className="kin-route-name" title={nameOf(route, catalog)}>{nameOf(route, catalog)}{route.longInputWaitMs && <small title={`完整请求估算达到 128k token 时，最多等待 ${route.longInputWaitMs / 1000} 秒开始输出；短请求保留原等待时间，可随时取消。`}> · 长输入等待 {route.longInputWaitMs / 1000} 秒</small>}{route.toolInputLimit && <small title="此转发路线携带工具时的实测输入限制；超限会提前转到备用路线。"> · 工具输入上限 {route.toolInputLimit.toLocaleString()}</small>}</span>
                <div className="kin-route-meta">
                  <span className="kin-route-tools">
                    <Effort lane={lane} route={route} catalog={catalog}
                      onChange={(effort) => {
                        const next = routes.map((r, i) => (i === index ? { ...r, effort } : r))
                        setRoutes(next)
                        void save(next)
                      }} />
                    <button type="button" className="kin-test" draggable={false} disabled={tests[testKey] === 'testing'}
                      onMouseDown={(event) => event.stopPropagation()} onClick={() => test(testKey, route)}>测一下</button>
                    <button type="button" className="kin-link" draggable={false} aria-expanded={editingKey === key}
                      onMouseDown={(event) => event.stopPropagation()} onClick={() => openAdvanced(key, route)}>参数</button>
                  </span>
                  {(() => {
                    const tried = tests[testKey]
                    if (tried) {
                      const note = tried === 'testing' ? '正在试…' : tried.ok ? `通了 · ${seconds(tried.ms)}` : `没通：${tried.reason ?? ''}`
                      return <span className="kin-route-note" data-ok={tried !== 'testing' && tried.ok ? '' : undefined}
                        data-miss={tried !== 'testing' && !tried.ok ? '' : undefined} title={note}>{note}</span>
                    }
                    const note = data.last?.answered && same(data.last.answered, route) ? `${answered} · ${ago(data.last.at)}`
                      : miss ? `上次没接上：${miss.reason}` : index === 0 ? '先找它' : '备用'
                    return <span className="kin-route-note" data-miss={miss ? '' : undefined} title={note}>{note}</span>
                  })()}
                </div>
                <button type="button" className="kin-icon-btn" aria-label="去掉这条路线"
                  onClick={() => { const next = routes.filter((_, i) => i !== index); setRoutes(next); void save(next) }}>
                  <Close size={14} />
                </button>
                {editingKey === key ? (
                  <div className="kin-route-adv" onMouseDown={(e) => e.stopPropagation()}>
                    <label>
                      <span>工具输入上限 (tokens)</span>
                      <input type="number" disabled={applying} min={8193} step={1} value={limitInput} placeholder="默认" aria-label="工具输入上限"
                        onChange={(e) => setLimitInput(e.target.value)} />
                    </label>
                    <label>
                      <span>长输入等待 (秒)</span>
                      <input type="number" disabled={applying} min={60} max={300} step={0.001} value={waitInput} placeholder="默认" aria-label="长输入等待秒数"
                        onChange={(e) => setWaitInput(e.target.value)} />
                    </label>
                    <button type="button" className="kin-btn" data-primary="" disabled={applying} onClick={() => saveAdvanced(index)}>应用</button>
                    <button type="button" className="kin-link" onClick={() => setEditingKey(undefined)}>取消</button>
                    {problem && <p className="kin-error" role="alert">{problem}</p>}
                  </div>
                ) : null}
              </li>
            )
          })}
        </ol>
      ) : (
        <p className="kin-quiet">还没排路线，现在用 DSH 的默认模型{data.fallback ? `（${nameOf(data.fallback, catalog)}）` : ''}。</p>
      )}
      <div className="kin-inline-form">
        <select value={choice} onChange={(event) => setChoice(event.target.value)} aria-label={`给「${title}」加一条路线`}>
          <option value="">{catalog.length ? '加一条路线…' : 'DSH 里还没有可用的模型'}</option>
          {catalog.map((group) => (
            <optgroup key={group.id} label={group.name}>
              {group.models.filter((m) => !has(group.id, m.id)).map((m) => (
                <option key={m.id} value={JSON.stringify([group.id, m.id])}>{m.name}</option>
              ))}
            </optgroup>
          ))}
        </select>
        <button type="button" className="kin-btn" disabled={!choice} onClick={add}>加上</button>
      </div>
      {problem && !editingKey ? <p className="kin-error">{problem}</p> : null}
    </div>
  )
}

function Effort({ lane, route, catalog, onChange }: {
  lane: Lane; route: Route; catalog: Catalog; onChange: (effort: string | undefined) => void
}) {
  const efforts = catalog.find((g) => g.id === route.provider)?.models.find((m) => m.id === route.model)?.reasoning?.efforts ?? []
  if (!efforts.length) return <span />
  const light = lane === 'chat' && efforts.some((e) => e.id === 'low')
  return (
    <select className="kin-effort" value={route.effort ?? ''} aria-label="想多久再回答" title="想多久再回答"
      onChange={(event) => onChange(event.target.value || undefined)}
      onMouseDown={(event) => event.stopPropagation()} draggable={false}>
      <option value="">{light ? '默认 · 少想' : '默认'}</option>
      {efforts.map((e) => <option key={e.id} value={e.id}>{EFFORTS[e.id] ?? e.name}</option>)}
    </select>
  )
}

function featureOn(map: Partial<Record<Feature, boolean>>, key: Feature, defaultOn?: boolean): boolean {
  return defaultOn ? map[key] !== false : Boolean(map[key])
}

function Features({ features, onSaved }: { features: Partial<Record<Feature, boolean>>; onSaved: () => void }) {
  const [state, setState] = useState(features)
  const [problem, setProblem] = useState<string>()
  const stateRef = useRef(state)
  stateRef.current = state
  useEffect(() => setState(features), [features])
  const flip = (key: Feature, defaultOn?: boolean) => {
    const prev = featureOn(stateRef.current, key, defaultOn)
    const value = !prev
    setState((now) => ({ ...now, [key]: value }))
    setProblem(undefined)
    void api('api/kin/features', { [key]: value })
      .then(() => {
        invalidateApi('api/kin/settings')
        invalidateApi('api/kin/dreams')
        invalidateApi('api/kin/letters')
        invalidateApi('api/kin/diary')
        invalidateApi('api/kin/impressions')
        invalidateApi('api/kin/world/summary')
        onSaved()
      })
      .catch((reason: Error) => {
        setState((now) => ({ ...now, [key]: prev }))
        setProblem(reason.message)
      })
  }
  return (
    <section className="kin-card">
      <h3 className="kin-card-title">她的内心</h3>
      {FEATURES.map(({ key, title, hint, defaultOn }) => (
        <div key={key} className="kin-switch-row">
          <div><p>{title}</p><span className="kin-dim">{hint}</span></div>
          <button type="button" role="switch" aria-checked={featureOn(state, key, defaultOn)} aria-label={title} className="kin-switch" onClick={() => flip(key, defaultOn)} />
        </div>
      ))}
      {problem ? <p className="kin-error">{problem}</p> : null}
    </section>
  )
}

interface Probe { ok: boolean; ms: number; reason?: string }
const seconds = (ms: number) => (ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`)
const same = (a: Route, b: Route) => a.provider === b.provider && a.model === b.model
const keyOf = (routes: Route[]) => routes.map((r) => `${r.provider}/${r.model}/${r.effort ?? ''}/${r.toolInputLimit ?? ''}/${r.longInputWaitMs ?? ''}`).join('\n')

function nameOf(route: Route, catalog: Catalog): string {
  const group = catalog.find((g) => g.id === route.provider)
  const model = group?.models.find((m) => m.id === route.model)
  return `${group?.name ?? route.provider} · ${model?.name ?? route.model}`
}
