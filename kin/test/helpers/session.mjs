import { SessionId, buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'

const dummyService = {
  getState: () => undefined,
  getStates: () => ({}),
}

/** Construct a detached in-memory Session compatible with DSH 0.3.x tests and dev scripts. */
export function createTestSession(id, seed, metaOrHeader, inheritedEventCount) {
  const sid = typeof id === 'string' ? SessionId(id) : id
  const header = metaOrHeader && 'version' in metaOrHeader ? metaOrHeader : buildSessionHeader(sid, metaOrHeader)
  const log = checkSessionLog(sid, header, seed, inheritedEventCount, 'snapshot')
  return Session.fromData(new ArraySessionData(log, dummyService), { mode: 'create' })
}
