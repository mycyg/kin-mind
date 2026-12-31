/* A microphone, how loud it is, and what was said into it. Shared by dictation and by talking aloud. */

export interface Ear {
  /** 0..1, how loud it is right now. */
  readonly level: () => number
  /** Writes down what was heard since it was opened, or since the last time. Empty if nothing was. */
  readonly take: (signal: AbortSignal) => Promise<string>
  /** Begins to record. */
  readonly listen: () => void
  readonly mute: (on: boolean) => void
  readonly close: () => void
}

export async function openEar(): Promise<Ear> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
  const audio = new AudioContext()
  const analyser = audio.createAnalyser()
  analyser.fftSize = 512
  audio.createMediaStreamSource(stream).connect(analyser)
  const samples = new Uint8Array(analyser.fftSize)
  let recorder: MediaRecorder | null = null
  let parts: Blob[] = []
  const listen = (): void => {
    parts = []
    recorder = new MediaRecorder(stream)
    recorder.ondataavailable = (event) => { if (event.data.size > 0) parts.push(event.data) }
    recorder.start()
  }
  return {
    listen,
    level: () => {
      analyser.getByteTimeDomainData(samples)
      let sum = 0
      for (const sample of samples) sum += ((sample - 128) / 128) ** 2
      return Math.min(1, Math.sqrt(sum / samples.length) * 4.2)
    },
    take: async (signal) => {
      const now = recorder
      recorder = null
      if (!now || now.state === 'inactive') return ''
      await new Promise<void>((resolve) => {
        now.onstop = () => resolve()
        now.stop()
      })
      const body = new Blob(parts, { type: now.mimeType })
      parts = []
      if (body.size === 0 || signal.aborted) return ''
      const response = await fetch('api/kin/hear', { method: 'POST', body, signal })
      const answer = await response.json() as { text?: string; error?: string }
      if (!response.ok) throw Object.assign(new Error(answer.error), { status: response.status })
      return answer.text?.trim() ?? ''
    },
    mute: (on) => { for (const track of stream.getAudioTracks()) track.enabled = !on },
    close: () => {
      if (recorder?.state === 'recording') recorder.stop()
      recorder = null
      for (const track of stream.getTracks()) track.stop()
      void audio.close()
    },
  }
}

/** Why the microphone did not open. */
export const sayDeaf = (error: unknown): string => ((error as { name?: string } | null)?.name === 'NotAllowedError' ? '麦克风没让用，在浏览器里允许一下' : '麦克风没打开，再试一次')
