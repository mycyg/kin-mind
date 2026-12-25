/** Where she can find you: WeChat (scan to log in), Feishu (the app's credentials) and her voice, on her settings page. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PathPicker } from './PathPicker.js'
import { api, notifyVoiceConfigChanged, useApi, type DetectedToolsData } from './api.js'
import { qr } from './qr.js'
import { StaleBanner } from './StaleBanner.js'

type State = 'connected' | 'connecting' | 'login-required' | 'stopped' | 'failed'
interface Status { state: State; reason?: string; qr?: string }
interface Data {
  wechat: { baseUrl: string; cdnBaseUrl: string; userId: string | null; status: Status } | null
  feishu: { appId: string; domain: string; replyInThread?: boolean; status: Status } | null
  voice: { provider?: 'deepseek' | 'local'; voiceId?: string; python?: string; model?: string; ffmpeg?: string; voice?: string; referenceAudio?: string; referenceText?: string } | null
  hearing?: { python?: string; model?: string; ffmpeg?: string } | null
  hasDeepSeekKey?: boolean
}

const STATES: Record<State, string> = {
  connected: '连上了', connecting: '正在连', 'login-required': '等你扫码', stopped: '没开', failed: '出错了',
}

export function Channels() {
  // While something is on its way (a QR waiting for a scan, a connection coming up) the card looks more often.
  const [eager, setEager] = useState(false)
  const { data, error, reload } = useApi<Data>('api/kin/channels', eager ? 2000 : 15000)
  useEffect(() => {
    setEager([data?.wechat?.status, data?.feishu?.status].some((status) => status && status.state !== 'connected' && status.state !== 'stopped'))
  }, [data])
  return (
    <section className="kin-card kin-channels">
      <h3 className="kin-card-title">她在哪里找你</h3>
      <p className="kin-hint">在微信、飞书上，她和你在这里聊的是同一个她。账号只存在她的数据目录里，只有你能读。</p>
      {!data ? (
        error ? (
          <p className="kin-error">
            渠道没读出来：{error}{' '}
            <button type="button" className="kin-link" onClick={() => void reload()}>重试</button>
          </p>
        ) : <p className="kin-quiet">正在看渠道…</p>
      ) : (
        <>
          {error ? <StaleBanner error={error} retry={reload} label="渠道状态暂时没刷新出来" /> : null}
          <WeChat data={data.wechat} onChange={reload} />
          <Feishu data={data.feishu} onChange={reload} />
          <Voice data={data.voice} hearing={data.hearing} hasKey={data.hasDeepSeekKey} onChange={() => { notifyVoiceConfigChanged(); void reload() }} />
        </>
      )}
    </section>
  )
}

function WeChat({ data, onChange }: { data: Data['wechat']; onChange: () => void }) {
  const [editing, setEditing] = useState(false)
  const [problem, setProblem] = useState<string>()
  const act = (route: string, body: unknown = {}) => api(route, body).then(() => { setProblem(undefined); onChange() }, (reason: Error) => setProblem(reason.message))
  const status = data?.status
  return (
    <div className="kin-channel">
      <Head title="微信" status={status} remove={data ? () => act('api/kin/channels/remove', { id: 'wechat' }) : undefined} />
      {status?.qr ? <Code text={status.qr} /> : null}
      {status?.reason ? <p className="kin-channel-reason" data-state={status.state}>{status.reason}</p> : null}
      {data?.userId && status?.state === 'connected' ? <p className="kin-dim">已登录 · {data.userId}</p> : null}
      {data && !editing ? (
        <div className="kin-channel-actions">
          <button type="button" className="kin-btn" onClick={() => act('api/kin/channels/wechat/login')}>
            {status?.state === 'login-required' ? '再要一张二维码' : '重新扫码'}
          </button>
          <button type="button" className="kin-link" onClick={() => setEditing(true)}>改地址</button>
        </div>
      ) : (
        <>
          <Fields
            fields={[
              { key: 'baseUrl', label: '接口地址', placeholder: 'iLink 接口地址，https:// 开头' },
              { key: 'cdnBaseUrl', label: '媒体地址', placeholder: '微信媒体（CDN）地址，https:// 开头' },
            ]}
            initial={{ baseUrl: data?.baseUrl ?? '', cdnBaseUrl: data?.cdnBaseUrl ?? '' }}
            action={data ? '保存' : '连上微信'}
            onEditing={setEditing}
            submit={(values) => api('api/kin/channels/wechat', values).then(() => { setProblem(undefined); onChange() })}
          />
          {data ? <button type="button" className="kin-link" onClick={() => setEditing(false)}>收起</button> : null}
        </>
      )}
      {problem ? <p className="kin-error">{problem}</p> : null}
    </div>
  )
}

function Feishu({ data, onChange }: { data: Data['feishu']; onChange: () => void }) {
  const [editing, setEditing] = useState(false)
  const [problem, setProblem] = useState<string>()
  const [threaded, setThreaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const replyInThread = data ? data.replyInThread === true : threaded
  const toggle = async () => {
    if (!data) return setThreaded(!threaded)
    setSaving(true)
    try {
      await api('api/kin/channels/feishu', { appId: data.appId, domain: data.domain, replyInThread: !replyInThread })
      setProblem(undefined)
      await onChange()
    } catch (error) { setProblem((error as Error).message) }
    finally { setSaving(false) }
  }
  return (
    <div className="kin-channel">
      <Head title="飞书" status={data?.status}
        remove={data ? () => api('api/kin/channels/remove', { id: 'feishu' }).then(() => { setProblem(undefined); onChange() }, (reason: Error) => setProblem(reason.message)) : undefined} />
      {data?.status.reason ? <p className="kin-channel-reason" data-state={data.status.state}>{data.status.reason}</p> : null}
      {data && !editing ? (
        <div className="kin-channel-compact">
          <span className="kin-dim">App ID · {data.appId}</span>
          <button type="button" className="kin-link" onClick={() => setEditing(true)}>修改配置</button>
        </div>
      ) : (
        <>
          <Fields
            fields={[
              { key: 'appId', label: 'App ID', placeholder: '飞书自建应用的 App ID' },
              { key: 'appSecret', label: 'App Secret', placeholder: data ? '已存好；不换就留空' : '应用的 App Secret', secret: true },
              { key: 'domain', label: '地址', placeholder: '飞书开放平台地址，https:// 开头' },
            ]}
            initial={{ appId: data?.appId ?? '', appSecret: '', domain: data?.domain ?? '' }}
            action={data ? '保存并重连' : '连上飞书'}
            onEditing={setEditing}
            submit={(values) => api('api/kin/channels/feishu', { ...values, replyInThread }).then(() => { setProblem(undefined); onChange() })}
          />
          {data ? <button type="button" className="kin-link" onClick={() => setEditing(false)}>收起</button> : null}
        </>
      )}
      <div className="kin-switch-row">
        <p>群聊在话题内回复</p>
        <button type="button" className="kin-switch" role="switch" aria-label="群聊在话题内回复"
          aria-checked={replyInThread} disabled={saving} onClick={toggle} />
      </div>
      {problem ? <p className="kin-error">{problem}</p> : null}
    </div>
  )
}

const DOMAINS = [
  ['https://open.feishu.cn', '飞书中国版'],
  ['https://open.larksuite.com', 'Lark 国际版'],
] as const

const VOICES: { id: 'stella' | 'tide'; label: string }[] = [
  { id: 'stella', label: '海星 · 女声' },
  { id: 'tide', label: '暗潮 · 男声' },
]

export function Voice({ data, hearing, hasKey, onChange }: { data: Data['voice']; hearing?: Data['hearing']; hasKey?: boolean; onChange: () => void }) {
  const [localOpen, setLocalOpen] = useState(data?.provider === 'local')
  const [asrOpen, setAsrOpen] = useState(false)
  const [detect, setDetect] = useState(false)
  const tools = useApi<DetectedToolsData>(detect ? 'api/kin/fs/detect-tools' : undefined)
  const detectTools = () => {
    if (detect) void tools.reload()
    else setDetect(true)
  }
  const [busy, setBusy] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [note, setNote] = useState<string>()
  const unmountedRef = useRef(false)
  const abortRef = useRef<AbortController>()
  const audioRef = useRef<HTMLAudioElement>()
  const urlRef = useRef<string>()

  const cleanupPreviewAudio = useCallback(() => {
    const player = audioRef.current
    if (player) {
      player.onended = null
      player.onerror = null
      player.pause()
      player.src = ''
      audioRef.current = undefined
    }
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current)
      urlRef.current = undefined
    }
  }, [])

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      abortRef.current?.abort()
      abortRef.current = undefined
      cleanupPreviewAudio()
    }
  }, [cleanupPreviewAudio])

  const isLocal = data?.provider === 'local'
  const currentVoice = data?.voiceId || 'stella'

  const selectDeepSeek = (voiceId: string) => {
    setBusy(true)
    setNote(undefined)
    void api('api/kin/channels/voice', { provider: 'deepseek', voiceId })
      .then(() => onChange(), (err: Error) => { if (!unmountedRef.current) setNote(err.message) })
      .finally(() => { if (!unmountedRef.current) setBusy(false) })
  }

  const preview = async () => {
    if (previewing) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setPreviewing(true)
    setNote(undefined)
    let createdUrl: string | undefined
    try {
      const response = await fetch('api/kin/speak', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '喂，在听吗？我在这里呀。', ...(isLocal ? {} : { voiceId: currentVoice }) }),
        signal: controller.signal,
      })
      if (unmountedRef.current || controller.signal.aborted) return
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string }
        throw new Error(body.error ?? `${response.status}`)
      }
      const blob = await response.blob()
      if (unmountedRef.current || controller.signal.aborted) return
      cleanupPreviewAudio()
      const url = URL.createObjectURL(blob)
      createdUrl = url
      urlRef.current = url
      const player = new Audio(url)
      audioRef.current = player
      let released = false
      const release = () => {
        if (released) return
        released = true
        player.onended = null
        player.onerror = null
        if (audioRef.current === player) audioRef.current = undefined
        if (urlRef.current === url) { URL.revokeObjectURL(url); urlRef.current = undefined }
      }
      player.onended = release
      player.onerror = () => {
        release()
        if (!unmountedRef.current) setNote('试听音频播放失败')
      }
      await player.play()
      createdUrl = undefined
    } catch (err) {
      if (createdUrl) {
        if (urlRef.current === createdUrl) cleanupPreviewAudio()
        else URL.revokeObjectURL(createdUrl)
      }
      if (unmountedRef.current || controller.signal.aborted) return
      setNote((err as Error).message)
    } finally {
      if (abortRef.current === controller) abortRef.current = undefined
      if (!unmountedRef.current) setPreviewing(false)
    }
  }

  return (
    <div className="kin-channel">
      <div className="kin-channel-head">
        <span className="kin-lane-title">她的声音与听写</span>
        <span className="kin-pill" data-state={isLocal || hasKey ? 'connected' : 'stopped'}>
          {isLocal ? '本机语音' : hasKey ? 'DeepSeek 云端' : '未就绪'}
        </span>
      </div>
      <p className="kin-hint">
        {isLocal ? '正在使用本机语音模型；也可以随时切回更快的 DeepSeek 云端合成与识别。'
          : hasKey ? '使用 DeepSeek 语音合成与识别，发语音和实时语音陪伴都会快很多。'
          : '需要在 DSH 凭据里配置 DEEPSEEK_API_KEY，才能启用快速云端语音与听写。'}
      </p>
      <div className="kin-voice-voices">
        {VOICES.map((voice) => (
          <button key={voice.id} type="button" className="kin-chip" disabled={busy || !hasKey}
            title={!hasKey ? '需要先在 DSH 凭据里配置 DEEPSEEK_API_KEY' : undefined}
            data-active={!isLocal && Boolean(hasKey) && currentVoice === voice.id ? '' : undefined}
            onClick={() => { if (hasKey) selectDeepSeek(voice.id) }}>
            {voice.label}
          </button>
        ))}
        {hasKey || isLocal ? (
          <button type="button" className="kin-btn kin-voice-preview" disabled={previewing} onClick={() => void preview()}>
            {previewing ? '合成中…' : '试听一下'}
          </button>
        ) : null}
        {isLocal && hasKey ? (
          <button type="button" className="kin-link" disabled={busy} onClick={() => selectDeepSeek(currentVoice)}>
            切回 DeepSeek 云端
          </button>
        ) : null}
      </div>
      {note ? <p className="kin-error">{note}</p> : null}
      <div className="kin-channel-compact">
        <button type="button" className="kin-link" aria-expanded={localOpen}
          onClick={() => { if (!localOpen && !detect) detectTools(); setLocalOpen(!localOpen) }}>
          {localOpen ? '收起本机语音配置' : '高级：配置本机 MLX 语音模型'}
        </button>
        <button type="button" className="kin-link" aria-expanded={asrOpen}
          onClick={() => { if (!asrOpen && !detect) detectTools(); setAsrOpen(!asrOpen) }}>
          {asrOpen ? '收起本机听写配置' : '配置本机听写（ASR）'}
        </button>
      </div>
      {(localOpen || asrOpen) && <div className="kin-channel-actions">
        <button type="button" className="kin-link" onClick={detectTools} disabled={detect && !tools.data && !tools.error}>
          {detect && !tools.data && !tools.error ? '探测中…' : '探测本机工具'}
        </button>
        {tools.error && <span className="kin-error">探测失败，仍可手动选择程序。</span>}
        {tools.data && !tools.data.python?.length && !tools.data.ffmpeg?.length &&
          <span className="kin-dim">未找到本机程序，可手动选择文件。</span>}
      </div>}
      {localOpen ? (
        <Fields tools={tools.data}
          fields={[
            { key: 'python', label: 'Python', placeholder: '装了 mlx-audio 的 Python 路径' },
            { key: 'model', label: '模型', placeholder: '语音模型所在的文件夹' },
            { key: 'ffmpeg', label: 'ffmpeg', placeholder: 'ffmpeg 的路径' },
            { key: 'voice', label: '音色', placeholder: '不填就是 serena' },
            { key: 'referenceAudio', label: '参考音频', placeholder: '可选：参考音色音频路径' },
            { key: 'referenceText', label: '参考文本', placeholder: '可选：参考音频对应的文字' },
          ]}
          initial={{
            python: data?.python ?? '',
            model: data?.model ?? '',
            ffmpeg: data?.ffmpeg ?? '',
            voice: data?.voice ?? '',
            referenceAudio: data?.referenceAudio ?? '',
            referenceText: data?.referenceText ?? '',
          }}
          action="改用本机语音"
          submit={(values) => api('api/kin/channels/voice', { ...values, provider: 'local' }).then(onChange)}
        />
      ) : null}
      {asrOpen ? (
        <Fields tools={tools.data}
          fields={[
            { key: 'python', label: 'ASR Python', placeholder: '本机语音识别 Python 路径' },
            { key: 'model', label: 'ASR 模型', placeholder: '本机听写模型名称或路径' },
            { key: 'ffmpeg', label: 'ffmpeg', placeholder: '可选：ffmpeg 路径（留空自动探测）' },
          ]}
          initial={{
            python: hearing?.python ?? '',
            model: hearing?.model ?? '',
            ffmpeg: hearing?.ffmpeg ?? '',
          }}
          action="保存本机听写"
          submit={(values) => api('api/kin/channels/hearing', values).then(onChange)}
        />
      ) : null}
    </div>
  )
}

function Head({ title, status, remove }: { title: string; status?: Status; remove?: () => Promise<unknown> | void }) {
  const [confirming, setConfirming] = useState(false)
  const [removing, setRemoving] = useState(false)
  useEffect(() => { if (!remove) setConfirming(false) }, [remove])
  const confirm = () => {
    if (!remove || removing) return
    setRemoving(true)
    Promise.resolve(remove()).finally(() => { setRemoving(false); setConfirming(false) })
  }
  return (
    <div className="kin-channel-head">
      <span className="kin-lane-title">{title}</span>
      <span className="kin-pill" data-state={status?.state ?? 'stopped'}>{status ? STATES[status.state] : '还没设'}</span>
      {remove ? (
        confirming ? (
          <span className="kin-channel-confirm">
            <button type="button" className="kin-link kin-channel-danger" disabled={removing} onClick={confirm}>
              {removing ? '断开中…' : '确认断开'}
            </button>
            <button type="button" className="kin-link" disabled={removing} onClick={() => setConfirming(false)}>取消</button>
          </span>
        ) : (
          <button type="button" className="kin-link kin-channel-remove" onClick={() => setConfirming(true)}>断开</button>
        )
      ) : null}
    </div>
  )
}

/** The login link as a QR code: always dark on white, whatever the theme, so a phone can read it. */
function Code({ text }: { text: string }) {
  // A quiet zone of four modules all round.
  const { path, size } = useMemo(() => {
    const modules = qr(text)
    return { size: modules.length + 8, path: modules.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : ''))).join('') }
  }, [text])
  return (
    <div className="kin-qr" role="img" aria-label="微信登录二维码">
      <svg viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges"><rect width={size} height={size} fill="#fff" /><path d={path} fill="#1d1420" /></svg>
    </div>
  )
}

function Fields({ fields, initial, action, submit, tools, onEditing }: {
  onEditing?: (editing: boolean) => void
  tools?: DetectedToolsData
  fields: { key: string; label: string; placeholder: string; secret?: boolean }[]
  initial: Record<string, string>
  action: string
  submit: (values: Record<string, string>) => Promise<unknown>
}) {
  const [values, setValues] = useState(initial)
  const [state, setState] = useState<'idle' | 'busy' | 'saved' | string>('idle')
  const dirty = useRef(false)
  const revision = useRef(0)
  const edit = (key: string, value: string) => {
    dirty.current = true
    revision.current++
    onEditing?.(true)
    setValues(now => ({ ...now, [key]: value }))
    setState(previous => previous === 'busy' ? previous : 'idle')
  }
  const serialized = JSON.stringify(initial)
  useEffect(() => {
    if (!dirty.current) setValues(initial)
  }, [serialized])
  return (
    <form className="kin-channel-form" onSubmit={(event) => {
      event.preventDefault()
      if (state === 'busy') return
      setState('busy')
      const submitted = revision.current
      submit(values).then(() => {
        if (submitted !== revision.current) return setState('idle')
        dirty.current = false
        setState('saved')
        onEditing?.(false)
      }, (reason: Error) => setState(reason.message))
    }}>
      {fields.map(({ key, label, placeholder, secret }) => {
        const value = values[key] ?? ''
        const binary = key === 'python' || key === 'ffmpeg'
        if (binary || key === 'model' || key === 'referenceAudio') {
          return <div key={key} className="kin-inline-form">
            <span>{label}</span>
            <PathPicker kind={key === 'model' ? 'directory' : 'file'}
              purpose={binary ? 'binary' : key === 'model' ? 'browse-dir' : 'audio'}
              detectedOptions={binary ? tools?.[key] : undefined}
              inputProps={{ 'aria-label': label, autoComplete: 'off', spellCheck: false }}
              value={value} placeholder={placeholder} onChange={next => edit(key, next)} />
          </div>
        }
        return <div key={key} className="kin-inline-form">
          <span>{label}</span>
          {key === 'domain' && <select aria-label="飞书平台" style={{ flex: 'none' }}
            value={DOMAINS.some(([url]) => url === value) ? value : ''}
            onChange={event => edit(key, event.target.value)}>
            {DOMAINS.map(([url, name]) => <option key={url} value={url}>{name}</option>)}
            <option value="">自定义…</option>
          </select>}
          <input type={secret ? 'password' : 'text'} aria-label={label} value={value} placeholder={placeholder}
            autoComplete="off" spellCheck={false} onChange={event => edit(key, event.target.value)} />
        </div>
      })}
      <div className="kin-row-end">
        <span className={state === 'saved' || state === 'idle' || state === 'busy' ? 'kin-dim' : 'kin-error'}>
          {state === 'saved' ? '存好了' : state === 'busy' ? '正在连…' : state === 'idle' ? '' : state}
        </span>
        <button type="submit" className="kin-btn" data-primary="" disabled={state === 'busy'}>{action}</button>
      </div>
    </form>
  )
}
