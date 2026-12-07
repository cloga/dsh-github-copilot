import { describe, expect, it } from 'vitest'
import {
  ensureV1Base,
  GITHUB_COPILOT_CREDENTIAL_KEY,
  resolveCandidates,
  sameCandidates,
  SearchPlan,
  siblingCandidates,
} from '../src/plan.ts'
import type { ProbeOutcome } from '../src/probe.ts'
import { deepseekRoute, makeCandidate } from './helpers.ts'
import { Context } from '@deepseek-ai/cordis'

function fakeContext(services: Record<string, unknown>): Context {
  const ctx = new Context()
  ctx.get = ((name: string) => services[name]) as typeof ctx.get
  return ctx
}

const planConfig = { probe: true, probeTimeoutMs: 1_000 }

function copilotContext(model = 'gpt-6.2-sol', profile: Record<string, unknown> = {}) {
  return fakeContext({
    agents: { currentInitiator: () => ({ session: { requestHeader: () => ({ config: { provider: 'github-copilot', model } }) } }) },
    settings: { get: () => ({ providers: { 'github-copilot': profile } }) },
  })
}

describe('Copilot candidate resolution', () => {
  it('normalizes Anthropic roots to a v1 endpoint base', () => {
    expect(ensureV1Base('https://api.individual.githubcopilot.com')).toBe(
      'https://api.individual.githubcopilot.com/v1',
    )
  })

  it('uses a Copilot Responses route without deriving gateway siblings', () => {
    expect(siblingCandidates(deepseekRoute({
      provider: 'github-copilot',
      model: 'gpt-6.2-sol',
      api: 'openai-responses',
      baseURL: 'https://api.individual.githubcopilot.com',
    }))).toEqual([{
      protocol: 'openai-responses',
      baseURL: 'https://api.individual.githubcopilot.com',
    }])
  })

  it('refuses non-Copilot routes', () => {
    expect(siblingCandidates(deepseekRoute({ provider: 'openai' }))).toEqual([])
    expect(resolveCandidates(fakeContext({
      agents: { currentInitiator: () => ({ session: { requestHeader: () => ({ config: { provider: 'openai', model: 'gpt-6.2-sol' } }) } }) },
      settings: { get: () => ({ providers: { openai: {} } }) },
    }), planConfig)).toEqual([])
  })

  it('inherits model, endpoint, protocol, credential record, and catalog headers', () => {
    const [candidate] = resolveCandidates(copilotContext(), planConfig)
    expect(candidate).toMatchObject({
      protocol: 'openai-responses',
      baseURL: 'https://api.individual.githubcopilot.com',
      model: 'gpt-6.2-sol',
      apiKeyEnv: GITHUB_COPILOT_CREDENTIAL_KEY,
      webSearchToolType: 'web_search',
      headers: {
        'Copilot-Integration-Id': 'vscode-chat',
      },
    })
  })

  it('uses managed account endpoint evidence rather than unsupported canonical model-entry overrides', () => {
    expect(resolveCandidates(copilotContext('gpt-4.1', {
      models: [{ id: 'gpt-4.1', api: 'openai-responses' }],
    }), planConfig)).toEqual([])
    const managed = fakeContext({
      agents: { currentInitiator: () => ({ session: { requestHeader: () => ({ config: { provider: 'github-copilot-preview', model: 'future-lab-r17' } }) } }) },
      githubCopilotPreview: {
        getView: () => ({ provider: 'github-copilot-preview' }),
        routeFacts: () => ({ api: 'openai-responses', baseURL: 'https://api.individual.githubcopilot.com' }),
      },
    })
    expect(resolveCandidates(managed, planConfig)).toEqual([
      expect.objectContaining({ protocol: 'openai-responses',
        baseURL: 'https://api.individual.githubcopilot.com', model: 'future-lab-r17' }),
    ])
  })

  it('fails closed for a Copilot model whose catalog protocol cannot host search', () => {
    expect(resolveCandidates(copilotContext('gpt-4.1'), planConfig)).toEqual([])
  })

  it('excludes a model-level Completions route and admits a model-level Responses route', () => {
    const mixedRoute = {
      models: [
        { id: 'gemini-3.6-flash', api: 'openai-completions' },
        { id: 'gpt-5.6-sol', api: 'openai-responses' },
      ],
    }
    expect(resolveCandidates(copilotContext('gemini-3.6-flash', mixedRoute), planConfig)).toEqual([])
    expect(resolveCandidates(copilotContext('gpt-5.6-sol', mixedRoute), planConfig)).toEqual([
      expect.objectContaining({
        protocol: 'openai-responses',
        model: 'gpt-5.6-sol',
        webSearchToolType: 'web_search',
      }),
    ])
  })
})

describe('SearchPlan', () => {
  it('selects the first probe-supported candidate and preserves its tool spelling', async () => {
    const first = makeCandidate('openai-responses')
    const second = makeCandidate('anthropic-messages')
    const verdicts: ProbeOutcome[] = [
      { supported: false, detail: 'refused' },
      { supported: true, detail: 'ok' },
    ]
    const plan = new SearchPlan([first, second], async () => verdicts.shift()!, true)
    await expect(plan.settle()).resolves.toEqual(second)
    expect(plan.chosenCandidate()).toEqual(second)
  })

  it('surfaces a named unsupported error when no Copilot search candidate exists', async () => {
    const plan = new SearchPlan([], async () => ({ supported: false, detail: 'unused' }), true)
    await expect(plan.settle()).rejects.toEqual(expect.objectContaining({
      code: 'WEB_PROVIDER_UNAVAILABLE',
    }))
    expect(plan.failureReason()).toContain('GitHub Copilot hosted search is unavailable')
  })

  it('compares static provider headers as part of candidate identity', () => {
    const base = makeCandidate('openai-responses', { headers: { A: 'one' } })
    expect(sameCandidates([base], [{ ...base, headers: { A: 'one' } }])).toBe(true)
    expect(sameCandidates([base], [{ ...base, headers: { A: 'two' } }])).toBe(false)
  })
})
