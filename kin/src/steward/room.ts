import { appendFileSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { isKinRef } from '../sensitive-refs.js'
import { internalId, type OrchestratorConfig } from './orchestrator-config.js'
import { readState, saveState } from './workspace.js'

const budgetState = z.strictObject({
  started: z.number().nonnegative(), events: z.array(internalId),
  studioRequests: z.array(z.string()).default([]), launches: z.record(internalId, z.boolean()),
})
type Limits = Pick<OrchestratorConfig, 'maxBackendLaunchesPerWork' | 'workTotalBudgetSec' | 'roomRelayLimit' | 'maxRelayDepth'>
/** One directory per Work, shared by all generations, launchers and relays. */
export class WorkBudget {
  private file: string
  constructor(readonly dir: string, readonly limits: Limits) {
    this.file = join(dir, 'budget.json')
    if (!lstatSync(this.file, { throwIfNoEntry: false })) this.reset([])
  }
  private reset(events: string[], studioRequests: string[] = []) {
    saveState(this.file, { started: Date.now(), events, studioRequests, launches: {} })
  }
  resetForStudio(requestId: string) {
    const { events, studioRequests } = this.state()
    if (!requestId.trim() || studioRequests.includes(requestId)) return false
    this.reset(events, [...studioRequests, requestId])
    return true
  }
  private state() {
    const state = readState(this.file, budgetState, null)
    if (!state) throw Error('budget-missing')
    return state
  }
  /** The verifier belongs to the host's event store, never to tool arguments. */
  resetForOwner(eventId: string, verify: (id: string) => { owner: boolean; eventId: string; boundEventId: string } | undefined) {
    internalId.parse(eventId)
    const event = verify(eventId)
    const state = this.state()
    if (!event?.owner || event.eventId !== eventId || event.boundEventId !== eventId || state.events.includes(eventId)) return false
    this.reset([...state.events, eventId], state.studioRequests)
    return true
  }
  get deadline() { return this.state().started + this.limits.workTotalBudgetSec * 1000 }
  checkTime() { if (Date.now() >= this.deadline) throw Error('work-budget-expired') }
  signal(parent: AbortSignal) {
    const remaining = this.deadline - Date.now()
    if (remaining <= 0) return AbortSignal.abort(Error('budget-exhausted'))
    return AbortSignal.any([parent, AbortSignal.timeout(remaining)])
  }
  reserve(depth = 0) {
    const state = this.state()
    this.checkTime()
    const used = Object.values(state.launches)
    if (used.length >= this.limits.maxBackendLaunchesPerWork) throw Error('launch-limit')
    if (depth > this.limits.maxRelayDepth || (depth && used.filter(Boolean).length >= this.limits.roomRelayLimit))
      throw Error('relay-limit')
    const id = randomUUID()
    state.launches[id] = depth > 0
    saveState(this.file, state)
    return id
  }
  /** Only a capacity rejection before activation is refundable. */
  activationRejected(id: string, code: string) {
    if (code !== 'ACTIVATION_LIMIT_REACHED') return
    const state = this.state()
    delete state.launches[id]
    saveState(this.file, state)
  }
}

const eventSchema = z.strictObject({
  timestamp: z.string().optional(), seq: z.number().int().positive(), generation: z.number().int().positive(),
  runId: internalId, specialistId: internalId, source_seq: z.number().int().positive().optional(),
  target: internalId.optional(), artifact_ids: z.array(internalId), message: z.string(),
  approval: z.strictObject({
    reviewer: z.enum(['kin-approver', 'human']), decision: z.enum(['allow', 'deny', 'escalate']),
    action: z.string().optional(),
    targetSpecialistId: internalId.optional(), reason: z.string().optional(),
  }).optional(),
  chain: z.array(internalId), kind: z.enum(['speech', 'relay', 'status']),
})
export type RoomEvent = z.infer<typeof eventSchema>
export type WorkRoomEvent = RoomEvent
export interface Participant {
  runId: string
  specialistId: string
  generation: number
  purpose: 'gate-audit' | 'ordinary'
}
export interface Relay {
  source_seq: number
  message: string
  artifact_ids?: string[]
}
export class WorkRoom {
  private file: string
  constructor(readonly budget: WorkBudget, private generation: () => number,
    private artifactGeneration: (id: string) => number | undefined, private sensitive = false) {
    mkdirSync(budget.dir, { recursive: true })
    this.file = join(budget.dir, 'room.jsonl')
  }
  watch(after = 0): RoomEvent[] {
    if (!lstatSync(this.file, { throwIfNoEntry: false })) return []
    const lines = readFileSync(this.file, 'utf8').split('\n')
    if (lines.pop() !== '') throw Error('room-corrupt')
    return lines.map((line, i) => {
      const e = eventSchema.parse(JSON.parse(line))
      if (e.seq !== i + 1 || (e.source_seq && e.source_seq >= e.seq)) throw Error('room-corrupt')
      return e
    }).slice(after)
  }
  private check(actor: Participant, message: string, ids: string[]) {
    if (actor.generation !== this.generation() || actor.purpose === 'gate-audit') throw Error('room-unavailable')
    if (ids.some(id => this.artifactGeneration(id) !== actor.generation)) throw Error('stale-artifact')
    if (this.sensitive && !isKinRef(message)) throw Error('reference-required')
  }
  private append(event: RoomEvent) {
    const value = eventSchema.parse({ ...event, timestamp: new Date().toISOString() })
    appendFileSync(this.file, JSON.stringify(value) + '\n', { mode: 0o600, flush: true })
    return value
  }
  speak(actor: Participant, message: string, artifact_ids: string[] = [], kind: 'speech' | 'status' = 'speech',
    approval?: RoomEvent['approval']) {
    this.check(actor, message, artifact_ids)
    const history = this.watch()
    const parent = history.findLast(e => e.runId === actor.runId && e.generation === actor.generation && e.kind === 'relay')
    if (parent && parent.target !== actor.specialistId) throw Error('invalid-participant')
    return this.append({ seq: history.length + 1, runId: actor.runId, specialistId: actor.specialistId,
      generation: actor.generation, source_seq: parent?.seq, chain: parent?.chain ?? [actor.specialistId], kind, message, artifact_ids, ...(approval && { approval }) })
  }
  /** Resolve participants from host run handles. The relay event belongs to the receiving run. */
  async relay<T>(from: Participant, to: Participant, args: Relay, releaseAll: () => Promise<void>,
    dispatch: (event: RoomEvent, reservation: string) => Promise<T>) {
    const input = z.strictObject({ source_seq: z.number().int().positive(), message: z.string(),
      artifact_ids: z.array(internalId).default([]) }).parse(args)
    const validate = () => {
      this.check(from, input.message, input.artifact_ids)
      this.check(to, input.message, input.artifact_ids)
      const history = this.watch()
      const parent = history[input.source_seq - 1]
      if (!parent || parent.kind !== 'speech' || parent.runId !== from.runId ||
        parent.specialistId !== from.specialistId || parent.generation !== from.generation) throw Error('invalid-source')
      if (parent.chain.includes(to.specialistId) || history.some(e => e.runId === to.runId)) throw Error('relay-cycle')
      return { history, parent }
    }
    validate()
    await releaseAll()
    const { history, parent } = validate()
    const reservation = this.budget.reserve(parent.chain.length)
    const event = this.append({ ...input, seq: history.length + 1, generation: from.generation,
      kind: 'relay', runId: to.runId, specialistId: from.specialistId, target: to.specialistId,
      chain: [...parent.chain, to.specialistId] })
    return dispatch(event, reservation)
  }
}
