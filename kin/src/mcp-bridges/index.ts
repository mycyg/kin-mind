/** Streamable HTTP MCP bridges. Connection credentials stay inside the host. */
import { isDeepStrictEqual } from 'node:util'
import {
  CredentialStore, credentialGate, protectBridgeCredentials, readCredentialConfig, resolveBridgeCredentials,
  safeBridgeAddress, savedCredentialRef, type BridgeCredentials,
} from '../credential-store.js'
import { createHash, timingSafeEqual } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import type { TLSSocket } from 'node:tls'
export * as scopedBridgePreset from './preset.js'
import type { Host } from '../index.js'
import { minifyMcpJsonResult } from './minify.js'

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
  needsScopeReview?: boolean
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
  changes?: string[]
}

export interface ReadOnlyExternalBridgeInfo {
  id: string
  connected: boolean
  lastError?: string
  backgroundCalls: Array<{ label: string; tool: string }>
  tools: Array<{
    name: string
    description: string
    inputSchema?: Record<string, unknown>
    note?: string
  }>
}

export interface ExternalStatusReadReceipt {
  call: string
  op: 'list' | 'snapshot' | 'call'
  bridge?: string
  tool?: string
  endpoint?: string
  text: string
  at: string
}

export interface ExternalStatusAccess {
  list(signal?: AbortSignal): Promise<string>
  snapshot(signal?: AbortSignal): Promise<string>
  call(bridgeId: string, toolName: string, args?: unknown, signal?: AbortSignal): Promise<string>
  receipts(): ExternalStatusReadReceipt[]
  revoke(): void
}

export interface BridgeRuntimeStatus {
  id: string
  url: string
  scope: BridgeScope
  needsScopeReview?: boolean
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
  backgroundSnapshot(coarse?: boolean): Promise<ExternalContextSnapshot | null>
  backgroundSummary(coarse?: boolean): Promise<string>
  hasBackgroundBridges?(): boolean
  listReadOnlyBridges?(): Promise<ReadOnlyExternalBridgeInfo[]>
  callReadOnlyTool?(
    bridgeId: string,
    toolName: string,
    args?: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string; endpoint?: string } | { ok: false; error: string; reason: string }>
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
const READONLY_TEXT_MAX_CHARS = 12_000
const READONLY_JSON_MAX_BYTES = 128 * 1024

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
    scope: (r.scope === 'owner-private' ? 'owner-private' : 'all') as BridgeScope,
    ...(r.scope === 'owner-private' && { needsScopeReview: true }),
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
  const sections = snapshot.items.map((item) => `【${item.label}】\n${item.text}`)
  if (snapshot.changes?.length) {
    sections.push(`【近期状态变化】\n${snapshot.changes.map((line) => `- ${line}`).join('\n')}`)
  }
  return sections.join('\n')
}

const MAX_CONTEXT_CHANGES = 6
const MAX_CHANGE_CHARS = 140
const VOLATILE_DIFF_KEYS = new Set([
  'updated_at', 'fetched_at', 'captured_at', 'synced_at', 'checked_at',
  'reported_at', 'timestamp', 'as_of', 'age_s', 'age_sec', 'sync_age_s',
])

function stripPlainSyncNoise(text: string): string {
  return text
    .replace(/(?:同步|数据|更新|上报|采集|检查)时间\s*[：:=]\s*(?:\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?|\d{1,2}:\d{2}(?::\d{2})?)/g, '')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:同步|更新|上报)/g, '')
    .replace(/(?:同步于|更新于|上报于)\s*\d{1,2}:\d{2}(?::\d{2})?/g, '')
    .replace(/\b\d+\s*(?:秒|分钟|分|小时)前(?:同步|更新|上报)?/g, '')
    .replace(/"(?:synced_at|updated_at|checked_at|captured_at|fetched_at|reported_at|timestamp|as_of|age_sec|age_s|sync_age_s)"\s*:\s*(?:"[^"]*"|-?\d+(?:\.\d+)?|null)\s*,?/gi, '')
    .replace(/\b(?:synced_at|updated_at|checked_at|captured_at|fetched_at|reported_at|timestamp|as_of)\s*[:=]\s*["']?[^"'\s,|;{}[\]]+["']?/gi, '')
    .replace(/\b(?:age_sec|age_s|sync_age_s)\s*[:=]\s*-?\d+(?:\.\d+)?/gi, '')
    .replace(/,\s*(?=[}\]])/g, '')
    .replace(/[,，;；]\s*(?=[)）]|$)/g, '')
    .replace(/[|｜]\s*(?=[|｜]|$)/g, '')
    .replace(/^[|｜\s,，;；]+|[|｜\s,，;；]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeJsonValueForDiff(value: unknown): unknown {
  if (typeof value === 'string') return stripPlainSyncNoise(value)
  if (Array.isArray(value)) return value.map(normalizeJsonValueForDiff)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (VOLATILE_DIFF_KEYS.has(key.toLowerCase())) continue
      out[key] = normalizeJsonValueForDiff((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

function parseNormalizedJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed = JSON.parse(trimmed)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return normalizeJsonValueForDiff(parsed) as Record<string, unknown>
  } catch {
    return null
  }
}

/** Strip trivial clock / sync-age churn (plain text and JSON) so change detection triggers only on meaningful state transitions. */
export function normalizeExternalTextForDiff(text: string): string {
  const trimmed = text.trim()
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      return JSON.stringify(normalizeJsonValueForDiff(JSON.parse(trimmed)))
    } catch {
      // Fall through to plain-text / truncated-JSON regex normalization
    }
  }
  return stripPlainSyncNoise(text)
}

function splitDiffSegments(text: string): string[] {
  return text
    .split(/\r?\n|\s*[|｜]\s*/)
    .map(seg => seg.trim())
    .filter(Boolean)
}

function trimChange(text: string, maxChars = MAX_CHANGE_CHARS): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > maxChars ? clean.slice(0, maxChars - 1) + '…' : clean
}

/** Compare previous and current background items for a bridge and emit concise meaningful state changes. */
export function detectExternalContextChanges(
  prevItems: readonly BackgroundContextItem[] | undefined,
  nextItems: readonly BackgroundContextItem[],
): string[] {
  if (!prevItems?.length || !nextItems.length) return []
  const prevByKey = new Map(prevItems.map(item => [`${item.bridge}:${item.label}`, item]))
  const changes: string[] = []
  for (const item of nextItems) {
    const prev = prevByKey.get(`${item.bridge}:${item.label}`)
    if (!prev) {
      const normNew = normalizeExternalTextForDiff(item.text)
      if (normNew) changes.push(trimChange(`${item.label}更新：${normNew}`))
      if (changes.length >= MAX_CONTEXT_CHANGES) break
      continue
    }
    const prevNorm = normalizeExternalTextForDiff(prev.text)
    const nextNorm = normalizeExternalTextForDiff(item.text)
    if (prevNorm === nextNorm) continue

    const prevObj = parseNormalizedJsonObject(prev.text)
    const nextObj = parseNormalizedJsonObject(item.text)
    if (prevObj && nextObj) {
      const changedFields: string[] = []
      for (const [k, v] of Object.entries(nextObj)) {
        if (isDeepStrictEqual(prevObj[k], v)) continue
        const rendered = typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
          ? String(v)
          : JSON.stringify(v)
        changedFields.push(`${k}=${rendered}`)
      }
      const snippet = changedFields.length ? changedFields.join(', ') : nextNorm
      changes.push(trimChange(snippet ? `${item.label}更新：${snippet}` : `${item.label}状态有变化`))
      if (changes.length >= MAX_CONTEXT_CHANGES) break
      continue
    }

    const prevSegNorms = new Set(
      splitDiffSegments(prev.text).map(normalizeExternalTextForDiff).filter(Boolean),
    )
    const changedSegs: string[] = []
    for (const seg of splitDiffSegments(item.text)) {
      const segNorm = normalizeExternalTextForDiff(seg)
      if (!segNorm || prevSegNorms.has(segNorm)) continue
      changedSegs.push(segNorm)
    }
    const snippet = changedSegs.length ? changedSegs.join(' | ') : nextNorm
    changes.push(trimChange(snippet ? `${item.label}更新：${snippet}` : `${item.label}状态有变化`))
    if (changes.length >= MAX_CONTEXT_CHANGES) break
  }
  return changes.slice(0, MAX_CONTEXT_CHANGES)
}

const READONLY_TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,64}$/
const MUTATING_TOOL_TOKENS = new Set([
  'set', 'put', 'post', 'patch', 'delete', 'del', 'remove', 'rm', 'drop',
  'write', 'edit', 'modify', 'create', 'add', 'insert', 'update', 'upsert',
  'control', 'ctrl', 'stop', 'start', 'pause', 'resume', 'restart', 'reboot', 'shutdown',
  'run', 'exec', 'execute', 'eval', 'invoke', 'trigger', 'fire',
  'say', 'speak', 'tts', 'play', 'send', 'reply', 'notify', 'ring', 'vibrate', 'buzz',
  'toggle', 'unlock', 'arm', 'disarm',
  'login', 'logout', 'signin', 'signout', 'auth', 'oauth', 'token', 'pair', 'bind', 'unbind',
  'reset', 'format', 'wipe', 'clear', 'purge', 'calibrate', 'flash',
  'command', 'cmd', 'action', 'actions', 'scene', 'script', 'macro', 'shell', 'bash',
  'toy', 'click', 'tap', 'swipe', 'press', 'launch', 'kill', 'install', 'uninstall',
])
const SAFE_READONLY_TOOL_RE = /^(?:(?:get|list|read|fetch|check|describe|inspect|show|view)_[a-z0-9_]+|read|query(?:_[a-z0-9_]+)?|search(?:_[a-z0-9_]+)?|phone_health|phone_status|phone_usage|phone_location|status(?:_[a-z0-9_]+)?|overview|brief|health|summary|info|presence)$/i

const API_READONLY_EXACT_ENDPOINTS = new Set([
  'help', 'brief', 'overview', 'presence', 'devices', 'rooms', 'scenes',
  'status', 'sensors', 'summary', 'info', 'health', 'history', 'log', 'logs',
])
const API_READONLY_PREFIX_RE = /^(?:status|device)\/([^\r\n\0/:?#%&;\\]{1,64})$/
const API_FORBIDDEN_CHARS_RE = /(?:\.\.|\/\/|[:?#%&;\\\r\n\0])/
const API_FORBIDDEN_ENDPOINT_SUBSTR_RE = /(?:set|action|say|exec|run|control|delete|write)/i
const API_FORBIDDEN_ENDPOINT_TOKEN_RE = /(?:^|[\/_\s-])(?:put|post|patch|speak|tv|scene|ctrl|del|remove|edit|update|create|toggle|trigger|command|cmd|reset|format|reboot|start|stop|play|send|notify|auth|login|logout|unlock|toy)(?:$|[\/_\s-])/i
const API_ALLOWED_BODY_KEYS = new Set([
  'force', 'hours', 'days', 'limit', 'room', 'keyword', 'online_only',
  'device', 'start_date', 'end_date', 'date', 'from', 'to',
])
const API_MUTATING_ARG_KEYS = new Set([
  'args', 'params', 'value', 'values', 'text', 'action', 'actions',
  'command', 'cmd', 'properties', 'props', 'on', 'power', 'brightness',
  'mode', 'target_temperature', 'target-temperature', 'volume', 'mute',
  'execute', 'execute_command', 'silent', 'scene', 'scene_id', 'input',
  'key', 'method', 'url', 'script', 'code', 'payload',
])
export const READONLY_API_ENDPOINTS_NOTE = '仅限只读 endpoint：help | brief | overview | presence | devices | device/<设备名> | rooms | scenes | status | status/<设备名> | sensors | summary | info | health | history | log（严禁 set/action/say/tv/scene 等控制操作）。'

export function isEligibleBackgroundBridge(
  cfg: Pick<McpBridgeConfig, 'enabled' | 'background'> & Partial<Pick<McpBridgeConfig, 'scope'>> | undefined | null,
): boolean {
  return Boolean(cfg && cfg.scope !== 'owner-private' && cfg.enabled === true && cfg.background?.enabled === true && cfg.background.calls.length > 0)
}

export function isReadOnlyExternalToolName(
  toolName: string,
  cfg: Pick<McpBridgeConfig, 'allowTools' | 'denyTools' | 'background'>,
): boolean {
  const name = toolName.trim()
  if (!READONLY_TOOL_NAME_RE.test(name)) return false
  if (cfg.allowTools?.length && !cfg.allowTools.includes(name)) return false
  if (cfg.denyTools?.includes(name)) return false
  const tokens = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  if (!tokens.length || tokens.some(tok => MUTATING_TOOL_TOKENS.has(tok))) return false
  if (name.toLowerCase() === 'api') {
    return Boolean(cfg.background?.calls.some(c => c.tool.toLowerCase() === 'api'))
  }
  if (cfg.background?.calls.some(c => c.tool === name)) return true
  return SAFE_READONLY_TOOL_RE.test(name)
}

export function validateReadOnlyApiArgs(
  rawArgs: unknown,
): { ok: true; args: Record<string, unknown>; endpoint: string } | { ok: false; reason: string } {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return { ok: false, reason: 'api-args-required' }
  }
  const input = rawArgs as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (key !== 'endpoint' && key !== 'body') {
      return { ok: false, reason: `api-disallowed-arg:${key}` }
    }
  }
  const rawEndpoint = input.endpoint
  if (typeof rawEndpoint !== 'string' || !rawEndpoint.trim()) {
    return { ok: false, reason: 'api-endpoint-required' }
  }
  const trimmed = rawEndpoint.trim()
  if (trimmed.length > 120 || API_FORBIDDEN_CHARS_RE.test(trimmed)) {
    return { ok: false, reason: 'api-endpoint-forbidden-chars' }
  }
  const ep = trimmed.replace(/^\//, '')
  if (!ep || ep.startsWith('/') || ep.endsWith('/')) {
    return { ok: false, reason: 'api-endpoint-malformed' }
  }
  if (API_FORBIDDEN_ENDPOINT_SUBSTR_RE.test(ep) || API_FORBIDDEN_ENDPOINT_TOKEN_RE.test(ep)) {
    return { ok: false, reason: 'api-endpoint-mutating-forbidden' }
  }
  const lower = ep.toLowerCase()
  const isExact = API_READONLY_EXACT_ENDPOINTS.has(lower)
  const isSingleDeviceBody = lower === 'device'
  const prefixMatch = API_READONLY_PREFIX_RE.exec(ep)
  if (!isExact && !isSingleDeviceBody && (!prefixMatch || !prefixMatch[1].trim())) {
    return { ok: false, reason: 'api-endpoint-not-allowlisted' }
  }
  let sanitizedBody: Record<string, unknown> | undefined
  if (input.body !== undefined) {
    if (!input.body || typeof input.body !== 'object' || Array.isArray(input.body)) {
      return { ok: false, reason: 'api-body-must-be-object' }
    }
    const bodyObj = input.body as Record<string, unknown>
    sanitizedBody = {}
    for (const [k, v] of Object.entries(bodyObj)) {
      const kl = k.toLowerCase()
      if (API_MUTATING_ARG_KEYS.has(kl) || !API_ALLOWED_BODY_KEYS.has(kl)) {
        return { ok: false, reason: `api-body-disallowed-key:${k}` }
      }
      if (v === undefined) continue
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
        return { ok: false, reason: `api-body-invalid-value:${k}` }
      }
      if (typeof v === 'string') {
        if (v.length > 120 || /(?:\.\.|[\r\n\0])/.test(v)) {
          return { ok: false, reason: `api-body-forbidden-chars:${k}` }
        }
        if (kl === 'device' && (API_FORBIDDEN_CHARS_RE.test(v) || v.includes('/')
            || API_FORBIDDEN_ENDPOINT_SUBSTR_RE.test(v) || API_FORBIDDEN_ENDPOINT_TOKEN_RE.test(v))) {
          return { ok: false, reason: 'api-body-device-forbidden' }
        }
      }
      sanitizedBody[k] = v
    }
  }
  if (isSingleDeviceBody && !(typeof sanitizedBody?.device === 'string' && sanitizedBody.device.trim())) {
    return { ok: false, reason: 'api-device-name-required' }
  }
  const canonicalEndpoint = isExact || isSingleDeviceBody ? lower : ep
  const safeArgs: Record<string, unknown> = {
    endpoint: canonicalEndpoint,
    ...(sanitizedBody && Object.keys(sanitizedBody).length ? { body: sanitizedBody } : {}),
  }
  return { ok: true, args: safeArgs, endpoint: canonicalEndpoint }
}

export function validateReadOnlyExternalCall(
  cfg: Pick<McpBridgeConfig, 'enabled' | 'allowTools' | 'denyTools' | 'background'> | undefined | null,
  toolName: string,
  rawArgs?: unknown,
): { ok: true; args: Record<string, unknown>; endpoint?: string } | { ok: false; reason: string } {
  if (!isEligibleBackgroundBridge(cfg)) {
    return { ok: false, reason: 'bridge-not-background-enabled' }
  }
  const name = toolName.trim()
  if (!isReadOnlyExternalToolName(name, cfg!)) {
    return { ok: false, reason: 'tool-not-readonly' }
  }
  const isEndpointProxyTool = name.toLowerCase() === 'api'
    || Boolean(cfg!.background?.calls.some(c => c.tool === name && c.args && typeof c.args.endpoint === 'string'))
  if (isEndpointProxyTool) {
    return validateReadOnlyApiArgs(rawArgs)
  }
  if (rawArgs === undefined || rawArgs === null) {
    return { ok: true, args: {} }
  }
  if (typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return { ok: false, reason: 'args-must-be-object' }
  }
  return { ok: true, args: rawArgs as Record<string, unknown> }
}

function sanitizeToolError(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined
  const raw = content
    .flatMap(b => b && typeof b === 'object' && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string'
      ? [(b as { text: string }).text]
      : [])
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!raw) return undefined
  const cleaned = raw
    .replace(/Bearer\s+\S+/gi, 'Bearer [已隐藏]')
    .replace(/\b(authorization|cookie|token|secret|password|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi, '$1=[已隐藏]')
    .replace(/https?:\/\/[^\s,;)"]+/gi, match => {
      try { return safeBridgeAddress(match) } catch { return '[url]' }
    })
    .replace(/(?:\/(?:Users|home|private|var|tmp|etc)\/|[A-Za-z]:\\)[^\s,;)"']+/g, '[路径]')
    .replace(/\b[a-f0-9]{32,}\b/gi, '[已隐藏]')
    .replace(/wxid_[a-z0-9_-]+|[a-z0-9_-]+(?:@|%40)chatroom/gi, '[已隐藏]')
    .trim()
  if (!cleaned) return undefined
  return cleaned.length > 140 ? cleaned.slice(0, 139) + '…' : cleaned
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
  bgCache?: { fetchedAt: number; items: BackgroundContextItem[]; changes?: string[] }
  bgBaseline?: Map<string, BackgroundContextItem>
  polling?: Promise<{ items: BackgroundContextItem[]; changes: string[] }>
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
  ): Promise<{ result: RawMcpCallResult; lastError?: string; toolError?: string; connectFailed?: boolean; reachedServer?: boolean }> {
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
          const toolError = sanitizeToolError(result.content)
          return {
            result: failed('外部工具执行失败，请检查参数与授权。'),
            ...(toolError ? { toolError } : {}),
            reachedServer: true,
          }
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
        if (error instanceof RemoteError && calling) {
          return { result: failed(error.message), toolError: error.message, reachedServer: true }
        }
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

  private async poll(state: BridgeClientState, nowMs: number, softTimeoutMs?: number): Promise<{ items: BackgroundContextItem[]; changes: string[] }> {
    const bridge = state.connection!
    const bg = bridge.background!
    const fetchedIso = new Date(nowMs).toISOString()
    const perCallTimeout = softTimeoutMs !== undefined
      ? Math.min(softTimeoutMs, bridge.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      : (bridge.timeoutMs ?? BG_SOFT_TIMEOUT_MS)
    const fresh: BackgroundContextItem[] = []
    let succeeded = 0
    let lastPollError: string | undefined
    let lastToolError: string | undefined
    for (const spec of bg.calls) {
      if (!this.isCurrent(bridge.id, state.revision)) break
      const callArgs = { ...spec.args }
      if (spec.dateWindow) {
        const lookback = spec.dateWindow.lookbackDays ?? 1
        callArgs[spec.dateWindow.startKey] = formatLocalDate(nowMs - lookback * 86_400_000)
        callArgs[spec.dateWindow.endKey] = formatLocalDate(nowMs)
      }
      const { result: res, lastError, toolError, connectFailed } = await this.executeTool(
        bridge.id,
        spec.tool,
        callArgs,
        { timeoutMs: perCallTimeout, revision: state.revision, recordLastError: false },
      )
      if (lastError) lastPollError = lastError
      if (toolError) lastToolError = toolError
      if (connectFailed) break
      if (res.isError) continue
      succeeded++
      const rawText = res.content.flatMap(b => b?.type === 'text' && typeof b.text === 'string' ? [b.text] : []).join('\n')
      const text = compactExternalText(rawText, spec)
      if (text) fresh.push({ bridge: bridge.id, label: spec.label, text, fetched_at: fetchedIso })
    }
    if (await this.authorize(bridge.id) !== state) return { items: [], changes: [] }
    if (succeeded > 0) {
      if (state.lastError) this.log(`mcp-bridge ${bridge.id} background poll recovered`)
      state.lastError = undefined
      state.discoveryFailures = 0
      state.retryAfter = 0
    } else {
      const prevError = state.lastError
      const err = lastToolError ?? lastPollError ?? '外部工具调用失败'
      state.lastError = err
      if (prevError !== err) {
        this.log(`mcp-bridge ${bridge.id} background poll failed: ${err}`)
      }
    }
    if (fresh.length) {
      const prevBaseline = state.bgBaseline ? [...state.bgBaseline.values()] : state.bgCache?.items
      const changes = detectExternalContextChanges(prevBaseline, fresh)
      const nextBaseline = state.bgBaseline ?? new Map<string, BackgroundContextItem>()
      for (const item of fresh) {
        nextBaseline.set(`${item.bridge}:${item.label}`, item)
      }
      state.bgBaseline = nextBaseline
      state.bgFailures = state.bgRetryAt = 0
      state.bgCache = { fetchedAt: nowMs, items: fresh, ...(changes.length ? { changes } : {}) }
      return { items: fresh, changes }
    }
    this.backoffBackground(state)
    const staleItems = state.bgCache && nowMs - state.bgCache.fetchedAt <= BG_STALE_MAX_MS ? state.bgCache.items : []
    return { items: staleItems, changes: [] }
  }

  private backoffBackground(state: BridgeClientState) {
    state.bgFailures = (state.bgFailures ?? 0) + 1
    // With stale data, allow one immediate recheck before backing off.
    if (!state.bgCache || state.bgFailures > 1) {
      state.bgRetryAt = this.now() + Math.min(60_000, 2_000 * 2 ** (state.bgFailures - 1))
    }
  }

  async backgroundSnapshot(softTimeoutMs?: number, coarse = false): Promise<ExternalContextSnapshot | null> {
    const nowMs = this.now()
    const eligible = this.getConfigs().filter(b => isEligibleBackgroundBridge(b))
    const results = await Promise.all(eligible.map(async ({ id }) => {
      const state = await this.authorize(id)
      const bg = state?.connection?.background
      if (!state || !bg?.enabled) return
      const ttlMs = (bg.ttlSeconds ?? DEFAULT_BG_TTL_SEC) * 1000
      if (state.bgCache && nowMs - state.bgCache.fetchedAt < ttlMs) {
        return { id, state, items: state.bgCache.items, changes: state.bgCache.changes ?? [] }
      }
      if (nowMs < (state.bgRetryAt ?? 0)) {
        const items = state.bgCache && nowMs - state.bgCache.fetchedAt <= BG_STALE_MAX_MS ? state.bgCache.items : []
        return { id, state, items, changes: [] as string[] }
      }
      if (!state.polling) {
        const task = this.poll(state, nowMs, softTimeoutMs).finally(() => {
          if (state.polling === task) state.polling = undefined
        })
        state.polling = task
      }
      const polled = await state.polling
      return { id, state, items: polled.items, changes: polled.changes }
    }))
    const current = await Promise.all(results.map(async result =>
      result && await this.authorize(result.id) === result.state ? result : undefined))
    const valid = current.filter((r): r is NonNullable<typeof r> => Boolean(r && this.isCurrent(r.id, r.state.revision)))
    // Raw location may also appear as a configured background call, including its change summary.
    const visible = valid.map(r => {
      if (!coarse) return r
      const precise = r.state.connection?.background?.calls.filter(c => /^phone_(location|health|status)$/i.test(c.tool))
      if (!precise?.length) return r
      return { items: r.items.filter(item => !precise.some(c => c.label === item.label)), changes: [] }
    })
    const items = visible.flatMap(r => r.items).slice(0, 8)
    const changes = visible.flatMap(r => r.changes).slice(0, MAX_CONTEXT_CHANGES)
    return items.length
      ? { captured_at: new Date(nowMs).toISOString(), items, ...(changes.length ? { changes } : {}) }
      : null
  }

  async listReadOnlyBridges(): Promise<ReadOnlyExternalBridgeInfo[]> {
    const eligible = this.getConfigs().filter(b => isEligibleBackgroundBridge(b))
    const results = await Promise.all(eligible.map(async ({ id }) => {
      const state = await this.authorize(id)
      const cfg = state?.connection
      if (!state || !cfg || !isEligibleBackgroundBridge(cfg)) return
      const discovered = state.tools ?? await this.discover(state, false)
      if (await this.authorize(id) !== state) return
      const readOnlyTools: ReadOnlyExternalBridgeInfo['tools'] = discovered
        .filter(t => isReadOnlyExternalToolName(t.name, cfg))
        .map(t => ({
          name: t.name,
          description: t.name.toLowerCase() === 'api'
            ? '只读状态查询接口（需传 endpoint 参数）'
            : t.description.slice(0, 200),
          ...(t.name.toLowerCase() === 'api'
            ? { note: READONLY_API_ENDPOINTS_NOTE }
            : { inputSchema: t.inputSchema }),
        }))
      const bgCalls = cfg.background!.calls
        .filter(c => isReadOnlyExternalToolName(c.tool, cfg))
        .map(c => ({ label: c.label, tool: c.tool }))
      if (!readOnlyTools.length && bgCalls.length) {
        const seen = new Set<string>()
        for (const c of bgCalls) {
          if (seen.has(c.tool)) continue
          seen.add(c.tool)
          readOnlyTools.push({
            name: c.tool,
            description: `已配置后台只读项：${c.label}`,
            ...(c.tool.toLowerCase() === 'api' ? { note: READONLY_API_ENDPOINTS_NOTE } : {}),
          })
        }
      }
      return {
        id: cfg.id,
        connected: Boolean(state.tools && !state.lastError),
        ...(state.lastError ? { lastError: state.lastError } : {}),
        backgroundCalls: bgCalls,
        tools: readOnlyTools,
      }
    }))
    return results.filter((r): r is ReadOnlyExternalBridgeInfo => Boolean(r))
  }

  async callReadOnlyTool(
    bridgeId: string,
    toolName: string,
    rawArgs?: unknown,
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string; endpoint?: string } | { ok: false; error: string; reason: string }> {
    const id = bridgeId.trim()
    const name = toolName.trim()
    const state = await this.authorize(id)
    const cfg = state?.connection
    if (!state || !cfg || !isEligibleBackgroundBridge(cfg)) {
      return { ok: false, error: '该外部桥接未开放只读查询或不存在。', reason: 'bridge-not-eligible' }
    }
    const check = validateReadOnlyExternalCall(cfg, name, rawArgs)
    if (!check.ok) {
      this.log(`mcp-bridge external_status blocked (${id}/${name}): ${check.reason}`)
      return { ok: false, error: '只读安全限制：不允许在后台探索中调用此工具或参数。', reason: check.reason }
    }
    const { result } = await this.executeTool(id, name, check.args, {
      signal,
      revision: state.revision,
      recordLastError: false,
    })
    if (result.isError) {
      const msg = result.content.flatMap(b => b?.type === 'text' && typeof b.text === 'string' ? [b.text] : []).join('\n').trim()
      return { ok: false, error: msg || '外部只读查询失败。', reason: 'tool-error' }
    }
    const after = await this.authorize(id)
    if (after !== state || !isEligibleBackgroundBridge(after?.connection)) {
      return { ok: false, error: '外部桥接配置已变更，查询结果已放弃。', reason: 'bridge-changed' }
    }
    const minified = minifyMcpJsonResult(result)
    const rawText = minified.content
      .flatMap(b => b?.type === 'text' && typeof b.text === 'string' ? [b.text] : [])
      .join('\n')
      .trim()
    const wantJson = typeof check.args.format === 'string' && check.args.format.trim().toLowerCase() === 'json'
    let isValidJson = false
    if (/^[\[{]/.test(rawText)) {
      try {
        JSON.parse(rawText)
        isValidJson = true
      } catch { /* non-JSON text */ }
    }
    if (wantJson || isValidJson) {
      if (wantJson && !rawText) {
        return { ok: false, error: '外部工具未返回结构化内容。', reason: 'empty-json' }
      }
      if (Buffer.byteLength(rawText, 'utf8') > READONLY_JSON_MAX_BYTES) {
        return { ok: false, error: '外部工具返回的结构化数据超出大小限制。', reason: 'payload-too-large' }
      }
      if (wantJson && !isValidJson) {
        return { ok: false, error: '外部工具未返回合法的结构化 JSON。', reason: 'invalid-json' }
      }
      return {
        ok: true,
        text: rawText,
        ...(check.endpoint ? { endpoint: check.endpoint } : {}),
      }
    }
    const text = rawText.length > READONLY_TEXT_MAX_CHARS ? rawText.slice(0, READONLY_TEXT_MAX_CHARS - 1) + '…' : rawText
    return {
      ok: true,
      text: text || '调用完成，无返回内容。',
      ...(check.endpoint ? { endpoint: check.endpoint } : {}),
    }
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
        id: bridge.id, url: bridge.url, scope: bridge.scope, needsScopeReview: bridge.needsScopeReview, enabled: bridge.enabled,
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
      if (headers || (url && url !== origin && url !== origin + '/')) {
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
    async backgroundSnapshot(coarse) {
      try { await gate.ready() } catch { return null } // Loading already reports the configuration error.
      return client.backgroundSnapshot(undefined, coarse)
    },
    backgroundSummary: async coarse => renderExternalContextSummary(await service.backgroundSnapshot(coarse)),
    hasBackgroundBridges: () => configs.some(b => isEligibleBackgroundBridge(b)),
    async listReadOnlyBridges() {
      try { await gate.ready() } catch { return [] }
      return client.listReadOnlyBridges()
    },
    async callReadOnlyTool(id, name, args, signal) {
      await gate.ready()
      return client.callReadOnlyTool(id, name, args, signal)
    },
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
    const options = bridgeOptions({ scope: previous?.scope, ...input })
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
