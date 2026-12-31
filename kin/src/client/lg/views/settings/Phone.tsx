import { useEffect, useMemo, useRef, useState } from 'react'
import { pairPhoneRelay, phonePairingJson, useNowTick } from '../../../api.js'
import { qr } from '../../../qr.js'
import { copyText } from '../../../RichText.js'
import { GlassButton } from '../../ui/Controls.js'
import { Note, Waiting } from '../../ui/Quiet.js'
import { Unfold } from '../../ui/Unfold.js'

export function PhonePairing() {
  const pane = useRef<HTMLElement | null>(null)
  const [source, setSource] = useState<HTMLElement | null>(null)
  const [pair, setPair] = useState<{ code: string; text: string; until: number }>()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const now = useNowTick(!!pair && pair.until > Date.now())
  const seconds = pair ? Math.max(0, Math.ceil((pair.until - Math.max(now, Date.now())) / 1000)) : 0
  const image = useMemo(() => {
    if (!pair) return null
    const rows = qr(pair.text)
    const path = rows.flatMap((row, y) => row.map((dark, x) => dark ? `M${x + 4} ${y + 4}h1v1h-1z` : '')).join('')
    return <svg viewBox={`0 0 ${rows.length + 8} ${rows.length + 8}`} role="img" aria-label="手机配对二维码" shapeRendering="crispEdges"><path d={path}/></svg>
  }, [pair])

  async function generate() {
    request.current?.abort()
    const attempt = request.current = new AbortController()
    setBusy(true)
    setNote('')
    setPair(undefined)
    try {
      const data = await pairPhoneRelay(attempt.signal)
      if (!attempt.signal.aborted) setPair({ code: data.code, text: phonePairingJson(data), until: Date.now() + data.expiresIn * 1000 })
    } catch {
      if (!attempt.signal.aborted) setNote('配对码生成失败，请稍后重试。')
    } finally {
      if (!attempt.signal.aborted) setBusy(false)
    }
  }

  async function copy(value: string) {
    if (!pair || Date.now() >= pair.until) return
    const current = request.current
    const copied = await copyText(value)
    if (current && !current.signal.aborted) setNote(copied ? '已复制' : '复制失败，请使用手机扫码。')
  }

  return <>
    <GlassButton onClick={event => {
      pane.current = event.currentTarget.closest('.kin')
      setSource(event.currentTarget)
      void generate()
    }}>生成配对二维码</GlassButton>
    <Unfold kinRef={pane} sourceEl={source} open={!!source} width={420} label="和手机配对" onClose={() => {
      request.current?.abort()
      setPair(undefined)
      setNote('')
      setSource(null)
    }}>
      <h2 className="u-title">和手机配对</h2>
      <p className="u-sub">请用手机端 Kin 扫码，配对码仅可使用一次。</p>
      {busy ? <Waiting lines={1} height={260}/> : pair && seconds > 0 ? <>
        <div className="qr">{image}</div>
        <p>配对码 {pair.code} · {seconds} 秒后过期</p>
      </> : pair ? <Note tone="warn">配对码已过期</Note> : null}
      {note && (!pair || seconds > 0) ? <Note tone={pair ? 'info' : 'warn'}>{note}</Note> : null}
      <div className="u-acts">
        {pair && seconds > 0 && <>
          <GlassButton onClick={() => void copy(pair.code)}>复制配对码</GlassButton>
          <GlassButton onClick={() => void copy(pair.text)}>复制配对信息</GlassButton>
        </>}
        <GlassButton icon="refresh" busy={busy} onClick={() => void generate()}>重新生成</GlassButton>
      </div>
    </Unfold>
  </>
}
