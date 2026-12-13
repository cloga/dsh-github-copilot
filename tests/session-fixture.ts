import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import {
  buildSessionHeader,
  checkSessionLog,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type { EpochHeader, RequestContext, SessionEvent, SessionHeader, SessionHeaderMeta, SessionSeedEventState } from '@deepseek-ai/dsh-session'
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
  SessionStoredStateRows,
} from '@deepseek-ai/dsh-session-data'
import { canonicalHeader, Session } from '@deepseek-ai/dsh-session-store'

let standaloneSessionData: TestMemorySessionData | undefined

function fallbackSessionData(): TestMemorySessionData {
  return standaloneSessionData ??= new TestMemorySessionData(new Context())
}

/** Construct a detached in-memory Session for tests via public 0.3.0+ SessionData APIs. */
export function createTestSession(
  id: SessionId = SessionId(`test-${randomUUID()}`),
  seed?: readonly SessionEvent[],
  header?: SessionHeader,
  inheritedEventCount?: number,
  sessionData?: SessionDataService,
): Session {
  const resolvedHeader = header ?? buildSessionHeader(id)
  const checked = checkSessionLog(
    id,
    resolvedHeader,
    seed === undefined ? undefined : structuredClone(seed),
    inheritedEventCount === undefined ? undefined : SessionLogOffset(inheritedEventCount),
    header === undefined ? 'snapshot' : 'detached',
  )
  return Session.fromData(new ArraySessionData(checked, sessionData ?? fallbackSessionData()), { mode: 'create' })
}

/** Enter and announce an in-memory Session in `ctx.sessions` with automatic cleanup. */
export function enterTestSession(ctx: Context, id?: SessionId, meta?: SessionHeaderMeta): Session {
  const sessionId = id ?? SessionId(`test-${randomUUID()}`)
  const session = createTestSession(
    sessionId,
    undefined,
    meta === undefined ? undefined : buildSessionHeader(sessionId, meta),
    undefined,
    ctx.get('sessionData'),
  )
  const sessions = ctx.get('sessions')
  if (sessions !== undefined) {
    const detach = sessions.enter(session)
    ctx.effect(() => detach)
    sessions.announce(session)
  }
  return session
}

/** Minimal non-durable SessionDataService for test fixtures that mount SessionProjectionRegistry / AgentLoop. */
export class TestMemorySessionData extends SessionDataService {
  constructor(ctx: Context) {
    super(ctx)
    void this.register<'requestHeader', EpochHeader | null>({
      key: 'requestHeader',
      init: () => null,
      apply: (state, event) => event.type === 'request/header' ? canonicalHeader(event.data.header) : state,
    })
    void this.register<'requestContext', RequestContext | null>({
      key: 'requestContext',
      init: () => null,
      apply: (state, event) => event.type === 'request/context' ? { ...event.data } : state,
    })
  }

  protected override createData(header: SessionHeader, options: SessionDataCreateOptions): Promise<SessionData> {
    return Promise.resolve().then(() => {
      const log = checkSessionLog(header.id, header, options.seed, options.inheritedEventCount, 'snapshot')
      if (options.parentSource !== undefined) appendInheritedSeedMarker(log)
      return new ArraySessionData(log, this)
    })
  }

  replayDecodedLog(
    log: {
      readonly header: SessionHeader
      readonly events: readonly SessionEvent[]
      readonly inheritedEventCount: SessionLogOffset
      readonly eventState: SessionSeedEventState
    },
    options?: { readonly checkpoint?: SessionStoredStateRows },
  ): SessionData {
    this.assertLive(log.header.id)
    const data = new ArraySessionData(
      checkSessionLog(log.header.id, log.header, log.events, log.inheritedEventCount, log.eventState),
      this,
    )
    if (options?.checkpoint !== undefined) this.states.restoreFromCheckpoint(data, options.checkpoint)
    return data
  }

  open(id: SessionId, options: SessionDataWriteOptions): Promise<SessionData>
  open(id: SessionId, options: SessionDataReadOptions): Promise<ReadonlySessionData>
  open(id: SessionId, _options: SessionDataWriteOptions | SessionDataReadOptions): Promise<ReadonlySessionData> {
    return Promise.reject(new Error(`Session not found: ${id}`))
  }
}
