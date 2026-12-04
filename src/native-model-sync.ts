import type { AccountModelApi, AccountModelDescriptor } from './account-model-catalog.ts'

export type NativeModelSyncSkipCode = 'NATIVE_API_UNAVAILABLE' | 'NATIVE_API_MISMATCH' | 'NATIVE_INHERITED_API_MISMATCH'
  | 'NATIVE_COMPATIBILITY_UNPROVEN'
  | 'NATIVE_CONTEXT_LIMIT_UNKNOWN' | 'NATIVE_INPUT_LIMIT_UNKNOWN' | 'NATIVE_INPUT_LIMIT_UNSUPPORTED'
  | 'NATIVE_REASONING_UNKNOWN' | 'NATIVE_REASONING_UNSUPPORTED' | 'NATIVE_VISION_SUPPORT_UNKNOWN'
  | 'NATIVE_VISION_MEDIA_TYPES_UNKNOWN' | 'NATIVE_VISION_MEDIA_TYPES_UNSUPPORTED'

export type NativeModelModality = 'text' | 'image'
export type NativeReasoningEffortLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type NativeReasoningEfforts = Partial<Record<NativeReasoningEffortLevel, string | null>>

export interface NativeModelProfile {
  readonly id: string
  readonly name?: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly input?: readonly NativeModelModality[]
  readonly reasoningEfforts?: false | NativeReasoningEfforts
}

export interface NativeModelSyncPreview {
  readonly enabledCount: number
  readonly syncableCount: number
  readonly models: readonly NativeModelProfile[]
  readonly outputTokenDefaults: readonly { readonly id: string; readonly maxTokens: number }[]
  readonly addedIds: readonly string[]
  readonly removedIds: readonly string[]
  readonly updatedIds: readonly string[]
  readonly skipped: readonly { readonly id: string; readonly code: NativeModelSyncSkipCode }[]
  readonly nativeCatalogMissingIds: readonly string[]
}

export interface NativeCatalogModel {
  readonly id: string
  readonly api: string
}

export interface NativeModelSyncInput {
  readonly accountModels: readonly AccountModelDescriptor[]
  readonly excludedModelIds: ReadonlySet<string>
  readonly currentModels: readonly Readonly<Record<string, unknown>>[]
  readonly currentModelsUseCatalog: boolean
  readonly nativeCatalog: readonly NativeCatalogModel[]
}

export type NativeModelSyncRouteApiPlan =
  | { readonly state: 'ready'; readonly changed: false; readonly protocolDispatchedIds?: readonly string[] }
  | { readonly state: 'ready'; readonly changed: true; readonly api: AccountModelApi; readonly protocolDispatchedIds?: readonly string[] }
  | {
    readonly state: 'blocked'
    readonly code: 'NATIVE_MODEL_SYNC_ROUTE_API_UNPROVEN' | 'NATIVE_MODEL_SYNC_ROUTE_API_CONFLICT'
    readonly changed: false
  }

const SUPPORTED_ROUTE_APIS = new Set<AccountModelApi>(['anthropic-messages', 'openai-responses', 'openai-completions'])
const ROUTE_API_TIE_ORDER: readonly AccountModelApi[] = ['openai-responses', 'anthropic-messages', 'openai-completions']

function selectPrimaryRouteApi(models: readonly AccountModelDescriptor[]): AccountModelApi | undefined {
  const counts = new Map<AccountModelApi, number>()
  for (const model of models) counts.set(model.api, (counts.get(model.api) ?? 0) + 1)
  let chosen: AccountModelApi | undefined
  let bestCount = 0
  for (const candidate of ROUTE_API_TIE_ORDER) {
    const count = counts.get(candidate) ?? 0
    if (count > bestCount) {
      bestCount = count
      chosen = candidate
    }
  }
  return chosen
}

export function planNativeModelSyncRouteApi(input: {
  readonly accountModels: readonly AccountModelDescriptor[]
  readonly models: readonly NativeModelProfile[]
  readonly currentApi: string | undefined
  readonly nativeCatalog: readonly NativeCatalogModel[]
}): NativeModelSyncRouteApiPlan {
  const accountById = new Map(input.accountModels.map(model => [model.id, model]))
  const nativeById = new Map(input.nativeCatalog.map(model => [model.id, model]))
  const foundModels = input.models.map(({ id }) => accountById.get(id))
  if (foundModels.length === 0 || foundModels.some(model => model === undefined)) {
    return { state: 'blocked', code: 'NATIVE_MODEL_SYNC_ROUTE_API_UNPROVEN', changed: false }
  }
  const targetModels = foundModels.filter((model): model is AccountModelDescriptor => model !== undefined)

  if (input.currentApi !== undefined) {
    if (!SUPPORTED_ROUTE_APIS.has(input.currentApi as AccountModelApi)) {
      return { state: 'blocked', code: 'NATIVE_MODEL_SYNC_ROUTE_API_CONFLICT', changed: false }
    }
    const protocolDispatchedIds = targetModels
      .filter(model => model.api !== input.currentApi)
      .map(model => model.id)
    return {
      state: 'ready',
      changed: false,
      ...(protocolDispatchedIds.length > 0 ? { protocolDispatchedIds } : {}),
    }
  }

  const missingNativeModel = input.models.some(({ id }) => !nativeById.has(id))
  if (!missingNativeModel) return { state: 'ready', changed: false }

  const api = selectPrimaryRouteApi(targetModels)
  if (api === undefined) return { state: 'blocked', code: 'NATIVE_MODEL_SYNC_ROUTE_API_UNPROVEN', changed: false }
  const protocolDispatchedIds = targetModels
    .filter(model => model.api !== api)
    .map(model => model.id)
  return {
    state: 'ready',
    api,
    changed: true,
    ...(protocolDispatchedIds.length > 0 ? { protocolDispatchedIds } : {}),
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function emptyNativeCompatibility(value: unknown, depth = 0): boolean {
  if (value === undefined) return true
  if (!isRecord(value) || depth > 3) return false
  const keys = Reflect.ownKeys(value)
  return keys.length <= 64 && keys.every(key => emptyNativeCompatibility(Reflect.get(value, key), depth + 1))
}

const COMPACTION_DEFAULT_HEADROOM_TOKENS = 65_536
const ENABLED_THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const PROFILE_KEYS = new Set(['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat'])

function buildNativeReasoningEfforts(
  model: AccountModelDescriptor,
): false | NativeReasoningEfforts | undefined {
  const advertised = new Set(model.reasoning.advertisedEfforts)
  const supported = ENABLED_THINKING_LEVELS.filter(level => advertised.has(level)
    && (model.api !== 'anthropic-messages'
      || (model.reasoning.adaptiveThinking === true && level !== 'minimal')))
  if (supported.length > 0) {
    const efforts: Partial<Record<NativeReasoningEffortLevel, string | null>> = {}
    if (advertised.has('off')) efforts.off = null
    for (const level of supported) efforts[level] = level
    return efforts
  }
  if (model.evidence.reasoningEffortsKnown === true
    && model.reasoning.unmappedEfforts.length === 0
    && model.reasoning.adaptiveThinking !== true
    && !model.reasoning.advertisedEfforts.some(level => level !== 'off')) {
    return false
  }
  return undefined
}

function buildNativeModelProfile(model: AccountModelDescriptor): NativeModelProfile {
  const includeMaxTokens = model.maxTokens < model.contextWindow - COMPACTION_DEFAULT_HEADROOM_TOKENS
  const reasoningEfforts = buildNativeReasoningEfforts(model)
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    ...(includeMaxTokens ? { maxTokens: model.maxTokens } : {}),
    ...(model.evidence.visionSupportKnown === true ? { input: [...model.input] } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
  }
}

function matchesInput(left: unknown, right: readonly NativeModelModality[] | undefined): boolean {
  if (right === undefined) return left === undefined || (Array.isArray(left) && left.length === 0)
  return Array.isArray(left) && left.length === right.length
    && left.every((value, index) => value === right[index])
}

function matchesReasoningEfforts(
  left: unknown,
  right: false | NativeReasoningEfforts | undefined,
): boolean {
  if (right === undefined) return left === undefined
  if (right === false) return left === false
  if (!isRecord(left)) return false
  const rightEntries = Object.entries(right).filter(([, value]) => value !== undefined)
  const leftKeys = Object.keys(left).filter(key => left[key] !== undefined)
  return leftKeys.length === rightEntries.length
    && rightEntries.every(([key, value]) => Object.hasOwn(left, key) && left[key] === value)
}

export function matchesNativeModelProfile(left: Readonly<Record<string, unknown>>, right: NativeModelProfile): boolean {
  if (left.id !== right.id
    || left.name !== right.name
    || left.contextWindow !== right.contextWindow
    || left.maxTokens !== right.maxTokens
    || !matchesInput(left.input, right.input)
    || !matchesReasoningEfforts(left.reasoningEfforts, right.reasoningEfforts)
    || !emptyNativeCompatibility(left.compat)) {
    return false
  }
  return Object.keys(left).every(key => PROFILE_KEYS.has(key) || left[key] === undefined)
}

/** Submit all enabled account models with verified capabilities; unknown fields stay omitted. */
export function planNativeModelSync(input: NativeModelSyncInput): NativeModelSyncPreview {
  if (input.nativeCatalog.length > 512) throw new Error('NATIVE_MODEL_SYNC_SETTINGS_INVALID')
  const staticById = new Map(input.nativeCatalog.map(model => [model.id, model]))
  if (staticById.size !== input.nativeCatalog.length) throw new Error('NATIVE_MODEL_SYNC_SETTINGS_INVALID')
  const currentById = new Map<string, Readonly<Record<string, unknown>>>()
  const currentEntries = input.currentModelsUseCatalog
    ? input.nativeCatalog.map(({ id }) => ({ id }))
    : input.currentModels
  for (const entry of currentEntries) {
    if (typeof entry.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u.test(entry.id)
      || currentById.has(entry.id)) {
      throw new Error('NATIVE_MODEL_SYNC_SETTINGS_INVALID')
    }
    currentById.set(entry.id, entry)
  }

  const enabled = input.accountModels.filter(model => !input.excludedModelIds.has(model.id))
  const models = enabled.map(buildNativeModelProfile)
  const outputTokenDefaults = models
    .filter((model): model is NativeModelProfile & { readonly maxTokens: number } => model.maxTokens !== undefined)
    .map(({ id, maxTokens }) => ({ id, maxTokens }))

  const targetById = new Map(models.map(model => [model.id, model]))
  const addedIds = models.filter(model => !currentById.has(model.id)).map(model => model.id)
  const removedIds = [...currentById.keys()].filter(id => !targetById.has(id))
  const updatedIds = models.filter(model => {
    const current = currentById.get(model.id)
    return current !== undefined && !matchesNativeModelProfile(current, model)
  }).map(model => model.id)
  return {
    enabledCount: enabled.length,
    syncableCount: models.length,
    models,
    outputTokenDefaults,
    addedIds,
    removedIds,
    updatedIds,
    skipped: [],
    nativeCatalogMissingIds: models.filter(model => !staticById.has(model.id)).map(model => model.id),
  }
}
