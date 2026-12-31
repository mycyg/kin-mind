import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SpecialistArgs, SpecialistCallResult, WorkMasterBinding } from './orchestrator.js'
import type { ApprovalMode, Backend } from './orchestrator-config.js'

export type QuotaSource = 'live-probe' | 'stream-passive' | 'local-session' | 'rate-limit-fallback'
export type QuotaWindowKind = '5h' | 'weekly' | 'other'
export type SpecialistQuotaState = 'available' | 'low' | 'limited' | 'unknown' | 'not-applicable'
export interface QuotaWindow {
  window: QuotaWindowKind
  windowMinutes?: number
  remainingPercent?: number
  resetAt?: string
  observedAt: string
  source: QuotaSource
  stale: boolean
}
export interface SpecialistQuota {
  specialistId: string
  backend: Backend
  state: SpecialistQuotaState
  group?: string
  windows: QuotaWindow[]
  remainingPercent?: number
  observedAt?: string
  stale: boolean
  limitedUntil?: string
  limitReason?: 'rate-limit' | 'quota-exhausted'
}
export interface QuotaResponse {
  configVersion: number
  refreshing: boolean
  quotas: SpecialistQuota[]
}

export type ActivityState = RunState | 'waiting-slot' | 'waiting-workspace' | 'waiting-permission' | 'waiting-input' | 'quiet' | 'stalled'
export type RunState = 'preflight' | 'queued' | 'starting' | 'running' | 'parked' | 'ending' | 'ended'
export type AskPayload = { idempotencyKey: string; waitId?: string } & (
  | { kind: 'ask_kin'; question: string; files?: string[]; wechat?: string[]; to?: never }
  | { kind: 'peer_ask'; question: string; to: string }
)
export type StepPayload = { idempotencyKey: string; text: string }
export type OutputPayload = { runId: string; offset?: number }
export type PeerMode = 'off' | 'via-kin'
export type SeatMode = 'yolo' | 'auto' | 'kin' | 'ask'
export const seatMode = { yolo: 'yolo', auto: 'auto', kin: 'kin-approve', ask: 'human-approve' } as const satisfies Record<SeatMode, ApprovalMode>
export interface SeatState { specialistId: string; mode: ApprovalMode; seatRev: number }
export type OpenWait = { waitId: string; requestId: string; askedAt: number; deadline: number } & (
  | { kind: 'needs'; questions: string[]; files: string[]; wechat: string[] }
  | { kind: 'peer'; to: string; question: string }
  | { kind: 'permission'; approvalId: string; attemptId: string; specialistId: string; runId: string
      workId: string; generation: number; nativeSessionId: string; actionFingerprint: string; action: string
      targetScope: string; plain: string; means: string; canAlwaysAllow: false; resumeKind: 'native-resume' }
)
export interface RunIdentity { runId: string; specialistId: string }
export type RunEvent =
  | (RunIdentity & { kind: 'parked'; waits: [OpenWait, ...OpenWait[]]; needLoops: number })
  | (RunIdentity & { kind: 'queued'; phase: 'waiting-slot' | 'waiting-workspace' | 'running-detached'
      blockedBy: string[]; parkedElsewhere: number })
  | { kind: 'completed'; result: SpecialistCallResult }
export type AttachResult = RunEvent
  | (RunIdentity & { kind: 'in-flight'; owner: 'attached' | 'delivering' })
  | (RunIdentity & { kind: 'answered'; waitId: string; remainingWaitIds: string[] })
export type OwnerQuestion = { choices?: string[]; askId: string; question: string; specialistId?: string; proposedMode?: ApprovalMode }
export type OwnerReply = { seat?: { specialistId: string; mode: ApprovalMode; configVersion?: number; expectedConfigVersion?: number; expectedSeatRev?: number }; id: string; expectedGeneration: number; askId: string; requestId: string; text: string }
export type DeliveryEvent = RunEvent | { kind: 'owner-reply'; reply: OwnerReply }
export type PrivateDispatch = { kind: 'blind'; batchId: string; seatIndex: number } | { kind: 'opinion'; requestId: string }
export type OpinionSelection = { sessionId: string; seq: number; messageId: string } & (
  | { kind: 'assistant'; blockIndex: number }
  | { kind: 'kin-said' }
)
export type AnswerOutcome = 'delivered' | 'duplicate' | 'expired' | 'not-answerable' | 'unknown'
export interface ParkControl { setParked(parked: boolean): void }
export interface LockControl { park(runId: string): void; unpark(): void }
export interface DeliverySource {
  readonly kind: 'kin-work-delivery'
  readonly workId: string
  readonly generation: number
  readonly batchId: string
}
export interface OpinionSource {
  readonly kind: 'second-opinion-followup'
  readonly requestId: string
  readonly messageId: string
}
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap { 'kin-work-delivery': DeliverySource; 'second-opinion-followup': OpinionSource }
}
export type DeliveryMessage = UserMessage & { readonly source: DeliverySource }
export interface DeliveryBatch {
  readonly token: string
  readonly msg: DeliveryMessage
  readonly events: readonly DeliveryEvent[]
}
export interface PendingDelivery {
  readonly token: string
  readonly msg: DeliveryMessage
  readonly itemIds: readonly string[]
}
export interface LiveRun {
  readonly handle: string
  readonly key: RunIdentity & { workId: string; generation: number }
  readonly completion: Promise<SpecialistCallResult>
  state(): RunState
  openWaits(): OpenWait[]
  nextEvent(tool: AbortSignal): Promise<AttachResult>
  answer(waitId: string, text: string, by: 'kin' | 'host'): AnswerOutcome
  cancel(reason: unknown): void
}
export interface LiveRuns {
  awaitAny(id: string, generation: number, batchId: string | undefined, signal: AbortSignal): Promise<DeliveryEvent | undefined>
  steer(id: string, generation: number): void
  start(raw: WorkMasterBinding, args: SpecialistArgs,
    relay?: { runId: string; reservation: string; chainDepth: number }): LiveRun
  find(id: string, gen: number, handleOrRunId: string): LiveRun | undefined
  of(id: string, gen: number): LiveRun[]
  ordinaryLive(id: string, gen: number): number
  hasUndelivered(id: string, gen: number): boolean
  hasPendingDelivery(id: string, gen: number): boolean
  enqueueReply(reply: OwnerReply): void
  beginDelivery(id: string, gen: number,
    build: (events: readonly DeliveryEvent[], batchId: string) => DeliveryMessage): DeliveryBatch | undefined
  commitDelivery(token: string): void
  rollbackDelivery(token: string): void
  failDelivery(token: string, reason: string): void
}
