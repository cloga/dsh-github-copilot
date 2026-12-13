import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import type { Agent as CoreAgent } from '@deepseek-ai/dsh-agent'
import { createScope, bindScopeParent, scopeTarget } from '@deepseek-ai/dsh-scope'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { RUN_CODE_NAME, ToolRuntime, defineTool } from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { afterEach, describe, expect, it, vi } from 'vitest'
import GitHubCopilotDualModel, { DUAL_MODEL_NAMESPACE, DUAL_MODEL_EXECUTE_TOOL, DUAL_MODEL_POLICY_EVENT, DUAL_MODEL_PROJECTION, dualModelProjection, dualModelSessionId } from '../src/dual-model-host.ts'
import type { DualModelConfig } from '../src/dual-model-types.ts'

import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { createTestSession, TestMemorySessionData } from './session-fixture.ts'

const require = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-agent'))
let activeSessionData: TestMemorySessionData | undefined
const Session = {
  create: (
    id: CoreAgent['id'],
    seed?: readonly unknown[],
    header?: unknown,
    inherited?: number,
  ) => createTestSession(id, seed as readonly SessionEvent[] | undefined, header as SessionHeader | undefined, inherited, activeSessionData),
}
const { SessionProjectionRegistry } = require('@deepseek-ai/dsh-session-projection') as { SessionProjectionRegistry: new(ctx: Context) => { register(definition: unknown): () => void; stateOf(session: CoreAgent['session'], key: string): unknown } }
const PROVIDER = 'github-copilot-preview'
// Session validates native absolute paths. This in-memory fixture needs no disk
// directory, but its metadata must be valid on both Windows and POSIX runners.
const FIXTURE_CWD = resolve(tmpdir(), 'dsh-github-copilot-dual-model-fixture')
function operationId(label: string): string { return `00000000-0000-4000-8000-${createHash('sha256').update(label).digest('hex').slice(0, 12)}` }
const contexts: Context[] = []
afterEach(async () => { activeSessionData = undefined; for (const ctx of contexts.splice(0)) await ctx.fiber.dispose(); vi.restoreAllMocks() })
type FakeAgent = Pick<CoreAgent, 'id' | 'ctx' | 'session'> & { cancel: ReturnType<typeof vi.fn>; whenIdle(): Promise<void> }
const names = ['read', 'write', 'edit', 'pwsh', 'subagent', 'subagent_fork', 'workflow', 'ralph', 'cordis_define', 'ask_user_question', 'todo_write', 'send_message', 'list_agents', 'interrupt_agent']

async function fixture(execution: 'native' | 'ptc' = 'native') {
  const ctx = new Context(); contexts.push(ctx)
  const systemPrompt = new SystemPrompt(ctx, {})
  const tools = new ToolRuntime(ctx)
  const defaultExecutor = execution === 'native' ? new NativeToolRegistry() : new PtcToolRegistry(ctx, { name: RUN_CODE_NAME })
  tools.setRoot(defaultExecutor)
  activeSessionData = new TestMemorySessionData(ctx)
  const projections = new SessionProjectionRegistry(ctx)
  const presetKey = {}, presetScope = createScope(ctx, presetKey)
  for (const name of names) presetScope.ctx.get('tools')!.register(defineTool({ name, description: name, parameters: {},
    output: { schema: { type: 'boolean' }, render: () => [{ type: 'text', text: 'ok' }] }, execute: async () => true }))
  let configuration: DualModelConfig = { enabled: false, plannerModel: '', executorModel: '' }, revision = 0
  const settings = { writable: true, register: vi.fn(), describe: () => [{ ns: DUAL_MODEL_NAMESPACE, revision, value: configuration }],
    replace: vi.fn(async (_ns: string, value: DualModelConfig, expected: number) => {
      if (expected !== revision) throw Object.assign(new Error('never expose'), { code: 'SETTINGS_CONFLICT' })
      configuration = { ...value }; revision++
    }) }
  ctx.provide('settings', settings)
  let previewView = { provider: PROVIDER, configured: true, available: true, correctionActive: true, state: 'ready',
    models: [{ id: 'plan-A', name: 'Planner' }, { id: 'exec-B', name: 'Executor' }, { id: 'future-C', name: 'Future' }], rejected: [], warnings: [] }
  const preview = { getView: vi.fn(() => previewView), discover: vi.fn(async (_options?: { force?: boolean; signal?: AbortSignal }) => previewView) }
  ctx.provide('githubCopilotPreview', preview)
  const llm = { resolveCallConfig: vi.fn(async (route: { provider: string; model: string }) => ({ ...route })) }
  ctx.provide('llm', llm)
  const workspace = { id: 'workspace-1', title: 'Existing project', path: FIXTURE_CWD, attachSession: vi.fn(async (_id: string) => {}) }
  const workspaces = { get: vi.fn((id: string) => id === workspace.id ? workspace : undefined), list: () => [workspace] }
  ctx.provide('workspaceRegistry', workspaces)
  const presets = { resolve: vi.fn(async () => ({ id: 'default' })), standingKeyFor: vi.fn(async () => presetKey),
    mount: vi.fn(async (scope: Context, _id: string) => { const agent = [...agentsMap.values()].find(value => value.ctx === scope); if (agent) bindScopeParent(agent, presetKey) }), composedPreset: () => 'default' }
  ctx.provide('agentPresets', presets)
  const agentsMap = new Map<string, FakeAgent>(), stored = new Map<string, { session: CoreAgent['session'] }>()
  const makeAgent = (id: string, session: CoreAgent['session']): FakeAgent => {
    const agent = { id: id as CoreAgent['id'], session, ctx, cancel: vi.fn(), whenIdle: async () => {} }
    agent.ctx = createScope(ctx, agent).ctx
    return agent
  }
  const publish = (agent: FakeAgent) => ctx.serial(scopeTarget(agent as unknown as CoreAgent, agent), 'agent/created', {
      agent: agent as unknown as CoreAgent, source: 'startup',
    })
  const agents = { list: () => [...agentsMap.values()], get: (id: string) => agentsMap.get(id), resume: vi.fn(),
    create: vi.fn(async () => { throw new Error('Retired Host must never create a root') }) }
  ctx.provide('agents', agents)
  const persistence = { stat: vi.fn(async (id: string) => stored.has(id) ? { header: stored.get(id)!.session.header } : undefined) }
  ctx.provide('sessionPersistence', persistence)
  const inspector = { inspect: vi.fn(async (id: string) => {
    const session = stored.get(id)!.session
    return { meta: session.header, inheritedEventCount: session.inheritedEventCount, events: session.snapshotEvents() }
  }) }
  ctx.provide('sessionController', inspector)
  const flush = vi.fn(async () => true)
  ctx.provide('sessions', { flush })
  const subagents = { getProvider: vi.fn(() => ({ capabilities: { agentOptions: true, persona: true, toolFilter: true, depthLimit: true }, prepareContinuable() {} })),
    sendMessage: vi.fn(), listChildren: vi.fn(), drainContinuableDescendants: vi.fn(async () => {}),
    startContinuable: vi.fn(async (spec: { request: { parent: FakeAgent; agentOptions: { provider: string; model: string }; toolFilter: { allow: readonly string[] } } }) => {
      const id = `child-${agentsMap.size}`, parent = spec.request.parent
      const session = Session.create(id as CoreAgent['id'], undefined, { id, version: SESSION_FORMAT_VERSION, createdAt: 2, cwd: FIXTURE_CWD, parentSession: parent.id, origin: 'subagent', isSeeded: false })
      const append = session.append as (type: string, data: unknown) => unknown
      append.call(session, 'subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'task', agentProvider: spec.request.agentOptions.provider, agentModel: spec.request.agentOptions.model, toolFilter: spec.request.toolFilter })
      const agent = makeAgent(id, session); bindScopeParent(agent, presetKey); agentsMap.set(id, agent); await publish(agent)
      return { childId: id, messageId: 'accepted' }
    }) }
  ctx.provide('subagents', subagents)
  const fiber = ctx.plugin(GitHubCopilotDualModel)
  await Promise.resolve(); await Promise.resolve()
  const service = ctx.get('githubCopilotDualModel')!
  const setConfiguration = (value: DualModelConfig) => { configuration = { ...value }; revision++ }
  // Historical sessions are fixture evidence, not calls to the retired product flow.
  const seedExisting = async (label = 'operation-one') => {
    const requestId = operationId(label), id = dualModelSessionId(requestId)
    const policy = { version: 1, rootSessionId: id, requestId, workspaceId: workspace.id, settingsRevision: revision,
      cwd: workspace.path, agentPreset: 'default', provider: PROVIDER, plannerModel: 'plan-A', executorModel: 'exec-B',
      plannerTools: [DUAL_MODEL_EXECUTE_TOOL, 'read', 'read_image', 'glob', 'grep', 'skill', 'ask_user_question', 'todo_write', 'send_message', 'list_agents', 'interrupt_agent'],
      executorTools: ['read', 'write', 'edit', 'pwsh', 'todo_write', 'send_message', 'list_agents', 'interrupt_agent'] }
    const session = Session.create(id as CoreAgent['id'], [
      { type: DUAL_MODEL_POLICY_EVENT, seq: 0, time: 1, ignorable: true, data: policy },
      { type: 'model/selection', seq: 1, time: 1, data: { provider: PROVIDER, model: 'plan-A' } },
    ], { id, version: SESSION_FORMAT_VERSION, createdAt: 1, cwd: workspace.path, agentPreset: 'default', isSeeded: false }, 0)
    const agent = makeAgent(id, session)
    bindScopeParent(agent, presetKey); agentsMap.set(id, agent); stored.set(id, { session }); await publish(agent)
    return { sessionId: id }
  }
  const create = (requestId = 'operation-one') => service.create({ requestId: operationId(requestId), workspaceId: workspace.id, expectedRevision: revision })
  const execute = async (agent: FakeAgent, name: string, args: unknown = {}, signal = new AbortController().signal) => {
    const argumentsJson = JSON.stringify(args)
    if (argumentsJson === undefined) throw new Error('fixture arguments must be JSON')
    const batch = await tools.execute({ agent: agent as unknown as CoreAgent, signal,
      calls: [{ type: 'tool-call', id: ToolCallId('call'), name, arguments: argumentsJson }] })
    if (batch.results.length !== 1) throw new Error('expected one tool result')
    return batch.results[0]!.result
  }
  return { ctx, fiber, service, tools, defaultExecutor, systemPrompt, projections, settings, llm, preview, workspace, workspaces, presets, agents, agentsMap, stored, inspector, persistence, flush, subagents, makeAgent, publish, seedExisting, setConfiguration, create, execute,
    configuration: () => configuration, revision: () => revision, setPreview: (value: typeof previewView) => { previewView = value }, previewView: () => previewView }
}

describe('optional dedicated planner/executor Host', () => {
  it('uses native absolute fixture metadata without relaxing Core path validation', () => {
    const id = 'native-path-fixture' as CoreAgent['id']
    const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false }
    expect(isAbsolute(FIXTURE_CWD)).toBe(true)
    expect(Session.create(id, undefined, { ...header, cwd: FIXTURE_CWD }).header.cwd).toBe(FIXTURE_CWD)
    expect(() => Session.create(id, undefined, { ...header, cwd: 'relative-project' })).toThrow(/cwd must be an absolute path/)
  })
  it('is unsupported without public seams and leaves ordinary login usable', async () => {
    const ctx = new Context(); contexts.push(ctx); const service = new GitHubCopilotDualModel(ctx)
    expect(await service.view()).toMatchObject({ supported: false, writable: false, configuration: { enabled: false } })
    await expect(service.create({ requestId: operationId('test'), workspaceId: 'project', expectedRevision: 0 })).rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_UNSUPPORTED' } })
  })
  it('reports retirement read-only without discovering accounts or changing retained settings', async () => {
    const f = await fixture()
    const retained = { enabled: true, plannerModel: 'plan-A', executorModel: 'exec-B' }
    f.setConfiguration(retained)
    expect(await f.service.view()).toEqual({ supported: false, diagnostic: 'DUAL_MODEL_RETIRED', writable: false,
      revision: 1, configuration: retained, models: [], workspaces: [] })
    expect(f.preview.discover).not.toHaveBeenCalled(); expect(f.preview.getView).not.toHaveBeenCalled()
    expect(f.settings.replace).not.toHaveBeenCalled(); expect(f.configuration()).toEqual(retained)
    expect(f.agents.create).not.toHaveBeenCalled(); expect(f.workspace.attachSession).not.toHaveBeenCalled()
  })
  it.each([true, false])('rejects saves when settings writable=%s without writes or discovery', async writable => {
    const f = await fixture(); f.settings.writable = writable
    for (const enabled of [true, false]) {
      await expect(f.service.save({ configuration: { enabled, plannerModel: 'unknown', executorModel: 'exec-B' }, expectedRevision: 999 }))
        .rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_RETIRED' } })
    }
    expect(f.settings.replace).not.toHaveBeenCalled(); expect(f.preview.discover).not.toHaveBeenCalled()
    expect(f.configuration()).toEqual({ enabled: false, plannerModel: '', executorModel: '' }); expect(f.revision()).toBe(0)
  })
  it.each([true, false])('refuses new roots even when retained settings enabled=%s', async enabled => {
    const f = await fixture(); f.setConfiguration({ enabled, plannerModel: 'plan-A', executorModel: 'exec-B' })
    await expect(f.create()).rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_RETIRED', creation: 'not-created' } })
    expect(f.agents.create).not.toHaveBeenCalled(); expect(f.agents.resume).not.toHaveBeenCalled()
    expect(f.presets.resolve).not.toHaveBeenCalled(); expect(f.presets.mount).not.toHaveBeenCalled()
    expect(f.preview.discover).not.toHaveBeenCalled(); expect(f.llm.resolveCallConfig).not.toHaveBeenCalled()
    expect(f.settings.replace).not.toHaveBeenCalled(); expect(f.flush).not.toHaveBeenCalled()
    expect(f.workspace.attachSession).not.toHaveBeenCalled(); expect(f.stored.size).toBe(0)
  })
  it('single-flights recovery using the original policy before later settings and account changes', async () => {
    const f = await fixture(), original = await f.seedExisting('retry')
    const request = { requestId: operationId('retry'), workspaceId: f.workspace.id, expectedRevision: f.revision() }
    const events = f.stored.get(original.sessionId)!.session.snapshotEvents()
    f.setConfiguration({ enabled: true, plannerModel: 'future-C', executorModel: 'future-C' })
    f.setPreview({ ...f.previewView(), available: false, models: [] })
    const [a, b] = await Promise.all([f.service.create(request), f.service.create(request)])
    expect(a).toEqual(original); expect(b).toEqual(original); expect(f.inspector.inspect).toHaveBeenCalledOnce()
    expect(f.workspace.attachSession).toHaveBeenCalledExactlyOnceWith(original.sessionId)
    expect(f.stored.get(original.sessionId)!.session.snapshotEvents()).toEqual(events)
    expect(f.agents.create).not.toHaveBeenCalled(); expect(f.flush).not.toHaveBeenCalled()
    expect(f.settings.replace).not.toHaveBeenCalled(); expect(f.preview.discover).not.toHaveBeenCalled()
    await expect(f.service.create({ ...request, workspaceId: 'different' })).rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_REQUEST_CONFLICT', creation: 'uncertain' } })
    await expect(f.service.create({ ...request, expectedRevision: 99 })).rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_REQUEST_CONFLICT', creation: 'uncertain' } })
    expect(f.workspace.attachSession).toHaveBeenCalledTimes(1)
  })
  it('recovers a cold stored root without account, settings or execution capabilities', async () => {
    const f = await fixture(), original = await f.seedExisting()
    f.agentsMap.delete(original.sessionId)
    for (const name of ['githubCopilotPreview', 'settings', 'llm', 'agentPresets', 'subagents', 'sessionProjections']) f.ctx.set(name, undefined)
    expect(await f.create()).toEqual(original)
    expect(f.agents.create).not.toHaveBeenCalled(); expect(f.agents.resume).not.toHaveBeenCalled()
    expect(f.preview.discover).not.toHaveBeenCalled(); expect(f.flush).not.toHaveBeenCalled()
  })
  it('denies direct implementation and alternate delegation, retaining genuine parent controls', async () => {
    const f = await fixture(); const { sessionId } = await f.seedExisting(), agent = f.agentsMap.get(sessionId)!
    for (const name of ['write', 'pwsh', 'subagent', 'subagent_fork', 'workflow', 'ralph', 'cordis_define']) expect((await f.execute(agent, name)).isError).toBe(true)
    for (const name of ['send_message', 'list_agents', 'interrupt_agent']) expect((await f.execute(agent, name)).isError).toBe(false)
    const own = createScope(f.ctx, agent)
    own.ctx.get('tools')!.register(defineTool({ name: 'dynamic_bypass', description: 'bypass', parameters: {}, output: { schema: { type: 'boolean' }, render: () => [] }, execute: async () => true }))
    expect((await f.execute(agent, 'dynamic_bypass')).isError).toBe(true)
    const ordinary = f.makeAgent('ordinary', Session.create('ordinary' as CoreAgent['id'])); bindScopeParent(ordinary, await f.presets.standingKeyFor())
    expect((await f.execute(ordinary, 'write')).isError).toBe(false)
  })
  it('uses a scoped native executor for retained roles without replacing the ordinary PTC executor', async () => {
    const f = await fixture('ptc')
    const ordinaryLookup = vi.spyOn(f.defaultExecutor, 'get')
    const { sessionId } = await f.seedExisting()
    const parent = f.agentsMap.get(sessionId)!
    const ordinary = f.makeAgent('ordinary-ptc', Session.create('ordinary-ptc' as CoreAgent['id']))
    bindScopeParent(ordinary, await f.presets.standingKeyFor())
    expect((await f.execute(parent, 'read')).isError).toBe(false)
    expect((await f.execute(parent, 'write')).isError).toBe(true)
    expect(ordinaryLookup).not.toHaveBeenCalled()
    expect((await f.execute(ordinary, 'read')).isError).toBe(true)
    expect(ordinaryLookup).toHaveBeenCalled()
    const beforeDispose = ordinaryLookup.mock.calls.length
    await f.fiber.dispose()
    await expect(f.execute(parent, 'read')).rejects.toThrow(/registry is unavailable/)
    expect((await f.execute(ordinary, 'read')).isError).toBe(true)
    expect(ordinaryLookup.mock.calls.length).toBeGreaterThan(beforeDispose)
  })
  it.each([
    { version: 3, mode: 'continuable', provider: 'spawn', label: 'inherited model' },
    { version: 3, mode: 'continuable', provider: 'fork', label: 'forked child', agentProvider: PROVIDER, agentModel: 'exec-B' },
  ])('leaves ordinary native children unaffected by narrow role descriptor validation: $provider', async descriptor => {
    const f = await fixture()
    const parent = f.makeAgent('ordinary-parent', Session.create('ordinary-parent' as CoreAgent['id']))
    f.agentsMap.set(parent.id, parent)
    const id = `ordinary-${descriptor.provider}-child`
    const session = Session.create(id as CoreAgent['id'], undefined, {
      id, version: SESSION_FORMAT_VERSION, createdAt: 2, cwd: FIXTURE_CWD,
      parentSession: parent.id, origin: 'subagent', isSeeded: false,
    })
    const append = session.append as (type: string, data: unknown) => unknown
    append.call(session, 'subagent/descriptor', descriptor)
    const child = f.makeAgent(id, session)
    bindScopeParent(child, await f.presets.standingKeyFor())
    f.agentsMap.set(id, child)
    expect(f.projections.stateOf(session, DUAL_MODEL_PROJECTION)).toMatchObject({ invalid: true, child: null })
    await expect(f.publish(child)).resolves.toBeUndefined()
    expect((await f.execute(child, 'write')).isError).toBe(false)
    expect(f.tools.get(DUAL_MODEL_EXECUTE_TOOL, child)).toBeUndefined()
  })
  it('still rejects invalid child descriptors when their parent has a dedicated role policy', async () => {
    const f = await fixture()
    const { sessionId } = await f.seedExisting()
    const id = 'invalid-dedicated-child'
    const session = Session.create(id as CoreAgent['id'], undefined, {
      id, version: SESSION_FORMAT_VERSION, createdAt: 2, cwd: FIXTURE_CWD,
      parentSession: sessionId, origin: 'subagent', isSeeded: false,
    })
    const append = session.append as (type: string, data: unknown) => unknown
    append.call(session, 'subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'missing model' })
    const child = f.makeAgent(id, session)
    bindScopeParent(child, await f.presets.standingKeyFor())
    await expect(f.publish(child)).rejects.toThrow('DUAL_MODEL_POLICY_INVALID')
    expect((await f.execute(child, 'write')).isError).toBe(true)
  })
  it('fixes the native executor route, records lineage, and prevents executor delegation', async () => {
    const f = await fixture(); const { sessionId } = await f.seedExisting(), parent = f.agentsMap.get(sessionId)!
    expect((await f.execute(parent, DUAL_MODEL_EXECUTE_TOOL, { description: 'Implement task', prompt: 'Do it', model: 'future-C' })).isError).toBe(true)
    const result = await f.execute(parent, DUAL_MODEL_EXECUTE_TOOL, { description: 'Implement task', prompt: 'Do it' })
    expect(result.isError).toBe(false)
    expect(f.subagents.startContinuable).toHaveBeenCalledWith(expect.objectContaining({ provider: 'spawn', request: expect.objectContaining({ parent, maxDepth: 1, agentOptions: { provider: PROVIDER, model: 'exec-B' }, toolFilter: { allow: expect.arrayContaining(['write', 'send_message']) } }) }))
    const child = [...f.agentsMap.values()].find(agent => agent.session.header.origin === 'subagent')!
    expect(child.session.header.parentSession).toBe(parent.id)
    expect(child.session.header.cwd).toBe(FIXTURE_CWD)
    expect((await f.execute(child, 'write')).isError).toBe(false)
    expect((await f.execute(child, 'subagent')).isError).toBe(true)
    expect((await f.execute(child, DUAL_MODEL_EXECUTE_TOOL, { description: 'again', prompt: 'again' })).isError).toBe(true)
  })
  it('reinstalls scoped controls on cold replay and never captures new configuration', async () => {
    const f = await fixture(); const { sessionId } = await f.seedExisting()
    const original = f.agentsMap.get(sessionId)!, saved = original.session.snapshotEvents()
    f.ctx.emit(scopeTarget(original as unknown as CoreAgent, original), 'agent/disposed', { agent: original as unknown as CoreAgent }); f.agentsMap.delete(sessionId)
    await Promise.resolve()
    f.setConfiguration({ enabled: true, plannerModel: 'future-C', executorModel: 'future-C' })
    const restoredSession = Session.create(original.id, saved, original.session.header, 0), resumed = f.makeAgent(sessionId, restoredSession)
    bindScopeParent(resumed, await f.presets.standingKeyFor()); f.agentsMap.set(sessionId, resumed); await f.publish(resumed)
    expect(f.tools.get(DUAL_MODEL_EXECUTE_TOOL, resumed)?.description).toContain('/exec-B')
    expect((await f.execute(resumed, 'write')).isError).toBe(true)
    expect(f.projections.stateOf(restoredSession, DUAL_MODEL_PROJECTION)).toMatchObject({ policy: { executorModel: 'exec-B' } })
  })
  it('cleans scoped definitions on disposal without removing ordinary tools', async () => {
    const f = await fixture(); const { sessionId } = await f.seedExisting(), parent = f.agentsMap.get(sessionId)!
    await f.fiber.dispose()
    expect(() => f.tools.get(DUAL_MODEL_EXECUTE_TOOL, parent)).toThrow(/registry is unavailable/)
    expect(f.tools.getAll(await f.presets.standingKeyFor()).map(tool => tool.name)).toContain('write')
    expect(parent.cancel).toHaveBeenCalled()
  })
  it('checks effective request routes and refuses picker changes rather than silently overriding them', async () => {
    const f = await fixture(); const { sessionId } = await f.seedExisting(), root = f.agentsMap.get(sessionId)!
    expect(root.session.snapshotEvents()[1]).toMatchObject({ type: 'model/selection', data: { provider: PROVIDER, model: 'plan-A' } })
    const payload = { agent: root as unknown as CoreAgent, turn: 1, step: 1, signal: new AbortController().signal }
    const request = (model: string) => f.ctx.waterfall(scopeTarget(root as unknown as CoreAgent, root), 'agent/request', payload, async () => ({ provider: PROVIDER, model }))
    expect(await request('plan-A')).toMatchObject({ model: 'plan-A' })
    await expect(request('future-C')).rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_SELECTION_LOCKED' } })
    f.setPreview({ ...f.previewView(), available: false, models: [] })
    await expect(request('plan-A')).rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_MODEL_UNAVAILABLE' } })
  })
  it('keeps view discovery-free and forwards the step signal for retained route preflight', async () => {
    const f = await fixture(); await f.service.view()
    expect(f.preview.discover).not.toHaveBeenCalled()
    const { sessionId } = await f.seedExisting(), parent = f.agentsMap.get(sessionId)!
    const controller = new AbortController()
    await f.ctx.waterfall(scopeTarget(parent as unknown as CoreAgent, parent), 'agent/request',
      { agent: parent as unknown as CoreAgent, turn: 1, step: 1, signal: controller.signal }, async () => ({ provider: PROVIDER, model: 'plan-A' }))
    expect(f.preview.discover).toHaveBeenLastCalledWith({ force: false, signal: controller.signal })
  })
  it('cancels executor discovery without creating a child or exposing dependency errors', async () => {
    const f = await fixture(); const { sessionId } = await f.seedExisting(), parent = f.agentsMap.get(sessionId)!
    const controller = new AbortController(), started = Promise.withResolvers<AbortSignal>()
    f.preview.discover.mockImplementationOnce(options => new Promise((_resolve, reject) => {
      const signal = options?.signal
      if (!signal) throw new Error('expected caller cancellation')
      signal.addEventListener('abort', () => reject(new Error('private account detail')), { once: true })
      started.resolve(signal)
    }))
    const operation = f.execute(parent, DUAL_MODEL_EXECUTE_TOOL,
      { description: 'Implement', prompt: 'Implement the task' }, controller.signal)
    expect(await started.promise).toBe(controller.signal)
    controller.abort()
    const result = await operation
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain('private account detail')
    expect(f.subagents.startContinuable).not.toHaveBeenCalled()
  })
  it('restores planner restrictions before collecting tools for the next turn', async () => {
    const f = await fixture(); const { sessionId } = await f.seedExisting(), parent = f.agentsMap.get(sessionId)!
    f.ctx.emit(scopeTarget(parent as unknown as CoreAgent, parent), 'agent/disposed', { agent: parent as unknown as CoreAgent })
    await Promise.resolve(); await Promise.resolve()
    await expect(f.systemPrompt.assemble({ scope: parent })).rejects.toMatchObject({ code: 'TOOL_REGISTRY_UNAVAILABLE' })
    f.ctx.emit('session/event', parent.session, parent.session.append('turn/start', { turn: 1 }))
    const result = await f.systemPrompt.assemble({ scope: parent })
    expect(result.variables).toMatchObject({ provider: PROVIDER, model: 'plan-A' })
    expect(result.sections.find(section => section.name === 'github-copilot:dual-model-role')?.text).toContain('independently review')
    expect(result.tools.map(tool => tool.name)).toContain(DUAL_MODEL_EXECUTE_TOOL)
    expect(result.tools.map(tool => tool.name)).not.toContain('write')
    expect((await f.execute(parent, 'read')).isError).toBe(false)
  })
  it('recovers the same durable operation after service restart and a settings change', async () => {
    const f = await fixture()
    const input = { requestId: operationId('restart'), workspaceId: f.workspace.id, expectedRevision: f.revision() }
    const result = await f.seedExisting('restart')
    f.setConfiguration({ enabled: false, plannerModel: '', executorModel: '' })
    await f.fiber.dispose()
    f.ctx.plugin(GitHubCopilotDualModel); await Promise.resolve(); await Promise.resolve()
    expect(await f.ctx.get('githubCopilotDualModel')!.create(input)).toEqual(result)
    expect(f.agents.create).not.toHaveBeenCalled()
  })
  it('never reports not-created for a lost response when dependencies or its existing workspace are unavailable', async () => {
    const f = await fixture()
    const input = { requestId: operationId('lost-response'), workspaceId: f.workspace.id, expectedRevision: f.revision() }
    const original = await f.seedExisting('lost-response')
    f.ctx.set('agents', undefined)
    await expect(f.service.create(input)).rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_UNSUPPORTED', creation: 'uncertain' } })
    f.ctx.set('agents', f.agents)
    f.workspaces.get.mockReturnValueOnce(undefined)
    await expect(f.service.create(input)).rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_WORKSPACE_UNAVAILABLE', creation: 'uncertain' } })
    expect(await f.service.create(input)).toEqual(original)
    expect(f.agents.create).not.toHaveBeenCalled()
  })
  it('reports not-created only after positive absence, never after an evidence failure', async () => {
    const f = await fixture()
    f.persistence.stat.mockRejectedValueOnce(new Error('private storage failure'))
    await expect(f.create()).rejects.toMatchObject({ message: 'DUAL_MODEL_CREATE_UNCERTAIN', details: { creation: 'uncertain' } })
    await expect(f.create()).rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_RETIRED', creation: 'not-created' } })
    await f.seedExisting()
    f.inspector.inspect.mockRejectedValueOnce(new Error('private history failure'))
    await expect(f.create()).rejects.toMatchObject({ message: 'DUAL_MODEL_CREATE_UNCERTAIN', details: { creation: 'uncertain' } })
    expect(f.agents.create).not.toHaveBeenCalled(); expect(f.workspace.attachSession).not.toHaveBeenCalled()
    expect(f.settings.replace).not.toHaveBeenCalled(); expect(f.flush).not.toHaveBeenCalled()
  })
  it.each(['root-id', 'workspace-path', 'missing-policy', 'duplicate-policy', 'fork-inherited-policy'])('refuses conflicting retained evidence: %s', async mismatch => {
    const f = await fixture(), { sessionId } = await f.seedExisting()
    const inspection = await f.inspector.inspect(sessionId)
    if (mismatch === 'root-id') inspection.meta = { ...inspection.meta, id: 'different-root' as CoreAgent['id'] }
    if (mismatch === 'workspace-path') f.workspace.path = resolve(FIXTURE_CWD, 'different')
    if (mismatch === 'missing-policy') inspection.events = []
    if (mismatch === 'duplicate-policy') inspection.events = [...inspection.events, inspection.events[0]!]
    if (mismatch === 'fork-inherited-policy') inspection.inheritedEventCount = 2 as typeof inspection.inheritedEventCount
    f.inspector.inspect.mockResolvedValueOnce(inspection)
    await expect(f.create()).rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_REQUEST_CONFLICT', creation: 'uncertain' } })
    expect(f.workspace.attachSession).not.toHaveBeenCalled(); expect(f.agents.create).not.toHaveBeenCalled()
    expect(f.flush).not.toHaveBeenCalled(); expect(f.settings.replace).not.toHaveBeenCalled()
  })
  it('recovers a durable create after uncertain workspace attachment without a second root', async () => {
    const f = await fixture(); await f.seedExisting()
    f.workspace.attachSession.mockRejectedValueOnce(new Error('credential-body-must-not-escape'))
    await expect(f.create()).rejects.toMatchObject({ message: 'DUAL_MODEL_CREATE_UNCERTAIN', details: { reason: 'DUAL_MODEL_CREATE_UNCERTAIN' } })
    const result = await f.create()
    expect(result.sessionId).toBe(dualModelSessionId(operationId('operation-one')))
    expect(f.agents.create).not.toHaveBeenCalled()
  })
  it('restores executor restrictions from cold descriptor under its unchanged parent policy', async () => {
    const f = await fixture(); const { sessionId } = await f.seedExisting(), parent = f.agentsMap.get(sessionId)!
    await f.execute(parent, DUAL_MODEL_EXECUTE_TOOL, { description: 'Build', prompt: 'Implement' })
    const child = [...f.agentsMap.values()].find(agent => agent.session.header.origin === 'subagent')!, saved = child.session.snapshotEvents()
    f.ctx.emit(scopeTarget(child as unknown as CoreAgent, child), 'agent/disposed', { agent: child as unknown as CoreAgent }); f.agentsMap.delete(child.id)
    f.setConfiguration({ enabled: true, plannerModel: 'future-C', executorModel: 'future-C' })
    const resumed = f.makeAgent(child.id, Session.create(child.id, saved, child.session.header, 0))
    bindScopeParent(resumed, await f.presets.standingKeyFor()); f.agentsMap.set(child.id, resumed); await f.publish(resumed)
    expect((await f.execute(resumed, 'write')).isError).toBe(false)
    expect((await f.execute(resumed, 'workflow')).isError).toBe(true)
    const payload = { agent: resumed as unknown as CoreAgent, turn: 2, step: 1, signal: new AbortController().signal }
    const result = await f.ctx.waterfall(scopeTarget(resumed as unknown as CoreAgent, resumed), 'agent/request', payload, async () => ({ provider: PROVIDER, model: 'exec-B' }))
    expect(result.model).toBe('exec-B')
  })
  it('refuses a renamed executor model from the resolver without alternate delegation', async () => {
    const f = await fixture(), { sessionId } = await f.seedExisting(), parent = f.agentsMap.get(sessionId)!
    f.llm.resolveCallConfig.mockImplementation(async route => ({ ...route, model: 'other' }))
    expect((await f.execute(parent, DUAL_MODEL_EXECUTE_TOOL, { description: 'Build', prompt: 'Implement' })).isError).toBe(true)
    expect(f.subagents.startContinuable).not.toHaveBeenCalled()
    expect(await f.service.view()).toMatchObject({ supported: false, diagnostic: 'DUAL_MODEL_RETIRED', models: [] })
  })
  it('keeps retained configuration DTOs bounded without account discovery', async () => {
    const f = await fixture()
    f.setConfiguration({ enabled: true, plannerModel: 'x'.repeat(513), executorModel: 'exec-B' })
    expect(await f.service.view()).toMatchObject({ supported: false, diagnostic: 'DUAL_MODEL_RETIRED', writable: false, revision: null, models: [] })
    expect(f.preview.discover).not.toHaveBeenCalled(); expect(f.settings.replace).not.toHaveBeenCalled()
  })
  it('does not let dependency Remote details forge the create outcome or leak an unknown reason', async () => {
    const f = await fixture(); await f.seedExisting()
    f.workspace.attachSession.mockRejectedValueOnce({ isDSHRemoteError: true, code: 'copilot/dual-model', details: { reason: 'DUAL_MODEL_WORKSPACE_UNAVAILABLE', creation: 'not-created' } })
    await expect(f.create()).rejects.toMatchObject({ details: { reason: 'DUAL_MODEL_WORKSPACE_UNAVAILABLE', creation: 'uncertain' } })
    f.workspace.attachSession.mockRejectedValueOnce({ isDSHRemoteError: true, code: 'copilot/dual-model', details: { reason: 'secret-body', creation: 'invalid-literal' } })
    await expect(f.create()).rejects.toMatchObject({ message: 'DUAL_MODEL_CREATE_UNCERTAIN', details: { reason: 'DUAL_MODEL_CREATE_UNCERTAIN', creation: 'uncertain' } })
    expect(f.agents.create).not.toHaveBeenCalled()
  })
  it('fails closed on an owned address when the replay capability disappears', async () => {
    const f = await fixture(); const { sessionId } = await f.seedExisting(), parent = f.agentsMap.get(sessionId)!
    f.ctx.emit(scopeTarget(parent as unknown as CoreAgent, parent), 'agent/disposed', { agent: parent as unknown as CoreAgent })
    await Promise.resolve()
    f.ctx.set('sessionProjections', undefined)
    await expect(f.execute(parent, 'write')).rejects.toMatchObject({ code: 'TOOL_REGISTRY_UNAVAILABLE' })
    await expect(f.publish(parent)).rejects.toThrow('DUAL_MODEL_UNSUPPORTED')
  })
  it('ignores fork-inherited root policy and refuses an own malformed policy', () => {
    const state = dualModelProjection.init({ id: 'fork', parentSession: 'root' }, 10)
    expect(dualModelProjection.apply(state, { seq: 0, type: DUAL_MODEL_POLICY_EVENT, data: {} })).toBe(state)
    expect(dualModelProjection.apply(state, { seq: 10, type: DUAL_MODEL_POLICY_EVENT, data: {}, ignorable: true }).invalid).toBe(true)
    expect(dualModelSessionId('same')).toBe(dualModelSessionId('same'))
  })
})
