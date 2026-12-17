import { useEffect, useRef, useState } from 'react'
import { api, type CliCandidateOption, type FsListData, type FsPickResult, type FsPurpose } from './api.js'

export interface PathPickerProps {
  value: string
  onChange: (next: string) => void
  kind: 'directory' | 'file'
  purpose?: FsPurpose
  placeholder?: string
  label?: string
  buttonLabel?: string
  disabled?: boolean
  detectedOptions?: CliCandidateOption[]
  autoLabel?: string
  autoEmptyLabel?: string
  allowClear?: boolean
  allowReveal?: boolean
  inputMode?: 'input' | 'pill' | 'select'
  inputProps?: React.InputHTMLAttributes<HTMLInputElement>
  onBusyChange?: (busy: boolean) => void
  onPicked?: (result: FsPickResult) => void
}

export function truncateMiddle(path: string, max = 48): string {
  const chars = Array.from(path)
  if (chars.length <= max) return path
  if (max < 2) return max > 0 ? '…' : ''
  const head = Math.floor((max - 1) / 2)
  return chars.slice(0, head).join('') + '…' + chars.slice(chars.length - max + head + 1).join('')
}

const row: React.CSSProperties = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }
const basename = (path: string) => path.split('/').filter(Boolean).at(-1) || path

function candidateName({ label, path }: CliCandidateOption) {
  const name = label.split(' · /')[0]
  const short = path.split('/').filter(Boolean).slice(-3).join('/')
  return name && !name.includes('/') ? name + ' · ' + truncateMiddle(short, 24) : truncateMiddle(short, 28)
}

function Browser({ kind, purpose, choose, close }: {
  kind: PathPickerProps['kind']; purpose: FsPurpose; choose: (result: FsPickResult) => void; close: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [data, setData] = useState<FsListData>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [git, setGit] = useState(false)
  // The listing marks children, so retain the flag when returning via a breadcrumb.
  const listing = useRef(0)
  const repositories = useRef(new Set<string>())
  const open = async (path?: string, isGit?: boolean) => {
    const request = ++listing.current
    const params = new URLSearchParams({ kind, purpose })
    if (path) params.set('path', path)
    setBusy(true)
    setError(undefined)
    try {
      const next = await api<FsListData>('api/kin/fs/list?' + params)
      if (listing.current !== request) return
      setData(next)
      if (isGit) repositories.current.add(next.current)
      setGit(repositories.current.has(next.current) || next.shortcuts.some(item => item.path === next.current && item.isGit))
    } catch {
      if (listing.current === request) setError('无法读取这个目录，请检查访问权限或选择其他目录。')
    } finally { if (listing.current === request) setBusy(false) }
  }
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal?.()
    void open()
    return () => { listing.current++; dialog?.close?.() }
  }, [])
  const title = kind === 'directory' ? '选择文件夹' : '选择文件'
  const parts = data?.current.split('/').filter(Boolean) ?? []
  const badge = <span className="kin-tag">检测到 Git 仓库</span>
  return <dialog ref={ref} className="kin-glass kin-path-browser" aria-label={title}
    style={{ position: 'fixed', backdropFilter: 'var(--kin-material-float)', margin: 'auto', width: 'min(560px, 92vw)', maxHeight: '82dvh', boxSizing: 'border-box',
      padding: 20, border: 0, background: 'var(--kin-fill-3)', color: 'var(--kin-ink)', overflowWrap: 'anywhere' }}
    onCancel={e => { e.preventDefault(); close() }}
    onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close() } }}>
    <div className="kin-card-bar">
      <strong>{title}{data && ' · ' + data.hostLabel}</strong>
      <button type="button" className="kin-link" onClick={close}>取消</button>
    </div>
    {busy && <p className="kin-dim" role="status">正在读取目录…</p>}
    {error && <p className="kin-error" role="alert">{error}</p>}
    {data && <>
      <nav aria-label="快捷入口" style={row}>
        {data.shortcuts.map(item => <button type="button" className="kin-chip" key={item.path} disabled={busy}
          title={item.path} onClick={() => open(item.path, item.isGit)}>{item.label}{item.isGit && badge}</button>)}
      </nav>
      <nav aria-label="当前位置" style={{ ...row, marginBlock: 12 }}>
        <button type="button" className="kin-btn" disabled={!data.parent || busy}
          onClick={() => open(data.parent!)}>上一级</button>
        {parts.map((part, i) => {
          const path = '/' + parts.slice(0, i + 1).join('/')
          const insideRoot = [data.home, ...data.shortcuts.map(s => s.path)].some(root => path === root || path.startsWith(root + '/'))
          return <span key={path}>/ {insideRoot && path !== data.current
            ? <button type="button" className="kin-link" disabled={busy} onClick={() => open(path)}>{part}</button>
            : part}</span>
        })}
        {git && badge}
      </nav>
      <div key={data.current} style={{ display: 'grid', gap: 4, maxHeight: '42dvh', overflow: 'auto', overscrollBehavior: 'contain' }}>
        {data.entries.map(item => <button type="button" key={item.path} className="kin-btn" disabled={busy}
          style={{ justifyContent: 'start', whiteSpace: 'normal', height: 'auto', textAlign: 'left', paddingBlock: 8 }}
          onClick={() => item.kind === 'directory' ? open(item.path, item.isGit) : choose({ mode: 'browse', path: item.path })}>
          {item.kind === 'directory' ? '文件夹 · ' : ''}{item.name}{item.isGit && badge}
        </button>)}
        {!data.entries.length && <p className="kin-dim">这里没有可选的项目。</p>}
      </div>
      {kind === 'directory' && <div className="kin-row-end">
        <button type="button" className="kin-btn" data-primary="" disabled={busy || (data.current === data.home &&
          !data.shortcuts.some(s => s.path === data.home))}
          onClick={() => choose({ mode: 'browse', path: data.current, isGitRepo: git })}>选择此文件夹</button>
      </div>}
    </>}
  </dialog>
}

export function PathPicker(props: PathPickerProps): JSX.Element {
  const { value, kind, purpose = kind === 'file' ? 'binary' : 'browse-dir', inputMode = 'input',
    detectedOptions: options = [], inputProps, placeholder, label, disabled, allowClear, allowReveal = inputMode === 'select',
    buttonLabel = kind === 'directory' ? '选择文件夹' : '选择文件' } = props
  const [manual, setManual] = useState(false)
  const [full, setFull] = useState(false)
  const [busy, setBusy] = useState(false)
  const [browse, setBrowse] = useState(false)
  const [error, setError] = useState<string>()
  const button = useRef<HTMLButtonElement>(null)
  const selector = useRef<HTMLSelectElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const request = useRef(0)
  const trigger = useRef<HTMLButtonElement | HTMLSelectElement | null>(null)
  useEffect(() => () => { request.current++ }, [])
  useEffect(() => {
    if (!busy && !browse && trigger.current) {
      const opener = trigger.current
      if (opener.isConnected && !opener.disabled) opener.focus()
      else [selector.current, input.current, button.current].find(node => node && !node.disabled)?.focus()
      trigger.current = null
    }
  }, [busy, browse])
  const latest = useRef(props)
  latest.current = props
  const auto = options.find(o => o.isDefault) ?? options[0]
  const select = inputMode === 'select'
  const path = value || (select && !manual ? auto?.path : '')
  const change = (next: string) => {
    request.current++
    setBusy(false)
    latest.current.onBusyChange?.(false)
    setError(undefined)
    setFull(false)
    latest.current.onChange(next)
  }
  const close = () => {
    setBrowse(false)
    latest.current.onBusyChange?.(false)
  }
  const choose = (result: FsPickResult) => {
    if (!result.path || result.cancelled) return
    setManual(false)
    if (browse) close()
    change(result.path)
    latest.current.onPicked?.(result)
  }
  const pick = async (element: HTMLButtonElement | HTMLSelectElement | null) => {
    const token = ++request.current
    props.onBusyChange?.(true)
    let browsing = false
    trigger.current = element
    setBusy(true)
    setError(undefined)
    try {
      const result = await api<FsPickResult>('api/kin/fs/pick', { kind, purpose })
      if (request.current !== token) return
      if (result.unsupported && result.mode === 'browse') {
        browsing = true
        setBrowse(true)
      }
      else if (result.cancelled) return
      else if (result.path) choose(result)
      else setError('未能选择路径，请检查文件类型和访问权限。')
    } catch {
      if (request.current === token) setError('无法选择该路径，请检查访问权限、路径范围和文件类型。')
    } finally {
      if (request.current === token) {
        setBusy(false)
        if (!browsing) latest.current.onBusyChange?.(false)
      }
    }
  }
  const reveal = async () => {
    setError(undefined)
    try {
      const result = await api<{ unsupported?: boolean }>('api/kin/fs/reveal', { path })
      if (result.unsupported) setError('当前主机不支持在 Finder 中显示。')
    } catch { setError('无法在 Finder 中显示，请检查路径是否存在且可访问。') }
  }
  const candidates = options.map(o => <option key={o.path} value={o.path} title={o.path}>{candidateName(o)}</option>)
  const pickButton = <button ref={button} type="button" className="kin-btn" disabled={disabled || busy}
    data-primary={select && !auto && !value ? '' : undefined}
    onClick={() => pick(button.current)}>{busy ? '选择中…' : buttonLabel}</button>
  return <div className="kin-path-picker" style={{ minWidth: 0, flex: 1, overflowWrap: 'anywhere' }}>
    {label && <span className="kin-dim">{label}</span>}
    <div style={row}>
      {select && <select ref={selector} value={manual ? ':manual' : value} aria-label={label ?? '可执行文件'}
        disabled={disabled || busy} style={{ flex: '1 1 13em', minWidth: 0 }} onChange={e => {
          const next = e.target.value
          if (next === ':pick') return void pick(selector.current)
          setManual(next === ':manual')
          if (next !== ':manual') change(next)
        }}>
        <option value="">{auto ? props.autoLabel ?? '自动探测 · 已找到本机程序' : props.autoEmptyLabel ?? '自动探测 · 未找到本机程序'}</option>
        {candidates}
        {value && !options.some(o => o.path === value) && <option value={value}>自定义 · {basename(value)}</option>}
        <option value=":pick">{buttonLabel}…</option>
        <option value=":manual">手动输入…</option>
      </select>}
      {(inputMode === 'input' || manual) && <input ref={input} type="text" aria-label={label} placeholder={placeholder}
        {...inputProps} disabled={disabled || inputProps?.disabled} value={value} autoFocus={manual || inputProps?.autoFocus}
        style={{ flex: '1 1 10em', minWidth: 0, ...inputProps?.style }}
        onChange={e => { change(e.target.value); inputProps?.onChange?.(e) }} />}
      {inputMode === 'input' && options.length > 0 && <select aria-label={'探测到的' + (label ?? inputProps?.['aria-label'] ?? '本机程序')}
        disabled={disabled} value="" style={{ flex: '0 1 8em' }} onChange={e => change(e.target.value)}>
        <option disabled value="">本机候选</option>{candidates}
      </select>}
      {inputMode === 'pill' && (value || placeholder) && <span className="kin-chip" title={value}>{truncateMiddle(value) || placeholder}</span>}
      {(!select || (!auto && !value)) && pickButton}
      {allowClear && value && <button type="button" className="kin-link" disabled={disabled}
        onClick={() => { setManual(false); change('') }}>清除</button>}
    </div>
    {path && (select || allowReveal) && <div className="kin-dim" style={{ ...row, marginTop: 6 }}>
      {select && <><span>{full ? path : truncateMiddle(path)}</span>
        <button type="button" className="kin-link" onClick={() => setFull(!full)}>{full ? '收起完整路径' : '显示完整路径'}</button></>}
      {allowReveal && <button type="button" className="kin-link" disabled={disabled} onClick={reveal}>在 Finder 中显示</button>}
    </div>}
    {error && <p className="kin-error" role="alert">{error}</p>}
    {browse && <Browser kind={kind} purpose={purpose} choose={choose} close={close} />}
  </div>
}
