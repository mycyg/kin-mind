import { randomUUID } from 'node:crypto'
import type { Orchestrator, PrivateInput, SpecialistCallResult, WorkMasterBinding } from './orchestrator.js'
import type { createOutputStore } from './outputs.js'
import type { RoomBatchEntry } from './room.js'

type Seat = { specialistId: string; seatIndex: number; runId: string; status: RoomBatchEntry['seatOutcome']
  reason?: string; text?: string; resultRef?: string; sourceIds: string[] }

/** The room rename is the only publication point. Even a timeout waits for every process to exit. */
export class BlindRound {
  readonly batchId = 'batch_' + randomUUID()
  private revealEligible = true
  private timedOut = false
  private completed = 0
  private stop = new AbortController()
  private exit?: Promise<unknown>
  constructor(private b: WorkMasterBinding, private seats: string[], private outputs: ReturnType<typeof createOutputStore>) {
    if (!seats.length || new Set(seats).size !== seats.length) throw Error('invalid-seats')
  }
  status() { return { total: this.seats.length, completed: this.completed } }
  async abortRound() {
    this.revealEligible = false
    this.stop.abort(Error('blind-cancelled'))
    await this.exit
  }
  run(orchestrator: Pick<Orchestrator, 'runPrivate'>, input: Omit<PrivateInput, 'specialistId'>, timeoutMs: number, sealed = false) {
    const { workId, generation, room } = this.b
    const { batchId } = this
    const assertValid = () => {
      if (!this.revealEligible || input.signal.aborted || !input.isCurrent()) throw Error('blind-cancelled')
    }
    assertValid()
    const cancel = () => { void this.abortRound() }
    input.signal.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(() => {
      this.timedOut = true
      this.stop.abort(Error('blind-timeout'))
    }, Math.max(0, timeoutMs))
    const signal = AbortSignal.any([input.signal, this.stop.signal])
    const collect = async (specialistId: string, seatIndex: number): Promise<Seat> => {
      const sourceIds = input.materials.sourceIds
      let result: SpecialistCallResult | undefined
      try {
        result = await orchestrator.runPrivate({ kind: 'blind', batchId, seatIndex }, { ...input, specialistId, signal })
        signal.throwIfAborted()
        if (result.health !== 'completed' || !(result.resultRef || result.response?.trim()))
          throw Error(result.stderr || result.health)
        return { specialistId, seatIndex, sourceIds, runId: result.runId, status: 'ok',
          text: result.response, resultRef: result.resultRef }
      } catch (error) {
        const status = this.timedOut ? 'timeout' : signal.aborted ? 'aborted' : 'failed'
        return { specialistId, seatIndex, sourceIds, runId: result?.runId ?? 'run_' + randomUUID(), status,
          reason: status === 'failed' ? (error instanceof Error ? error.message : String(error)) : status }
      } finally { this.completed++ }
    }
    const exit = Promise.all(this.seats.map(collect))
    this.exit = exit
    return exit.then(seats => {
      assertValid()
      const rows = this.outputs.stageBatch({ workId, generation, batchId, seats }, sealed)
      const published = rows.length ? room.appendBatch(rows, assertValid, sealed) : []
      return { batchId, seats: seats.map(({ specialistId, seatIndex, runId, status, reason }) =>
        ({ specialistId, seatIndex, status, reason, ...(status === 'ok' && { runId, seatSeq: published[seatIndex].seq, summary: published[seatIndex].message }) })) }
    }).finally(() => { clearTimeout(timer); input.signal.removeEventListener('abort', cancel) })
  }
}
