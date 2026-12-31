import { existsSync } from 'node:fs'
import { Agent, request as httpsRequest } from 'node:https'
import { connect } from 'node:tls'
import { isIP } from 'node:net'
import { createRequire } from 'node:module'
import type { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { BadRequestError, type Host } from '../index.js'
import { parseSha256Pin } from '../mcp-bridges/index.js'
import { CredentialStore } from '../credential-store.js'
import { chatStream } from './chat-stream.js'
import { HotScreenPublisher } from './hot-screen.js'

const path = '/api/v1/relay/kin'
const file = 'phone-relay.json'
const hello = { type: 'hello', protocol: 1, hostVersion: '0.1.0', capabilities: ['stream', 'ephemeral', 'plates', 'binary'] }
const exact = new Set('home ambient day-timeline owner-state desires/archive app/chat/history app/chat/send app/chat/abort chat hear speak media elsewhere world/summary dreams window-notes memes recall correct calendar steward/goal permission people settings persona features rhythm sensitive-ref'.split(' '))
const families = new Set('scene weather chat diary letters creations explore outing memory memories impressions work skills steward/checkpoints orchestrator contact channels models traits talk appearance health'.split(' '))

function relayPath(path: string) {
  return path.startsWith('/') ? path : '/api/kin/' + path
}

export function isRelayRouteAllowed(method: string, path: string) {
  if (!['GET', 'POST'].includes(method) || typeof path !== 'string') return false
  const full = relayPath(path)
  if (/^\/api\/kin\/scene\/(?:[\w-]+\/)*[\w-]+\.(?:webp|jpg|json|woff2)$/.test(full)) return method === 'GET'
  if (!/^\/api\/kin\/[\w-]+(?:\/[\w-]+)*$/.test(full)) return false
  const key = full.slice('/api/kin/'.length)
  if (key === 'app/chat/upload') return method === 'POST'
  return (method === 'GET' && /^operations\/[\w-]+$/.test(key)) || exact.has(key) || [...families].some(prefix => key === prefix || key.startsWith(prefix + '/'))
    || /^wechat-archive\/(?:status|conversations|tier|events?|eventize|sync|event\/[\w-]+)$/.test(key)
}

// The Agent hands the HTTP request a socket only after its leaf pin has matched.
// This also works for a private, self-signed leaf and never falls back to unpinned TLS.
export function pinnedAgent(pin: string) {
  const expected = parseSha256Pin(pin)
  if (!expected) throw new BadRequestError('证书指纹无效')
  const agent = new Agent({ keepAlive: true })
  agent.createConnection = (opts, callback) => {
    const host = opts.hostname ?? opts.host!
    const socket = connect({ host, port: Number(opts.port || 443), servername: isIP(host) ? undefined : host,
      rejectUnauthorized: false })
    const fail = (error: Error) => {
      socket.destroy()
      callback!(error, socket)
    }
    socket.once('error', fail)
    socket.setTimeout(10_000, () => socket.destroy(Error('TLS timeout')))
    socket.once('secureConnect', () => {
      socket.removeListener('error', fail)
      socket.setTimeout(0)
      const fingerprint = socket.getPeerCertificate().fingerprint256
      if (!fingerprint || !expected.equals(parseSha256Pin(fingerprint)!)) return fail(Error('TLS pin mismatch'))
      callback!(null, socket)
    })
    return undefined
  }
  return agent
}

type Frame = Record<string, unknown>
type Send = (frame: Frame | Buffer) => Promise<void>
type RequestFrame = { type: string; id: string; method: string; path: string; query?: string | Record<string, string>
  headers?: Record<string, string>; body?: unknown; data?: string | Buffer; data_b64?: string; clientRequestId?: string; stream?: boolean }
type Inflight = {
  id: string; abort: AbortController; upload?: ReadableStreamDefaultController<Uint8Array>; size: number; max: number
  headSent?: boolean; rejected?: boolean
}
const binaryId = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i
function binaryChunk(id: string, seq: number, bytes: Buffer) {
  const header = Buffer.alloc(21)
  header[0] = 2
  Buffer.from(id.replaceAll('-', ''), 'hex').copy(header, 1)
  header.writeUInt32BE(seq, 17)
  return Buffer.concat([header, bytes])
}

const STATUS_ERROR_DEFAULTS: Record<number, { code: string; error: string; retryable: boolean }> = {
  400: { code: 'bad_request', error: '请求参数有误', retryable: false },
  401: { code: 'unauthorized', error: '认证未通过', retryable: false },
  403: { code: 'forbidden', error: '当前接口不允许访问', retryable: false },
  404: { code: 'not_found', error: '没有这个接口', retryable: false },
  405: { code: 'method_not_allowed', error: '不支持的请求方式', retryable: false },
  409: { code: 'conflict', error: '状态已更新，请刷新后重试', retryable: false },
  410: { code: 'gone', error: '目标内容已不可用', retryable: false },
  413: { code: 'payload_too_large', error: '上传内容过大', retryable: false },
  429: { code: 'rate_limited', error: '请求过于频繁，请稍后再试', retryable: true },
  502: { code: 'relay_error', error: '中继请求失败', retryable: true },
  503: { code: 'service_unavailable', error: '服务暂时不可用', retryable: true },
  504: { code: 'relay_timeout', error: '请求超时', retryable: true },
}

function defaultErrorForStatus(status: number) {
  return STATUS_ERROR_DEFAULTS[status] ?? {
    code: status >= 500 ? 'internal_error' : `http_${status}`,
    error: status >= 500 ? '请求处理失败' : '请求未能完成',
    retryable: status === 429 || status >= 500,
  }
}

function normalizeErrorJson(status: number, raw: string): string {
  const fallback = defaultErrorForStatus(status)
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>
      const errorText = typeof obj.error === 'string' && obj.error.trim()
        ? obj.error.trim()
        : typeof obj.detail === 'string' && obj.detail.trim()
          ? obj.detail.trim()
          : fallback.error
      const code = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim() : fallback.code
      const retryable = typeof obj.retryable === 'boolean' ? obj.retryable : fallback.retryable
      return JSON.stringify({ ...obj, error: errorText, code, retryable })
    }
  } catch { /* non-JSON body */ }
  return JSON.stringify({ error: raw.trim() || fallback.error, code: fallback.code, retryable: fallback.retryable })
}

function parseRetryAfterMs(header: string | string[] | undefined): number | undefined {
  const raw = Array.isArray(header) ? header[0] : header
  if (!raw?.trim()) return undefined
  const seconds = Number(raw.trim())
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(600_000, Math.max(1_000, Math.round(seconds * 1_000)))
  const at = Date.parse(raw)
  if (Number.isFinite(at)) {
    const delta = at - Date.now()
    if (delta > 0) return Math.min(600_000, Math.max(1_000, delta))
  }
  return undefined
}

class RelayHttpError extends Error {
  constructor(readonly status: number, readonly retryAfterMs?: number) {
    super('relay-http-' + status)
  }
}

export class RelayDispatch {
  private active = new Map<string, Inflight>()
  constructor(private host: Pick<Host, 'dispatchRoute'>, private send: Send, private binary = true) {}
  close() {
    for (const entry of this.active.values()) entry.abort.abort()
    this.active.clear()
  }
  receiveBinary(bytes: Buffer) {
    if (bytes.length < 21 || bytes[0] !== 1) throw Error('invalid-binary-frame')
    const id = bytes.subarray(1, 17).toString('hex')
    return this.receive({ type: 'req_chunk', id, data: bytes.subarray(21) } as RequestFrame)
  }
  private async sendError(id: string, status: number, code: string, error: string, retryable = false) {
    await this.send({ type: 'res_head', id, status, contentType: 'application/json; charset=utf-8', headers: {} })
    await this.send({ type: 'res_chunk', id, seq: 0, data: JSON.stringify({ error, code, retryable }) })
    await this.send({ type: 'res_end', id, ok: false })
  }
  async receive(frame: RequestFrame) {
    const { id, type, method } = frame
    const key = binaryId.test(id) ? id.replaceAll('-', '').toLowerCase() : id
    const current = this.active.get(key)
    if (type === 'cancel') { current?.abort.abort(); return }
    if (type === 'req_end') { current?.upload?.close(); if (current) current.upload = undefined; return }
    const chunk = frame.data ?? frame.data_b64
    if (type === 'req_chunk' && current?.upload && chunk) {
      if (current.rejected) return
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'base64')
      current.size += data.length
      if (current.size > current.max) {
        current.rejected = true
        current.abort.abort()
        if (!current.headSent) {
          current.headSent = true
          await this.sendError(current.id, 413, 'payload_too_large', '上传内容过大', false)
        } else {
          await this.send({ type: 'res_err', id: current.id, ok: false, status: 413, code: 'payload_too_large', error: '上传内容过大', detail: '上传内容过大', retryable: false })
        }
      } else current.upload.enqueue(data)
      return
    }
    if (type !== 'req' || !id || current) return
    if (!isRelayRouteAllowed(method, frame.path)) {
      return await this.sendError(id, 403, 'route_not_allowed', '当前接口不允许通过手机中继访问', false)
    }
    const path = relayPath(frame.path)
    const upload = method === 'POST' && ['/api/kin/hear', '/api/kin/appearance/wallpaper', '/api/kin/memes', '/api/kin/app/chat/send', '/api/kin/app/chat/upload'].includes(path)
    const max = upload ? 4 * 1024 * 1024 : 128 * 1024
    const abort = new AbortController()
    const entry: Inflight = { id, abort, size: 0, max }
    const { signal } = abort
    this.active.set(key, entry)
    try {
      const url = new URL(path, 'https://kin.local')
      url.search = typeof frame.query === 'string' ? frame.query : new URLSearchParams(frame.query).toString()
      const headers = new Headers(frame.headers)
      headers.delete('authorization')
      headers.delete('cookie')
      if (frame.clientRequestId) headers.set('X-Client-Request-Id', frame.clientRequestId)
      const init: RequestInit & { duplex?: 'half' } = { method, headers, signal }
      if (method === 'POST') {
        if (frame.body === undefined || (frame.stream && frame.body === null)) {
          init.duplex = 'half'
          init.body = new ReadableStream({ start(c) { entry.upload = c } })
          signal.addEventListener('abort', () => {
            if (entry.upload) {
              try { entry.upload.error(signal.reason ?? Error('aborted')) } catch { /* already closed */ }
              entry.upload = undefined
            }
          }, { once: true })
        } else {
          init.body = typeof frame.body === 'string' ? frame.body : JSON.stringify(frame.body ?? {})
          if (Buffer.byteLength(init.body) > max) {
            entry.headSent = true
            return await this.sendError(id, 413, 'payload_too_large', '上传内容过大', false)
          }
        }
      }
      const response = await this.host.dispatchRoute(new Request(url, init))
      if (signal.aborted) { await response.body?.cancel(); return }
      const contentType = response.headers.get('content-type') ?? 'application/octet-stream'
      if (!response.ok) {
        const readable = /^(?:application\/(?:[\w.-]+\+)?json|text\/plain)\b/i.test(contentType)
        if (!readable) await response.body?.cancel()
        const normalized = normalizeErrorJson(response.status, readable ? await response.text() : '')
        if (signal.aborted) return
        const outHeaders = Object.fromEntries(response.headers)
        delete outHeaders['content-length']
        outHeaders['content-type'] = 'application/json; charset=utf-8'
        entry.headSent = true
        await this.send({ type: 'res_head', id, status: response.status, contentType: 'application/json; charset=utf-8', headers: outHeaders })
        await this.send({ type: 'res_chunk', id, seq: 0, data: normalized })
        await this.send({ type: 'res_end', id, ok: false })
        return
      }
      entry.headSent = true
      await this.send({ type: 'res_head', id, status: response.status, contentType, headers: Object.fromEntries(response.headers) })
      const reader = response.body?.getReader()
      const decoder = /^(text\/|application\/(?:json|x-ndjson))/.test(contentType) ? new TextDecoder() : undefined
      let seq = 0
      if (reader) {
        signal.addEventListener('abort', () => void reader.cancel(), { once: true })
        while (!signal.aborted) {
          const { done, value } = await reader.read()
          if (done) break
          for (let offset = 0; offset < value.length && !signal.aborted; offset += 24576) {
            const chunk = Buffer.from(value.subarray(offset, offset + 24576))
            if (!decoder && this.binary && binaryId.test(id)) await this.send(binaryChunk(id, seq++, chunk))
            else {
              const data = decoder ? decoder.decode(chunk, { stream: true }) : chunk.toString('base64')
              if (data) await this.send({ type: 'res_chunk', id, seq: seq++, data, ...(!decoder && { encoding: 'base64' }) })
            }
          }
        }
      }
      const last = decoder?.decode()
      if (last && !signal.aborted) await this.send({ type: 'res_chunk', id, seq, data: last })
      if (!signal.aborted) await this.send({ type: 'res_end', id, ok: response.ok })
    } catch {
      if (!signal.aborted) {
        if (!entry.headSent) {
          entry.headSent = true
          await this.sendError(id, 500, 'relay_error', '请求处理失败', true)
        } else {
          await this.send({ type: 'res_err', id, ok: false, code: 'relay_error', error: '请求处理失败', detail: '请求处理失败', retryable: true })
        }
      }
    } finally { this.active.delete(key) }
  }
}

type Socket = EventEmitter & { send(data: string | Buffer, callback: (error?: Error) => void): void; terminate(): void }
const WebSocket = createRequire(import.meta.url)('ws') as new(url: string, options: object) => Socket
const settings = z.strictObject({
  enabled: z.boolean(), baseUrl: z.url().refine(raw => {
    const url = new URL(raw)
    return ['https:', 'wss:'].includes(url.protocol) && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
  }), tlsPinSha256: z.string().refine(v => !v || !!parseSha256Pin(v)).default(''), token: z.string().trim().min(1).optional(),
})
// Missing in legacy settings means the environment credential. Null explicitly detaches it after a move.
type Config = Omit<z.infer<typeof settings>, 'token'> & { tokenRef?: string | null }
const backoff = [1000, 2000, 4000, 8000, 15000]

export class PhoneRelay {
  private stopSignal?: AbortController
  private publisher?: HotScreenPublisher
  private readonly notifiedAsks = new Set<string>()
  private notifiedWeather?: Map<string, number>
  private state = 'stopped'
  private config?: Config
  private prefill?: Pick<Config, 'baseUrl' | 'tlsPinSha256'>
  constructor(private host: Host, private store = new CredentialStore(host.ctx)) {
    this.config = host.load<Config | undefined>(file, undefined)
  }
  async seedFromMcpBridge() {
    if (this.config || existsSync(this.host.file(file))) return
    const rows = this.host.load<unknown>('mcp-bridges.json', [])
    if (!Array.isArray(rows)) return
    const bridge = z.object({
      id: z.string(), enabled: z.boolean().optional(), url: z.string().optional(), urlRef: z.string().optional(),
      tlsPinSha256: z.string().default(''), hostToken: z.string().optional(),
      headers: z.record(z.string(), z.string()).optional(), headersRef: z.string().optional(),
      allowTools: z.array(z.string()).optional(), background: z.object({ calls: z.array(z.object({ tool: z.string() })).default([]) }).optional(),
    })
    for (const row of rows) {
      const parsed = bridge.safeParse(row)
      if (!parsed.success || parsed.data.enabled === false) continue
      const b = parsed.data
      const tools = [...b.allowTools ?? [], ...b.background?.calls.map(c => c.tool) ?? []]
      if (!/(^|[-_])phone($|[-_])/i.test(b.id) && !tools.some(t => /^phone_(status|health|usage|location)$/.test(t))) continue
      const raw = b.urlRef ? await this.store.read(b.urlRef) : b.url
      if (!raw || !URL.canParse(raw)) continue
      const url = new URL(raw)
      if (url.protocol !== 'https:' || url.username || url.password || (b.tlsPinSha256 && !parseSha256Pin(b.tlsPinSha256))) continue
      this.prefill = { baseUrl: url.origin, tlsPinSha256: b.tlsPinSha256 }
      // MCP Authorization and phone pairing credentials have different scopes.
      const headers = b.headersRef ? JSON.parse((await this.store.read(b.headersRef)) ?? '{}') : b.headers
      const explicit = Object.entries(headers ?? {}).find(([name]) => /^x-(?:bridge-)?kin-(?:host-)?token$/i.test(name))?.[1]
      const token = b.hostToken?.trim() || (typeof explicit === 'string' && explicit.trim())
      const hostToken = token || process.env.BRIDGE_KIN_TOKEN?.trim()
      if (!hostToken || hostToken === process.env.BRIDGE_PHONE_TOKEN?.trim()) return
      if (this.config || existsSync(this.host.file(file))) return
      this.config = await this.store.save<Config>(this.host.file(file), async put => ({
        ...this.prefill!, enabled: true, tokenRef: token ? await put(token) : 'BRIDGE_KIN_TOKEN',
      }))
      return
    }
  }
  status() {
    return { state: this.state, enabled: !!this.config?.enabled,
      ...(!this.config && this.prefill && { prefillFromMcpBridge: this.prefill }) }
  }
  view() {
    const { enabled = false, baseUrl = '', tlsPinSha256 = '', tokenRef } = this.config ?? { ...this.prefill, enabled: false, tokenRef: undefined }
    // Only expose presence of the host relay token (BRIDGE_KIN_TOKEN); never leak plaintext or reuse phone pairing token.
    const env = process.env.BRIDGE_KIN_TOKEN?.trim()
    const hasToken = tokenRef === null ? false : tokenRef && tokenRef !== 'BRIDGE_KIN_TOKEN'
      ? tokenRef !== 'BRIDGE_PHONE_TOKEN' : !!env && env !== process.env.BRIDGE_PHONE_TOKEN?.trim()
    return { enabled, baseUrl, tlsPinSha256, hasToken }
  }
  async configure(input: unknown) {
    const parsed = settings.safeParse(input)
    if (!parsed.success) throw new BadRequestError('请检查中继地址、凭据和证书指纹')
    const { token, ...config } = parsed.data
    const phoneToken = process.env.BRIDGE_PHONE_TOKEN?.trim()
    if (token && phoneToken && token === phoneToken) {
      throw new BadRequestError('主机中继凭据不能与手机端凭据相同')
    }
    const previous = this.config?.tokenRef
    const originChanged = Boolean(this.config?.baseUrl && new URL(this.config.baseUrl).origin !== new URL(config.baseUrl).origin)
    if ((originChanged || previous === null) && !token && config.enabled) {
      throw new BadRequestError('中继地址已更改，请重新输入主机连接凭据')
    }
    const next: Config = await this.store.save<Config>(this.host.file(file), async put => {
      const tokenRef = token ? await put(token) : originChanged || previous === null ? null : (previous ?? 'BRIDGE_KIN_TOKEN')
      return { ...config, tokenRef }
    })
    this.config = next
    this.start()
    if (previous && previous !== next.tokenRef) await this.store.revoke(previous)
    return this.view()
  }
  stop() {
    this.stopSignal?.abort()
    this.publisher?.stop()
    this.publisher = undefined
    this.state = 'stopped'
  }
  changed(immediate = false) { this.publisher?.changed(immediate) }
  proactive(id: string) {
    void this.publisher?.alert('proactive', id, false, 'Kin 有新消息').catch(() => this.host.log('phone-relay: 通知失败'))
  }
  start() {
    this.stop()
    if (!this.config?.enabled) return
    const { signal } = this.stopSignal = new AbortController()
    void this.run(this.config, signal).catch(() => {
      if (!signal.aborted) this.state = 'configuration-error'
    })
  }
  revoked() { this.publisher?.revoked() }
  taskCompleted(id: string, tainted: boolean, label: string) {
    this.publisher?.changed(true)
    void this.publisher?.alert('task_completed', id, tainted, label).catch(() => this.host.log('phone-relay: 任务通知失败'))
  }
  async pair(signal: AbortSignal) {
    const config = this.config
    const headers = { 'Cache-Control': 'no-store' }
    if (!config?.enabled) return Response.json({ error: '请先配置并开启手机中继' }, { status: 400, headers })
    const connection = await this.connection(config, signal).catch(() => undefined)
    if (!connection) return Response.json({ error: '请检查中继地址、证书和主机凭据' }, { status: 400, headers })
    try {
      const { code, expiresIn } = z.object({ code: z.string().min(1), expiresIn: z.number().positive() })
        .parse(await connection.http('/pair', {}))
      const { tlsPinSha256 } = config
      return Response.json({ url: connection.url.origin, code, expiresIn, ...(tlsPinSha256 && { tlsPinSha256 }) }, { headers })
    } catch {
      return Response.json({ error: '中继未能签发配对码' }, { status: 502, headers })
    } finally { connection.agent.destroy() }
  }
  private async connection(config: Config, signal: AbortSignal) {
    const url = new URL(path, config.baseUrl)
    url.protocol = 'https:'
    if (config.tokenRef === null || config.tokenRef === 'BRIDGE_PHONE_TOKEN') throw Error('invalid-kin-token')
    const token = (await this.store.read(config.tokenRef ?? 'BRIDGE_KIN_TOKEN'))?.trim()
    const phoneToken = process.env.BRIDGE_PHONE_TOKEN?.trim()
    if (!token || (phoneToken && token === phoneToken)) throw Error('invalid-kin-token')
    const agent = config.tlsPinSha256 ? pinnedAgent(config.tlsPinSha256) : new Agent({ keepAlive: true })
    const headers = { authorization: 'Bearer ' + token }
    const http = (suffix: string, frame?: Frame | Buffer) => new Promise<any>((resolve, reject) => {
      const req = httpsRequest(url.href + suffix, { agent, headers: { ...headers, 'content-type': 'application/json' },
        method: frame ? 'POST' : 'GET', signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]) }, res => {
        const parts: Buffer[] = []
        res.on('data', part => parts.push(part))
        res.on('error', reject)
        res.on('end', () => {
          if (!res.statusCode || res.statusCode >= 300) {
            return reject(new RelayHttpError(res.statusCode ?? 0, parseRetryAfterMs(res.headers['retry-after'])))
          }
          const body = Buffer.concat(parts).toString()
          try { resolve(body ? JSON.parse(body) : null) } catch { reject(Error('relay-json')) }
        })
      })
      req.on('error', reject)
      req.end(frame && JSON.stringify(frame))
    })
    return { agent, http, url, headers }
  }
  private async run(config: Config, signal: AbortSignal) {
    const { agent, http, url, headers } = await this.connection(config, signal)
    const connected = (mode: string, send: Send) => {
      this.state = mode
      this.publisher = new HotScreenPublisher(this.host, send, {
        notified: this.notifiedAsks,
        ...(this.notifiedWeather ? { weather: this.notifiedWeather } : {}),
      })
      if (!this.notifiedWeather) {
        this.notifiedWeather = (this.publisher as unknown as { notifiedWeather: Map<string, number> }).notifiedWeather
      }
      this.publisher.start()
    }
    let failures = 0
    try {
      while (!signal.aborted) {
        this.state = 'connecting'
        let upgraded = false
        let retryAfterMs: number | undefined
        try {
          await new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(url.href.replace(/^https:/, 'wss:'), { agent, headers, handshakeTimeout: 10_000, perMessageDeflate: false })
            const terminate = () => ws.terminate()
            const send: Send = frame => new Promise((ok, fail) => ws.send(Buffer.isBuffer(frame) ? frame : JSON.stringify(frame),
              error => error ? fail(error) : ok()))
            const dispatch = new RelayDispatch(this.host, send)
            const watchdog = setTimeout(terminate, 35_000).unref()
            let unexpected: RelayHttpError | undefined
            signal.addEventListener('abort', terminate, { once: true })
            ws.on('unexpected-response', (_req: unknown, res: { statusCode?: number; headers: Record<string, string | string[] | undefined>; resume(): void }) => {
              unexpected = new RelayHttpError(res.statusCode ?? 0, parseRetryAfterMs(res.headers['retry-after']))
              res.resume()
              ws.terminate()
            })
            ws.on('ping', () => watchdog.refresh())
            ws.on('open', () => {
              upgraded = true
              failures = 0
              void send(hello).catch(terminate)
              connected('wss', send)
            })
            ws.on('message', (bytes: Buffer, binary: boolean) => {
              try {
                if (binary) return void dispatch.receiveBinary(bytes).catch(terminate)
                const frame = JSON.parse(bytes.toString())
                if (frame.type === 'ping') {
                  watchdog.refresh()
                  void send({ type: 'pong' }).catch(terminate)
                } else void dispatch.receive(frame).catch(terminate)
              }
              catch { terminate() }
            })
            ws.on('error', () => ws.terminate())
            ws.once('close', () => {
              clearTimeout(watchdog)
              signal.removeEventListener('abort', terminate)
              dispatch.close()
              if (upgraded || signal.aborted) resolve()
              else reject(unexpected ?? Error('upgrade-failed'))
            })
          })
        } catch (wsError) {
          if (signal.aborted) break
          if (wsError instanceof RelayHttpError && (wsError.status === 401 || wsError.status === 403)) {
            this.state = 'configuration-error'
            return
          }
          if (wsError instanceof RelayHttpError && wsError.status === 429) {
            retryAfterMs = wsError.retryAfterMs
          } else {
            const send: Send = async frame => { await http('/respond', frame) }
            const dispatch = new RelayDispatch(this.host, send, false)
            let failed = false
            try {
              await send(hello)
              connected('poll', send)
              while (!signal.aborted && !failed) {
                const result = await http('/poll?wait=25')
                failures = 0
                const frames = result?.frames ?? (Array.isArray(result) ? result : result ? [result] : [])
                for (const frame of frames) void dispatch.receive(frame).catch(() => { failed = true })
              }
            } catch (pollError) {
              if (pollError instanceof RelayHttpError && (pollError.status === 401 || pollError.status === 403)) {
                this.state = 'configuration-error'
                return
              }
              if (pollError instanceof RelayHttpError && pollError.retryAfterMs) {
                retryAfterMs = pollError.retryAfterMs
              }
            } finally { dispatch.close() }
          }
        }
        if (signal.aborted) break
        this.publisher?.stop()
        this.publisher = undefined
        this.state = 'reconnecting'
        const wait = retryAfterMs ?? backoff[Math.min(failures++, backoff.length - 1)] * (0.8 + Math.random() * 0.2)
        await delay(wait, undefined, { signal }).catch(() => {})
      }
    } finally {
      if (!signal.aborted) {
        this.publisher?.stop()
        this.publisher = undefined
      }
      agent.destroy()
    }
  }
}

export function phoneRelay(host: Host) {
  chatStream(host)
  const relay = new PhoneRelay(host)
  const ready = relay.seedFromMcpBridge().catch(() => host.log('手机中继配置迁移失败，请检查手机桥接设置。'))
  host.route('/api/kin/phone-relay/config', {
    GET: async () => { await ready; return relay.view() },
    POST: async request => { await ready; return relay.configure(await host.body(request)) },
  })
  host.route('/api/kin/phone-relay/pair', { POST: async request => { await ready; return relay.pair(request.signal) } })
  host.route('/api/kin/phone-relay/status', { GET: async () => { await ready; return relay.status() } })
  host.ctx.on('session/event', (session, event) => {
    if (event.type === 'user/message' && event.data.source.kind === 'kin-said' && session.id === host.conversations().app?.sessionId)
      relay.proactive(event.data.id)
    if (['turn/end', 'user/message', 'approval/asked', 'approval/decided'].includes(event.type)) relay.changed()
  })
  host.onForgot(() => relay.revoked())
  host.ctx.effect(() => {
    let stopped = false
    void ready.then(() => { if (!stopped) relay.start() })
    return () => { stopped = true; relay.stop() }
  }, 'kin phone relay')
  return relay
}
