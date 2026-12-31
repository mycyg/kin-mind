import { join } from 'node:path'
import { z } from 'zod'
import { backend, internalId } from './orchestrator-config.js'
import { readState, saveState } from './workspace.js'

const session = z.object({
  workId: internalId, generation: z.number().int().positive(), specialistId: internalId, backend,
  nativeSessionId: internalId.optional(), workspaceId: z.string(), worktreeRunId: internalId.optional(),
  runtimeHome: z.string().optional(), materialRevision: z.number().optional(),
  model: z.string(), binaryIdentity: z.string(), runId: internalId, sourceIds: z.array(z.string()),
  state: z.enum(['opening', 'running', 'waiting-input', 'waiting-permission', 'ready', 'unavailable', 'closed']),
  claude: z.object({ ledgerScopeId: internalId, ledgerRevision: z.number(), shadowSlotId: z.string(), runtimeId: z.string() }).optional(),
})
export type SpecialistSession = z.infer<typeof session>
export class SpecialistSessions {
  private path: string
  private rows: SpecialistSession[]
  constructor(data: string) {
    this.path = join(data, 'swarm-state', 'specialist-sessions.json')
    this.rows = readState(this.path, z.array(session), [])
  }
  forWork(workId: string, generation: number) {
    return this.rows.filter(r => r.workId === workId && r.generation === generation)
  }
  find(workId: string, generation: number, seat: string) {
    return this.rows.find(r => r.workId === workId && r.generation === generation && r.specialistId === seat)
  }
  owns(backend: string, id: string) {
    return this.rows.some(r => r.backend === backend && r.nativeSessionId === id && r.state !== 'closed')
  }
  put(value: SpecialistSession) {
    const next = session.parse(value)
    const prior = this.find(next.workId, next.generation, next.specialistId)
    const rows = this.rows.filter(r => r !== prior).concat(next)
    saveState(this.path, rows)
    this.rows = rows
  }
  purge(matches: (r: SpecialistSession) => boolean) {
    const rows = this.rows.filter(r => !matches(r))
    if (rows.length !== this.rows.length) saveState(this.path, rows)
    this.rows = rows
  }
}

export function actionFingerprint(s: SpecialistSession, attemptId: string, action: string, mode: string,
  seatRev: number, sourceRev: number, sources: string[]) {
  return JSON.stringify([s.workId, s.generation, s.specialistId, s.backend, s.model, s.binaryIdentity, s.runId,
    attemptId, s.nativeSessionId, s.workspaceId, s.worktreeRunId, action, mode, seatRev, sourceRev, [...sources].sort()])
}
