/**
 * KIN's channels: the WeChat and Feishu accounts on her page, the transports they start, her voice and her
 * stickers, all shared as the `kinTransports` service. Accounts (with the Feishu secret and the WeChat login)
 * live in `<dataDir>/channels.json`, readable by the owner only; each transport keeps its own state and
 * received media under `<dataDir>/channels/<id>/`.
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-credentials'
import { z } from 'zod'
import { BadRequestError, type Host } from '../index.js'
import { Feishu, type FeishuAccount } from './feishu.js'
import { deleteSticker, listStickers, markUsed, prepareStickerForSend, saveSticker, stickers, stickersAsync, updateSticker, uploadSticker } from './stickers.js'
import type { Inbound, Transport, Transports } from './transport.js'
import { decodeSilkToWav, hearDeepSeek, isSilkV3, resolveFfmpeg, speakDeepSeek, sweepVoice, synthesizeDeepSeekWav, Voice, type VoiceConfig } from './voice.js'
import { WeChat, type WeChatAccount } from './wechat.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    kinTransports: Transports
  }
}

interface Accounts {
  wechat?: WeChatAccount
  feishu?: FeishuAccount
  voice?: VoiceConfig
  hearing?: { python: string; model?: string; ffmpeg?: string }
}

type Id = 'wechat' | 'feishu'

const address = (value: unknown): value is string => typeof value === 'string' && /^https?:\/\/\S+$/.test(value.trim())

function silkFile(file: string) {
  const fd = openSync(file, 'r')
  try {
    const header = Buffer.alloc(16)
    return isSilkV3(header.subarray(0, readSync(fd, header, 0, header.length, 0)))
  } finally { closeSync(fd) }
}

const availableFfmpeg = (path: string) => path === 'ffmpeg' || existsSync(path)

export function channels(host: Host) {
  const accounts = host.load<Accounts>('channels.json', {})
  const save = (candidate: Accounts = accounts) => {
    const file = host.file('channels.json')
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    writeFileSync(tmp, JSON.stringify(candidate, null, 2) + '\n', { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, file)
  }

  const running = new Map<Id, Transport>()
  const listeners = new Set<(message: Inbound) => void>()
  const connectedListeners = new Set<(id: string) => void>()
  const removedListeners = new Set<(id: string) => void>()
  const notifyConnected = (id: Id) => {
    for (const listener of connectedListeners) {
      try { listener(id) } catch (error) { host.log(`a channel reconnect listener failed on ${id}: ${(error as Error).message}`) }
    }
  }
  const notifyRemoved = (id: Id) => {
    for (const listener of removedListeners) {
      try { listener(id) } catch (error) { host.log(`a channel removal listener failed on ${id}: ${(error as Error).message}`) }
    }
  }
  // What arrives before anyone listens waits for the first listener rather than being lost.
  const early: Inbound[] = []
  const arrive = (message: Inbound) => {
    if (!listeners.size) return void early.push(message)
    for (const listener of listeners) {
      try {
        listener(message)
      } catch (error) {
        host.log(`a channel listener failed on ${message.transport} ${message.id}: ${(error as Error).message}`)
      }
    }
  }

  const open = async (id: Id) => {
    await running.get(id)?.close()
    running.delete(id)
    const dir = host.file(join('channels', id))
    const transport = id === 'wechat'
      ? accounts.wechat && new WeChat(accounts.wechat, dir, save, host.log, () => notifyConnected('wechat'), () => ffmpegPath())
      : accounts.feishu && new Feishu(accounts.feishu, dir, host.log, () => notifyConnected('feishu'))
    if (!transport) return
    running.set(id, transport)
    await transport.start(arrive).catch((error: Error) => host.log(`${id} did not start: ${error.message}`))
  }
  void open('wechat')
  void open('feishu')

  const voiceDir = host.file('voice')
  let voice: Voice | undefined
  const ffmpegPath = () => resolveFfmpeg(accounts.voice?.ffmpeg || accounts.hearing?.ffmpeg, [join(host.config.coreSource, '../../runtime/ffmpeg')])
  const silkPythons = () => [host.config.python, accounts.hearing?.python].filter((p): p is string => Boolean(p?.trim()))
  const localVoiceReady = () => Boolean(
    accounts.voice?.python?.trim() && accounts.voice?.model?.trim()
    && (accounts.voice?.ffmpeg?.trim() || availableFfmpeg(ffmpegPath())),
  )
  const localVoice = () => {
    if (!accounts.voice?.python?.trim() || !accounts.voice?.model?.trim()) throw new Error('她的本地声音还没设好')
    const ffmpeg = accounts.voice.ffmpeg?.trim() || ffmpegPath()
    if (!accounts.voice.ffmpeg?.trim() && !availableFfmpeg(ffmpeg)) throw new Error('她的本地声音还没设好（缺少 ffmpeg）')
    voice ??= new Voice({ ...accounts.voice, ffmpeg }, voiceDir, join(host.config.coreSource, '../scripts/local_speech.py'))
    return voice
  }
  const jsonError = (error: string, status: number) => new Response(JSON.stringify({ error }), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
  const deepseekKey = async (): Promise<string | undefined> => {
    const credentials = (host.ctx as { get?: (name: string) => any }).get?.('credentials')
    const resolved = await credentials?.resolve?.(credentialRef('DEEPSEEK_API_KEY')).catch(() => undefined)
    const raw = resolved?.value ?? process.env.DEEPSEEK_API_KEY
    const key = typeof raw === 'string' ? raw.trim() : ''
    return key && key !== 'mock-key' ? key : undefined
  }
  const sweep = () => {
    try {
      const moved = sweepVoice(voiceDir)
      if (moved) host.log(`moved ${moved} voice file(s) older than 14 days to the Trash`)
    } catch (error) {
      host.log(`old voice files not swept: ${(error as Error).message}`)
    }
  }
  sweep()
  const daily = setInterval(sweep, 86_400_000)
  daily.unref()

  host.ctx.effect(() => () => {
    clearInterval(daily)
    voice?.close()
    for (const transport of running.values()) void transport.close()
  }, 'kin channels')

  const transports = {
    get: (id) => running.get(id as Id),
    onInbound(listener) {
      listeners.add(listener)
      for (const message of early.splice(0)) arrive(message)
      return () => void listeners.delete(listener)
    },
    onConnected(listener) {
      connectedListeners.add(listener)
      return () => void connectedListeners.delete(listener)
    },
    onRemoved(listener) {
      removedListeners.add(listener)
      return () => void removedListeners.delete(listener)
    },
    async hearCloud(file) {
      const key = await deepseekKey()
      if (!key) return undefined
      return hearDeepSeek(file, {
        apiKey: key, ffmpeg: ffmpegPath(), python: silkPythons(),
        workDir: host.file('hearing'), baseUrl: process.env.KIN_DEEPSEEK_AUDIO_BASE_URL,
      })
    },
    async hear(file, signal?: AbortSignal) {
      if (accounts.voice?.provider !== 'local') {
        const key = await deepseekKey()
        if (key) {
          return hearDeepSeek(file, {
            apiKey: key, signal, ffmpeg: ffmpegPath(), python: silkPythons(),
            workDir: host.file('hearing'), baseUrl: process.env.KIN_DEEPSEEK_AUDIO_BASE_URL,
          })
        }
      }
      if (!accounts.hearing) return undefined
      let input = file
      let tmpWav: string | undefined
      try {
        if (existsSync(file) && silkFile(file)) {
          const dir = host.file('hearing')
          mkdirSync(dir, { recursive: true, mode: 0o700 })
          tmpWav = join(dir, `silk-${process.pid}-${randomUUID().slice(0, 8)}.wav`)
          await decodeSilkToWav(file, tmpWav, { signal, python: silkPythons(), ffmpeg: ffmpegPath() })
          input = tmpWav
        }
        const { stdout } = await promisify(execFile)(accounts.hearing.python,
          [join(host.config.coreSource, '../scripts/transcribe.py'), input], {
            signal, timeout: 180_000,
            env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
              ...(accounts.hearing.model ? { KIN_ASR_MODEL: accounts.hearing.model } : {}) },
          })
        const line = stdout.split('\n').find((line) => line.startsWith(input + '\t'))
        const [_, duration, ...words] = line?.split('\t') ?? []
        if (!line || duration === 'ERR') throw new Error('本地语音转写失败')
        return words.join('\t').trim() || undefined
      } finally {
        if (tmpWav) rmSync(tmpWav, { force: true })
      }
    },
    async speak(text, id, style) {
      const key = accounts.voice?.provider !== 'local' ? await deepseekKey() : undefined
      if (key) {
        try {
          return await speakDeepSeek(text, id, voiceDir, {
            apiKey: key, voiceId: accounts.voice?.voiceId || 'stella', ffmpeg: ffmpegPath(),
            baseUrl: process.env.KIN_DEEPSEEK_AUDIO_BASE_URL,
          })
        } catch (error) {
          if (!localVoiceReady()) throw error
          host.log(`speak: deepseek failed, falling back to local voice: ${(error as Error).message}`)
        }
      }
      if (!localVoiceReady()) {
        throw new Error('她的声音还没设好')
      }
      return localVoice().speak(text, id, style)
    },
    stickers: (words) => stickers(host.file('memes'), words),
    stickersAsync: (words) => stickersAsync(host.file('memes'), words),
    prepareSticker: (file) => prepareStickerForSend(host.file('memes'), file, ffmpegPath()),
    usedSticker: (id) => markUsed(host.file('memes'), id),
    saveSticker: (input) => saveSticker(host.file('memes'), input),
  } satisfies Transports
  host.ctx.provide('kinTransports', transports)

  // Her chat box's microphone (client/Chat.tsx): DeepSeek ASR first (fast cloud), or local transcription fallback.
  host.route('/api/kin/hear', {
    GET: async () => {
      const key = await deepseekKey()
      const provider = key && accounts.voice?.provider !== 'local' ? 'deepseek' : accounts.hearing ? 'local' : null
      const speaking = Boolean((key && accounts.voice?.provider !== 'local') || localVoiceReady())
      return { hearing: Boolean(provider), provider, speaking }
    },
    POST: async (request) => {
      const bytes = Buffer.from(await request.arrayBuffer())
      const key = accounts.voice?.provider !== 'local' ? await deepseekKey() : undefined
      if (key) {
        const text = await hearDeepSeek(bytes, {
          apiKey: key, signal: request.signal, ffmpeg: ffmpegPath(), python: silkPythons(),
          workDir: host.file('hearing'), baseUrl: process.env.KIN_DEEPSEEK_AUDIO_BASE_URL,
        }).catch((error: Error) => {
          request.signal.throwIfAborted()
          host.log(`a dictation was not heard (deepseek): ${error.message}`)
          throw new Error('语音识别出错了，再试一次吧')
        })
        return { text: text ?? '' }
      }
      const dir = host.file('hearing')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const file = join(dir, randomUUID())
      writeFileSync(file, bytes, { mode: 0o600 })
      try {
        // Ogg Opus, WAV and FLAC are read as they are; SILK v3 goes through pilk/ffmpeg; browser WebM/MP4 goes through ffmpeg.
        let heard = file
        if (isSilkV3(bytes)) {
          heard = file + '.wav'
          await decodeSilkToWav(file, heard, { signal: request.signal, python: silkPythons(), ffmpeg: ffmpegPath() })
        } else if (!['OggS', 'RIFF', 'fLaC'].includes(bytes.toString('latin1', 0, 4))) {
          const ffmpeg = ffmpegPath()
          if (!accounts.voice?.ffmpeg?.trim() && !accounts.hearing?.ffmpeg?.trim() && !availableFfmpeg(ffmpeg)) throw new Error('录下的声音得先用 ffmpeg 转一下，可还没设 ffmpeg（在设置的「她的声音」里填）')
          heard = file + '.wav'
          await promisify(execFile)(ffmpeg, ['-nostdin', '-loglevel', 'error', '-i', file, '-ac', '1', '-ar', '16000', heard], { signal: request.signal, timeout: 60_000 })
            .catch((error: Error) => {
              host.log(`a dictation was not converted: ${error.message}`)
              throw new Error('ffmpeg 没能把这段录音转过来')
            })
        }
        const text = await transports.hear(heard, request.signal).catch((error: Error) => {
          request.signal.throwIfAborted()
          host.log(`a dictation was not heard: ${error.message}`)
          throw new Error('本地听写出了错，再试一次吧')
        })
        return { text: text ?? '' }
      } finally {
        rmSync(file, { force: true })
        rmSync(file + '.wav', { force: true })
      }
    },
  })

  // Direct speech synthesis for the browser's voice preview and live voice companion mode.
  host.route('/api/kin/speak', {
    POST: async (request) => {
      let payload: Partial<{ text: string; voiceId?: string; style?: string }>
      try {
        payload = await host.body<{ text: string; voiceId?: string; style?: string }>(request)
      } catch {
        return jsonError('请求体格式不对', 400)
      }
      const clean = typeof payload.text === 'string' ? payload.text.trim() : ''
      if (!clean) return jsonError('没有可以朗读的内容', 400)
      const speakLocal = async () => {
        const file = await localVoice().speak(clean, `speak:${randomUUID()}`, payload.style, request.signal)
        try {
          const ogg = readFileSync(file)
          return new Response(new Uint8Array(ogg), { headers: { 'content-type': 'audio/ogg', 'cache-control': 'no-store' } })
        } finally {
          rmSync(file, { force: true })
        }
      }
      const preferLocal = accounts.voice?.provider === 'local'
      const hasLocal = localVoiceReady()
      const key = preferLocal ? undefined : await deepseekKey()
      if (preferLocal) {
        if (!hasLocal) return jsonError('本地语音还没配置完整（需要 Python、模型和 ffmpeg）', 503)
        try {
          return await speakLocal()
        } catch (error) {
          return jsonError((error as Error).message || '本地语音合成失败', 503)
        }
      }
      if (key) {
        try {
          const wav = await synthesizeDeepSeekWav(clean, {
            apiKey: key, signal: request.signal, voiceId: payload.voiceId || accounts.voice?.voiceId || 'stella',
            baseUrl: process.env.KIN_DEEPSEEK_AUDIO_BASE_URL,
          })
          return new Response(new Uint8Array(wav), { headers: { 'content-type': 'audio/wav', 'cache-control': 'no-store' } })
        } catch (error) {
          request.signal.throwIfAborted()
          if (hasLocal) {
            host.log(`speak: deepseek failed, falling back to local voice: ${(error as Error).message}`)
            try {
              return await speakLocal()
            } catch (localError) {
              return jsonError((localError as Error).message || '语音合成失败', 503)
            }
          }
          return jsonError((error as Error).message || '语音合成失败', 503)
        }
      }
      if (hasLocal) {
        try {
          return await speakLocal()
        } catch (error) {
          return jsonError((error as Error).message || '本地语音合成失败', 503)
        }
      }
      return jsonError('还没有可用的语音服务：请配置 DEEPSEEK_API_KEY 或本机语音模型', 503)
    },
  })

  // Meme library manager API for World.tsx.
  host.route('/api/kin/memes', {
    GET: async request => {
      const all = listStickers(host.file('memes'))
      if (!request) return { items: all }
      const params = new URL(request.url).searchParams
      const offset = params.has('limit') ? Math.max(0, Math.floor(Number(params.get('offset')) || 0)) : 0
      const limit = Math.max(1, Math.floor(Number(params.get('limit')) || all.length))
      return { items: all.slice(offset, offset + limit), total: all.length, has_more: offset + limit < all.length }
    },
    POST: async (request) => {
      let body: { action?: string; id?: string; description?: string; tags?: string[]; dataUrl?: string; filename?: string }
      try {
        body = await host.body(request)
      } catch {
        return jsonError('请求体格式不对', 400)
      }
      const memesDir = host.file('memes')
      try {
        if (body.action === 'update') {
          const item = updateSticker(memesDir, { id: body.id ?? '', description: body.description ?? '', tags: body.tags })
          return { ok: true, item }
        }
        if (body.action === 'delete') {
          const removed = deleteSticker(memesDir, body.id ?? '')
          return { ok: true, id: removed.id }
        }
        if (body.action === 'upload') {
          const uploaded = uploadSticker(memesDir, {
            dataUrl: body.dataUrl ?? '', filename: body.filename, description: body.description ?? '', tags: body.tags,
          })
          return { ok: true, item: uploaded.item, existed: uploaded.existed }
        }
        return jsonError('不支持的表情包操作', 400)
      } catch (error) {
        const status = (error as { status?: number }).status ?? 400
        return jsonError((error as Error).message || '表情包操作失败', status)
      }
    },
  })

  // Her page: each account's status, never its secret.
  const view = async () => {
    const status = (id: Id) => running.get(id)?.status() ?? { state: 'stopped' as const }
    const { wechat, feishu, voice: speech, hearing } = accounts
    const hasKey = Boolean(await deepseekKey())
    const effectiveVoice = speech ?? (hasKey ? { provider: 'deepseek' as const, voiceId: 'stella', ffmpeg: ffmpegPath() } : null)
    return {
      wechat: wechat ? { baseUrl: wechat.baseUrl, cdnBaseUrl: wechat.cdnBaseUrl, userId: wechat.userId ?? null, status: status('wechat') } : null,
      feishu: feishu ? { appId: feishu.appId, domain: feishu.domain, replyInThread: feishu.replyInThread === true, status: status('feishu') } : null,
      voice: effectiveVoice,
      hearing: hearing
        ? { python: hearing.python, ...(hearing.model ? { model: hearing.model } : {}), ...(hearing.ffmpeg ? { ffmpeg: hearing.ffmpeg } : {}) }
        : null,
      hasDeepSeekKey: hasKey,
    }
  }
  host.route('/api/kin/channels/test', { POST: async request => {
    const parsed = z.strictObject({ id: z.enum(['wechat', 'feishu']) }).safeParse(await host.body(request))
    if (!parsed.success) throw new BadRequestError('未知渠道')
    const { id } = parsed.data
    const start = Date.now()
    const transport = running.get(id)
    const result = transport instanceof WeChat || transport instanceof Feishu ? await transport.probe()
      : { ok: false, error: '请先配置渠道账号' }
    return { id, ms: Date.now() - start, ...result }
  } })
  host.route('/api/kin/channels', { GET: async () => view() })
  host.route('/api/kin/channels/wechat', {
    POST: async (request) => {
      const { baseUrl, cdnBaseUrl } = await host.body<WeChatAccount>(request)
      if (!address(baseUrl) || !address(cdnBaseUrl)) throw new Error('两个地址都要以 http:// 或 https:// 开头')
      accounts.wechat = { ...accounts.wechat, baseUrl: baseUrl.trim(), cdnBaseUrl: cdnBaseUrl.trim() }
      save()
      await open('wechat')
      return view()
    },
  })
  host.route('/api/kin/channels/wechat/login', {
    POST: async () => {
      const wechat = running.get('wechat') as WeChat | undefined
      if (!wechat) throw new Error('先填好微信的地址')
      await wechat.login()
      return view()
    },
  })
  host.route('/api/kin/channels/feishu', {
    POST: async (request) => {
      const { appId, appSecret, domain, replyInThread = accounts.feishu?.replyInThread } = await host.body<FeishuAccount>(request)
      // A secret left empty keeps the one already saved.
      const secret = appSecret?.trim() || accounts.feishu?.appSecret
      if (!appId?.trim() || !secret || !address(domain)) throw new Error('App ID、App Secret 和地址都要填')
      accounts.feishu = { appId: appId.trim(), appSecret: secret, domain: domain.trim(), replyInThread: replyInThread === true }
      save()
      await open('feishu')
      return view()
    },
  })
  host.route('/api/kin/channels/voice', {
    POST: async (request) => {
      const { provider, voiceId, python, model, ffmpeg, voice: speaker, referenceAudio, referenceText, clear } = await host.body<VoiceConfig & { clear?: boolean }>(request)
      const applyOptional = (next: VoiceConfig) => {
        if (speaker !== undefined) {
          if (speaker.trim()) next.voice = speaker.trim()
          else delete next.voice
        }
        if (referenceAudio !== undefined) {
          if (referenceAudio.trim()) next.referenceAudio = referenceAudio.trim()
          else delete next.referenceAudio
        }
        if (referenceText !== undefined) {
          if (referenceText.trim()) next.referenceText = referenceText.trim()
          else delete next.referenceText
        }
      }
      const candidate = { ...accounts }
      if (clear) {
        delete candidate.voice
      } else {
        const next = { ...accounts.voice }
        if (provider !== undefined && provider !== 'local' && provider !== 'deepseek') throw new Error('请选择语音服务')
        if (python !== undefined) next.python = python.trim()
        if (model !== undefined) next.model = model.trim()
        if (ffmpeg !== undefined) {
          if (ffmpeg.trim()) next.ffmpeg = ffmpeg.trim()
          else delete next.ffmpeg
        }
        if (provider === 'deepseek' || (provider === undefined && voiceId !== undefined)) {
          next.provider = 'deepseek'
          next.voiceId = voiceId?.trim() || next.voiceId || 'stella'
        } else if (provider === 'local' || python !== undefined || model !== undefined ||
            (!next.provider && (ffmpeg !== undefined || referenceAudio !== undefined || referenceText !== undefined))) {
          next.provider = 'local'
        }
        if (next.provider === 'local' && (!next.python?.trim() || !next.model?.trim() || !next.ffmpeg?.trim())) {
          throw new Error('Python、模型和 ffmpeg 三个路径都要填')
        }
        applyOptional(next)
        candidate.voice = next
      }
      save(candidate)
      if (candidate.voice) accounts.voice = candidate.voice
      else delete accounts.voice
      voice?.close()
      voice = undefined
      return view()
    },
  })
  host.route('/api/kin/channels/hearing', {
    POST: async (request) => {
      let body: { python?: string; model?: string; ffmpeg?: string; clear?: boolean }
      try {
        body = await host.body(request)
      } catch {
        return jsonError('请求体格式不对', 400)
      }
      if (body.clear || (body.python !== undefined && !body.python.trim() && !body.model?.trim() && !body.ffmpeg?.trim())) {
        delete accounts.hearing
      } else {
        const py = body.python !== undefined ? body.python.trim() : accounts.hearing?.python?.trim()
        if (!py) return jsonError('本地语音识别需要填写 Python 路径', 400)
        const mdl = body.model !== undefined ? body.model.trim() : accounts.hearing?.model?.trim()
        const ff = body.ffmpeg !== undefined ? body.ffmpeg.trim() : accounts.hearing?.ffmpeg?.trim()
        accounts.hearing = { python: py, ...(mdl ? { model: mdl } : {}), ...(ff ? { ffmpeg: ff } : {}) }
      }
      save()
      return view()
    },
  })
  host.route('/api/kin/channels/remove', {
    POST: async (request) => {
      const { id } = await host.body<{ id: Id }>(request)
      if (id !== 'wechat' && id !== 'feishu') throw new Error('没有这个渠道')
      await running.get(id)?.close()
      running.delete(id)
      delete accounts[id]
      save()
      notifyRemoved(id)
      return view()
    },
  })
}
