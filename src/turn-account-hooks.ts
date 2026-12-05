import type { Context } from '@deepseek-ai/cordis'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { CopilotAccountLease } from './copilot-accounts-types.ts'
import type { SessionAccountsHost } from './session-accounts-host.ts'
import { GITHUB_COPILOT_PREVIEW_PROVIDER_ID, GITHUB_COPILOT_PROVIDER_ID } from './copilot-identity.ts'

/** Bind turn-scoped account leases and native stream evidence to the public Agent/LLM lifecycle. */
export function installTurnAccountHooks(ctx: Context, sessionAccounts: SessionAccountsHost): void {
  const accountTurns = new Map<string, CopilotAccountLease>()
  const nativePreSteps = new WeakMap<AbortSignal, { session: object; turn: number }>()
  ctx.on('credentials/record-updated', key => sessionAccounts.credentialChanged(key))
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    accountTurns.get(session.id)?.release()
    accountTurns.delete(session.id)
    sessionAccounts.end(session, event.data.turn)
  })
  ctx.on('agent/disposed', ({ agent }) => {
    accountTurns.get(agent.session.id)?.release()
    accountTurns.delete(agent.session.id)
    sessionAccounts.remove(agent.session)
  })
  // Retain the fence across Auto assessment, preparation, retries and tools
  // until the public turn boundary. No Session or selection writes are needed.
  const acquireAccount = (signal?: AbortSignal) => {
    const binding = sessionAccounts.requestBinding(signal)
    return ctx.get('githubCopilotAccounts')?.host.acquire(signal, true, binding.accountId)
  }
  ctx.on('agent/pre-step', async (payload, next) => {
    nativePreSteps.delete(payload.signal)
    if (Object.hasOwn(payload, 'modelSelection')) {
      const selection: unknown = Reflect.get(payload, 'modelSelection')
      if (typeof selection !== 'object' || selection === null) {
        throw new Error('COPILOT_PRE_STEP_MODEL_SELECTION_INVALID')
      }
      const provider: unknown = Reflect.get(selection, 'provider')
      const model: unknown = Reflect.get(selection, 'model')
      if (typeof provider !== 'string' || provider.length === 0 || typeof model !== 'string' || model.length === 0) {
        throw new Error('COPILOT_PRE_STEP_MODEL_SELECTION_INVALID')
      }
      if (provider === GITHUB_COPILOT_PREVIEW_PROVIDER_ID) {
        sessionAccounts.admit(payload.agent, payload.turn, payload.signal)
      } else if (provider === GITHUB_COPILOT_PROVIDER_ID) {
        nativePreSteps.set(payload.signal, { session: payload.agent.session, turn: payload.turn })
        if (!accountTurns.has(payload.agent.session.id)) {
          const lease = ctx.get('githubCopilotAccounts')?.host.acquire(payload.signal, false)
          if (lease) accountTurns.set(payload.agent.session.id, lease)
        }
      }
    }
    return next()
  }, { prepend: true })
  ctx.on('agent/request', async ({ agent, turn, signal }, next) => {
    const projections: unknown = ctx.get('sessionProjections')
    const state: unknown = typeof projections === 'object' && projections !== null && 'stateOf' in projections
      && typeof projections.stateOf === 'function'
      ? Reflect.apply(projections.stateOf, projections, [agent.session, 'modelSelection']) : undefined
    const pending: unknown = typeof state === 'object' && state !== null && 'pending' in state ? state.pending : undefined
    const pendingProvider = typeof pending === 'object' && pending !== null && 'provider' in pending ? pending.provider : undefined
    const nativePreStep = nativePreSteps.get(signal)
    const selectedProvider = nativePreStep?.session === agent.session && nativePreStep.turn === turn
      ? GITHUB_COPILOT_PROVIDER_ID : pendingProvider ?? agent.session.requestHeader()?.config.provider
    const managedRequest = selectedProvider === GITHUB_COPILOT_PREVIEW_PROVIDER_ID
      || sessionAccounts.turns.current(agent.session) !== undefined
    const nativeRequest = selectedProvider === GITHUB_COPILOT_PROVIDER_ID
    if (!managedRequest && !nativeRequest) return next()
    if (nativeRequest && accountTurns.has(agent.session.id)) {
      const binding = accountTurns.get(agent.session.id)?.binding
      binding?.assertCurrent()
      const result = await next()
      if (binding && result.provider === GITHUB_COPILOT_PROVIDER_ID && !signal.aborted) {
        sessionAccounts.admitNative(agent, turn, signal, binding.accountId, result.model)
      }
      return result
    }
    if (managedRequest) sessionAccounts.admit(agent, turn, signal)
    const lease = managedRequest ? acquireAccount(signal)
      : ctx.get('githubCopilotAccounts')?.host.acquire(signal, false)
    let retained = false
    try {
      const result = await next()
      lease?.binding.assertCurrent()
      if (nativeRequest && lease && result.provider === GITHUB_COPILOT_PROVIDER_ID && !signal.aborted) {
        sessionAccounts.admitNative(agent, turn, signal, lease.binding.accountId, result.model)
      }
      if (lease && (result.provider === GITHUB_COPILOT_PREVIEW_PROVIDER_ID
        || result.provider === GITHUB_COPILOT_PROVIDER_ID) && !signal.aborted) {
        accountTurns.get(agent.session.id)?.release()
        accountTurns.set(agent.session.id, lease)
        retained = true
      }
      return result
    } finally { if (!retained) lease?.release() }
  }, { prepend: true })
  ctx.on('llm/stream', (options, next) => {
    const stream = next()
    const { signal, sessionId } = options
    if (options.provider !== GITHUB_COPILOT_PROVIDER_ID || signal === undefined || sessionId === undefined
      || options.purpose !== undefined || !isAgentLoopRequest(options)) return stream
    return (async function* () {
      let recorded = false
      for await (const chunk of stream) {
        if (!recorded) {
          recorded = true
          sessionAccounts.recordNativeRequest(signal, sessionId, options.model)
        }
        yield chunk
      }
    })()
  }, { prepend: true })
  ctx.effect(() => () => {
    for (const lease of accountTurns.values()) lease.release()
    accountTurns.clear()
    sessionAccounts.dispose()
  })
}
