import { useEffect, useRef, useState } from 'react'
import { api, type AppearanceData } from './api.js'
import { Sky } from './Sky.js'
import {
  DEFAULT_APPEARANCE_DATA, THEME_PRESETS, readCachedAppearance, resolveColorMode,
  themeStyleFor, useHostDarkMode, wallpaperUrlOf, writeCachedAppearance,
} from './theme.js'

export interface AppearanceSettingsProps {
  value?: AppearanceData
  onSaved?: (next: AppearanceData) => void
  onPreview?: (draft: AppearanceData | null) => void
}

const route = 'api/kin/appearance'
type Changes = Partial<Omit<AppearanceData, 'wallpaper'>>

function Segments<T extends string>({ label, options, value, pick }: {
  label: string; options: [T, string][]; value: T; pick: (item: T) => void
}) {
  return <div className="kin-appearance-row">
    <strong>{label}</strong>
    <div className="kin-segments" role="group" aria-label={label}>
      {options.map(([id, title]) => <button key={id} type="button" aria-pressed={value === id}
        onClick={() => pick(id)}>{title}</button>)}
    </div>
  </div>
}

function Preview({ data, mode }: { data: AppearanceData; mode: 'light' | 'dark' }) {
  return <div className="kin-mini" data-mode={mode} data-surface={data.surface}
    data-wallpaper={data.wallpaper ? '' : undefined} style={themeStyleFor(data, mode)} aria-hidden="true">
    <Sky warmth={.5} wallpaperUrl={wallpaperUrlOf(data)} wallpaperDisplay={data.wallpaperDisplay} />
    <div className="kin-mini-panel">
      <span><i className="kin-orb" /> Kin</span>
      <span>今天的天空真好看。</span>
      <span>一起去散步吧</span>
      <span>说点什么…<b>发送</b></span>
    </div>
  </div>
}

export function AppearanceSettings({ value, onSaved, onPreview }: AppearanceSettingsProps) {
  const [saved, setSaved] = useState(() => value ?? readCachedAppearance())
  const [changes, setChanges] = useState<Changes>({})
  const [busy, setBusy] = useState(!value)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [dragging, setDragging] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const preview = useRef(onPreview)
  useEffect(() => { preview.current = onPreview }, [onPreview])
  const dirty = Object.keys(changes).length > 0
  const draft = { ...saved, ...changes }
  const mode = resolveColorMode(draft.colorMode, useHostDarkMode())
  const preset = THEME_PRESETS.find(item => item.id === draft.preset) ?? THEME_PRESETS[0]
  const colors = draft.customColors ?? {
    accent: preset.light.accentSolid, secondary: preset.light.accentDecorative, sky: preset.light.sky2,
  }
  const display = draft.wallpaperDisplay

  useEffect(() => {
    if (value) {
      setSaved(value)
      setBusy(false)
      return
    }
    let active = true
    void api<AppearanceData>(route).then(next => {
      if (active) { setSaved(next); writeCachedAppearance(next) }
    }).catch(reason => {
      if (active) setError('读取外观失败。' + reason.message)
    }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [value])

  useEffect(() => () => {
    preview.current?.(null)
    preview.current = undefined
  }, [])

  function edit(patch: Changes) {
    setChanges({ ...changes, ...patch })
    setNotice('')
    setError('')
    onPreview?.({ ...draft, ...patch })
  }

  function cancel() {
    setChanges({})
    setError('')
    setNotice('')
    onPreview?.(null)
  }

  // File operations and slider commits must not commit an unfinished colour selection.
  async function commit(request: () => Promise<AppearanceData>, remaining: Changes, message: string) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const next = await request()
      setSaved(next)
      setChanges(remaining)
      writeCachedAppearance(next)
      onSaved?.(next)
      preview.current?.(Object.keys(remaining).length ? { ...next, ...remaining } : null)
      setNotice(message)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败，请重试。')
    } finally { setBusy(false) }
  }

  function saveDisplay() {
    const { wallpaperDisplay, ...remaining } = changes
    if (wallpaperDisplay) void commit(() => api(route, { wallpaperDisplay }), remaining, '壁纸显示已保存')
  }

  function upload(file?: File) {
    if (!file || busy) return
    setNotice('')
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 8 * 1024 * 1024) {
      setError('请选择不超过 8 MB 的 PNG、JPEG 或 WebP 图片。')
      return
    }
    void commit(async () => {
      const response = await fetch('api/kin/appearance/wallpaper', {
        method: 'POST', headers: { 'content-type': file.type }, body: file,
      })
      const result = await response.json().catch(() => {
        throw new Error('上传未完成，请重试。')
      })
      if (!response.ok) throw new Error(result.error || '壁纸上传失败，请重试。')
      return result
    }, changes, '壁纸已更新')
  }

  return <section className="kin-appearance kin-card" aria-label="外观" aria-busy={busy}>
    <Preview data={draft} mode={mode} />
    <fieldset disabled={busy}>
      <legend>主题</legend>
      <div className="kin-presets">
        {THEME_PRESETS.map(item => {
          const selected = item.id === draft.preset
          const p = item[mode]
          return <button type="button" key={item.id} aria-pressed={selected} title={item.subtitle}
            onClick={() => edit({ preset: item.id })}>
            <span className="kin-swatch" aria-hidden="true" style={{
              background: `linear-gradient(135deg, ${p.sky1}, ${p.sky2}, ${p.sky3})`,
            }}>
              <i style={{ background: p.cardBg, color: p.accentSolid }}><b /><b /><b /></i>
              {selected && <svg viewBox="0 0 20 20" width="18" height="18" fill="none">
                <path d="m5 10 3 3 7-7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>}
            </span>
            {item.name}
          </button>
        })}
      </div>
      <Segments label="明暗模式" value={draft.colorMode} pick={colorMode => edit({ colorMode })}
        options={[['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']]} />
      <Segments label="界面材质" value={draft.surface} pick={surface => edit({ surface })}
        options={[['glass', '液态玻璃'], ['frosted', '轻磨砂'], ['solid', '清爽纯色']]} />
      <details>
        <summary>自定义颜色</summary>
        <div className="kin-color-fields">
          {([['accent', '主色'], ['secondary', '辅色'], ['sky', '天空色']] as const).map(([key, label]) =>
            <label key={key}>{label}
              <input type="color" aria-label={label} value={colors[key]} onChange={e =>
                edit({ preset: 'custom', customColors: { ...colors, [key]: e.currentTarget.value } })} />
              <span>{colors[key].toUpperCase()}</span>
            </label>)}
        </div>
        <p>已自动调整按钮和文字亮度，保持清晰</p>
      </details>
      <details>
        <summary>背景图片</summary>
        <input ref={picker} type="file" hidden accept="image/png,image/jpeg,image/webp"
          onChange={e => { upload(e.currentTarget.files?.[0]); e.currentTarget.value = '' }} />
        <button type="button" className="kin-wallpaper-drop" data-dragging={dragging || undefined}
          onDragOver={e => { e.preventDefault(); setDragging(true) }} onDragLeave={() => setDragging(false)}
          onDrop={e => { e.preventDefault(); setDragging(false); upload(e.dataTransfer.files[0]) }}
          onClick={() => picker.current?.click()}>
          <svg width="24" height="24" viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth="1.6" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="4" /><circle cx="9" cy="10" r="1.5" />
            <path d="m4 17 4-3 3 2 5-5 5 5" strokeLinejoin="round" />
          </svg>
          拖入或选择图片<small>PNG、JPEG、WebP · 最大 8 MB</small>
        </button>
        {draft.wallpaper && <>
          <label className="kin-appearance-row">位置
            <select value={display.position} onChange={e => edit({ wallpaperDisplay: { ...display, position: e.currentTarget.value } })}>
              <option value="center">居中</option><option value="top">靠上</option><option value="bottom">靠下</option>
              <option value="left">靠左</option><option value="right">靠右</option>
            </select>
          </label>
          {(['blur', 'scrim'] as const).map(key => <label className="kin-appearance-row" key={key}>
            {key === 'blur' ? '模糊' : '遮罩'}
            <input type="range" min={key === 'blur' ? 0 : 15} max={key === 'blur' ? 24 : 85}
              value={display[key]} onChange={e => edit({ wallpaperDisplay: { ...display, [key]: Number(e.currentTarget.value) } })}
              onPointerUp={saveDisplay} />
            <output>{display[key]}{key === 'blur' ? 'px' : '%'}</output>
          </label>)}
          <button type="button" className="kin-btn" onClick={() =>
            void commit(() => api('api/kin/appearance/wallpaper/clear', {}), changes, '壁纸已移除')}>移除壁纸</button>
        </>}
      </details>
      <Segments label="启动首页" value={draft.defaultSection} pick={defaultSection => edit({ defaultSection })}
        options={[['now', '此刻'], ['swarm', '蜂群'], ['chat', '聊天']]} />
      <div className="kin-appearance-actions">
        <button className="kin-btn" type="button" onClick={() => {
          const { wallpaper: _image, ...defaults } = DEFAULT_APPEARANCE_DATA
          edit({ ...defaults, customColors: undefined })
        }}>恢复默认</button>
        <button className="kin-btn" type="button" disabled={!dirty} onClick={cancel}>取消</button>
        <button className="kin-btn" type="button" data-primary="" disabled={!dirty}
          onClick={() => void commit(() => api(route, changes), {}, '外观已保存')}>保存</button>
      </div>
    </fieldset>
    {error ? <p role="alert">{error}</p> : <span role="status">{busy ? '正在同步外观…' : notice}</span>}
  </section>
}
