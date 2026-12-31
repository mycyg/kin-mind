import { useEffect, useRef, useState } from 'react'
import {
  api, invalidateApi, useApi, type OrchestratorConfigData, type OrchestratorStatusData,
  type OrchestratorModelsData as Directory, type SpecialistModelOption as Model,
  type ApprovalMode, type QuotaResponse, type Route, type SpecialistProfile as Profile, type SpecialistQuota, type SpecialistTestResult,
} from '../api.js'
import { PathPicker } from '../PathPicker.js'
import { StaleBanner } from '../StaleBanner.js'
import { SpecialistLogo, specialistLabel } from './brand-icons.js'
import { hasEmbeddedAgyEffort, quotaDetailLine } from './work-helpers.js'

type SpecialistProfile = Profile & { displayName?: string }
type Config = Omit<OrchestratorConfigData, 'specialists'> & { autoCleanupWorktrees?: boolean; specialists: SpecialistProfile[] }

const CONFIG = 'api/kin/orchestrator/config'
const STATUS = 'api/kin/orchestrator/status'
const BACKENDS = ['claude-cli', 'codex-cli', 'agy-cli', 'dsh-route', 'kin-ephemeral'] as const
const APPROVAL_LABELS: Record<ApprovalMode, string> = {
  yolo: '全权执行',
  auto: 'Auto（工作区自动编辑）',
  'kin-approve': 'Kin 审批（派发前由 Kin 把关）',
  'human-approve': '人工审批（每次需确认）',
}
const RECOVERY = { ready: '已就绪', pending: '恢复中', conflict: '恢复冲突' }
const LIMITS = [
  ['maxGlobalSlots', '全局并发槽位', 1],
  ['maxSlotsPerWork', '单任务并发槽位', 1],
  ['workTotalBudgetSec', '任务时限（秒）', 1],
  ['maxBackendLaunchesPerWork', '最多启动次数', 1],
  ['roomRelayLimit', '群内传话次数', 0],
  ['maxRelayDepth', '传话层数', 0],
] as const

function Switch({ label, hint, checked, change }: {
  label: string; hint?: string; checked: boolean; change: (value: boolean) => void
}) {
  return <div className="kin-switch-row">
    <div><p>{label}</p>{hint ? <span className="kin-dim">{hint}</span> : null}</div>
    <button className="kin-switch" type="button" role="switch" aria-label={label}
      aria-checked={checked} onClick={() => change(!checked)} />
  </div>
}

function Count({ label, value, min = 1, max, change }: {
  label: string; value: number; min?: number; max?: number; change: (value: number) => void
}) {
  return <label>{label}
    <input type="number" aria-label={label} required min={min} max={max} step={1}
      value={Number.isNaN(value) ? '' : value} onChange={e => change(e.target.value === '' ? NaN : Number(e.target.value))} />
  </label>
}

type Backend = SpecialistProfile['backend']
type Providers = NonNullable<Directory['dshProviders']>
const CLI_NAMES = { 'claude-cli': 'Claude CLI', 'codex-cli': 'Codex CLI', 'agy-cli': 'AGY CLI' }
const EFFORT_LABELS: Record<string, string> = {
  none: '关闭', off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高',
  xhigh: '极高', max: '最大', ultra: '超高', persistent: '持续',
}

function optionsFor(backend: Backend, directory?: Directory): Model[] {
  const options = directory?.models?.[backend] ?? []
  if (backend !== 'claude-cli') return options
  // Claude's --model accepts the model id without the DSH provider prefix.
  const seen = new Set(options.map(m => m.id))
  const merged = [...options]
  for (const m of directory?.claudeReference ?? []) {
    const id = m.provider && m.id.startsWith(m.provider + '/') ? m.id.slice(m.provider.length + 1) : m.id
    if (seen.has(id)) continue
    seen.add(id)
    merged.push({ ...m, id, group: '参考目录' })
  }
  return merged
}

function Choice({ label, value, options, change }: {
  label: string; value: string; options: Model[]; change: (value: string) => void
}) {
  const [manual, setManual] = useState(false)
  const groups = new Map<string, Model[]>()
  for (const option of options) {
    const key = option.group ?? ''
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(option)
  }
  const unknown = !!value && !options.some(m => m.id === value)
  return <div style={{ minWidth: 0 }}>
    <label>{label}
      <select aria-label={label} required value={manual ? ':custom' : value}
        onChange={e => {
          const next = e.target.value
          setManual(next === ':custom')
          if (next !== ':custom') change(next)
        }}>
        {!value && <option value="" disabled>选择{label}…</option>}
        {unknown && <option value={value}>{value} · 自定义</option>}
        {Array.from(groups, ([group, items]) => {
          const choices = items.map(m => <option key={m.id} value={m.id}>
            {m.name && m.name !== m.id ? m.name + ' · ' + m.id : m.id}
          </option>)
          return group ? <optgroup key={group} label={group}>{choices}</optgroup> : choices
        })}
        <option value=":custom">自定义{label}…</option>
      </select>
    </label>
    {(manual || unknown) && <input required aria-label={'自定义' + label} placeholder={'输入' + label + ' ID'}
      autoFocus={manual} value={value} onChange={e => { setManual(true); change(e.target.value) }} />}
  </div>
}

function effortHint(backend: Backend, model: string, option?: Model) {
  if (backend === 'kin-ephemeral' || (backend === 'dsh-route' && model.startsWith('kin/'))) return '跟随 Kin 通道设置'
  if (backend === 'agy-cli' && (hasEmbeddedAgyEffort(model) || option?.embeddedEffort || option?.effortCapability === 'embedded')) return '由模型变体决定'
}

function effortOptions(option?: Model) {
  if (option?.effortCapability === 'unsupported') return []
  if (option?.efforts) return option.efforts
  if (option?.effortCapability === 'cli-hint') return ['low', 'medium', 'high', 'xhigh', 'max']
}

function Effort({ value, option, hint, change }: {
  value?: string; option?: Model; hint?: string; change: (effort?: string) => void
}) {
  const levels = effortOptions(option)
  const stale = value && levels && !levels.includes(value)
  if (hint) return <div className="kin-effort">推理强度<span className="kin-effort-static">{hint}</span></div>
  return <div style={{ minWidth: 0 }}>
    <label>推理强度
      <select aria-label="推理强度" value={value ?? ''} onChange={e => change(e.target.value || undefined)}>
        <option value="">跟随模型默认</option>
        {value && !levels?.includes(value) && <option value={value}>{value} · 当前设置</option>}
        {levels?.map(id => <option key={id} value={id}>{EFFORT_LABELS[id] ? id + ' · ' + EFFORT_LABELS[id] : id}</option>)}
      </select>
    </label>
    {stale && <span className="kin-dim">目录未列出当前强度，请确认。</span>}
    {!levels && <input aria-label="自定义推理强度" placeholder="自定义强度 ID" value={value ?? ''}
      onChange={e => change(e.target.value || undefined)} />}
  </div>
}

function sameConnection(a: SpecialistProfile, b?: SpecialistProfile) {
  return !!b && a.id === b.id && a.backend === b.backend && a.model === b.model &&
    a.binaryPath === b.binaryPath && a.reasoningEffort === b.reasoningEffort
}

function Specialist({ profile, saved, quota, change, remove, directory }: {
  profile: SpecialistProfile; saved?: SpecialistProfile; quota?: SpecialistQuota; change: (patch: Partial<SpecialistProfile>) => void
  remove: () => void; directory?: Directory
}) {
  const [probe, setProbe] = useState<{ profile: SpecialistProfile; result?: SpecialistTestResult; error?: string }>()
  const [more, setMore] = useState(false)
  const menu = useRef<HTMLButtonElement>(null)
  const [notice, setNotice] = useState('')
  const { result, error } = probe && sameConnection(probe.profile, saved) ? probe : {}
  const testing = !!probe && sameConnection(probe.profile, saved) && !result && !error
  const { id, enabled, backend, model, binaryPath, reasoningEffort } = profile
  const approvalMode = profile.approvalMode ?? 'auto'
  const options = optionsFor(backend, directory)
  const option = options.find(m => m.id === model)
  const cli = backend === 'dsh-route' || backend === 'kin-ephemeral' ? undefined : backend
  const switchModel = (next: string, target = backend) => {
    const selected = optionsFor(target, directory).find(m => m.id === next)
    const levels = effortOptions(selected)
    const reset = effortHint(target, next, selected) || (levels ? !levels.includes(reasoningEffort ?? '') : target !== backend)
    setNotice(reset && reasoningEffort ? '原推理强度不适用，已恢复默认。' : '')
    change({ backend: target, model: next, reasoningEffort: reset ? undefined : reasoningEffort,
      binaryPath: target === backend ? binaryPath : undefined })
  }
  // Only the saved connection can be tested by id. Approval changes do not affect it.
  const ready = sameConnection(profile, saved)
  const label = specialistLabel(id, backend)
  const detail = (error || result?.detail)?.trim()
  const brief = detail && detail.length <= 48 && !/[\r\n]|^completed\b/i.test(detail) ? detail : undefined
  const test = async () => {
    if (!saved || !ready || testing) return
    setProbe({ profile: saved })
    try {
      const result = await api<SpecialistTestResult>('api/kin/orchestrator/test', { id })
      setProbe({ profile: saved, result })
    } catch (reason) { setProbe({ profile: saved, error: (reason as Error).message }) }
  }
  return (
    <div className="kin-specialist">
      <div className="kin-swarm-bar">
        <label className="kin-specialist-name">
          <input type="checkbox" checked={enabled} aria-label={'启用专家 ' + id}
            onChange={e => change({ enabled: e.target.checked })} />
          <SpecialistLogo id={id} backend={backend} model={model} size={28} />
          <span>{label || '新专家'}</span>
          {id && label !== id && <small className="kin-specialist-id">@{id}</small>}
        </label>
        <span role="status" className="kin-swarm-feedback" data-state={!ready ? undefined
          : result?.ok ? 'success' : error || result ? 'error' : undefined}>
          {!ready ? '保存连接设置后可测试' : testing ? '正在连接' : result?.ok ? brief || '已连通'
            : error || result ? brief || '未连通，请检查登录和模型设置' : '尚未测试'}
        </span>
        <button className="kin-btn" type="button" disabled={!ready || testing} onClick={test}>
          {testing ? '测试中…' : '测试连通'}
        </button>
        <div style={{ position: 'relative' }} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMore(false) }}
          onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setMore(false); menu.current?.focus() } }}>
          <button ref={menu} type="button" className="kin-btn" aria-label={'更多操作 ' + id}
            aria-expanded={more} onClick={() => setMore(!more)}>···</button>
          {more && <div className="kin-glass" style={{ position: 'absolute', right: 0, top: '100%', zIndex: 1,
            background: 'var(--kin-surface-float)', borderRadius: 12, padding: '8px 16px' }}>
            <button className="kin-link" type="button" style={{ color: 'var(--kin-danger)', whiteSpace: 'nowrap' }}
              aria-label={'删除专家 ' + id} onClick={() => { setMore(false); remove() }}>删除</button>
          </div>}
        </div>
      </div>
      {ready && !testing && !result?.ok && (error || result) && detail && !brief && (
        <p role="status" className="kin-swarm-err-detail">{detail.slice(0, 240)}</p>
      )}
      {ready && cli && enabled && (() => {
        const line = quotaDetailLine(quota)
        if (!line) return null
        const low = quota?.state === 'low' || quota?.state === 'limited' || (quota?.remainingPercent !== undefined && quota.remainingPercent < 20)
        return <p className="kin-dim" style={{ margin: '2px 0 6px', fontSize: 12, color: low ? 'color-mix(in srgb, var(--kin-warning) 78%, var(--kin-ink-muted))' : undefined }}>{line}</p>
      })()}
      <div className="kin-specialist-main kin-swarm-grid">
        <Choice key={backend} label="模型" value={model} options={options} change={next => switchModel(next)} />
        <Effort option={option} value={reasoningEffort} hint={effortHint(backend, model, option)}
          change={reasoningEffort => { setNotice(''); change({ reasoningEffort }) }} />
        <label>权限审批<select aria-label="权限审批" value={approvalMode}
          onChange={e => change({ approvalMode: e.target.value as ApprovalMode })}>
          {Object.entries(APPROVAL_LABELS).map(([mode, label]) => <option key={mode} value={mode}>{label}</option>)}
        </select></label>
      </div>
      {notice && <span role="status" className="kin-dim">{notice}</span>}
      <details open={!saved}>
        <summary>{[backend, model, APPROVAL_LABELS[approvalMode]].join(' · ')}</summary>
        <div className="kin-swarm-grid">
          <label>群聊昵称<input value={profile.displayName ?? ''} placeholder="可用中文或表情" onChange={e => change({ displayName: e.target.value })} /></label>
          <label>专家编号<input required value={id} onChange={e => change({ id: e.target.value })} /></label>
          <label>运行后端<select aria-label="运行后端" value={backend} onChange={e => {
            const target = e.target.value as Backend
            const list = optionsFor(target, directory)
            switchModel(list.some(m => m.id === model) ? model : list[0]?.id ?? model, target)
          }}>
            {BACKENDS.map(name => <option key={name} value={name}>{name}</option>)}
          </select></label>
          {cli && <div className="kin-swarm-wide">
            <PathPicker key={cli} label="可执行文件" kind="file" purpose="binary" inputMode="select"
              value={binaryPath ?? ''} detectedOptions={directory?.cliCandidates?.[cli] ?? []}
              autoLabel={'自动探测 · ' + CLI_NAMES[cli] + ' 已找到'}
              onChange={next => change({ binaryPath: next || undefined })} />
          </div>}
          <details className="kin-swarm-wide">
            <summary>擅长、短板与协作备注</summary>
            {([['strengths', '擅长'], ['weaknesses', '短板'], ['notes', '协作备注']] as const).map(([key, label]) =>
              <label key={key}>{label}
                <textarea rows={2} value={profile[key]} onChange={e => change({ [key]: e.target.value })} />
              </label>)}
          </details>
        </div>
      </details>
    </div>
  )
}

function MasterRoute({ route, change, remove, providers }: {
  route: Route; change: (patch: Partial<Route>) => void; remove: () => void; providers: Providers
}) {
  const models = providers.find(p => p.id === route.provider)?.models ?? []
  return <div className="kin-swarm-grid kin-specialist">
    <Choice label="供应商" value={route.provider} options={providers} change={provider => {
      const first = providers.find(p => p.id === provider)?.models[0]
      change({ provider, model: first?.id ?? '', effort: undefined })
    }} />
    <Choice label="模型" key={route.provider} value={route.model} options={models}
      change={model => {
        const levels = models.find(m => m.id === model)?.efforts
        change({ model, effort: levels && !levels.includes(route.effort ?? '') ? undefined : route.effort })
      }} />
    <Effort value={route.effort} option={models.find(m => m.id === route.model)} change={effort => change({ effort })} />
    {([['toolInputLimit', '工具输入上限'], ['longInputWaitMs', '长输入等待（毫秒）']] as const).map(([key, label]) =>
      <label key={key}>{label}<input type="number" min={1} step={1} placeholder="默认" value={route[key] ?? ''}
        onChange={e => change({ [key]: e.target.value ? Number(e.target.value) : undefined })} /></label>)}
    <button type="button" className="kin-link" onClick={remove}>移除路线</button>
  </div>
}

function validate(config: Config) {
  const count = (n: number, min = 1) => Number.isSafeInteger(n) && n >= min
  if (!count(config.maxWorktreesPerWork) || config.maxWorktreesPerWork > 6) return '单任务工作树上限应为 1 至 6 的整数。'
  for (const [key, label, min] of LIMITS) {
    if (!count(config[key], min)) return `${label}应为不小于 ${min} 的整数。`
  }
  if (BACKENDS.some(name => !count(config.backendSlots[name]))) return '各后端的并发槽位应为正整数。'
  if (!/^(~\/|\/)/.test(config.externalWorkRoot)) return '工作目录请填写绝对路径，或以 ~/ 开头。'
  const ids = new Set<string>()
  for (const profile of config.specialists) {
    if (!/^[\w-][\w.-]*$/.test(profile.id)) return '专家编号可用英文字母、数字、下划线、短横线和点，首位不能是点。'
    const id = profile.id.toLowerCase()
    if (['master', 'owner', 'kin', 'kin-approver', 'system', 'all'].includes(id)) return '这是系统保留的专家编号，请换一个。'
    if (ids.has(id)) return `专家编号 ${profile.id} 重复了。`
    ids.add(id)
    if (!profile.model.trim()) return `请为 ${profile.id} 填写模型。`
    if (profile.approvalMode !== undefined && !Object.hasOwn(APPROVAL_LABELS, profile.approvalMode))
      return `请为 ${profile.id} 选择有效的权限审批方式。`
  }
  for (const route of config.masterRoute) {
    if (!route.provider.trim() || !route.model.trim()) return '请填写主调度路线的供应商和模型。'
    if ([route.toolInputLimit, route.longInputWaitMs].some(n => n !== undefined && !count(n))) return '路线的输入上限和等待时间应为正整数。'
    if (route.provider.trim() === 'kin') return '主调度不能循环调用 Kin 路线。'
  }
}

const defaults = {
  specialistMcp: false, specialistPeerAsk: 'off', swarmSentinel: false, autoCleanupWorktrees: false,
  kinHostReadAccess: 'off', wechatBrokerMode: 'strict', kinApprovalPolicy: 'off', kinMasterMemoryRecall: false,
  quotaAwareDispatch: true, showSpecialistQuota: true, claudeCnDesensitize: true,
} as const

function validReceipt(updated: Config, requested: Config, baseline?: number) {
  if (!updated || !Array.isArray(updated.specialists) || !Array.isArray(updated.masterRoute)) return false
  if (baseline !== undefined || updated.configVersion !== undefined) {
    const version = updated.configVersion
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version <= (baseline ?? 0)) return false
  }
  // Only absent legacy fields receive defaults. Explicit null is a malformed receipt.
  const actual = { ...defaults, ...updated }
  if (typeof actual.autoCleanupWorktrees !== 'boolean' || typeof actual.specialistMcp !== 'boolean' || typeof actual.swarmSentinel !== 'boolean' ||
      typeof actual.quotaAwareDispatch !== 'boolean' || typeof actual.showSpecialistQuota !== 'boolean' ||
      typeof actual.claudeCnDesensitize !== 'boolean' ||
      !['off', 'via-kin'].includes(actual.specialistPeerAsk)) return false
  const expected = { ...defaults, ...requested }
  for (const key of Object.keys(expected) as (keyof Config)[]) {
    if (key === 'configVersion' || key === 'specialists' || key === 'masterRoute' || key === 'backendSlots') continue
    const got = actual[key]
    const want = expected[key]
    if (got === null) return false
    if (Array.isArray(want)) {
      if (!Array.isArray(got) || got.length !== want.length || !want.every((item, i) => got[i] === item)) return false
      continue
    }
    if (got !== want) return false
  }
  if (!BACKENDS.every(name => actual.backendSlots?.[name] === expected.backendSlots[name])) return false
  const sameRows = <T extends object>(rows: T[], saved: T[]) => rows.length === saved.length &&
    rows.every((row, i) => saved[i] && [...Object.keys(row), ...Object.keys(saved[i])].every(k =>
      saved[i][k as keyof T] === row[k as keyof T]))
  const profiles = (cfg: Config) => cfg.specialists.map(p => ({ approvalMode: 'auto', ...p }))
  return sameRows(profiles(expected), profiles(actual)) && sameRows(expected.masterRoute, actual.masterRoute)
}

export function useOrchestratorEditor() {
  return {
    draft: useState<Config | null>(null), committed: useState<Config>(),
    baseline: useState<string | null>(null),
    baselineVersion: useState<number | undefined>(undefined),
    latestDraft: useRef<Config | null>(null),
    saving: useState(false), error: useState<string>(),
  }
}

export interface OrchestratorSettingsProps {
  editor?: ReturnType<typeof useOrchestratorEditor>
  draft?: Config | null
  onDraftChange?: (next: Config | null) => void
}

export function OrchestratorSettings({ editor, draft: controlled, onDraftChange }: OrchestratorSettingsProps = {}) {
  const local = useOrchestratorEditor()
  const { draft: [localDraft, setLocalDraft], committed: [committed, setCommitted],
    baseline: [baseline, setBaseline], baselineVersion: [baselineVersion, setBaselineVersion],
    latestDraft, saving: [saving, setSaving], error: [error, setError] } = editor ?? local
  const latest = useRef(controlled)
  latest.current = controlled
  latestDraft.current = localDraft
  const cached = useApi<Directory>('api/kin/orchestrator/models')
  const [refreshed, setRefreshed] = useState<Directory>()
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState('')
  const directory = refreshed ?? cached.data
  const refresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    setRefreshError('')
    try {
      const next = await api<Directory>('api/kin/orchestrator/models/refresh', {})
      setRefreshed({
        ...directory, ...next,
        models: { ...directory?.models, ...next.models },
        cliCandidates: { ...directory?.cliCandidates, ...next.cliCandidates },
      })
    } catch {
      setRefreshError('刷新失败，已保留原有模型和选择。')
    } finally { setRefreshing(false) }
  }
  const config = useApi<Config>(CONFIG)
  const [savedHere, setSavedHere] = useState(false)
  useEffect(() => {
    if (!config.data) return
    setCommitted(prev => {
      if (!prev) return undefined
      if (prev.configVersion !== undefined && config.data?.configVersion !== undefined &&
          config.data.configVersion < prev.configVersion) return prev
      return undefined
    })
  }, [config.data])
  const status = useApi<OrchestratorStatusData>(STATUS, 10_000)
  const draft = controlled === undefined ? localDraft : controlled
  const setDraft = (next: Config | null) => {
    if (!next) {
      setBaseline(null)
      setBaselineVersion(undefined)
    }
    if (controlled === undefined) {
      latestDraft.current = next
      setLocalDraft(next)
    }
    onDraftChange?.(next)
  }
  const live = status.data
  const saved = committed ?? config.data
  const data = draft ?? saved
  const quota = useApi<QuotaResponse>(saved?.swarmEnabled ? 'api/kin/orchestrator/quota' : undefined, 60_000)
  const quotaMap = new Map<string, SpecialistQuota>(quota.data?.quotas?.map(q => [q.specialistId, q]) ?? [])
  const [refreshingQuota, setRefreshingQuota] = useState(false)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const refreshQuota = async () => {
    if (refreshingQuota || !saved?.swarmEnabled) return
    setRefreshingQuota(true)
    try {
      await api<{ accepted: boolean; refreshing: boolean }>('api/kin/orchestrator/quota/refresh', {})
      for (let i = 0; i < 15 && alive.current; i++) {
        await new Promise(r => setTimeout(r, 2000))
        if (!alive.current) break
        const snap = await api<QuotaResponse>('api/kin/orchestrator/quota')
        invalidateApi('api/kin/orchestrator/quota')
        void quota.reload()
        if (!snap?.refreshing) break
      }
    } catch { /* non-fatal */ }
    finally { if (alive.current) setRefreshingQuota(false) }
  }
  const change = (patch: Partial<Config>) => {
    if (!draft && saved) {
      setBaseline(JSON.stringify(saved))
      setBaselineVersion(saved.configVersion)
    }
    setDraft({ ...data!, ...patch })
    setError(undefined)
  }
  const save = async () => {
    if (!data || saving) return
    if (baseline && saved && JSON.stringify(saved) !== baseline) {
      setError('配置已在其他窗口更新，请先放弃草稿或重新加载后再保存。')
      return
    }
    const problem = validate(data)
    setError(problem)
    if (problem) return
    setSaving(true)
    try {
      const specialists = data.specialists.map(profile => {
        const model = profile.model.trim()
        const { backend } = profile
        const option = optionsFor(backend, directory).find(m => m.id === model)
        return backend === 'agy-cli' && effortHint(backend, model, option)
          ? { ...profile, model, reasoningEffort: undefined }
          : { ...profile, model }
      })
      const expectedConfigVersion = baselineVersion ?? saved?.configVersion
      const requested = { ...defaults, ...data, specialists }
      const payload = { ...requested, ...(expectedConfigVersion !== undefined ? { expectedConfigVersion } : {}) }
      const updated = await api<Config>(CONFIG, payload)
      let valid = validReceipt(updated, requested, expectedConfigVersion)
      // Legacy, unversioned directories can canonicalize custom model names.
      // Confirm the canonical names independently, with every other field still matching.
      if (!valid && expectedConfigVersion === undefined && updated && updated.configVersion === undefined &&
          Array.isArray(updated.specialists) && updated.specialists.every(p => typeof p?.model === 'string' && p.model.trim())) {
        const normalized = { ...requested, specialists: specialists.map((p, i) => ({ ...p, model: updated.specialists[i]?.model })) }
        valid = validReceipt(updated, normalized) && validReceipt(await api<Config>(CONFIG), normalized)
      }
      if (!valid) throw new Error('未收到完整的配置保存回执，请重试。')
      invalidateApi('api/kin/orchestrator/')
      setCommitted(updated)
      setSavedHere(true)
      void config.reload()
      const unchanged = controlled === undefined ? latestDraft.current === draft : latest.current === controlled
      if (unchanged) {
        setBaseline(null)
        setBaselineVersion(undefined)
        if (controlled === undefined) {
          latestDraft.current = null
          setLocalDraft(null)
        } else onDraftChange?.(null)
      } else {
        setBaseline(JSON.stringify(updated))
        setBaselineVersion(updated.configVersion)
      }
      void status.reload()
    } catch (reason) {
      const err = reason as Error & { status?: number }
      if (err.status === 409 || /config-version-conflict|\b409\b/.test(err.message)) {
        invalidateApi('api/kin/orchestrator/')
        void config.reload()
        setError('配置已在其他窗口更新，请先放弃草稿或重新加载后再保存。')
      } else setError(err.message)
    } finally { setSaving(false) }
  }
  return (
    <section className="kin-card kin-swarm">
      <div className="kin-card-bar" style={{ flexWrap: 'wrap' }}>
        <div className="kin-swarm-title">
          <h3 className="kin-card-title">蜂群模式</h3>
          {live?.recoveryState ? <span className="kin-tag kin-swarm-status" data-state={live.recoveryState}>
            {RECOVERY[live.recoveryState]}
          </span> : null}
        </div>
        <button type="button" className="kin-btn" disabled={refreshing} onClick={refresh}>
          {refreshing ? '刷新中…' : '刷新上游模型'}
        </button>
      </div>
      {refreshError && <p className="kin-error" role="status">{refreshError}</p>}
      {cached.error && !refreshed && <p className="kin-dim">模型目录暂时不可用，仍可手动填写模型。</p>}
      {directory?.warnings?.map((warning, i) => <p key={i} className="kin-dim" role="status">{warning}</p>)}
      {status.error ? <StaleBanner error={status.error} retry={status.reload} /> : null}
      {live?.recoveryError ? <p className="kin-error">{live.recoveryError}</p> : null}
      {live?.recoveryState ? <p className="kin-dim">
        {live.swarmEnabled ? '已启用' : '未启用'}{live.activeProcs > 0 && ` · 活跃进程 ${live.activeProcs}`}{live.activeWorktrees > 0 && ` · 工作树 ${live.activeWorktrees}`}
      </p> : null}
      {live?.externalExecDisabled ? <p className="kin-swarm-offline">离线保护已开启，外部命令和命令行专家测试已停用。</p> : null}
      {config.error ? <StaleBanner error={config.error} retry={config.reload} label="蜂群配置读取失败" /> : null}
      {data?.specialists ? (
        <form onSubmit={e => { e.preventDefault(); void save() }}>
          <fieldset>
            <Switch label="启用蜂群模式" checked={data.swarmEnabled} change={swarmEnabled => change({ swarmEnabled })}
              hint="开启后，主模型会根据后台任务和专家特长，决定请哪些已启用的专家参与、怎样分工和何时并行。" />
            <Switch label="启用专家 MCP 协作" checked={data.specialistMcp ?? false}
              change={specialistMcp => change({ specialistMcp })} hint="专家可以报告进度，等 Kin 补充材料后继续。" />
            <Switch label="专家经 Kin 互问" checked={data.specialistPeerAsk === 'via-kin'}
              change={enabled => change({ specialistPeerAsk: enabled ? 'via-kin' : 'off' })}
              hint="开启 MCP 协作后，专家可以请 Kin 向另一位专家转问。" />
            <Switch label="零 Token 桌面哨兵通知" checked={data.swarmSentinel ?? false}
              change={swarmSentinel => change({ swarmSentinel })} hint="需要你决定、任务卡住或完成时，在桌面提醒你。" />
            <Switch label="自主创作接入蜂群" checked={data.applyToCreation} change={applyToCreation => change({ applyToCreation })} />
            <Switch label="让 Kin 参考订阅余量" checked={data.quotaAwareDispatch ?? true}
              change={quotaAwareDispatch => change({ quotaAwareDispatch })}
              hint="分配任务时兼顾专家特长和已知余量。Claude 和 Codex 的余量随任务运行更新。" />
            <Switch label="显示专家订阅余量" checked={data.showSpecialistQuota ?? true}
              change={showSpecialistQuota => change({ showSpecialistQuota })}
              hint="在蜂群成员胶囊与帮手详情中低调展示已知订阅余量。" />
            <Switch label="Claude 脱敏改写与影子隔离" checked={data.claudeCnDesensitize ?? true}
              change={claudeCnDesensitize => change({ claudeCnDesensitize })}
              hint="DeepSeek Flash 先对提示词、文档和图片脱敏或转述，Claude 在独立工作区处理。关闭后暂停向 Claude 派发任务。" />
            <Switch label="自动清理空闲 Git Worktree（安全模式，绝不删未提交改动）" checked={data.autoCleanupWorktrees ?? false}
              change={autoCleanupWorktrees => change({ autoCleanupWorktrees })} />
            <Switch label="多路并发写代码（Git Worktree）" checked={data.enableGitWorktrees}
              change={enableGitWorktrees => change({ enableGitWorktrees })} />
            <div className="kin-swarm-grid">
              <Count label="单任务工作树上限" value={data.maxWorktreesPerWork} max={6}
                change={maxWorktreesPerWork => change({ maxWorktreesPerWork })} />
              <PathPicker label="外部工作目录" kind="directory" purpose="browse-dir" value={data.externalWorkRoot}
                inputProps={{ required: true, spellCheck: false }} onChange={externalWorkRoot => change({ externalWorkRoot })} />
              <label className="kin-swarm-wide">调度总原则
                <textarea rows={3} value={data.orchestrationPrinciple} onChange={e => change({ orchestrationPrinciple: e.target.value })} />
              </label>
            </div>
            <div className="kin-swarm-section">
              <div className="kin-swarm-bar"><strong>总指挥 Kin 专属权限</strong></div>
              <p className="kin-dim">取材设置只影响专用的文件查找和投喂工具。Kin 仍可使用已获授权的系统能力。</p>
              <div className="kin-swarm-grid">
                <label>全盘寻文件与沙箱投喂
                  <select aria-label="全盘寻文件与沙箱投喂" value={data.kinHostReadAccess ?? 'off'}
                    onChange={e => change({ kinHostReadAccess: e.target.value as Config['kinHostReadAccess'] })}>
                    <option value="off">关闭专用取材入口</option>
                    <option value="workspace-watch">仅白名单目录（只读复制进沙箱）</option>
                    <option value="full-home">全盘只读（自动跳过密钥与凭据，按需投喂）</option>
                  </select>
                </label>
                <label>微信工作上下文协作
                  <select aria-label="微信工作上下文协作" value={data.wechatBrokerMode ?? 'strict'}
                    onChange={e => change({ wechatBrokerMode: e.target.value as Config['wechatBrokerMode'] })}>
                    <option value="strict">严格隔离（查微信时停用外部 CLI）</option>
                    <option value="brokered">总指挥消化转述（Kin 查完把结论告知小弟）</option>
                  </select>
                </label>
                <label className="kin-swarm-wide">Kin 代理审批
                  <select aria-label="Kin 代理审批" value={data.kinApprovalPolicy ?? 'off'}
                    onChange={e => change({ kinApprovalPolicy: e.target.value as Config['kinApprovalPolicy'] })}>
                    <option value="off">关闭（人工审批均需手动确认）</option>
                    <option value="safe-auto">常规代批，高危问我（留群聊审计记录）</option>
                    <option value="commander-full">总指挥全权代批（仍守硬边界）</option>
                  </select>
                </label>
              </div>
              <Switch label="总指挥主记忆回想" checked={data.kinMasterMemoryRecall ?? false}
                change={kinMasterMemoryRecall => change({ kinMasterMemoryRecall })}
                hint="允许总指挥 Kin 在拆任务与协调时只读回想长期记忆（绝不暴露给外部 CLI）。" />
            </div>
            <details className="kin-swarm-section">
              <summary>并发与预算</summary>
              <div className="kin-swarm-grid">
                {LIMITS.map(([key, label, min]) => <Count key={key} label={label} min={min} value={data[key]}
                  change={value => change({ [key]: value })} />)}
              </div>
              <p className="kin-hint">各后端并发槽位</p>
              <div className="kin-swarm-grid">
                {BACKENDS.map(name => <Count key={name} label={name} value={data.backendSlots[name]}
                  change={value => change({ backendSlots: { ...data.backendSlots, [name]: value } })} />)}
              </div>
            </details>
            <details className="kin-swarm-section">
              <summary>主调度路线 · {data.masterRoute.length || '跟随做事的她'}</summary>
              <p className="kin-hint">Kin 自己是蜂群主脑（小群总指挥），在这里配置主脑调度路线；留空时跟随「做事的她」（kin/task），无需把 Kin 加入下方专家列表。</p>
              {data.masterRoute.map((route, i) => <MasterRoute key={i} route={route}
                providers={directory?.dshProviders?.filter(p => p.id !== 'kin') ?? []}
                change={patch => change({ masterRoute: data.masterRoute.map((r, j) => i === j ? { ...r, ...patch } : r) })}
                remove={() => change({ masterRoute: data.masterRoute.filter((_, j) => i !== j) })} />)}
              <button type="button" className="kin-btn" onClick={() => change({
                masterRoute: [...data.masterRoute, { provider: '', model: '' }],
              })}>添加路线</button>
            </details>
            <div className="kin-swarm-section">
              <div className="kin-swarm-bar">
                <strong>专家 · {data.specialists.filter(p => p.enabled).length} 已启用</strong>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  {saved?.swarmEnabled && !live?.externalExecDisabled && (
                    <button type="button" className="kin-link" disabled={refreshingQuota || !!quota.data?.refreshing} onClick={() => void refreshQuota()}>
                      {refreshingQuota || quota.data?.refreshing ? '刷新余量中…' : '刷新余量'}
                    </button>
                  )}
                  <button type="button" className="kin-btn" onClick={() => change({
                    specialists: [...data.specialists, { id: '', enabled: true, backend: 'codex-cli', model: '', approvalMode: 'auto',
                      strengths: '', weaknesses: '', notes: '' }],
                  })}>添加专家</button>
                </div>
              </div>
              <p className="kin-dim">全权执行使用外部专家的原生权限，可在工作区外操作。其余三档在工作区内执行，审批在派发前进行，人工审批遵循你选择的代理策略。</p>
              {data.specialists.map((profile, i) => <Specialist key={i} profile={profile} directory={directory}
                saved={saved?.specialists.find(p => p.id === profile.id)}
                quota={quotaMap.get(profile.id)}
                change={patch => change({ specialists: data.specialists.map((p, j) => i === j ? { ...p, ...patch } : p) })}
                remove={() => change({ specialists: data.specialists.filter((_, j) => i !== j) })} />)}
            </div>
            <div className="kin-inline-form">
              <button type="submit" disabled={saving} className="kin-btn" data-primary="">{saving ? '保存中…' : '保存蜂群配置'}</button>
              {draft ? <button type="button" className="kin-link" disabled={saving} onClick={() => { setDraft(null); setError(undefined); void config.reload() }}>放弃草稿</button> : null}
              <span className="kin-dim" role="status">{draft ? '有未保存的更改' : savedHere ? '蜂群配置已保存' : ''}</span>
            </div>
            {error ? <p className="kin-error" role="alert">{error}</p> : null}
          </fieldset>
        </form>
      ) : !config.error ? <p className="kin-dim">正在读取配置…</p> : null}
    </section>
  )
}
