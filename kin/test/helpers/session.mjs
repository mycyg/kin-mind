import { Context } from '@deepseek-ai/cordis'
import { SessionId, buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data'
import { Session, SessionStore } from '@deepseek-ai/dsh-session-store'

// Register DSH's state reducers once. Each detached session owns its own log and state.
const ctx = new Context()
await ctx.plugin(SessionDataService)
await ctx.plugin(SessionStore)

/** Construct a detached in-memory Session compatible with DSH 0.3.x tests and dev scripts. */
export function createTestSession(id, seed, metaOrHeader, inheritedEventCount) {
  const sid = typeof id === 'string' ? SessionId(id) : id
  const header = metaOrHeader && 'version' in metaOrHeader ? metaOrHeader : buildSessionHeader(sid, metaOrHeader)
  const log = checkSessionLog(sid, header, seed, inheritedEventCount, 'snapshot')
  return Session.fromData(new ArraySessionData(log, ctx.sessionData), { mode: 'create' })
}
