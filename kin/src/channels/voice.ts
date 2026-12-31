/**
 * Her voice: the local speech model the old host ran (core/adapters/local-speech.mjs driving
 * core/scripts/local_speech.py, Qwen3 TTS on MLX, Ogg Opus out through ffmpeg). One lazy worker answers one
 * line of JSON per request; a delivery's audio is kept under its id so a resend does not speak it again.
 * Kept audio goes to the owner's Trash after 14 days (legacy/host/speech.mjs): a permanent delete stays hers.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { hash } from './store.js'

const DEEPSEEK_API = 'https://api.deepseek.com'

export interface VoiceConfig {
  /** 'deepseek' for fast cloud TTS/ASR, or 'local' for the MLX Qwen3 speech worker. */
  provider?: 'deepseek' | 'local'
  /** DeepSeek TTS voice ('stella' or 'tide'). */
  voiceId?: 'stella' | 'tide' | string
  /** A Python with mlx-audio, the speech model's directory, and ffmpeg. */
  python?: string
  model?: string
  ffmpeg?: string
  /** The model's speaker (default serena), or a reference recording and its words. */
  voice?: string
  referenceAudio?: string
  referenceText?: string
}

export const KEEP_DAYS = 14

export function resolveFfmpeg(configured?: string, fallbacks: string[] = []): string {
  for (const candidate of [configured, ...fallbacks, '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return configured?.trim() || 'ffmpeg'
}

/** Synthesize natural speech WAV via DeepSeek TTS (`POST /v1/tools/tts`). */
export async function synthesizeDeepSeekWav(
  text: string,
  options: { apiKey: string; voiceId?: string; baseUrl?: string; signal?: AbortSignal },
): Promise<Buffer> {
  const clean = text.trim()
  if (!clean) throw new Error('没有可以朗读的内容')
  const url = `${(options.baseUrl ?? DEEPSEEK_API).replace(/\/$/, '')}/v1/tools/tts`
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ text: clean.slice(0, 9500), voice_id: options.voiceId || 'stella', format: 'wav', filter_markdown: true }),
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`DeepSeek 语音合成失败（${response.status}）${detail ? '：' + detail.slice(0, 120) : ''}`)
  }
  const wav = Buffer.from(await response.arrayBuffer())
  if (wav.length <= 44 || wav.subarray(0, 4).toString('latin1') !== 'RIFF') {
    throw new Error('DeepSeek 语音合成返回不完整')
  }
  return wav
}

/** DeepSeek TTS cached to `.ogg` (Ogg Opus) under `dir` by delivery `id` for channels and retries. */
export async function speakDeepSeek(
  text: string,
  id: string,
  dir: string,
  options: { apiKey: string; voiceId?: string; ffmpeg?: string; baseUrl?: string },
): Promise<string> {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, hash(id).slice(0, 32) + '.ogg')
  if (existsSync(file)) return file
  const wav = await synthesizeDeepSeekWav(text, options)
  const ffmpeg = resolveFfmpeg(options.ffmpeg)
  const tag = `${process.pid}.${randomUUID().slice(0, 8)}`
  const wavTmp = join(dir, `tts-${tag}.wav`)
  const oggTmp = join(dir, `tts-${tag}.ogg`)
  writeFileSync(wavTmp, wav, { mode: 0o600 })
  try {
    await promisify(execFile)(ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', '-f', 'wav', '-i', wavTmp, '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', oggTmp], {
      timeout: 60_000,
    })
    renameSync(oggTmp, file)
    return file
  } finally {
    rmSync(wavTmp, { force: true })
    rmSync(oggTmp, { force: true })
  }
}

/** Properly scans RIFF/WAVE chunks for `fmt ` and verifies 16-bit linear PCM (`AudioFormat === 1`). */
export function isPcm16Wav(raw: Buffer): boolean {
  if (raw.length < 12 || raw.subarray(0, 4).toString('latin1') !== 'RIFF' || raw.subarray(8, 12).toString('latin1') !== 'WAVE') return false
  let offset = 12
  while (offset + 8 <= raw.length) {
    const id = raw.subarray(offset, offset + 4).toString('latin1')
    const size = raw.readUInt32LE(offset + 4)
    const dataStart = offset + 8
    if (id === 'fmt ') {
      if (size < 16 || dataStart + 16 > raw.length) return false
      return raw.readUInt16LE(dataStart) === 1 && raw.readUInt16LE(dataStart + 14) === 16
    }
    const next = dataStart + size + (size & 1)
    if (next <= offset) break
    offset = next
  }
  return false
}

/** Detects Tencent SILK v3 audio headers (`#!SILK_V3` or WeChat's `\x02#!SILK_V3`). */
export function isSilkV3(raw: Buffer | Uint8Array): boolean {
  if (raw.length < 9) return false
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  if (buf.subarray(0, 9).toString('latin1') === '#!SILK_V3') return true
  return buf.length >= 10 && buf[0] === 0x02 && buf.subarray(1, 10).toString('latin1') === '#!SILK_V3'
}

const SILK_DECODE_PY = `
import os, sys, wave, pilk
src, dst = sys.argv[1], sys.argv[2]
pcm_path = dst + '.pcm'
rate = 16000
try:
    try:
        pilk.decode(src, pcm_path, rate)
    except TypeError:
        rate = 24000
        pilk.decode(src, pcm_path)
    with open(pcm_path, 'rb') as f:
        pcm = f.read()
    with wave.open(dst, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
finally:
    if os.path.exists(pcm_path):
        os.remove(pcm_path)
`.trim()

/**
 * Decodes WeChat SILK v3 voice into 16kHz mono PCM16 WAV via Python `pilk` (when available) or `ffmpeg`.
 * Throws a clear diagnostic error if neither decoder can handle SILK v3.
 */
export async function decodeSilkToWav(
  inFile: string,
  outWav: string,
  options: { python?: string | string[]; ffmpeg?: string; signal?: AbortSignal } = {},
): Promise<void> {
  const execAsync = promisify(execFile)
  const pythons = options.python === undefined
    ? ['python3']
    : (Array.isArray(options.python) ? options.python : [options.python])
        .map((p) => p.trim())
        .filter((p, i, arr) => Boolean(p) && arr.indexOf(p) === i)
  let pilkError: string | undefined
  for (const python of pythons) {
    try {
      await execAsync(python, ['-c', SILK_DECODE_PY, inFile, outWav], { signal: options.signal, timeout: 60_000 })
      if (existsSync(outWav) && statSync(outWav).size > 44) return
    } catch (error) {
      options.signal?.throwIfAborted()
      pilkError = (error as Error).message
      rmSync(outWav, { force: true })
    }
  }
  const ffmpeg = options.ffmpeg === undefined ? resolveFfmpeg() : options.ffmpeg.trim()
  if (ffmpeg) {
    try {
      await execAsync(ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', '-i', inFile, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', outWav], {
        signal: options.signal, timeout: 60_000,
      })
      if (existsSync(outWav) && statSync(outWav).size > 44) return
    } catch {
      options.signal?.throwIfAborted()
      rmSync(outWav, { force: true })
    }
  }
  rmSync(outWav, { force: true })
  const hint = pilkError?.includes('No module named') ? '（未安装 Python pilk 模块，可运行 pip install pilk）' : '（需安装 Python pilk 或支持 SILK 的 ffmpeg）'
  throw new Error(`微信 SILK v3 语音解码失败${hint}`)
}

/** Transcodes an outbound `.ogg` voice clip to AAC `.m4a` with a friendly `KIN语音-HHMM.m4a` filename for inline WeChat playback. */
export async function transcodeVoiceToM4a(
  oggFile: string,
  ffmpeg?: string,
  now = new Date(),
): Promise<{ file: string; filename: string; cleanup: () => void }> {
  const hhmm = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`
  const filename = `KIN语音-${hhmm}.m4a`
  const dir = mkdtempSync(join(tmpdir(), 'kin-m4a-'))
  const outFile = join(dir, filename)
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  try {
    const bin = resolveFfmpeg(ffmpeg)
    await promisify(execFile)(bin, [
      '-nostdin', '-y', '-loglevel', 'error', '-i', oggFile,
      '-c:a', 'aac', '-b:a', '64k', '-ar', '44100', '-ac', '1', '-movflags', '+faststart', outFile,
    ], { timeout: 60_000 })
    if (!existsSync(outFile) || statSync(outFile).size === 0) throw new Error('m4a 转码结果为空')
    return { file: outFile, filename, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

/** Transcribe audio (path or raw bytes) via DeepSeek ASR (`POST /v1/tools/asr`), decoding SILK v3 or converting containers when needed. */
export async function hearDeepSeek(
  fileOrBytes: string | Buffer,
  options: { apiKey: string; ffmpeg?: string; python?: string | string[]; baseUrl?: string; workDir?: string; signal?: AbortSignal },
): Promise<string | undefined> {
  const raw = typeof fileOrBytes === 'string' ? readFileSync(fileOrBytes) : fileOrBytes
  if (!raw.length) return undefined
  const head = raw.subarray(0, 4).toString('latin1')
  const isOgg = head === 'OggS'
  const isPcmWav = isPcm16Wav(raw)
  let uploadBytes = raw
  let filename = isOgg ? 'audio.ogg' : 'audio.wav'
  let mime = isOgg ? 'audio/ogg' : 'audio/wav'
  const scratch: string[] = []
  try {
    if (!isOgg && !isPcmWav) {
      const dir = options.workDir ?? tmpdir()
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const base = join(dir, `asr-${process.pid}-${randomUUID().slice(0, 8)}`)
      const inFile = typeof fileOrBytes === 'string' ? fileOrBytes : `${base}.bin`
      if (typeof fileOrBytes !== 'string') {
        writeFileSync(inFile, raw, { mode: 0o600 })
        scratch.push(inFile)
      }
      const outWav = `${base}.wav`
      scratch.push(outWav)
      if (isSilkV3(raw)) {
        await decodeSilkToWav(inFile, outWav, { signal: options.signal, python: options.python, ffmpeg: options.ffmpeg })
      } else {
        const ffmpeg = resolveFfmpeg(options.ffmpeg)
        await promisify(execFile)(ffmpeg, ['-nostdin', '-y', '-loglevel', 'error', '-i', inFile, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', outWav], {
          signal: options.signal, timeout: 60_000,
        })
      }
      uploadBytes = readFileSync(outWav)
      filename = 'audio.wav'
      mime = 'audio/wav'
    }
    const form = new FormData()
    form.set('file', new Blob([new Uint8Array(uploadBytes)], { type: mime }), filename)
    const url = `${(options.baseUrl ?? DEEPSEEK_API).replace(/\/$/, '')}/v1/tools/asr`
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${options.apiKey}` },
      body: form,
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`DeepSeek 语音识别失败（${response.status}）${detail ? '：' + detail.slice(0, 120) : ''}`)
    }
    const answer = await response.json() as { text?: string }
    return answer.text?.trim() || undefined
  } finally {
    for (const file of scratch) rmSync(file, { force: true })
  }
}

export class Voice {
  private worker?: ChildProcessWithoutNullStreams
  private waiting?: (answer: { ok: boolean; stage?: string }) => void
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly config: VoiceConfig, private readonly dir: string, private readonly script: string) {}

  speak(text: string, id: string, style = '', signal?: AbortSignal) {
    const run = async () => {
      signal?.throwIfAborted()
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      const file = join(this.dir, hash(id).slice(0, 32) + '.ogg')
      if (existsSync(file)) return file
      const answer = await new Promise<{ ok: boolean; stage?: string }>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', interrupt)
        }
        const interrupt = () => {
          cleanup()
          // Let go of the stuck worker before it is gone: the next request starts one of its own, and nothing
          // the old one still says is taken for that request's answer.
          const stuck = this.worker
          this.worker = undefined
          this.waiting = undefined
          if (stuck) {
            try { stuck.kill('SIGTERM') } catch {}
            setTimeout(() => {
              if (stuck.exitCode === null && stuck.signalCode === null) {
                try { stuck.kill('SIGKILL') } catch {}
              }
            }, 5_000).unref()
          }
          reject(signal?.reason ?? new Error('她的声音三分钟没合成出来'))
        }
        const timer = setTimeout(interrupt, 180_000)
        signal?.addEventListener('abort', interrupt, { once: true })
        this.waiting = (value) => { cleanup(); resolve(value) }
        try {
          this.start().stdin.write(JSON.stringify({
            text, style, voice: this.config.voice ?? 'serena', referenceAudio: this.config.referenceAudio,
            referenceText: this.config.referenceText, generation: {}, file,
          }) + '\n')
        } catch (error) {
          cleanup()
          this.waiting = undefined
          reject(error)
        }
      })
      if (!answer.ok) throw new Error(`她的声音没合成出来（${answer.stage ?? '未知'}）`)
      return file
    }
    const result = this.queue.then(run)
    this.queue = result.catch(() => {})
    return result
  }

  close() {
    try { this.worker?.stdin.end() } catch {}
  }

  private start() {
    if (this.worker) return this.worker
    const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'LANG'].filter((key) => process.env[key]).map((key) => [key, process.env[key]!]))
    const worker = spawn(this.config.python!, ['-u', this.script, this.config.model!, this.config.ffmpeg!], {
      env: { ...env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', PYTHONDONTWRITEBYTECODE: '1', TOKENIZERS_PARALLELISM: 'false' },
      stdio: ['pipe', 'pipe', 'ignore'],
    }) as unknown as ChildProcessWithoutNullStreams
    createInterface({ input: worker.stdout }).on('line', (line) => {
      if (this.worker !== worker) return
      const waiting = this.waiting
      this.waiting = undefined
      try { waiting?.(JSON.parse(line)) } catch { waiting?.({ ok: false, stage: 'protocol' }) }
    })
    const gone = () => {
      if (this.worker !== worker) return
      this.worker = undefined
      this.waiting?.({ ok: false, stage: 'worker stopped' })
      this.waiting = undefined
    }
    worker.stdin.on('error', gone)
    worker.on('exit', gone)
    worker.on('error', gone)
    return (this.worker = worker)
  }
}

const KEEP_MANIFEST = '.keep.json'

/** Records a voice file shown in Desktop chat so 14-day sweeping never breaks Desktop history playback. */
export function keepVoiceFile(dir: string, filePath: string) {
  const name = basename(filePath)
  if (!name.endsWith('.ogg')) return
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const manifest = join(dir, KEEP_MANIFEST)
  let kept: string[] = []
  try {
    if (existsSync(manifest)) {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
      if (Array.isArray(parsed)) kept = parsed.filter((item): item is string => typeof item === 'string')
    }
  } catch { /* recreate manifest if corrupt */ }
  if (kept.includes(name)) return
  kept.push(name)
  const tmp = `${manifest}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  writeFileSync(tmp, JSON.stringify(kept, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, manifest)
}

function keptVoiceFiles(dir: string, extra?: ReadonlySet<string>): Set<string> {
  const kept = new Set<string>(extra)
  const manifest = join(dir, KEEP_MANIFEST)
  try {
    if (existsSync(manifest)) {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
      if (Array.isArray(parsed)) {
        for (const item of parsed) if (typeof item === 'string') kept.add(basename(item))
      }
    }
  } catch { /* ignore unreadable manifest */ }
  return kept
}

/** Audio older than `days` moves into the owner's Trash, one folder a pass; Desktop-referenced clips stay. Returns how many files moved. */
export function sweepVoice(
  dir: string,
  { days = KEEP_DAYS, trash, now = Date.now(), keep }: { days?: number; trash?: string; now?: number; keep?: ReadonlySet<string> } = {},
) {
  if (!existsSync(dir)) return 0
  const kept = keptVoiceFiles(dir, keep)
  const old = readdirSync(dir).filter((name) => {
    if (!name.endsWith('.ogg') || kept.has(name)) return false
    try {
      const info = statSync(join(dir, name))
      return info.isFile() && info.mtimeMs < now - days * 86_400_000
    } catch { return false }
  })
  if (!old.length) return 0
  const macTrash = join(homedir(), '.Trash')
  const xdg = !trash && (process.platform !== 'darwin' || !existsSync(macTrash))
    ? join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'Trash') : undefined
  trash ??= xdg ? join(xdg, 'files') : macTrash
  mkdirSync(trash, { recursive: true, mode: 0o700 })
  if (xdg) mkdirSync(join(xdg, 'info'), { recursive: true, mode: 0o700 })
  const holder = mkdtempSync(join(dir, 'kin-voice-'))
  const moved: string[] = []
  try {
    for (const name of old) {
      renameSync(join(dir, name), join(holder, name))
      moved.push(name)
    }
    const dest = join(trash, basename(holder))
    if (xdg) {
      const stamp = new Date(now - new Date(now).getTimezoneOffset() * 60_000).toISOString().slice(0, 19)
      const path = holder.split('/').map(encodeURIComponent).join('/')
      writeFileSync(join(xdg, 'info', basename(holder) + '.trashinfo'),
        '[Trash Info]\nPath=' + path + '\nDeletionDate=' + stamp + '\n', { flag: 'wx', mode: 0o600 })
    }
    try {
      renameSync(holder, dest)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
      mkdirSync(dest, { recursive: true })
      for (const name of moved) copyFileSync(join(holder, name), join(dest, name))
      for (const name of moved) rmSync(join(holder, name))
      rmdirSync(holder)
    }
    return moved.length
  } catch (error) {
    for (const name of moved) {
      const original = join(dir, name)
      try {
        if (!existsSync(original) && existsSync(join(holder, name))) renameSync(join(holder, name), original)
      } catch { /* rmdir below reports the recovery location */ }
    }
    try { rmdirSync(holder) }
    catch {
      throw new Error('部分语音未能还原，已保留在 ' + holder, { cause: error })
    }
    throw error
  }
}

const UNSET_GRANULE = 0xffffffffffffffffn

/** How long an Ogg Opus file plays, in ms: walks Ogg pages cleanly, ignoring `-1` unset granules, less pre-skip at 48 kHz. */
export function oggDuration(bytes: Uint8Array) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let preSkip: number | undefined
  let lastGranule: bigint | undefined
  let at = 0
  while (at + 27 <= data.length) {
    if (data.subarray(at, at + 4).toString('latin1') !== 'OggS') break
    const segments = data[at + 26]!
    const bodyStart = at + 27 + segments
    if (bodyStart > data.length) break
    let bodyLen = 0
    for (let i = 0; i < segments; i++) bodyLen += data[at + 27 + i]!
    const next = bodyStart + bodyLen
    if (next > data.length) break
    if (preSkip === undefined && bodyLen >= 12 && data.subarray(bodyStart, bodyStart + 8).toString('latin1') === 'OpusHead') {
      preSkip = data.readUInt16LE(bodyStart + 10)
    }
    const granule = data.readBigUInt64LE(at + 6)
    if (granule !== UNSET_GRANULE) lastGranule = granule
    at = next
  }
  if (preSkip === undefined || lastGranule === undefined) return undefined
  const samples = lastGranule - BigInt(preSkip)
  return samples > 0n ? Math.round(Number(samples) / 48) : undefined
}
