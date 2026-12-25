import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-experimental-auto-review'
import type { GenerateOptions, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import { isAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import { GITHUB_COPILOT_PREVIEW_PROVIDER_ID } from './copilot-identity.ts'
import { currentSearchInitiator } from './current-provider.ts'
import type {} from './preview-route.ts'
import { captureNativeCopilot, NATIVE_COPILOT } from './native-copilot-access.ts'
import { onSettingsNamespaceUpdated } from './settings-reader.ts'

const REVIEWER = '@deepseek-ai/dsh-experimental-auto-review'
const CORE_VERSIONS = new Set(['0.2.0-rc.2', '0.2.1-alpha.4', '0.2.1-alpha.5', '0.2.1-rc.3', '0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'])

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function streamService(value: unknown): value is Pick<LlmRuntime, 'stream' | 'prepareCall'> {
  return record(value) && typeof value.stream === 'function' && typeof value.prepareCall === 'function'
}

/** Resolve the published callback, never the configured entry's display name. */
export async function isNativeReviewerContext(caller: Context): Promise<boolean> {
  const fiber = caller.fiber
  const entry = fiber.entry
  if (entry === undefined || entry.fiber?.ctx.fiber !== fiber || entry.options.name !== REVIEWER
    || fiber.runtime === null || fiber.uid === null) return false
  const base = entry.parent.tree.ctx.baseUrl
  const packages = caller.get('pluginPackages')
  if (base === undefined || packages === undefined) return false
  const owner = packages.packageOf(REVIEWER, base)
  if (owner?.name !== REVIEWER || owner.version === undefined || !CORE_VERSIONS.has(owner.version)) return false
  const importedOwner = packages.packageOf(REVIEWER, import.meta.url)
  if (importedOwner?.manifestPath !== owner.manifestPath) return false
  const module: unknown = await import(REVIEWER)
  return record(module) && typeof module.apply === 'function' && module.apply === fiber.runtime.callback
    && fiber.uid !== null && entry.fiber?.ctx.fiber === fiber && entry.options.name === REVIEWER
}

/** Reversible service-read delegation; neither the native service nor its context is changed. */
export function installAutoReviewSampling(ctx: Context): () => void {
  let active = true
  const lifecycle = new AbortController()
  const diagnosed = new Set<string>()
  const diagnose = (code: string) => {
    if (diagnosed.has(code)) return
    diagnosed.add(code)
    ctx.logger.warn(`github-copilot: Auto reviewer sampling scope unavailable (${code})`)
  }
  const dispose = ctx.on('internal/get', (caller, name, _error, next) => {
    const native: unknown = next()
    if (!active || name !== 'llm' || !streamService(native)) return native
    const entry = caller.fiber.entry
    if (entry === undefined || entry.fiber?.ctx.fiber !== caller.fiber || entry.options.name !== REVIEWER) return native
    const runtime = native
    const scopedStream = (options: GenerateOptions): AsyncIterable<StreamChunk> => (async function* () {
      const canonical = options.provider === NATIVE_COPILOT
      if (!active || !canonical && options.provider !== GITHUB_COPILOT_PREVIEW_PROVIDER_ID
        || canonical && (options.purpose !== 'auto-review' || isAgentLoopRequest(options))) {
        yield* runtime.stream(options)
        return
      }
      let identified: boolean
      try {
        identified = await isNativeReviewerContext(caller)
      } catch {
        diagnose('COPILOT_AUTO_REVIEW_IDENTITY_UNAVAILABLE')
        yield* runtime.stream(options)
        return
      }
      if (!active || !identified) {
        if (active) diagnose('COPILOT_AUTO_REVIEW_IDENTITY_UNPROVEN')
        yield* runtime.stream(options)
        return
      }
      if (canonical) {
        const route = await captureNativeCopilot(ctx, diagnose)
        if (!route || route.models.get(options.model)?.api !== 'openai-responses') {
          diagnose('COPILOT_AUTO_REVIEW_NATIVE_ROUTE_UNPROVEN')
          yield* runtime.stream(options)
          return
        }
        const invalidation = new AbortController()
        const signal = AbortSignal.any([lifecycle.signal, invalidation.signal, ...(options.signal ? [options.signal] : [])])
        const stopSettings = onSettingsNamespaceUpdated(ctx, namespace => {
          if (namespace === route.namespace) invalidation.abort()
        })
        const stopAdapters = ctx.on('llm/adapters-updated', () => invalidation.abort())
        try {
          signal.throwIfAborted()
          route.assertCurrent()
          const prepared = await runtime.prepareCall({
            provider: options.provider, model: options.model,
            ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
            ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
            ...(options.stop === undefined ? {} : { stop: options.stop }),
          }, signal)
          // Once prepared, never fall back to another generation or resend on failure.
          signal.throwIfAborted()
          route.assertCurrent()
          if (!await isNativeReviewerContext(caller)) throw new Error('COPILOT_AUTO_REVIEW_IDENTITY_REVOKED')
          signal.throwIfAborted()
          route.assertCurrent()
          const request = { ...options, temperature: undefined, ...prepared.config, signal }
          if (Object.isFrozen(options)) Object.freeze(request)
          yield* prepared.stream(request)
        } finally {
          stopSettings()
          stopAdapters()
        }
        return
      }
      const preview = ctx.get('githubCopilotPreview')
      if (preview === undefined) {
        diagnose('COPILOT_AUTO_REVIEW_ROUTE_UNAVAILABLE')
        yield* runtime.stream(options)
        return
      }
      await preview.discover({ signal: options.signal })
      const route = preview.recoveryLimits(options.model, currentSearchInitiator(ctx))
      if (!active || route?.api !== 'openai-responses') {
        if (active && route === undefined) diagnose('COPILOT_AUTO_REVIEW_ROUTE_UNPROVEN')
        yield* runtime.stream(options)
        return
      }
      route.assertCurrent()
      const signal = options.signal === undefined ? lifecycle.signal : AbortSignal.any([options.signal, lifecycle.signal])
      const request = { ...options, temperature: undefined, signal }
      if (Object.isFrozen(options)) Object.freeze(request)
      yield* runtime.stream(request)
    })()
    return new Proxy(runtime, {
      get(target, key) { return key === 'stream' ? scopedStream : Reflect.get(target, key, target) },
    })
  })
  return () => {
    active = false
    lifecycle.abort()
    dispose()
    diagnosed.clear()
  }
}
