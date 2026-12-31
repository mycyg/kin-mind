/* What a new task is made of, and what has to be there before it can begin. */
import { useRef, useState } from 'react'
import type { ApprovalMode, WorkLaunch } from '../../lg-fetch.js'

/** Things one may give along; each has a line of its own once it is asked for. */
export type Extra = 'title' | 'wechat' | 'files'
export type Round = 'apart' | 'together'

export interface Plan {
  readonly task: string
  readonly title: string
  readonly wechat: string
  readonly files: readonly string[]
  /** '' is the temporary place. */
  readonly folder: string
  readonly git: boolean
  readonly copy: boolean
  /** Those who are lit. Undefined: nobody, so Kin picks. */
  readonly crew?: readonly string[] | undefined
  /** Undefined: as Kin thinks best. */
  readonly round?: Round | undefined
  /** Undefined: everybody by their own rule. */
  readonly tier?: ApprovalMode | undefined
  readonly extras: readonly Extra[]
}

const EMPTY: Plan = { task: '', title: '', wechat: '', files: [], folder: '', git: false, copy: true, extras: [] }
export const MOST_FILES = 16

/** Lives above the composer, so that what is half written is still there when one comes back. */
export function useLaunchDraft() {
  return { form: useState(EMPTY), attempt: useRef<{ payload: string; requestId: string } | undefined>(undefined),
    busy: useState(false), error: useState('') }
}
export type LaunchDraft = ReturnType<typeof useLaunchDraft>
export const emptyPlan = EMPTY

export function payloadOf(plan: Plan, { guarded, canCopy, lit, expectedConfigVersion }: {
  guarded: boolean; canCopy: boolean; lit: readonly string[]; expectedConfigVersion: number
}): WorkLaunch {
  const chosen = !guarded && lit.length > 0
  return {
    task: plan.task.trim(), label: plan.title.trim() || undefined,
    ...(plan.folder ? { folder: plan.folder } : { scratch: true as const }),
    ...(chosen ? { allowedSpecialists: [...lit] } : {}),
    ...(!guarded && plan.tier ? chosen
      ? { seatModes: Object.fromEntries(lit.map(id => [id, plan.tier!])) }
      : { defaultSeatMode: plan.tier } : {}),
    round: !guarded && plan.round === 'apart' ? 'apart' : 'together',
    expectedConfigVersion,
    enableWorktrees: canCopy && plan.copy,
    wechatQuery: plan.wechat.trim() || undefined,
    seedFiles: plan.files.length ? [...plan.files] : undefined,
  }
}
