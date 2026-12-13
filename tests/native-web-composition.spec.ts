import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { composeEntries, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createTestSession, TestMemorySessionData } from './session-fixture.ts'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistryPlugin from '@deepseek-ai/dsh-tool-registry-native'
import { applyWebSearchTool } from '@deepseek-ai/dsh-tool-web'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { WebRuntime } from '@deepseek-ai/dsh-web'
import * as Copilot from '../src/index.ts'
import { GITHUB_COPILOT_PREVIEW_PROVIDER_ID, GITHUB_COPILOT_PROVIDER_ID } from '../src/copilot-identity.ts'
import type { InlineConfig } from '../src/config.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

const config: InlineConfig = {
  enabled: true, providers: [], includeSources: true, stripServerTools: true,
  idleTimeoutMs: 300_000, probe: true, probeTimeoutMs: 30_000,
}

describe('native web ownership', () => {
  it('leaves the configured native web entry unchanged in the plugin overlay', () => {
    const web = { id: 'web', name: '@deepseek-ai/dsh-web', config: { searchProvider: 'native', fetchProvider: 'http' } }
    const result = composeEntries([
      [{ insert: [web] }],
      loadOverlayPatches('fixture', join(process.cwd(), 'cordis.patch.yml')),
    ])
    expect(result.find(entry => entry.id === 'web')).toEqual(web)
    expect(result.filter(entry => entry.id?.startsWith('github-copilot')).map(entry => entry.id))
      .toEqual(['github-copilot'])
  })

  it('preserves implicit native search selection before, during and after plugin activation', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    const mutate = vi.fn(async () => { throw new Error('unexpected fixture settings mutation') })
    const pluginSettings = { continuationDefaultHistory: [{ enabled: true, changedAt: 1 }] }
    await ctx.plugin(TestMemorySessionData)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin({ apply(owner) {
      new AgentRegistry(owner)
      owner.plugin(SystemPrompt, {})
      owner.provide('credentials', {
        describeRecord: async () => ({ configured: false, writable: true }),
        readRecord: async () => undefined,
        listRecords: async () => [],
        modifyRecord: async () => { throw new Error('unexpected fixture credential mutation') },
        deleteRecord: async () => { throw new Error('unexpected fixture credential deletion') },
      })
      owner.provide('settings', {
        get: (namespace: string) => namespace === 'github-copilot' ? pluginSettings : undefined,
        describe: () => [{ ns: 'github-copilot', revision: 1, value: pluginSettings }],
        mutate,
      })
      owner.provide('agentDefaultModel', {
        currentSelection: () => ({ provider: 'github-copilot', model: 'native-model' }),
      })
    } })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(AuthorizationService)
    await ctx.plugin(WebRuntime, { searchProvider: undefined, fetchProvider: undefined })
    const result = { content: 'native answer', sources: [], truncated: false }
    const search = vi.fn(async () => result)
    await ctx.plugin({ inject: ['web'], apply(owner) {
      owner.web.registerSearchProvider({ id: 'native', available: () => true, search })
    } })
    const request = { query: 'current information' }
    await expect(ctx.web.search(request)).resolves.toEqual(result)

    const plugin = ctx.plugin(Copilot, config)
    await plugin
    await vi.waitFor(() => expect(ctx.get('githubCopilotAuthorization')).toBeDefined())
    await expect(ctx.web.search(request)).resolves.toEqual(result)
    await plugin.dispose()
    await expect(ctx.web.search(request)).resolves.toEqual(result)

    expect(search).toHaveBeenCalledTimes(3)
    expect(mutate).not.toHaveBeenCalled()
  })

  it('keeps native web tool execution for a Copilot Agent before and after plugin disposal', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(TestMemorySessionData)
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin({ apply(owner) {
      new AgentRegistry(owner)
      owner.plugin(SystemPrompt, {})
      owner.provide('credentials', {
        describeRecord: async () => ({ configured: false, writable: true }),
        readRecord: async () => undefined,
        listRecords: async () => [],
        modifyRecord: async () => undefined,
        deleteRecord: async () => undefined,
      })
      owner.provide('settings', {
        get: (namespace: string) => namespace === 'github-copilot' ? {} : undefined,
        describe: () => [{ ns: 'github-copilot', revision: 1, value: {} }],
        mutate: async () => undefined,
      })
      owner.provide('agentDefaultModel', {
        currentSelection: () => ({ provider: GITHUB_COPILOT_PREVIEW_PROVIDER_ID, model: 'account-model' }),
      })
    } })
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(AuthorizationService)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistryPlugin)
    await ctx.plugin(WebRuntime, { searchProvider: 'native', fetchProvider: undefined })
    let searchReady = true
    const ready = vi.fn(async () => searchReady)
    const search = vi.fn(async () => ({ content: 'native answer', sources: [], truncated: false }))
    await ctx.plugin({ inject: ['web'], apply(owner) {
      owner.web.registerSearchProvider({ id: 'native', available: () => true, ready, search })
    } })
    const session = createTestSession(SessionId('copilot-agent'), undefined, undefined, undefined, ctx.get('sessionData'))
    session.append('request/header', { header: {
      config: { provider: GITHUB_COPILOT_PREVIEW_PROVIDER_ID, model: 'account-model' },
    }, reason: 'initial' })
    const agent = {
      id: 'copilot-agent',
      session,
      model: { current: () => ({ provider: GITHUB_COPILOT_PREVIEW_PROVIDER_ID, model: 'account-model' }) },
    } as unknown as Agent
    const scope = createScope(ctx, agent)
    await ctx.plugin({ inject: ['tools', 'web', 'systemPrompt', 'agents'], apply(owner) {
      applyWebSearchTool(owner, 2, 2, 800, 60_000, () => false)
    } })
    await ctx.agents.register(agent)
    await ctx.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'startup' })
    const plugin = ctx.plugin(Copilot, config)
    await plugin
    await vi.waitFor(() => expect(ctx.get('githubCopilotAuthorization')).toBeDefined())
    await expect(ctx.web.searchReady(GITHUB_COPILOT_PREVIEW_PROVIDER_ID)).resolves.toBe(true)
    expect(ctx.get('githubCopilotSearchRouter')).toBeUndefined()
    const next = vi.fn(async () => ({ kind: 'enter' as const, messages: [] }))
    await expect(Reflect.apply(ctx.waterfall, ctx, [scope, 'agent/pre-step', {
      agent, turn: 1, step: 1, messages: [], signal: new AbortController().signal,
    }, next])).resolves.toEqual({ kind: 'enter', messages: [] })
    expect(next).toHaveBeenCalledOnce()
    const accounts = ctx.get('githubCopilotSessionAccounts')
    expect(accounts?.turns.current(agent.session)).toBeUndefined()
    const signal = new AbortController().signal
    await expect(Reflect.apply(ctx.waterfall, ctx, [scope, 'agent/pre-step', {
      agent, turn: 1, step: 1, messages: [], signal,
      modelSelection: { provider: GITHUB_COPILOT_PREVIEW_PROVIDER_ID, model: 'account-model' },
    }, next])).resolves.toEqual({ kind: 'enter', messages: [] })
    expect(accounts?.requestBinding(signal).accountId).toBe('canonical')
    await expect(Reflect.apply(ctx.waterfall, ctx, [scope, 'agent/pre-step', {
      agent, turn: 1, step: 1, messages: [], signal, modelSelection: null,
    }, next])).rejects.toThrow('COPILOT_PRE_STEP_MODEL_SELECTION_INVALID')
    await expect(Reflect.apply(ctx.waterfall, ctx, [scope, 'agent/pre-step', {
      agent, turn: 1, step: 1, messages: [], signal,
      modelSelection: { provider: GITHUB_COPILOT_PREVIEW_PROVIDER_ID, model: '' },
    }, next])).rejects.toThrow('COPILOT_PRE_STEP_MODEL_SELECTION_INVALID')
    expect(next).toHaveBeenCalledTimes(2)
    const nativeSession = createTestSession(SessionId('native-copilot-agent'), undefined, undefined, undefined, ctx.get('sessionData'))
    nativeSession.append('request/header', { header: {
      config: { provider: GITHUB_COPILOT_PROVIDER_ID, model: 'native-model' },
    }, reason: 'initial' })
    nativeSession.append('request/context', { provider: GITHUB_COPILOT_PROVIDER_ID, model: 'native-model' })
    const nativeAgent = {
      id: 'native-copilot-agent',
      session: nativeSession,
      model: { current: () => ({ provider: GITHUB_COPILOT_PROVIDER_ID, model: 'native-model' }) },
    } as unknown as Agent
    const nativeScope = createScope(ctx, nativeAgent)
    searchReady = false
    await ctx.agents.register(nativeAgent)
    await ctx.serial(scopeTarget(nativeAgent, nativeAgent), 'agent/created', { agent: nativeAgent, source: 'startup' })
    expect(ctx.tools.get('web_search', nativeAgent)).toBeUndefined()
    expect(ready).toHaveBeenLastCalledWith(GITHUB_COPILOT_PROVIDER_ID)
    expect(search).not.toHaveBeenCalled()
    searchReady = true
    ctx.emit('web/providers-changed')
    await vi.waitFor(() => expect(ctx.tools.get('web_search', nativeAgent)).toBeDefined())
    const run = (callId: string, targetAgent: Agent = agent) => ctx.agents.withInitiator(targetAgent, async () => {
      const requestSignal = new AbortController().signal
      const batch = await ctx.tools.execute({ agent: targetAgent, signal: requestSignal,
        calls: [{ type: 'tool-call', id: ToolCallId(callId), name: 'web_search',
          arguments: JSON.stringify({ queries: ['current information'] }) }] })
      if (batch.results.length !== 1) throw new Error('expected one native web result')
      return batch.results[0]!.result
    })
    const before = await run('before-dispose')
    expect(before.isError, JSON.stringify(before)).toBe(false)
    const nativeBefore = await run('native-before-dispose', nativeAgent)
    expect(nativeBefore.isError, JSON.stringify(nativeBefore)).toBe(false)
    expect(search).toHaveBeenNthCalledWith(2, expect.objectContaining({
      query: 'current information', llmProvider: GITHUB_COPILOT_PROVIDER_ID,
    }), expect.any(AbortSignal))
    await plugin.dispose()
    await expect(ctx.web.searchReady(GITHUB_COPILOT_PREVIEW_PROVIDER_ID)).resolves.toBe(true)
    const after = await run('after-dispose')
    expect(after.isError, JSON.stringify(after)).toBe(false)
    const nativeAfter = await run('native-after-dispose', nativeAgent)
    expect(nativeAfter.isError, JSON.stringify(nativeAfter)).toBe(false)
    expect(search).toHaveBeenNthCalledWith(4, expect.objectContaining({
      query: 'current information', llmProvider: GITHUB_COPILOT_PROVIDER_ID,
    }), expect.any(AbortSignal))
    expect(search).toHaveBeenCalledTimes(4)
    await scope.dispose()
  })
})
