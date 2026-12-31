/* Who the helpers are, what is left of their allowance, and how to read what has no route of its own. */
import { useContext, useEffect, useState } from 'react'
import { BeadFace, Face } from '../../../art/index.js'
import { OnShow } from '../../../ui/useEscape.js'
import { helperName, leftOf, sayError } from '../../../words.js'
import { getOrchestratorConfig, getOrchestratorQuota, getOrchestratorStatus } from '../../lg-fetch.js'
import type { LgOrchestratorConfig, SpecialistQuota } from '../../lg-fetch.js'

export type Profile = Pick<LgOrchestratorConfig['specialists'][number],
  'id' | 'displayName' | 'enabled' | 'model' | 'backend' | 'approvalMode' | 'reasoningEffort'>

const KIN = new Set(['kin', 'master', 'kin-approver'])

export function nameOf(id: string, profiles: readonly Profile[]): string {
  return helperName(id, profiles)
}

export function Who({ id, profiles, quotas, live, size }: {
  id: string; profiles: readonly Profile[]; quotas?: ReadonlyMap<string, SpecialistQuota>; live?: boolean; size?: number
}) {
  if (KIN.has(id)) return <BeadFace busy={live} size={size} />
  const left = leftOf(quotas?.get(id))
  // somebody whose name has not been told has a glass without a letter
  return <Face id={id} name={id.startsWith('somebody') ? ' ' : nameOf(id, profiles)} left={left === null ? null : left * 100} busy={live} size={size} />
}

/** For typed fetchers without a useApi route. A slow answer never replaces a newer one, and while the page is not on show it asks for nothing. */
export function useRead<T>(load: () => Promise<T>, key: string | undefined, interval?: number) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const isHere = useContext(OnShow)
  useEffect(() => {
    if (key === undefined) { setData(undefined); setError(''); return }
    if (!isHere) return
    let active = true, reading = false
    const read = async () => {
      if (reading) return
      reading = true
      try {
        const value = await load()
        if (active) { setData(value); setError('') }
      } catch (e) { if (active) setError(sayError(e, 'read')) }
      finally { reading = false }
    }
    void read()
    const timer = interval && setInterval(() => { if (!document.hidden) void read() }, interval)
    return () => { active = false; if (timer) clearInterval(timer) }
  }, [key, interval, revision, isHere])
  return { data, error, reload: () => setRevision(v => v + 1) }
}

export function useOrchestration() {
  const config = useRead(getOrchestratorConfig, 'config', 30_000)
  const status = useRead(getOrchestratorStatus, 'status', 12_000)
  const show = config.data?.swarmEnabled && config.data.showSpecialistQuota !== false
  const quota = useRead(getOrchestratorQuota, show ? 'quota' : undefined, 60_000)
  const quotas = new Map((show ? quota.data?.quotas : undefined)?.map(q => [q.specialistId, q]))
  return { config: config.data, status: status.data, quotas, profiles: config.data?.specialists ?? status.data?.specialists ?? [],
    error: config.error || status.error || quota.error, reload: () => { config.reload(); status.reload(); quota.reload() } }
}
export type Orchestration = ReturnType<typeof useOrchestration>
