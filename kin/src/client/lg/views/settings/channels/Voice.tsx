/* Her voice, each one drawn as it sounds. Pressing one puts it on, and it says a line. */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Painted, type Brush } from '../../../art/index.js'
import { pushToast } from '../../../store.js'
import { Input, Segmented } from '../../../ui/Controls.js'
import { More as Dots } from '../../../ui/Menu.js'
import { isReducedMotion } from '../../../ui/motion.js'
import { PathPickerGlass } from '../../../ui/PathPickerGlass.js'
import { Note } from '../../../ui/Quiet.js'
import { useLens } from '../../../ui/useLens.js'
import { known, sayError, WORDS } from '../../../words.js'
import { detectTools, previewVoice, saveHearing, saveVoice, type ChannelsData, type HearingConfig, type VoiceConfig } from '../../lg-fetch.js'
import { draftValue, More, Row, useRead, type Depth, type SectionProps } from '../kit.js'
import { useDoing } from '../work/doing.js'
import { Deep, Named, Spot } from '../work/parts.js'
import { put, useDrafts } from '../work/tray.js'
import { paintSound, type Sound } from './sound.js'

const LINE = '在听吗？今天也一起去走走吧。'
const LETTERS = [...LINE]
type VoiceId = 'stella' | 'tide' | 'local'
interface Card { readonly id: VoiceId; readonly how: string; readonly sound: Sound }
const CARDS: readonly Card[] = [
  { id: 'stella', how: '女声', sound: { swings: 3.1, strength: .66, grain: .18, pace: 190 } },
  { id: 'tide', how: '男声', sound: { swings: 1.6, strength: .92, grain: .07, pace: 235 } },
  { id: 'local', how: '本地合成', sound: { swings: 2.3, strength: .5, grain: .1, pace: 210 } },
]

const VOICE = 'channels.voice', HEARING = 'channels.hearing'
type Voice = VoiceConfig | null
type Maker = NonNullable<VoiceConfig['provider']> | 'none'
const cardOf = (voice: Voice): VoiceId | null => !voice ? null : voice.provider === 'local' ? 'local' : voice.voiceId === 'tide' ? 'tide' : 'stella'
const nameOf = (id: VoiceId | null, data: ChannelsData): string => id === null ? clearLabel(data) : id === 'local' ? WORDS.voice.local : WORDS.voiceName[id]
/** The host says it in one word, the sandbox in another. */
const hasCloud = (data: ChannelsData): boolean => data.hasDeepSeekKey
const clearLabel = (data: ChannelsData) => hasCloud(data) ? '重置' : '关闭'

interface VoiceProps { readonly data: ChannelsData; readonly accept: (next: ChannelsData) => void }

/** The voice one is trying, and the way to put another one on the save bar. */
function useVoice({ data, accept }: VoiceProps) {
  const voice = draftValue<Voice>(useDrafts(), VOICE, data.voice)
  const change = (after: Voice) => put<Voice>({
    key: VOICE, label: '语音播报', before: data.voice, after, say: (value) => nameOf(cardOf(value), data),
    commit: async (value) => {
      accept(await saveVoice(value ?? { clear: true }))
    },
  })
  return { voice, change }
}

/** Lets a voice say the line, and tells which letter it is at. */
function useSpeaking() {
  const [speaking, setSpeaking] = useState<VoiceId | null>(null)
  const [said, setSaid] = useState(LETTERS.length)
  const stop = useRef<() => void>(() => undefined)
  useEffect(() => () => stop.current(), [])
  const speak = useCallback(async ({ id, sound }: Card) => {
    stop.current()
    const controller = new AbortController()
    const audio = new Audio()
    let timer: ReturnType<typeof setInterval> | undefined, url = ''
    const end = () => {
      controller.abort()
      clearInterval(timer)
      audio.pause()
      if (url) URL.revokeObjectURL(url)
      setSpeaking(null)
      setSaid(LETTERS.length)
    }
    stop.current = end
    setSpeaking(id)
    setSaid(0)
    try {
      const blob = await previewVoice({ text: LINE, voiceId: id === 'local' ? undefined : id }, controller.signal)
      if (controller.signal.aborted) return
      url = URL.createObjectURL(blob)
      audio.src = url
      await audio.play()
      const length = audio.duration * 1000
      timer = setInterval(() => setSaid((n) => n + 1), length > 400 && Number.isFinite(length) ? length / LETTERS.length : sound.pace)
    } catch (error) {
      if (controller.signal.aborted) return
      end()
      pushToast({ message: sayError(error) || '试听失败，请重试', tone: 'bad' })
    }
  }, [])
  useEffect(() => {
    if (speaking && said >= LETTERS.length + 2) stop.current()
  }, [speaking, said])
  return { speaking, said, speak }
}

function Threads({ sound, speaking }: { sound: Sound; speaking: boolean }) {
  const paint = useCallback((brush: Brush) => paintSound(brush, sound, speaking), [sound, speaking])
  return <span className="sound-threads"><Painted paint={paint} fps={speaking && !isReducedMotion() ? 30 : 0}/></span>
}

export function Voices(props: VoiceProps) {
  const { data } = props
  const { voice, change } = useVoice(props)
  const { speaking, said, speak } = useSpeaking()
  const { groupRef, lensRef } = useLens(':scope > [aria-checked="true"]')
  const cloud = hasCloud(data), worn = cardOf(voice)
  const cards = CARDS.filter(({ id }) => id !== 'local' || worn === 'local' || !!data.voice?.python)
  const wear = (card: Card) => {
    if (card.id !== worn) change(card.id === 'local' ? { ...data.voice, provider: 'local' } : { provider: 'deepseek', voiceId: card.id })
    // The preview endpoint uses the saved provider even when given a cloud voice ID.
    if ((card.id === 'local') !== (data.voice?.provider === 'local')) pushToast('请先保存语音合成设置再试听')
    else void speak(card)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const by = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key]
    if (!by) return
    event.preventDefault()
    const enabled = cards.filter(({ id }) => cloud || id === 'local')
    if (!enabled.length) return
    const next = enabled[(enabled.findIndex(({ id }) => id === worn) + by + enabled.length) % enabled.length]!
    wear(next)
    groupRef.current?.querySelectorAll<HTMLElement>('[role="radio"]')[cards.indexOf(next)]?.focus({ preventScroll: true })
  }
  return <Spot id="voice">
    <Row id={VOICE} label="语音播报" wide>
      <div className="sounds-of">
        <div className="sounds" role="radiogroup" aria-label="语音播报" ref={groupRef} data-count={cards.length} onKeyDown={onKeyDown}>
          <i ref={lensRef} className="sound-lens" aria-hidden="true"/>
          {cards.map((card, index) => <button key={card.id} type="button" className="sound" role="radio" aria-checked={card.id === worn} disabled={card.id !== 'local' && !cloud}
            tabIndex={card.id === worn || (worn === null && index === 0) ? 0 : -1} data-speaking={speaking === card.id || undefined} onClick={() => wear(card)}>
            <Threads sound={card.sound} speaking={speaking === card.id}/>
            <b>{nameOf(card.id, data)}</b><small>{card.how}</small>
          </button>)}
        </div>
        {cloud || worn === 'local'
          ? <p className="sound-line" data-on={speaking ? '' : undefined} aria-label={LINE}>{LETTERS.map((letter, i) => <span key={i} aria-hidden="true" data-said={i < said ? '' : undefined}>{letter}</span>)}</p>
          : <Note tone="warn">云端语音不可用，可选择本机语音。</Note>}
      </div>
    </Row>
  </Spot>
}

/** Where the voice is made, and what a computer needs to make it or to listen. */
export function VoiceMaking(props: VoiceProps & Pick<SectionProps, 'paneRef'> & { depth: Depth }) {
  const { data, accept, paneRef, depth } = props
  const { voice, change } = useVoice(props)
  const local = voice?.provider === 'local'
  const select = (provider: Maker) => {
    if (provider === 'none') return change(null)
    if (provider === 'deepseek') return change({ provider, voiceId: voice?.voiceId ?? data.voice?.voiceId ?? 'stella' })
    change({ ...data.voice, ...voice, provider })
  }
  const kept = draftValue<HearingConfig | null>(useDrafts(), HEARING, data.hearing)
  const [typed, setTyped] = useState<Partial<HearingConfig>>({})
  const { run } = useDoing()
  const hear = (patch: Partial<HearingConfig>) => {
    const after = { python: '', ...kept, ...typed, ...patch }
    setTyped(after)
    if (!after.python.trim()) return
    put<HearingConfig | null>({
      key: HEARING, label: '本地语音识别', before: data.hearing, after, say: (value) => value ? '已启用' : '已停用',
      commit: async (value) => { accept({ ...data, hearing: value }); accept(await saveHearing(value ?? { clear: true })); setTyped({}) },
    })
  }
  const deaf = () => run('hearing', async () => {
    const before = data.hearing
    accept(await saveHearing({ clear: true }))
    setTyped({})
    pushToast({ message: '已停用本地语音识别', action: before ? { label: '撤销', run: () => void run('hearing', async () => accept(await saveHearing(before))) } : undefined })
  })
  return <More depth={depth}>
    <Row id={VOICE} label="语音合成" hint={voice === null && data.voice ? (hasCloud(data) ? '将清除自定义配置，恢复默认云端语音。' : '将清除本机语音配置。') : undefined}>
      <Segmented<Maker> label="语音合成" value={voice === null ? 'none' : local ? 'local' : 'deepseek'} options={[{ value: 'deepseek', label: '云端', disabled: !hasCloud(data) }, { value: 'local', label: '本机' }, { value: 'none', label: clearLabel(data) }]}
        onChange={select}/>
    </Row>
    {local && <Deep label="本机语音配置">
      <Programs synthesis paneRef={paneRef} value={voice} edit={(patch) => change({ ...voice, ...patch })}/>
      <div className="fields">
        <Named label="音色名称"><Input label="音色名称" value={voice.voice ?? ''} placeholder="默认" onChange={(name) => change({ ...voice, voice: name })}/></Named>
        <PathPickerGlass paneRef={paneRef} label="参考音频" kind="file" purpose="audio" value={voice.referenceAudio ?? ''} placeholder="可选" allowClear onChange={(path) => change({ ...voice, referenceAudio: path })}/>
        <Named label="参考音频文本" wide><Input label="参考音频文本" value={voice.referenceText ?? ''} placeholder="可选" onChange={(text) => change({ ...voice, referenceText: text })}/></Named>
      </div>
    </Deep>}
    <Spot id="hearing">
      <Row id={HEARING} label="本地语音识别" hint={hasCloud(data) && !local ? '使用云端语音时，录音会发送至 DeepSeek 识别。' : kept?.python ? undefined : '请先配置 Python 路径'}>
        {data.hearing && <Dots label="本地语音识别" items={[{ label: '停用本地语音识别', danger: true, run: () => void deaf() }]}/>}
      </Row>
      <Deep label="语音识别配置"><Programs paneRef={paneRef} value={{ ...kept, ...typed }} edit={hear}/></Deep>
    </Spot>
  </More>
}

/** The three things a computer needs for a voice. What it has of them is found by itself. */
function Programs({ paneRef, value, edit, synthesis = false }: Pick<SectionProps, 'paneRef'> & { synthesis?: boolean; value: Partial<HearingConfig>; edit: (patch: Partial<HearingConfig>) => void }) {
  const { data: found } = useRead(detectTools)
  return <div className="fields">
    <PathPickerGlass paneRef={paneRef} label="Python 路径" kind="file" purpose="binary" detectedOptions={found?.python} value={value.python ?? ''} placeholder="必填" onChange={(python) => edit({ python })}/>
    <PathPickerGlass paneRef={paneRef} label="模型目录" kind="directory" value={value.model ?? ''} placeholder={synthesis ? '必填' : '默认模型'} allowClear onChange={(model) => edit({ model })}/>
    <PathPickerGlass paneRef={paneRef} label="ffmpeg 路径" kind="file" purpose="binary" detectedOptions={found?.ffmpeg} value={value.ffmpeg ?? ''} placeholder={synthesis ? '必填' : '自动检测'} allowClear onChange={(ffmpeg) => edit({ ffmpeg })}/>
  </div>
}
