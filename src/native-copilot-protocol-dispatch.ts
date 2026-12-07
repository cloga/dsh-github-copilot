import type { Context } from '@deepseek-ai/cordis'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-fs'
import {
  contentHasFile, contentHasImage, LlmError, projectFilesToText,
  projectImagesForTextModel, projectToolUpdates, resolveImageAttachmentAccess, resolveRetryPolicy,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmFailure, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
import { Config as PiAiConfig, PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import type { ResolvedPiAiProviderProfile } from '@deepseek-ai/dsh-llm-pi-ai'
import { createModels, defaultProviderAuthContext } from '@earendil-works/pi-ai'
import type { OAuthAuth, Provider } from '@earendil-works/pi-ai'
import { githubCopilotProvider } from '@earendil-works/pi-ai/providers/github-copilot'
import type { AccountModelApi, AccountModelDescriptor } from './account-model-catalog.ts'
import { LLM_PI_AI_SETTINGS_NAMESPACE } from './authorization-controller.ts'
import type { LiveInlineConfig } from './config.ts'
import {
  certifyCopilotNativeRefresh, createGitHubCopilotCredentialStore, observeCopilotNativeRefresh, trustedGitHubCopilotBaseUrl,
} from './copilot-auth.ts'
import { normalizeGitHubCopilotOAuthCredential } from './copilot-grant.ts'
import { GITHUB_COPILOT_CREDENTIAL_KEY, GITHUB_COPILOT_PROVIDER_ID } from './copilot-identity.ts'
import { abortable } from './http.ts'
import { captureNativeCopilotCatalog } from './native-copilot-access.ts'
import { resolveCopilotImageBudget } from './native-copilot-payload-guard.ts'
import { accountModelFromDescriptor } from './preview-provider.ts'
import { readSettingsNamespace } from './settings-reader.ts'

const SUPPORTED_APIS = new Set<AccountModelApi>(['anthropic-messages', 'openai-responses', 'openai-completions'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasCustomTransport(profile: Record<string, unknown>): boolean {
  return ['apiKeyEnv', 'baseURL', 'headers'].some(key => {
    const field = profile[key]
    return field !== undefined && field !== '' && (!isRecord(field) || Object.keys(field).length > 0)
  })
}

function readNativeRouteProfile(ctx: Context): {
  readonly profile: Record<string, unknown>
  readonly routeApi: AccountModelApi
} | undefined {
  const settings = readSettingsNamespace(ctx, LLM_PI_AI_SETTINGS_NAMESPACE)
  if (!isRecord(settings) || !isRecord(settings.providers)) return undefined
  const profile = settings.providers[GITHUB_COPILOT_PROVIDER_ID]
  if (!isRecord(profile) || hasCustomTransport(profile)) return undefined
  const api = profile.api
  if (typeof api !== 'string' || !SUPPORTED_APIS.has(api as AccountModelApi)) return undefined
  return { profile, routeApi: api as AccountModelApi }
}

function positiveOption(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function readDefaultProviderProfile(): Record<string, unknown> | undefined {
  const providers: unknown = PiAiConfig({
    providers: { [GITHUB_COPILOT_PROVIDER_ID]: { api: 'openai-responses' } },
  }).providers
  const map = isRecord(providers) && typeof providers.get === 'function'
    ? (providers.get as () => unknown)()
    : providers
  if (!isRecord(map)) return undefined
  const entry = map[GITHUB_COPILOT_PROVIDER_ID]
  return isRecord(entry) ? entry : undefined
}

function buildProtocolBridgeProfile(
  ctx: Context,
  config: LiveInlineConfig | undefined,
  profile: Record<string, unknown>,
  descriptor: AccountModelDescriptor,
  baseURL: string,
  native: Provider,
): ResolvedPiAiProviderProfile {
  const defaults = readDefaultProviderProfile()
  const imageBudget = resolveCopilotImageBudget(ctx, config)
  const piModel = Object.freeze({
    ...accountModelFromDescriptor(descriptor, baseURL),
    provider: GITHUB_COPILOT_PROVIDER_ID,
  })
  const piProvider: Provider = {
    id: GITHUB_COPILOT_PROVIDER_ID,
    name: 'GitHub Copilot',
    baseUrl: baseURL,
    auth: native.auth,
    getModels: () => [piModel],
    stream: (model, context, options) => native.stream(model, context, options),
    streamSimple: (model, context, options) => native.streamSimple(model, context, options),
  }
  const streamIdleTimeoutMs = positiveOption(profile.streamIdleTimeoutMs, positiveOption(defaults?.streamIdleTimeoutMs, 600_000))
  return Object.freeze({
    provider: GITHUB_COPILOT_PROVIDER_ID,
    displayName: 'GitHub Copilot',
    piProvider,
    ...(typeof profile.timeoutMs === 'number' && Number.isFinite(profile.timeoutMs) && profile.timeoutMs > 0
      ? { timeoutMs: profile.timeoutMs } : {}),
    ...(typeof profile.websocketConnectTimeoutMs === 'number' && Number.isFinite(profile.websocketConnectTimeoutMs) && profile.websocketConnectTimeoutMs > 0
      ? { websocketConnectTimeoutMs: profile.websocketConnectTimeoutMs } : {}),
    streamIdleTimeoutMs,
    maxRequestImageBytes: imageBudget.maxRequestImageBytes,
    maxRequestImages: imageBudget.maxRequestImages,
    imageOffloadCountQuantum: imageBudget.imageOffloadCountQuantum,
    requestImageBudgetCount: imageBudget.requestImageBudgetCount,
    requestImagePixelBudget: imageBudget.requestImagePixelBudget,
    ...(imageBudget.requestImageMaxDimension === undefined ? {} : { requestImageMaxDimension: imageBudget.requestImageMaxDimension }),
    ...(imageBudget.explicitRequestImageMaxBytes === undefined ? {} : { maxImageBytes: imageBudget.explicitRequestImageMaxBytes }),
    retryPolicy: resolveRetryPolicy(undefined, GITHUB_COPILOT_PROVIDER_ID),
    configuredMaxTokens: new Map<string, number>(),
    modelErrors: new Map<string, string>(),
  })
}

function fileReadPath(ctx: Context, ref: FileAttachmentRef): string | undefined {
  let hostPath: string | undefined
  try { hostPath = ctx.get('attachments')?.fileHostPath(ref) }
  catch { return undefined }
  if (hostPath === undefined) return undefined
  return ctx.get('fs')?.processPathFromHostPath(hostPath)
}

function failureChunk(error: unknown, signal?: AbortSignal): StreamChunk {
  const failure: LlmFailure = error instanceof LlmError
    ? error.failure
    : {
      code: signal?.aborted ? 'ABORTED' : 'PI_AI_ERROR',
      message: error instanceof Error && error.message.length > 0
        ? error.message
        : 'GitHub Copilot protocol dispatch failed',
    }
  return {
    type: 'finish',
    reason: signal?.aborted || failure.code === 'ABORTED'
      ? { kind: 'aborted', failure }
      : { kind: 'error', failure },
  }
}

/**
 * Dispatch native `github-copilot` models whose account-verified wire protocol
 * differs from the provider-wide `llm-pi-ai.providers.github-copilot.api`
 * through the published `PiAiAdapter` and canonical OAuth grant.
 */
export function installNativeCopilotProtocolDispatch(ctx: Context, config?: LiveInlineConfig): () => void {
  let disposed = false
  const activeControllers = new Set<AbortController>()
  const revokeActive = () => {
    for (const controller of activeControllers) controller.abort()
  }
  const refreshListener = Symbol('native-copilot-protocol-dispatch')
  const offCredential = ctx.on('credentials/record-updated', key => {
    if (key !== GITHUB_COPILOT_CREDENTIAL_KEY) return
    const refresh = observeCopilotNativeRefresh(ctx, key, undefined, refreshListener)
    if (refresh === undefined) {
      revokeActive()
      return
    }
    void refresh.then(committed => {
      if (!disposed && !committed) revokeActive()
    })
  })

  const offStream = ctx.on('llm/stream', (options, next) => {
    if (disposed || options.provider !== GITHUB_COPILOT_PROVIDER_ID) return next()
    const route = readNativeRouteProfile(ctx)
    if (route === undefined) return next()

    const source = ctx.get('githubCopilotPreview')
    if (source === undefined) return next()

    const initialSnapshot = source.nativeModelSyncSnapshot()
    if (initialSnapshot !== undefined && initialSnapshot.isCurrent()) {
      const initialDescriptor = initialSnapshot.models.find(model => model.id === options.model)
      if (initialDescriptor === undefined || initialDescriptor.api === route.routeApi) {
        return next()
      }
    }

    return (async function* (): AsyncGenerator<StreamChunk> {
      const controller = new AbortController()
      activeControllers.add(controller)
      const signal = options.signal === undefined
        ? controller.signal
        : AbortSignal.any([options.signal, controller.signal])
      try {
        signal.throwIfAborted()
        let snapshot = source.nativeModelSyncSnapshot()
        if (snapshot === undefined || !snapshot.isCurrent()) {
          await abortable(source.discoverNativeModelSync(), signal)
          snapshot = source.nativeModelSyncSnapshot()
        }
        if (disposed || snapshot === undefined || !snapshot.isCurrent()) {
          yield* next()
          return
        }
        const descriptor = snapshot.models.find(model => model.id === options.model)
        const currentRoute = readNativeRouteProfile(ctx)
        if (descriptor === undefined || currentRoute === undefined || descriptor.api === currentRoute.routeApi) {
          yield* next()
          return
        }

        const nativeCatalog = await abortable(captureNativeCopilotCatalog(ctx), signal)
        if (disposed || nativeCatalog === undefined || nativeCatalog.namespace !== LLM_PI_AI_SETTINGS_NAMESPACE) {
          yield* next()
          return
        }

        const store = createGitHubCopilotCredentialStore(ctx)
        const native = githubCopilotProvider()
        const oauth = native.auth.oauth
        const certifiedOAuth: OAuthAuth | undefined = oauth === undefined ? undefined : {
          ...oauth,
          async refresh(credential, refreshSignal) {
            const previous = normalizeGitHubCopilotOAuthCredential(credential)
            const result = normalizeGitHubCopilotOAuthCredential(await oauth.refresh(credential, refreshSignal))
            await certifyCopilotNativeRefresh(previous, result, oauth.toAuth, refreshSignal)
            return result
          },
        }
        const certifiedProvider: Provider = certifiedOAuth === undefined ? native : {
          ...native,
          auth: { ...native.auth, oauth: certifiedOAuth },
        }
        const authModels = createModels({ credentials: store })
        authModels.setProvider(certifiedProvider)
        const stored = await abortable(store.read(GITHUB_COPILOT_PROVIDER_ID), signal)
        if (stored?.type !== 'oauth') {
          throw new LlmError('COPILOT_PROTOCOL_DISPATCH_AUTH_UNAVAILABLE', 'AUTH')
        }
        const auth = await abortable(authModels.getAuth(GITHUB_COPILOT_PROVIDER_ID), signal)
        nativeCatalog.assertCurrent()
        const refreshed = await abortable(store.read(GITHUB_COPILOT_PROVIDER_ID), signal)
        const grant = normalizeGitHubCopilotOAuthCredential(refreshed)
        if (!auth?.auth.apiKey || grant.access !== auth.auth.apiKey || grant.expires <= Date.now()) {
          throw new LlmError('COPILOT_PROTOCOL_DISPATCH_AUTH_UNAVAILABLE', 'AUTH')
        }
        const baseURL = trustedGitHubCopilotBaseUrl(auth.auth.baseUrl, grant)

        const resolvedProfile = buildProtocolBridgeProfile(ctx, config, currentRoute.profile, descriptor, baseURL, certifiedProvider)
        const adapter = new PiAiAdapter({
          profiles: () => new Map([[GITHUB_COPILOT_PROVIDER_ID, resolvedProfile]]),
          resolveApiKey: async () => undefined,
          auth: { credentials: store, authContext: defaultProviderAuthContext() },
          prepareHeaders: (request, headers) => ctx.waterfall('llm-pi-ai/request-headers', request, headers, () => headers),
          resolveAttachments: () => ctx.get('attachments'),
          resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(
            attachments,
            hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath),
            ref,
          ),
        })

        const prepared = await adapter.prepareCall(GITHUB_COPILOT_PROVIDER_ID, options.model, signal)
        let projectedMessages: readonly RequestMessage[] = options.messages
        if (projectedMessages.some(message => contentHasFile(message.content))) {
          projectedMessages = projectFilesToText(projectedMessages, ref => fileReadPath(ctx, ref))
        }
        if (prepared.model.inputModalities !== undefined
          && !prepared.model.inputModalities.includes('image')
          && projectedMessages.some(message => contentHasImage(message.content))) {
          projectedMessages = projectImagesForTextModel(projectedMessages)
        }
        const projectedTools = projectToolUpdates(
          projectedMessages,
          options.tools,
          prepared.model.toolUpdate,
          options.toolHistory,
        )
        const streamOptions: GenerateOptions = {
          ...options,
          messages: [...projectedTools.messages],
          ...(projectedTools.tools === undefined ? {} : { tools: [...projectedTools.tools] }),
          signal,
        }
        yield* prepared.stream(streamOptions)
      } catch (error: unknown) {
        yield failureChunk(error, options.signal ?? signal)
      } finally {
        activeControllers.delete(controller)
      }
    })()
  })

  return () => {
    disposed = true
    revokeActive()
    offCredential()
    offStream()
  }
}
