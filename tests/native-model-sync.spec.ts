import { describe, expect, it } from 'vitest'
import type { AccountModelDescriptor } from '../src/account-model-catalog.ts'
import {
  matchesNativeModelProfile, planNativeModelSync, planNativeModelSyncRouteApi,
} from '../src/native-model-sync.ts'

function accountModel(id: string): AccountModelDescriptor {
  return {
    id, name: `Account ${id}`, api: 'openai-responses', contextWindow: 131_072,
    maxInputTokens: 64_000, maxTokens: 8_192, input: ['text', 'image'],
    reasoning: { advertisedEfforts: ['high'], unmappedEfforts: [] },
    evidence: {
      endpoints: ['/responses'], unsupportedEndpointCount: 0, selectedEndpoint: '/responses',
      apiSource: 'advertised-native', policySource: 'server-enabled',
      contextWindowSource: 'max_context_window_tokens', visionSupportKnown: true,
      reasoningEffortsKnown: true, visionMediaTypes: ['image/png'],
    },
  }
}

describe('planNativeModelSync', () => {
  it('syncs verified model capabilities for all enabled account models without skipping', () => {
    const result = planNativeModelSync({
      accountModels: [accountModel('existing'), accountModel('new'), accountModel('excluded')],
      excludedModelIds: new Set(['excluded']),
      currentModels: [{ id: 'existing', maxTokens: 4_096 }, { id: 'removed' }],
      currentModelsUseCatalog: false,
      nativeCatalog: ['existing', 'new', 'excluded'].map(id => ({ id, api: 'openai-responses' })),
    })

    expect(result).toEqual({
      enabledCount: 2, syncableCount: 2,
      models: [
        {
          id: 'existing', name: 'Account existing', contextWindow: 131_072, maxTokens: 8_192,
          input: ['text', 'image'], reasoningEfforts: { high: 'high' },
        },
        {
          id: 'new', name: 'Account new', contextWindow: 131_072, maxTokens: 8_192,
          input: ['text', 'image'], reasoningEfforts: { high: 'high' },
        },
      ],
      outputTokenDefaults: [
        { id: 'existing', maxTokens: 8_192 },
        { id: 'new', maxTokens: 8_192 },
      ],
      addedIds: ['new'], removedIds: ['removed'], updatedIds: ['existing'], skipped: [], nativeCatalogMissingIds: [],
    })
  })

  describe('planNativeModelSyncRouteApi', () => {
    it('sets one route API for missing catalog IDs only when account and existing native APIs agree', () => {
      expect(planNativeModelSyncRouteApi({
        accountModels: [accountModel('known'), accountModel('future')],
        models: [{ id: 'known' }, { id: 'future' }],
        currentApi: undefined,
        nativeCatalog: [{ id: 'known', api: 'openai-responses' }],
      })).toEqual({ state: 'ready', api: 'openai-responses', changed: true })
    })

    it('does not set a route API for a fully native mixed-protocol list', () => {
      expect(planNativeModelSyncRouteApi({
        accountModels: [accountModel('responses'), {
          ...accountModel('messages'), api: 'anthropic-messages',
        }],
        models: [{ id: 'responses' }, { id: 'messages' }],
        currentApi: undefined,
        nativeCatalog: [
          { id: 'responses', api: 'openai-responses' },
          { id: 'messages', api: 'anthropic-messages' },
        ],
      })).toEqual({ state: 'ready', changed: false })
    })

    it('selects a deterministic primary route API and discloses protocol-dispatched models when protocols are mixed', () => {
      const models = [{ id: 'known' }, { id: 'future' }]
      const nativeCatalog = [{ id: 'known', api: 'openai-responses' }]
      expect(planNativeModelSyncRouteApi({
        accountModels: [accountModel('known'), { ...accountModel('future'), api: 'anthropic-messages' }],
        models, currentApi: undefined, nativeCatalog,
      })).toEqual({
        state: 'ready', api: 'openai-responses', changed: true, protocolDispatchedIds: ['future'],
      })
      expect(planNativeModelSyncRouteApi({
        accountModels: [
          accountModel('responses-1'),
          accountModel('responses-2'),
          { ...accountModel('gemini-4-neon'), api: 'openai-completions' },
        ],
        models: [{ id: 'responses-1' }, { id: 'responses-2' }, { id: 'gemini-4-neon' }],
        currentApi: undefined,
        nativeCatalog: [{ id: 'responses-1', api: 'openai-responses' }],
      })).toEqual({
        state: 'ready', api: 'openai-responses', changed: true, protocolDispatchedIds: ['gemini-4-neon'],
      })
    })

    it('preserves a supported configured route API with protocol dispatch disclosure and blocks unsupported route APIs', () => {
      const input = {
        accountModels: [
          accountModel('known'),
          { ...accountModel('gemini-4-neon'), api: 'openai-completions' as const },
        ],
        models: [{ id: 'known' }, { id: 'gemini-4-neon' }],
        nativeCatalog: [{ id: 'known', api: 'openai-responses' }],
      }
      expect(planNativeModelSyncRouteApi({ ...input, currentApi: 'openai-responses' }))
        .toEqual({ state: 'ready', changed: false, protocolDispatchedIds: ['gemini-4-neon'] })
      expect(planNativeModelSyncRouteApi({
        accountModels: [accountModel('known'), accountModel('future')],
        models: [{ id: 'known' }, { id: 'future' }],
        nativeCatalog: [{ id: 'known', api: 'openai-responses' }],
        currentApi: 'openai-responses',
      })).toEqual({ state: 'ready', changed: false })
      expect(planNativeModelSyncRouteApi({ ...input, currentApi: 'unsupported-protocol' }))
        .toMatchObject({ state: 'blocked', code: 'NATIVE_MODEL_SYNC_ROUTE_API_CONFLICT', changed: false })
    })
  })

  it('does not reject native entries for narrower input, image formats or unavailable account reasoning controls', () => {
    const models: AccountModelDescriptor[] = [
      accountModel('bounded-input'),
      { ...accountModel('unknown-input'), maxInputTokens: undefined },
      { ...accountModel('unknown-reasoning'), reasoning: { advertisedEfforts: [], unmappedEfforts: [] },
        evidence: { ...accountModel('unknown-reasoning').evidence, reasoningEffortsKnown: undefined } },
      { ...accountModel('native-thinking'), reasoning: {
        advertisedEfforts: ['future'], unmappedEfforts: ['future'], adaptiveThinking: true,
      } },
    ]
    const result = planNativeModelSync({
      accountModels: models, excludedModelIds: new Set(),
      currentModels: [], currentModelsUseCatalog: false,
      nativeCatalog: models.map(({ id }) => ({ id, api: 'openai-responses' })),
    })

    expect(result.models).toEqual([
      {
        id: 'bounded-input', name: 'Account bounded-input', contextWindow: 131_072, maxTokens: 8_192,
        input: ['text', 'image'], reasoningEfforts: { high: 'high' },
      },
      {
        id: 'unknown-input', name: 'Account unknown-input', contextWindow: 131_072, maxTokens: 8_192,
        input: ['text', 'image'], reasoningEfforts: { high: 'high' },
      },
      {
        id: 'unknown-reasoning', name: 'Account unknown-reasoning', contextWindow: 131_072, maxTokens: 8_192,
        input: ['text', 'image'],
      },
      {
        id: 'native-thinking', name: 'Account native-thinking', contextWindow: 131_072, maxTokens: 8_192,
        input: ['text', 'image'],
      },
    ])
    expect(result.skipped).toEqual([])
    expect(result.outputTokenDefaults).toEqual(models.map(({ id }) => ({ id, maxTokens: 8_192 })))
  })

  it('omits maxTokens when headroom would be non-positive, omits unknown vision/reasoning, and maps protocol-aware reasoning efforts', () => {
    const models: AccountModelDescriptor[] = [
      { ...accountModel('tight-headroom'), contextWindow: 128_000, maxTokens: 64_000 },
      { ...accountModel('exact-boundary'), contextWindow: 128_000, maxTokens: 62_464 },
      { ...accountModel('safe-headroom'), contextWindow: 128_000, maxTokens: 62_463 },
      {
        ...accountModel('unknown-vision'),
        input: ['text'],
        evidence: { ...accountModel('unknown-vision').evidence, visionSupportKnown: undefined },
      },
      {
        ...accountModel('with-off'),
        reasoning: { advertisedEfforts: ['off', 'low', 'high'], unmappedEfforts: [] },
      },
      {
        ...accountModel('explicit-non-reasoning'),
        reasoning: { advertisedEfforts: [], unmappedEfforts: [] },
      },
      {
        ...accountModel('off-only-non-reasoning'),
        reasoning: { advertisedEfforts: ['off'], unmappedEfforts: [] },
      },
      {
        ...accountModel('anthropic-adaptive'),
        api: 'anthropic-messages',
        reasoning: { advertisedEfforts: ['off', 'minimal', 'low', 'high', 'max'], unmappedEfforts: [], adaptiveThinking: true },
        evidence: { ...accountModel('anthropic-adaptive').evidence, endpoints: ['/v1/messages'], selectedEndpoint: '/v1/messages' },
      },
      {
        ...accountModel('anthropic-no-adaptive'),
        api: 'anthropic-messages',
        reasoning: { advertisedEfforts: ['low', 'high'], unmappedEfforts: [] },
        evidence: { ...accountModel('anthropic-no-adaptive').evidence, endpoints: ['/v1/messages'], selectedEndpoint: '/v1/messages' },
      },
    ]
    const result = planNativeModelSync({
      accountModels: models, excludedModelIds: new Set(),
      currentModels: [], currentModelsUseCatalog: false,
      nativeCatalog: [],
    })

    const byId = new Map(result.models.map(model => [model.id, model]))
    expect(byId.get('tight-headroom')).not.toHaveProperty('maxTokens')
    expect(byId.get('exact-boundary')).not.toHaveProperty('maxTokens')
    expect(byId.get('safe-headroom')?.maxTokens).toBe(62_463)
    expect(result.outputTokenDefaults.map(item => item.id)).toEqual([
      'safe-headroom', 'unknown-vision', 'with-off', 'explicit-non-reasoning',
      'off-only-non-reasoning', 'anthropic-adaptive', 'anthropic-no-adaptive',
    ])
    expect(byId.get('unknown-vision')).not.toHaveProperty('input')
    expect(byId.get('with-off')?.reasoningEfforts).toEqual({ off: null, low: 'low', high: 'high' })
    expect(byId.get('explicit-non-reasoning')?.reasoningEfforts).toBe(false)
    expect(byId.get('off-only-non-reasoning')?.reasoningEfforts).toBe(false)
    expect(byId.get('anthropic-adaptive')?.reasoningEfforts).toEqual({ off: null, low: 'low', high: 'high', max: 'max' })
    expect(byId.get('anthropic-no-adaptive')).not.toHaveProperty('reasoningEfforts')
  })

  it('syncs verified capabilities across mixed-protocol models without skipping catalog entries', () => {
    const result = planNativeModelSync({
      accountModels: [accountModel('responses'), { ...accountModel('messages'), api: 'anthropic-messages', reasoning: { advertisedEfforts: [], unmappedEfforts: [] } }],
      excludedModelIds: new Set(), currentModels: [], currentModelsUseCatalog: true,
      nativeCatalog: [
        { id: 'responses', api: 'openai-responses' },
        { id: 'messages', api: 'anthropic-messages' },
      ],
    })

    expect(result.models).toEqual([
      {
        id: 'responses', name: 'Account responses', contextWindow: 131_072, maxTokens: 8_192,
        input: ['text', 'image'], reasoningEfforts: { high: 'high' },
      },
      {
        id: 'messages', name: 'Account messages', contextWindow: 131_072, maxTokens: 8_192,
        input: ['text', 'image'], reasoningEfforts: false,
      },
    ])
    expect(result.updatedIds).toEqual(['responses', 'messages'])
    expect(result.skipped).toEqual([])
  })

  it('includes unknown native IDs with an advisory instead of filtering them or inventing defaults', () => {
    const unknownVision: AccountModelDescriptor = {
      ...accountModel('not-in-native-catalog'),
      input: ['text'],
      reasoning: { advertisedEfforts: [], unmappedEfforts: [] },
      evidence: {
        ...accountModel('not-in-native-catalog').evidence,
        visionSupportKnown: undefined,
        reasoningEffortsKnown: undefined,
      },
    }
    const result = planNativeModelSync({
      accountModels: [accountModel('known'), unknownVision],
      excludedModelIds: new Set(), currentModels: [], currentModelsUseCatalog: true,
      nativeCatalog: [{ id: 'known', api: 'openai-responses' }],
    })

    expect(result.models).toEqual([
      {
        id: 'known', name: 'Account known', contextWindow: 131_072, maxTokens: 8_192,
        input: ['text', 'image'], reasoningEfforts: { high: 'high' },
      },
      {
        id: 'not-in-native-catalog', name: 'Account not-in-native-catalog',
        contextWindow: 131_072, maxTokens: 8_192,
      },
    ])
    expect(result.nativeCatalogMissingIds).toEqual(['not-in-native-catalog'])
    expect(result.skipped).toEqual([])
  })

  it('submits every enabled ID even when none is in the native catalog', () => {
    const result = planNativeModelSync({
      accountModels: [accountModel('future')], excludedModelIds: new Set(),
      currentModels: [], currentModelsUseCatalog: true, nativeCatalog: [],
    })
    expect(result).toMatchObject({
      enabledCount: 1, syncableCount: 1,
      models: [{
        id: 'future', name: 'Account future', contextWindow: 131_072, maxTokens: 8_192,
        input: ['text', 'image'], reasoningEfforts: { high: 'high' },
      }],
      outputTokenDefaults: [{ id: 'future', maxTokens: 8_192 }],
      skipped: [], nativeCatalogMissingIds: ['future'],
    })
  })

  it('treats native schema-injected empty fields as unchanged but discloses removal of custom definitions', () => {
    const unknownMeta = (id: string): AccountModelDescriptor => ({
      ...accountModel(id),
      input: ['text'],
      reasoning: { advertisedEfforts: [], unmappedEfforts: [] },
      evidence: { ...accountModel(id).evidence, visionSupportKnown: undefined, reasoningEffortsKnown: undefined },
    })
    const result = planNativeModelSync({
      accountModels: [accountModel('same'), unknownMeta('omitted-input'), accountModel('customized')],
      excludedModelIds: new Set(),
      currentModels: [
        {
          id: 'same', name: 'Account same', contextWindow: 131_072, maxTokens: 8_192,
          input: ['text', 'image'], reasoningEfforts: { high: 'high' },
          compat: { chatTemplateArgs: {}, chatTemplateKwargs: {} },
        },
        {
          id: 'omitted-input', name: 'Account omitted-input', contextWindow: 131_072, maxTokens: 8_192,
          input: [], compat: { chatTemplateArgs: {}, chatTemplateKwargs: {} },
        },
        { id: 'customized', name: 'Custom', contextWindow: 64_000, maxTokens: 4_096 },
      ],
      currentModelsUseCatalog: false,
      nativeCatalog: ['same', 'omitted-input', 'customized'].map(id => ({ id, api: 'openai-responses' })),
    })
    expect(result.updatedIds).toEqual(['customized'])
    expect(matchesNativeModelProfile({ id: 'same', input: ['text'] }, { id: 'same' })).toBe(false)
    expect(matchesNativeModelProfile({ id: 'same', compat: { supportsStrictMode: false } }, { id: 'same' })).toBe(false)
    expect(matchesNativeModelProfile(
      { id: 'same', reasoningEfforts: { high: 'high', low: 'low' } },
      { id: 'same', reasoningEfforts: { low: 'low', high: 'high' } },
    )).toBe(true)
    expect(matchesNativeModelProfile(
      { id: 'same', reasoningEfforts: { high: 'high' } },
      { id: 'same', reasoningEfforts: { low: 'low', high: 'high' } },
    )).toBe(false)
  })

  it('rejects duplicate catalog or stored model IDs instead of producing an ambiguous plan', () => {
    const base = {
      accountModels: [accountModel('known')], excludedModelIds: new Set<string>(),
      currentModels: [], currentModelsUseCatalog: false,
      nativeCatalog: [{ id: 'known', api: 'openai-responses' }],
    }
    expect(() => planNativeModelSync({
      ...base, nativeCatalog: [...base.nativeCatalog, ...base.nativeCatalog],
    })).toThrow('NATIVE_MODEL_SYNC_SETTINGS_INVALID')
    expect(() => planNativeModelSync({
      ...base, currentModels: [{ id: 'known' }, { id: 'known' }],
    })).toThrow('NATIVE_MODEL_SYNC_SETTINGS_INVALID')
  })
})
