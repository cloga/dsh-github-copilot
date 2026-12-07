/** Account-scoped Copilot model integration for the native DSH runtime. */

import type { Context } from '@deepseek-ai/cordis'
import AuthorizationService from '@deepseek-ai/dsh-authorization'
import GitHubCopilotDualModel from './dual-model-host.ts'
import GitHubCopilotUsageController from './copilot-usage-host.ts'
import GitHubCopilotAccountsController from './copilot-accounts-host.ts'
import { SessionAccountsHost } from './session-accounts-host.ts'
import { SessionAccountController } from './session-accounts-controller.ts'
import { installTurnAccountHooks } from './turn-account-hooks.ts'
import { installContextEvidence } from './context-evidence.ts'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import { readInlineConfig } from './config.ts'
import type { InlineConfig, LiveInlineConfig } from './config.ts'
import { assertDshCompatibility } from './compatibility.ts'
import { readSettingsNamespace } from './settings-reader.ts'
import GitHubCopilotAuthorizationController from './authorization-controller.ts'
import previewPlugin from './preview-route.ts'
import { installAutoReviewSampling } from './auto-review-sampling.ts'
import { installNativeCopilotHeaders } from './native-copilot-headers.ts'
import { installNativeCopilotPayloadGuard } from './native-copilot-payload-guard.ts'
import { installNativeCopilotProtocolDispatch } from './native-copilot-protocol-dispatch.ts'
import { createNativeCopilotSearch, NativeCopilotSearchController } from './native-copilot-search.ts'
export {
  COPILOT_HOSTED_SEARCH_PROVIDER_ID,
  GITHUB_COPILOT_HOSTED_SEARCH_PROVIDER_ID,
} from './traditional-search.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'github-copilot'

/**
 * Bootstrap dependency. The integration itself is mounted below only after
 * every service in {@link integrationInject}, including authorization, is
 * active.
 */
export const inject = ['credentials']

const integrationInject = [
  'llm',
  'systemPrompt',
  'settings',
  'credentials',
  'authorization',
  'agentDefaultModel',
]

/** Settings namespace carrying this plugin's section. */
export const GITHUB_COPILOT_SETTINGS_NAMESPACE = 'github-copilot' as SettingsNamespace

/** Schema of the plugin's settings section, exported for composition consumers. */
export { Config } from './config.ts'
export type { InlineConfig } from './config.ts'
export {
  NO_DEFAULT_SEARCH_PROVIDER,
  WEB_SEARCH_ROUTING_SETTINGS_NAMESPACE,
  WebSearchRoutingConfigSchema,
} from './web-search-routing-config.ts'
export type { WebSearchRoutingConfig } from './web-search-routing-config.ts'
export { assertDshCompatibility, DSH_COMPATIBILITY } from './compatibility.ts'
export { createCopilotSystemTrustAgent } from './copilot-system-trust.ts'
export { getHostPiAiManifestPath } from './host-pi-ai.ts'
export {
  GITHUB_COPILOT_CREDENTIAL_KEY,
  GitHubCopilotAuthorizationController,
  describeGitHubCopilotProviderProfile,
  ensureGitHubCopilotProviderProfile,
  LLM_PI_AI_SETTINGS_NAMESPACE,
} from './authorization-controller.ts'
export type {
  AuthorizationNoticeView,
  GitHubCopilotAuthorizationPhase,
  GitHubCopilotAuthorizationView,
  GitHubCopilotRouteView,
} from './authorization-controller.ts'

/** Register model integration after the required native services are available. */
export function apply(ctx: Context, config: LiveInlineConfig): void {
  ctx.effect(() => installAutoReviewSampling(ctx))
  ctx.effect(() => installNativeCopilotHeaders(ctx))
  ctx.effect(() => installNativeCopilotPayloadGuard(ctx, config))
  ctx.effect(() => installNativeCopilotProtocolDispatch(ctx, config))
  ctx.inject(['web', 'llm', 'settings', 'credentials', 'loader', 'pluginPackages'], scope => {
    const provider = createNativeCopilotSearch(scope)
    new NativeCopilotSearchController(scope, provider)
    scope.effect(() => scope.web.registerSearchProvider(provider))
  })
  installContextEvidence(ctx)
  ensureAuthorization(ctx)
  ctx.inject(integrationInject, (integrationCtx) => {
    integrationCtx.plugin(GitHubCopilotAccountsController)
    integrationCtx.inject(['githubCopilotAccounts'], accountsCtx => {
      activate(accountsCtx, config)
    })
  })
}

/**
 * Reuse an authorization provider already mounted by Core. rc.2 profiles do
 * not mount one, so the package's runtime dependency supplies it. The
 * non-strict lookup also sees a provider whose owning fiber is still loading;
 * the registry check covers this package's provider while it is pending.
 */
function ensureAuthorization(ctx: Context): void {
  if (ctx.get('authorization', false) !== undefined || ctx.registry.has(AuthorizationService)) return
  ctx.plugin(AuthorizationService)
}

/** Activate the integration only after the complete DSH service contract is available. */
function activate(ctx: Context, config: LiveInlineConfig): void {
  assertDshCompatibility(ctx)
  const current = (): InlineConfig => {
    const base = readInlineConfig(config)
    const value = readSettingsNamespace(ctx, GITHUB_COPILOT_SETTINGS_NAMESPACE)
    return typeof value === 'object' && value !== null ? { ...base, ...value } : base
  }
  const sessionAccounts = new SessionAccountsHost(ctx)
  ctx.provide('githubCopilotSessionAccounts', sessionAccounts)
  ctx.plugin({ apply(scope) { new SessionAccountController(scope, sessionAccounts) } })
  installTurnAccountHooks(ctx, sessionAccounts)
  ctx.plugin(previewPlugin, { registerLegacyProvider: false,
    accountModelSettings: () => current(), chatRequestSettings: () => current(), requestBudgetSettings: () => {
    const selected = current()
    return { safetyTokens: selected.requestBudgetSafetyTokens, pressureRatio: selected.requestBudgetPressureRatio,
      compactionReasoning: selected.compactionReasoning }
  } })
  ctx.plugin(GitHubCopilotAuthorizationController)
  ctx.plugin(GitHubCopilotDualModel)
  ctx.plugin(GitHubCopilotUsageController)

}
