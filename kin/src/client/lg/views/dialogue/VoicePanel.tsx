/* What is left of the interface while one talks aloud: a line of what is heard, and the waves around the bead. */
import { useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { mix, Painted, rgba } from '../../art/index.js'
import type { Paint } from '../../art/index.js'
import { GlassButton, IconButton } from '../../ui/Controls.js'
import { worldOf } from '../../ui/pane.js'
import type { Phase, Voice } from './voice.js'

const SAYS: Readonly<Record<Phase, string>> = { opening: '在听', listening: '在听', catching: '听到了', thinking: '在想', speaking: '在说' }

export function VoicePanel({ voice }: { readonly voice: Voice }) {
  const { phase, muted, lines, on } = voice
  const end = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (on) end.current?.querySelector<HTMLElement>('.voice-end')?.focus({ preventScroll: true })
  }, [on])
  return (
    <>
      <p className="voice-caption" aria-live="polite">
        {lines.map(({ who, text, part }, index) => (
          <span key={who + text} className="said-aloud" data-who={who} data-past={who === 'you' && index < lines.length - 1 ? '' : undefined}>
            {text.slice(0, Math.ceil(text.length * part))}<span data-wait="">{text.slice(Math.ceil(text.length * part))}</span>
          </span>
        ))}
      </p>
      <div className="voice-row" ref={end}>
        <IconButton name="mic" size={20} label={muted ? '接着听我说' : '先别听'} pressed={muted} className="voice-mute" onClick={voice.mute} />
        <button type="button" className="voice-state" aria-label={phase === 'listening' ? '我说完了' : '停止回复'} onClick={voice.tap}>
          <span role="status">{muted && phase === 'listening' ? '没在听' : SAYS[phase]}</span>
        </button>
        <GlassButton tone="solid" className="voice-end" onClick={voice.end}>结束</GlassButton>
      </div>
    </>
  )
}

interface Ring { readonly at: number; readonly loud: number; readonly out: boolean }
const LIVES = 1700
const EVERY = 230

function ringsPaint(voice: { readonly current: Voice }, kin: HTMLElement | null): Paint {
  const rings: Ring[] = []
  let last = 0
  return ({ ctx, width, height, palette }) => {
    const now = performance.now()
    const loud = voice.current.level()
    const out = voice.current.phase === 'speaking'
    worldOf(kin)?.update({ voice: out ? loud : loud * 0.45 })
    if (loud > 0.2 && now - last > EVERY) {
      last = now
      rings.push({ at: now, loud, out })
    }
    while (rings[0] && now - rings[0].at > LIVES) rings.shift()
    const radius = Math.min(width, height) * 0.2936
    for (const ring of rings) {
      const p = Math.max(0, Math.min(1, (now - ring.at) / LIVES))
      const soft = ring.out ? (1 - p) ** 1.6 * Math.min(1, p * 9) : Math.sin(Math.PI * Math.min(1, p * 1.02)) * (0.35 + 0.65 * p)
      const far = ring.out ? 1 - (1 - p) ** 1.5 : 1 - p
      ctx.strokeStyle = rgba(ring.out ? mix(palette.lum, palette.spec, 0.45) : palette.spec, ring.loud * 0.62 * soft)
      ctx.lineWidth = 0.8 + ring.loud * 1.9 * soft
      ctx.beginPath()
      ctx.arc(width / 2, height / 2, radius * (1.02 + far * 0.66), 0, Math.PI * 2)
      ctx.stroke()
    }
  }
}

/** While you speak, rings run towards her; while she speaks, they run out from her. */
export function VoiceRings({ voice, kin }: { readonly voice: Voice; readonly kin: HTMLElement | null }) {
  const now = useRef(voice)
  now.current = voice
  const paint = useMemo(() => ringsPaint(now, kin), [kin])
  useEffect(() => () => worldOf(kin)?.update({ voice: 0 }), [kin])
  const bead = kin?.querySelector('.cockpit .eclipse')
  return bead ? createPortal(<Painted className="voice-rings" paint={paint} fps={60} />, bead) : null
}
