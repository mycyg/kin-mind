/**
 * Person impressions UI: collapsible drawer inside Settings -> People ("她对 TA 的印象")
 * and full-page manager inside Her World -> Impressions ("小世界 -> 人物印象").
 * Shares the frozen /api/kin/impressions* contract and preserves open edit forms across poll errors.
 */
import { useEffect, useRef, useState } from 'react'
import {
  api, invalidateApi, useApi,
  type ImpressionBucket, type ImpressionItem, type ImpressionsResponse, type PersonImpressionCard,
} from './api.js'
import { ChevronDown } from './icons.js'
import { StaleBanner } from './StaleBanner.js'
import { ago } from './time.js'

const DEFAULT_BUDGET = 800
const MAX_TEXT_LENGTH = 300
const MAX_RECALL_HINT_LENGTH = 80
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export const IMPRESSION_BUCKETS: { key: ImpressionBucket; label: string; hint: string }[] = [
  { key: 'fact', label: '稳定事实', hint: '长期不变的生活与背景信息' },
  { key: 'preference', label: '习惯偏好', hint: '持久的口味、作息与喜好' },
  { key: 'dated_cue', label: '关键日期', hint: '带明确 YYYY-MM-DD 日期的重要节点或周期线索' },
  { key: 'recent', label: '近期状态', hint: '近一两周的动态，到期后自动淡出' },
]

interface EditResponse { ok: true; person?: PersonImpressionCard }
interface RefreshResponse { ok: true; refreshed?: string[]; skipped?: string[] }

interface FormState {
  id?: string
  bucket: ImpressionBucket
  text: string
  asOf: string
  expiresAt: string
  recallHint: string
}

const emptyForm = (bucket: ImpressionBucket = 'fact'): FormState => ({
  bucket,
  text: '',
  asOf: '',
  expiresAt: '',
  recallHint: '',
})

const formFromItem = (item: ImpressionItem): FormState => ({
  id: item.id,
  bucket: item.bucket,
  text: item.text,
  asOf: item.asOf ?? '',
  expiresAt: item.expiresAt ?? '',
  recallHint: item.recallHint ?? '',
})

function fallbackCard(personId: string, name: string, budget: number): PersonImpressionCard {
  return {
    personId,
    name,
    revision: 0,
    refreshedAt: null,
    dirty: false,
    charCount: 0,
    budget,
    rendered: '',
    items: [],
  }
}

function validateForm(form: FormState): string | undefined {
  const text = form.text.trim()
  if (!text) return '先写下想让她记住的内容'
  if (text.length > MAX_TEXT_LENGTH) return `单条印象最多 ${MAX_TEXT_LENGTH} 字`
  const asOf = form.asOf.trim()
  if (asOf && !ISO_DATE_RE.test(asOf)) return '日期请使用 YYYY-MM-DD 格式'
  const expiresAt = form.expiresAt.trim()
  if (form.bucket === 'recent' && expiresAt && !ISO_DATE_RE.test(expiresAt)) return '过期日期请使用 YYYY-MM-DD 格式'
  if (form.recallHint.trim().length > MAX_RECALL_HINT_LENGTH) return `检索线索最多 ${MAX_RECALL_HINT_LENGTH} 字`
  return undefined
}

function invalidateImpressions() {
  invalidateApi('api/kin/impressions')
  invalidateApi('api/kin/world/summary')
}

function ImpressionItemForm({
  form,
  busy,
  error,
  submitLabel,
  onPatch,
  onSubmit,
  onCancel,
}: {
  form: FormState
  busy: boolean
  error?: string
  submitLabel: string
  onPatch: (patch: Partial<FormState>) => void
  onSubmit: () => void
  onCancel: () => void
}) {
  const textLen = form.text.trim().length
  const bucketMeta = IMPRESSION_BUCKETS.find((b) => b.key === form.bucket)
  return (
    <div className="kin-imp-form">
      <div className="kin-imp-form-top">
        <label className="kin-imp-field-inline">
          <span>分类</span>
          <select
            className="kin-effort"
            value={form.bucket}
            aria-label="印象分类"
            disabled={busy}
            onChange={(event) => {
              const bucket = event.target.value as ImpressionBucket
              onPatch({ bucket, ...(bucket !== 'recent' ? { expiresAt: '' } : {}) })
            }}
          >
            {IMPRESSION_BUCKETS.map((b) => <option key={b.key} value={b.key}>{b.label}</option>)}
          </select>
        </label>
        <span className="kin-dim">{bucketMeta?.hint}</span>
      </div>
      <textarea
        className="kin-imp-textarea"
        rows={2}
        maxLength={MAX_TEXT_LENGTH}
        value={form.text}
        placeholder="写下她应该记住的一条印象…"
        aria-label="印象内容"
        disabled={busy}
        onChange={(event) => onPatch({ text: event.target.value })}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onCancel()
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) onSubmit()
        }}
      />
      <div className="kin-imp-form-meta">
        <label className="kin-imp-meta-field">
          <span>{form.bucket === 'dated_cue' ? '关键日期（YYYY-MM-DD）' : '日期（可选）'}</span>
          <input
            className="kin-field"
            type="date"
            value={form.asOf}
            aria-label="日期"
            placeholder="YYYY-MM-DD"
            disabled={busy}
            onChange={(event) => onPatch({ asOf: event.target.value })}
          />
        </label>
        {form.bucket === 'recent' ? (
          <label className="kin-imp-meta-field">
            <span>过期日期（可选）</span>
            <input
              className="kin-field"
              type="date"
              value={form.expiresAt}
              aria-label="过期日期"
              placeholder="YYYY-MM-DD"
              disabled={busy}
              onChange={(event) => onPatch({ expiresAt: event.target.value })}
            />
          </label>
        ) : null}
        <label className="kin-imp-meta-field kin-imp-meta-recall">
          <span>检索线索（可选）</span>
          <input
            className="kin-field"
            type="text"
            maxLength={MAX_RECALL_HINT_LENGTH}
            value={form.recallHint}
            aria-label="检索线索"
            placeholder="如话题关键词，方便她查更多旧事"
            disabled={busy}
            onChange={(event) => onPatch({ recallHint: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Escape') onCancel()
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) onSubmit()
            }}
          />
        </label>
      </div>
      <div className="kin-imp-form-foot">
        <span className="kin-dim">{textLen} / {MAX_TEXT_LENGTH} 字</span>
        <div className="kin-imp-form-acts">
          <button type="button" className="kin-link" disabled={busy} onClick={onCancel}>取消</button>
          <button type="button" className="kin-btn" data-primary="" disabled={busy} onClick={onSubmit}>
            {busy ? '保存中…' : submitLabel}
          </button>
        </div>
      </div>
      {error ? <p className="kin-error">{error}</p> : null}
    </div>
  )
}

function PersonImpressionBody({
  personId,
  name,
  card,
  budget,
  onChanged,
  onCardUpdated,
  showHeaderMeta = true,
}: {
  personId: string
  name: string
  card?: PersonImpressionCard
  budget: number
  onChanged?: () => void
  onCardUpdated?: (next: PersonImpressionCard) => void
  showHeaderMeta?: boolean
}) {
  const [overrideCard, setOverrideCard] = useState<PersonImpressionCard>()
  const syncedCard = useRef(card)
  useEffect(() => {
    if (card && card !== syncedCard.current) {
      syncedCard.current = card
      setOverrideCard(undefined)
    }
  }, [card])
  const localCard = overrideCard ?? card ?? fallbackCard(personId, name, budget)

  const [adding, setAdding] = useState(false)
  const [addForm, setAddForm] = useState<FormState>(() => emptyForm())
  const [editingId, setEditingId] = useState<string>()
  const [editForm, setEditForm] = useState<FormState>(() => emptyForm())
  const [confirmDeleteId, setConfirmDeleteId] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [deletingId, setDeletingId] = useState<string>()
  const [refreshing, setRefreshing] = useState(false)
  const [formError, setFormError] = useState<string>()
  const [actionError, setActionError] = useState<string>()
  const [statusNote, setStatusNote] = useState<string>()

  const effectiveBudget = localCard.budget || budget || DEFAULT_BUDGET
  const charCount = localCard.charCount ?? 0
  const pct = Math.min(100, Math.round((charCount / Math.max(1, effectiveBudget)) * 100))
  const nearLimit = pct >= 85
  const items = Array.isArray(localCard.items) ? localCard.items : []

  const applyUpdated = (next?: PersonImpressionCard) => {
    if (!next) return
    setOverrideCard(next)
    onCardUpdated?.(next)
  }

  const submitUpsert = (form: FormState, mode: 'add' | 'edit') => {
    if (saving) return
    const problem = validateForm(form)
    if (problem) {
      setFormError(problem)
      return
    }
    setSaving(true)
    setFormError(undefined)
    setActionError(undefined)
    setStatusNote(undefined)
    const payload: Record<string, unknown> = {
      action: 'upsert',
      personId,
      bucket: form.bucket,
      text: form.text.trim(),
    }
    if (form.id) payload.id = form.id
    if (form.asOf.trim()) payload.asOf = form.asOf.trim()
    if (form.bucket === 'recent' && form.expiresAt.trim()) payload.expiresAt = form.expiresAt.trim()
    if (form.recallHint.trim()) payload.recallHint = form.recallHint.trim()

    void api<EditResponse>('api/kin/impressions/edit', payload)
      .then((res) => {
        applyUpdated(res?.person)
        if (mode === 'add') {
          setAdding(false)
          setAddForm(emptyForm())
        } else {
          setEditingId(undefined)
        }
        setFormError(undefined)
        invalidateImpressions()
        onChanged?.()
      })
      .catch((reason: Error) => setFormError(reason.message || '保存失败'))
      .finally(() => setSaving(false))
  }

  const confirmDelete = (itemId: string) => {
    if (deletingId) return
    setDeletingId(itemId)
    setActionError(undefined)
    setStatusNote(undefined)
    void api<EditResponse>('api/kin/impressions/edit', { action: 'delete', personId, id: itemId })
      .then((res) => {
        applyUpdated(res?.person)
        setConfirmDeleteId(undefined)
        if (editingId === itemId) setEditingId(undefined)
        invalidateImpressions()
        onChanged?.()
      })
      .catch((reason: Error) => setActionError(reason.message || '删除失败'))
      .finally(() => setDeletingId(undefined))
  }

  const refreshOne = () => {
    if (refreshing) return
    setRefreshing(true)
    setActionError(undefined)
    setStatusNote(undefined)
    void api<RefreshResponse>('api/kin/impressions/refresh', { personId })
      .then((res) => {
        const refreshed = res?.refreshed ?? []
        const skipped = res?.skipped ?? []
        if (refreshed.includes(personId) || refreshed.length > 0) setStatusNote('已重新整理')
        else if (skipped.length > 0) setStatusNote('已是最新，暂无新变化')
        else setStatusNote('整理完成')
        invalidateImpressions()
        onChanged?.()
      })
      .catch((reason: Error) => setActionError(reason.message || '整理失败'))
      .finally(() => setRefreshing(false))
  }

  const startAdd = () => {
    setFormError(undefined)
    setActionError(undefined)
    setEditingId(undefined)
    setConfirmDeleteId(undefined)
    setAddForm(emptyForm())
    setAdding(true)
  }

  const startEdit = (item: ImpressionItem) => {
    setFormError(undefined)
    setActionError(undefined)
    setAdding(false)
    setConfirmDeleteId(undefined)
    setEditForm(formFromItem(item))
    setEditingId(item.id)
  }

  const grouped = IMPRESSION_BUCKETS.map((bucket) => ({
    ...bucket,
    items: items.filter((item) => item.bucket === bucket.key),
  })).filter((section) => section.items.length > 0)

  return (
    <div className="kin-imp-body">
      {showHeaderMeta ? (
        <div className="kin-imp-meta-bar">
          <div className="kin-imp-meta-left">
            <span className="kin-imp-budget" data-near={nearLimit ? '' : undefined}>{charCount} / {effectiveBudget} 字</span>
            <span className="kin-dim">{localCard.refreshedAt ? `上次整理：${ago(localCard.refreshedAt)}` : '尚未整理'}</span>
            {localCard.dirty ? <span className="kin-tag kin-imp-tag-dirty">有新记忆待整理</span> : null}
          </div>
          <div className="kin-imp-meta-acts">
            <button type="button" className="kin-link" disabled={saving || refreshing} onClick={adding ? () => { setAdding(false); setFormError(undefined) } : startAdd}>
              {adding ? '收起添加' : '添加一条'}
            </button>
            <button type="button" className="kin-btn kin-imp-btn-sm" disabled={refreshing} onClick={refreshOne}>
              {refreshing ? '整理中…' : '立刻整理'}
            </button>
          </div>
        </div>
      ) : null}

      <div
        className="kin-imp-progress"
        role="progressbar"
        aria-label={`${name || 'TA'} 的印象字数占用`}
        aria-valuenow={charCount}
        aria-valuemin={0}
        aria-valuemax={effectiveBudget}
      >
        <i style={{ width: `${pct}%` }} data-near={nearLimit ? '' : undefined} />
      </div>

      {statusNote ? <p className="kin-imp-status" role="status">{statusNote}</p> : null}
      {actionError ? <p className="kin-error">{actionError}</p> : null}

      {adding ? (
        <ImpressionItemForm
          form={addForm}
          busy={saving}
          error={formError}
          submitLabel="记下来"
          onPatch={(patch) => { setAddForm((now) => ({ ...now, ...patch })); setFormError(undefined) }}
          onSubmit={() => submitUpsert(addForm, 'add')}
          onCancel={() => { setAdding(false); setFormError(undefined) }}
        />
      ) : null}

      {grouped.length > 0 ? (
        <div className="kin-imp-buckets">
          {grouped.map((section) => (
            <section key={section.key} className="kin-imp-bucket" data-bucket={section.key}>
              <h4 className="kin-imp-bucket-title">
                <span>{section.label}</span>
                <span className="kin-dim">{section.items.length}</span>
              </h4>
              <ul className="kin-imp-items">
                {section.items.map((item) => {
                  const isEditing = editingId === item.id
                  const isConfirming = confirmDeleteId === item.id
                  const isDeleting = deletingId === item.id
                  return (
                    <li key={item.id} className="kin-imp-item" data-manual={item.basis === 'owner_edited' ? '' : undefined}>
                      {isEditing ? (
                        <ImpressionItemForm
                          form={editForm}
                          busy={saving}
                          error={formError}
                          submitLabel="保存"
                          onPatch={(patch) => { setEditForm((now) => ({ ...now, ...patch })); setFormError(undefined) }}
                          onSubmit={() => submitUpsert(editForm, 'edit')}
                          onCancel={() => { setEditingId(undefined); setFormError(undefined) }}
                        />
                      ) : (
                        <>
                          <div className="kin-imp-item-main">
                            <p className="kin-imp-item-text">{item.text}</p>
                            <div className="kin-imp-item-tags">
                              {item.basis === 'owner_edited' ? <span className="kin-tag kin-imp-tag-manual">手动记住</span> : null}
                              {item.asOf ? <span className="kin-imp-date">日期 {item.asOf}</span> : null}
                              {item.bucket === 'recent' && item.expiresAt ? <span className="kin-imp-date">有效至 {item.expiresAt}</span> : null}
                              {item.recallHint ? <span className="kin-tag kin-imp-tag-recall">可查：{item.recallHint}</span> : null}
                            </div>
                          </div>
                          <div className="kin-imp-item-acts">
                            <button type="button" className="kin-link" disabled={saving || Boolean(deletingId)} onClick={() => startEdit(item)}>编辑</button>
                            <button
                              type="button"
                              className="kin-link kin-channel-danger"
                              disabled={saving || Boolean(deletingId)}
                              onClick={() => setConfirmDeleteId(isConfirming ? undefined : item.id)}
                            >
                              删除
                            </button>
                          </div>
                          {isConfirming ? (
                            <div className="kin-imp-confirm" role="alert">
                              <span>确定删除这条印象吗？</span>
                              <span className="kin-imp-confirm-acts">
                                <button
                                  type="button"
                                  className="kin-link kin-channel-danger"
                                  disabled={isDeleting}
                                  onClick={() => confirmDelete(item.id)}
                                >
                                  {isDeleting ? '删除中…' : '确认删除'}
                                </button>
                                <button
                                  type="button"
                                  className="kin-link"
                                  disabled={isDeleting}
                                  onClick={() => setConfirmDeleteId(undefined)}
                                >
                                  取消
                                </button>
                              </span>
                            </div>
                          ) : null}
                        </>
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          ))}
        </div>
      ) : (
        <p className="kin-quiet kin-imp-empty">
          她还没有整理出对 {name || 'TA'} 的印象。可以点「立刻整理」从历史记忆生成，或「添加一条」手动告诉她。
        </p>
      )}
    </div>
  )
}

export interface PersonImpressionDrawerProps {
  personId: string
  name: string
  card?: PersonImpressionCard
  enabled?: boolean
  budget?: number
  loading?: boolean
  error?: string
  onChanged?: () => void
  defaultOpen?: boolean
}

/** Collapsible impression panel embedded under each saved person card in Settings -> People. */
export function PersonImpressionDrawer({
  personId,
  name,
  card,
  enabled = true,
  budget = DEFAULT_BUDGET,
  loading = false,
  error,
  onChanged,
  defaultOpen = false,
}: PersonImpressionDrawerProps) {
  const [open, setOpen] = useState(defaultOpen)
  const [overrideCard, setOverrideCard] = useState<PersonImpressionCard>()
  const syncedCard = useRef(card)
  useEffect(() => {
    if (card && card !== syncedCard.current) {
      syncedCard.current = card
      setOverrideCard(undefined)
    }
  }, [card])
  const currentCard = overrideCard ?? card
  const resolved = currentCard ?? fallbackCard(personId, name, budget)
  const effectiveBudget = resolved.budget || budget || DEFAULT_BUDGET
  const nearLimit = resolved.charCount / Math.max(1, effectiveBudget) >= 0.85

  return (
    <div className="kin-imp-drawer" data-open={open ? '' : undefined}>
      <button
        type="button"
        className="kin-imp-drawer-toggle"
        aria-expanded={open}
        onClick={() => setOpen((now) => !now)}
      >
        <span className="kin-imp-drawer-title">
          <ChevronDown size={14} className={open ? 'kin-rot' : undefined} />
          <span>她对 TA 的印象</span>
          {resolved.dirty ? <span className="kin-tag kin-imp-tag-dirty">有新记忆待整理</span> : null}
          {!enabled ? <span className="kin-dim">已关闭</span> : null}
        </span>
        <span className="kin-imp-drawer-summary">
          <span className="kin-imp-budget" data-near={nearLimit ? '' : undefined}>
            {resolved.charCount} / {effectiveBudget} 字
          </span>
          <span className="kin-dim">{resolved.refreshedAt ? ago(resolved.refreshedAt) : '未整理'}</span>
        </span>
      </button>

      {open ? (
        <div className="kin-imp-drawer-body">
          {error && currentCard ? <StaleBanner error={error} retry={onChanged} label="人物印象暂时没刷新出来" /> : null}
          {!currentCard && error ? (
            <p className="kin-quiet">
              人物印象没读出来：{error}{' '}
              {onChanged ? <button type="button" className="kin-link" onClick={onChanged}>重试</button> : null}
            </p>
          ) : loading && !currentCard ? (
            <p className="kin-quiet">正在读取她对 {name || 'TA'} 的印象…</p>
          ) : (
            <PersonImpressionBody
              personId={personId}
              name={name}
              card={currentCard}
              budget={effectiveBudget}
              onChanged={onChanged}
              onCardUpdated={setOverrideCard}
            />
          )}
        </div>
      ) : null}
    </div>
  )
}

/** Full-page impressions manager inside Her World ("小世界 -> 人物印象"). */
export function ImpressionsView({ openSettings }: { openSettings?: () => void } = {}) {
  const { data, error, reload } = useApi<ImpressionsResponse>('api/kin/impressions', 60_000)
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [refreshNote, setRefreshNote] = useState<string>()
  const [refreshError, setRefreshError] = useState<string>()

  if (!data) {
    return error ? (
      <p className="kin-quiet">
        人物印象没读出来：{error}{' '}
        <button type="button" className="kin-link" onClick={() => void reload()}>重试</button>
      </p>
    ) : <p className="kin-quiet">正在翻她对大家的印象…</p>
  }

  const people = Array.isArray(data.people) ? data.people : []
  const enabled = data.enabled !== false
  const budget = data.budget || DEFAULT_BUDGET
  const totalItems = people.reduce((acc, p) => acc + (p.items?.length ?? 0), 0)
  const dirtyCount = people.filter((p) => p.dirty).length

  const refreshAll = () => {
    if (refreshingAll || people.length === 0) return
    setRefreshingAll(true)
    setRefreshNote(undefined)
    setRefreshError(undefined)
    void api<RefreshResponse>('api/kin/impressions/refresh', {})
      .then((res) => {
        const refreshed = res?.refreshed ?? []
        const skipped = res?.skipped ?? []
        if (refreshed.length > 0 && skipped.length > 0) setRefreshNote(`已整理 ${refreshed.length} 位，${skipped.length} 位已是最新`)
        else if (refreshed.length > 0) setRefreshNote(`已整理 ${refreshed.length} 位联系人的印象`)
        else if (skipped.length > 0) setRefreshNote('所有联系人的印象都已是最新')
        else setRefreshNote('全部整理完成')
        invalidateImpressions()
        void reload()
      })
      .catch((reason: Error) => setRefreshError(reason.message || '整理失败'))
      .finally(() => setRefreshingAll(false))
  }

  return (
    <div className="kin-impressions">
      {error ? <StaleBanner error={error} retry={reload} label="人物印象暂时没刷新出来" /> : null}

      <section className="kin-card kin-imp-overview">
        <div className="kin-imp-overview-row">
          <div>
            <h3 className="kin-card-title">人物印象</h3>
            <p className="kin-hint">
              已配置 {people.length} 位联系人 · 共 {totalItems} 条印象（每人上限 {budget} 字）
              {dirtyCount > 0 ? ` · ${dirtyCount} 位有新记忆待整理` : ''}
            </p>
          </div>
          <button
            type="button"
            className="kin-btn"
            data-primary={dirtyCount > 0 ? '' : undefined}
            disabled={refreshingAll || people.length === 0}
            onClick={refreshAll}
          >
            {refreshingAll ? '全部整理中…' : '全部整理'}
          </button>
        </div>
        {refreshNote ? <p className="kin-imp-status" role="status">{refreshNote}</p> : null}
        {refreshError ? <p className="kin-error">{refreshError}</p> : null}
      </section>

      {!enabled ? (
        <div className="kin-card kin-imp-disabled">
          <p className="kin-quiet">
            人物印象卡当前已关闭，后台不会自动整理或在新会话带入。
            {openSettings ? (
              <>
                {' '}
                <button type="button" className="kin-link" onClick={openSettings}>在设置里开启「人物印象卡」</button>
              </>
            ) : null}
          </p>
        </div>
      ) : null}

      {people.length > 0 ? (
        <div className="kin-impressions-grid">
          {people.map((person) => (
            <section key={person.personId} className="kin-card kin-imp-card">
              <header className="kin-imp-card-head">
                <h3 className="kin-imp-person-name">{person.name || person.personId}</h3>
              </header>
              <PersonImpressionBody
                personId={person.personId}
                name={person.name || person.personId}
                card={person}
                budget={person.budget || budget}
                onChanged={() => { invalidateImpressions(); void reload() }}
              />
            </section>
          ))}
        </div>
      ) : (
        <p className="kin-quiet">
          还没有配置联系人。
          {openSettings ? (
            <>
              {' '}
              <button type="button" className="kin-link" onClick={openSettings}>去设置里的「她认识的人」添加</button>
            </>
          ) : '先去设置里的「她认识的人」添加联系人，她才会慢慢整理对大家的印象。'}
        </p>
      )}
    </div>
  )
}
