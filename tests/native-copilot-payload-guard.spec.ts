import { Context } from '@deepseek-ai/cordis'
import { requestImageDimensions } from '@deepseek-ai/dsh-attachment'
import type { AttachmentId, ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  createAssistantMessage,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmFailure, Message, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Api, Model } from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AccountModelDescriptor } from '../src/account-model-catalog.ts'
import {
  DEFAULT_CHAT_MAX_REQUEST_IMAGE_BYTES,
  DEFAULT_CHAT_MAX_REQUEST_IMAGES,
} from '../src/config.ts'
import { GITHUB_COPILOT_CREDENTIAL_KEY, GITHUB_COPILOT_PROVIDER_ID } from '../src/copilot-identity.ts'
import {
  computeRequestImageDimensions,
  installNativeCopilotPayloadGuard,
  isVerifiedPayloadTooLargeFailure,
  resolveCopilotImageBudget,
} from '../src/native-copilot-payload-guard.ts'

const bridgeBehavior = {
  failWith413: false,
  dispatched: [] as Model<Api>[],
}

vi.mock('../src/native-copilot-access.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/native-copilot-access.ts')>()
  return {
    ...original,
    captureNativeCopilotCatalog: async () => ({
      namespace: 'llm-pi-ai',
      catalog: new Map(),
      configuredModels: new Map(),
      accountModelIds: new Set(['gemini-4-neon', 'gpt-6.2-sol']),
      assertCurrent() {},
    }),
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
          bridgeBehavior.dispatched.push(model)
          const assistantMessage = {
            role: 'assistant' as const,
            content: [{ type: 'text' as const, text: 'ok' }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'stop' as const,
            timestamp: Date.now(),
          }
          if (bridgeBehavior.failWith413) {
            return (async function* () {
              yield {
                type: 'error' as const,
                reason: 'error' as const,
                error: { ...assistantMessage, stopReason: 'error' as const, errorMessage: '413 Request Entity Too Large' },
              }
            })()
          }
          return (async function* () {
            yield { type: 'start' as const, partial: assistantMessage }
            yield { type: 'text_start' as const, contentIndex: 0, partial: assistantMessage }
            yield { type: 'text_delta' as const, contentIndex: 0, delta: 'bridge-ok', partial: assistantMessage }
            yield { type: 'text_end' as const, contentIndex: 0, content: 'bridge-ok', partial: assistantMessage }
            yield { type: 'done' as const, reason: 'stop' as const, message: assistantMessage }
          })()
        },
      }
    },
  }
})

const { installNativeCopilotProtocolDispatch } = await import('../src/native-copilot-protocol-dispatch.ts')

function imageRef(index: number, bytes = 600_000, width = 1920, height = 1080): ImageAttachmentRef {
  return {
    attachmentId: `sha256:${String(index).padStart(64, '0')}` as AttachmentId,
    mediaType: 'image/png',
    bytes,
    width,
    height,
    name: `shot-${index}.png`,
  }
}

function userImageMessages(count: number, bytes = 600_000, offloaded = false): RequestMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    role: 'user' as const,
    content: [
      { type: 'text' as const, text: `msg ${index}` },
      { type: 'image' as const, attachment: imageRef(index + 1, bytes), ...(offloaded ? { offloaded: true as const } : {}) },
    ],
  }))
}

function toolImageMessage(index: number, bytes = 600_000): Message {
  const callId = ToolCallId(`call-${index}`)
  const call = createAssistantMessage({
    source: { provider: GITHUB_COPILOT_PROVIDER_ID, model: 'gemini-4-neon' },
    content: [{ type: 'tool-call', id: callId, name: 'screenshot', arguments: '{}' }],
  })
  return {
    role: 'tool',
    id: call.id,
    source: { kind: 'tool', callId },
    toolCallId: callId,
    content: [{ type: 'image', attachment: imageRef(index, bytes) }],
  }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

function provideSettings(ctx: Context, entries: readonly {
  readonly ns: string
  readonly value?: unknown
  readonly user?: unknown
}[]): void {
  ctx.provide('settings', {
    describe: () => entries.map(entry => ({ ...entry, revision: 1 })),
  } as never)
}

function mockAttachments(bytesByRef?: (ref: ImageAttachmentRef) => number) {
  const readImageRequest = vi.fn(async (ref: ImageAttachmentRef, target: { width: number; height: number; maxImageBytes: number; imageTargetBytes: number }): Promise<RequestImageAttachment> => {
    const bytes = bytesByRef ? bytesByRef(ref) : ref.bytes
    return {
      variantId: `variant:${ref.attachmentId}` as RequestImageAttachment['variantId'],
      attachment: ref,
      data: new Uint8Array(0),
      mediaType: ref.mediaType,
      bytes,
      width: target.width,
      height: target.height,
      depth: 'uchar',
      space: 'srgb',
      hasAlpha: false,
    }
  })
  return { readImageRequest, imageHostPath: vi.fn(() => undefined) }
}

function makeDescriptor(id: string, api: AccountModelDescriptor['api']): AccountModelDescriptor {
  const endpoint = api === 'openai-responses'
    ? '/responses'
    : api === 'anthropic-messages'
      ? '/v1/messages'
      : '/chat/completions'
  return {
    id, name: id, api, contextWindow: 1_000_000, maxTokens: 65_536,
    input: ['text', 'image'],
    reasoning: { advertisedEfforts: ['high'], unmappedEfforts: [] },
    evidence: {
      endpoints: [endpoint], unsupportedEndpointCount: 0, selectedEndpoint: endpoint,
      apiSource: 'advertised-priority', policySource: 'server-enabled',
      contextWindowSource: 'max_context_window_tokens', visionSupportKnown: true, reasoningEffortsKnown: true,
    },
  }
}

afterEach(() => {
  bridgeBehavior.failWith413 = false
  bridgeBehavior.dispatched.length = 0
})

describe('resolveCopilotImageBudget', () => {
  it('uses plugin 6 MiB / 12-image defaults even when Core llm-pi-ai schema defaults are 20 MiB / 50 images', async () => {
    const ctx = new Context()
    try {
      provideSettings(ctx, [
        {
          ns: 'llm-pi-ai',
          user: { providers: { 'github-copilot': { api: 'openai-responses' } } },
          value: {
            providers: {
              'github-copilot': {
                api: 'openai-responses',
                maxRequestImageBytes: 20_971_520,
                maxRequestImages: 50,
                requestImagePixelBudget: 4_194_304,
                requestImageMaxBytes: 1_048_576,
              },
            },
          },
        },
        {
          ns: 'github-copilot',
          user: {},
          value: { chatMaxRequestImageBytes: DEFAULT_CHAT_MAX_REQUEST_IMAGE_BYTES, chatMaxRequestImages: DEFAULT_CHAT_MAX_REQUEST_IMAGES },
        },
      ])

      expect(resolveCopilotImageBudget(ctx)).toEqual({
        maxRequestImageBytes: 6_291_456,
        maxRequestImages: 12,
        imageOffloadCountQuantum: 10,
        requestImageBudgetCount: 20,
        requestImagePixelBudget: 4_194_304,
        requestImageMaxBytes: 1_048_576,
      })
    } finally { await ctx.fiber.dispose() }
  })

  it('honors explicit user llm-pi-ai overrides and takes Math.min when both user layers are set', async () => {
    const routeOnly = new Context()
    try {
      provideSettings(routeOnly, [
        {
          ns: 'llm-pi-ai',
          user: {
            providers: {
              'github-copilot': {
                maxRequestImageBytes: 12_000_000,
                maxRequestImages: 20,
                imageOffloadCountQuantum: 30,
                requestImagePixelBudget: 2_000_000,
                requestImageMaxBytes: 512_000,
              },
            },
          },
          value: {
            providers: {
              'github-copilot': {
                maxRequestImageBytes: 12_000_000,
                maxRequestImages: 20,
                imageOffloadCountQuantum: 30,
                requestImagePixelBudget: 2_000_000,
                requestImageMaxBytes: 512_000,
              },
            },
          },
        },
        { ns: 'github-copilot', user: {}, value: { chatMaxRequestImageBytes: 6_291_456, chatMaxRequestImages: 12 } },
      ])

      expect(resolveCopilotImageBudget(routeOnly)).toEqual({
        maxRequestImageBytes: 12_000_000,
        maxRequestImages: 20,
        imageOffloadCountQuantum: 20,
        requestImageBudgetCount: 20,
        requestImagePixelBudget: 2_000_000,
        requestImageMaxBytes: 512_000,
        explicitRequestImageMaxBytes: 512_000,
      })
    } finally { await routeOnly.fiber.dispose() }

    const bothDescribed = new Context()
    try {
      provideSettings(bothDescribed, [
        {
          ns: 'llm-pi-ai',
          user: { providers: { 'github-copilot': { maxRequestImageBytes: 12_000_000, maxRequestImages: 20, imageOffloadCountQuantum: 8 } } },
          value: { providers: { 'github-copilot': { maxRequestImageBytes: 12_000_000, maxRequestImages: 20, imageOffloadCountQuantum: 8 } } },
        },
        {
          ns: 'github-copilot',
          user: { chatMaxRequestImageBytes: 4_000_000, chatMaxRequestImages: 6 },
          value: { chatMaxRequestImageBytes: 4_000_000, chatMaxRequestImages: 6 },
        },
      ])

      expect(resolveCopilotImageBudget(bothDescribed)).toEqual({
        maxRequestImageBytes: 4_000_000,
        maxRequestImages: 6,
        imageOffloadCountQuantum: 6,
        requestImageBudgetCount: 20,
        requestImagePixelBudget: 4_194_304,
        requestImageMaxBytes: 1_048_576,
      })
    } finally { await bothDescribed.fiber.dispose() }

    // Real DSH SettingsForms.describe() omits non-volatile github-copilot fields;
    // configEditor.configuration() supplies raw user overrides for Math.min precedence.
    const viaConfigEditor = new Context()
    try {
      provideSettings(viaConfigEditor, [
        {
          ns: 'llm-pi-ai',
          user: { providers: { 'github-copilot': { maxRequestImageBytes: 12_000_000, maxRequestImages: 20 } } },
          value: { providers: { 'github-copilot': { maxRequestImageBytes: 12_000_000, maxRequestImages: 20 } } },
        },
        { ns: 'github-copilot', user: {}, value: {} },
      ])
      viaConfigEditor.provide('configEditor' as never, {
        configuration: () => [{
          entry: { options: { id: 'github-copilot' } },
          override: { chatMaxRequestImageBytes: 5_000_000, chatMaxRequestImages: 8 },
        }],
      } as never)

      expect(resolveCopilotImageBudget(viaConfigEditor)).toEqual({
        maxRequestImageBytes: 5_000_000,
        maxRequestImages: 8,
        imageOffloadCountQuantum: 8,
        requestImageBudgetCount: 20,
        requestImagePixelBudget: 4_194_304,
        requestImageMaxBytes: 1_048_576,
      })
    } finally { await viaConfigEditor.fiber.dispose() }
  })

  it('matches @deepseek-ai/dsh-attachment requestImageDimensions for all aspect ratios', () => {
    for (const [width, height, maxPixels] of [
      [1920, 1080, 4_194_304],
      [4096, 2160, 4_194_304],
      [2160, 4096, 4_194_304],
      [3000, 3000, 2_073_600],
      [800, 600, 4_194_304],
    ] as const) {
      expect(computeRequestImageDimensions(width, height, maxPixels))
        .toEqual(requestImageDimensions(width, height, maxPixels))
    }
  })
})

describe('installNativeCopilotPayloadGuard', () => {
  it('passes through requests with zero retained input images without attachment I/O', async () => {
    const ctx = new Context()
    const attachments = mockAttachments()
    ctx.provide('attachments', attachments as never)
    const dispose = installNativeCopilotPayloadGuard(ctx)
    const next = vi.fn(() => (async function* (): AsyncGenerator<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'hello' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })())
    try {
      const options: GenerateOptions = {
        provider: GITHUB_COPILOT_PROVIDER_ID,
        model: 'gpt-6.2-sol',
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'text only' }] },
          ...userImageMessages(2, 1_000_000, true),
        ],
      }
      const chunks = await collect(ctx.waterfall('llm/stream', options, next))
      expect(next).toHaveBeenCalledOnce()
      expect(attachments.readImageRequest).not.toHaveBeenCalled()
      expect(chunks).toEqual([
        { type: 'text-delta', index: 0, text: 'hello' },
        { type: 'finish', reason: { kind: 'stop' } },
      ])
    } finally { dispose(); await ctx.fiber.dispose() }
  })

  it('emits IMAGE_OFFLOAD_REQUIRED before dispatch when retained images exceed byte or count budget', async () => {
    const ctx = new Context()
    const attachments = mockAttachments(() => 750_000) // 750_000 raw => 1_000_000 base64 bytes each
    ctx.provide('attachments', attachments as never)
    provideSettings(ctx, [{
      ns: 'llm-pi-ai',
      user: { providers: { 'github-copilot': { api: 'openai-responses' } } },
      value: {
        providers: {
          'github-copilot': {
            api: 'openai-responses',
            maxRequestImageBytes: 20_971_520,
            maxRequestImages: 50,
            requestImagePixelBudget: 4_194_304,
            requestImageMaxBytes: 1_048_576,
          },
        },
      },
    }])
    const dispose = installNativeCopilotPayloadGuard(ctx)
    const next = vi.fn(() => (async function* (): AsyncGenerator<StreamChunk> {
      yield { type: 'finish', reason: { kind: 'stop' } }
    })())
    try {
      // 8 images * 1,000,000 base64 bytes = 8,000,000 > 6,291,456 => needs 2 offloaded
      const messages: RequestMessage[] = [...userImageMessages(7, 750_000), toolImageMessage(8, 750_000)]
      const chunks = await collect(ctx.waterfall('llm/stream', {
        provider: GITHUB_COPILOT_PROVIDER_ID,
        model: 'gpt-6.2-sol',
        messages,
      }, next))
      expect(next).not.toHaveBeenCalled()
      expect(attachments.readImageRequest).toHaveBeenCalledTimes(8)
      expect(chunks).toEqual([{
        type: 'finish',
        reason: {
          kind: 'error',
          failure: expect.objectContaining({
            code: IMAGE_OFFLOAD_REQUIRED_CODE,
            offloadImages: 2,
          }),
        },
      }])
    } finally { dispose(); await ctx.fiber.dispose() }
  })

  it('falls back to count-only offload check when attachments service is unavailable', async () => {
    const ctx = new Context()
    const dispose = installNativeCopilotPayloadGuard(ctx)
    const next = vi.fn(() => (async function* (): AsyncGenerator<StreamChunk> {
      yield { type: 'finish', reason: { kind: 'stop' } }
    })())
    try {
      const chunks = await collect(ctx.waterfall('llm/stream', {
        provider: GITHUB_COPILOT_PROVIDER_ID,
        model: 'gpt-6.2-sol',
        messages: userImageMessages(15, 100_000),
      }, next))
      expect(next).not.toHaveBeenCalled()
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
    } finally { dispose(); await ctx.fiber.dispose() }
  })

  it('does not trigger image offload for a known text-only model', async () => {
    const ctx = new Context()
    const attachments = mockAttachments()
    ctx.provide('attachments', attachments as never)
    ctx.provide('llm', {
      resolveModelInfo: async () => ({
        provider: GITHUB_COPILOT_PROVIDER_ID,
        id: 'text-only-model',
        name: 'Text Only',
        inputModalities: ['text'],
      }),
    } as never)
    const dispose = installNativeCopilotPayloadGuard(ctx)
    const next = vi.fn(() => (async function* (): AsyncGenerator<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'text-only-ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })())
    try {
      const chunks = await collect(ctx.waterfall('llm/stream', {
        provider: GITHUB_COPILOT_PROVIDER_ID,
        model: 'text-only-model',
        messages: userImageMessages(20, 900_000),
      }, next))
      expect(next).toHaveBeenCalledOnce()
      expect(attachments.readImageRequest).not.toHaveBeenCalled()
      expect(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'text-only-ok')).toBe(true)
    } finally { dispose(); await ctx.fiber.dispose() }
  })

  it('recovers from verified HTTP 413 by halving retained input images or mapping to CONTEXT_WINDOW_EXCEEDED when none remain', async () => {
    const ctx = new Context()
    const attachments = mockAttachments(() => 100_000)
    ctx.provide('attachments', attachments as never)
    const dispose = installNativeCopilotPayloadGuard(ctx)
    try {
      const failWith = (failure: LlmFailure) => () => (async function* (): AsyncGenerator<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'error', failure } }
      })()

      // 5 retained images => ceil(5 / 2) = 3 offloaded
      const withImages = await collect(ctx.waterfall('llm/stream', {
        provider: GITHUB_COPILOT_PROVIDER_ID,
        model: 'gpt-6.2-sol',
        messages: userImageMessages(5, 100_000),
      }, failWith({ code: 'INVALID_REQUEST', message: '413 Request Entity Too Large' })))
      expect(withImages).toEqual([{
        type: 'finish',
        reason: {
          kind: 'error',
          failure: expect.objectContaining({
            code: IMAGE_OFFLOAD_REQUIRED_CODE,
            offloadImages: 3,
            message: expect.stringContaining('413 Request Entity Too Large'),
          }),
        },
      }])

      // 1 retained image => ceil(1 / 2) = 1 offloaded
      const withOneImage = await collect(ctx.waterfall('llm/stream', {
        provider: GITHUB_COPILOT_PROVIDER_ID,
        model: 'gpt-6.2-sol',
        messages: userImageMessages(1, 100_000),
      }, failWith({ code: 'PI_AI_ERROR', message: 'failed to buffer the request body: length limit exceeded' })))
      expect(withOneImage).toEqual([{
        type: 'finish',
        reason: {
          kind: 'error',
          failure: expect.objectContaining({
            code: IMAGE_OFFLOAD_REQUIRED_CODE,
            offloadImages: 1,
          }),
        },
      }])

      // 0 retained images => CONTEXT_WINDOW_EXCEEDED without offloadImages
      const textOnly413 = await collect(ctx.waterfall('llm/stream', {
        provider: GITHUB_COPILOT_PROVIDER_ID,
        model: 'gpt-6.2-sol',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'huge text' }] }],
      }, failWith({ code: 'INVALID_REQUEST', status: 413, message: '413 Payload Too Large' })))
      expect(textOnly413).toEqual([{
        type: 'finish',
        reason: {
          kind: 'error',
          failure: expect.objectContaining({
            code: CONTEXT_WINDOW_EXCEEDED_CODE,
            status: 413,
            message: expect.stringContaining('413 Payload Too Large'),
          }),
        },
      }])
      const last = textOnly413[0]
      expect(last?.type === 'finish' && last.reason.kind === 'error' ? last.reason.failure.offloadImages : 'invalid').toBeUndefined()
    } finally { dispose(); await ctx.fiber.dispose() }
  })

  it('preserves non-413 errors, other providers, aborted calls, and streams that already emitted assistant output', async () => {
    const ctx = new Context()
    const dispose = installNativeCopilotPayloadGuard(ctx)
    try {
      for (const failure of [
        { code: 'INVALID_REQUEST', status: 400, message: '400 Bad Request: invalid JSON' },
        { code: 'INVALID_REQUEST', message: '400 Bad Request: invalid token count 413' },
        { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is too long: exceeded limit by 413 tokens' },
        { code: 'AUTH', status: 401, message: '401 Unauthorized' },
        { code: 'AUTH', status: 403, message: '403 Forbidden' },
        { code: 'TIMEOUT', status: 408, message: '408 Request Timeout' },
        { code: 'RATE_LIMIT', status: 429, message: '429 Too Many Requests' },
        { code: 'SERVER', status: 500, message: '500 Internal Server Error (upstream 413)' },
        { code: 'ABORTED', message: 'Aborted' },
      ] satisfies LlmFailure[]) {
        expect(isVerifiedPayloadTooLargeFailure(failure)).toBe(false)
        const chunks = await collect(ctx.waterfall('llm/stream', {
          provider: GITHUB_COPILOT_PROVIDER_ID,
          model: 'gpt-6.2-sol',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        }, () => (async function* (): AsyncGenerator<StreamChunk> {
          yield { type: 'finish', reason: { kind: 'error', failure } }
        })()))
        expect(chunks).toEqual([{ type: 'finish', reason: { kind: 'error', failure } }])
      }

      // Already emitted output => never rewrite terminal error
      const midStream = await collect(ctx.waterfall('llm/stream', {
        provider: GITHUB_COPILOT_PROVIDER_ID,
        model: 'gpt-6.2-sol',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }, () => (async function* (): AsyncGenerator<StreamChunk> {
        yield { type: 'text-delta', index: 0, text: 'partial' }
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: '413 Request Entity Too Large' } } }
      })()))
      expect(midStream.at(-1)).toEqual({
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: '413 Request Entity Too Large' } },
      })

      // Other provider => untouched
      const otherProvider = await collect(ctx.waterfall('llm/stream', {
        provider: 'deepseek',
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }, () => (async function* (): AsyncGenerator<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: '413 Request Entity Too Large' } } }
      })()))
      expect(otherProvider).toEqual([{
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: '413 Request Entity Too Large' } },
      }])

      // Aborted signal => untouched
      const abort = new AbortController()
      abort.abort()
      const aborted = await collect(ctx.waterfall('llm/stream', {
        provider: GITHUB_COPILOT_PROVIDER_ID,
        model: 'gpt-6.2-sol',
        signal: abort.signal,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }, () => (async function* (): AsyncGenerator<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: '413 Request Entity Too Large' } } }
      })()))
      expect(aborted).toEqual([{
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: '413 Request Entity Too Large' } },
      }])
    } finally { dispose(); await ctx.fiber.dispose() }
  })

  it('classifies pi-ai 1.8.0 HTTP 413 CONTEXT_WINDOW_EXCEEDED failures without catching token-overflow messages containing 413', () => {
    expect(isVerifiedPayloadTooLargeFailure({
      code: 'CONTEXT_WINDOW_EXCEEDED',
      message: 'github-copilot API error (413): {"message":"failed to parse request","code":""}',
    })).toBe(true)
    expect(isVerifiedPayloadTooLargeFailure({
      code: 'CONTEXT_WINDOW_EXCEEDED',
      message: 'prompt is too long: exceeded limit by 413 tokens',
    })).toBe(false)
  })

  it('delegates ImageRequestTarget to ctx.llm.imageRequestTarget and matches 0.2.3-alpha.4 allocatedBytes fallback', async () => {
    const delegatedCtx = new Context()
    const delegatedAttachments = mockAttachments(() => 100_000)
    const delegatedTarget = { width: 1600, height: 900, maxImageBytes: 786_432, imageTargetBytes: 786_432 }
    const imageRequestTarget = vi.fn(() => delegatedTarget)
    delegatedCtx.provide('attachments', delegatedAttachments as never)
    delegatedCtx.provide('llm', { imageRequestTarget } as never)
    const disposeDelegated = installNativeCopilotPayloadGuard(delegatedCtx)
    try {
      await collect(delegatedCtx.waterfall('llm/stream', {
        provider: GITHUB_COPILOT_PROVIDER_ID,
        model: 'gpt-6.2-sol',
        messages: userImageMessages(1, 100_000),
      }, () => (async function* (): AsyncGenerator<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()))
      expect(imageRequestTarget).toHaveBeenCalledOnce()
      expect(delegatedAttachments.readImageRequest).toHaveBeenCalledWith(
        expect.anything(),
        delegatedTarget,
        undefined,
      )
    } finally { disposeDelegated(); await delegatedCtx.fiber.dispose() }

    const fallbackCtx = new Context()
    const fallbackAttachments = mockAttachments(() => 100_000)
    const bridgedImageRequestTarget = vi.fn(() => delegatedTarget)
    fallbackCtx.provide('attachments', fallbackAttachments as never)
    fallbackCtx.provide('llm', { imageRequestTarget: bridgedImageRequestTarget } as never)
    fallbackCtx.provide('githubCopilotPreview', {
      nativeModelSyncSnapshot: () => ({
        isCurrent: () => true,
        models: [makeDescriptor('gemini-4-neon', 'openai-completions')],
      }),
    } as never)
    provideSettings(fallbackCtx, [{
      ns: 'llm-pi-ai',
      user: { providers: { 'github-copilot': { api: 'openai-responses', requestImageMaxDimension: 1200 } } },
      value: { providers: { 'github-copilot': { api: 'openai-responses', requestImageMaxDimension: 1200 } } },
    }])
    const disposeFallback = installNativeCopilotPayloadGuard(fallbackCtx)
    try {
      await collect(fallbackCtx.waterfall('llm/stream', {
        provider: GITHUB_COPILOT_PROVIDER_ID,
        model: 'gemini-4-neon',
        messages: userImageMessages(1, 100_000),
      }, () => (async function* (): AsyncGenerator<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()))
      // Protocol-bridged model must NOT delegate to Core's 20 MiB imageRequestTarget:
      // 6_291_456 / 20 / 4 * 3 = 235_929; 1920x1080 clamped to maxDimension=1200 => 1200x675
      expect(bridgedImageRequestTarget).not.toHaveBeenCalled()
      expect(fallbackAttachments.readImageRequest).toHaveBeenCalledWith(
        expect.anything(),
        { width: 1200, height: 675, maxImageBytes: 235_929, imageTargetBytes: 235_929 },
        undefined,
      )
    } finally { disposeFallback(); await fallbackCtx.fiber.dispose() }
  })

  it('wraps both native llm-pi-ai fallback and installNativeCopilotProtocolDispatch in real Cordis waterfall order', async () => {
    for (const order of ['guard-first', 'dispatch-first'] as const) {
      const ctx = new Context()
      const attachments = mockAttachments(() => 100_000)
      ctx.provide('attachments', attachments as never)
      provideSettings(ctx, [{
        ns: 'llm-pi-ai',
        user: { providers: { 'github-copilot': { api: 'openai-responses' } } },
        value: { providers: { 'github-copilot': { api: 'openai-responses', maxRequestImageBytes: 20_971_520, maxRequestImages: 50 } } },
      }])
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
      ctx.provide('githubCopilotPreview', {
        nativeModelSyncSnapshot: () => ({
          generation: 1,
          fetchedAt: Date.now(),
          models: [
            makeDescriptor('gpt-6.2-sol', 'openai-responses'),
            makeDescriptor('gemini-4-neon', 'openai-completions'),
          ],
          isCurrent: () => true,
        }),
        discoverNativeModelSync: vi.fn(async () => undefined),
      } as never)

      const disposeA = order === 'guard-first'
        ? installNativeCopilotPayloadGuard(ctx)
        : installNativeCopilotProtocolDispatch(ctx)
      const disposeB = order === 'guard-first'
        ? installNativeCopilotProtocolDispatch(ctx)
        : installNativeCopilotPayloadGuard(ctx)
      try {
        // 1. Protocol-bridged model (gemini-4-neon) returning 413 with retained images => IMAGE_OFFLOAD_REQUIRED
        bridgeBehavior.failWith413 = true
        const bridged = await collect(ctx.waterfall('llm/stream', {
          provider: GITHUB_COPILOT_PROVIDER_ID,
          model: 'gemini-4-neon',
          messages: userImageMessages(4, 100_000),
        }, () => (async function* (): AsyncGenerator<StreamChunk> {
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()))
        expect(bridged.at(-1)).toEqual({
          type: 'finish',
          reason: {
            kind: 'error',
            failure: expect.objectContaining({
              code: IMAGE_OFFLOAD_REQUIRED_CODE,
              offloadImages: 2,
            }),
          },
        })
        expect(bridged.some(chunk => chunk.type === 'text-delta')).toBe(false)

        // 2. Native matching-protocol fallback (gpt-6.2-sol) returning 413 with zero images => CONTEXT_WINDOW_EXCEEDED
        const nativeFallback = await collect(ctx.waterfall('llm/stream', {
          provider: GITHUB_COPILOT_PROVIDER_ID,
          model: 'gpt-6.2-sol',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'large prompt' }] }],
        }, () => (async function* (): AsyncGenerator<StreamChunk> {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: '413 Request Entity Too Large' } } }
        })()))
        expect(nativeFallback).toEqual([{
          type: 'finish',
          reason: {
            kind: 'error',
            failure: expect.objectContaining({
              code: CONTEXT_WINDOW_EXCEEDED_CODE,
            }),
          },
        }])
      } finally {
        disposeB()
        disposeA()
        await ctx.fiber.dispose()
      }
    }
  })
})
