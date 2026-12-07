import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  buildSessionHeader,
  checkSessionLog,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionHeaderMeta } from '@deepseek-ai/dsh-session'
import {
  appendInheritedSeedMarker,
  ArraySessionData,
  SessionDataService,
} from '@deepseek-ai/dsh-session-data'
import type {
  ReadonlySessionData,
  SessionData,
  SessionDataCreateOptions,
  SessionDataReadOptions,
  SessionDataWriteOptions,
} from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'

/** Construct a detached in-memory Session for tests via public 0.2.3+ SessionData APIs. */
export function createTestSession(
  id: SessionId = SessionId(`test-${randomUUID()}`),
  seed?: readonly SessionEvent[],
  header?: SessionHeader,
  inheritedEventCount?: number,
): Session {
  const resolvedHeader = header ?? buildSessionHeader(id)
  const checked = checkSessionLog(
    id,
    resolvedHeader,
    seed === undefined ? undefined : structuredClone(seed),
    inheritedEventCount === undefined ? undefined : SessionLogOffset(inheritedEventCount),
    header === undefined ? 'snapshot' : 'detached',
  )
  return Session.fromData(new ArraySessionData(checked), { mode: 'create' })
}

/** Enter and announce an in-memory Session in `ctx.sessions` with automatic cleanup. */
export function enterTestSession(ctx: Context, id?: SessionId, meta?: SessionHeaderMeta): Session {
  const sessionId = id ?? SessionId(`test-${randomUUID()}`)
  const session = createTestSession(sessionId, undefined, meta === undefined ? undefined : buildSessionHeader(sessionId, meta))
  const sessions = ctx.get('sessions')
  if (sessions !== undefined) {
    const detach = sessions.enter(session)
    ctx.effect(() => detach)
    sessions.announce(session)
  }
  return session
}

/** Minimal non-durable SessionDataService for test fixtures that mount AgentLoop. */
export class TestMemorySessionData extends SessionDataService {
  protected override createData(header: SessionHeader, options: SessionDataCreateOptions): Promise<SessionData> {
    return Promise.resolve().then(() => {
      const log = checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot')
      if (options.parentSource !== undefined) appendInheritedSeedMarker(log)
      return new ArraySessionData(log)
    })
  }

  open(id: SessionId, options: SessionDataWriteOptions): Promise<SessionData>
  open(id: SessionId, options: SessionDataReadOptions): Promise<ReadonlySessionData>
  open(id: SessionId, _options: SessionDataWriteOptions | SessionDataReadOptions): Promise<ReadonlySessionData> {
    return Promise.reject(new Error(`Session not found: ${id}`))
  }
}
