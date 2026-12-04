/**
 * Settings for managed account requests and inline hosted search, including
 * separate stream bounds. Credentials and model transport remain native-owned.
 * @module dsh-github-copilot/config
 */

import z from '@deepseek-ai/schemastery'
import { DEFAULT_REQUEST_BUDGET_POLICY } from './request-budget.ts'
import { DEFAULT_AUTO_ASSESSMENT_TIMEOUT_MS } from './auto-task-assessment.ts'
import type { RequestBudgetPolicy } from './request-budget.ts'
import { WebSearchRoutingConfigSchema } from './web-search-routing-config.ts'
import type { WebSearchRoutingConfig } from './web-search-routing-config.ts'
import { readConfigValue } from './settings-reader.ts'
import type { LiveSetting } from './settings-reader.ts'
import type { ParentModelBinding } from './parent-model-follow.ts'
import type { SessionAccountPreference } from './session-accounts.ts'
import type { SessionContinuationPreference } from './session-continuation-types.ts'

/** Default Copilot request image base64-byte budget (6 MiB). */
export const DEFAULT_CHAT_MAX_REQUEST_IMAGE_BYTES = 6_291_456
/** Default Copilot retained request image count budget. */
export const DEFAULT_CHAT_MAX_REQUEST_IMAGES = 12

/** Plugin configuration. Defaults make the current chat route decide. */
export interface InlineConfig {
  /** Retired hidden leaves preserve existing settings; they do not enable collection. */
  diagnosticsEnabled?: boolean
  autoAllocationDiagnosticsEnabled?: boolean
  requestDiagnosticsEnabled?: boolean
  nativeDiagnosticsEnabled?: boolean
  /** Hosted-search switch; managed chat requests remain enabled. */
  enabled: boolean
  /**
   * Provider whitelist (llm-pi-ai route keys). Empty = follow the current
   * chat route, whose candidates decide whether the plugin can serve.
   */
  providers: string[]
  /** Append `include: ['web_search_call.action.sources']` to wire requests. */
  includeSources: boolean
  /** Strip function-tool variants of the server-side web tools from the wire. */
  stripServerTools: boolean
  /** Idle bound for one inline request, in milliseconds. */
  idleTimeoutMs: number
  /** Managed chat byte-idle interval; separate from hosted search. */
  chatStreamIdleTimeoutMs?: number
  /** Enable bounded HTTP byte-aware liveness without fabricated assistant progress. */
  chatStreamLiveness?: boolean
  /** Native request image projection byte budget; changing it can offload older images. */
  chatMaxRequestImageBytes?: number
  /** Native request retained image count budget; changing it can offload older images. */
  chatMaxRequestImages?: number
  /** Default-off lossless gzip for eligible managed Responses HTTP requests. */
  responsesRequestCompression?: boolean
  /** Default-off override omitting temperature from all managed Responses requests. */
  responsesOmitTemperature?: boolean
  /** Verify the endpoint executes native search before serving. */
  probe: boolean
  /** Bound on one probe request, in milliseconds. */
  probeTimeoutMs: number
  /** Maximum reuse of account model metadata; credential proof guards still take precedence. */
  accountModelTtlMs?: number
  /** Minimum delay after failed passive discovery; explicit Refresh bypasses it. */
  accountModelFailureCooldownMs?: number
  /** Exact account model IDs hidden from the managed directory and every Auto candidate pool. */
  excludedModelIds?: string[]
  /** User-marked costly IDs; reduced positive Auto weight, independent of category. */
  highCostModelIds?: string[]
  /** Opaque profile-wide account selector; absence retains canonical compatibility. */
  activeAccountId?: string
  /** Explicit Session overrides; absence means follow the profile default. */
  sessionAccounts?: SessionAccountPreference[]
  /** Explicit lossy continuation consent for exact Sessions, never inherited. */
  sessionContinuation?: SessionContinuationPreference[]
  continuationDefaultHistory?: { enabled: boolean; changedAt: number }[]
  /** Explicit native child/direct-parent enrollments; empty preserves native routing. */
  parentModelFollow?: ParentModelBinding[]
  /** Profile-wide next-turn policy for supported native children. */
  followParentModel?: boolean
  /** Default-on bounded task assessment; explicit false opts out of auxiliary inference. */
  autoSemanticAssessment?: boolean
  /** Total preparation/response budget; finite wait, independent of native Chat deadlines. */
  autoSemanticAssessmentTimeoutMs?: number
  /** Exact account classifier ID; empty keeps metadata-driven automatic selection. */
  autoSemanticAssessmentModel?: string
  /** Capture bounded local candidate opportunities for future policy review. */
  autoAllocationEvidence?: boolean
  /** Estimated managed-route input headroom, separate from truthful catalog capacities. */
  requestBudgetSafetyTokens?: number
  /** Fraction of admissible input used by eligible automatic-compaction requests. */
  requestBudgetPressureRatio?: number
  /** Supported low effort only for summary calls with no already resolved effort. */
  compactionReasoning?: RequestBudgetPolicy['compactionReasoning']
  /** Route the official web-search consumer by initiating Session when the bundle isolate is mounted. */
  routeWebSearch?: boolean
  /** Automatic fallback, disclosed in results; no per-search approval dialog. */
  searchFallback?: 'none' | 'deepseek'
  /** Optional authoritative legacy override; otherwise hosted search resolves bounded account-owned candidates independently of Chat. */
  searchModel?: string
  /** Explicit native Copilot hosted-search model; empty retains automatic selection. */
  nativeSearchModel?: string
  /** Provider routing folded into this plugin entry on current Core releases. */
  searchRouting?: WebSearchRoutingConfig
  /** Internal JSON backup of route leaves temporarily owned by the GPT-6 overlay. */
  temporaryRouteBackup?: string
}

export type LiveInlineConfig = Omit<InlineConfig, 'diagnosticsEnabled' | 'autoAllocationDiagnosticsEnabled' | 'requestDiagnosticsEnabled' | 'nativeDiagnosticsEnabled' | 'searchModel' | 'nativeSearchModel' | 'searchRouting' | 'temporaryRouteBackup' | 'excludedModelIds' | 'highCostModelIds' | 'parentModelFollow' | 'followParentModel' | 'activeAccountId' | 'sessionAccounts' | 'sessionContinuation' | 'continuationDefaultHistory' | 'autoSemanticAssessmentTimeoutMs' | 'autoSemanticAssessmentModel'> & {
  autoSemanticAssessmentTimeoutMs?: number | LiveSetting<number>
  autoSemanticAssessmentModel?: string | LiveSetting<string>
  continuationDefaultHistory?: InlineConfig['continuationDefaultHistory'] | LiveSetting<ArrayLike<{ enabled: boolean; changedAt: number }>>
  sessionContinuation?: SessionContinuationPreference[] | LiveSetting<ArrayLike<SessionContinuationPreference>>
  sessionAccounts?: SessionAccountPreference[] | LiveSetting<ArrayLike<SessionAccountPreference>>
  diagnosticsEnabled?: boolean | LiveSetting<boolean>
  autoAllocationDiagnosticsEnabled?: boolean | LiveSetting<boolean>
  requestDiagnosticsEnabled?: boolean | LiveSetting<boolean>
  nativeDiagnosticsEnabled?: boolean | LiveSetting<boolean>
  activeAccountId?: string | LiveSetting<string | undefined>
  followParentModel?: boolean | LiveSetting<boolean>
  parentModelFollow?: ParentModelBinding[] | LiveSetting<ArrayLike<ParentModelBinding>>
  highCostModelIds?: string[] | LiveSetting<ArrayLike<string>>
  excludedModelIds?: string[] | LiveSetting<ArrayLike<string>>
  searchModel?: string | LiveSetting<string | undefined>
  nativeSearchModel?: string | LiveSetting<string>
  searchRouting?: WebSearchRoutingConfig | LiveSetting<WebSearchRoutingConfig | undefined>
  temporaryRouteBackup?: string | LiveSetting<string | undefined>
}

export type ResolvedInlineConfig = Omit<InlineConfig, 'diagnosticsEnabled' | 'autoAllocationDiagnosticsEnabled' | 'requestDiagnosticsEnabled' | 'nativeDiagnosticsEnabled' | 'searchModel' | 'nativeSearchModel' | 'searchRouting' | 'temporaryRouteBackup' | 'excludedModelIds' | 'highCostModelIds' | 'parentModelFollow' | 'followParentModel' | 'activeAccountId' | 'sessionAccounts' | 'sessionContinuation' | 'continuationDefaultHistory' | 'autoSemanticAssessmentTimeoutMs' | 'autoSemanticAssessmentModel'> & {
  autoSemanticAssessmentTimeoutMs: LiveSetting<number>
  autoSemanticAssessmentModel: LiveSetting<string>
  diagnosticsEnabled: LiveSetting<boolean>
  autoAllocationDiagnosticsEnabled: LiveSetting<boolean>
  requestDiagnosticsEnabled: LiveSetting<boolean>
  nativeDiagnosticsEnabled: LiveSetting<boolean>
  continuationDefaultHistory: LiveSetting<ArrayLike<{ enabled: boolean; changedAt: number }>>
  sessionContinuation: LiveSetting<ArrayLike<SessionContinuationPreference>>
  sessionAccounts: LiveSetting<ArrayLike<SessionAccountPreference>>
  activeAccountId: LiveSetting<string | undefined>
  followParentModel: LiveSetting<boolean>
  parentModelFollow: LiveSetting<ArrayLike<ParentModelBinding>>
  highCostModelIds: LiveSetting<ArrayLike<string>>
  excludedModelIds: LiveSetting<ArrayLike<string>>
  searchModel: LiveSetting<string | undefined>
  nativeSearchModel: LiveSetting<string>
  searchRouting: LiveSetting<WebSearchRoutingConfig>
  temporaryRouteBackup: LiveSetting<string | undefined>
}

/** Keep native live references at the boundary; request code consumes plain snapshots. */
export function readInlineConfig(config: LiveInlineConfig): InlineConfig {
  const exclusions = readConfigValue<ArrayLike<string> | undefined>(config.excludedModelIds)
  const highCost = readConfigValue<ArrayLike<string> | undefined>(config.highCostModelIds)
  const bindings = readConfigValue<ArrayLike<ParentModelBinding> | undefined>(config.parentModelFollow)
  const accounts = readConfigValue<ArrayLike<SessionAccountPreference> | undefined>(config.sessionAccounts)
  const continuation = readConfigValue<ArrayLike<SessionContinuationPreference> | undefined>(config.sessionContinuation)
  const defaults = readConfigValue<ArrayLike<{ enabled: boolean; changedAt: number }> | undefined>(config.continuationDefaultHistory)
  return {
    ...config,
    autoSemanticAssessmentTimeoutMs: readConfigValue(config.autoSemanticAssessmentTimeoutMs),
    autoSemanticAssessmentModel: readConfigValue(config.autoSemanticAssessmentModel),
    diagnosticsEnabled: readConfigValue(config.diagnosticsEnabled),
    autoAllocationDiagnosticsEnabled: readConfigValue(config.autoAllocationDiagnosticsEnabled),
    requestDiagnosticsEnabled: readConfigValue(config.requestDiagnosticsEnabled),
    nativeDiagnosticsEnabled: readConfigValue(config.nativeDiagnosticsEnabled),
    continuationDefaultHistory: defaults === undefined ? undefined : Array.from(defaults,
      row => ({ enabled: row.enabled, changedAt: row.changedAt })),
    sessionContinuation: continuation === undefined ? undefined : Array.from(continuation,
      row => ({ sessionId: row.sessionId, version: row.version, consentedAt: row.consentedAt,
        ...row.enabled === undefined ? {} : { enabled: row.enabled } })),
    activeAccountId: readConfigValue(config.activeAccountId),
    sessionAccounts: accounts === undefined ? undefined : Array.from(accounts, account => ({
      sessionId: account.sessionId, accountId: account.accountId,
    })),
    excludedModelIds: exclusions === undefined ? undefined : Array.from(exclusions),
    highCostModelIds: highCost === undefined ? undefined : Array.from(highCost),
    parentModelFollow: bindings === undefined ? undefined : Array.from(bindings, binding => ({
      childSessionId: binding.childSessionId, parentSessionId: binding.parentSessionId,
    })),
    followParentModel: readConfigValue(config.followParentModel),
    searchModel: readConfigValue(config.searchModel),
    nativeSearchModel: readConfigValue(config.nativeSearchModel),
    searchRouting: readConfigValue(config.searchRouting),
    temporaryRouteBackup: readConfigValue(config.temporaryRouteBackup),
  }
}

/** Longest timer either bound may take; `setTimeout`/`AbortSignal.timeout` refuse more. */
const MAX_TIMEOUT_MS = 2_147_483_647

/** Schema of the plugin's settings section. */
export const Config: z<Partial<InlineConfig>, ResolvedInlineConfig> = z.object({
  diagnosticsEnabled: z.boolean().default(false).hidden().volatile(),
  autoAllocationDiagnosticsEnabled: z.boolean().default(false).hidden().volatile(),
  requestDiagnosticsEnabled: z.boolean().default(false).hidden().volatile(),
  nativeDiagnosticsEnabled: z.boolean().default(false).hidden().volatile(),
  enabled: z.boolean().default(true).hidden(),
  providers: z.array(z.string()).default([]).hidden(),
  includeSources: z.boolean().default(true).hidden(),
  stripServerTools: z.boolean().default(true).hidden(),
  idleTimeoutMs: z.number().step(1).min(1).max(MAX_TIMEOUT_MS).default(300_000).hidden(),
  chatStreamIdleTimeoutMs: z.number().step(1).min(1).max(MAX_TIMEOUT_MS).default(300_000).hidden(),
  chatStreamLiveness: z.boolean().default(true).hidden(),
  chatMaxRequestImageBytes: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_CHAT_MAX_REQUEST_IMAGE_BYTES).hidden(),
  chatMaxRequestImages: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_CHAT_MAX_REQUEST_IMAGES).hidden(),
  responsesRequestCompression: z.boolean().default(false).hidden(),
  responsesOmitTemperature: z.boolean().default(false).hidden(),
  probe: z.boolean().default(true).hidden(),
  probeTimeoutMs: z.number().step(1).min(1).max(MAX_TIMEOUT_MS).default(30_000).hidden(),
  accountModelTtlMs: z.number().step(1).min(0).max(MAX_TIMEOUT_MS).default(86_400_000).hidden(),
  accountModelFailureCooldownMs: z.number().step(1).min(0).max(MAX_TIMEOUT_MS).default(300_000).hidden(),
  excludedModelIds: z.array(z.string()).default([]).hidden().volatile(),
  highCostModelIds: z.array(z.string()).default([]).hidden().volatile(),
  activeAccountId: z.string().hidden().volatile(),
  sessionAccounts: z.array(z.object({
    sessionId: z.string().min(1).max(256), accountId: z.string().min(1).max(36),
  })).default([]).hidden().volatile(),
  sessionContinuation: z.array(z.object({
    sessionId: z.string().min(1).max(256), version: z.const(1),
    consentedAt: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER),
    enabled: z.boolean(),
  })).default([]).hidden().volatile(),
  continuationDefaultHistory: z.array(z.object({
    enabled: z.boolean(), changedAt: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER),
  })).default([]).hidden().volatile(),
  followParentModel: z.boolean().default(false).hidden().volatile(),
  autoSemanticAssessment: z.boolean().default(true).hidden(),
  autoSemanticAssessmentTimeoutMs: z.number().step(1).min(1000).max(120_000).default(DEFAULT_AUTO_ASSESSMENT_TIMEOUT_MS).hidden().volatile(),
  autoSemanticAssessmentModel: z.string().max(512).default('').hidden().volatile(),
  autoAllocationEvidence: z.boolean().default(true).hidden(),
  parentModelFollow: z.array(z.object({
    childSessionId: z.string().min(1), parentSessionId: z.string().min(1),
  })).default([]).hidden().volatile(),
  requestBudgetSafetyTokens: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_REQUEST_BUDGET_POLICY.safetyTokens).hidden(),
  requestBudgetPressureRatio: z.number().step(0.01).min(0.01).max(1).default(DEFAULT_REQUEST_BUDGET_POLICY.pressureRatio).hidden(),
  compactionReasoning: z.union(['prefer-low', 'preserve']).default(DEFAULT_REQUEST_BUDGET_POLICY.compactionReasoning).hidden(),
  routeWebSearch: z.boolean().default(true).hidden(),
  searchFallback: z.union(['none', 'deepseek']).default('deepseek').hidden(),
  searchModel: z.string().hidden().volatile(),
  nativeSearchModel: z.string().max(512).default('').hidden().volatile(),
  searchRouting: WebSearchRoutingConfigSchema.default({}).hidden().volatile(),
  temporaryRouteBackup: z.string().hidden().volatile(),
})
