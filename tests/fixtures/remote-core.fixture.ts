/** Actual tagged Core gateways with in-process transport; no live profile or network. */
import { Context } from '@deepseek-ai/cordis'
import * as Gateway from '@deepseek-ai/dsh-api-gateway/client'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { TurnSelectionController } from '../../src/turn-selection-host.ts'
import { TurnSelectionStore } from '../../src/turn-selection.ts'
import { allocateAutoModel } from '../../src/auto-allocation.ts'
import { it, expect, vi } from 'vitest'
import remote from '../../src/remote.ts'
import selectionRemote from '../../src/turn-selection-remote.ts'
import recoveryRemote from '../../src/replay-recovery-remote.ts'
import { ReplayRecoveryController } from '../../src/replay-recovery-host.ts'
import { ReplayRecoveryStore } from '../../src/replay-recovery.ts'
import { name, version } from '#package.json' with { type: 'json' }
import sessionAccountRemote from '../../src/session-accounts-remote.ts'
import { SessionAccountController } from '../../src/session-accounts-controller.ts'
import { SessionAccountsHost } from '../../src/session-accounts-host.ts'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { enterTestSession, TestMemorySessionData } from '../session-fixture.ts'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { CopilotAccountsHost } from '../../src/copilot-accounts-host.ts'
import continuationRemote from '../../src/session-continuation-remote.ts'
import { installSessionContinuation } from '../../src/session-continuation-host.ts'
import { GitHubCopilotAuthorizationController } from '../../src/authorization-controller.ts'
import { NativeCopilotSearchController } from '../../src/native-copilot-search.ts'
import { fixtureFetchHandler, fixturePeer } from './gateway-peer.ts'

it.each(['source', 'strict'] as const)('binds native search models through actual Client and %s Host gateways', async mode => {
  const host = new Context(), client = new Context()
  try {
    const registry = new TypertRegistry(host)
    if (mode === 'strict') registry.register({ package: remote.package, face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations: remote.descriptors })
    const connection = new HostConnectionService(host, [], {})
    new TypertGatewayService(host, { websocketHeartbeatIntervalMs: 30000 })
    const handler = fixtureFetchHandler(host, connection)
    let rpcId = 0
    client.provide('typert', { remotes: { register: () => () => {} }, contexts: { getClient: () => undefined } })
    client.provide('connection', { rpc: { call: async (_path: string, method: string, payload: unknown) => {
      const response = await handler.fetch(new Request(`http://fixture.invalid/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: `native-search-${++rpcId}`, method, payload }),
      }))
      return (await response.json()).result
    }, open: vi.fn() }, registerGenerationSource: () => () => {}, start: () => ({ stop: () => {} }),
    generation: { getSnapshot: () => undefined } })
    Gateway.apply(client)
    await client.remote.$mount(remote)
    const models = vi.fn(async () => ({ models: [{ id: 'synthetic-responses-model' }] }))
    new NativeCopilotSearchController(host, { models })
    await expect(client.remote.githubCopilotNativeSearch.models()).resolves.toEqual({
      ok: true, value: { models: [{ id: 'synthetic-responses-model' }] },
    })
    expect(models).toHaveBeenCalledOnce()
  } finally { await client.fiber.dispose(); await host.fiber.dispose() }
})

it.each(['source', 'strict'] as const)('saves high-cost preferences through actual Client and %s Host gateways without discovery', async mode => {
  const host = new Context(), client = new Context()
  let revision = 1
  const value: Record<string, unknown> = { excludedModelIds: ['other'], highCostModelIds: [], unrelated: 'retained' }
  const discovery = vi.fn()
  try {
    const registry = new TypertRegistry(host)
    if (mode === 'strict') registry.register({ package: remote.package, face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations: remote.descriptors })
    host.provide('settings', {
      describe: () => [{ ns: 'github-copilot', revision, value }],
      mutate: async (ns: string, operations: readonly { path: string[]; value: unknown }[], expected: number) => {
        expect(ns).toBe('github-copilot'); expect(expected).toBe(revision)
        expect(operations).toHaveLength(1); expect(operations[0]?.path).toEqual(['highCostModelIds'])
        value.highCostModelIds = operations[0]!.value; revision++
      },
    })
    host.provide('githubCopilotPreview', {
      getView: () => ({ state: 'ready', models: [], rejected: [] }), discoverModels: discovery,
    })
    const connection = new HostConnectionService(host, [], {})
    new TypertGatewayService(host, { websocketHeartbeatIntervalMs: 30000 })
    const handler = fixtureFetchHandler(host, connection)
    let rpcId = 0
    client.provide('typert', { remotes: { register: () => () => {} }, contexts: { getClient: () => undefined } })
    client.provide('connection', { rpc: { call: async (_path: string, method: string, payload: unknown) => {
      const response = await handler.fetch(new Request(`http://fixture.invalid/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: `high-cost-${++rpcId}`, method, payload }),
      }))
      return (await response.json()).result
    }, open: vi.fn() }, registerGenerationSource: () => () => {}, start: () => ({ stop: () => {} }),
    generation: { getSnapshot: () => undefined } })
    Gateway.apply(client)
    await client.remote.$mount(remote)
    new GitHubCopilotAuthorizationController(host)
    await expect(client.remote.githubCopilot.setModelHighCost('costly-fast', true)).resolves.toMatchObject({
      ok: true, value: { revision: 2, highCostModelIds: ['costly-fast'], excludedModelIds: ['other'] },
    })
    await expect(client.remote.githubCopilot.setModelHighCost('costly-fast', false)).resolves.toMatchObject({
      ok: true, value: { revision: 3, highCostModelIds: [], excludedModelIds: ['other'] },
    })
    expect(value.unrelated).toBe('retained')
    expect(discovery).not.toHaveBeenCalled()
    if (mode === 'strict') await expect(Reflect.apply(client.remote.githubCopilot.setModelHighCost, undefined, ['costly-fast', 'true']))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/input-invalid' } })
    expect(revision).toBe(3)
  } finally { await client.fiber.dispose(); await host.fiber.dispose() }
})

it.each(['source', 'strict'] as const)('binds native model sync through actual Client and %s Host gateways', async mode => {
  const host = new Context(), client = new Context()
  try {
    const registry = new TypertRegistry(host)
    if (mode === 'strict') registry.register({ package: remote.package, face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations: remote.descriptors })
    const connection = new HostConnectionService(host, [], {})
    new TypertGatewayService(host, { websocketHeartbeatIntervalMs: 30000 })
    const handler = fixtureFetchHandler(host, connection)
    let rpcId = 0
    client.provide('typert', { remotes: { register: () => () => {} }, contexts: { getClient: () => undefined } })
    client.provide('connection', { rpc: { call: async (_path: string, method: string, payload: unknown) => {
      const response = await handler.fetch(new Request(`http://fixture.invalid/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: `native-sync-${++rpcId}`, method, payload }),
      }))
      return (await response.json()).result
    }, open: vi.fn() }, registerGenerationSource: () => () => {}, start: () => ({ stop: () => {} }),
    generation: { getSnapshot: () => undefined } })
    Gateway.apply(client)
    await client.remote.$mount(remote)
    new GitHubCopilotAuthorizationController(host)
    await expect(client.remote.githubCopilot.prepareNativeModelSync()).resolves.toMatchObject({
      ok: true, value: { state: 'error', code: 'NATIVE_MODEL_SYNC_ACCOUNT_UNAVAILABLE' },
    })
    await expect(client.remote.githubCopilot.previewNativeModelSync()).resolves.toMatchObject({
      ok: true, value: { state: 'error', code: 'NATIVE_MODEL_SYNC_ACCOUNT_UNAVAILABLE' },
    })
    await expect(client.remote.githubCopilot.applyNativeModelSync('00000000-0000-4000-8000-000000000001'))
      .resolves.toMatchObject({ ok: true, value: { state: 'error', code: 'NATIVE_MODEL_SYNC_PLAN_EXPIRED' } })
    if (mode === 'strict') await expect(client.remote.githubCopilot.applyNativeModelSync('invalid-plan'))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/input-invalid' } })
  } finally { await client.fiber.dispose(); await host.fiber.dispose() }
})

it.each(['source', 'strict'] as const)('binds persistent Session continuation through actual Client and %s Host gateways', async mode => {
  const host = new Context(), client = new Context()
  const agent = { id: 'continuation-owner', session: { id: 'continuation-owner' } }
  let revision = 1
  const value: Record<string, unknown> = {}
  try {
    const registry = new TypertRegistry(host)
    registry.lookups.register('agent', {
      parameter: 'agent', wire: 'agentId', hostTypeSymbol: '@deepseek-ai/dsh-agent#Agent',
      wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
      resolve: id => { if (id === 'denied') throw new Error('Denied'); return id === agent.id ? agent : undefined },
    })
    if (mode === 'strict') registry.register({ package: continuationRemote.package, face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations: continuationRemote.descriptors })
    host.provide('settings', {
      describe: () => [{ ns: 'github-copilot', revision, value }],
      mutate: async (_ns: string, operations: readonly { path: string[]; value: unknown }[], expected: number) => {
        if (expected !== revision) throw new Error('Fixture conflict')
        expect(['sessionContinuation', 'continuationDefaultHistory']).toContain(operations[0]?.path[0])
        value[operations[0]!.path[0]!] = operations[0]!.value; revision++
      },
    })
    const connection = new HostConnectionService(host, [], {})
    new TypertGatewayService(host, { websocketHeartbeatIntervalMs: 30000 })
    const handler = fixtureFetchHandler(host, connection)
    let rpcId = 0
    client.provide('typert', { remotes: { register: () => () => {} }, contexts: { getClient: () => undefined } })
    client.provide('connection', { rpc: { call: async (_path: string, method: string, payload: unknown) => {
      const response = await handler.fetch(new Request(`http://fixture.invalid/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: `continuation-${++rpcId}`, method, payload }),
      }))
      return (await response.json()).result
    }, open: vi.fn() }, registerGenerationSource: () => () => {}, start: () => ({ stop: () => {} }),
    generation: { getSnapshot: () => undefined } })
    Gateway.apply(client)
    await client.remote.$mount(continuationRemote)
    await host.plugin({ apply(ctx) {
      const owner = installSessionContinuation(ctx)
      ctx.effect(() => () => owner.dispose())
    } })
    await expect(client.remote.githubCopilotSessionContinuation.get(agent.id)).resolves.toMatchObject({
      ok: true, value: { enabled: false, revision: 2 },
    })
    await expect(client.remote.githubCopilotSessionContinuation.set(agent.id, 2, true)).resolves.toMatchObject({
      ok: true, value: { enabled: true, revision: 3 },
    })
    await expect(client.remote.githubCopilotSessionContinuation.set(agent.id, 3, false)).resolves.toMatchObject({
      ok: true, value: { enabled: false, revision: 4 },
    })
    await expect(client.remote.githubCopilotSessionContinuation.authorizeNext(agent.id, 4, true)).resolves.toMatchObject({
      ok: true, value: { enabled: false, nextTurnAuthorized: true, revision: 4 },
    })
    await expect(client.remote.githubCopilotSessionContinuation.set(agent.id, 4, null)).resolves.toMatchObject({
      ok: true, value: { enabled: false, source: 'default', revision: 5 },
    })
    await expect(client.remote.githubCopilotSessionContinuation.defaults()).resolves.toMatchObject({
      ok: true, value: { enabled: true, revision: 5 },
    })
    await expect(client.remote.githubCopilotSessionContinuation.setDefault(5, false)).resolves.toMatchObject({
      ok: true, value: { enabled: false, revision: 6 },
    })
    await expect(client.remote.githubCopilotSessionContinuation.get('missing')).resolves.toMatchObject({
      ok: false, error: { code: 'gateway/lookup-not-found' },
    })
    await expect(client.remote.githubCopilotSessionContinuation.get('denied')).resolves.toMatchObject({
      ok: false, error: { code: 'gateway/lookup-failed' },
    })
    if (mode === 'strict') await expect(client.remote.githubCopilotSessionContinuation.set(agent.id, -1, true))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/input-invalid' } })
  } finally { await client.fiber.dispose(); await host.fiber.dispose() }
})

it.each(['source', 'strict'] as const)('binds Session account choices and historical reads through native Client and %s Host gateways', async mode => {
  const host = new Context(), client = new Context()
  const A = '11111111-1111-4111-8111-111111111111'
  const master = { id: 'account-master', session: { id: 'account-master' } }
  let revision = 1, preferences: unknown = []
  const accountHost = new CopilotAccountsHost(host, { routeDiagnostic: () => undefined })
  const owner = new SessionAccountsHost(host)
  try {
    const registry = new TypertRegistry(host)
    registry.lookups.register('agent', {
      parameter: 'agent', wire: 'agentId', hostTypeSymbol: '@deepseek-ai/dsh-agent#Agent',
      wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
      resolve: id => { if (id === 'denied-master') throw new Error('Fixture access denied'); return id === master.id ? master : undefined },
    })
    if (mode === 'strict') registry.register({ package: sessionAccountRemote.package, face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations: sessionAccountRemote.descriptors })
    host.provide('settings', {
      describe: () => [{ ns: 'github-copilot', revision, value: { sessionAccounts: preferences } }],
      mutate: async (_ns: string, operations: readonly { path: string[]; value: unknown }[], expected: number) => {
        if (expected !== revision) throw new Error('Fixture CAS conflict')
        expect(operations[0]?.path).toEqual(['sessionAccounts'])
        preferences = operations[0]!.value; revision++
      },
    })
    host.provide('credentials', { listRecords: async () => [{ key: `github-copilot/account-${A}`, kind: 'grant' }],
      readRecord: async () => undefined, modifyRecord: vi.fn(), deleteRecord: vi.fn() })
    host.provide('githubCopilotAccounts', { host: accountHost })
    host.provide('githubCopilotSessionAccounts', owner)
    const connection = new HostConnectionService(host, [], {})
    new TypertGatewayService(host, { websocketHeartbeatIntervalMs: 30000 })
    const handler = fixtureFetchHandler(host, connection)
    let rpcId = 0
    client.provide('typert', { remotes: { register: () => () => {} }, contexts: { getClient: () => ({ identity: () => 'ambient-other' }) } })
    client.provide('connection', { rpc: { call: async (_path: string, method: string, payload: unknown) => {
      const response = await handler.fetch(new Request(`http://fixture.invalid/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: `session-account-${++rpcId}`, method, payload }),
      }))
      return (await response.json()).result
    }, open: vi.fn() }, registerGenerationSource: () => () => {}, start: () => ({ stop: () => {} }),
    generation: { getSnapshot: () => undefined } })
    Gateway.apply(client)
    await client.remote.$mount(sessionAccountRemote)
    await host.plugin({ apply(ctx) { new SessionAccountController(ctx, owner) } })
    await expect(client.remote.githubCopilotSessionAccount.get(master.id)).resolves.toMatchObject({
      ok: true, value: { source: 'global', accountId: 'canonical', globalAccountId: 'canonical' },
    })
    await expect(client.remote.githubCopilotSessionAccount.ensureIdentity(master.id)).resolves.toMatchObject({
      ok: true, value: { accountId: 'canonical', accounts: { diagnostic: 'COPILOT_ACCOUNTS_SELECTED_MISSING' } },
    })
    await expect(client.remote.githubCopilotSessionAccount.set(master.id, A, 1)).resolves.toMatchObject({
      ok: true, value: { source: 'session', accountId: A, globalAccountId: 'canonical' },
    })
    const signal = new AbortController().signal
    owner.admit(master, 7, signal)
    owner.recordRequest(signal)
    owner.end(master.session, 7)
    await expect(client.remote.githubCopilotSessionAccount.set(master.id, null, 2)).resolves.toMatchObject({
      ok: true, value: { source: 'global', accountId: 'canonical' },
    })
    await expect(client.remote.githubCopilotSessionAccount.turn(master.id, 7)).resolves.toEqual({
      ok: true, value: { state: 'recorded', accountId: A, source: 'session' },
    })
    await expect(client.remote.githubCopilotSessionAccount.turn(master.id, 8)).resolves.toEqual({
      ok: true, value: { state: 'unknown' },
    })
    await expect(client.remote.githubCopilotSessionAccount.turn('missing-master', 7)).resolves.toMatchObject({
      ok: false, error: { code: 'gateway/lookup-not-found' },
    })
    await expect(client.remote.githubCopilotSessionAccount.get('denied-master')).resolves.toMatchObject({
      ok: false, error: { code: 'gateway/lookup-failed' },
    })
    if (mode === 'strict') await expect(client.remote.githubCopilotSessionAccount.set(master.id, 'bad-account', 3))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/input-invalid' } })
  } finally { owner.dispose(); accountHost.dispose(); await client.fiber.dispose(); await host.fiber.dispose() }
})

it.each(['source', 'strict'] as const)('binds explicit replay recovery through native Client and %s Host gateways', async mode => {
  const host = new Context(), client = new Context()
  const store = new ReplayRecoveryStore(), busy = new WeakSet<object>()
  const agent = { id: 'recovery-owner', session: {} }
  try {
    const registry = new TypertRegistry(host)
    registry.lookups.register('agent', {
      parameter: 'agent', wire: 'agentId', hostTypeSymbol: '@deepseek-ai/dsh-agent#Agent',
      wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
      resolve: id => id === agent.id ? agent : undefined,
    })
    if (mode === 'strict') registry.register({
      package: recoveryRemote.package, face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations: recoveryRemote.descriptors,
    })
    const connection = new HostConnectionService(host, [], {})
    new TypertGatewayService(host, { websocketHeartbeatIntervalMs: 30000 })
    const handler = fixtureFetchHandler(host, connection)
    let sequence = 0
    client.provide('typert', { remotes: { register: () => () => {} },
      contexts: { getClient: () => ({ identity: () => 'unrelated-ambient-session' }) } })
    client.provide('connection', { rpc: { call: async (_path: string, method: string, payload: unknown) => {
      const response = await handler.fetch(new Request(`http://fixture.invalid/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: `recovery-${++sequence}`, method, payload }),
      }))
      return (await response.json()).result
    }, open: vi.fn() }, registerGenerationSource: () => () => {}, start: () => ({ stop: () => {} }),
    generation: { getSnapshot: () => undefined } })
    Gateway.apply(client)
    await client.remote.$mount(recoveryRemote)
    new ReplayRecoveryController(host, store, () => 'proof', busy)
    store.recordFailure(agent.session, 'proof', 'synthetic-model', JSON.stringify({
      input: [{ type: 'reasoning', encrypted_content: 'synthetic-private', summary: [] }], store: false,
    }))
    const remote = client.remote.githubCopilotReplayRecovery
    const result = await remote.get(agent.id)
    expect(result).toMatchObject({ ok: true, value: { state: 'available', itemCount: 1 } })
    if (!result.ok || result.value.state === 'unavailable') throw new Error('missing recovery')
    expect(JSON.stringify(result)).not.toContain('synthetic-private')
    busy.add(agent.session)
    await expect(remote.setEnabled(agent.id, result.value.revision, true)).resolves.toMatchObject({ ok: false })
    await expect(remote.authorize(agent.id, result.value.revision, 'next-turn')).resolves.toMatchObject({ ok: false })
    busy.delete(agent.session)
    await expect(remote.setEnabled(agent.id, result.value.revision, true))
      .resolves.toMatchObject({ ok: true, value: { state: 'enabled' } })
    await expect(remote.authorize(agent.id, result.value.revision, 'next-turn'))
      .resolves.toMatchObject({ ok: true, value: { state: 'enabled', duration: 'next-turn' } })
    const payload = { input: [{ type: 'reasoning', encrypted_content: 'synthetic-private', summary: [] }], store: false }
    expect(store.prepare(agent.session, 'proof', 'synthetic-model', 7)(payload)).toEqual({ ...payload, input: [] })
    store.endTurn(agent.session, 7)
    await expect(remote.get(agent.id)).resolves.toMatchObject({ ok: true, value: { state: 'available' } })
    await expect(remote.authorize('missing', result.value.revision, 'session')).resolves.toMatchObject({ ok: false })
    await expect(remote.get('missing')).resolves.toMatchObject({ ok: false })
    await expect(remote.setEnabled(agent.id, '00000000-0000-4000-8000-000000000001', false))
      .resolves.toMatchObject({ ok: false })
    store.clear()
    await expect(remote.get(agent.id)).resolves.toEqual({ ok: true, value: { state: 'unavailable' } })
  } finally { await client.fiber.dispose(); await host.fiber.dispose() }
})

it.each(['source', 'strict'] as const)('reads retained selection through actual Client and %s Host gateways', async mode => {
  expect(process.env.DSH_CORE_EVIDENCE).toBe('tagged-source-runtime')
  const host = new Context(), client = new Context()
  const store = new TurnSelectionStore()
  await host.plugin(TestMemorySessionData)
  await host.plugin(SessionStore)
  await host.plugin(SessionProjectionRegistry)
  const master = { id: 'viewed-master', session: enterTestSession(host) }
  const denied = new Error('fixture access denied')
  const resolve = vi.fn((id: string) => {
    if (id === 'denied-master') throw denied
    return id === master.id ? master : undefined
  })
  try {
    const registry = new TypertRegistry(host)
    registry.lookups.register('agent', {
      parameter: 'agent', wire: 'agentId',
      hostTypeSymbol: '@deepseek-ai/dsh-agent#Agent',
      wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
      resolve,
    })
    if (mode === 'strict') registry.register({
      package: selectionRemote.package, face: 'host', schemas: [],
      model: { services: [], events: [], objects: [] }, invocations: selectionRemote.descriptors,
    })
    const connection = new HostConnectionService(host, [], {})
    const gateway = new TypertGatewayService(host, { websocketHeartbeatIntervalMs: 30000 })
    const handler = fixtureFetchHandler(host, connection)
    let rpcId = 0
    const rpc = vi.fn(async (_path: string, method: string, payload: unknown) => {
      const response = await handler.fetch(new Request(`http://fixture.invalid/api/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: `selection-${++rpcId}`, method, payload }),
      }))
      if (response.status !== 200) throw new Error(`Fixture carrier HTTP ${response.status}`)
      return (await response.json()).result
    })
    client.provide('typert', {
      remotes: { register: () => () => {} },
      contexts: { getClient: () => ({ identity: () => 'ambient-other-session' }) },
    })
    client.provide('connection', { rpc: { call: rpc, open: vi.fn() },
      registerGenerationSource: () => () => {}, start: () => ({ stop: () => {} }),
      generation: { getSnapshot: () => undefined } })
    Gateway.apply(client)
    await client.remote.$mount(selectionRemote)

    const legacyRead = vi.fn(() => ({ mode: 'manual' }))
    const legacy = await host.plugin({ apply(ctx) {
      ctx.provide('githubCopilotTurnSelection', { get: legacyRead })
    } })
    await expect(gateway.invoke({ namespace: 'githubCopilotTurnSelection', method: 'get',
      args: { agentId: master.id, turn: 7 }, peer: fixturePeer(host) })).rejects.toMatchObject({
      code: mode === 'strict' ? 'gateway/binding-invalid' : 'gateway/invocation-unavailable',
    })
    expect(legacyRead).not.toHaveBeenCalled()
    await legacy.dispose()

    const owner = await host.plugin({ apply(ctx) { new TurnSelectionController(ctx, store) } })
    master.session.append('turn/start', { turn: 7 })
    master.session.append('step/start', { turn: 7, step: 1 })
    master.session.append('request/header', { header: { config: { provider: 'github-copilot-preview', model: 'fixture-request' } }, reason: 'initial' })
    master.session.append('step/end', { turn: 7, step: 1 })
    master.session.append('turn/end', { turn: 7, reason: { kind: 'completed' } })
    await expect(client.remote.githubCopilotTurnSelection.requestedModels(master.id, 7))
      .resolves.toEqual({ ok: true, value: { routes: [{ provider: 'github-copilot-preview', model: 'fixture-request' }], incomplete: false } })
    await expect(client.remote.githubCopilotTurnSelection.requestedModels(master.id, 8))
      .resolves.toEqual({ ok: true, value: { routes: [], incomplete: true } })
    await expect(client.remote.githubCopilotTurnSelection.requestedModels('missing-master', 7))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/lookup-not-found' } })
    await expect(client.remote.githubCopilotTurnSelection.requestedModels('denied-master', 7))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/lookup-failed' } })
    const auto = { mode: 'auto', preference: 'balance', reason: 'standard-turn', candidateCount: 2 } as const
    store.record(master, 7, auto)
    store.record(master, 8, { mode: 'manual' })
    store.record(master, 10, { ...auto, explanation: {
      assessment: { demand: 'complex', source: 'local', signals: ['investigation'] },
      targetCategory: 'powerful', selectedCategory: 'powerful', categoryCandidateCount: 2,
      method: 'weighted-distribution', fallback: false,
      allocation: allocateAutoModel([{ id: 'regular', category: 'powerful' }, { id: 'marked', category: 'versatile' }], ['marked'], undefined, 7),
    } })
    await expect(client.remote.githubCopilotTurnSelection.allocationSummary(master.id))
      .resolves.toMatchObject({ ok: true, value: { policyVersion: 'high-cost-v4', retainedDecisions: 1, completeHistory: false,
        rows: [{ modelId: 'regular', category: 'powerful', opportunities: 1, expectedSelections: 20 / 21 },
          { modelId: 'marked', category: 'versatile', opportunities: 1, expectedSelections: 1 / 21 }] } })
    await expect(client.remote.githubCopilotTurnSelection.get(master.id, 10))
      .resolves.toMatchObject({ ok: true, value: { mode: 'auto', explanation: { allocation: {
        policyVersion: 'high-cost-v4',
        targetCategory: 'powerful',
        candidates: [{ modelId: 'regular', category: 'powerful', categoryWeight: 1, highCost: false, expectedShare: 20 / 21 },
          { modelId: 'marked', category: 'versatile', categoryWeight: 0.25, highCost: true, expectedShare: 1 / 21 }],
      } } } })
    await expect(client.remote.githubCopilotTurnSelection.allocationSummary('missing-master'))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/lookup-not-found' } })
    await expect(client.remote.githubCopilotTurnSelection.allocationSummary('denied-master'))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/lookup-failed' } })
    await expect(client.remote.githubCopilotTurnSelection.get(master.id, 7))
      .resolves.toEqual({ ok: true, value: auto })
    await expect(client.remote.githubCopilotTurnSelection.get(master.id, 8))
      .resolves.toEqual({ ok: true, value: { mode: 'manual' } })
    await expect(client.remote.githubCopilotTurnSelection.get(master.id, 9))
      .resolves.toEqual({ ok: true, value: { mode: 'unknown' } })
    await expect(client.remote.githubCopilotTurnSelection.get('missing-master', 7))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/lookup-not-found' } })
    await expect(client.remote.githubCopilotTurnSelection.get('denied-master', 7))
      .resolves.toMatchObject({ ok: false, error: { code: 'gateway/lookup-failed' } })
    expect(resolve.mock.calls.some(([id]) => id === 'ambient-other-session')).toBe(false)
    store.remove(master)
    await expect(client.remote.githubCopilotTurnSelection.get(master.id, 7))
      .resolves.toEqual({ ok: true, value: { mode: 'unknown' } })
    await owner.dispose()
    await expect(client.remote.githubCopilotTurnSelection.get(master.id, 7))
      .resolves.toMatchObject({ ok: false, error: {
        code: mode === 'strict' ? 'gateway/service-unavailable' : 'gateway/internal',
      } })
  } finally { await client.fiber.dispose(); await host.fiber.dispose() }
})

it('keeps explicit master selection reads independent of ambient Client agent scope', async () => {
  expect(process.env.DSH_CORE_EVIDENCE).toBe('tagged-source-runtime')
  const ctx = new Context()
  let bound: string | undefined = 'ambient-other-session'
  const selection = { mode: 'auto', preference: 'balance', reason: 'standard-turn', candidateCount: 2 }
  const identity = vi.fn(() => bound)
  const rpc = vi.fn(async () => ({ ok: true, value: selection }))
  try {
    ctx.provide('typert', {
      remotes: { register: () => () => {} },
      contexts: { getClient: () => ({ identity }) },
    })
    ctx.provide('connection', { rpc: { call: rpc, open: vi.fn() },
      registerGenerationSource: () => () => {}, start: () => ({ stop: () => {} }),
      generation: { getSnapshot: () => undefined } })
    Gateway.apply(ctx)
    // Reproduce the old descriptor's failure using the actual native gateway.
    const legacy = { ...selectionRemote, descriptors: selectionRemote.descriptors.map(descriptor => ({
      ...descriptor, scope: { context: 'agent' as const, wire: 'agentId' },
    })) }
    const removeLegacy = await ctx.remote.$mount(legacy)
    await expect(ctx.remote.githubCopilotTurnSelection.get('viewed-master', 7))
      .rejects.toThrow('expected 1 argument(s), got 2')
    expect(rpc).not.toHaveBeenCalled()
    await removeLegacy()

    const remove = await ctx.remote.$mount(selectionRemote)
    for (const ambient of ['ambient-other-session', undefined]) {
      bound = ambient
      await expect(ctx.remote.githubCopilotTurnSelection.get('viewed-master', 7))
        .resolves.toEqual({ ok: true, value: selection })
      expect(rpc).toHaveBeenLastCalledWith('/api', 'githubCopilotTurnSelection/get',
        { args: { agentId: 'viewed-master', turn: 7 } }, expect.any(AbortSignal))
    }
    const descriptor = selectionRemote.descriptors[0]!
    expect(descriptor.scope).toBeUndefined()
    expect(descriptor.parameters[0]).toMatchObject({ source: 'lookup', lookup: 'agent', wire: 'agentId' })
    await remove()
  } finally { await ctx.fiber.dispose() }
})

it('mounts authorization, account, role and search-catalog Remotes on the exact target Client gateway', async () => {
  expect(process.env.DSH_CORE_EVIDENCE).toBe('tagged-source-runtime')
  expect(['0.1.5-alpha.1', '0.1.5-alpha.2', '0.1.5-rc.1', '0.1.5-rc.2', '0.1.6-alpha.1', '0.1.6-alpha.2', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-alpha.4', '0.2.1-alpha.5', '0.2.1-rc.3', '0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'])
    .toContain(process.env.DSH_PUBLISHED_CORE_RELEASE)
  const ctx = new Context()
  const registered: unknown[] = []
  const view = { phase: 'signed-out', configured: false, writable: true, inFlight: false, notices: [] }
  const migration = {
    plugin: { name, version }, protocolVersion: 1, observedAt: 0, historyScope: 'live-agents-only',
    capabilities: { agentsList: false, sessionProjections: false, settingsCas: false, providerRegistry: false, defaultSelection: false },
    complete: { sessions: false, defaultSelection: false, routes: false },
    defaultSelection: null, sessions: [], routes: { nativeConfigured: null, nativeRegistered: null, managedRegistered: null },
  }
  const catalog = { supported: true, providers: [{ id: 'synthetic-registered-search' }] }
  const usage = { state: 'ready', billing: 'credits', budget: 'individual',
    used: 3600, remaining: 16400, limit: 20000, percentUsed: 18, observedAt: 1 }
  const accounts = {
    state: 'ready', activeAccountId: 'canonical', revision: 2, writable: true, switchable: true,
    accounts: [{ id: 'canonical', configured: true, identityState: 'ready', identity: { userId: 1, login: 'demo-user' } }],
    notices: [],
  }
  const roleView = { supported: false, writable: false, revision: 2, diagnostic: 'DUAL_MODEL_RETIRED',
    configuration: { enabled: true, plannerModel: 'planner', executorModel: 'executor' }, models: [], workspaces: [] }
  const recovered = { sessionId: 'synthetic-existing-role-root' }
  const retiredError = { code: 'copilot/dual-model', message: 'DUAL_MODEL_RETIRED', details: { reason: 'DUAL_MODEL_RETIRED' } }
  const rpc = vi.fn(async (_path: string, method: string) => method === 'githubCopilotDualModel/save'
    ? { ok: false, error: retiredError } : { ok: true,
      value: method.startsWith('githubCopilotAccounts/') ? accounts : method.startsWith('githubCopilotUsage/') ? usage : method.endsWith('/migrationStatus') ? migration : method === 'githubCopilotSearchRouting/providers' ? catalog
        : method === 'githubCopilotDualModel/create' ? recovered : method.startsWith('githubCopilotDualModel/') ? roleView : view })
  const stop = vi.fn()
  try {
    ctx.provide('typert', { remotes: { register(value: unknown) { registered.push(value); return async () => {} } },
      contexts: { getClient: () => undefined } })
    ctx.provide('connection', { rpc: { call: rpc, open: vi.fn() }, registerGenerationSource: () => () => {},
      start: () => ({ stop }), generation: { getSnapshot: () => undefined } })
    Gateway.apply(ctx)
    const dispose = await ctx.remote.$mount(remote)
    expect(registered).toEqual([remote])
    expect(remote.descriptors.some(item => item.namespace === 'githubCopilotDiagnostics')).toBe(false)
    expect(remote.descriptors.filter(item => item.namespace !== 'githubCopilotAccounts').map(item => item.method)).toEqual([
      'status', 'reconcile', 'discoverModels', 'ensureModels', 'start', 'cancel', 'signOut',
      'excludeModel', 'restoreModel', 'setModelExcluded', 'setModelHighCost',
      'prepareNativeModelSync', 'previewNativeModelSync', 'applyNativeModelSync', 'migrationStatus',
      'view', 'save', 'create', 'providers', 'models', 'get', 'refresh', 'getNative', 'refreshNative',
      'ensureNativeIdentity', 'refreshNativeIdentity', 'get', 'requestedModels', 'allocationSummary', 'get', 'authorize', 'setEnabled',
      'get', 'set', 'refreshIdentity', 'ensureIdentity', 'usage', 'refreshUsage', 'turn',
      'get', 'set', 'authorizeNext', 'defaults', 'setDefault',
    ])
    for (const descriptor of remote.descriptors.filter(item => item.namespace === 'githubCopilot'
      && item.method !== 'setModelExcluded' && item.method !== 'setModelHighCost'
      && item.method !== 'prepareNativeModelSync' && item.method !== 'previewNativeModelSync'
      && item.method !== 'applyNativeModelSync')) {
      expect(descriptor.result.mode).toBe('strict')
      expect(descriptor.invocation).toEqual({ kind: 'direct' })
      if (descriptor.method === 'excludeModel' || descriptor.method === 'restoreModel') {
        expect(descriptor.parameters).toHaveLength(1)
        expect(descriptor.parameters[0]?.codec.create().parse('gpt-5.4')).toBe('gpt-5.4')
        expect(() => descriptor.parameters[0]?.codec.create().parse('')).toThrow()
      }
      else expect(descriptor.parameters).toEqual([])
      const expected = descriptor.method === 'migrationStatus' ? migration : view
      expect(descriptor.result.create().parse(expected)).toEqual(expected)
      expect(() => descriptor.result.create().parse({ ...expected, credential: 'synthetic-forbidden' })).toThrow()
      const method = ctx.remote.githubCopilot[descriptor.method]
      const parameterized = descriptor.method === 'excludeModel' || descriptor.method === 'restoreModel'
      await expect(parameterized ? method('gpt-5.4') : method()).resolves.toEqual({ ok: true, value: expected })
      expect(rpc).toHaveBeenLastCalledWith('/api', `githubCopilot/${descriptor.method}`,
        { args: parameterized ? { modelId: 'gpt-5.4' } : {} }, expect.any(AbortSignal))
    }
    expect(rpc).toHaveBeenCalledTimes(10)
    const syncPreview = {
      state: 'ready', planId: '00000000-0000-4000-8000-000000000001', enabledCount: 1, syncableCount: 1,
      outputTokenDefaults: [{ id: 'synthetic-model', maxTokens: 8192 }], addedIds: ['synthetic-model'],
      removedIds: [], updatedIds: [], skipped: [],
    }
    const previewDescriptor = remote.descriptors.find(item => item.method === 'previewNativeModelSync')!
    expect(previewDescriptor.result.create().parse(syncPreview)).toEqual(syncPreview)
    expect(() => previewDescriptor.result.create().parse({ ...syncPreview, credential: 'synthetic-forbidden' })).toThrow()
    rpc.mockResolvedValueOnce({ ok: true, value: syncPreview })
    await expect(ctx.remote.githubCopilot.previewNativeModelSync()).resolves.toEqual({ ok: true, value: syncPreview })
    expect(rpc).toHaveBeenLastCalledWith('/api', 'githubCopilot/previewNativeModelSync',
      { args: {} }, expect.any(AbortSignal))
    const prepareDescriptor = remote.descriptors.find(item => item.method === 'prepareNativeModelSync')!
    expect(prepareDescriptor.parameters).toEqual([])
    expect(prepareDescriptor.result.create().parse(syncPreview)).toEqual(syncPreview)
    expect(() => prepareDescriptor.result.create().parse({ ...syncPreview, credential: 'synthetic-forbidden' })).toThrow()
    rpc.mockResolvedValueOnce({ ok: true, value: syncPreview })
    await expect(ctx.remote.githubCopilot.prepareNativeModelSync()).resolves.toEqual({ ok: true, value: syncPreview })
    expect(rpc).toHaveBeenLastCalledWith('/api', 'githubCopilot/prepareNativeModelSync',
      { args: {} }, expect.any(AbortSignal))
    const syncResult = { state: 'ready', modelCount: 1 }
    const applyDescriptor = remote.descriptors.find(item => item.method === 'applyNativeModelSync')!
    expect(applyDescriptor.result.create().parse(syncResult)).toEqual(syncResult)
    expect(applyDescriptor.parameters[0]?.codec.create().parse(syncPreview.planId)).toBe(syncPreview.planId)
    expect(() => applyDescriptor.parameters[0]?.codec.create().parse('invalid-plan')).toThrow()
    rpc.mockResolvedValueOnce({ ok: true, value: syncResult })
    await expect(ctx.remote.githubCopilot.applyNativeModelSync(syncPreview.planId)).resolves.toEqual({ ok: true, value: syncResult })
    expect(rpc).toHaveBeenLastCalledWith('/api', 'githubCopilot/applyNativeModelSync',
      { args: { planId: syncPreview.planId } }, expect.any(AbortSignal))
    const catalogDescriptor = remote.descriptors.find(item => item.namespace === 'githubCopilotSearchRouting')!
    expect(catalogDescriptor).toMatchObject({
      id: 'dsh-github-copilot:githubCopilotSearchRouting.providers', service: 'githubCopilotSearchRouting',
      method: 'providers', invocation: { kind: 'direct' }, parameters: [],
      result: { mode: 'strict', typeSymbol: 'dsh-github-copilot#SearchProviderCatalog' },
    })
    expect(catalogDescriptor.result.create().parse(catalog)).toEqual(catalog)
    expect(() => catalogDescriptor.result.create().parse({ supported: true,
      providers: [{ id: 'synthetic-registered-search', credential: 'synthetic-forbidden' }] })).toThrow()
    await expect(ctx.remote.githubCopilotSearchRouting.providers()).resolves.toEqual({ ok: true, value: catalog })
    expect(rpc).toHaveBeenLastCalledWith('/api', 'githubCopilotSearchRouting/providers', { args: {} }, expect.any(AbortSignal))
    expect(rpc).toHaveBeenCalledTimes(14)
    const modelDescriptor = remote.descriptors.find(item => item.namespace === 'githubCopilotNativeSearch')!
    const searchModels = { models: [{ id: 'synthetic-responses-model' }] }
    expect(modelDescriptor.result.create().parse(searchModels)).toEqual(searchModels)
    expect(() => modelDescriptor.result.create().parse({ models: [{ id: 'm', credential: 'private' }] })).toThrow()
    rpc.mockResolvedValueOnce({ ok: true, value: searchModels })
    await expect(ctx.remote.githubCopilotNativeSearch.models()).resolves.toEqual({ ok: true, value: searchModels })
    expect(rpc).toHaveBeenLastCalledWith('/api', 'githubCopilotNativeSearch/models', { args: {} }, expect.any(AbortSignal))
    for (const method of ['get', 'refresh', 'getNative', 'refreshNative', 'ensureNativeIdentity', 'refreshNativeIdentity'] as const) {
      await expect(ctx.remote.githubCopilotUsage[method]()).resolves.toEqual({ ok: true, value: usage })
      expect(rpc).toHaveBeenLastCalledWith('/api', `githubCopilotUsage/${method}`, { args: {} }, expect.any(AbortSignal))
    }
    const usageDescriptor = remote.descriptors.find(item => item.namespace === 'githubCopilotUsage')!
    expect(usageDescriptor.result.create().parse(usage)).toEqual(usage)
    expect(() => usageDescriptor.result.create().parse({ ...usage, credential: 'synthetic-forbidden' })).toThrow()
    const accountDescriptors = remote.descriptors.filter(item => item.namespace === 'githubCopilotAccounts')
    expect(accountDescriptors.map(item => item.method).sort()).toEqual([
      'add', 'addForEnvironment', 'cancel', 'ensureIdentity', 'get', 'reauthorize',
      'reauthorizeForEnvironment', 'refreshIdentity', 'removeAccount', 'switchAccount',
    ])
    for (const descriptor of accountDescriptors) {
      expect(descriptor.invocation).toEqual({ kind: 'direct' })
      expect(descriptor.result.create().parse(accounts)).toEqual(accounts)
      expect(() => descriptor.result.create().parse({ ...accounts, credential: 'synthetic-forbidden' })).toThrow()
      expect(() => descriptor.result.create().parse({ ...accounts, accounts: [{
        ...accounts.accounts[0], grant: 'synthetic-forbidden',
      }] })).toThrow()
      const method = ctx.remote.githubCopilotAccounts[descriptor.method]
      const parameterized = ['switchAccount', 'removeAccount', 'reauthorize', 'reauthorizeForEnvironment'].includes(descriptor.method)
      const environment = ['addForEnvironment', 'reauthorizeForEnvironment'].includes(descriptor.method)
      const accountId = '00000000-0000-4000-8000-000000000001'
      if (parameterized) {
        expect(descriptor.parameters).toHaveLength(environment ? 3 : 2)
        expect(descriptor.parameters[0]?.codec.create().parse(accountId)).toBe(accountId)
        expect(() => descriptor.parameters[0]?.codec.create().parse('unrecognized-account')).toThrow()
        expect(descriptor.parameters[1]?.codec.create().parse(2)).toBe(2)
        expect(() => descriptor.parameters[1]?.codec.create().parse(-1)).toThrow()
      } else expect(descriptor.parameters).toHaveLength(environment ? 1 : 0)
      if (environment) {
        const hostCodec = descriptor.parameters.at(-1)!.codec.create()
        expect(hostCodec.parse('tenant.ghe.com')).toBe('tenant.ghe.com')
        expect(() => hostCodec.parse('evil.example')).toThrow()
      }
      const result = descriptor.method === 'addForEnvironment' ? method('tenant.ghe.com')
        : descriptor.method === 'reauthorizeForEnvironment' ? method(accountId, 2, 'tenant.ghe.com')
          : parameterized ? method(accountId, 2) : method()
      await expect(result).resolves.toEqual({ ok: true, value: accounts })
      expect(rpc).toHaveBeenLastCalledWith('/api', `githubCopilotAccounts/${descriptor.method}`,
        { args: { ...parameterized ? { accountId, expectedRevision: 2 } : {}, ...environment ? { host: 'tenant.ghe.com' } : {} } },
        expect.any(AbortSignal))
    }
    await expect(ctx.remote.githubCopilotDualModel.view()).resolves.toEqual({ ok: true, value: roleView })
    await expect(ctx.remote.githubCopilotDualModel.save({ configuration: roleView.configuration, expectedRevision: 2 }))
      .resolves.toMatchObject({ ok: false, error: retiredError })
    await expect(ctx.remote.githubCopilotDualModel.create({ requestId: '00000000-0000-4000-8000-000000000001', workspaceId: 'workspace', expectedRevision: 2 }))
      .resolves.toEqual({ ok: true, value: recovered })
    const saveDescriptor = remote.descriptors.find(item => item.namespace === 'githubCopilotDualModel' && item.method === 'save')!
    expect(() => saveDescriptor.parameters[0].codec.create().parse({
      configuration: { ...roleView.configuration, token: 'synthetic-forbidden' }, expectedRevision: 2,
    })).toThrow()
    // Client owns arity/context binding; nested validation belongs to the Host gateway.
    if (process.env.DSH_PUBLISHED_CORE_RELEASE === '0.1.6-alpha.2') {
      const beforeInvalid = rpc.mock.calls.length
      await expect(Reflect.apply(ctx.remote.githubCopilotDualModel.save, undefined, [])).rejects.toThrow('expected 1 argument(s), got 0')
      expect(rpc).toHaveBeenCalledTimes(beforeInvalid)
    }
    for (const descriptor of remote.descriptors) {
      for (const codec of [descriptor.result, ...descriptor.parameters.map(parameter => parameter.codec)]) {
        expect(codec.mode).toBe('strict')
        expect(codec.create().parse).toBeTypeOf('function')
      }
    }
    const preferenceDescriptor = remote.descriptors.find(item => item.method === 'setModelExcluded')!
    const preferences = { state: 'ready', writable: true, revision: 1,
      excludedModelIds: ['gpt-5.4'], lockedModelIds: [], unavailableExcludedModelIds: [] }
    expect(preferenceDescriptor.result.create().parse(preferences)).toEqual(preferences)
    expect(() => preferenceDescriptor.result.create().parse({ ...preferences, credential: 'forbidden' })).toThrow()
    expect(preferenceDescriptor.parameters[1]?.codec.create().parse(false)).toBe(false)
    expect(() => preferenceDescriptor.parameters[1]?.codec.create().parse('false')).toThrow()
    rpc.mockResolvedValueOnce({ ok: true, value: preferences })
    await expect(ctx.remote.githubCopilot.setModelExcluded('gpt-5.4', true)).resolves.toEqual({ ok: true, value: preferences })
    expect(rpc).toHaveBeenLastCalledWith('/api', 'githubCopilot/setModelExcluded',
      { args: { modelId: 'gpt-5.4', excluded: true } }, expect.any(AbortSignal))
    await dispose()
    expect(ctx.get('remote.githubCopilot')).toBeUndefined()
    expect(ctx.get('remote.githubCopilotDualModel')).toBeUndefined()
    expect(ctx.get('remote.githubCopilotSearchRouting')).toBeUndefined()
    expect(ctx.get('remote.githubCopilotUsage')).toBeUndefined()
    expect(ctx.get('remote.githubCopilotAccounts')).toBeUndefined()
  } finally { await ctx.fiber.dispose() }
  expect(stop).toHaveBeenCalledOnce()
})
