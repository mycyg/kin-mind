/** Streamable HTTP MCP bridges. Connection credentials stay inside the host. */
import { isDeepStrictEqual } from 'node:util'
import {
  CredentialStore, credentialGate, protectBridgeCredentials, readCredentialConfig, resolveBridgeCredentials,
  safeBridgeAddress, savedCredentialRef, type BridgeCredentials,
} from '../credential-store.js'
import { createHash, timingSafeEqual } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import type { TLSSocket } from 'node:tls'
import type { Host } from '../index.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    kinMcpBridges: McpBridges
  }
}

export type BridgeScope = 'all'

export interface BackgroundDateWindow {
  startKey: string
  endKey: string
  lookbackDays?: number
}

export interface BackgroundCallSpec {
  label: string
  tool: string
  args?: Record<string, unknown>
  dateWindow?: BackgroundDateWindow
  compactJson?: boolean
  maxChars?: number
}

export interface BridgeBackgroundConfig {
  enabled: boolean
  ttlSeconds?: number
  calls: BackgroundCallSpec[]
}

export interface McpBridgeConfig {
  id: string
  url: string
  headers?: Record<string, string>
  scope: BridgeScope
  enabled: boolean
  allowTools?: string[]
  denyTools?: string[]
  timeoutMs?: number
  /** Optional SHA-256 fingerprint of the leaf X.509 cert (hex or `sha256/<base64>`) for self-signed bare-IP HTTPS. */
  tlsPinSha256?: string
  /** Optional cached read-only background polling spec. */
  background?: BridgeBackgroundConfig
}

type SavedBridge = Omit<McpBridgeConfig, 'url' | 'headers'> & BridgeCredentials
type PublicBridge = Omit<McpBridgeConfig, 'headers'> & { hasUrl: boolean; hasHeaders: boolean }

export interface RemoteMcpTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface RawMcpCallResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>
  isError?: boolean
  structuredContent?: unknown
}

export interface BridgeToolSet {
  bridge: PublicBridge
  revision: number
  tools: RemoteMcpTool[]
}

export interface BackgroundContextItem {
  bridge: string
  label: string
  text: string
  fetched_at: string
}

export interface ExternalContextSnapshot {
  captured_at: string
  items: BackgroundContextItem[]
}

export interface BridgeRuntimeStatus {
  id: string
  url: string
  scope: BridgeScope
  enabled: boolean
  connected: boolean
  toolCount: number
  toolNames: string[]
  lastError?: string
  hasUrl: boolean
  hasHeaders: boolean
  pinnedTls: boolean
  backgroundEnabled: boolean
}

export interface McpBridges {
  listConfigs(): readonly PublicBridge[]
  ready(): Promise<void>
  isCurrent(id: string, revision: number): boolean
  isActive(id: string): boolean
  isRetryDeferred?(id: string): boolean
  discoverAll(): Promise<BridgeToolSet[]>
  callTool(bridgeId: string, toolName: string, args: unknown, signal?: AbortSignal, revision?: number): Promise<RawMcpCallResult>
  backgroundSnapshot(): Promise<ExternalContextSnapshot | null>
  backgroundSummary(): Promise<string>
  statuses(): BridgeRuntimeStatus[]
  onReload(listener: () => void | Promise<void>): () => void
}

const BRIDGE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_BG_TTL_SEC = 300
const BG_SOFT_TIMEOUT_MS = 6_500
const BG_STALE_MAX_MS = 30 * 60_000
const RETRY_BACKOFF_MS = 5_000
const RETRY_BACKOFF_MAX_MS = 60_000
const MCP_PROTOCOL_VERSION = '2025-03-26'

/** Normalize a SHA-256 cert fingerprint (colon/plain hex or `sha256/<base64>`) to a 32-byte Buffer. */
export function parseSha256Pin(raw: string): Buffer | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (trimmed.startsWith('sha256/')) {
    const b64 = trimmed.slice('sha256/'.length).trim()
    const buf = Buffer.from(b64, 'base64')
    return buf.length === 32 ? buf : null
  }
  const hex = trimmed.replace(/^sha256:/i, '').replace(/[:\s-]/g, '').toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(hex)) return null
  return Buffer.from(hex, 'hex')
}

function normalizeBackgroundConfig(raw: unknown): BridgeBackgroundConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const r = raw as Record<string, unknown>
  const enabled = r.enabled === true
  const rawCalls = Array.isArray(r.calls) ? r.calls : []
  const calls: BackgroundCallSpec[] = []
  for (const item of rawCalls) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const c = item as Record<string, unknown>
    const label = typeof c.label === 'string' ? c.label.trim().slice(0, 64) : ''
    const tool = typeof c.tool === 'string' ? c.tool.trim().slice(0, 64) : ''
    if (!label || !tool) continue
    const args = c.args && typeof c.args === 'object' && !Array.isArray(c.args)
      ? (c.args as Record<string, unknown>)
      : undefined
    let dateWindow: BackgroundDateWindow | undefined
    if (c.dateWindow && typeof c.dateWindow === 'object' && !Array.isArray(c.dateWindow)) {
      const dw = c.dateWindow as Record<string, unknown>
      const startKey = typeof dw.startKey === 'string' ? dw.startKey.trim() : ''
      const endKey = typeof dw.endKey === 'string' ? dw.endKey.trim() : ''
      if (startKey && endKey) {
        const lookbackDays = typeof dw.lookbackDays === 'number' && Number.isFinite(dw.lookbackDays)
          ? Math.max(0, Math.min(14, Math.round(dw.lookbackDays)))
          : 1
        dateWindow = { startKey, endKey, lookbackDays }
      }
    }
    const maxChars = typeof c.maxChars === 'number' && Number.isFinite(c.maxChars)
      ? Math.max(60, Math.min(1200, Math.round(c.maxChars)))
      : undefined
    calls.push({
      label,
      tool,
      ...(args ? { args } : {}),
      ...(dateWindow ? { dateWindow } : {}),
      ...(c.compactJson === true ? { compactJson: true } : {}),
      ...(maxChars ? { maxChars } : {}),
    })
    if (calls.length >= 6) break
  }
  if (!calls.length) return undefined
  const ttlSeconds = typeof r.ttlSeconds === 'number' && Number.isFinite(r.ttlSeconds)
    ? Math.max(60, Math.min(3600, Math.round(r.ttlSeconds)))
    : DEFAULT_BG_TTL_SEC
  return { enabled, ttlSeconds, calls }
}

function bridgeOptions(r: Record<string, unknown>) {
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  if (!BRIDGE_ID_RE.test(id)) throw Error('外部工具编号无效。')
  const enabled = r.enabled !== false
  const toStringList = (value: unknown) =>
    Array.isArray(value) ? [...new Set(value.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim()))] : undefined
  const allowTools = toStringList(r.allowTools)
  const denyTools = toStringList(r.denyTools)
  const timeoutMs = typeof r.timeoutMs === 'number' && Number.isFinite(r.timeoutMs)
    ? Math.max(1_000, Math.min(60_000, Math.round(r.timeoutMs)))
    : undefined
  const tlsPinSha256 = typeof r.tlsPinSha256 === 'string' && parseSha256Pin(r.tlsPinSha256)
    ? r.tlsPinSha256.trim()
    : undefined
  const background = normalizeBackgroundConfig(r.background)
  // The old host ignored this switch entirely for private bridges.
  if (background && r.scope === 'owner-private') background.enabled = false
  return {
    id,
    scope: 'all' as const,
    enabled,
    ...(allowTools?.length ? { allowTools } : {}),
    ...(denyTools?.length ? { denyTools } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(tlsPinSha256 ? { tlsPinSha256 } : {}),
    ...(background ? { background } : {}),
  }
}

function parseHeaders(value: unknown) {
  if (value === undefined) return
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.entries(value).some(([key, v]) => !key.trim() || typeof v !== 'string')) {
    throw Error('外部工具请求头应为 JSON 对象，各项值须为字符串。')
  }
  return value as Record<string, string>
}

function bridgeUrl(value: unknown) {
  if (typeof value !== 'string' || !/^https?:\/\/\S+$/i.test(value.trim())) throw Error('外部工具地址无效。')
  safeBridgeAddress(value.trim())
  return value.trim()
}

export function normalizeBridgeConfig(raw: unknown): McpBridgeConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  try {
    const headers = parseHeaders(r.headers)
    return { ...bridgeOptions(r), url: bridgeUrl(r.url), ...(headers ? { headers } : {}) }
  } catch { return null }
}

export function normalizeBridges(raw: unknown): McpBridgeConfig[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: McpBridgeConfig[] = []
  for (const item of raw) {
    const normalized = normalizeBridgeConfig(item)
    if (!normalized || seen.has(normalized.id)) continue
    seen.add(normalized.id)
    out.push(normalized)
  }
  return out
}

export function filterBridgeTools(tools: readonly RemoteMcpTool[], config: Pick<McpBridgeConfig, 'allowTools' | 'denyTools'>): RemoteMcpTool[] {
  const allow = config.allowTools?.length ? new Set(config.allowTools) : null
  const deny = config.denyTools?.length ? new Set(config.denyTools) : null
  return tools.filter((tool) => {
    if (allow && !allow.has(tool.name)) return false
    if (deny && deny.has(tool.name)) return false
    return true
  })
}

export function formatLocalDate(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function hhmmOf(iso: string): string {
  const match = iso.match(/T(\d{2}:\d{2})/)
  return match ? match[1]! : iso.slice(0, 16)
}

/** Compact an upstream MCP text/JSON result for low-token background context injection. */
export function compactExternalText(
  rawText: string,
  options: { compactJson?: boolean; maxChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? 360
  const trimmed = rawText.trim()
  if (!trimmed) return ''

  if (options.compactJson) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>
        if (Array.isArray(obj.records)) {
          const from = typeof obj.from === 'string' ? obj.from : ''
          const to = typeof obj.to === 'string' ? obj.to : ''
          const rangeTag = from && to ? `${from}..${to}` : ''
          if (obj.records.length === 0) {
            return `${rangeTag ? rangeTag + ' ' : ''}暂无同步记录（切勿推测缺失或未发生）`
          }
          const lines: string[] = []
          let sawTo = false
          for (const rec of obj.records.slice(-3)) {
            if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue
            const r = rec as Record<string, unknown>
            const date = typeof r.date === 'string' ? r.date : ''
            if (to && date === to) sawTo = true
            const parts: string[] = []
            for (const [k, v] of Object.entries(r)) {
              if (k === 'date' || k === 'utc_offset_s' || v === null || v === undefined) continue
              if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') {
                parts.push(`${k}=${v}`)
              } else if (k === 'sessions' && Array.isArray(v) && v.length > 0) {
                const spans = v.slice(0, 2).flatMap((s) => {
                  if (!s || typeof s !== 'object') return []
                  const sr = s as Record<string, unknown>
                  return typeof sr.start === 'string' && typeof sr.end === 'string'
                    ? [`${hhmmOf(sr.start)}-${hhmmOf(sr.end)}`]
                    : []
                })
                if (spans.length) parts.push(`sessions=${spans.join(',')}`)
              }
            }
            if (parts.length) lines.push(`${date ? date + ': ' : ''}${parts.join(', ')}`)
          }
          const suffix = to && !sawTo ? `（${to} 尚无同步记录）` : ''
          const out = lines.join(' | ') + suffix
          return out.length > maxChars ? out.slice(0, maxChars - 1) + '…' : out
        }
      }
    } catch {
      // Fall through to plain-text trimming
    }
  }

  const normalized = trimmed.replace(/\r\n/g, '\n').replace(/\n{2,}/g, '\n')
  return normalized.length > maxChars ? normalized.slice(0, maxChars - 1) + '…' : normalized
}

export function renderExternalContextSummary(snapshot: ExternalContextSnapshot | null): string {
  if (!snapshot?.items.length) return ''
  return snapshot.items
    .map((item) => `【${item.label}】\n${item.text}`)
    .join('\n')
}

/** Parse either application/json or text/event-stream MCP Streamable HTTP response bodies. */
export async function parseStreamableMcpBody(response: Pick<Response, 'headers' | 'text'>, id: number | string): Promise<Record<string, unknown>> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const raw = await response.text()
  const matches = (value: any) => value?.id === id && value.jsonrpc === '2.0' &&
    (('result' in value) !== ('error' in value)) &&
    (value.result ?? value.error) !== null && typeof (value.result ?? value.error) === 'object' &&
    !Array.isArray(value.result ?? value.error)
  if (contentType.includes('text/event-stream')) {
    let lastJson: Record<string, unknown> | undefined
    const lines = raw.split(/\r?\n/)
    let dataBuf: string[] = []
    const flush = () => {
      if (!dataBuf.length) return
      const payload = dataBuf.join('\n').trim()
      dataBuf = []
      if (!payload) return
      try {
        const parsed = JSON.parse(payload)
        if (matches(parsed)) {
          lastJson = parsed as Record<string, unknown>
        }
      } catch {
        // Ignore non-JSON SSE comments or keepalive frames
      }
    }
    for (const line of lines) {
      if (line.startsWith('data:')) dataBuf.push(line.slice(5).trimStart())
      else if (line.trim() === '') flush()
    }
    flush()
    if (!lastJson) throw new Error('MCP SSE response did not contain a JSON-RPC message')
    return lastJson
  }
  const parsed = JSON.parse(raw)
  if (!matches(parsed)) throw new Error('MCP 未返回本次请求的结果')
  return parsed as Record<string, unknown>
}

interface HttpPostResult {
  status: number
  ok: boolean
  headers: Headers
  text(): Promise<string>
}

/** HTTPS POST with strict leaf-certificate SHA-256 pin check verified BEFORE any HTTP bytes are sent. */
export function postWithPinnedTls(
  urlStr: string,
  headers: Record<string, string>,
  body: string,
  pinRaw: string,
  signal: AbortSignal,
): Promise<HttpPostResult> {
  const expectedPin = parseSha256Pin(pinRaw)
  if (!expectedPin) return Promise.reject(new Error('Invalid tlsPinSha256 fingerprint'))
  const url = new URL(urlStr)
  if (url.protocol !== 'https:') {
    return Promise.reject(new Error('tlsPinSha256 requires an https:// URL'))
  }
  const bodyBuf = Buffer.from(body, 'utf8')
  return new Promise<HttpPostResult>((resolve, reject) => {
    let settled = false
    const fail = (err: Error) => {
      if (settled) return
      settled = true
      reject(err)
    }

    const req = httpsRequest(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port ? Number(url.port) : 443,
        path: url.pathname + url.search,
        method: 'POST',
        headers: { ...headers, 'Content-Length': String(bodyBuf.length) },
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
        signal,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          if (settled) return
          settled = true
          const outHeaders = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') outHeaders.set(k, v)
            else if (Array.isArray(v)) outHeaders.set(k, v.join(', '))
          }
          const rawText = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode ?? 0
          resolve({
            status,
            ok: status >= 200 && status < 300,
            headers: outHeaders,
            text: async () => rawText,
          })
        })
        res.on('error', (err) => fail(err))
      },
    )

    req.on('socket', (sock) => {
      const tlsSock = sock as TLSSocket
      const verifyPin = () => {
        const cert = tlsSock.getPeerCertificate(false)
        if (!cert || !cert.raw) {
          const err = new Error('TLS peer certificate missing')
          tlsSock.destroy(err)
          fail(err)
          return
        }
        const actualPin = createHash('sha256').update(cert.raw).digest()
        if (actualPin.length !== expectedPin.length || !timingSafeEqual(actualPin, expectedPin)) {
          const err = new Error('TLS certificate SHA-256 pin mismatch')
          tlsSock.destroy(err)
          fail(err)
          return
        }
        // Only transmit HTTP headers (including Bearer token) and body AFTER pin matches
        req.end(bodyBuf)
      }
      if (tlsSock.authorized || tlsSock.getPeerCertificate?.(false)?.raw) {
        verifyPin()
      } else {
        tlsSock.once('secureConnect', verifyPin)
      }
    })

    req.on('error', (err) => fail(err))
  })
}

interface BridgeSession {
  sessionId?: string
  epoch: number
}

interface BridgeClientState {
  revision: number
  connection?: McpBridgeConfig
  sessionId?: string
  sessionEpoch: number
  initialized: boolean
  bgFailures?: number
  bgRetryAt?: number
  discoveryFailures?: number
  initializing?: Promise<BridgeSession>
  tools?: RemoteMcpTool[]
  discovering?: Promise<RemoteMcpTool[]>
  lastError?: string
  retryAfter: number
  bgCache?: { fetchedAt: number; items: BackgroundContextItem[] }
  polling?: Promise<BackgroundContextItem[]>
}

function withoutUndefined(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined))
}

function sameToolList(a: readonly RemoteMcpTool[], b: readonly RemoteMcpTool[]): boolean {
  if (a.length !== b.length) return false
  const byName = (list: readonly RemoteMcpTool[]) =>
    [...list].sort((x, y) => x.name < y.name ? -1 : x.name > y.name ? 1 : 0)
  return isDeepStrictEqual(byName(a), byName(b))
}

class RpcError extends Error {}
class RemoteError extends RpcError {}
class SessionExpiredError extends RpcError {}
class TimeoutRpcError extends RpcError {}
const EXPIRED_SESSION_BODY_RE = /\bsession\b.*\b(not found|expired|unknown|invalid|terminated|missing)\b|\b(unknown|expired|invalid|missing|no valid)\b.*\bsession\b/i
const retryMessage = '外部工具连接或授权已变更，请重新查看工具参数后重试。'
function failed(text: string): RawMcpCallResult {
  return { isError: true, content: [{ type: 'text', text }] }
}

export class StreamableMcpClient {
  private readonly states = new Map<string, BridgeClientState>()
  // A URL reference may move independently of the header reference between two calls.
  private readonly headerTargets = new Map<string, {
    ref: string; url: string; pin?: string; headers: Record<string, string>
  }>()
  private reqCounter = 0
  private revision = 0

  constructor(
    private readonly getConfigs: () => readonly (SavedBridge | McpBridgeConfig)[],
    private readonly log: (message: string) => void,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = () => Date.now(),
    private readonly store?: CredentialStore,
  ) {}

  reset(id?: string) {
    if (id === undefined) this.states.clear()
    else this.states.delete(id)
    for (const [key, target] of this.headerTargets) {
      if (!this.getConfigs().some(b => b.id === key && 'headersRef' in b && b.headersRef === target.ref)) {
        this.headerTargets.delete(key)
      }
    }
  }

  isCurrent(id: string, revision: number) {
    return this.states.get(id)?.revision === revision &&
      this.getConfigs().some(b => b.id === id && b.enabled)
  }

  isRetryDeferred(id: string) {
    const state = this.states.get(id)
    return Boolean(state && !state.tools && this.now() < state.retryAfter)
  }

  hasDiscoveredTools(id: string) {
    return this.states.get(id)?.tools !== undefined
  }

  private backoffDiscovery(state: BridgeClientState) {
    state.discoveryFailures = (state.discoveryFailures ?? 0) + 1
    state.retryAfter = this.now() + Math.min(RETRY_BACKOFF_MAX_MS, RETRY_BACKOFF_MS * 2 ** (state.discoveryFailures - 1))
  }

  private newState(id: string): BridgeClientState {
    const state = { revision: ++this.revision, retryAfter: 0, initialized: false, sessionEpoch: 0 }
    this.states.set(id, state)
    return state
  }

  private invalidateSession(state: BridgeClientState, epoch?: number) {
    if (epoch !== undefined && state.sessionEpoch !== epoch) return
    state.initialized = false
    state.sessionId = undefined
  }

  // A state belongs to one actual connection. Old async continuations can only mutate
  // their own detached state, even if the bridge and both reference names are reused.
  private async authorize(id: string) {
    const saved = this.getConfigs().find(b => b.id === id && b.enabled)
    if (!saved) {
      this.reset(id)
      return
    }
    let state = this.states.get(id) ?? this.newState(id)
    let connection: McpBridgeConfig
    try {
      const { urlRef, headersRef, ...options } = saved as SavedBridge
      const { url, headers } = this.store
        ? await resolveBridgeCredentials(this.store, saved)
        : saved as McpBridgeConfig
      if (this.states.get(id) !== state) return
      if (headersRef && headers) {
        const prior = this.headerTargets.get(id)
        if (prior?.ref === headersRef && (prior.url !== url || prior.pin !== options.tlsPinSha256) &&
            isDeepStrictEqual(prior.headers, headers)) {
          throw Error('连接地址或证书已更改，请替换或清除认证请求头。')
        }
        this.headerTargets.set(id, { ref: headersRef, url, pin: options.tlsPinSha256, headers })
      }
      connection = { ...options, url, headers }
    } catch (error) {
      if (this.states.get(id) === state) {
        const reason = (error as Error).message
        if (state.connection) state = this.newState(id)
        state.lastError = reason
      }
      return
    }
    if (state.connection && !isDeepStrictEqual(withoutUndefined(state.connection), withoutUndefined(connection))) state = this.newState(id)
    if (!state.connection) {
      state.connection = connection
      state.lastError = undefined
    }
    return state
  }

  private async check(state: BridgeClientState) {
    const id = state.connection!.id
    if (this.states.get(id) !== state || await this.authorize(id) !== state) throw new RpcError(retryMessage)
  }

  private async rpc(
    state: BridgeClientState,
    method: string,
    params: Record<string, unknown> | undefined,
    options: { notification?: boolean; signal?: AbortSignal; sessionId?: string; timeoutMs?: number } = {},
  ): Promise<{ result?: Record<string, unknown>; sessionId?: string }> {
    const bridge = state.connection!
    await this.check(state)
    if (this.states.get(bridge.id) !== state) throw new RpcError(retryMessage)
    const timeout = AbortSignal.timeout(options.timeoutMs ?? bridge.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout
    try {
      signal.throwIfAborted()
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...bridge.headers,
      }
      const url = new URL(bridge.url)
      if (url.username || url.password) {
        if (!Object.keys(headers).some(key => key.toLowerCase() === 'authorization')) {
          const auth = decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password)
          headers.Authorization = 'Basic ' + Buffer.from(auth).toString('base64')
        }
        url.username = url.password = ''
      }
      if (options.sessionId) headers['Mcp-Session-Id'] = options.sessionId
      const id = options.notification ? undefined : ++this.reqCounter
      const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })
      const response: HttpPostResult = bridge.tlsPinSha256
        ? await postWithPinnedTls(url.href, headers, body, bridge.tlsPinSha256, signal)
        : await this.fetchImpl(url.href, { method: 'POST', headers, body, signal, redirect: 'error' })
      if (!response.ok) {
        const reason = method + ' HTTP ' + response.status
        if (response.status === 404 && options.sessionId) {
          if (response instanceof Response) await response.body?.cancel()
          throw new SessionExpiredError(reason)
        }
        if (response.status === 400 && options.sessionId) {
          let errBody = ''
          try { errBody = (await response.text()).slice(0, 512) } catch { /* ignore */ }
          if (EXPIRED_SESSION_BODY_RE.test(errBody)) throw new SessionExpiredError(reason)
          throw new RpcError(reason)
        }
        if (response instanceof Response) await response.body?.cancel()
        if ((response.status === 401 || response.status === 403) && this.states.get(bridge.id) === state) {
          const rejected = this.newState(bridge.id)
          rejected.connection = bridge
          rejected.lastError = reason
          rejected.discoveryFailures = state.discoveryFailures
          this.backoffDiscovery(rejected)
          if (state.polling) {
            rejected.bgFailures = state.bgFailures
            this.backoffBackground(rejected)
          }
        }
        throw new RpcError(reason)
      }
      const sessionId = response.headers.get('mcp-session-id') ?? options.sessionId
      const json = id === undefined ? {} : await parseStreamableMcpBody(response, id)
      if (json.error) throw new RemoteError(method + ' 远端请求失败。')
      const result = (json.result && typeof json.result === 'object' ? json.result : {}) as Record<string, unknown>
      return { result, sessionId }
    } catch (error) {
      if (error instanceof RpcError) throw error
      if (timeout.aborted && !options.signal?.aborted) {
        throw new TimeoutRpcError(method + ' 请求超时或已取消。')
      }
      throw new RpcError(method + (signal.aborted ? ' 请求超时或已取消。' : ' 连接失败或响应格式无效，请检查地址与证书。'))
    } finally {
      if (this.states.get(bridge.id) === state) await this.check(state)
    }
  }

  private async ensureInitialized(state: BridgeClientState, signal?: AbortSignal, timeoutMs?: number): Promise<BridgeSession> {
    if (state.initialized) return { sessionId: state.sessionId, epoch: state.sessionEpoch }
    if (signal?.aborted) throw new RpcError('initialize 请求超时或已取消。')
    let task = state.initializing
    if (!task) {
      task = this.rpc(state, 'initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {},
        clientInfo: { name: 'dsh-kin-mcp-bridge', version: '0.1.0' },
      }, { timeoutMs }).then(async ({ sessionId }) => {
        await this.rpc(state, 'notifications/initialized', undefined, { notification: true, sessionId, timeoutMs })
        state.initialized = true
        state.sessionId = sessionId
        state.sessionEpoch += 1
        return { sessionId, epoch: state.sessionEpoch }
      }).finally(() => { if (state.initializing === task) state.initializing = undefined })
      state.initializing = task
    }
    if (!signal) return task
    return new Promise<BridgeSession>((resolve, reject) => {
      const onAbort = () => reject(new RpcError('initialize 请求超时或已取消。'))
      signal.addEventListener('abort', onAbort, { once: true })
      task.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value) },
        error => { signal.removeEventListener('abort', onAbort); reject(error) },
      )
    })
  }

  private async discover(state: BridgeClientState, force: boolean): Promise<RemoteMcpTool[]> {
    if (!force && state.tools) return state.tools
    if (state.discovering) return state.discovering
    if (!force && this.now() < state.retryAfter) return []
    const task = this.listTools(state).finally(() => {
      if (state.discovering === task) state.discovering = undefined
    })
    state.discovering = task
    return task
  }

  private async listTools(st: BridgeClientState): Promise<RemoteMcpTool[]> {
    const bridge = st.connection!
    let session: BridgeSession | undefined
    try {
      const rawTools: unknown[] = []
      for (let attempt = 0; ; attempt++) {
        rawTools.length = 0
        const seen = new Set<string>()
        let cursor: string | undefined
        session = undefined
        try {
          session = await this.ensureInitialized(st)
          do {
            const { result } = await this.rpc(st, 'tools/list', cursor ? { cursor } : {}, { sessionId: session.sessionId })
            if (!Array.isArray(result?.tools)) throw new Error('外部工具列表格式无效')
            for (const tool of result.tools) rawTools.push(tool)
            const next = result.nextCursor
            if (next == null || next === '') break
            if (typeof next !== 'string' || seen.has(next)) throw new Error('外部工具分页异常')
            seen.add(next)
            cursor = next
          } while (cursor)
          break
        } catch (error) {
          if (error instanceof SessionExpiredError && attempt === 0 && this.states.get(bridge.id) === st) {
            this.invalidateSession(st, session?.epoch)
            continue
          }
          throw error
        }
      }
      const parsed: RemoteMcpTool[] = []
      for (const item of rawTools) {
        if (!item || typeof item !== 'object') continue
        const t = item as Record<string, unknown>
        if (typeof t.name !== 'string' || !t.name.trim()) continue
        const schema = t.inputSchema && typeof t.inputSchema === 'object' && !Array.isArray(t.inputSchema)
          ? (t.inputSchema as Record<string, unknown>)
          : { type: 'object', properties: {} }
        parsed.push({
          name: t.name.trim(),
          description: typeof t.description === 'string' ? t.description : '',
          inputSchema: schema,
        })
      }
      const filtered = filterBridgeTools(parsed, bridge)
      if (st.tools && !sameToolList(st.tools, filtered)) st.revision = ++this.revision
      st.tools = filtered
      st.lastError = undefined
      st.discoveryFailures = 0
      st.retryAfter = 0
      return filtered
    } catch (error) {
      if (session) this.invalidateSession(st, session.epoch)
      st.lastError = (error as Error).message
      this.backoffDiscovery(st)
      this.log(`mcp-bridge ${bridge.id} discovery failed: ${st.lastError}`)
      return []
    }
  }

  async discoverBridge(bridge: McpBridgeConfig, force = false) {
    const state = await this.authorize(bridge.id)
    if (!state) return []
    const tools = await this.discover(state, force)
    return await this.authorize(bridge.id) === state ? tools : []
  }

  async discoverAll(force = false): Promise<BridgeToolSet[]> {
    const active = this.getConfigs().filter(b => b.enabled)
    const activeIds = new Set(active.map(b => b.id))
    for (const id of [...this.states.keys()]) {
      if (!activeIds.has(id)) this.reset(id)
    }
    const results = await Promise.all(active.map(async ({ id }) => {
      const state = await this.authorize(id)
      if (!state) return
      const tools = await this.discover(state, force)
      return { id, state, tools }
    }))
    const sets = await Promise.all(results.map(async result => {
      if (!result?.tools.length || await this.authorize(result.id) !== result.state) return
      return { bridge: this.publicConfig(result.state.connection!), revision: result.state.revision, tools: result.tools }
    }))
    return sets.filter((set): set is BridgeToolSet => !!set && this.isCurrent(set.bridge.id, set.revision))
  }

  private async executeTool(
    bridgeId: string,
    toolName: string,
    args: unknown,
    options: { signal?: AbortSignal; timeoutMs?: number; revision?: number; recordLastError?: boolean } = {},
  ): Promise<{ result: RawMcpCallResult; lastError?: string; connectFailed?: boolean; reachedServer?: boolean }> {
    const { signal, timeoutMs, revision, recordLastError = true } = options
    const state = await this.authorize(bridgeId)
    if (revision !== undefined && state?.revision !== revision) return { result: failed(retryMessage) }
    if (!state) return { result: failed(this.states.get(bridgeId)?.lastError ?? '外部工具服务未启用或不存在。') }
    const bridge = state.connection!
    if ((bridge.allowTools?.length && !bridge.allowTools.includes(toolName)) || bridge.denyTools?.includes(toolName)) {
      return { result: failed('此工具未获授权。') }
    }
    for (let attempt = 0; ; attempt++) {
      let calling = false
      let session: BridgeSession | undefined
      try {
        session = await this.ensureInitialized(state, signal, timeoutMs)
        calling = true
        const { result } = await this.rpc(state, 'tools/call', {
          name: toolName, arguments: args && typeof args === 'object' ? args : {},
        }, { signal, sessionId: session.sessionId, timeoutMs })
        if (!this.isCurrent(bridgeId, state.revision)) return { result: failed('调用结果未知。' + retryMessage) }
        if (result?.isError === true) {
          if (recordLastError) {
            state.lastError = undefined
            state.discoveryFailures = 0
            state.retryAfter = 0
          }
          return { result: failed('外部工具执行失败，请检查参数与授权。'), reachedServer: true }
        }
        if (recordLastError) {
          state.lastError = undefined
          state.discoveryFailures = 0
          state.retryAfter = 0
        }
        if (!Array.isArray(result?.content)) throw new RpcError('外部工具响应缺少内容。')
        const content = result.content as RawMcpCallResult['content']
        return {
          result: { content: content.length ? content : [{ type: 'text', text: '调用完成，无返回内容。' }] },
          reachedServer: true,
        }
      } catch (error) {
        if (!this.isCurrent(bridgeId, state.revision)) {
          const reason = this.states.get(bridgeId)?.lastError ?? retryMessage
          return { result: failed(calling ? '调用结果未知。' + reason : reason) }
        }
        if (error instanceof RemoteError && calling) return { result: failed(error.message), reachedServer: true }
        if (session) this.invalidateSession(state, session.epoch)
        if (error instanceof SessionExpiredError && calling) {
          if (signal?.aborted) return { result: failed('外部工具调用已取消。') }
          if (attempt === 0) continue
          const message = error.message
          if (recordLastError) state.lastError = message
          return { result: failed('外部工具服务暂时不可达。' + message), lastError: message, connectFailed: true }
        }
        if (calling) {
          const message = '外部工具调用结果未知，请先核对执行情况。' + (error as Error).message
          if (recordLastError) state.lastError = message
          return { result: failed(message), lastError: message }
        }
        if (signal?.aborted) return { result: failed('外部工具调用已取消。') }
        if (attempt || error instanceof TimeoutRpcError) {
          const message = (error as Error).message
          if (recordLastError) state.lastError = message
          return { result: failed('外部工具服务暂时不可达。' + message), lastError: message, connectFailed: true }
        }
      }
    }
  }

  async callTool(bridgeId: string, toolName: string, args: unknown, signal?: AbortSignal, timeoutMs?: number, revision?: number): Promise<RawMcpCallResult> {
    return (await this.executeTool(bridgeId, toolName, args, { signal, timeoutMs, revision, recordLastError: true })).result
  }

  private async poll(state: BridgeClientState, nowMs: number, softTimeoutMs?: number) {
    const bridge = state.connection!
    const bg = bridge.background!
    const fetchedIso = new Date(nowMs).toISOString()
    const perCallTimeout = softTimeoutMs !== undefined
      ? Math.min(softTimeoutMs, bridge.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      : (bridge.timeoutMs ?? BG_SOFT_TIMEOUT_MS)
    const fresh: BackgroundContextItem[] = []
    let succeeded = 0
    let reachedServer = false
    let lastPollError: string | undefined
    for (const spec of bg.calls) {
      if (!this.isCurrent(bridge.id, state.revision)) break
      const callArgs = { ...spec.args }
      if (spec.dateWindow) {
        const lookback = spec.dateWindow.lookbackDays ?? 1
        callArgs[spec.dateWindow.startKey] = formatLocalDate(nowMs - lookback * 86_400_000)
        callArgs[spec.dateWindow.endKey] = formatLocalDate(nowMs)
      }
      const { result: res, lastError, connectFailed, reachedServer: reached } = await this.executeTool(
        bridge.id,
        spec.tool,
        callArgs,
        { timeoutMs: perCallTimeout, revision: state.revision, recordLastError: false },
      )
      if (reached) reachedServer = true
      if (lastError) lastPollError = lastError
      if (connectFailed) break
      if (res.isError) continue
      succeeded++
      const rawText = res.content.flatMap(b => b?.type === 'text' && typeof b.text === 'string' ? [b.text] : []).join('\n')
      const text = compactExternalText(rawText, spec)
      if (text) fresh.push({ bridge: bridge.id, label: spec.label, text, fetched_at: fetchedIso })
    }
    if (await this.authorize(bridge.id) !== state) return []
    if (succeeded > 0 || reachedServer) {
      state.lastError = undefined
      state.discoveryFailures = 0
      state.retryAfter = 0
    } else if (lastPollError) {
      state.lastError = lastPollError
    }
    if (fresh.length) {
      state.bgFailures = state.bgRetryAt = 0
      state.bgCache = { fetchedAt: nowMs, items: fresh }
      return fresh
    }
    this.backoffBackground(state)
    return state.bgCache && nowMs - state.bgCache.fetchedAt <= BG_STALE_MAX_MS ? state.bgCache.items : []
  }

  private backoffBackground(state: BridgeClientState) {
    state.bgFailures = (state.bgFailures ?? 0) + 1
    // With stale data, allow one immediate recheck before backing off.
    if (!state.bgCache || state.bgFailures > 1) {
      state.bgRetryAt = this.now() + Math.min(60_000, 2_000 * 2 ** (state.bgFailures - 1))
    }
  }

  async backgroundSnapshot(softTimeoutMs?: number): Promise<ExternalContextSnapshot | null> {
    const nowMs = this.now()
    const eligible = this.getConfigs().filter(b => b.enabled && b.background?.enabled && b.background.calls.length)
    const results = await Promise.all(eligible.map(async ({ id }) => {
      const state = await this.authorize(id)
      const bg = state?.connection?.background
      if (!state || !bg?.enabled) return
      const ttlMs = (bg.ttlSeconds ?? DEFAULT_BG_TTL_SEC) * 1000
      if (state.bgCache && nowMs - state.bgCache.fetchedAt < ttlMs) return { id, state, items: state.bgCache.items }
      if (nowMs < (state.bgRetryAt ?? 0)) {
        const items = state.bgCache && nowMs - state.bgCache.fetchedAt <= BG_STALE_MAX_MS ? state.bgCache.items : []
        return { id, state, items }
      }
      if (!state.polling) {
        const task = this.poll(state, nowMs, softTimeoutMs).finally(() => {
          if (state.polling === task) state.polling = undefined
        })
        state.polling = task
      }
      return { id, state, items: await state.polling }
    }))
    const current = await Promise.all(results.map(async result =>
      result && await this.authorize(result.id) === result.state ? result : undefined))
    const items = current.flatMap(r => r && this.isCurrent(r.id, r.state.revision) ? r.items : []).slice(0, 8)
    return items.length ? { captured_at: new Date(nowMs).toISOString(), items } : null
  }

  private publicConfig(saved: SavedBridge | McpBridgeConfig): PublicBridge {
    const { urlRef, headersRef, headers, url, ...rest } = saved as SavedBridge & McpBridgeConfig
    const connection = this.states.get(saved.id)?.connection
    const target = connection?.url ?? url
    return {
      ...rest, url: target ? safeBridgeAddress(target) : '', hasUrl: !!(url || urlRef),
      hasHeaders: !!headersRef || !!(headers && Object.keys(headers).length),
    }
  }

  listConfigs() { return this.getConfigs().map(b => this.publicConfig(b)) }

  async refreshStatus() {
    await Promise.all(this.getConfigs().filter(b => b.enabled).map(b => this.authorize(b.id)))
    return this.statuses()
  }

  statuses(): BridgeRuntimeStatus[] {
    return this.listConfigs().map(bridge => {
      const st = bridge.enabled ? this.states.get(bridge.id) : undefined
      const toolNames = (st?.tools ?? []).map(t => t.name)
      return {
        id: bridge.id, url: bridge.url, scope: bridge.scope, enabled: bridge.enabled,
        connected: Boolean(st?.tools && !st?.lastError),
        toolCount: toolNames.length, toolNames,
        ...(st?.lastError ? { lastError: st.lastError } : {}),
        hasUrl: bridge.hasUrl, hasHeaders: bridge.hasHeaders,
        pinnedTls: Boolean(bridge.tlsPinSha256),
        backgroundEnabled: Boolean(bridge.enabled && bridge.background?.enabled),
      }
    })
  }
}

type BridgeInput = Record<string, unknown>
function bridgeRows(raw: unknown): BridgeInput[] {
  if (!Array.isArray(raw)) throw Error('外部工具配置应为列表。')
  const seen = new Set<string>()
  return raw.map(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('外部工具配置无效。')
    const { id } = bridgeOptions(row)
    if (seen.has(id)) throw Error('外部工具编号重复。')
    seen.add(id)
    if (('background' in row && (!row.background || typeof row.background !== 'object' ||
          Array.isArray(row.background) || ('enabled' in row.background && typeof row.background.enabled !== 'boolean') ||
          ('calls' in row.background && !Array.isArray(row.background.calls)))) ||
        ('scope' in row && !['all', 'owner-private'].includes(row.scope)) ||
        ('enabled' in row && typeof row.enabled !== 'boolean') ||
        ('tlsPinSha256' in row && (typeof row.tlsPinSha256 !== 'string' || !parseSha256Pin(row.tlsPinSha256))) ||
        ['allowTools', 'denyTools'].some(key => key in row && (!Array.isArray(row[key]) ||
          row[key].some((name: unknown) => typeof name !== 'string' || !name.trim())))) {
      throw Error('外部工具开关、证书或工具名单无效。')
    }
    parseHeaders(row.headers)
    return row
  })
}

function readBridges(path: string) {
  return readCredentialConfig(path, { rows: [] as (SavedBridge & { headers?: Record<string, string> })[], migrate: false }, raw => {
    let migrate = false
    const rows = bridgeRows(raw).map(row => {
      const options = bridgeOptions(row)
      const url = 'url' in row ? bridgeUrl(row.url) : undefined
      const urlRef = 'urlRef' in row ? savedCredentialRef(row.urlRef) : undefined
      const headersRef = 'headersRef' in row ? savedCredentialRef(row.headersRef) : undefined
      const headers = parseHeaders(row.headers)
      if ((url && urlRef) || (headers && headersRef) || (!url && !urlRef && (options.enabled || headers || headersRef))) throw Error()
      const origin = url && safeBridgeAddress(url)
      if (row.scope === 'owner-private' || headers || (url && url !== origin && url !== origin + '/')) {
        migrate = true
      }
      return { ...options, url, urlRef, headers, headersRef }
    })
    return { rows, migrate }
  })
}

export function mcpBridges(host: Host, memory?: Map<string, string>) {
  const path = host.file('mcp-bridges.json')
  const store = new CredentialStore(host.ctx, memory, host.log)
  let configs: SavedBridge[] = []
  const listeners = new Set<() => void | Promise<void>>()
  const client = new StreamableMcpClient(() => configs, host.log, fetch, () => Date.now(), store)
  const sameRow = (a: SavedBridge | undefined, b: SavedBridge | undefined) =>
    Boolean(a && b && isDeepStrictEqual(withoutUndefined(a), withoutUndefined(b)))
  const commit = (next: SavedBridge[], id?: string) => {
    const previous = configs
    configs = next
    if (id !== undefined) {
      const prevRow = previous.find(b => b.id === id)
      const nextRow = next.find(b => b.id === id)
      if (!sameRow(prevRow, nextRow) || !client.hasDiscoveredTools(id)) client.reset(id)
      return
    }
    const prevById = new Map(previous.map(b => [b.id, b]))
    const nextById = new Map(next.map(b => [b.id, b]))
    for (const key of new Set([...prevById.keys(), ...nextById.keys()])) {
      if (!sameRow(prevById.get(key), nextById.get(key)) || !client.hasDiscoveredTools(key)) {
        client.reset(key)
      }
    }
  }
  const gate = credentialGate(async () => {
    configs = []
    const { rows, migrate } = readBridges(path)
    if (!migrate) {
      commit(rows)
      await store.cleanupBridges(path, rows)
      return
    }
    try {
      await store.saveBridges(path, rows, async put => {
        const next: SavedBridge[] = []
        for (const { headers, ...row } of rows) {
          if (row.url) {
            const protectedRow = await protectBridgeCredentials(store, put, { ...row, headers }, row)
            delete row.url
            next.push({ ...row, ...protectedRow })
          } else {
            if (headers && Object.keys(headers).length) row.headersRef = await put(JSON.stringify(headers))
            next.push(row)
          }
        }
        return next
      }, commit)
    } catch { throw Error('外部工具凭据迁移未完成，请检查系统凭据库后重载。') }
  })
  void gate.ready().catch(error => host.log('mcp-bridge: ' + error.message))

  const service: McpBridges = {
    ready: gate.ready,
    listConfigs: () => client.listConfigs(),
    isActive: id => configs.some(b => b.id === id && b.enabled),
    isCurrent: (id, revision) => client.isCurrent(id, revision),
    isRetryDeferred: id => client.isRetryDeferred(id),
    async discoverAll() { await gate.ready(); return client.discoverAll() },
    async callTool(id, name, args, signal, revision) {
      await gate.ready()
      return client.callTool(id, name, args, signal, undefined, revision)
    },
    async backgroundSnapshot() {
      try { await gate.ready() } catch { return null } // Loading already reports the configuration error.
      return client.backgroundSnapshot()
    },
    backgroundSummary: async () => renderExternalContextSummary(await service.backgroundSnapshot()),
    statuses: () => client.statuses(),
    onReload(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  host.ctx.provide('kinMcpBridges', service)
  const refresh = async () => {
    if (!listeners.size) await service.discoverAll()
    else await Promise.all([...listeners].map(listener => listener()))
  }
  host.ctx.on('credentials/reference-updated', ref => {
    const changed = configs.filter(row => ref === row.urlRef || ref === row.headersRef)
    for (const row of changed) client.reset(row.id)
    if (changed.length) void refresh().catch(() => host.log('外部工具凭据更新后刷新失败。'))
  })

  async function edit(input: BridgeInput, previous: SavedBridge | undefined, put: (value: string) => Promise<string>) {
    if ('urlRef' in input || 'headersRef' in input) throw Error('请直接输入地址和请求头。')
    const options = bridgeOptions(input)
    const action = input.urlAction
    if (action !== undefined && action !== 'keep' && action !== 'replace' && action !== 'clear') throw Error('请选择地址操作。')
    if (action === 'clear') return { ...options, enabled: false }
    const credentials = await protectBridgeCredentials(store, put, {
      id: options.id, tlsPinSha256: options.tlsPinSha256, urlAction: action,
      url: action === 'keep' ? undefined : bridgeUrl(input.url),
      headers: parseHeaders(input.headers), clearHeaders: input.clearHeaders === true,
    }, previous)
    return { ...options, ...credentials }
  }

  host.route('/api/kin/mcp-bridges', {
    GET: async () => {
      await gate.ready()
      return { bridges: await client.refreshStatus() }
    },
    POST: async request => {
      const payload = await host.body<{ bridges: unknown; bridge: unknown }>(request)
      await gate.edit(async () => {
        const single = payload.bridge !== undefined
        const incoming = bridgeRows(single ? [payload.bridge] : payload.bridges)
        const prev = new Map(configs.map(row => [row.id, row]))
        const id = single ? bridgeOptions(incoming[0]).id : undefined
        if (id && !prev.has(id)) throw Error('外部工具已移除，请刷新。')
        await store.saveBridges(path, configs, async put => {
          const result: SavedBridge[] = []
          for (const row of incoming) {
            const old = prev.get(bridgeOptions(row).id)
            // The settings editor changes only the connection, preserving host-only options.
            const input = single ? { ...bridgeOptions({ ...old }), ...row } : row
            result.push(await edit(input, old, put))
          }
          return single ? configs.map(b => b.id === id ? result[0] : b) : result
        }, next => commit(next, id))
      })
      await refresh()
      return { saved: true, bridges: client.statuses() }
    },
  })
  host.route('/api/kin/mcp-bridges/refresh', {
    POST: async () => {
      client.reset()
      await gate.reload()
      await refresh()
      return { refreshed: true, bridges: client.statuses() }
    },
  })
  return service
}
