import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { AskPayload, OutputPayload, PeerMode, RunIdentity, StepPayload } from './swarm-contracts.js'

export function swarmMcpScriptPath(moduleUrl = import.meta.url): string {
  // In source this module lives in src/steward. Bundled chunks live directly in lib.
  return fileURLToPath(new URL(/\/steward\/$/.test(new URL('.', moduleUrl).pathname)
    ? '../../scripts/kin-swarm-mcp.mjs' : '../scripts/kin-swarm-mcp.mjs', moduleUrl))
}

export interface SwarmMcpAttempt extends RunIdentity {
  workId: string
  generation: number
  attemptId: string
  peerAsk: PeerMode
  stepApproval: boolean
  expiresAt?: number
  signal?: AbortSignal
  isCurrent?: () => boolean
  /** Supply the shared continuation counter when the run also accepts text or in-process asks. */
  claimQuestion?: () => boolean
  peerAvailable?: (to: string) => boolean
  /** Omit region-specific fields from exposed MCP tool schemas (used for claude-cli). */
  neutral?: boolean
}

export interface SwarmMcpCall extends RunIdentity {
  workId: string
  generation: number
  attemptId: string
  requestId: string
  waitId: string
  signal: AbortSignal
  deadline: number
}
export interface PermissionPayload { actionId: string; tool: string; input: Record<string, unknown> }
type MaybeAsync<T> = T | Promise<T>
type Decision = { decision: 'allow' | 'deny' }
export interface SwarmMcpHandlers {
  onAsk(call: SwarmMcpCall, payload: AskPayload): MaybeAsync<string | { answer: string } | { cancelled: true }>
  onStep(call: SwarmMcpCall, payload: StepPayload): MaybeAsync<void>
  onReadOutput(call: SwarmMcpCall, payload: OutputPayload): MaybeAsync<unknown>
  /** Only enable for a proven native callback. Verify the action against the host's approval before allowing. */
  onPermission?(call: SwarmMcpCall, payload: PermissionPayload): MaybeAsync<Decision>
  onCancel?(call: SwarmMcpCall, reason: 'cancelled' | 'expired' | 'revoked'): MaybeAsync<void>
}
export interface SwarmMcpGrant {
  grantId: string
  env: { KIN_SWARM_MCP_URL: string; KIN_SWARM_MCP_TOKEN: string }
  isActive(): boolean
  revoke(): void
}

type Json = Record<string, unknown>
type Reply = { status: number; body: unknown }
interface Entry {
  path: string
  args: Json
  call: SwarmMcpCall
  controller: AbortController
  responses: Set<ServerResponse>
  timer?: NodeJS.Timeout
  result?: Reply
}
interface Grant {
  spec: SwarmMcpAttempt
  token: string
  requests: Map<string, Entry>
  actions: Map<string, Entry>
  questions: number
  revoke: () => void
  expiry?: NodeJS.Timeout
}
const object = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim()
const strings = (v: unknown): v is string[] | undefined => v === undefined || (Array.isArray(v) && v.every(text))
const ok = (body: unknown): Reply => ({ status: 200, body })
const failure = (status: number, error: string): Reply => ({ status, body: { error } })
const invalid = failure(400, 'invalid-params')
const conflict = failure(409, 'request-conflict')
const gone = failure(410, 'expired')
const forbidden = failure(403, 'forbidden')
const cancelled = ok({ cancelled: true })

function send(res: ServerResponse, reply: Reply) {
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(reply.body)
  res.writeHead(reply.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' })
  res.end(body)
}

function finish(entry: Entry, reply: Reply) {
  if (entry.result) return
  entry.result = reply
  clearTimeout(entry.timer)
  for (const res of entry.responses) send(res, reply)
  entry.responses.clear()
}

function listen(handle: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handle)
  const ready = new Promise<string>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') return reject(Error('listener-unavailable'))
      resolve('http://127.0.0.1:' + addr.port)
    })
  })
  return { server, ready }
}

export class SwarmMcpServer {
  private listener?: ReturnType<typeof listen>
  private grants = new Map<string, Grant>()
  private tokens = new Map<string, Grant | null>()
  private attempts = new Set<string>()
  private closed = false

  private readonly handlers: SwarmMcpHandlers
  private readonly options: { pollMs?: number; questionMs?: number }

  constructor(handlers: SwarmMcpHandlers, options: { pollMs?: number; questionMs?: number } = {}) {
    this.handlers = handlers
    this.options = options
  }

  prepareGrant(attempt: SwarmMcpAttempt) {
    const spec = { ...attempt }
    if (this.closed || this.attempts.has(spec.attemptId)) throw Error('attempt-unavailable')
    this.attempts.add(spec.attemptId)
    const grantId = randomUUID()
    const revoke = () => this.revoke(grantId)
    const grant: Grant = { spec, token: randomBytes(32).toString('base64url'), requests: new Map(),
      actions: new Map(), questions: 0, revoke }
    this.grants.set(grantId, grant)
    this.tokens.set(grant.token, grant)
    spec.signal?.addEventListener('abort', revoke, { once: true })
    if (spec.expiresAt !== undefined) grant.expiry = setTimeout(revoke, spec.expiresAt - Date.now())
    const isActive = () => this.active(grant)
    const ready = (async (): Promise<SwarmMcpGrant | undefined> => {
      try {
        if (!isActive()) return
        const listener = this.listener ??= listen((req, res) => {
          this.route(req, res).catch(() => send(res, failure(500, 'request-failed')))
        })
        const url = await listener.ready
        if (!isActive()) return
        return { grantId, env: { KIN_SWARM_MCP_URL: url, KIN_SWARM_MCP_TOKEN: grant.token }, isActive, revoke }
      } catch (error) {
        revoke()
        throw error
      }
    })()
    return { grantId, ready, revoke }
  }

  issueGrant(attempt: SwarmMcpAttempt) { return this.prepareGrant(attempt).ready }

  private active(grant: Grant) {
    const { signal, expiresAt, isCurrent } = grant.spec
    if (this.tokens.get(grant.token) !== grant) return false
    if (signal?.aborted || (expiresAt !== undefined && Date.now() >= expiresAt) || isCurrent?.() === false) {
      grant.revoke()
      return false
    }
    return this.tokens.get(grant.token) === grant
  }

  revoke(grantId: string) {
    const grant = this.grants.get(grantId)
    if (!grant) return
    this.grants.delete(grantId)
    this.tokens.set(grant.token, null)
    clearTimeout(grant.expiry)
    grant.spec.signal?.removeEventListener('abort', grant.revoke)
    if (!this.grants.size && this.listener) {
      const { server, ready } = this.listener
      this.listener = undefined
      if (server.listening) server.close()
      else void ready.then(() => server.close(), () => server.close())
    }
    for (const entry of grant.requests.values()) this.cancel(entry, 'revoked')
    grant.requests.clear()
    grant.actions.clear()
  }

  revokeWhere(matches: (spec: Readonly<SwarmMcpAttempt>) => boolean) {
    for (const grant of this.grants.values()) if (matches(grant.spec)) grant.revoke()
  }

  close() {
    this.closed = true
    this.revokeWhere(() => true)
    this.attempts.clear()
    this.tokens.clear()
  }

  private cancel(entry: Entry, reason: 'cancelled' | 'expired' | 'revoked') {
    if (entry.result) return
    finish(entry, reason === 'cancelled' ? cancelled : gone)
    entry.controller.abort(reason)
    const report = () => console.error('Swarm MCP cancellation handler failed')
    try { Promise.resolve(this.handlers.onCancel?.(entry.call, reason)).catch(report) }
    catch { report() }
  }

  private poll(entry: Entry, res: ServerResponse, requestId: string) {
    if (entry.result) return send(res, entry.result)
    if (res.destroyed) return
    entry.responses.add(res)
    const { waitId } = entry.call
    const timer = setTimeout(() => {
      entry.responses.delete(res)
      send(res, { status: 202, body: { waitId, requestId } })
    }, this.options.pollMs ?? 45_000)
    res.once('close', () => {
      clearTimeout(timer)
      entry.responses.delete(res)
    })
  }

  private async route(req: IncomingMessage, res: ServerResponse) {
    const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? '')?.[1]
    const grant = token ? this.tokens.get(token) : undefined
    if (grant === undefined) return send(res, failure(401, 'unauthorized'))
    if (!grant || !this.active(grant)) return send(res, gone)
    const { spec } = grant
    const path = req.url ?? ''
    const permit = spec.stepApproval && !!this.handlers.onPermission
    if (path === '/tools') return send(res, ok({ tools: ['ask_kin', 'report_step', 'read_output',
      ...spec.peerAsk === 'via-kin' ? ['peer_ask'] : [], ...permit ? ['permission'] : []],
      ...(spec.neutral ? { neutral: true } : {}) }))
    if (req.method !== 'POST' || !['/ask', '/step', '/output', '/permit'].includes(path))
      return send(res, failure(404, 'unknown-route'))
    if (path === '/permit' && !permit) return send(res, forbidden)
    let body: unknown
    try {
      req.setEncoding('utf8')
      let raw = ''
      for await (const chunk of req) raw += chunk
      body = JSON.parse(raw)
    } catch { return send(res, invalid) }
    if (!this.active(grant)) return send(res, gone)
    if (!object(body)) return send(res, invalid)
    const { request_id: key, wait_id: wait, cancel, ...args } = body
    if (!text(key) || (wait !== undefined && !text(wait)) || (cancel !== undefined && cancel !== true))
      return send(res, invalid)

    // A disconnected HTTP reader never owns the question. Only an explicit cancel ends it.
    const previous = grant.requests.get(key)
    if (previous) {
      const keyOnlyCancel = cancel && Object.keys(args).length === 0
      if (previous.path !== path || (!keyOnlyCancel && !isDeepStrictEqual(previous.args, args)))
        return send(res, conflict)
      if (wait !== undefined && wait !== previous.call.waitId) return send(res, gone)
      if (cancel) this.cancel(previous, 'cancelled')
      return this.poll(previous, res, key)
    }
    if (wait !== undefined) return send(res, gone)

    const { workId, generation, specialistId, runId, attemptId } = spec
    const controller = new AbortController()
    const call: SwarmMcpCall = { workId, generation, specialistId, runId, attemptId, requestId: key,
      waitId: randomUUID(), signal: controller.signal,
      deadline: Math.min(spec.expiresAt ?? Infinity, Date.now() + (this.options.questionMs ?? 600_000)) }
    const entry: Entry = { path, args, call, controller, responses: new Set() }
    // Cancellation can overtake the initial POST on another connection.
    if (cancel) {
      grant.requests.set(key, entry)
      finish(entry, cancelled)
      return send(res, cancelled)
    }
    const only = (...names: string[]) => Object.keys(args).every(name => names.includes(name))
    let run: () => Promise<Reply>
    if (path === '/ask') {
      const { kind, question, files, wechat, to } = args
      if (!text(question)) return send(res, invalid)
      let payload: AskPayload
      if (kind === 'peer_ask') {
        if (!only('kind', 'to', 'question') || !text(to)) return send(res, invalid)
        if (spec.peerAsk !== 'via-kin' || to.trim().toLowerCase() === specialistId.toLowerCase() ||
            spec.peerAvailable?.(to) === false) return send(res, forbidden)
        payload = { kind, question, to, idempotencyKey: key, waitId: call.waitId }
      } else {
        if (kind !== 'ask_kin' || !only('kind', 'question', 'files', 'wechat')) return send(res, invalid)
        if (spec.neutral && wechat !== undefined) return send(res, forbidden)
        if (!strings(files) || !strings(wechat)) return send(res, invalid)
        payload = { kind, question, files, wechat, idempotencyKey: key, waitId: call.waitId }
      }
      if (grant.questions >= 4 || spec.claimQuestion?.() === false)
        return send(res, failure(409, 'needLoopLimitReached'))
      grant.questions++
      run = async () => {
        const answer = await this.handlers.onAsk(call, structuredClone(payload))
        return ok(typeof answer === 'string' ? { answer } : answer)
      }
    } else if (path === '/step') {
      const { text: message } = args
      if (!only('text') || !text(message)) return send(res, invalid)
      run = async () => {
        await this.handlers.onStep(call, { text: message, idempotencyKey: key })
        return ok({ accepted: true })
      }
    } else if (path === '/output') {
      const { runId: target, offset = 0 } = args
      if (!only('runId', 'offset') || !text(target) || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
        return send(res, invalid)
      run = async () => {
        try {
          return ok(await this.handlers.onReadOutput(call, { runId: target, offset }))
        } catch (error) {
          if (error instanceof Error && ['forbidden', 'sanitized-output-unavailable'].includes(error.message)) return forbidden
          throw error
        }
      }
    } else {
      const { actionId, tool, input } = args
      if (!only('actionId', 'tool', 'input') || !text(actionId) || !text(tool) || !object(input))
        return send(res, invalid)
      const original = grant.actions.get(actionId)
      if (original) {
        if (!isDeepStrictEqual(original.args, args)) return send(res, conflict)
        grant.requests.set(key, original)
        return this.poll(original, res, key)
      }
      grant.actions.set(actionId, entry)
      run = async () => {
        const result = await this.handlers.onPermission!(call, { actionId, tool, input: structuredClone(input) })
        return ok({ decision: result?.decision === 'allow' ? 'allow' : 'deny' })
      }
    }
    grant.requests.set(key, entry)
    entry.timer = setTimeout(() => this.cancel(entry, 'expired'), Math.max(0, call.deadline - Date.now()))
    this.poll(entry, res, key)
    void run().then(reply => finish(entry, this.active(grant) ? reply : gone))
      .catch(() => finish(entry, failure(500, 'handler-failed')))
  }
}
