import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { SpecialistArgs, SpecialistCallResult, WorkMasterBinding } from './orchestrator.js'
import type { ActivityState, AnswerOutcome, AskPayload, AttachResult, DeliveryBatch, DeliveryEvent, LiveRun, LiveRuns,
  LockControl, OpenWait, OwnerReply, ParkControl, RunState } from './swarm-contracts.js'

export const maxNeedLoops = 4
export type Chain = { loops: number; busy?: object; questions: Map<string, { payload: AskPayload; result: Promise<Answer> }> }
export const newChain = (): Chain => ({ loops: 0, questions: new Map() })
type Answer = { answer: string } | { cancelled: true }
type Relay = Parameters<LiveRuns['start']>[2]
type Scope = { workId: string; generation: number }
type Item = Scope & { event: DeliveryEvent; run?: Running; owner?: 'attached' | 'delivering'; batch?: string; stale?: boolean }
type Launch = (binding: WorkMasterBinding, args: SpecialistArgs, relay: Relay, run: Running) => Promise<SpecialistCallResult>
const matches = (s: Scope, id: string, gen: number) => s.workId === id && s.generation === gen

export class Running implements LiveRun {
  batchId?: string
  previewId?: string
  readonly controller = new AbortController()
  readonly aliases = new Set<string>()
  readonly key
  readonly handle
  readonly completion: Promise<SpecialistCallResult>
  private done!: (result: SpecialistCallResult) => void
  private phase: RunState = 'preflight'
  private displayPhase?: ActivityState
  private started = false
  private attach?: { accept(result: AttachResult): void; reject(reason: unknown): void }
  private waits = new Map<string, { wait: OpenWait; finish(answer: Answer): void }>()
  private closed = new Map<string, AnswerOutcome>()
  private clock?: ParkControl
  private lock?: LockControl
  chain = newChain()
  backend?: SpecialistCallResult['backend']
  role: 'work' | 'polish' | 'audit' = 'work'
  auditMode?: 'cross-specialist' | 'independent-session'
  startedAt: string
  lastActivityAt: number
  progress?: { text: string; count: number; at: number }
  private explicitProgress = false
  constructor(readonly pool: RunPool, readonly binding: WorkMasterBinding, id: string, specialistId: string,
    opts?: { role?: 'work' | 'polish' | 'audit'; auditMode?: 'cross-specialist' | 'independent-session' }) {
    this.handle = id
    this.aliases.add(id)
    this.key = { workId: binding.workId, generation: binding.generation, runId: id, specialistId }
    this.role = opts?.role ?? 'work'
    this.auditMode = opts?.auditMode
    const now = Date.now()
    this.startedAt = new Date(now).toISOString()
    this.lastActivityAt = now
    this.completion = new Promise(resolve => { this.done = resolve })
  }
  state() { return this.phase }
  waitingReason(): ActivityState | undefined {
    if (this.waits.size) return this.openWaits().some(w => w.kind === 'permission') ? 'waiting-permission' : 'waiting-input'
    if (this.phase === 'queued' && !this.displayPhase) return 'waiting-slot'
    const state = this.displayPhase
    return state === 'parked' ? 'waiting-permission' : state?.startsWith('waiting-') || state === 'quiet' || state === 'stalled' ? state : undefined
  }
  displayState(): ActivityState {
    if (this.phase === 'ended' || this.waits.size) return this.phase
    return this.displayPhase ?? this.phase
  }
  setDisplayState(state?: ActivityState) {
    this.lastActivityAt = Date.now()
    if (this.phase === 'ended' || this.waits.size) return
    this.displayPhase = state && state !== this.phase ? state : undefined
  }
  openWaits() { return [...this.waits.values()].map(v => v.wait) }
  identity() { return { runId: this.key.runId, specialistId: this.key.specialistId } }
  attempt(id: string, specialistId: string, backend: SpecialistCallResult['backend'], chain: Chain,
    opts?: { role?: 'work' | 'polish' | 'audit'; auditMode?: 'cross-specialist' | 'independent-session' }) {
    this.aliases.add(id)
    Object.assign(this.key, { runId: id, specialistId })
    this.backend = backend
    this.chain = chain
    if (opts?.role) this.role = opts.role
    this.auditMode = opts?.auditMode
    this.phase = 'preflight'
    this.displayPhase = undefined
    this.started = false
    this.clock = this.lock = undefined
    this.progress = undefined
    this.explicitProgress = false
    const now = Date.now()
    this.startedAt = new Date(now).toISOString()
    this.lastActivityAt = now
  }
  queued() {
    this.phase = 'queued'
    this.displayPhase = undefined
    if (!this.explicitProgress) this.progress = undefined
    this.lastActivityAt = Date.now()
    this.poll()
  }
  starting() {
    this.phase = 'starting'
    this.displayPhase = undefined
    if (!this.explicitProgress) this.progress = undefined
    this.lastActivityAt = Date.now()
    this.poll()
  }
  running() {
    this.started = true
    this.lastActivityAt = Date.now()
    if (this.phase === 'starting' || this.phase === 'preflight' || this.phase === 'queued') {
      this.phase = 'running'
      this.displayPhase = undefined
      if (!this.explicitProgress) this.progress = undefined
    }
  }
  ending() { this.phase = 'ending'; this.displayPhase = undefined; this.lastActivityAt = Date.now(); this.revoke() }
  end(result: SpecialistCallResult) {
    this.ending()
    this.phase = 'ended'
    this.pool.publish(this, { kind: 'completed', result })
    this.done(result)
  }
  cancel(reason: unknown) { this.controller.abort(reason); this.revoke(); this.attach?.reject(reason) }
  onLockControl = (c: LockControl) => { this.lock = c; if (this.waits.size) c.park(this.key.runId) }
  onParkControl = (c: ParkControl) => { this.clock = c; if (this.waits.size) c.setParked(true) }
  revoke(peerOnly = false) {
    for (const { wait, finish } of this.waits.values())
      if (!peerOnly || wait.kind === 'peer') finish({ cancelled: true })
  }
  touch() { this.lastActivityAt = Date.now() }
  clearNote() {
    this.lastActivityAt = Date.now()
    if (!this.explicitProgress) this.progress = undefined
  }
  note(text: string) {
    const now = Date.now()
    this.lastActivityAt = now
    if (this.explicitProgress && this.displayState() === 'running') return
    if (text === this.progress?.text) { this.progress.count++; this.progress.at = now }
    else this.progress = { text, at: now, count: 1 }
  }
  report(text: string) {
    const now = Date.now()
    this.lastActivityAt = now
    this.explicitProgress = true
    if (text === this.progress?.text) { this.progress.count++; this.progress.at = now }
    else this.progress = { text, at: now, count: 1 }
    this.pool.wake(this.key)
  }
  ask(payload: AskPayload, signal: AbortSignal, deadline: number, counted = false): Promise<Answer> {
    const requestId = payload.idempotencyKey
    const key = JSON.stringify([this.key.runId, requestId])
    const replay = this.chain.questions.get(key)
    if (replay) {
      if (!isDeepStrictEqual(replay.payload, payload)) throw Error('request-conflict')
      return replay.result
    }
    if (signal.aborted || this.controller.signal.aborted || !['starting', 'running', 'parked'].includes(this.phase))
      throw Error('expired')
    const waitId = payload.waitId ?? randomUUID()
    if (this.waits.has(waitId) || this.closed.has(waitId)) throw Error('request-conflict')
    if (!counted) {
      if (this.chain.loops >= maxNeedLoops) throw Error('needLoopLimitReached')
      this.chain.loops++
    }
    const base = { requestId, waitId, deadline, askedAt: Date.now() }
    const wait: OpenWait = payload.kind === 'peer_ask'
      ? { ...base, kind: 'peer', to: payload.to, question: payload.question }
      : { ...base, kind: 'needs', questions: [payload.question], files: payload.files ?? [], wechat: payload.wechat ?? [] }
    let resolve!: (value: Answer) => void
    const result = new Promise<Answer>(r => { resolve = r })
    this.chain.questions.set(key, { payload: structuredClone(payload), result })
    const cancel = () => finish({ cancelled: true })
    const timer = setTimeout(cancel, Math.max(0, deadline - Date.now()))
    const finish = (value: Answer) => {
      if (!this.waits.delete(waitId)) return
      this.lastActivityAt = Date.now()
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      this.closed.set(waitId, 'answer' in value ? 'duplicate' : 'expired')
      this.pool.expire(this, waitId)
      if (!this.waits.size) {
        if (this.phase === 'parked') this.phase = this.started ? 'running' : 'starting'
        this.clock?.setParked(false)
        this.lock?.unpark()
      }
      resolve(value)
      this.pool.wake(this.key)
    }
    signal.addEventListener('abort', cancel, { once: true })
    this.waits.set(waitId, { wait, finish })
    this.lastActivityAt = Date.now()
    if (this.waits.size === 1) {
      this.phase = 'parked'
      this.displayPhase = undefined
      this.clock?.setParked(true)
      this.lock?.park(this.key.runId)
      this.pool.broadcast(this)
    }
    this.pool.publish(this, { kind: 'parked', ...this.identity(), waits: [wait], needLoops: this.chain.loops })
    return result
  }
  async permission(wait: Extract<OpenWait, { kind: 'permission' }>, decide: () => Promise<boolean>) {
    this.waits.set(wait.waitId, { wait, finish: () => this.waits.delete(wait.waitId) })
    this.phase = 'parked'
    this.displayPhase = undefined
    this.pool.broadcast(this)
    this.pool.publish(this, { kind: 'parked', ...this.identity(), waits: [wait], needLoops: this.chain.loops })
    try { return await decide() && this.waits.has(wait.waitId) }
    finally {
      this.waits.delete(wait.waitId)
      this.pool.expire(this, wait.waitId)
      this.phase = 'starting'
      this.pool.wake(this.key)
    }
  }
  answer(id: string, text: string, _by: 'kin' | 'host'): AnswerOutcome {
    const entry = this.waits.get(id)
    if (!entry) return this.closed.get(id) ?? 'unknown'
    if (entry.wait.kind === 'permission' || !text.trim()) return 'not-answerable'
    if (entry.wait.deadline <= Date.now()) { entry.finish({ cancelled: true }); return 'expired' }
    entry.finish({ answer: text })
    return 'delivered'
  }
  inFlight(): AttachResult | undefined {
    const owner = this.attach ? 'attached' : this.pool.items.find(i => i.run === this && i.owner)?.owner
    if (owner) return { kind: 'in-flight', owner, ...this.identity() }
  }
  hasWaitingEvent() { return this.pool.items.some(i => i.run === this && !i.owner && !i.stale) }
  poll() {
    if (!this.attach) return
    const item = this.pool.items.find(i => i.run === this && !i.owner && !i.stale)
    if (item && item.event.kind !== 'owner-reply') {
      item.owner = 'attached'
      this.attach.accept(item.event)
      return
    }
    const blockedBy: string[] = []
    let parkedElsewhere = 0
    for (const r of this.pool.runs) if (r !== this && r.state() === 'parked') {
      if (matches(r.key, this.key.workId, this.key.generation)) blockedBy.push(r.handle)
      else if (this.phase === 'queued' && this.pool.blocked(this, r)) parkedElsewhere++
    }
    if (blockedBy.length || parkedElsewhere) this.attach.accept({ ...this.identity(), kind: 'queued',
      phase: this.displayState() === 'waiting-workspace' ? 'waiting-workspace' : ['preflight', 'queued'].includes(this.phase) ? 'waiting-slot' : 'running-detached', blockedBy, parkedElsewhere })
  }
  async nextEvent(tool: AbortSignal): Promise<AttachResult> {
    tool.throwIfAborted()
    const held = this.inFlight()
    if (held) return held
    if (this.phase === 'ended' && !this.pool.items.some(i => i.run === this)) throw Error('expired')
    return new Promise((resolve, reject) => {
      const clear = () => { this.attach = undefined; tool.removeEventListener('abort', abort) }
      const abort = () => { clear(); reject(tool.reason) }
      this.attach = { accept(value) { clear(); resolve(value) }, reject(reason) { clear(); reject(reason) } }
      tool.addEventListener('abort', abort, { once: true })
      this.poll()
    })
  }
}

export class RunPool implements LiveRuns {
  readonly runs = new Set<Running>()
  readonly items: Item[] = []
  private listeners = new Set<(steering?: Scope) => void>()
  steer(workId: string, generation: number) { for (const fn of [...this.listeners]) fn({ workId, generation }) }
  private notify() { for (const fn of [...this.listeners]) fn() }
  awaitAny(id: string, gen: number, batchId: string | undefined, signal: AbortSignal) {
    signal.throwIfAborted()
    return new Promise<DeliveryEvent | undefined>((resolve, reject) => {
      const clear = () => { signal.removeEventListener('abort', abort); this.listeners.delete(poll) }
      const abort = () => { clear(); reject(signal.reason) }
      const poll = (steering?: Scope) => {
        if (steering && matches(steering, id, gen)) {
          clear()
          resolve(undefined)
          return
        }
        const runs = this.of(id, gen).filter(r => !batchId || r.batchId === batchId)
        const item = this.items.find(i => !i.owner && !i.stale &&
          (i.run ? runs.includes(i.run) : matches(i, id, gen) && !batchId))
        if (item) {
          clear()
          item.batch = randomUUID()
          item.owner = 'attached'
          resolve(item.event)
        } else if (!runs.some(r => r.state() !== 'ended' && r.state() !== 'parked')) {
          clear()
          resolve(undefined)
        }
      }
      signal.addEventListener('abort', abort, { once: true })
      this.listeners.add(poll)
      poll()
    })
  }
  private replies = new Map<string, Scope>()
  constructor(private launch: Launch, readonly wake: (scope: Scope) => void = () => {},
    readonly blocked: (queued: Running, parked: Running) => boolean = () => true,
    private failed?: (scope: Scope, reason: string) => void) {}
  start(b: WorkMasterBinding, args: SpecialistArgs, relay?: Relay) {
    b.signal.throwIfAborted()
    const role = args.purpose === 'gate-audit' ? 'audit' : args.purpose === 'polish' ? 'polish' : 'work'
    const run = new Running(this, b, relay?.runId ?? 'run_' + randomUUID(), args.specialistId ?? 'task',
      { role, auditMode: args.auditMode })
    run.batchId = args.batchId
    this.runs.add(run)
    const signal = AbortSignal.any([b.signal, run.controller.signal])
    const abort = () => run.cancel(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    const finish = (r: SpecialistCallResult) => { signal.removeEventListener('abort', abort); run.end(r) }
    const launch = async () => this.launch({ ...b, signal }, args, relay, run)
    void launch().then(finish, error => finish({
      ...run.identity(), backend: run.backend ?? 'dsh-route', health: signal.aborted ? 'work-stopped' : 'failed',
      stdout: '', stderr: String(error), triedTargets: [run.key.specialistId],
    }))
    return run
  }
  of(id: string, gen: number) { return [...this.runs].filter(r => matches(r.key, id, gen)) }
  find(id: string, gen: number, handle: string) { return this.of(id, gen).find(r => r.aliases.has(handle)) }
  ordinaryLive(id: string, gen: number) { return this.of(id, gen).filter(r => r.state() !== 'ended').length }
  hasUndelivered(id: string, gen: number) { return this.items.some(i => matches(i, id, gen) && !i.owner) }
  hasPendingDelivery(id: string, gen: number) { return this.items.some(i => matches(i, id, gen) && i.owner) }
  broadcast(origin: Running) { for (const r of this.runs) if (r !== origin) r.poll() }
  publish(run: Running, event: DeliveryEvent) {
    this.items.push({ ...run.key, run, event })
    run.poll()
    this.notify()
    this.wake(run.key)
  }
  private remove(item: Item) {
    const index = this.items.indexOf(item)
    if (index !== -1) this.items.splice(index, 1)
    if (item.run?.state() === 'ended' && !this.items.some(i => i.run === item.run)) this.runs.delete(item.run)
  }
  invalidate(id: string, gen: number, predicate: (event: DeliveryEvent) => boolean) {
    for (const i of [...this.items]) if (matches(i, id, gen) && predicate(i.event)) this.remove(i)
  }
  clear(id: string, gen: number) {
    this.invalidate(id, gen, () => true)
    for (const [key, s] of this.replies) if (matches(s, id, gen)) this.replies.delete(key)
  }
  expire(run: Running, waitId: string) {
    for (const i of [...this.items]) if (i.run === run && i.event.kind === 'parked' && i.event.waits[0].waitId === waitId) {
      if (i.owner) i.stale = true
      else this.remove(i)
    }
  }
  settleTool(event: AttachResult | DeliveryEvent, committed: boolean) {
    const i = this.items.find(i => i.event === event && i.owner === 'attached')
    if (!i) return
    if (i.batch) return committed ? this.commitDelivery(i.batch) : this.rollbackDelivery(i.batch)
    if (committed || i.stale) this.remove(i)
    else i.owner = undefined
    this.notify()
    this.wake(i)
  }
  enqueueReply(reply: OwnerReply) {
    const key = JSON.stringify([reply.id, reply.expectedGeneration, reply.askId])
    if (this.replies.has(key)) return
    const scope = { workId: reply.id, generation: reply.expectedGeneration }
    this.replies.set(key, scope)
    this.items.push({ ...scope, event: { kind: 'owner-reply', reply } })
    this.notify()
    this.wake(scope)
  }
  beginDelivery(id: string, gen: number, build: Parameters<LiveRuns['beginDelivery']>[2]) {
    if (this.items.some(i => matches(i, id, gen) && i.batch)) return
    const items = this.items.filter(i => matches(i, id, gen) && !i.owner)
    if (!items.length) return
    const token = randomUUID()
    for (const i of items) { i.batch = token; i.owner = 'delivering' }
    try {
      const events = items.map(i => i.event)
      const batch = { token, events, msg: build(events, token) }
      return batch
    } catch (error) { this.rollbackDelivery(token); throw error }
  }
  private settle(token: string, rollback: boolean) {
    const items = this.items.filter(i => i.batch === token)
    for (const i of items) {
      if (rollback && !i.stale) { i.batch = undefined; i.owner = undefined }
      else this.remove(i)
    }
    this.notify()
    if (items.length) this.wake(items[0])
    return items[0]
  }
  commitDelivery(token: string) { this.settle(token, false) }
  rollbackDelivery(token: string) { this.settle(token, true) }
  failDelivery(token: string, reason: string) {
    const item = this.settle(token, false)
    if (item) this.failed?.(item, reason)
  }
}
