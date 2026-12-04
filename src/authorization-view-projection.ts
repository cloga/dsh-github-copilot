import type { GitHubCopilotAuthorizationView } from './authorization-controller.ts'
import { GitHubCopilotAuthorizationViewSchema } from './remote.ts'

export type AccountModelsSnapshot = NonNullable<GitHubCopilotAuthorizationView['accountModels']>

function viewRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid Client view')
  return value as Record<string, unknown>
}

function viewFields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const source = viewRecord(value)
  const result: Record<string, unknown> = {}
  for (const key of keys) {
    const field = source[key]
    if (field !== undefined) result[key] = field
  }
  return result
}

function viewStrings(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('Invalid Client strings')
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('Invalid Client string')
    result.push(item)
  }
  return result
}

export function discoveryCode(value: string | undefined, fallback: string): string {
  return value !== undefined && /^[A-Z][A-Z0-9_]{0,100}$/.test(value) ? value : fallback
}

/** Copy only the Client presentation fields; unknown account or credential fields never enter UI state. */
function accountModelsSnapshot(value: unknown): AccountModelsSnapshot {
  const source = viewRecord(value)
  const models = source.models, rejected = source.rejected, warnings = source.warnings
  if (!Array.isArray(models) || models.length > 512 || !Array.isArray(rejected) || rejected.length > 1024
    || (warnings !== undefined && (!Array.isArray(warnings) || warnings.length > 1024))) throw new Error('Invalid model view lists')
  const owned = viewFields(source, ['state', 'discoveredAt'])
  owned.models = models.map(model => viewFields(model, ['id', 'name', 'api']))
  const diagnostics = (items: unknown[], fallback: string) => items.map(item => {
    const next = viewFields(item, ['id', 'code'])
    if (typeof next.code !== 'string') throw new Error('Invalid model diagnostic')
    next.code = discoveryCode(next.code, fallback)
    return next
  })
  owned.rejected = diagnostics(rejected, 'COPILOT_MODEL_METADATA_REJECTED')
  if (warnings !== undefined) owned.warnings = diagnostics(warnings, 'COPILOT_MODEL_CAPABILITY_WARNING')
  const error = source.error
  if (error !== undefined) {
    if (typeof error !== 'string') throw new Error('Invalid model error')
    owned.error = discoveryCode(error, 'COPILOT_MODEL_DISCOVERY_FAILED')
  }
  const parsed = GitHubCopilotAuthorizationViewSchema.shape.accountModels.unwrap().safeParse(owned)
  if (!parsed.success) throw new Error('Invalid model view fields')
  return parsed.data
}

/** Older Remote clients may not decode results: project known fields before validating our own copy. */
export function authorizationViewFrom(value: unknown): GitHubCopilotAuthorizationView | undefined {
  try {
    const source = viewRecord(value)
    const owned = viewFields(source, ['phase', 'configured', 'writable', 'inFlight', 'error'])
    if (typeof owned.phase !== 'string' || !['signed-out', 'authorizing', 'signed-in', 'error'].includes(owned.phase)
      || typeof owned.configured !== 'boolean' || typeof owned.writable !== 'boolean' || typeof owned.inFlight !== 'boolean') return undefined
    if (owned.error !== undefined && typeof owned.error !== 'string') owned.error = 'COPILOT_AUTHORIZATION_FAILED'
    const milestone = source.authorizationMilestone
    if (typeof milestone === 'string' && [
      'AUTHORIZATION_REQUESTED',
      'INTERACTION_PROMPT_OBSERVED',
      'INTERACTION_NOTICE_OBSERVED',
    ].includes(milestone)) owned.authorizationMilestone = milestone
    const notices = source.notices
    if (!Array.isArray(notices)) return undefined
    owned.notices = notices.map(notice => {
      const next = viewFields(notice, ['message', 'url', 'code'])
      if (typeof next.message !== 'string' || (next.code !== undefined && typeof next.code !== 'string')) throw new Error('Invalid Client notice')
      if (next.url !== undefined) {
        if (typeof next.url !== 'string') throw new Error('Invalid Client URL')
        const url = new URL(next.url)
        if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') throw new Error('Unsafe Client URL')
      }
      return next
    })
    const catalog = source.catalog
    if (catalog !== undefined) {
      const next = viewFields(catalog, ['state', 'accountModelCount', 'supportedModelCount'])
      const fields = viewRecord(catalog)
      next.unknownModelIds = viewStrings(fields.unknownModelIds)
      for (const key of ['temporarilyUnavailableModelIds', 'previewModelIds']) {
        if (fields[key] !== undefined) next[key] = viewStrings(fields[key])
      }
      owned.catalog = next
    }
    const route = source.route
    if (route !== undefined) owned.route = viewFields(route, ['state', 'diagnosticCode'])
    const accountModels = source.accountModels
    if (accountModels !== undefined) owned.accountModels = accountModelsSnapshot(accountModels)
    if (source.modelPreferences !== undefined) {
      const fields = viewRecord(source.modelPreferences)
      const next = viewFields(fields, ['state', 'writable', 'revision', 'error'])
      for (const key of ['excludedModelIds', 'lockedModelIds', 'unavailableExcludedModelIds']) {
        next[key] = viewStrings(fields[key])
      }
      if (fields.highCostModelIds !== undefined) next.highCostModelIds = viewStrings(fields.highCostModelIds)
      owned.modelPreferences = next
    }
    const parsed = GitHubCopilotAuthorizationViewSchema.safeParse(owned)
    return parsed.success ? parsed.data : undefined
  } catch {
    return undefined
  }
}

export function catalogWarningOf(status: GitHubCopilotAuthorizationView | undefined): string | undefined {
  const catalog = status?.catalog
  if (catalog === undefined) return undefined
  const warnings: string[] = []
  if (catalog.state === 'partially-outdated') {
    warnings.push(`${catalog.unknownModelIds.length} account model(s) are not represented in the installed catalog: ${catalog.unknownModelIds.join(', ')}. Use Refresh account models to read provider endpoint and capability metadata; unsupported metadata will be reported rather than guessed.`)
  }
  if (catalog.state === 'outdated') {
    warnings.push(`The installed catalog does not describe these account models: ${catalog.unknownModelIds.join(', ')}. Use Refresh account models to request current metadata and review any rejection diagnostics.`)
  }
  const unavailable = catalog.temporarilyUnavailableModelIds ?? []
  if (unavailable.length > 0) {
    warnings.push(`Temporarily hidden by the legacy route configuration: ${unavailable.join(', ')}. Refresh account models for the managed account-model route.`)
  }
  return warnings.length === 0 ? undefined : warnings.join(' ')
}

/** Account allocation is not a claim that a route is loaded or a model request succeeded. */
export function previewAssignmentMessage(status: GitHubCopilotAuthorizationView | undefined): string | undefined {
  const ids = status?.catalog?.previewModelIds
  if (status?.configured !== true || ids === undefined || ids.length === 0) return undefined
  return `Stored account snapshot assigns ${ids.length} model(s) to GitHub Copilot account discovery; this is not a live availability check.`
}

export function routeStatusMessage(status: GitHubCopilotAuthorizationView | undefined): string | undefined {
  if (!status?.configured) return undefined
  switch (status.route?.state) {
    case 'needs-repair': return status.route.diagnosticCode === 'RECONCILIATION_FAILED'
      ? 'Model configuration repair failed. Your sign-in is retained; review settings before retrying.'
      : 'Model configuration needs reconciliation. Repair uses the stored account snapshot; it does not refresh GitHub access.'
    case 'conflict': return 'Model configuration conflicts with manual edits or a legacy ownership backup. Automatic repair stopped without rolling back user edits. Review settings before repairing; do not reconnect to force ownership.'
    case 'error': return 'Model configuration could not be inspected. Your sign-in is retained; check the settings service.'
    // An absent legacy profile is the intended managed-only configuration.
    // Account discovery has its own status and must not be inferred from this field.
    case 'not-configured': return undefined
    default: return undefined
  }
}

export function activeAuthorizationNotice(
  status: GitHubCopilotAuthorizationView | undefined,
): GitHubCopilotAuthorizationView['notices'][number] | undefined {
  return status?.inFlight === true ? status.notices.at(-1) : undefined
}

export function capabilityWarningMessage(code: string): string {
  if (code === 'INPUT_LIMIT_NOT_ENFORCED_BY_CORE') return 'Core does not independently enforce this model\'s input-token limit.'
  if (code === 'REASONING_EFFORTS_UNSUPPORTED') return 'Some advertised thinking levels are not supported by the installed SDK and are not offered.'
  return 'Review this model capability warning before relying on the affected feature.'
}

export interface AccountModelsUpdatedAt {
  readonly text: string
  readonly dateTime: string
  readonly title: string
  readonly ariaLabel: string
}

/** Pure presentation of the Host's last successful cache update; never invent freshness evidence. */
export function formatAccountModelsUpdatedAt(discoveredAt: number | undefined, now: number, locales?: Intl.LocalesArgument): AccountModelsUpdatedAt | undefined {
  if (typeof discoveredAt !== 'number' || !Number.isFinite(discoveredAt) || discoveredAt < 0) return undefined
  const date = new Date(discoveredAt)
  if (!Number.isFinite(date.getTime())) return undefined
  // Omit timeZone deliberately: both hover and accessible text use the viewer's local timezone.
  const title = new Intl.DateTimeFormat(locales, {
    year: 'numeric', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZoneName: 'long',
  }).format(date)
  const elapsed = now - discoveredAt
  let text = `Updated ${title}`
  // A future timestamp is clock skew, not a negative age or a claim that it just happened.
  if (Number.isFinite(elapsed) && elapsed >= 0) {
    if (elapsed < 60_000) text = 'Updated just now'
    else {
      const [unit, duration] = elapsed < 3_600_000 ? ['minute', 60_000] as const
        : elapsed < 86_400_000 ? ['hour', 3_600_000] as const : ['day', 86_400_000] as const
      const count = Math.floor(elapsed / duration)
      text = `Updated ${count} ${unit}${count === 1 ? '' : 's'} ago`
    }
  }
  return { text, dateTime: date.toISOString(), title, ariaLabel: `Last successful account-model cache update: ${title}` }
}
