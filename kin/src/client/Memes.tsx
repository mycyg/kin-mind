/** Meme / Sticker Library Manager in Her World: browse, search, preview, upload, edit tags/descriptions, and delete. */
import { useRef, useState } from 'react'
import { api, invalidateApi, useApi, type MemeItem } from './api.js'
import { Viewer } from './Chat.js'
import { Search } from './icons.js'
import { StaleBanner } from './StaleBanner.js'

const parseTags = (raw: string) => [...new Set(raw.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean))]
const relUrl = (url: string) => (url.startsWith('/api/kin/') ? url.slice(1) : url)

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('图片读取失败'))
    reader.readAsDataURL(file)
  })
}

export function MemesView() {
  const { data, error, reload } = useApi<{ items: MemeItem[] }>('api/kin/memes', 60_000)
  const [query, setQuery] = useState('')
  const [viewing, setViewing] = useState<{ src: string; alt: string }>()
  const [uploadOpen, setUploadOpen] = useState(false)
  const [file, setFile] = useState<File | null>(null)
  const [desc, setDesc] = useState('')
  const [tagsText, setTagsText] = useState('')
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState<string>()
  const fileInput = useRef<HTMLInputElement>(null)

  const refresh = () => {
    invalidateApi('api/kin/memes')
    invalidateApi('api/kin/world/summary')
    void reload()
  }

  const upload = async () => {
    if (uploading) return
    if (!file) return setUploadError('先选一张表情图片')
    if (!desc.trim()) return setUploadError('写一句这张表情的意思，她才能用得准')
    setUploading(true)
    setUploadError(undefined)
    try {
      const dataUrl = await readDataUrl(file)
      await api('api/kin/memes', {
        action: 'upload',
        dataUrl,
        filename: file.name || 'sticker.png',
        description: desc.trim(),
        tags: parseTags(tagsText),
      })
      setFile(null)
      setDesc('')
      setTagsText('')
      if (fileInput.current) fileInput.current.value = ''
      setUploadOpen(false)
      refresh()
    } catch (reason) {
      setUploadError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setUploading(false)
    }
  }

  if (!data) {
    return error ? (
      <p className="kin-quiet">
        表情包没读出来：{error}{' '}
        <button type="button" className="kin-link" onClick={() => void reload()}>重试</button>
      </p>
    ) : <p className="kin-quiet">正在翻她的表情包…</p>
  }

  const q = query.trim().toLowerCase()
  const items = q
    ? data.items.filter((item) =>
        item.description.toLowerCase().includes(q)
        || (item.tags ?? []).some((tag) => tag.toLowerCase().includes(q))
        || item.file.toLowerCase().includes(q))
    : data.items

  return (
    <>
      {error ? <StaleBanner error={error} retry={reload} label="表情包暂时没刷新出来" /> : null}
      <div className="kin-memes-bar">
        <div className="kin-search kin-glass">
          <Search size={16} />
          <input value={query} placeholder="搜表情描述或标签…" aria-label="搜索表情包"
            onChange={(event) => setQuery(event.target.value)} />
        </div>
        <button type="button" className="kin-btn" data-primary={uploadOpen ? undefined : ''} onClick={() => setUploadOpen((v) => !v)}>
          {uploadOpen ? '收起上传' : '上传表情'}
        </button>
      </div>

      {uploadOpen ? (
        <section className="kin-card kin-meme-upload">
          <h3 className="kin-card-title">新收一张表情包</h3>
          <div className="kin-inline-form">
            <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif" aria-label="选择表情图片"
              onChange={(event) => { setFile(event.target.files?.[0] ?? null); setUploadError(undefined) }} />
          </div>
          <div className="kin-inline-form">
            <input value={desc} placeholder="表达什么情绪或场景（例如：摸鱼发呆、开心转圈）" aria-label="表情描述"
              onChange={(event) => { setDesc(event.target.value); setUploadError(undefined) }} />
          </div>
          <div className="kin-inline-form">
            <input value={tagsText} placeholder="标签（可选，逗号或空格分隔）" aria-label="表情标签"
              onChange={(event) => setTagsText(event.target.value)} />
            <button type="button" className="kin-btn" data-primary="" disabled={uploading} onClick={() => void upload()}>
              {uploading ? '上传中…' : '收进图库'}
            </button>
          </div>
          {uploadError ? <p className="kin-error">{uploadError}</p> : null}
        </section>
      ) : null}

      {items.length ? (
        <div className="kin-memes-grid">
          {items.map((item) => (
            <MemeCard key={item.id} item={item} onPreview={(src, alt) => setViewing({ src, alt })} onChanged={refresh} />
          ))}
        </div>
      ) : (
        <p className="kin-quiet">{data.items.length ? `没有找到包含「${query.trim()}」的表情包。` : '图库里还没有表情包，点上方「上传表情」收几张给她吧。'}</p>
      )}

      {viewing ? <Viewer src={viewing.src} alt={viewing.alt} onClose={() => setViewing(undefined)} /> : null}
    </>
  )
}

function MemeCard({ item, onPreview, onChanged }: {
  item: MemeItem
  onPreview: (src: string, alt: string) => void
  onChanged: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [desc, setDesc] = useState(item.description)
  const [tagsText, setTagsText] = useState((item.tags ?? []).join(', '))
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState(false)
  const [broken, setBroken] = useState(false)
  const [problem, setProblem] = useState<string>()

  const saveEdit = () => {
    if (busy) return
    if (!desc.trim()) return setProblem('描述不能为空')
    setBusy(true)
    setProblem(undefined)
    void api('api/kin/memes', { action: 'update', id: item.id, description: desc.trim(), tags: parseTags(tagsText) })
      .then(() => { setEditing(false); onChanged() })
      .catch((reason: Error) => setProblem(reason.message))
      .finally(() => setBusy(false))
  }

  const remove = () => {
    if (busy) return
    setBusy(true)
    setProblem(undefined)
    void api('api/kin/memes', { action: 'delete', id: item.id })
      .then(() => onChanged())
      .catch((reason: Error) => { setProblem(reason.message); setConfirmDelete(false) })
      .finally(() => setBusy(false))
  }

  return (
    <article className="kin-card kin-meme-card">
      <button type="button" className="kin-meme-thumb" onClick={() => onPreview(relUrl(item.url), item.description || item.file)}
        aria-label={`查看大图：${item.description || item.file}`}>
        {broken ? <span className="kin-dim">{item.file}</span> : <img src={relUrl(item.url)} alt={item.description || item.file} onError={() => setBroken(true)} />}
        {item.animated ? <span className="kin-tag kin-meme-badge">动图</span> : null}
      </button>
      {editing ? (
        <div className="kin-meme-edit">
          <input className="kin-field" value={desc} aria-label="修改描述" onChange={(e) => setDesc(e.target.value)} />
          <input className="kin-field" value={tagsText} placeholder="标签，逗号分隔" aria-label="修改标签" onChange={(e) => setTagsText(e.target.value)} />
          <div className="kin-row-end">
            <button type="button" className="kin-link" disabled={busy} onClick={() => { setEditing(false); setDesc(item.description); setTagsText((item.tags ?? []).join(', ')); setProblem(undefined) }}>取消</button>
            <button type="button" className="kin-btn" data-primary="" disabled={busy} onClick={saveEdit}>{busy ? '保存中…' : '保存'}</button>
          </div>
        </div>
      ) : (
        <>
          <p className="kin-meme-desc">{item.description || '未填写描述'}</p>
          {item.tags?.length ? (
            <div className="kin-meme-tags">{item.tags.map((tag) => <span key={tag} className="kin-tag">{tag}</span>)}</div>
          ) : null}
          <div className="kin-meme-foot">
            <span className="kin-dim">用过 {item.useCount} 次{item.width && item.height ? ` · ${item.width}×${item.height}` : ''}</span>
            <span className="kin-meme-acts">
              {confirmDelete ? (
                <>
                  <button type="button" className="kin-link kin-channel-danger" disabled={busy} onClick={remove}>{busy ? '删除中…' : '确认删除'}</button>
                  <button type="button" className="kin-link" disabled={busy} onClick={() => setConfirmDelete(false)}>取消</button>
                </>
              ) : (
                <>
                  <button type="button" className="kin-link" onClick={() => { setEditing(true); setDesc(item.description); setTagsText((item.tags ?? []).join(', ')) }}>编辑</button>
                  <button type="button" className="kin-link" onClick={() => setConfirmDelete(true)}>删除</button>
                </>
              )}
            </span>
          </div>
        </>
      )}
      {problem ? <p className="kin-error">{problem}</p> : null}
    </article>
  )
}
