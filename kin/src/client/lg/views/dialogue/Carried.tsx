import type { ISession } from '@deepseek-ai/dsh-api-session-controller/client'
/* What comes with words: pictures, files, her voice. */
import { useEffect, useRef, useState } from 'react'

import { fileWord } from '../../words.js'
import { GlassIcon } from '../../ui/Controls.js'
import { fileIcon } from './Prose.js'
import type { SentFile, Shot } from './turns.js'
import type { Viewing } from './Viewer.js'

interface PictureProps extends Shot {
  readonly alt: string
  readonly session?: ISession | undefined
  readonly onView: (picture: Viewing) => void
}

export function Picture({ url, stored, width, height, alt, session, onView }: PictureProps) {
  const [own, setOwn] = useState<string>()
  const [broken, setBroken] = useState(false)
  useEffect(() => {
    setBroken(false)
    if (!stored || !session) return undefined
    let here = true
    let made: string | undefined
    session.readAttachment(stored).then((result) => {
      if (!here) return
      if (!result.ok) return setBroken(true)
      made = URL.createObjectURL(new Blob([result.value.data], { type: stored.mediaType }))
      setOwn(made)
    }, () => { if (here) setBroken(true) })
    return () => {
      here = false
      if (made) URL.revokeObjectURL(made)
    }
  }, [session, stored])
  const src = url ?? own
  if (broken) return <span className="rode"><GlassIcon name="photo" size={15} /><span>这张图打不开了</span></span>
  const shape = width && height ? { aspectRatio: `${width} / ${height}`, width: `min(100%, ${Math.round(Math.min(width, 240, (200 * width) / height))}px)` } : undefined
  return (
    <button type="button" className="picture" style={shape} data-empty={src ? undefined : ''} disabled={!src} aria-label={`看大图：${alt}`}
      onClick={(event) => src && onView({ src, alt, from: event.currentTarget })}>
      {src ? <img src={src} alt="" draggable={false} onError={() => setBroken(true)} /> : null}
    </button>
  )
}

export function FilePane({ name }: SentFile) {
  return (
    <span className="file-pane">
      <GlassIcon name={fileIcon(name)} size={18} />
      <span><b>{fileWord(name)}</b><small>{name}</small></span>
    </span>
  )
}

const BARS = 34
const barHeight = (index: number): number => Math.round(5 + 20 * Math.abs(Math.sin(index * 1.7) * Math.cos(index * 0.43 + 1)))

/** Her voice: a key, and bars one can put a finger on to listen from there. */
export function VoiceNote({ src, words }: { readonly src: string; readonly words: string }) {
  const audio = useRef<HTMLAudioElement | null>(null)
  const [playing, setPlaying] = useState(false)
  const [part, setPart] = useState(0)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!playing) return undefined
    let frame = requestAnimationFrame(function follow() {
      const now = audio.current
      if (now && now.duration > 0) setPart(now.currentTime / now.duration)
      frame = requestAnimationFrame(follow)
    })
    return () => cancelAnimationFrame(frame)
  }, [playing])
  const turn = (): void => {
    const now = audio.current
    if (!now) return
    if (playing) now.pause()
    else now.play().then(() => setFailed(false), () => setFailed(true))
  }
  const seek = (event: React.PointerEvent<HTMLElement>): void => {
    const now = audio.current
    const box = event.currentTarget.getBoundingClientRect()
    const at = Math.max(0, Math.min(0.995, (event.clientX - box.left) / box.width))
    if (!now || !(now.duration > 0)) return
    now.currentTime = at * now.duration
    setPart(at)
  }
  return (
    <>
      <span className="vnote">
        <button type="button" aria-label={playing ? '暂停' : '播放'} aria-pressed={playing} onClick={turn}><GlassIcon name={playing ? 'pause' : 'play'} size={16} /></button>
        <span className="bars" aria-hidden="true"
          onPointerDown={(event) => { if (event.button === 0) { event.currentTarget.setPointerCapture(event.pointerId); seek(event) } }}
          onPointerMove={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) seek(event) }}>
          {Array.from({ length: BARS }, (_, index) => <i key={index} style={{ height: barHeight(index) }} data-past={part > 0 && index / BARS < part ? '' : undefined} />)}
        </span>
        <audio ref={audio} src={src} preload="metadata" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => { setPlaying(false); setPart(0) }} />
      </span>
      {words ? <p className="vnote-words">{words}</p> : null}
      {failed ? <small className="turn-foot" role="status">这段声音放不出来</small> : null}
    </>
  )
}
