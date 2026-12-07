import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentId, AttachmentStore, ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  requiredImageOffload,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ImageBlock, LlmFailure, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { LLM_PI_AI_SETTINGS_NAMESPACE } from './authorization-controller.ts'
import {
  DEFAULT_CHAT_MAX_REQUEST_IMAGE_BYTES,
  DEFAULT_CHAT_MAX_REQUEST_IMAGES,
  readInlineConfig,
} from './config.ts'
import type { LiveInlineConfig } from './config.ts'
import { GITHUB_COPILOT_PROVIDER_ID } from './copilot-identity.ts'
import type {} from './preview-route.ts'

const GITHUB_COPILOT_SETTINGS_NAMESPACE = 'github-copilot'
const DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM = 10
const DEFAULT_REQUEST_IMAGE_BUDGET_COUNT = 20
const DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET = 4_194_304
const DEFAULT_REQUEST_IMAGE_MAX_BYTES = 1_048_576

const LEADING_HTTP_STATUS = /^[45]\d\d\b/
const PAYLOAD_TOO_LARGE_PATTERN = /^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))|\b(?:http|status)\s*(?:code\s*)?413\b|request entity too large|payload too large|request body too large|failed to buffer the request body:\s*length limit exceeded/i
const PAYLOAD_TOO_LARGE_CODES = new Set(['INVALID_REQUEST', 'PI_AI_ERROR', 'HTTP_413', 'CONTEXT_WINDOW_EXCEEDED'])

export interface ResolvedCopilotImageBudget {
  readonly maxRequestImageBytes: number
  readonly maxRequestImages: number
  readonly imageOffloadCountQuantum: number
  readonly requestImageBudgetCount: number
  readonly requestImagePixelBudget: number
  readonly requestImageMaxDimension?: number
  readonly requestImageMaxBytes: number
  readonly explicitRequestImageMaxBytes?: number
}

interface SettingsNamespaceEntry {
  readonly ns: string
  readonly value?: unknown
  readonly user?: unknown
}

interface SettingsFormsLike {
  describe(options: { redactSecrets: true }): readonly SettingsNamespaceEntry[]
}

interface LegacySettingsLike {
  get(namespace: string): unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined
}

function copilotProviderProfile(document: unknown): Record<string, unknown> | undefined {
  if (!isRecord(document) || !isRecord(document.providers)) return undefined
  const profile = document.providers[GITHUB_COPILOT_PROVIDER_ID]
  return isRecord(profile) ? profile : undefined
}

function hasCustomTransport(profile: Record<string, unknown> | undefined): boolean {
  if (profile === undefined) return false
  return ['apiKeyEnv', 'baseURL', 'headers'].some(key => {
    const field = profile[key]
    return field !== undefined && field !== '' && (!isRecord(field) || Object.keys(field).length > 0)
  })
}

/**
 * Read raw user overrides for a non-volatile plugin namespace from DSH's
 * `configEditor` service, since `SettingsForms.describe()` projects only
 * `.volatile()` fields into `entry.user`.
 */
function readConfigEditorOverride(ctx: Context, namespace: string): Record<string, unknown> | undefined {
  let editor: unknown
  try {
    editor = (ctx as { get(key: string): unknown }).get('configEditor')
  } catch {
    return undefined
  }
  if (!isRecord(editor) || typeof editor.configuration !== 'function') return undefined
  try {
    const rows: unknown = (editor.configuration as () => unknown)()
    if (!Array.isArray(rows)) return undefined
    for (const row of rows) {
      if (!isRecord(row) || !isRecord(row.entry)) continue
      const options = isRecord(row.entry.options) ? row.entry.options : undefined
      if (options?.id === namespace && isRecord(row.override)) {
        return row.override
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

function isSettingsForms(value: unknown): value is SettingsFormsLike {
  return isRecord(value) && typeof value.describe === 'function'
}

function isLegacySettings(value: unknown): value is LegacySettingsLike {
  return isRecord(value) && typeof value.get === 'function'
}

function readNamespaceProfiles(ctx: Context): {
  readonly llmUser?: Record<string, unknown>
  readonly llmEffective?: Record<string, unknown>
  readonly copilotUser?: Record<string, unknown>
  readonly copilotEffective?: Record<string, unknown>
} {
  const editorOverride = readConfigEditorOverride(ctx, GITHUB_COPILOT_SETTINGS_NAMESPACE)
  let settings: unknown
  try {
    settings = ctx.get('settings')
  } catch {
    return editorOverride === undefined ? {} : { copilotUser: editorOverride }
  }
  if (isSettingsForms(settings)) {
    try {
      const entries = settings.describe({ redactSecrets: true })
      const llmEntry = entries.find(entry => entry.ns === LLM_PI_AI_SETTINGS_NAMESPACE)
      const copilotEntry = entries.find(entry => entry.ns === GITHUB_COPILOT_SETTINGS_NAMESPACE)
      const describedUser = isRecord(copilotEntry?.user) ? copilotEntry.user : undefined
      const copilotUser = editorOverride === undefined
        ? describedUser
        : { ...(describedUser ?? {}), ...editorOverride }
      return {
        llmUser: copilotProviderProfile(llmEntry?.user),
        llmEffective: copilotProviderProfile(llmEntry?.value),
        copilotUser,
        copilotEffective: isRecord(copilotEntry?.value) ? copilotEntry.value : undefined,
      }
    } catch {
      return editorOverride === undefined ? {} : { copilotUser: editorOverride }
    }
  }
  if (isLegacySettings(settings)) {
    try {
      const llmValue = settings.get(LLM_PI_AI_SETTINGS_NAMESPACE)
      const copilotValue = settings.get(GITHUB_COPILOT_SETTINGS_NAMESPACE)
      return {
        llmEffective: copilotProviderProfile(llmValue),
        ...(editorOverride === undefined ? {} : { copilotUser: editorOverride }),
        copilotEffective: isRecord(copilotValue) ? copilotValue : undefined,
      }
    } catch {
      return editorOverride === undefined ? {} : { copilotUser: editorOverride }
    }
  }
  return editorOverride === undefined ? {} : { copilotUser: editorOverride }
}

/**
 * Resolve effective Copilot image budgets while keeping Core's 20 MiB / 50-image
 * schema defaults from masking the plugin's tighter Copilot defaults.
 */
export function resolveCopilotImageBudget(
  ctx: Context,
  config?: LiveInlineConfig,
): ResolvedCopilotImageBudget {
  const { llmUser, llmEffective, copilotUser, copilotEffective } = readNamespaceProfiles(ctx)
  const inline = config === undefined ? undefined : readInlineConfig(config)

  const userRouteBytes = positiveInt(llmUser?.maxRequestImageBytes)
  const userPluginBytes = positiveInt(copilotUser?.chatMaxRequestImageBytes)
  const resolvedPluginBytes = userPluginBytes
    ?? positiveInt(copilotEffective?.chatMaxRequestImageBytes)
    ?? positiveInt(inline?.chatMaxRequestImageBytes)
    ?? DEFAULT_CHAT_MAX_REQUEST_IMAGE_BYTES
  const maxRequestImageBytes = userRouteBytes !== undefined
    ? (userPluginBytes !== undefined ? Math.min(userRouteBytes, userPluginBytes) : userRouteBytes)
    : resolvedPluginBytes

  const userRouteImages = positiveInt(llmUser?.maxRequestImages)
  const userPluginImages = positiveInt(copilotUser?.chatMaxRequestImages)
  const resolvedPluginImages = userPluginImages
    ?? positiveInt(copilotEffective?.chatMaxRequestImages)
    ?? positiveInt(inline?.chatMaxRequestImages)
    ?? DEFAULT_CHAT_MAX_REQUEST_IMAGES
  const maxRequestImages = userRouteImages !== undefined
    ? (userPluginImages !== undefined ? Math.min(userRouteImages, userPluginImages) : userRouteImages)
    : resolvedPluginImages

  const explicitQuantum = positiveInt(llmUser?.imageOffloadCountQuantum)
    ?? positiveInt(llmEffective?.imageOffloadCountQuantum)
  const imageOffloadCountQuantum = explicitQuantum !== undefined
    ? Math.min(explicitQuantum, maxRequestImages)
    : Math.min(DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM, maxRequestImages)

  const requestImageBudgetCount = positiveInt(llmUser?.requestImageBudgetCount)
    ?? positiveInt(llmEffective?.requestImageBudgetCount)
    ?? DEFAULT_REQUEST_IMAGE_BUDGET_COUNT
  const requestImagePixelBudget = positiveInt(llmUser?.requestImagePixelBudget)
    ?? positiveInt(llmEffective?.requestImagePixelBudget)
    ?? DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET
  const requestImageMaxDimension = positiveInt(llmUser?.requestImageMaxDimension)
    ?? positiveInt(llmEffective?.requestImageMaxDimension)
  const explicitRequestImageMaxBytes = positiveInt(llmUser?.requestImageMaxBytes)
    ?? (llmUser === undefined ? positiveInt(llmEffective?.requestImageMaxBytes) : undefined)
  const requestImageMaxBytes = explicitRequestImageMaxBytes
    ?? positiveInt(llmEffective?.requestImageMaxBytes)
    ?? DEFAULT_REQUEST_IMAGE_MAX_BYTES

  return Object.freeze({
    maxRequestImageBytes,
    maxRequestImages,
    imageOffloadCountQuantum,
    requestImageBudgetCount,
    requestImagePixelBudget,
    ...(requestImageMaxDimension === undefined ? {} : { requestImageMaxDimension }),
    requestImageMaxBytes,
    ...(explicitRequestImageMaxBytes === undefined ? {} : { explicitRequestImageMaxBytes }),
  })
}

/** Matches `@deepseek-ai/dsh-attachment` `requestImageDimensions` so request-image cache keys stay identical. */
export function computeRequestImageDimensions(
  width: number,
  height: number,
  maxPixels: number,
  maxWidth = Infinity,
  maxHeight = Infinity,
): { readonly width: number; readonly height: number } {
  const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)), maxWidth / width, maxHeight / height)
  if (scale === 1) return { width, height }
  if (width >= height) {
    let projectedWidth = Math.max(1, Math.floor(width * scale))
    let projectedHeight = Math.max(1, Math.round(projectedWidth * height / width))
    while (projectedWidth * projectedHeight > maxPixels && projectedWidth > 1) {
      projectedWidth -= 1
      projectedHeight = Math.max(1, Math.round(projectedWidth * height / width))
    }
    return { width: projectedWidth, height: projectedHeight }
  }
  let projectedHeight = Math.max(1, Math.floor(height * scale))
  let projectedWidth = Math.max(1, Math.round(projectedHeight * width / height))
  while (projectedWidth * projectedHeight > maxPixels && projectedHeight > 1) {
    projectedHeight -= 1
    projectedWidth = Math.max(1, Math.round(projectedHeight * width / height))
  }
  return { width: projectedWidth, height: projectedHeight }
}

function collectRetainedInputImages(messages: readonly RequestMessage[]): {
  readonly inputMessages: readonly RequestMessage[]
  readonly retainedCount: number
  readonly uniqueRefs: readonly ImageAttachmentRef[]
} {
  const inputMessages: RequestMessage[] = []
  const refs = new Map<AttachmentId, ImageAttachmentRef>()
  let retainedCount = 0
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'tool') continue
    let hasRetained = false
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) {
        retainedCount += 1
        hasRetained = true
        refs.set(block.attachment.attachmentId, block.attachment)
      }
    }
    if (hasRetained) inputMessages.push(message)
  }
  return { inputMessages, retainedCount, uniqueRefs: [...refs.values()] }
}

async function inspectModelImageCapabilities(
  ctx: Context,
  modelId: string,
  signal?: AbortSignal,
): Promise<{ readonly textOnly: boolean; readonly protocolBridged: boolean }> {
  const { llmEffective } = readNamespaceProfiles(ctx)
  const routeApi = typeof llmEffective?.api === 'string' ? llmEffective.api : undefined
  const source = ctx.get('githubCopilotPreview')
  const snapshot = source?.nativeModelSyncSnapshot()
  const descriptor = snapshot !== undefined && snapshot.isCurrent()
    ? snapshot.models.find(model => model.id === modelId)
    : undefined
  const protocolBridged = descriptor !== undefined
    && routeApi !== undefined
    && !hasCustomTransport(llmEffective)
    && descriptor.api !== routeApi
  if (protocolBridged) {
    return {
      textOnly: descriptor.evidence.visionSupportKnown === true && !descriptor.input.includes('image'),
      protocolBridged: true,
    }
  }

  const llm = ctx.get('llm')
  if (llm !== undefined && typeof llm.resolveModelInfo === 'function') {
    try {
      const info = await llm.resolveModelInfo(GITHUB_COPILOT_PROVIDER_ID, modelId, signal)
      if (info?.inputModalities !== undefined) {
        return { textOnly: !info.inputModalities.includes('image'), protocolBridged: false }
      }
    } catch {
      // Fall back to metadata / settings checks when model info cannot be resolved.
    }
  }

  if (descriptor !== undefined && descriptor.evidence.visionSupportKnown === true) {
    return { textOnly: !descriptor.input.includes('image'), protocolBridged: false }
  }
  if (Array.isArray(llmEffective?.models)) {
    const configured = llmEffective.models.find(entry => isRecord(entry) && entry.id === modelId)
    if (isRecord(configured) && Array.isArray(configured.input) && configured.input.length > 0) {
      return { textOnly: !configured.input.includes('image'), protocolBridged: false }
    }
  }
  return { textOnly: false, protocolBridged: false }
}

export function isVerifiedPayloadTooLargeFailure(failure: LlmFailure): boolean {
  if (failure.code === 'ABORTED') return false
  if (failure.status === 413) return true
  if (failure.status !== undefined && failure.status !== 413) return false
  const leadingStatus = LEADING_HTTP_STATUS.exec(failure.message.trimStart())?.[0]
  if (leadingStatus !== undefined && leadingStatus !== '413') return false
  return PAYLOAD_TOO_LARGE_CODES.has(failure.code) && PAYLOAD_TOO_LARGE_PATTERN.test(failure.message)
}

function isAssistantOutputChunk(chunk: StreamChunk): boolean {
  return chunk.type === 'block-start'
    || chunk.type === 'text-delta'
    || chunk.type === 'reasoning-delta'
    || chunk.type === 'tool-call-delta'
    || chunk.type === 'block-end'
}

function resolveCopilotImageRequestTarget(
  ctx: Context,
  modelId: string,
  ref: ImageAttachmentRef,
  budget: ResolvedCopilotImageBudget,
  protocolBridged: boolean,
): ImageRequestTarget {
  if (!protocolBridged) {
    try {
      const llm = ctx.get('llm') as {
        imageRequestTarget?: (provider: string, model: string, image: ImageAttachmentRef) => ImageRequestTarget
      } | undefined
      if (llm !== undefined && typeof llm.imageRequestTarget === 'function') {
        return llm.imageRequestTarget(GITHUB_COPILOT_PROVIDER_ID, modelId, ref)
      }
    } catch {
      // Fall back to the route image budget formula when the model is not
      // registered in the native adapter snapshot.
    }
  }
  const allocatedBytes = Math.floor(budget.maxRequestImageBytes / budget.requestImageBudgetCount / 4) * 3
  const maxImageBytes = Math.max(
    1,
    Math.min(allocatedBytes, budget.explicitRequestImageMaxBytes ?? DEFAULT_REQUEST_IMAGE_MAX_BYTES),
  )
  const maxDimension = budget.requestImageMaxDimension ?? Infinity
  return {
    ...computeRequestImageDimensions(ref.width, ref.height, budget.requestImagePixelBudget, maxDimension, maxDimension),
    maxImageBytes,
    imageTargetBytes: maxImageBytes,
  }
}

/**
 * Guard native and protocol-bridged `github-copilot` `llm/stream` calls with a
 * tighter default Copilot image budget and automatic recovery from verified
 * HTTP 413 / payload-too-large terminal failures before output begins.
 */
export function installNativeCopilotPayloadGuard(
  ctx: Context,
  config?: LiveInlineConfig,
): () => void {
  let disposed = false
  const offStream = ctx.on('llm/stream', (options: GenerateOptions, next) => {
    if (disposed || options.provider !== GITHUB_COPILOT_PROVIDER_ID) return next()

    const { inputMessages, retainedCount, uniqueRefs } = collectRetainedInputImages(options.messages)

    return (async function* (): AsyncGenerator<StreamChunk> {
      let textOnly = false
      if (retainedCount > 0) {
        if (options.signal?.aborted) {
          yield {
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: { code: 'ABORTED', message: 'Copilot request aborted before image budget check.' },
            },
          }
          return
        }
        const capabilities = await inspectModelImageCapabilities(ctx, options.model, options.signal)
        textOnly = capabilities.textOnly
        if (options.signal?.aborted) {
          yield {
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: { code: 'ABORTED', message: 'Copilot request aborted before image budget check.' },
            },
          }
          return
        }
        if (!textOnly) {
          const budget = resolveCopilotImageBudget(ctx, config)
          const attachments: AttachmentStore | undefined = ctx.get('attachments')
          let bytesById: Map<AttachmentId, number> | undefined
          if (attachments !== undefined && typeof attachments.readImageRequest === 'function') {
            try {
              const prepared = await Promise.all(uniqueRefs.map(ref => {
                const target = resolveCopilotImageRequestTarget(ctx, options.model, ref, budget, capabilities.protocolBridged)
                return attachments.readImageRequest(ref, target, options.signal)
              }))
              if (options.signal?.aborted) {
                yield {
                  type: 'finish',
                  reason: {
                    kind: 'aborted',
                    failure: { code: 'ABORTED', message: 'Copilot request aborted during image budget check.' },
                  },
                }
                return
              }
              bytesById = new Map<AttachmentId, number>()
              for (const [index, ref] of uniqueRefs.entries()) {
                const entry = prepared[index]
                if (entry !== undefined) bytesById.set(ref.attachmentId, entry.bytes)
              }
            } catch {
              if (options.signal?.aborted) {
                yield {
                  type: 'finish',
                  reason: {
                    kind: 'aborted',
                    failure: { code: 'ABORTED', message: 'Copilot request aborted during image budget check.' },
                  },
                }
                return
              }
              // Allow downstream adapter to surface attachment read failures natively;
              // fall back to count-only check below when retained count exceeds budget.
            }
          }

          const offloadImages = bytesById !== undefined
            ? requiredImageOffload(
              inputMessages,
              {
                representation: 'base64',
                maxBytes: budget.maxRequestImageBytes,
                maxImages: budget.maxRequestImages,
                countQuantum: budget.imageOffloadCountQuantum,
              },
              (block: ImageBlock) => bytesById.get(block.attachment.attachmentId) ?? block.attachment.bytes,
            )
            : retainedCount > budget.maxRequestImages
              ? requiredImageOffload(
                inputMessages,
                {
                  representation: 'base64',
                  maxImages: budget.maxRequestImages,
                  countQuantum: budget.imageOffloadCountQuantum,
                },
                () => 0,
              )
              : 0

          if (offloadImages > 0) {
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  code: IMAGE_OFFLOAD_REQUIRED_CODE,
                  message: `Copilot request images exceed the configured image budget (${budget.maxRequestImageBytes} base64 bytes / ${budget.maxRequestImages} images); ${offloadImages} oldest image occurrence(s) must be offloaded.`,
                  offloadImages,
                },
              },
            }
            return
          }
        }
      }

      let yieldedOutput = false
      for await (const chunk of next()) {
        if (isAssistantOutputChunk(chunk)) {
          yieldedOutput = true
          yield chunk
          continue
        }
        if (chunk.type === 'finish'
          && !yieldedOutput
          && options.signal?.aborted !== true
          && chunk.reason.kind === 'error'
          && isVerifiedPayloadTooLargeFailure(chunk.reason.failure)) {
          const failure = chunk.reason.failure
          if (retainedCount > 0 && !textOnly) {
            const offloadImages = Math.max(1, Math.ceil(retainedCount / 2))
            yield {
              ...chunk,
              reason: {
                kind: 'error',
                failure: {
                  ...failure,
                  code: IMAGE_OFFLOAD_REQUIRED_CODE,
                  offloadImages,
                  message: `Copilot request exceeded upstream payload limit (offloading ${offloadImages} of ${retainedCount} retained image(s)): ${failure.message}`,
                },
              },
            }
            return
          }
          const { offloadImages: _ignored, ...restFailure } = failure
          yield {
            ...chunk,
            reason: {
              kind: 'error',
              failure: {
                ...restFailure,
                code: CONTEXT_WINDOW_EXCEEDED_CODE,
                message: `Copilot request exceeded upstream payload limit with no remaining inline images; requesting compaction: ${failure.message}`,
              },
            },
          }
          return
        }
        yield chunk
      }
    })()
  }, { prepend: true })

  return () => {
    disposed = true
    offStream()
  }
}
