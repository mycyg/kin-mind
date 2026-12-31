/* Talking aloud: she listens until one has finished, writes down what was heard, answers in the conversation, and says her answer.
   One touch of the bead ends one's own turn, or stops her in the middle of hers. Talking over her stops her as well. */
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { answerText } from '../../../../model-output.js'
import { navigate, navStore } from '../../store.js'
import type { ViewName } from '../../store.js'
import { sayError } from '../../words.js'
import { openEar, sayDeaf } from './ear.js'
import type { Ear } from './ear.js'

export type Phase = 'opening' | 'listening' | 'catching' | 'thinking' | 'speaking'
export interface Heard { readonly who: 'you' | 'kin' | 'hint'; readonly text: string; /** 0..1, how much of it has been said. */ readonly part: number }

export interface Voice {
  readonly on: boolean
  readonly phase: Phase
  readonly muted: boolean
  /** What stands under the bead: one's own words, and then hers. */
  readonly lines: readonly Heard[]
  readonly start: () => void
  readonly end: () => void
  readonly tap: () => void
  readonly mute: () => void
  readonly level: () => number
}

export interface VoiceHost {
  /** Hands the words to the conversation. False: they were not taken. */
  readonly send: (words: string) => boolean
  readonly stopAnswer: () => void
  readonly answering: boolean
  readonly conversationId: string
  readonly latest: { readonly key: string; readonly text: string; readonly live: boolean } | undefined
  readonly onWrong: (words: string) => void
  /** It is over; so many things were said and answered. */
  readonly onEnd: (turns: number) => void
}

/** This long a pause means that somebody has finished. */
const PAUSE = 950
/** Louder than the room by this much is a voice. */
const VOICE = 0.055
/** How often one listens for somebody talking over her. Well below the dip that is forgiven, so a late timer breaks nothing off. */
const WATCH = 20
/** How long a line stays if there is no sound to it. */
const reads = (text: string): number => 1100 + text.length * 75
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** The session hands us cumulative text. Keep incomplete markup out of speech too. */
function sentences(text: string, final: boolean): string[] {
  const plain = answerText(text)
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)|<(think(?:ing)?|tool(?:[_-]?(?:call|result))?)\b[^>]*>[\s\S]*?(?:<\/\2\s*>|$)/gi, '')
    .replace(/(``?)[\s\S]*?(?:\1|$)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*(?:\)|$)/g, '$1')
    .replace(/(?:https?:\/\/|www\.)[^\s。！？…<>]+/gi, '')
    .replace(/\.(?=\s|$)/g, '.\n')
    .replace(/[*_`#>~]|^\s*[-•]\s+/gm, '')
  return (plain.match(/[^。！？!?…\n]+[。！？!?…\n]*/g) ?? [])
    .filter(line => final || /[。！？!?…\n]$/.test(line))
    .map(line => line.trim()).filter(line => /[\p{L}\p{N}]/u.test(line))
}

async function speech(text: string, signal: AbortSignal): Promise<Blob | null> {
  try {
    const response = await fetch('api/kin/speak', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal })
    return response.ok ? await response.blob() : null
  } catch {
    // The subtitles still work if the voice service is unavailable.
    return null
  }
}

export function playback(conversationId: string, turnId: string, show: (text: string, part: number) => void) {
  const controller = new AbortController()
  const { signal } = controller
  const queue = { conversationId, turnId, sentenceIndex: 0, state: 'waiting' }
  let pieces: string[] = []
  let audio: HTMLAudioElement | undefined
  let next: Promise<Blob | null> | undefined
  let final = false
  let resolve!: () => void
  const done = new Promise<void>(finish => { resolve = finish })

  function stop(): void {
    controller.abort()
    if (audio) {
      audio.pause()
      audio.currentTime = 0
    }
    next = undefined
    pieces = []
    queue.state = 'stopped'
    resolve()
  }

  function prefetch(): void {
    const following = pieces[queue.sentenceIndex + 1]
    if (following && !next) next = speech(following, signal)
  }

  async function play(): Promise<void> {
    while (!signal.aborted && queue.sentenceIndex < pieces.length) {
      const text = pieces[queue.sentenceIndex]
      queue.state = 'loading'
      const blob = await (next ?? speech(text, signal))
      if (signal.aborted) return
      next = undefined
      const source = blob && URL.createObjectURL(blob)
      try {
        audio = source ? new Audio(source) : undefined
        queue.state = 'playing'
        prefetch()
        const heard = audio && await audio.play().then(() => true, () => false)
        const began = performance.now()
        while (!signal.aborted && !audio?.ended) {
          const elapsed = performance.now() - began
          const part = heard && audio?.duration ? audio.currentTime / audio.duration : elapsed / reads(text)
          show(text, Math.min(1, part))
          if (!heard && part >= 1) break
          if (audio?.error) break
          await wait(60)
        }
        if (signal.aborted) return
        show(text, 1)
      } finally {
        audio?.pause()
        audio = undefined
        if (source) URL.revokeObjectURL(source)
      }
      queue.sentenceIndex++
    }
    if (signal.aborted) return
    queue.state = final ? 'finished' : 'waiting'
    if (final) resolve()
  }

  function update(text: string, finished: boolean): void {
    if (signal.aborted || final) return
    pieces = sentences(text, finished)
    final = finished
    if (queue.state === 'playing') prefetch()
    if (queue.state !== 'waiting') return
    void play().catch(error => {
      stop()
      console.error('Kin voice playback failed', error)
    })
  }
  return { queue, update, stop, done }
}

export interface BargeInOptions {
  /** Nothing counts for so many ms after playback has started: a speaker that sets in is not a voice. */
  readonly settleMs?: number
  /** Louder than the floor by this much is somebody talking over her. More than VOICE, for some of her own voice always comes back. */
  readonly threshold?: number
  /** So many ms of voice are meant for her; less is a cough or a door. */
  readonly sustainMs?: number
  /** A gap of up to so many ms, between two syllables, does not break a voice off. */
  readonly dipMs?: number
  /** Where the floor starts, and the lowest it goes. */
  readonly floor?: number
  readonly isMuted?: () => boolean
}

export interface BargeInDetector {
  /** One reading: how loud it is (0..1), and when (ms). The first one starts the clock. True as soon as somebody has talked over her for long enough. */
  readonly hear: (level: number, at: number) => boolean
}

/** The floor never rises above this, so that a raised voice always gets through. */
const LOUDEST_FLOOR = 0.2
/** The floor needs about this long to follow the room. */
const FLOOR_MS = 1200

/** Tells somebody talking over her from the room and from what is left of her own voice. No clock and no microphone of its own. */
export function createBargeInDetector({ settleMs = 260, threshold = 0.095, sustainMs = 220, dipMs = 80, floor: lowest = 0.04, isMuted = () => false }: BargeInOptions = {}): BargeInDetector {
  let floor = lowest
  let began: number | undefined
  let last = 0
  let wasLoud = false
  let voiced = 0
  let silent = 0
  return {
    hear(level, at) {
      if (began === undefined) began = last = at
      const passed = at - last
      last = at
      if (at - began < settleMs || isMuted()) {
        wasLoud = false
        voiced = silent = 0
        return false
      }
      const loud = level > floor + threshold
      if (loud) {
        // Only the time between two loud readings counts, and none if the second came late: nobody knows what was in between.
        if (passed > dipMs) voiced = 0
        else if (wasLoud) voiced += passed
        silent = 0
      } else {
        silent += passed
        if (silent > dipMs) {
          voiced = 0
          // Not before: as long as somebody may be talking, the floor would climb after the voice.
          floor += (Math.max(lowest, Math.min(level, LOUDEST_FLOOR)) - floor) * (1 - Math.exp(-passed / FLOOR_MS))
        }
      }
      wasLoud = loud
      return voiced >= sustainMs
    },
  }
}

/** What stands under the bead at one time: a clause or two, never a page. */
const LINE = 26
function subtitles(text: string): string[] {
  const out: string[] = []
  for (const clause of text.match(/[^，。；！？、,;!?—\n]+[，。；！？、,;!?—\n」』）)]*/g) ?? [text]) {
    const last = out.at(-1)
    if (last !== undefined && last.length + clause.length <= LINE && !/[。！？!?]$/.test(last)) out[out.length - 1] = last + clause
    else out.push(clause)
  }
  return out
}

export function useVoice(canHear: boolean, host: VoiceHost): Voice {
  const [on, setOn] = useState(false)
  const [phase, setPhase] = useState<Phase>('opening')
  const [muted, setMuted] = useState(false)
  const [lines, setLines] = useState<readonly Heard[]>([])
  const latest = useRef(host)
  latest.current = host
  const run = useRef<AbortController | null>(null)
  const ear = useRef<Ear | null>(null)
  const receive = useRef<(() => void) | null>(null)
  const tapped = useRef(false)
  const now = useRef<Phase>('opening')
  const quiet = useRef(false)
  const turns = useRef(0)
  const from = useRef<ViewName>('presence')

  const enterPhase = (next: Phase): void => {
    now.current = next
    setPhase(next)
  }

  /** Until a voice has been heard and has fallen silent, or the bead is touched. False if it is over. */
  async function finished(signal: AbortSignal): Promise<boolean> {
    let room = 0.04
    let spoken = 0
    let silent = 0
    for (let at = performance.now(); !signal.aborted; ) {
      await wait(50)
      if (signal.aborted) return false
      const passed = performance.now() - at
      at += passed
      const loud = quiet.current ? 0 : ear.current?.level() ?? 0
      if (loud > room + VOICE) {
        spoken += passed
        silent = 0
      } else {
        silent += passed
        room += (Math.min(loud, 0.2) - room) * 0.04
      }
      if (tapped.current || (spoken > 180 && silent > PAUSE)) {
        tapped.current = false
        return true
      }
    }
    return false
  }

  function show(text: string, part: number): void {
    enterPhase('speaking')
    const lines = subtitles(text)
    let left = part * text.length
    const at = lines.findIndex((line, index) => index === lines.length - 1 || (left -= line.length) < 0)
    const line = lines[at] ?? text
    const said = Math.min(1, (at < lines.length - 1 ? left + line.length : left) / line.length)
    setLines((all) => [...all.filter(({ who }) => who === 'you'), { who: 'kin', text: line, part: said }])
  }

  /** Stops her in the middle of her turn; the next thing is to listen. */
  const interrupt = useCallback((): void => {
    tapped.current = true
    receive.current?.()
    if (latest.current.answering) latest.current.stopAnswer()
  }, [])

  // React commits each stream snapshot. Do not wait for a polling interval or a final message.
  useLayoutEffect(() => {
    receive.current?.()
  }, [host.latest?.key, host.latest?.text, host.latest?.live, host.answering])

  function answer(before: string | undefined, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      let player: ReturnType<typeof playback> | undefined
      let watch: ReturnType<typeof setInterval> | undefined
      let expired = false
      const timeout = setTimeout(() => { expired = true; read() }, 6000)
      function finish(): void {
        if (receive.current !== read) return
        clearTimeout(timeout)
        clearInterval(watch)
        signal.removeEventListener('abort', finish)
        receive.current = null
        if (player?.queue.state === 'finished') turns.current++
        else player?.stop()
        resolve()
      }
      /** With her first sound the ear opens again. The browser takes her own voice out of it. */
      function speak(text: string, part: number): void {
        show(text, part)
        if (watch !== undefined) return
        ear.current?.mute(quiet.current)
        const detector = createBargeInDetector({ isMuted: () => quiet.current })
        const listen = (): void => { if (detector.hear(ear.current?.level() ?? 0, performance.now())) interrupt() }
        watch = setInterval(listen, WATCH)
        listen()
      }
      function read(): void {
        const { answering, latest: last, conversationId } = latest.current
        if (signal.aborted || tapped.current) return finish()
        if (!last || last.key === before) {
          if (!answering && expired) finish()
          return
        }
        if (!player) {
          player = playback(conversationId, last.key, speak)
          void player.done.then(finish)
        }
        if (player.queue.turnId !== last.key || player.queue.conversationId !== conversationId) return finish()
        player.update(last.text, !answering && !last.live)
      }
      signal.addEventListener('abort', finish, { once: true })
      receive.current = read
      read()
    })
  }

  async function talk(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      tapped.current = false
      enterPhase('listening')
      ear.current?.mute(quiet.current)
      ear.current?.listen()
      if (!(await finished(signal))) return
      enterPhase('catching')
      const words = await ear.current?.take(signal) ?? ''
      if (signal.aborted) return
      if (!words) continue
      ear.current?.mute(true) // until she speaks: a noise in the room must not call off what she is working on
      setLines([{ who: 'you', text: words, part: 1 }])
      const before = latest.current.latest?.key
      if (!latest.current.send(words)) continue
      enterPhase('thinking')
      await answer(before, signal)
    }
  }

  const end = useCallback((): void => {
    if (!run.current) return
    run.current.abort()
    run.current = null
    ear.current?.close()
    ear.current = null
    setOn(false)
    if (from.current !== 'presence' && navStore.getSnapshot().view === 'presence') navigate(from.current)
    latest.current.onEnd(turns.current)
  }, [])
  useLayoutEffect(() => () => {
    run.current?.abort()
    ear.current?.close()
  }, [])

  const start = useCallback((): void => {
    if (run.current) return
    if (!canHear) return latest.current.onWrong('')
    const mine = run.current = new AbortController()
    from.current = navStore.getSnapshot().view
    if (from.current !== 'presence') navigate('presence')
    turns.current = 0
    tapped.current = false
    quiet.current = false
    setMuted(false)
    setLines([{ who: 'hint', text: '我在听。', part: 1 }])
    enterPhase('opening')
    setOn(true)
    openEar().then((made) => {
      if (mine.signal.aborted) return made.close()
      ear.current = made
      return talk(mine.signal)
    }).catch((error: unknown) => {
      if (mine.signal.aborted) return
      const deaf = ear.current === null
      end()
      latest.current.onWrong(deaf ? sayDeaf(error) : sayError(error, 'act'))
    })
  }, [canHear, end])

  useLayoutEffect(() => { end() }, [host.conversationId, end])

  const tap = useCallback((): void => {
    if (now.current === 'listening') tapped.current = true
    else if (now.current === 'speaking' || now.current === 'thinking') interrupt()
  }, [interrupt])
  const mute = useCallback((): void => {
    quiet.current = !quiet.current
    if (now.current === 'listening' || now.current === 'speaking') ear.current?.mute(quiet.current)
    setMuted(quiet.current)
  }, [])
  /** How much there is to hear, of either of the two. */
  const level = useCallback((): number => {
    const t = performance.now() / 1000
    if (now.current === 'listening') return quiet.current ? 0 : ear.current?.level() ?? 0
    if (now.current === 'speaking') return 0.34 + 0.6 * Math.abs(Math.sin(t * 4.3) * Math.sin(t * 1.7 + 0.4))
    return 0.13 + 0.07 * Math.sin(t * 2.6)
  }, [])
  return { on, phase, muted, lines, start, end, tap, mute, level }
}
