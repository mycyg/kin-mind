/**
 * External Streamable HTTP MCP bridges configured in `<dataDir>/mcp-bridges.json`.
 *
 * Each entry binds one remote or loopback MCP endpoint with a visibility scope:
 * - `all`: visible in every KIN conversation (read-only status, personal reference tools, etc.).
 * - `owner-private`: visible and callable only in private conversations with the owner (`OWNER`).
 *
 * Optional `allowTools` / `denyTools` lists filter which upstream tools are exposed.
 * Optional `tlsPinSha256` enables strict certificate-fingerprint pinning for bare-IP self-signed HTTPS endpoints.
 * Optional `background` (only admitted for `scope: "all"`) caches compact read-only snapshots for idle-review
 * and proactive outreach drafting without slowing down or failing background lanes.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import type { TLSSocket } from 'node:tls'
import type { Host } from '../index.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    kinMcpBridges: McpBridges
  }
}

export type BridgeScope = 'all' | 'owner-private'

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
  /** Optional cached read-only background polling spec (strictly ignored when `scope === 'owner-private'`). */
  background?: BridgeBackgroundConfig
}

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
  bridge: McpBridgeConfig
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
  hasHeaders: boolean
  pinnedTls: boolean
  backgroundEnabled: boolean
}

export interface McpBridges {
  listConfigs(): readonly McpBridgeConfig[]
  isActive(id: string): boolean
  discoverAll(): Promise<BridgeToolSet[]>
  callTool(bridgeId: string, toolName: string, args: unknown, signal?: AbortSignal): Promise<RawMcpCallResult>
  backgroundSnapshot(): Promise<ExternalContextSnapshot | null>
  backgroundSummary(): Promise<string>
  statuses(): BridgeRuntimeStatus[]
  onReload(listener: () => void): () => void
}

const BRIDGE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/
const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_BG_TTL_SEC = 300
const BG_SOFT_TIMEOUT_MS = 6_500
const BG_STALE_MAX_MS = 30 * 60_000
const RETRY_BACKOFF_MS = 5_000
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

export function normalizeBridgeConfig(raw: unknown): McpBridgeConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  const url = typeof r.url === 'string' ? r.url.trim() : ''
  if (!BRIDGE_ID_RE.test(id)) return null
  if (!/^https?:\/\/\S+$/i.test(url)) return null
  const scope: BridgeScope = r.scope === 'owner-private' ? 'owner-private' : 'all'
  const enabled = r.enabled !== false
  const headers: Record<string, string> = {}
  if (r.headers && typeof r.headers === 'object' && !Array.isArray(r.headers)) {
    for (const [k, v] of Object.entries(r.headers as Record<string, unknown>)) {
      if (typeof v === 'string' && k.trim()) headers[k.trim()] = v
    }
  }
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
  // Owner-private interactive bridges are strictly forbidden from background polling.
  const background = scope === 'all' ? normalizeBackgroundConfig(r.background) : undefined
  return {
    id,
    url,
    ...(Object.keys(headers).length ? { headers } : {}),
    scope,
    enabled,
    ...(allowTools?.length ? { allowTools } : {}),
    ...(denyTools?.length ? { denyTools } : {}),
    ...(timeoutMs ? { timeoutMs } : {}),
    ...(tlsPinSha256 ? { tlsPinSha256 } : {}),
    ...(background ? { background } : {}),
  }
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
export async function parseStreamableMcpBody(response: Pick<Response, 'headers' | 'text'>): Promise<Record<string, unknown>> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const raw = await response.text()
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
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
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
  if (!raw.trim()) return {}
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('MCP response was not a JSON object')
  }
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

interface BridgeClientState {
  sessionId?: string
  tools?: RemoteMcpTool[]
  lastError?: string
  retryAfter: number
  bgCache?: { fetchedAt: number; items: BackgroundContextItem[] }
}

export class StreamableMcpClient {
  private readonly states = new Map<string, BridgeClientState>()
  private reqCounter = 0

  constructor(
    private readonly getConfigs: () => readonly McpBridgeConfig[],
    private readonly log: (message: string) => void,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = () => Date.now(),
  ) {}

  reset(): void {
    this.states.clear()
  }

  private stateOf(id: string): BridgeClientState {
    let st = this.states.get(id)
    if (!st) {
      st = { retryAfter: 0 }
      this.states.set(id, st)
    }
    return st
  }

  private async rpc(
    bridge: McpBridgeConfig,
    method: string,
    params: Record<string, unknown> | undefined,
    options: { notification?: boolean; signal?: AbortSignal; sessionId?: string; timeoutMs?: number } = {},
  ): Promise<{ result?: Record<string, unknown>; sessionId?: string }> {
    const controller = new AbortController()
    const budget = options.timeoutMs ?? bridge.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const timeout = setTimeout(() => controller.abort(new Error('MCP request timed out')), budget)
    const onAbort = () => controller.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(bridge.headers ?? {}),
      }
      if (options.sessionId) headers['Mcp-Session-Id'] = options.sessionId
      const payload = options.notification
        ? { jsonrpc: '2.0', method, ...(params ? { params } : {}) }
        : { jsonrpc: '2.0', id: ++this.reqCounter, method, ...(params ? { params } : {}) }
      const bodyStr = JSON.stringify(payload)

      const response: HttpPostResult = bridge.tlsPinSha256
        ? await postWithPinnedTls(bridge.url, headers, bodyStr, bridge.tlsPinSha256, controller.signal)
        : await this.fetchImpl(bridge.url, {
          method: 'POST',
          headers,
          body: bodyStr,
          signal: controller.signal,
        })

      const returnedSession = response.headers.get('mcp-session-id') ?? options.sessionId
      if (options.notification && (response.status === 200 || response.status === 202 || response.status === 204)) {
        return { sessionId: returnedSession }
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(`HTTP ${response.status}${text ? ': ' + text.slice(0, 160) : ''}`)
      }
      const json = await parseStreamableMcpBody(response)
      if (json.error && typeof json.error === 'object') {
        const errObj = json.error as { message?: string; code?: number }
        throw new Error(errObj.message || `MCP error ${errObj.code ?? 'unknown'}`)
      }
      const result = (json.result && typeof json.result === 'object' ? json.result : {}) as Record<string, unknown>
      return { result, sessionId: returnedSession }
    } finally {
      clearTimeout(timeout)
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  private async ensureInitialized(bridge: McpBridgeConfig, signal?: AbortSignal, timeoutMs?: number): Promise<string | undefined> {
    const st = this.stateOf(bridge.id)
    if (st.sessionId) return st.sessionId
    const { sessionId } = await this.rpc(
      bridge,
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'dsh-kin-mcp-bridge', version: '0.1.0' },
      },
      { signal, timeoutMs },
    )
    st.sessionId = sessionId
    await this.rpc(bridge, 'notifications/initialized', undefined, { notification: true, signal, sessionId, timeoutMs }).catch(() => {})
    return st.sessionId
  }

  async discoverBridge(bridge: McpBridgeConfig, force = false): Promise<RemoteMcpTool[]> {
    const st = this.stateOf(bridge.id)
    if (!force && st.tools) return st.tools
    if (!force && st.retryAfter && this.now() < st.retryAfter) return []
    try {
      const sessionId = await this.ensureInitialized(bridge)
      const { result } = await this.rpc(bridge, 'tools/list', {}, { sessionId })
      const rawTools = Array.isArray(result?.tools) ? result.tools : []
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
      st.tools = filtered
      st.lastError = undefined
      st.retryAfter = 0
      return filtered
    } catch (error) {
      st.sessionId = undefined
      st.lastError = (error as Error).message
      st.retryAfter = this.now() + RETRY_BACKOFF_MS
      this.log(`mcp-bridge ${bridge.id} discovery failed: ${st.lastError}`)
      return []
    }
  }

  async discoverAll(force = false): Promise<BridgeToolSet[]> {
    const active = this.getConfigs().filter((b) => b.enabled)
    const results = await Promise.all(
      active.map(async (bridge) => ({
        bridge,
        tools: await this.discoverBridge(bridge, force),
      })),
    )
    return results.filter((entry) => entry.tools.length > 0)
  }

  async callTool(bridgeId: string, toolName: string, args: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<RawMcpCallResult> {
    const bridge = this.getConfigs().find((b) => b.id === bridgeId && b.enabled)
    if (!bridge) {
      return { content: [{ type: 'text', text: `外部工具服务 ${bridgeId} 未启用或不存在。` }], isError: true }
    }
    const invoke = async (): Promise<RawMcpCallResult> => {
      const sessionId = await this.ensureInitialized(bridge, signal, timeoutMs)
      const { result } = await this.rpc(
        bridge,
        'tools/call',
        { name: toolName, arguments: args && typeof args === 'object' ? args : {} },
        { signal, sessionId, timeoutMs },
      )
      const blocks = Array.isArray(result?.content)
        ? (result.content as RawMcpCallResult['content'])
        : []
      const st = this.stateOf(bridge.id)
      st.lastError = undefined
      return {
        content: blocks.length ? blocks : [{ type: 'text', text: '调用完成，无返回内容。' }],
        ...(result?.isError === true ? { isError: true } : {}),
      }
    }
    try {
      return await invoke()
    } catch (firstError) {
      const st = this.stateOf(bridge.id)
      st.sessionId = undefined
      if (signal?.aborted) {
        return { content: [{ type: 'text', text: `外部工具调用已取消：${(firstError as Error).message}` }], isError: true }
      }
      try {
        return await invoke()
      } catch (secondError) {
        st.lastError = (secondError as Error).message
        return {
          content: [{ type: 'text', text: `外部工具服务 ${bridge.id} 暂时不可达：${st.lastError}` }],
          isError: true,
        }
      }
    }
  }

  /** Fetch & cache compact read-only background context across eligible `scope: "all"` bridges. */
  async backgroundSnapshot(softTimeoutMs = BG_SOFT_TIMEOUT_MS): Promise<ExternalContextSnapshot | null> {
    const nowMs = this.now()
    const eligible = this.getConfigs().filter(
      (b) => b.enabled && b.scope === 'all' && b.background?.enabled && b.background.calls.length > 0,
    )
    if (!eligible.length) return null

    const allItems = await Promise.all(
      eligible.map(async (bridge): Promise<BackgroundContextItem[]> => {
        const bg = bridge.background!
        const ttlMs = (bg.ttlSeconds ?? DEFAULT_BG_TTL_SEC) * 1_000
        const st = this.stateOf(bridge.id)
        if (st.bgCache && nowMs - st.bgCache.fetchedAt < ttlMs) {
          return st.bgCache.items
        }
        const fetchedIso = new Date(nowMs).toISOString()
        const perCallTimeout = Math.min(softTimeoutMs, bridge.timeoutMs ?? DEFAULT_TIMEOUT_MS)
        const results = await Promise.all(
          bg.calls.map(async (spec): Promise<BackgroundContextItem | null> => {
            const callArgs: Record<string, unknown> = { ...(spec.args ?? {}) }
            if (spec.dateWindow) {
              const lookback = spec.dateWindow.lookbackDays ?? 1
              callArgs[spec.dateWindow.startKey] = formatLocalDate(nowMs - lookback * 86_400_000)
              callArgs[spec.dateWindow.endKey] = formatLocalDate(nowMs)
            }
            const res = await this.callTool(bridge.id, spec.tool, callArgs, undefined, perCallTimeout)
            if (res.isError) return null
            const rawText = res.content.map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : '')).filter(Boolean).join('\n')
            const compact = compactExternalText(rawText, { compactJson: spec.compactJson, maxChars: spec.maxChars })
            if (!compact) return null
            return { bridge: bridge.id, label: spec.label, text: compact, fetched_at: fetchedIso }
          }),
        )
        const fresh = results.filter((x): x is BackgroundContextItem => x !== null)
        if (fresh.length > 0) {
          st.bgCache = { fetchedAt: nowMs, items: fresh }
          return fresh
        }
        if (st.bgCache && nowMs - st.bgCache.fetchedAt <= BG_STALE_MAX_MS) {
          return st.bgCache.items
        }
        return []
      }),
    )

    const items = allItems.flat().slice(0, 8)
    if (!items.length) return null
    return { captured_at: new Date(nowMs).toISOString(), items }
  }

  statuses(): BridgeRuntimeStatus[] {
    return this.getConfigs().map((bridge) => {
      const st = this.states.get(bridge.id)
      const toolNames = (st?.tools ?? []).map((t) => t.name)
      return {
        id: bridge.id,
        url: bridge.url,
        scope: bridge.scope,
        enabled: bridge.enabled,
        connected: Boolean(st?.tools && !st?.lastError),
        toolCount: toolNames.length,
        toolNames,
        ...(st?.lastError ? { lastError: st.lastError } : {}),
        hasHeaders: Boolean(bridge.headers && Object.keys(bridge.headers).length > 0),
        pinnedTls: Boolean(bridge.tlsPinSha256),
        backgroundEnabled: Boolean(bridge.scope === 'all' && bridge.background?.enabled),
      }
    })
  }
}

export function mcpBridges(host: Host) {
  let configs = normalizeBridges(host.load<unknown>('mcp-bridges.json', []))
  const listeners = new Set<() => void>()
  const client = new StreamableMcpClient(() => configs, host.log)

  const notifyReload = () => {
    for (const listener of listeners) {
      try { listener() } catch (error) { host.log('mcp-bridge reload listener failed: ' + (error as Error).message) }
    }
  }

  const service: McpBridges = {
    listConfigs: () => configs,
    isActive: (id) => configs.some((b) => b.id === id && b.enabled),
    discoverAll: () => client.discoverAll(false),
    callTool: (bridgeId, toolName, args, signal) => client.callTool(bridgeId, toolName, args, signal),
    backgroundSnapshot: () => client.backgroundSnapshot(),
    backgroundSummary: async () => renderExternalContextSummary(await client.backgroundSnapshot()),
    statuses: () => client.statuses(),
    onReload(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  host.ctx.provide('kinMcpBridges', service)

  host.route('/api/kin/mcp-bridges', {
    GET: async () => ({ bridges: client.statuses() }),
    POST: async (request) => {
      const payload = await host.body<{ bridges?: unknown }>(request)
      const incoming = normalizeBridges(payload.bridges)
      const prevById = new Map(configs.map((b) => [b.id, b]))
      configs = incoming.map((entry) => {
        if (!entry.headers && prevById.get(entry.id)?.headers) {
          return { ...entry, headers: prevById.get(entry.id)!.headers }
        }
        return entry
      })
      host.save('mcp-bridges.json', configs)
      client.reset()
      await client.discoverAll(true)
      notifyReload()
      return { saved: true, bridges: client.statuses() }
    },
  })

  host.route('/api/kin/mcp-bridges/refresh', {
    POST: async () => {
      configs = normalizeBridges(host.load<unknown>('mcp-bridges.json', []))
      client.reset()
      await client.discoverAll(true)
      notifyReload()
      return { refreshed: true, bridges: client.statuses() }
    },
  })
}
