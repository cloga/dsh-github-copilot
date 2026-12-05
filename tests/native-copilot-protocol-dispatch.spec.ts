import type { AttachmentId, ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { Context } from '@deepseek-ai/cordis'
import { IMAGE_OFFLOAD_REQUIRED_CODE, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Model, Api } from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccountModelDescriptor } from '../src/account-model-catalog.ts'
import { GITHUB_COPILOT_CREDENTIAL_KEY } from '../src/copilot-identity.ts'
import { installTurnAccountHooks } from '../src/turn-account-hooks.ts'

const dispatchedModels: Model<Api>[] = []
const catalogState = { available: true }

vi.mock('../src/native-copilot-access.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/native-copilot-access.ts')>()
  return {
    ...original,
    captureNativeCopilotCatalog: async () => catalogState.available
      ? {
        namespace: 'llm-pi-ai',
        catalog: new Map(),
        configuredModels: new Map(),
        accountModelIds: new Set(['gpt-6.2-astra', 'gemini-4-neon', 'claude-opus-5']),
        assertCurrent() {},
      }
      : undefined,
  }
})

vi.mock('@earendil-works/pi-ai/providers/github-copilot', async (importOriginal) => {
  const original = await importOriginal<typeof import('@earendil-works/pi-ai/providers/github-copilot')>()
  return {
    ...original,
    githubCopilotProvider: () => {
      const base = original.githubCopilotProvider()
      return {
        ...base,
        auth: {
          oauth: {
            name: 'GitHub Copilot',
            isSubscription: true,
            login: async () => { throw new Error('unexpected login') },
            refresh: async (credential: unknown) => credential,
            toAuth: async (credential: { access: string }) => ({
              apiKey: credential.access,
              baseUrl: 'https://api.individual.githubcopilot.com',
            }),
          },
        },
        streamSimple: (model: Model<Api>) => {
          dispatchedModels.push(model)
          const assistantMessage = {
            role: 'assistant' as const,
            content: [{ type: 'text' as const, text: `dispatched:${model.api}:${model.id}` }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'stop' as const,
            timestamp: Date.now(),
          }
          return (async function* () {
            yield { type: 'start' as const, partial: assistantMessage }
            yield { type: 'text_start' as const, contentIndex: 0, partial: assistantMessage }
            yield { type: 'text_delta' as const, contentIndex: 0, delta: `dispatched:${model.api}:${model.id}`, partial: assistantMessage }
            yield { type: 'text_end' as const, contentIndex: 0, content: `dispatched:${model.api}:${model.id}`, partial: assistantMessage }
            yield { type: 'done' as const, reason: 'stop' as const, message: assistantMessage }
          })()
        },
      }
    },
  }
})

const { installNativeCopilotProtocolDispatch } = await import('../src/native-copilot-protocol-dispatch.ts')

function descriptor(id: string, api: AccountModelDescriptor['api']): AccountModelDescriptor {
  const endpoint = api === 'openai-responses'
    ? '/responses'
    : api === 'anthropic-messages'
      ? '/v1/messages'
      : '/chat/completions'
  return {
    id,
    name: id,
    api,
    contextWindow: 128_000,
    maxTokens: 8_192,
    input: ['text', 'image'],
    reasoning: { advertisedEfforts: ['high'], unmappedEfforts: [] },
    evidence: {
      endpoints: [endpoint],
      unsupportedEndpointCount: 0,
      selectedEndpoint: endpoint,
      apiSource: 'advertised-priority',
      policySource: 'server-enabled',
      contextWindowSource: 'max_context_window_tokens',
      visionSupportKnown: true,
      reasoningEffortsKnown: true,
    },
  }
}

function makeOptions(provider: string, model: string, signal?: AbortSignal): GenerateOptions {
  return {
    provider,
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    ...(signal === undefined ? {} : { signal }),
  }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function createHarness(options: {
  routeProfile?: Record<string, unknown>
  models?: AccountModelDescriptor[]
  initiallyLoaded?: boolean
}) {
  const ctx = new Context()
  const settingsData = options.routeProfile === undefined
    ? {}
    : { providers: { 'github-copilot': options.routeProfile } }
  ctx.provide('settings', {
    describe: () => [{ ns: 'llm-pi-ai', value: settingsData, revision: 1 }],
  } as never)
  const grant = {
    type: 'oauth',
    refresh: 'ghu_synthetic_refresh',
    access: 'tid=synthetic_token;exp=4102444800',
    expires: Date.now() + 3_600_000,
  }
  ctx.provide('credentials', {
    readRecord: async (key: string) => key === GITHUB_COPILOT_CREDENTIAL_KEY ? { kind: 'grant', payload: grant } : undefined,
    listRecords: async () => [{ key: GITHUB_COPILOT_CREDENTIAL_KEY, kind: 'grant' }],
    modifyRecord: async () => ({ kind: 'grant', payload: grant }),
    deleteRecord: async () => undefined,
    describeRecord: async () => ({ configured: true, writable: true }),
  } as never)
  let loaded = options.initiallyLoaded ?? true
  const discoverNativeModelSync = vi.fn(async () => {
    loaded = true
    return {
      provider: 'github-copilot-preview', configured: true, available: true, correctionActive: true,
      state: 'ready', models: options.models ?? [], rejected: [], warnings: [],
    }
  })
  ctx.provide('githubCopilotPreview', {
    nativeModelSyncSnapshot: () => loaded
      ? { generation: 1, fetchedAt: Date.now(), models: options.models ?? [], isCurrent: () => true }
      : undefined,
    discoverNativeModelSync,
  } as never)
  const dispose = installNativeCopilotProtocolDispatch(ctx)
  return { ctx, dispose, discoverNativeModelSync }
}

afterEach(() => {
  dispatchedModels.length = 0
  catalogState.available = true
})

describe('native Copilot protocol dispatch', () => {
  it('passes through non-copilot routes, unset routeApi, custom transport, and matching-protocol models', async () => {
    const models = [
      descriptor('gpt-6.2-astra', 'openai-responses'),
      descriptor('gemini-4-neon', 'openai-completions'),
    ]
    const nextChunk: StreamChunk = { type: 'text-delta', index: 0, text: 'native-next' }
    const next = vi.fn(() => (async function* () { yield nextChunk })())

    const matching = createHarness({ routeProfile: { api: 'openai-responses' }, models })
    try {
      const chunks = await collect(matching.ctx.waterfall('llm/stream', makeOptions('github-copilot', 'gpt-6.2-astra'), next))
      expect(chunks).toEqual([nextChunk])
      expect(dispatchedModels).toEqual([])
      const other = await collect(matching.ctx.waterfall('llm/stream', makeOptions('deepseek', 'deepseek-v4'), next))
      expect(other).toEqual([nextChunk])
    } finally { matching.dispose(); await matching.ctx.fiber.dispose() }

    const unset = createHarness({ routeProfile: {}, models })
    try {
      const chunks = await collect(unset.ctx.waterfall('llm/stream', makeOptions('github-copilot', 'gemini-4-neon'), next))
      expect(chunks).toEqual([nextChunk])
      expect(dispatchedModels).toEqual([])
    } finally { unset.dispose(); await unset.ctx.fiber.dispose() }

    const custom = createHarness({
      routeProfile: { api: 'openai-responses', baseURL: 'https://proxy.example.com' },
      models,
    })
    try {
      const chunks = await collect(custom.ctx.waterfall('llm/stream', makeOptions('github-copilot', 'gemini-4-neon'), next))
      expect(chunks).toEqual([nextChunk])
      expect(dispatchedModels).toEqual([])
    } finally { custom.dispose(); await custom.ctx.fiber.dispose() }
  })

  it('dispatches mismatched-protocol models (openai-completions & anthropic-messages) via published PiAiAdapter', async () => {
    const models = [
      descriptor('gpt-6.2-astra', 'openai-responses'),
      descriptor('gemini-4-neon', 'openai-completions'),
      descriptor('claude-opus-5', 'anthropic-messages'),
    ]
    const next = vi.fn(() => (async function* () { yield { type: 'text-delta' as const, index: 0, text: 'wrong-route' } })())
    const harness = createHarness({ routeProfile: { api: 'openai-responses' }, models })
    try {
      const geminiChunks = await collect(
        harness.ctx.waterfall('llm/stream', makeOptions('github-copilot', 'gemini-4-neon'), next),
      )
      expect(next).not.toHaveBeenCalled()
      expect(dispatchedModels[0]).toMatchObject({ id: 'gemini-4-neon', provider: 'github-copilot', api: 'openai-completions' })
      expect(geminiChunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'dispatched:openai-completions:gemini-4-neon')).toBe(true)

      const claudeChunks = await collect(
        harness.ctx.waterfall('llm/stream', makeOptions('github-copilot', 'claude-opus-5'), next),
      )
      expect(next).not.toHaveBeenCalled()
      expect(dispatchedModels[1]).toMatchObject({ id: 'claude-opus-5', provider: 'github-copilot', api: 'anthropic-messages' })
      expect(claudeChunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'dispatched:anthropic-messages:claude-opus-5')).toBe(true)

      harness.dispose()
      const afterDispose = await collect(
        harness.ctx.waterfall('llm/stream', makeOptions('github-copilot', 'gemini-4-neon'), next),
      )
      expect(next).toHaveBeenCalledTimes(1)
      expect(afterDispose).toEqual([{ type: 'text-delta', index: 0, text: 'wrong-route' }])
    } finally { harness.dispose(); await harness.ctx.fiber.dispose() }
  })

  it('runs lazy discovery when snapshot is initially empty before deciding dispatch', async () => {
    const models = [descriptor('gemini-4-neon', 'openai-completions')]
    const next = vi.fn(() => (async function* () { yield { type: 'text-delta' as const, index: 0, text: 'native' } })())
    const harness = createHarness({
      routeProfile: { api: 'openai-responses' },
      models,
      initiallyLoaded: false,
    })
    try {
      const chunks = await collect(
        harness.ctx.waterfall('llm/stream', makeOptions('github-copilot', 'gemini-4-neon'), next),
      )
      expect(harness.discoverNativeModelSync).toHaveBeenCalledTimes(1)
      expect(next).not.toHaveBeenCalled()
      expect(dispatchedModels[0]).toMatchObject({ id: 'gemini-4-neon', api: 'openai-completions' })
      expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'dispatched:openai-completions:gemini-4-neon')).toBe(true)
    } finally { harness.dispose(); await harness.ctx.fiber.dispose() }
  })

  it('enforces the resolved Copilot image budget inside protocol-bridged PiAiAdapter calls', async () => {
    const models = [descriptor('gemini-4-neon', 'openai-completions')]
    const harness = createHarness({
      routeProfile: { api: 'openai-responses', maxRequestImageBytes: 20_971_520, maxRequestImages: 50 },
      models,
    })
    harness.ctx.provide('attachments', {
      imageHostPath: () => undefined,
      readImageRequest: async (ref: ImageAttachmentRef): Promise<RequestImageAttachment> => ({
        variantId: `variant:${ref.attachmentId}` as RequestImageAttachment['variantId'],
        attachment: ref,
        data: new Uint8Array(0),
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
        depth: 'uchar',
        space: 'srgb',
        hasAlpha: false,
      }),
    } as never)
    const next = vi.fn(() => (async function* (): AsyncGenerator<StreamChunk> {
      yield { type: 'finish', reason: { kind: 'stop' } }
    })())
    try {
      // 13 retained images exceed default 12-image Copilot budget even though route value has 50
      const messages = Array.from({ length: 13 }, (_, index) => ({
        role: 'user' as const,
        content: [{
          type: 'image' as const,
          attachment: {
            attachmentId: `sha256:${String(index + 1).padStart(64, '0')}` as AttachmentId,
            mediaType: 'image/png' as const,
            bytes: 100_000,
            width: 800,
            height: 600,
          },
        }],
      }))
      const chunks = await collect(harness.ctx.waterfall('llm/stream', {
        provider: 'github-copilot',
        model: 'gemini-4-neon',
        messages,
      }, next))
      expect(next).not.toHaveBeenCalled()
      expect(dispatchedModels).toEqual([])
      expect(chunks).toEqual([{
        type: 'finish',
        reason: {
          kind: 'error',
          failure: expect.objectContaining({
            code: IMAGE_OFFLOAD_REQUIRED_CODE,
            offloadImages: 10,
          }),
        },
      }])
    } finally { harness.dispose(); await harness.ctx.fiber.dispose() }
  })

  it('records turn Account attribution for protocol-bridged models even when turn hooks mount after protocol dispatch', async () => {
    const models = [descriptor('gemini-4-neon', 'openai-completions')]
    const harness = createHarness({ routeProfile: { api: 'openai-responses' }, models })
    const recordNativeRequest = vi.fn()
    const fakeSessionAccounts = {
      credentialChanged: vi.fn(),
      end: vi.fn(),
      remove: vi.fn(),
      dispose: vi.fn(),
      requestBinding: vi.fn(),
      admit: vi.fn(),
      admitNative: vi.fn(),
      recordNativeRequest,
      turns: { current: () => undefined },
    }
    installTurnAccountHooks(harness.ctx, fakeSessionAccounts as never)
    const next = vi.fn(() => (async function* (): AsyncGenerator<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'wrong-route' }
    })())
    const controller = new AbortController()
    const sessionId = 'session-gemini-attribution' as NonNullable<GenerateOptions['sessionId']>
    try {
      const request = markAgentLoopRequest({
        ...makeOptions('github-copilot', 'gemini-4-neon', controller.signal),
        sessionId,
      })
      const chunks = await collect(harness.ctx.waterfall('llm/stream', request, next))
      expect(next).not.toHaveBeenCalled()
      expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'dispatched:openai-completions:gemini-4-neon')).toBe(true)
      expect(recordNativeRequest).toHaveBeenCalledExactlyOnceWith(controller.signal, sessionId, 'gemini-4-neon')
    } finally { harness.dispose(); await harness.ctx.fiber.dispose() }
  })
})
