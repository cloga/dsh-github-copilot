import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GITHUB_COPILOT_CREDENTIAL_KEY,
  GitHubCopilotAuthorizationController,
  ensureGitHubCopilotProviderProfile,
  inspectGitHubCopilotProviderProfile,
  describeGitHubCopilotProviderProfile,
} from '../src/authorization-controller.ts'
import { encodeBackup, leavesOf, ROUTE_OWNERSHIP_EPOCH } from '../src/route-ownership.ts'
import { createCompactAccount } from '../src/compact-account.ts'
import type { GitHubCopilotAuthorizationView } from '../src/authorization-controller.ts'
import { GITHUB_COPILOT_PREVIEW_PROVIDER_ID } from '../src/copilot-identity.ts'
import type { AccountModelDescriptor } from '../src/account-model-catalog.ts'

function syncModel(id: string): AccountModelDescriptor {
  return {
    id, name: `Account ${id}`, api: 'openai-responses', contextWindow: 128_000,
    maxInputTokens: 128_000, maxTokens: 8_192, input: ['text'],
    reasoning: { advertisedEfforts: ['low'], unmappedEfforts: [] },
    evidence: {
      endpoints: ['/responses'], unsupportedEndpointCount: 0, selectedEndpoint: '/responses',
      apiSource: 'advertised-native', policySource: 'server-enabled',
      contextWindowSource: 'max_context_window_tokens', visionSupportKnown: true, reasoningEffortsKnown: true,
    },
  }
}

function syncMessagesModel(id: string): AccountModelDescriptor {
  const model = syncModel(id)
  return {
    ...model, api: 'anthropic-messages',
    reasoning: { advertisedEfforts: [], unmappedEfforts: [] },
    evidence: { ...model.evidence, endpoints: ['/v1/messages'], selectedEndpoint: '/v1/messages' },
  }
}

const catalogDrift = vi.hoisted(() => ({ wrongGpt6Api: false }))
const nativeSyncCatalog = vi.hoisted(() => ({
  unavailable: false,
  models: undefined as { id: string; api: string }[] | undefined,
}))
vi.mock('@earendil-works/pi-ai/providers/all', async (importOriginal) => {
  const original = await importOriginal<typeof import('@earendil-works/pi-ai/providers/all')>()
  return { ...original, getBuiltinModels(provider: Parameters<typeof original.getBuiltinModels>[0]) {
    const native = original.getBuiltinModels(provider).filter(model => provider !== 'github-copilot' || model.id !== 'claude-sonnet-4.5')
    return provider !== 'github-copilot' || !catalogDrift.wrongGpt6Api ? native : [...native, {
      ...native[0]!, id: 'gpt-6-astra', name: 'GPT-6 Astra', api: 'openai-completions' as const,
    }]
  } }
})

vi.mock('../src/native-copilot-access.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/native-copilot-access.ts')>()
  const { getBuiltinModels } = await import('@earendil-works/pi-ai/providers/all')
  return { ...original, captureNativeCopilotCatalog: async (ctx: Context) => {
    if (nativeSyncCatalog.unavailable) return undefined
    const settings = ctx.get('settings')
    const revision = settings?.describe({ redactSecrets: true }).find(row => row.ns === 'llm-pi-ai')?.revision
    if (revision === undefined) return undefined
    const catalog = new Map((nativeSyncCatalog.models ?? getBuiltinModels('github-copilot'))
      .map(({ id, api }) => [id, { id, api }]))
    return {
      namespace: 'llm-pi-ai', catalog, configuredModels: undefined, accountModelIds: undefined,
      assertCurrent() {
        if (settings?.describe({ redactSecrets: true }).find(row => row.ns === 'llm-pi-ai')?.revision !== revision) {
          throw new Error('COPILOT_NATIVE_ROUTE_CHANGED')
        }
      },
    }
  } }
})

interface Runtime {
  readonly ctx: Context
  readonly controller: GitHubCopilotAuthorizationController
  readonly services: Map<string, unknown>
  readonly settingsDocument: Record<string, unknown>
  readonly mutate: ReturnType<typeof vi.fn>
  readonly deleteRecord: ReturnType<typeof vi.fn>
  readonly begin: ReturnType<typeof vi.fn>
  readonly readRecord: ReturnType<typeof vi.fn>
  readonly describeSettings: ReturnType<typeof vi.fn>
  authorize(): void
  setNativeSyncGeneration(generation: number): void
}

function runtime(options: {
  configured?: boolean
  withFlow?: boolean
  availableModelIds?: readonly string[]
  providerProfile?: unknown
  beginFailure?: unknown
  beginFailureAt?: 'before-interaction' | 'after-prompt' | 'after-notice' | 'during-commit'
  duringCommit?: () => void
  authorizationOutcome?: 'authorized' | 'cancelled'
  beforeMutate?: (namespace: string, operations: readonly { op: 'set' | 'unset' }[]) => void
  readFailure?: boolean
  defaultSelection?: { provider: string; model: string } | null
  accountModels?: readonly { id: string; name: string; api: string }[]
  nativeSyncModels?: readonly AccountModelDescriptor[]
  nativeSyncAccount?: string
  nativeSyncCanonicalMatches?: boolean
  routeSecrets?: readonly { path: readonly string[]; set: boolean }[]
  githubCopilotUserSettings?: Record<string, unknown>
  githubCopilotEffectiveSettings?: Record<string, unknown>
  liveSelections?: readonly {
    pending: { provider: string; model: string } | null
    requestHeader?: { config: { provider: string; model: string } }
  }[]
} = {}): Runtime {
  let configured = options.configured ?? false
  let nativeSyncGeneration = 1
  let resolveAuthorization: (() => void) | undefined
  const settingsDocument: Record<string, unknown> = {
    'github-copilot': options.githubCopilotEffectiveSettings ?? {},
    'llm-pi-ai': {
      providers: {
        openai: { apiKeyEnv: 'OPENAI_API_KEY' },
        ...options.providerProfile === undefined
          ? {}
          : { 'github-copilot': options.providerProfile },
      },
    },
  }
  const revisions = new Map<string, number>()
  const describeSettings = vi.fn(() => Object.entries(settingsDocument).map(([ns, value]) => ({
    ns, revision: revisions.get(ns) ?? 0,
    user: ns === 'github-copilot' ? options.githubCopilotUserSettings ?? value : value,
    value,
    ...ns === 'llm-pi-ai' && options.routeSecrets !== undefined ? { secrets: options.routeSecrets } : {},
  })))
  const mutate = vi.fn(async (ns: string, operations: Array<
    | { op: 'set'; path: string[]; value: unknown }
    | { op: 'unset'; path: string[] }
  >, expectedRevision?: number) => {
    options.beforeMutate?.(ns, operations)
    if (expectedRevision !== undefined && expectedRevision !== (revisions.get(ns) ?? 0)) {
      throw new Error('settings revision conflict')
    }
    for (const operation of operations) {
      let target = settingsDocument[ns] as Record<string, unknown>
      for (const segment of operation.path.slice(0, -1)) {
        const value = target[segment]
        if (typeof value === 'object' && value !== null) {
          target = value as Record<string, unknown>
        }
        else {
          const next: Record<string, unknown> = {}
          target[segment] = next
          target = next
        }
      }
      const leaf = operation.path.at(-1)
      if (leaf !== undefined) {
        if (operation.op === 'unset') delete target[leaf]
        else target[leaf] = operation.value
      }
    }
    revisions.set(ns, (revisions.get(ns) ?? 0) + 1)
  })
  const readRecord = vi.fn(async () => {
    if (options.readFailure) throw new Error('SYNTHETIC_PRIVATE_ERROR')
    return configured ? {
      kind: 'grant',
      payload: {
        type: 'oauth', refresh: 'github-device-grant', access: 'copilot-api-token',
        expires: Date.now() + 86_400_000,
        availableModelIds: options.availableModelIds ?? ['gpt-5.4'],
      },
    } : undefined
  })
  const deleteRecord = vi.fn(async () => { configured = false })
  const begin = vi.fn(async (request: {
    interaction: {
      notify(notice: object): void
      prompt(prompt: { kind: string; message: string }): Promise<string>
    }
  }) => {
    if (options.beginFailureAt === 'before-interaction') throw options.beginFailure
    expect(await request.interaction.prompt({
      kind: 'text',
      message: 'GitHub Enterprise URL/domain (blank for github.com)',
    })).toBe('')
    if (options.beginFailureAt === 'after-prompt') throw options.beginFailure
    request.interaction.notify({
      message: 'Enter this code on GitHub.',
      url: 'https://github.com/login/device',
      code: 'ABCD-EFGH',
    })
    if (options.beginFailureAt === 'during-commit') {
      options.duringCommit?.()
      throw options.beginFailure
    }
    if (options.beginFailure !== undefined) throw options.beginFailure
    await new Promise<void>((resolve) => { resolveAuthorization = resolve })
    configured = options.authorizationOutcome !== 'cancelled'
    resolveAuthorization = undefined
    return { status: options.authorizationOutcome ?? 'authorized' }
  })
  const authorization = {
    describe: () => options.withFlow === false ? undefined : ({
      methods: [{ id: 'oauth', label: 'Sign in with GitHub' }],
      inFlight: resolveAuthorization !== undefined,
    }),
    begin,
    cancel: vi.fn(() => {
      resolveAuthorization?.()
    }),
  }
  const services = new Map<string, unknown>([
    ['authorization', authorization],
    ['credentials', {
      describeRecord: async () => ({ configured, writable: true }),
      readRecord,
      deleteRecord,
    }],
    ['settings', {
      get: (namespace: string) => settingsDocument[namespace],
      describe: describeSettings,
      mutate,
    }],
    ['agentDefaultModel', { currentSelection: () => options.defaultSelection ?? null }],
    ['agents', { list: () => (options.liveSelections ?? []).map((selection, index) => ({
      id: `session-${index}`,
      session: {
        id: `session-${index}`,
        requestHeader: () => selection.requestHeader,
        selection,
      },
    })) }],
    ['sessionProjections', { stateOf: (session: { selection: { pending: unknown } }) => ({
      pending: session.selection.pending,
    }) }],
    ['githubCopilotPreview', {
      getView: () => ({
        state: 'ready',
        available: true,
        models: options.accountModels ?? [],
        rejected: [],
        warnings: [],
      }),
      discover: vi.fn(async () => undefined),
      discoverNativeModelSync: vi.fn(async () => undefined),
      nativeModelSyncSnapshot: () => options.nativeSyncModels === undefined ? undefined
        : ({ generation: 1, fetchedAt: 123, models: options.nativeSyncModels, isCurrent: () => true }),
      captureSearchProof: () => () => true,
    }],
  ])
  if (options.nativeSyncAccount !== undefined || options.nativeSyncModels !== undefined) {
    const capture = () => {
      const generation = nativeSyncGeneration
      return {
        accountId: options.nativeSyncAccount ?? 'canonical', generation,
        assertCurrent: () => {
          if (generation !== nativeSyncGeneration) throw new Error('COPILOT_ACCOUNTS_CHANGED')
        },
      }
    }
    services.set('githubCopilotAccounts', { host: {
      capture,
      acquire: vi.fn(() => ({ binding: capture(), release: vi.fn() })),
      nativeCredentialMatches: vi.fn(async (accountId: string) =>
        options.nativeSyncCanonicalMatches ?? accountId === 'canonical'),
    } })
  }
  const ctx = new Context()
  ctx.get = ((name: string) => services.get(name)) as typeof ctx.get
  ctx.logger.error = vi.fn()
  ctx.logger.warn = vi.fn()
  const controller = new GitHubCopilotAuthorizationController(ctx)
  return {
    ctx,
    controller,
    services,
    settingsDocument,
    mutate,
    deleteRecord,
    begin,
    readRecord,
    describeSettings,
    setNativeSyncGeneration: generation => { nativeSyncGeneration = generation },
    authorize: () => {
      resolveAuthorization?.()
    },
  }
}

function activeTemporaryGpt6Profile(): Record<string, unknown> {
  return {
    api: 'openai-responses',
    customField: 'preserved',
    compat: { supportsStrictMode: false },
    headers: {
      'X-Custom': 'preserved',
      'User-Agent': 'GitHubCopilotChat/0.35.0',
      'Editor-Version': 'vscode/1.107.0',
      'Editor-Plugin-Version': 'copilot-chat/0.35.0',
      'Copilot-Integration-Id': 'vscode-chat',
    },
    models: [{
      id: 'gpt-6-astra',
      name: 'GPT-6 Astra',
      api: 'openai-responses',
      contextWindow: 1_050_000,
      maxTokens: 128_000,
      input: ['text', 'image'],
      reasoningEfforts: {
        off: null,
        low: 'low',
        medium: 'medium',
        high: 'high',
        xhigh: 'xhigh',
        max: 'max',
      },
    }],
  }

}

function activeTemporaryRouteBackup(): string {
  const active = activeTemporaryGpt6Profile()
  return encodeBackup({
    version: 2, phase: 'overlay', sourceRevision: 0, sourceEpoch: ROUTE_OWNERSHIP_EPOCH, providerExisted: true,
    preimage: { models: [{ id: 'gpt-5.4', api: 'openai-responses' }] },
    postimage: leavesOf(active),
    ownedHeaders: {
      'User-Agent': 'GitHubCopilotChat/0.35.0',
      'Editor-Version': 'vscode/1.107.0',
      'Editor-Plugin-Version': 'copilot-chat/0.35.0',
      'Copilot-Integration-Id': 'vscode-chat',
    },
  })
}

afterEach(() => {
  vi.unstubAllGlobals(); vi.restoreAllMocks(); catalogDrift.wrongGpt6Api = false
  nativeSyncCatalog.unavailable = false; nativeSyncCatalog.models = undefined
})

describe('GitHubCopilotAuthorizationController', () => {
  it('stores exact exclusions with CAS including selected fixed models without reading sessions', async () => {
    const harness = runtime({
      configured: true,
      defaultSelection: { provider: GITHUB_COPILOT_PREVIEW_PROVIDER_ID, model: 'selected-model' },
      accountModels: [
        { id: 'selected-model', name: 'Selected', api: 'openai-responses' },
        { id: 'other-model', name: 'Other', api: 'openai-responses' },
      ],
    })
    harness.settingsDocument['github-copilot'] = { excludedModelIds: ['temporarily-absent'] }
    await expect(harness.controller.status()).resolves.toMatchObject({
      modelPreferences: {
        state: 'ready',
        excludedModelIds: ['temporarily-absent'],
        lockedModelIds: [],
        unavailableExcludedModelIds: ['temporarily-absent'],
      },
    })
    await expect(harness.controller.excludeModel('selected-model')).resolves.toMatchObject({
      modelPreferences: { state: 'ready', excludedModelIds: ['selected-model', 'temporarily-absent'] },
    })
    expect(harness.mutate).toHaveBeenCalledOnce()

    await expect(harness.controller.excludeModel('other-model')).resolves.toMatchObject({
      modelPreferences: { state: 'ready', excludedModelIds: ['other-model', 'selected-model', 'temporarily-absent'] },
    })
    expect(harness.mutate).toHaveBeenLastCalledWith('github-copilot', [{
      op: 'set', path: ['excludedModelIds'], value: ['other-model', 'selected-model', 'temporarily-absent'],
    }], 1)

    await expect(harness.controller.restoreModel('temporarily-absent')).resolves.toMatchObject({
      modelPreferences: { state: 'ready', excludedModelIds: ['other-model', 'selected-model'] },
    })
  })

  it('answers a narrow single-model save without reading credentials or enumerating sessions', async () => {
    const harness = runtime({ configured: true })
    harness.services.delete('agents')
    harness.services.delete('sessionProjections')
    harness.readRecord.mockImplementation(() => { throw new Error('UNRELATED_CREDENTIAL_READ') })
    await expect(harness.controller.setModelExcluded('model-a', true)).resolves.toMatchObject({
      state: 'ready', revision: 1, excludedModelIds: ['model-a'], lockedModelIds: [],
    })
    expect(harness.readRecord).not.toHaveBeenCalled()
    expect(harness.mutate).toHaveBeenCalledOnce()
    expect(harness.describeSettings).toHaveBeenCalledTimes(2)
    await expect(harness.controller.setModelExcluded('model-a', false)).resolves.toMatchObject({
      state: 'ready', revision: 2, excludedModelIds: [],
    })
  })

  it('reports a revision conflict without overwriting model exclusion settings', async () => {
    const harness = runtime({
      configured: true,
      accountModels: [{ id: 'other-model', name: 'Other', api: 'openai-responses' }],
      beforeMutate(namespace) {
        if (namespace === 'github-copilot') throw new Error('settings revision conflict')
      },
    })
    await expect(harness.controller.excludeModel('other-model')).resolves.toMatchObject({
      modelPreferences: { state: 'error', error: 'COPILOT_MODEL_EXCLUSION_CONFLICT', excludedModelIds: [] },
    })
    expect(harness.settingsDocument['github-copilot']).toEqual({})
  })
  it('saves orthogonal high-cost preferences narrowly without credential or Session reads', async () => {
    const harness = runtime({ configured: true, githubCopilotEffectiveSettings: {
      excludedModelIds: ['excluded'], other: 'preserved',
    } })
    harness.services.delete('agents'); harness.services.delete('sessionProjections')
    harness.readRecord.mockImplementation(() => { throw new Error('UNRELATED_CREDENTIAL_READ') })
    expect(await harness.controller.setModelHighCost('fast-future-id', true))
      .toMatchObject({ state: 'ready', highCostModelIds: ['fast-future-id'], excludedModelIds: ['excluded'] })
    expect(harness.mutate).toHaveBeenCalledWith('github-copilot', [{
      op: 'set', path: ['highCostModelIds'], value: ['fast-future-id'],
    }], 0)
    expect(harness.settingsDocument['github-copilot']).toMatchObject({ other: 'preserved' })
    expect(harness.readRecord).not.toHaveBeenCalled()
    expect(harness.describeSettings).toHaveBeenCalledTimes(2)
    expect(await harness.controller.setModelHighCost('fast-future-id', false)).toMatchObject({ highCostModelIds: [] })
  })
  it('previews enabled canonical models and applies only the confirmed native models path with CAS/readback', async () => {
    const harness = runtime({
      configured: true,
      providerProfile: { api: 'openai-responses', models: [{ id: 'old-model' }] },
      accountModels: [
        { id: 'enabled-model', name: 'Enabled', api: 'openai-responses' },
        { id: 'excluded-model', name: 'Excluded', api: 'openai-responses' },
      ],
      nativeSyncModels: [syncModel('enabled-model'), syncModel('excluded-model')],
      githubCopilotEffectiveSettings: { excludedModelIds: ['excluded-model'] },
    })
    const preview = await harness.controller.previewNativeModelSync()
    expect(preview).toMatchObject({
      state: 'ready', enabledCount: 1, syncableCount: 1,
      outputTokenDefaults: [{ id: 'enabled-model', maxTokens: 8_192 }],
      addedIds: ['enabled-model'], removedIds: ['old-model'], skipped: [],
    })
    expect(harness.mutate).not.toHaveBeenCalled()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')

    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toEqual({
      state: 'ready', modelCount: 1,
    })
    const expectedEnabled = {
      id: 'enabled-model', name: 'Account enabled-model', contextWindow: 128_000, maxTokens: 8_192,
      input: ['text'], reasoningEfforts: { low: 'low' },
    }
    expect(harness.mutate).toHaveBeenCalledExactlyOnceWith('llm-pi-ai', [{
      op: 'set', path: ['providers', 'github-copilot', 'models'], value: [expectedEnabled],
    }], 0)
    expect(harness.settingsDocument['llm-pi-ai']).toMatchObject({
      providers: { 'github-copilot': { api: 'openai-responses', models: [expectedEnabled] } },
    })
  })
  it('prepares from existing account proof without discovery or credential reads', async () => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses' },
    })
    const source = harness.services.get('githubCopilotPreview') as {
      discoverNativeModelSync: ReturnType<typeof vi.fn>
    }

    await expect(harness.controller.prepareNativeModelSync()).resolves.toMatchObject({
      state: 'ready', enabledCount: 1, syncableCount: 1,
    })
    expect(source.discoverNativeModelSync).not.toHaveBeenCalled()
    expect(harness.readRecord).not.toHaveBeenCalled()
    expect(harness.mutate).not.toHaveBeenCalled()
    await harness.controller.previewNativeModelSync()
    expect(source.discoverNativeModelSync).toHaveBeenCalledOnce()
  })
  it('previews and writes a provider-wide API with the IDs only when metadata and native entries agree', async () => {
    nativeSyncCatalog.models = [{ id: 'known-model', api: 'openai-responses' }]
    const harness = runtime({
      configured: true,
      nativeSyncModels: [syncModel('known-model'), syncModel('future-model')],
      providerProfile: { models: [{ id: 'old-model' }] },
    })
    const preview = await harness.controller.prepareNativeModelSync()
    expect(preview).toMatchObject({
      state: 'ready', routeApiChange: 'openai-responses',
      nativeCatalogMissingIds: ['future-model'],
    })
    expect(harness.mutate).not.toHaveBeenCalled()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')

    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toEqual({
      state: 'ready', modelCount: 2,
    })
    const expectedKnown = {
      id: 'known-model', name: 'Account known-model', contextWindow: 128_000, maxTokens: 8_192,
      input: ['text'], reasoningEfforts: { low: 'low' },
    }
    const expectedFuture = {
      id: 'future-model', name: 'Account future-model', contextWindow: 128_000, maxTokens: 8_192,
      input: ['text'], reasoningEfforts: { low: 'low' },
    }
    expect(harness.mutate).toHaveBeenCalledExactlyOnceWith('llm-pi-ai', [
      { op: 'set', path: ['providers', 'github-copilot', 'api'], value: 'openai-responses' },
      { op: 'set', path: ['providers', 'github-copilot', 'models'], value: [
        expectedKnown, expectedFuture,
      ] },
    ], 0)
    expect(harness.settingsDocument['llm-pi-ai']).toMatchObject({
      providers: { 'github-copilot': { api: 'openai-responses', models: [
        expectedKnown, expectedFuture,
      ] } },
    })
  })
  it('allows mixed-protocol sync with protocol dispatch disclosure and blocks unsupported route APIs', async () => {
    nativeSyncCatalog.models = [{ id: 'known-model', api: 'openai-responses' }]
    const mixed = runtime({
      configured: true,
      nativeSyncModels: [syncModel('known-model'), syncMessagesModel('future-model')],
      providerProfile: {},
    })
    await expect(mixed.controller.prepareNativeModelSync()).resolves.toMatchObject({
      state: 'ready',
      routeApiChange: 'openai-responses',
      protocolDispatchedIds: ['future-model'],
    })
    expect(mixed.mutate).not.toHaveBeenCalled()

    const preserved = runtime({
      configured: true,
      nativeSyncModels: [syncModel('known-model'), syncMessagesModel('future-model')],
      providerProfile: { api: 'openai-responses' },
    })
    await expect(preserved.controller.prepareNativeModelSync()).resolves.toMatchObject({
      state: 'ready',
      protocolDispatchedIds: ['future-model'],
    })
    expect(preserved.mutate).not.toHaveBeenCalled()

    const conflict = runtime({
      configured: true, nativeSyncModels: [syncModel('known-model'), syncModel('future-model')],
      providerProfile: { api: 'unsupported-wire' },
    })
    await expect(conflict.controller.prepareNativeModelSync()).resolves.toMatchObject({
      state: 'blocked', code: 'NATIVE_MODEL_SYNC_ROUTE_API_CONFLICT',
    })
    expect(conflict.mutate).not.toHaveBeenCalled()
  })
  it('does not discover models when a non-forcing sync preparation has no current proof', async () => {
    const harness = runtime({
      configured: true, nativeSyncAccount: 'canonical',
      providerProfile: { api: 'openai-responses' },
    })
    const source = harness.services.get('githubCopilotPreview') as {
      discoverNativeModelSync: ReturnType<typeof vi.fn>
    }

    await expect(harness.controller.prepareNativeModelSync()).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_MODELS_UNAVAILABLE',
    })
    expect(source.discoverNativeModelSync).not.toHaveBeenCalled()
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it('preserves the native disabled strict-mode override while syncing supported protocols', async () => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: {
        api: 'openai-responses',
        compat: { supportsStrictMode: false, chatTemplateArgs: {}, chatTemplateKwargs: {} },
      },
    })
    const preview = await harness.controller.prepareNativeModelSync()
    expect(preview.state).toBe('ready')
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toEqual({
      state: 'ready', modelCount: 1,
    })
    expect(harness.mutate).toHaveBeenCalledExactlyOnceWith('llm-pi-ai', [
      expect.objectContaining({ op: 'set', path: ['providers', 'github-copilot', 'models'] }),
    ], 0)
    expect(harness.settingsDocument['llm-pi-ai']).toMatchObject({
      providers: { 'github-copilot': { compat: { supportsStrictMode: false } } },
    })
  })
  it('blocks disabled strict-mode compatibility if no synced model has a supporting protocol', async () => {
    const model = syncMessagesModel('messages-model')
    nativeSyncCatalog.models = [{ id: model.id, api: model.api }]
    const harness = runtime({
      configured: true, nativeSyncModels: [model],
      providerProfile: { api: 'anthropic-messages', compat: { supportsStrictMode: false } },
    })

    await expect(harness.controller.prepareNativeModelSync()).resolves.toMatchObject({
      state: 'blocked', code: 'NATIVE_MODEL_SYNC_ROUTE_COMPAT_UNPROVEN',
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it('accepts a mixed protocol list only when a synced model supports the disabled strict-mode setting', async () => {
    const responses = syncModel('responses-model')
    const messages = syncMessagesModel('messages-model')
    nativeSyncCatalog.models = [
      { id: responses.id, api: responses.api }, { id: messages.id, api: messages.api },
    ]
    const harness = runtime({
      configured: true, nativeSyncModels: [responses, messages],
      providerProfile: { compat: { supportsStrictMode: false } },
    })
    const preview = await harness.controller.prepareNativeModelSync()
    expect(preview).toMatchObject({ state: 'ready', syncableCount: 2 })
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toMatchObject({
      state: 'ready', modelCount: 2,
    })
  })
  it('rechecks route compatibility before applying a prepared plan', async () => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses', compat: { supportsStrictMode: false } },
    })
    const preview = await harness.controller.prepareNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    const settings = harness.settingsDocument['llm-pi-ai'] as {
      providers: { 'github-copilot': { compat: { supportsStrictMode: boolean } } }
    }
    settings.providers['github-copilot'].compat.supportsStrictMode = true
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_ROUTE_COMPAT_UNPROVEN',
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it('reports an uncertain sync if route compatibility changes during the write', async () => {
    const profile: { api: string; compat?: { supportsStrictMode: boolean } } = {
      api: 'openai-responses', compat: { supportsStrictMode: false },
    }
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')], providerProfile: profile,
      beforeMutate: () => { delete profile.compat },
    })
    const preview = await harness.controller.prepareNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_READBACK_FAILED',
    })
  })
  it('accepts equivalent route compatibility fields reordered during readback', async () => {
    const profile = {
      api: 'openai-responses',
      compat: { supportsStrictMode: false, chatTemplateArgs: {}, chatTemplateKwargs: {} },
    }
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')], providerProfile: profile,
      beforeMutate: () => {
        profile.compat = { chatTemplateKwargs: {}, chatTemplateArgs: {}, supportsStrictMode: false }
      },
    })
    const preview = await harness.controller.prepareNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toEqual({
      state: 'ready', modelCount: 1,
    })
  })
  it('accepts empty schema-injected model compatibility fields during effective readback', async () => {
    const unknownVision = {
      ...syncModel('unknown-vision'),
      evidence: { ...syncModel('unknown-vision').evidence, visionSupportKnown: undefined },
    }
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model'), unknownVision],
      providerProfile: { api: 'openai-responses' },
    })
    const preview = await harness.controller.previewNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    const describe = harness.describeSettings.getMockImplementation()!
    harness.describeSettings.mockImplementation(() => describe().map((entry: {
      readonly ns: string; readonly value: unknown; readonly [key: string]: unknown
    }) => {
      if (entry.ns !== 'llm-pi-ai') return entry
      const value = entry.value as { providers: Record<string, { models?: Record<string, unknown>[] }> }
      const profile = value.providers['github-copilot']!
      if (!Array.isArray(profile.models)) return entry
      return { ...entry, value: { ...value, providers: { ...value.providers, 'github-copilot': {
        ...profile, models: profile.models.map(model => ({
          ...model,
          ...(model.input === undefined ? { input: [] } : {}),
          compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} },
        })),
      } } } }
    }))
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toEqual({
      state: 'ready', modelCount: 2,
    })
  })
  it.each(['user', 'value'] as const)('reports an uncertain commit when %s model readback differs', async layer => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses' },
    })
    const preview = await harness.controller.previewNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    const describe = harness.describeSettings.getMockImplementation()!
    harness.describeSettings.mockImplementation(() => describe().map((entry: {
      readonly ns: string; readonly [key: string]: unknown
    }) => {
      if (entry.ns !== 'llm-pi-ai' || !harness.mutate.mock.calls.length) return entry
      const document = entry[layer] as { providers: Record<string, { models: Record<string, unknown>[] }> }
      const profile = document.providers['github-copilot']!
      return { ...entry, [layer]: { ...document, providers: { ...document.providers, 'github-copilot': {
        ...profile, models: profile.models.map(model => ({
          ...model, compat: { supportsReasoningEffort: true },
        })),
      } } } }
    }))
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_READBACK_FAILED',
    })
  })
  it('refuses noncanonical accounts and stale native settings without writes', async () => {
    const otherAccount = runtime({
      configured: true, nativeSyncAccount: 'saved-account', nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses' },
    })
    await expect(otherAccount.controller.previewNativeModelSync()).resolves.toMatchObject({
      state: 'blocked', code: 'NATIVE_MODEL_SYNC_ACCOUNT_MISMATCH',
    })
    expect(otherAccount.mutate).not.toHaveBeenCalled()

    const stale = runtime({
      configured: true, nativeSyncModels: [syncModel('model')], accountModels: [{ id: 'model', name: 'Model', api: 'openai-responses' }],
      providerProfile: { api: 'openai-responses' },
    })
    const preview = await stale.controller.previewNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    const originalDescribe = stale.describeSettings.getMockImplementation()!
    stale.describeSettings.mockImplementation(() => originalDescribe().map((entry: {
      readonly ns: string; readonly revision: number; readonly [key: string]: unknown
    }) =>
      entry.ns === 'llm-pi-ai' ? { ...entry, revision: entry.revision + 1 } : entry))
    await expect(stale.controller.applyNativeModelSync(preview.planId)).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_PLAN_STALE',
    })
    expect(stale.mutate).not.toHaveBeenCalled()
  })
  it('allows native model sync when the selected saved account is already applied to the canonical credential', async () => {
    const harness = runtime({
      configured: true, nativeSyncAccount: 'saved-account', nativeSyncCanonicalMatches: true,
      nativeSyncModels: [syncModel('model')], providerProfile: { api: 'openai-responses' },
    })
    const preview = await harness.controller.previewNativeModelSync()
    expect(preview).toMatchObject({ state: 'ready', syncableCount: 1 })
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toEqual({
      state: 'ready', modelCount: 1,
    })
    const accountHost = harness.services.get('githubCopilotAccounts') as {
      host: { nativeCredentialMatches: ReturnType<typeof vi.fn> }
    }
    expect(accountHost.host.nativeCredentialMatches).toHaveBeenCalledWith('saved-account')
  })
  it('prepares a saved-account sync only when it matches the native credential, without forcing discovery', async () => {
    for (const matches of [true, false]) {
      const harness = runtime({
        configured: true, nativeSyncAccount: 'saved-account', nativeSyncCanonicalMatches: matches,
        nativeSyncModels: [syncModel('model')], providerProfile: { api: 'openai-responses' },
      })
      const source = harness.services.get('githubCopilotPreview') as {
        discoverNativeModelSync: ReturnType<typeof vi.fn>
      }
      await expect(harness.controller.prepareNativeModelSync()).resolves.toMatchObject(matches
        ? { state: 'ready', syncableCount: 1 }
        : { state: 'blocked', code: 'NATIVE_MODEL_SYNC_ACCOUNT_MISMATCH' })
      expect(source.discoverNativeModelSync).not.toHaveBeenCalled()
      expect(harness.mutate).not.toHaveBeenCalled()
    }
  })
  it('rejects a preference change while checking the native credential before writing', async () => {
    const harness = runtime({
      configured: true, nativeSyncAccount: 'saved-account', nativeSyncCanonicalMatches: true,
      nativeSyncModels: [syncModel('model')], providerProfile: { api: 'openai-responses' },
    })
    const preview = await harness.controller.prepareNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    const accountHost = harness.services.get('githubCopilotAccounts') as {
      host: { nativeCredentialMatches: ReturnType<typeof vi.fn> }
    }
    accountHost.host.nativeCredentialMatches
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => {
        await harness.mutate('github-copilot', [{ op: 'set', path: ['excludedModelIds'], value: ['model'] }], 0)
        return true
      })
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toEqual({
      state: 'error', code: 'NATIVE_MODEL_SYNC_PLAN_STALE', modelCount: 0,
    })
    expect(harness.mutate).toHaveBeenCalledExactlyOnceWith(
      'github-copilot', [{ op: 'set', path: ['excludedModelIds'], value: ['model'] }], 0)
  })
  it('rejects a plan that expires while checking the native credential before writing', async () => {
    const now = 1_800_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const harness = runtime({
      configured: true, nativeSyncAccount: 'saved-account', nativeSyncCanonicalMatches: true,
      nativeSyncModels: [syncModel('model')], providerProfile: { api: 'openai-responses' },
    })
    const preview = await harness.controller.prepareNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    const accountHost = harness.services.get('githubCopilotAccounts') as {
      host: { nativeCredentialMatches: ReturnType<typeof vi.fn> }
    }
    accountHost.host.nativeCredentialMatches
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(async () => { clock.mockReturnValue(now + 5 * 60_000); return true })
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toEqual({
      state: 'error', code: 'NATIVE_MODEL_SYNC_PLAN_EXPIRED', modelCount: 0,
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it('does not assume canonical ownership when the account service is unavailable', async () => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses' },
    })
    harness.services.delete('githubCopilotAccounts')
    await expect(harness.controller.previewNativeModelSync()).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_ACCOUNT_UNAVAILABLE',
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it('reports a missing native profile before attempting to qualify its catalog', async () => {
    const harness = runtime({ configured: true, nativeSyncModels: [syncModel('model')] })
    nativeSyncCatalog.unavailable = true
    await expect(harness.controller.previewNativeModelSync()).resolves.toMatchObject({
      state: 'blocked', code: 'NATIVE_MODEL_SYNC_PROFILE_MISSING',
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it('requires the proven adapter-owned catalog and does not borrow the plugin catalog', async () => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { models: [{ id: 'existing' }] },
    })
    nativeSyncCatalog.unavailable = true
    await expect(harness.controller.previewNativeModelSync()).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_NATIVE_CATALOG_UNAVAILABLE',
    })
    nativeSyncCatalog.unavailable = false
    nativeSyncCatalog.models = [
      { id: 'other', api: 'openai-responses' },
    ]
    await expect(harness.controller.previewNativeModelSync()).resolves.toMatchObject({
      state: 'ready', syncableCount: 1,
      skipped: [], nativeCatalogMissingIds: ['model'],
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it.each([
    ['credential reference', { apiKeyEnv: 'SYNTHETIC_REFERENCE' }],
    ['empty credential reference', { apiKeyEnv: '' }],
    ['custom endpoint', { baseURL: 'https://example.invalid' }],
    ['empty endpoint', { baseURL: '' }],
    ['custom headers', { headers: { Authorization: 'synthetic' } }],
    ['invalid headers', { headers: null }],
  ])('refuses native model sync when the native %s prevents proving canonical OAuth', async (_label, custom) => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses', ...custom },
    })
    await expect(harness.controller.previewNativeModelSync()).resolves.toMatchObject({
      state: 'blocked', code: 'NATIVE_MODEL_SYNC_NATIVE_AUTH_UNPROVEN',
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it.each([
    ['reasoning override', { supportsReasoningEffort: true }],
    ['enabled strict mode', { supportsStrictMode: true }],
    ['unknown override', { custom: true }],
  ])('refuses an unproven %s rather than changing the native route', async (_label, compat) => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses', compat },
    })
    await expect(harness.controller.previewNativeModelSync()).resolves.toMatchObject({
      state: 'blocked', code: 'NATIVE_MODEL_SYNC_ROUTE_COMPAT_UNPROVEN',
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it('preserves native route reasoning while syncing verified per-model capabilities', async () => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses', reasoning: 'high' },
    })
    const preview = await harness.controller.previewNativeModelSync()
    expect(preview).toMatchObject({
      state: 'ready', syncableCount: 1,
      outputTokenDefaults: [{ id: 'model', maxTokens: 8_192 }],
    })
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toEqual({
      state: 'ready', modelCount: 1,
    })
    expect(harness.settingsDocument['llm-pi-ai']).toMatchObject({
      providers: { 'github-copilot': {
        reasoning: 'high',
        models: [{
          id: 'model', name: 'Account model', contextWindow: 128_000, maxTokens: 8_192,
          input: ['text'], reasoningEfforts: { low: 'low' },
        }],
      } },
    })
  })
  it('refuses sync when native settings report a redacted provider secret', async () => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses' },
      routeSecrets: [{ path: ['providers', 'github-copilot', 'headers', 'Authorization'], set: true }],
    })
    await expect(harness.controller.previewNativeModelSync()).resolves.toMatchObject({
      state: 'blocked', code: 'NATIVE_MODEL_SYNC_NATIVE_AUTH_UNPROVEN',
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it.each([
    ['nonempty', { existing: { contextWindow: 64_000 } }],
    ['invalid', null],
  ])('refuses %s native model overrides rather than replacing or invalidating them', async (_label, modelOverrides) => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses', modelOverrides },
    })
    await expect(harness.controller.previewNativeModelSync()).resolves.toMatchObject({
      state: 'blocked', code: 'NATIVE_MODEL_SYNC_OVERRIDES_CONFLICT',
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it('rechecks native auth and override safety at confirmation', async () => {
    for (const [field, value, code] of [
      ['headers', { Authorization: 'synthetic' }, 'NATIVE_MODEL_SYNC_NATIVE_AUTH_UNPROVEN'],
      ['modelOverrides', { old: { maxTokens: 1 } }, 'NATIVE_MODEL_SYNC_OVERRIDES_CONFLICT'],
    ] as const) {
      const profile: Record<string, unknown> = { api: 'openai-responses', headers: {}, modelOverrides: {} }
      const harness = runtime({ configured: true, nativeSyncModels: [syncModel('model')], providerProfile: profile })
      const preview = await harness.controller.previewNativeModelSync()
      if (preview.planId === undefined) throw new Error('expected a native sync plan')
      profile[field] = value
      await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toMatchObject({
        state: 'error', code,
      })
      expect(harness.mutate).not.toHaveBeenCalled()
    }
  })
  it('rejects a confirmed plan after the account-selection generation changes', async () => {
    const harness = runtime({
      configured: true, nativeSyncAccount: 'canonical', nativeSyncModels: [syncModel('model')],
      accountModels: [{ id: 'model', name: 'Model', api: 'openai-responses' }],
      providerProfile: { api: 'openai-responses' },
    })
    const preview = await harness.controller.previewNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    harness.setNativeSyncGeneration(2)
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_PLAN_STALE',
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it('rejects a confirmed plan when the account discovery service is replaced', async () => {
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses' },
    })
    const preview = await harness.controller.previewNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    const source = harness.services.get('githubCopilotPreview') as Record<string, unknown>
    harness.services.set('githubCopilotPreview', { ...source })
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_PLAN_STALE',
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })
  it('reports an uncertain commit if account ownership changes while the write is in flight', async () => {
    let harness!: Runtime
    harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses' },
      beforeMutate: () => { harness.setNativeSyncGeneration(2) },
    })
    const preview = await harness.controller.previewNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_READBACK_FAILED',
    })
    expect(harness.mutate).toHaveBeenCalledOnce()
  })
  it('reports an uncertain commit if model preferences change while the write is in flight', async () => {
    let harness!: Runtime
    harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses' },
      beforeMutate: () => {
        const describe = harness.describeSettings.getMockImplementation()!
        harness.describeSettings.mockImplementation(() => describe().map((entry: {
          readonly ns: string; readonly revision: number; readonly [key: string]: unknown
        }) => entry.ns === 'github-copilot' ? { ...entry, revision: entry.revision + 1 } : entry))
      },
    })
    const preview = await harness.controller.previewNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_READBACK_FAILED',
    })
    expect(harness.mutate).toHaveBeenCalledOnce()
  })
  it('reports an uncertain commit if the proven native catalog changes during the write', async () => {
    nativeSyncCatalog.models = [{ id: 'model', api: 'openai-responses' }]
    const harness = runtime({
      configured: true, nativeSyncModels: [syncModel('model')],
      providerProfile: { api: 'openai-responses' },
      beforeMutate: () => { nativeSyncCatalog.models = [{ id: 'model', api: 'anthropic-messages' }] },
    })
    const preview = await harness.controller.previewNativeModelSync()
    if (preview.planId === undefined) throw new Error('expected a native sync plan')
    await expect(harness.controller.applyNativeModelSync(preview.planId)).resolves.toMatchObject({
      state: 'error', code: 'NATIVE_MODEL_SYNC_READBACK_FAILED',
    })
    expect(harness.mutate).toHaveBeenCalledOnce()
  })
  it('reads exclusions from the effective settings value rather than a partial user layer', async () => {
    const harness = runtime({
      configured: true,
      githubCopilotUserSettings: {},
      githubCopilotEffectiveSettings: { excludedModelIds: ['inherited-model'] },
      accountModels: [{ id: 'inherited-model', name: 'Inherited', api: 'openai-responses' }],
    })
    await expect(harness.controller.status()).resolves.toMatchObject({
      modelPreferences: { state: 'ready', excludedModelIds: ['inherited-model'] },
    })
  })
  it('does not require session selection evidence to save exclusions', async () => {
      const harness = runtime({ configured: true, githubCopilotEffectiveSettings: { excludedModelIds: ['absent'] } })
      harness.services.delete('sessionProjections')
      await expect(harness.controller.status()).resolves.toMatchObject({
        modelPreferences: { state: 'ready', writable: true, revision: 0, excludedModelIds: ['absent'] },
      })
      await harness.controller.excludeModel('new')
      await harness.controller.restoreModel('absent')
      expect(harness.mutate).toHaveBeenCalledTimes(2)
    })
    it.each([undefined, { excludedModelIds: [123] }])('reports invalid settings without treating them as no exclusions: %j', async value => {
      const harness = runtime({ configured: true })
      harness.settingsDocument['github-copilot'] = value
      await expect(harness.controller.status()).resolves.toMatchObject({
        modelPreferences: { state: 'error', writable: false, error: 'COPILOT_MODEL_SETTINGS_INVALID' },
      })
      await harness.controller.excludeModel('new')
      expect(harness.mutate).not.toHaveBeenCalled()
    })
    it('classifies missing settings without leaking an exception or hiding account models', async () => {
      const harness = runtime({ configured: true, accountModels: [{ id: 'available', name: 'Available', api: 'openai-responses' }] })
      harness.describeSettings.mockImplementation(() => { throw new Error('PRIVATE_SETTINGS_FAILURE') })
      const view = await harness.controller.status()
      expect(view.modelPreferences).toMatchObject({ writable: false, error: 'COPILOT_MODEL_SETTINGS_UNAVAILABLE' })
      expect(view.accountModels?.models).toHaveLength(1)
      expect(JSON.stringify(view)).not.toContain('PRIVATE_SETTINGS_FAILURE')
    })
  it('does not lock fixed models selected by live Sessions', async () => {
    const harness = runtime({
      configured: true,
      liveSelections: [
        { pending: { provider: GITHUB_COPILOT_PREVIEW_PROVIDER_ID, model: 'pending-model' } },
        { pending: null, requestHeader: {
          config: { provider: GITHUB_COPILOT_PREVIEW_PROVIDER_ID, model: 'request-model' },
        } },
      ],
    })
    await expect(harness.controller.status()).resolves.toMatchObject({
      modelPreferences: { writable: true, lockedModelIds: [] },
    })
  })
  it('exposes only owned model presentation leaves and never discovers during status', async () => {
    const harness = runtime({ configured: true })
    const discover = vi.fn(async () => { throw new Error('status cannot discover') })
    const view = Object.defineProperty({ state: 'ready', models: [{ id: 'future-lab-r17', name: 'Future model', api: 'openai-responses' }],
      rejected: [{ id: 'unsupported-model', code: 'UNSUPPORTED_ENDPOINTS' }], discoveredAt: 100 }, 'accountKey', {
      get() { throw new Error('private account key must not be read') },
    })
    harness.services.set('githubCopilotPreview', { getView: () => view, discover })
    await expect(harness.controller.status()).resolves.toMatchObject({ accountModels: {
      state: 'ready', models: [{ id: 'future-lab-r17', name: 'Future model', api: 'openai-responses' }], discoveredAt: 100,
    } })
    expect((await harness.controller.status()).accountModels).not.toHaveProperty('accountKey')
    expect(discover).not.toHaveBeenCalled()
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('projects capability warnings separately without rejecting selectable models or exposing extras', async () => {
    const harness = runtime({ configured: true })
    const warning = Object.defineProperty({ id: 'future-model', code: 'INPUT_LIMIT_NOT_ENFORCED_BY_CORE' }, 'private', {
      enumerable: true, get() { throw new Error('private warning data must not be read') },
    })
    harness.services.set('githubCopilotPreview', { getView: () => ({ state: 'ready',
      models: [{ id: 'future-model', name: 'Future model', api: 'openai-responses' }], rejected: [], warnings: [warning],
    }) })
    expect((await harness.controller.status()).accountModels).toEqual({ state: 'ready',
      models: [{ id: 'future-model', name: 'Future model', api: 'openai-responses' }], rejected: [],
      warnings: [{ id: 'future-model', code: 'INPUT_LIMIT_NOT_ENFORCED_BY_CORE' }],
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('discovers account models only on an explicit action without changing selection or settings', async () => {
    const harness = runtime({ configured: true })
    const discover = vi.fn(async () => undefined)
    harness.services.set('githubCopilotPreview', { discover, getView: () => ({ state: 'ready', models: [], rejected: [] }) })
    await expect(harness.controller.discoverModels()).resolves.toMatchObject({
      configured: true, phase: 'signed-in', route: { state: 'not-configured' }, accountModels: { state: 'ready' },
    })
    expect(discover).toHaveBeenCalledExactlyOnceWith({ force: true })
    expect(harness.begin).not.toHaveBeenCalled()
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.deleteRecord).not.toHaveBeenCalled()
  })

  it('ensures account metadata without forcing past the shared cache or cooldown', async () => {
    const harness = runtime({ configured: true })
    const discover = vi.fn(async () => undefined)
    harness.services.set('githubCopilotPreview', { discover, getView: () => ({ state: 'ready', models: [], rejected: [] }) })
    await harness.controller.ensureModels()
    expect(discover).toHaveBeenCalledExactlyOnceWith({ force: false })
    expect(harness.begin).not.toHaveBeenCalled()
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.deleteRecord).not.toHaveBeenCalled()
  })

  it('does not automatically ensure models while signed out or authorization is pending', async () => {
    const signedOut = runtime({ configured: false })
    const discover = vi.fn()
    signedOut.services.set('githubCopilotPreview', { discover })
    await signedOut.controller.ensureModels()
    expect(discover).not.toHaveBeenCalled()
    const pending = runtime()
    pending.services.set('githubCopilotPreview', { discover })
    await pending.controller.start()
    await expect(pending.controller.ensureModels()).resolves.toMatchObject({ inFlight: true })
    expect(discover).not.toHaveBeenCalled()
    await pending.controller.cancel()
  })

  it('keeps discovery unavailable or failed separate from sign-in and sanitizes failures', async () => {
    const harness = runtime({ configured: true })
    harness.services.delete('githubCopilotPreview')
    await expect(harness.controller.discoverModels()).resolves.toMatchObject({ phase: 'signed-in', accountModels: {
      state: 'error', error: 'COPILOT_MODEL_DISCOVERY_UNAVAILABLE',
    } })
    harness.services.set('githubCopilotPreview', { getView: () => ({ state: 'idle', models: [], rejected: [] }),
      discover: async () => { throw new Error('SYNTHETIC_PRIVATE_DISCOVERY_ERROR') },
    })
    const result = await harness.controller.discoverModels()
    expect(result).toMatchObject({ phase: 'signed-in', accountModels: { error: 'COPILOT_MODEL_DISCOVERY_FAILED' } })
    expect(JSON.stringify(result)).not.toContain('SYNTHETIC_PRIVATE')
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('does not start model discovery while signed out', async () => {
    const harness = runtime({ configured: false })
    const discover = vi.fn()
    harness.services.set('githubCopilotPreview', { discover, getView: () => ({ state: 'unconfigured', models: [], rejected: [] }) })
    await harness.controller.discoverModels()
    expect(discover).not.toHaveBeenCalled()
  })

  it('reads status repeatedly without repairing, authorizing or making network calls', async () => {
    const harness = runtime({ configured: true, providerProfile: {} })
    const fetchMock = vi.fn(() => { throw new Error('status must not perform network I/O') })
    vi.stubGlobal('fetch', fetchMock)
    for (let i = 0; i < 50; i++) {
      const view = await harness.controller.status()
      expect(view).toMatchObject({
        configured: true, phase: 'signed-in', route: { state: 'needs-repair' },
      })
      expect(JSON.stringify(view)).not.toContain('copilot-api-token')
      expect(JSON.stringify(view)).not.toContain('github-device-grant')
    }
    expect(harness.describeSettings).toHaveBeenCalledWith({ redactSecrets: true })
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.begin).not.toHaveBeenCalled()
    expect(harness.deleteRecord).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('retains configured authentication when route inspection fails without leaking the failure', async () => {
    const harness = runtime({ configured: true, readFailure: true })
    const view = await harness.controller.status()
    expect(view).toMatchObject({
      configured: true, phase: 'signed-in',
      route: { state: 'error', diagnosticCode: 'ROUTE_READ_FAILED' },
    })
    expect(JSON.stringify(view)).not.toContain('SYNTHETIC_PRIVATE_ERROR')
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.begin).not.toHaveBeenCalled()
  })

  it('explicitly reconciles the stored snapshot without forcing sign-in or network access', async () => {
    const harness = runtime({ configured: true, providerProfile: {} })
    const fetchMock = vi.fn(() => { throw new Error('repair must not force network I/O') })
    vi.stubGlobal('fetch', fetchMock)
    await expect(harness.controller.status()).resolves.toMatchObject({ route: { state: 'needs-repair' } })
    expect(harness.mutate).not.toHaveBeenCalled()
    await expect(harness.controller.reconcile()).resolves.toMatchObject({ route: { state: 'ready' } })
    expect(harness.mutate).toHaveBeenCalled()
    harness.mutate.mockClear()
    await expect(harness.controller.status()).resolves.toMatchObject({ route: { state: 'ready' } })
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.begin).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports retryable repair failure separately from successful authentication', async () => {
    let fail = true
    const harness = runtime({
      configured: true, providerProfile: {},
      beforeMutate() { if (fail) throw new Error('SYNTHETIC_PRIVATE_REPAIR_ERROR') },
    })
    await expect(harness.controller.reconcile()).resolves.toMatchObject({
      phase: 'signed-in', configured: true,
      route: { state: 'needs-repair', diagnosticCode: 'RECONCILIATION_FAILED' },
    })
    expect(JSON.stringify(await harness.controller.status())).not.toContain('SYNTHETIC_PRIVATE_REPAIR_ERROR')
    fail = false
    await expect(harness.controller.reconcile()).resolves.toMatchObject({ route: { state: 'ready' } })
  })

  it('returns a read-only ownership conflict for a legacy marker and preserves it on repair', async () => {
    const harness = runtime({ configured: true, providerProfile: activeTemporaryGpt6Profile() })
    harness.settingsDocument['github-copilot'] = {
      temporaryRouteBackup: JSON.stringify({ providerExisted: true, leaves: {}, preservedHeaderNames: [] }),
    }
    await expect(harness.controller.status()).resolves.toMatchObject({
      phase: 'signed-in', route: { state: 'conflict', diagnosticCode: 'ROUTE_CONFLICT' },
    })
    await expect(harness.controller.reconcile()).resolves.toMatchObject({
      phase: 'signed-in', route: { state: 'conflict' },
    })
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('does not reconcile while an authorization attempt is in flight', async () => {
    const harness = runtime()
    await harness.controller.start()
    await expect(harness.controller.reconcile()).resolves.toMatchObject({ inFlight: true })
    expect(harness.mutate).not.toHaveBeenCalled()
    await harness.controller.cancel()
  })
  it('completes sign-in without changing native settings and discovers once afterwards', async () => {
    const harness = runtime({ providerProfile: {} })
    const discover = vi.fn(async () => undefined)
    harness.services.set('githubCopilotPreview', {
      getView: () => ({ state: 'ready', models: [], rejected: [] }), discover,
    })
    const remote = {
      status: async () => ({ ok: true, value: await harness.controller.status() }),
      start: async () => ({ ok: true, value: await harness.controller.start() }),
      cancel: async () => ({ ok: true, value: await harness.controller.cancel() }),
      signOut: async () => ({ ok: true, value: await harness.controller.signOut() }),
      discoverModels: vi.fn(async () => ({ ok: true, value: await harness.controller.discoverModels() })),
      ensureModels: vi.fn(async () => ({ ok: true, value: await harness.controller.ensureModels() })),
      reconcile: async () => ({ ok: true, value: await harness.controller.reconcile() }),
    }
    const account = createCompactAccount(remote, value => value as GitHubCopilotAuthorizationView, async () => {})
    const detach = account.attach()
    try {
      await vi.waitFor(() => expect(account.getSnapshot().checking).toBe(false))
      await account.start()
      harness.authorize()
      await vi.waitFor(async () => expect(await harness.controller.status()).toMatchObject({
        phase: 'signed-in', configured: true, inFlight: false, notices: [],
      }))
      await account.retryStatus()
      expect(remote.discoverModels).toHaveBeenCalledOnce()
      expect(discover).toHaveBeenCalledExactlyOnceWith({ force: true })
      await account.retryStatus()
      expect(remote.discoverModels).toHaveBeenCalledOnce()
      expect(discover).toHaveBeenCalledOnce()
      expect(harness.mutate).not.toHaveBeenCalled()
    } finally {
      detach()
    }
  })

  it('signs in through the built-in flow without recreating a canonical profile', async () => {
    const harness = runtime()
    const started = await harness.controller.start()

    expect(started.phase).toBe('authorizing')
    expect(started.notices).toEqual([{
      message: 'Enter this code on GitHub.',
      url: 'https://github.com/login/device',
      code: 'ABCD-EFGH',
    }])

    harness.authorize()
    await vi.waitFor(async () => {
      expect(await harness.controller.status()).toMatchObject({
        phase: 'signed-in',
        notices: [],
      })
    })
    expect(await harness.controller.status()).not.toHaveProperty('error')
    expect(harness.ctx.logger.error).not.toHaveBeenCalled()
    // Exercise the same coalesced repair helper directly: the controller's
    // reconcile method may return early while the sign-in attempt is settling.
    await expect(ensureGitHubCopilotProviderProfile(harness.ctx)).resolves.toBe(false)
    await expect(harness.controller.status()).resolves.toMatchObject({ route: { state: 'not-configured' } })
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.settingsDocument['llm-pi-ai']).toEqual({
      providers: { openai: { apiKeyEnv: 'OPENAI_API_KEY' } },
    })
  })

  it('clears the one-time device code immediately when sign-in is cancelled', async () => {
    const harness = runtime({ authorizationOutcome: 'cancelled' })
    await expect(harness.controller.start()).resolves.toMatchObject({
      phase: 'authorizing',
      notices: [expect.objectContaining({ code: 'ABCD-EFGH' })],
    })

    await expect(harness.controller.cancel()).resolves.toMatchObject({ notices: [] })
    await vi.waitFor(async () => expect(await harness.controller.status()).toMatchObject({
      phase: 'signed-out', configured: false, inFlight: false, notices: [],
    }))
    expect(await harness.controller.status()).not.toHaveProperty('error')
    expect(harness.ctx.logger.error).not.toHaveBeenCalled()
  })

  it('reports only the safe begin-stage diagnostic and never logs rejected values', async () => {
    const secretValues = [
      'SYNTHETIC_ACCESS_TOKEN',
      'https://github.invalid/login/device?secret=SYNTHETIC_URL_SECRET',
      'SYNTHETIC_PROVIDER_RESPONSE_BODY',
      'SYNTHETIC_DEVICE_CODE',
      'SYNTHETIC_NESTED_CAUSE',
    ]
    const nested = Object.assign(new Error(secretValues[4]!), { code: 'PRIVATE_NESTED_CODE', status: 401 })
    const failure = Object.assign(new Error([
      'provider rejected request',
      secretValues[0],
      secretValues[1],
      secretValues[2],
      secretValues[3],
    ].join(' ')), { code: 'ETIMEDOUT', status: 401, cause: nested })
    const harness = runtime({ beginFailure: failure })
    await harness.controller.start()

    await vi.waitFor(async () => {
      expect(await harness.controller.status()).toMatchObject({
        phase: 'error',
        notices: [],
        error: 'COPILOT_AUTHORIZATION_BEGIN_FAILED',
        authorizationMilestone: 'INTERACTION_NOTICE_OBSERVED',
      })
    })

    const observed = JSON.stringify({
      status: await harness.controller.status(),
      errorLogs: vi.mocked(harness.ctx.logger.error).mock.calls,
    })
    for (const value of secretValues) expect(observed).not.toContain(value)
    expect(observed).not.toContain('ETIMEDOUT')
    expect(observed).not.toContain('PRIVATE_NESTED_CODE')
    expect(harness.ctx.logger.error).toHaveBeenCalledExactlyOnceWith(
      'github-copilot: authorization.begin failed (COPILOT_AUTHORIZATION_BEGIN_FAILED)',
    )
  })

  it.each([
    ['before-interaction', 'AUTHORIZATION_REQUESTED'],
    ['after-prompt', 'INTERACTION_PROMPT_OBSERVED'],
    ['after-notice', 'INTERACTION_NOTICE_OBSERVED'],
  ] as const)('reports the latest observed milestone for a %s rejection', async (beginFailureAt, authorizationMilestone) => {
    const harness = runtime({
      beginFailure: new Error('SYNTHETIC_PRIVATE_AUTHORIZATION_FAILURE'),
      beginFailureAt,
    })
    await harness.controller.start()
    await vi.waitFor(async () => expect(await harness.controller.status()).toMatchObject({
      phase: 'error',
      error: 'COPILOT_AUTHORIZATION_BEGIN_FAILED',
      authorizationMilestone,
    }))
  })

  it('does not misreport a synthetic credential-commit rejection as an observed commit', async () => {
    const duringCommit = vi.fn()
    const harness = runtime({
      beginFailure: new Error('SYNTHETIC_PRIVATE_COMMIT_FAILURE'),
      beginFailureAt: 'during-commit',
      duringCommit,
    })
    await harness.controller.start()
    await vi.waitFor(async () => expect(await harness.controller.status()).toMatchObject({
      phase: 'error',
      error: 'COPILOT_AUTHORIZATION_BEGIN_FAILED',
      authorizationMilestone: 'INTERACTION_NOTICE_OBSERVED',
    }))
    expect(duringCommit).toHaveBeenCalledOnce()
  })

  it('clears the ephemeral authorization milestone after cancellation and success', async () => {
    const cancelled = runtime({ authorizationOutcome: 'cancelled' })
    await cancelled.controller.start()
    await expect(cancelled.controller.cancel()).resolves.not.toHaveProperty('authorizationMilestone')
    await vi.waitFor(async () => expect(await cancelled.controller.status()).not.toHaveProperty('authorizationMilestone'))

    const authorized = runtime()
    await authorized.controller.start()
    authorized.authorize()
    await vi.waitFor(async () => expect(await authorized.controller.status()).toMatchObject({
      phase: 'signed-in',
      configured: true,
    }))
    expect(await authorized.controller.status()).not.toHaveProperty('authorizationMilestone')
  })

  it('does not inspect arbitrary rejected values when sanitizing authorization failures', async () => {
    const arbitrary = Object.defineProperties({}, {
      message: { get() { throw new Error('SYNTHETIC_MESSAGE_GETTER_READ') } },
      code: { get() { throw new Error('SYNTHETIC_CODE_GETTER_READ') } },
      cause: { get() { throw new Error('SYNTHETIC_CAUSE_GETTER_READ') } },
    })
    const harness = runtime({ beginFailure: arbitrary })
    await harness.controller.start()
    await vi.waitFor(async () => expect(await harness.controller.status()).toMatchObject({
      phase: 'error', error: 'COPILOT_AUTHORIZATION_BEGIN_FAILED',
    }))
    const observed = JSON.stringify({
      status: await harness.controller.status(),
      errorLogs: vi.mocked(harness.ctx.logger.error).mock.calls,
    })
    expect(observed).not.toContain('SYNTHETIC_MESSAGE_GETTER_READ')
    expect(observed).not.toContain('SYNTHETIC_CODE_GETTER_READ')
    expect(observed).not.toContain('SYNTHETIC_CAUSE_GETTER_READ')
  })

  it('does not attempt native route repair after authorization', async () => {
    const harness = runtime({
      providerProfile: {},
      beforeMutate() { throw new Error('SYNTHETIC_ROUTE_REPAIR_RESPONSE_BODY') },
    })
    await harness.controller.start()
    harness.authorize()
    await vi.waitFor(async () => expect(await harness.controller.status()).toMatchObject({
      phase: 'signed-in',
      configured: true,
      inFlight: false,
      notices: [],
      route: { state: 'needs-repair' },
    }))
    const status = await harness.controller.status()
    expect(status.error).toBeUndefined()
    const observed = JSON.stringify({
      status,
      errorLogs: vi.mocked(harness.ctx.logger.error).mock.calls,
      warningLogs: vi.mocked(harness.ctx.logger.warn).mock.calls,
    })
    expect(observed).not.toContain('SYNTHETIC_ROUTE_REPAIR_RESPONSE_BODY')
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.deleteRecord).not.toHaveBeenCalled()
    expect(harness.ctx.logger.error).not.toHaveBeenCalled()
    expect(harness.ctx.logger.warn).not.toHaveBeenCalled()
  })

  it('does not repair the native route when the grant is already configured', async () => {
    const harness = runtime({ configured: true, providerProfile: {} })

    await expect(harness.controller.start()).resolves.toMatchObject({ phase: 'signed-in' })
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('preserves canonical models and all unrelated profile fields instead of projecting the companion catalog', async () => {
    const profile = {
      baseURL: 'https://example.invalid', apiKeyEnv: 'COPILOT_GITHUB_TOKEN', customField: 'preserved',
      compat: { supportsStrictMode: false, customCompat: 'preserved' },
      models: [{ id: 'claude-sonnet-4.5', customCapability: 'user-owned' }, { id: 'arbitrary-core-model' }],
      headers: { 'X-Custom': 'preserved' },
    }
    const harness = runtime({ configured: true, providerProfile: profile, availableModelIds: ['gpt-5.4'] })
    const before = structuredClone(harness.settingsDocument)
    await expect(harness.controller.start()).resolves.toMatchObject({ phase: 'signed-in', route: { state: 'ready' } })
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.settingsDocument).toEqual(before)
  })

  it('repairs a Copilot route that still enables strict tool schemas', async () => {
    const harness = runtime({
      configured: true,
      providerProfile: {
        customField: 'preserved',
        compat: { supportsStrictMode: true },
        models: [{ id: 'gpt-5.4', api: 'openai-responses' }],
      },
    })

    await expect(ensureGitHubCopilotProviderProfile(harness.ctx)).resolves.toBe(true)
    expect(harness.mutate).toHaveBeenCalledWith('llm-pi-ai', [{
      op: 'set',
      path: ['providers', 'github-copilot', 'compat', 'supportsStrictMode'],
      value: false,
    }], expect.any(Number))
    expect(harness.settingsDocument['llm-pi-ai']).toMatchObject({
      providers: {
        'github-copilot': {
          customField: 'preserved',
          compat: { supportsStrictMode: false },
        },
      },
    })
  })

  it('preserves route-level connection fields when the owned leaves already match', async () => {
    const harness = runtime({
      configured: true,
      providerProfile: {
        baseURL: 'https://example.invalid',
        apiKeyEnv: 'COPILOT_GITHUB_TOKEN',
        compat: { supportsStrictMode: false },
        models: [{ id: 'gpt-5.4', api: 'openai-responses' }],
      },
    })

    await expect(ensureGitHubCopilotProviderProfile(harness.ctx)).resolves.toBe(false)
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('is idempotent when the existing resolved Copilot route matches the account catalog', async () => {
    const harness = runtime({
      configured: true,
      providerProfile: {
        customField: 'preserved',
        compat: {
          supportsStrictMode: false,
          chatTemplateKwargs: {},
          chatTemplateArgs: {},
        },
        models: [{
          id: 'gpt-5.4',
          api: 'openai-responses',
          input: ['text', 'image'],
          compat: { supportsStrictMode: false },
        }],
        modelOverrides: {},
        defaultContextWindow: 200_000,
        headers: {},
      },
    })

    for (let index = 0; index < 50; index++) {
      await expect(ensureGitHubCopilotProviderProfile(harness.ctx)).resolves.toBe(false)
      await expect(harness.controller.reconcile()).resolves.toMatchObject({ phase: 'signed-in' })
    }
    await expect(harness.controller.start()).resolves.toMatchObject({ phase: 'signed-in' })
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.settingsDocument['llm-pi-ai']).toMatchObject({
      providers: {
        'github-copilot': {
          customField: 'preserved',
          compat: {
            supportsStrictMode: false,
            chatTemplateKwargs: {},
            chatTemplateArgs: {},
          },
          models: [{
            id: 'gpt-5.4',
            api: 'openai-responses',
            input: ['text', 'image'],
            compat: { supportsStrictMode: false },
          }],
          modelOverrides: {},
          defaultContextWindow: 200_000,
          headers: {},
        },
      },
    })
  })

  it('keeps a missing canonical profile intentionally absent for new account models', async () => {
    const harness = runtime({ configured: true, availableModelIds: ['gemini-3.8-flash', 'future-responses-model'] })
    await expect(harness.controller.start()).resolves.toMatchObject({
      configured: true, phase: 'signed-in', route: { state: 'not-configured' },
    })
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.begin).not.toHaveBeenCalled()
    expect(harness.settingsDocument['llm-pi-ai']).toEqual({ providers: {
      openai: { apiKeyEnv: 'OPENAI_API_KEY' },
    } })
  })

  it('does not recreate an absent canonical profile during status or explicit reconciliation', async () => {
    const harness = runtime({ configured: true })
    const before = structuredClone(harness.settingsDocument)
    const fetchMock = vi.fn(() => { throw new Error('configuration planning must not perform network I/O') })
    vi.stubGlobal('fetch', fetchMock)
    await expect(describeGitHubCopilotProviderProfile(harness.ctx)).resolves.toEqual({ state: 'not-configured' })
    await expect(harness.controller.status()).resolves.toMatchObject({
      configured: true, phase: 'signed-in', route: { state: 'not-configured' },
    })
    // Explicit reconciliation retains the exported compatibility helper.
    await expect(ensureGitHubCopilotProviderProfile(harness.ctx)).resolves.toBe(false)
    await expect(ensureGitHubCopilotProviderProfile(harness.ctx)).resolves.toBe(false)
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).resolves.toEqual({ changed: false })
    await expect(harness.controller.reconcile()).resolves.toMatchObject({ route: { state: 'not-configured' } })
    expect(harness.settingsDocument).toEqual(before)
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.begin).not.toHaveBeenCalled()
    expect(harness.deleteRecord).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not restore a canonical profile after its explicit removal from synthetic settings', async () => {
    const harness = runtime({ configured: true, providerProfile: { compat: { supportsStrictMode: false } } })
    const section = harness.settingsDocument['llm-pi-ai'] as { providers: Record<string, unknown> }
    delete section.providers['github-copilot']
    await expect(ensureGitHubCopilotProviderProfile(harness.ctx)).resolves.toBe(false)
    await expect(harness.controller.start()).resolves.toMatchObject({
      configured: true, phase: 'signed-in', route: { state: 'not-configured' },
    })
    expect(section.providers).not.toHaveProperty('github-copilot')
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('keeps absent-profile legacy journal conflicts visible instead of bypassing ownership review', async () => {
    const harness = runtime({ configured: true })
    const marker = activeTemporaryRouteBackup()
    harness.settingsDocument['github-copilot'] = { temporaryRouteBackup: marker }
    await expect(harness.controller.status()).resolves.toMatchObject({
      configured: true, phase: 'signed-in', route: { state: 'conflict', diagnosticCode: 'ROUTE_CONFLICT' },
    })
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).rejects.toThrow(/TEMPORARY_ROUTE_OWNERSHIP_CONFLICT/)
    expect(harness.settingsDocument['github-copilot']).toEqual({ temporaryRouteBackup: marker })
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('preserves configured Anthropic and OpenAI models during explicit strict mode repair', async () => {
    const models = [{ id: 'claude-sonnet-4.5', api: 'anthropic-messages' }, { id: 'gpt-5.4', api: 'openai-responses' }]
    const profile = { models, headers: { 'X-Custom': 'preserved' }, compat: { supportsStrictMode: true } }
    const harness = runtime({ configured: true, availableModelIds: ['claude-sonnet-4.5', 'gpt-5.4'], providerProfile: profile })
    await expect(harness.controller.reconcile()).resolves.toMatchObject({ phase: 'signed-in' })
    expect(profile.models).toBe(models)
    expect(profile.models).toEqual(models)
    expect(profile.headers).toEqual({ 'X-Custom': 'preserved' })
    expect(harness.mutate).toHaveBeenCalledExactlyOnceWith('llm-pi-ai', [{
      op: 'set', path: ['providers', 'github-copilot', 'compat', 'supportsStrictMode'], value: false,
    }], 0)
  })

  it('does not reorder or replace canonical models when account IDs are duplicated or reordered', async () => {
    const profile = { compat: { supportsStrictMode: false }, models: [{ id: 'core-first' }, { id: 'core-second' }] }
    const harness = runtime({ configured: true, providerProfile: profile,
      availableModelIds: ['core-second', 'core-second', 'core-first', 'new-model'] })
    const before = structuredClone(harness.settingsDocument)
    await expect(harness.controller.start()).resolves.toMatchObject({ phase: 'signed-in' })
    expect(harness.settingsDocument).toEqual(before)
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('keeps managed discovery independent from canonical configuration', async () => {
    const profile = { models: [{ id: 'claude-sonnet-4.5' }], compat: { supportsStrictMode: false } }
    const harness = runtime({ configured: true, providerProfile: profile, availableModelIds: ['arbitrary-new-model'] })
    harness.services.set('githubCopilotPreview', { getView: () => ({ state: 'ready',
      models: [{ id: 'arbitrary-new-model', name: 'Discovered model', api: 'openai-responses' }], rejected: [] }) })
    const view = await harness.controller.reconcile()
    expect(view).toMatchObject({ route: { state: 'ready' }, accountModels: { models: [{ id: 'arbitrary-new-model' }] } })
    expect(view).not.toHaveProperty('catalog')
    expect(profile.models).toEqual([{ id: 'claude-sonnet-4.5' }])
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('does not judge a user route protocol using another catalog copy', async () => {
    const profile = { api: 'anthropic-messages', models: [{ id: 'claude-sonnet-4.5' }], compat: { supportsStrictMode: false } }
    const harness = runtime({ configured: true, availableModelIds: ['gpt-6-astra', 'gemini-3.6-flash'], providerProfile: profile })
    const before = structuredClone(profile)
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).resolves.toEqual({ changed: false })
    expect(profile).toEqual(before)
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('does not change canonical settings when account entitlement becomes empty', async () => {
    const availableModelIds = ['gpt-6-astra', 'gemini-3.6-flash']
    const profile = { models: [{ id: 'user-model', userField: 'keep' }], headers: { 'X-Custom': 'preserved' } }
    const harness = runtime({ configured: true, availableModelIds, providerProfile: profile })
    await inspectGitHubCopilotProviderProfile(harness.ctx)
    const before = structuredClone(harness.settingsDocument)
    availableModelIds.splice(0)
    harness.mutate.mockClear()
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).resolves.toEqual({ changed: false })
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.settingsDocument).toEqual(before)
  })

  it('does not add or remove canonical models based on a conflicting local GPT-6 entry', async () => {
    catalogDrift.wrongGpt6Api = true
    const profile = { models: [{ id: 'claude-sonnet-4.5' }], compat: { supportsStrictMode: false } }
    const harness = runtime({ configured: true, providerProfile: profile, availableModelIds: ['gpt-6-astra', 'gemini-3.6-flash'] })
    await expect(harness.controller.reconcile()).resolves.toMatchObject({ route: { state: 'ready' } })
    expect(profile.models).toEqual([{ id: 'claude-sonnet-4.5' }])
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('restores the owned canonical override without creating another ownership cycle', async () => {
    const harness = runtime({ configured: true,
      availableModelIds: ['gpt-6-astra', 'gpt-5.4', 'gemini-3.6-flash'],
      providerProfile: activeTemporaryGpt6Profile(),
    })
    harness.settingsDocument['github-copilot'] = { temporaryRouteBackup: activeTemporaryRouteBackup() }
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).resolves.toMatchObject({
      changed: true,
    })
    const providers = (harness.settingsDocument['llm-pi-ai'] as { providers: Record<string, Record<string, unknown>> }).providers
    expect(providers['github-copilot']?.api).toBeUndefined()
    expect(providers['github-copilot']).toMatchObject({ customField: 'preserved', headers: { 'X-Custom': 'preserved' } })
    expect(harness.settingsDocument['github-copilot']).toEqual({})
    expect(providers['github-copilot']?.models).toEqual([
      { id: 'gpt-5.4', api: 'openai-responses' },
    ])
    harness.mutate.mockClear()
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).resolves.toMatchObject({ changed: false })
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('does not install global protocols or headers for new account models', async () => {
    const harness = runtime({ configured: true, availableModelIds: ['future-model-a', 'future-model-b'],
      providerProfile: { headers: { 'X-Custom': 'preserved' } } })
    const view = await harness.controller.reconcile()
    expect(view).toMatchObject({ phase: 'signed-in', route: { state: 'ready' } })
    expect(view).not.toHaveProperty('catalog')
    expect(harness.mutate).toHaveBeenCalledExactlyOnceWith('llm-pi-ai', [{
      op: 'set', path: ['providers', 'github-copilot', 'compat', 'supportsStrictMode'], value: false,
    }], 0)
    expect(harness.settingsDocument['llm-pi-ai']).toMatchObject({ providers: { 'github-copilot': {
      headers: { 'X-Custom': 'preserved' }, compat: { supportsStrictMode: false },
    } } })
    expect(harness.settingsDocument['github-copilot']).toEqual({})
  })

  it('refuses a legacy prepared activation without replaying its route write', async () => {
    const marker = activeTemporaryRouteBackup()
    const journal = JSON.parse(marker)
    const harness = runtime({ configured: true, availableModelIds: ['gpt-6-astra', 'gpt-5.4'],
      providerProfile: { ...journal.preimage, headers: { 'X-Custom': 'preserved' } },
    })
    harness.settingsDocument['github-copilot'] = { temporaryRouteBackup: marker }
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).rejects.toThrow(/TEMPORARY_ROUTE_OWNERSHIP_CONFLICT/)
    await expect(harness.controller.status()).resolves.toMatchObject({ route: { state: 'conflict' } })
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.settingsDocument['github-copilot']).toEqual({ temporaryRouteBackup: marker })
    expect(harness.settingsDocument['llm-pi-ai']).toMatchObject({ providers: { 'github-copilot': { headers: { 'X-Custom': 'preserved' } } } })
  })

  it('retries backup cleanup after route restoration commits first', async () => {
    let failBackupCleanup = true
    const harness = runtime({
      configured: true,
      availableModelIds: ['gpt-5.4'],
      providerProfile: activeTemporaryGpt6Profile(),
      beforeMutate(namespace, operations) {
        if (namespace === 'github-copilot' && operations[0]?.op === 'unset' && failBackupCleanup) {
          failBackupCleanup = false
          throw new Error('backup cleanup failed')
        }
      },
    })
    harness.settingsDocument['github-copilot'] = {
      temporaryRouteBackup: activeTemporaryRouteBackup(),
    }

    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).rejects.toThrow('backup cleanup failed')
    expect(harness.settingsDocument['llm-pi-ai']).toMatchObject({
      providers: {
        'github-copilot': {
          models: [{ id: 'gpt-5.4', api: 'openai-responses' }],
        },
      },
    })
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).resolves.toMatchObject({ changed: true })
    expect(harness.settingsDocument['github-copilot']).toEqual({})
  })

  it('rejects malformed temporary route backup leaves before replay', async () => {
    const harness = runtime({
      configured: true,
      availableModelIds: ['gpt-5.4'],
      providerProfile: activeTemporaryGpt6Profile(),
    })
    harness.settingsDocument['github-copilot'] = {
      temporaryRouteBackup: JSON.stringify({
        version: 2, sourceRevision: 0, sourceEpoch: ROUTE_OWNERSHIP_EPOCH, providerExisted: true, phase: 'overlay',
        preimage: { headers: { Authorization: 'must-not-replay' } },
        postimage: {}, ownedHeaders: {},
      }),
    }

    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).rejects.toThrow(
      /TEMPORARY_ROUTE_INVALID_BACKUP/,
    )
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('refuses to overwrite a conflicting user-configured route protocol for GPT-6', async () => {
    const harness = runtime({
      configured: true,
      availableModelIds: ['gpt-6-astra'],
      providerProfile: {
        compat: { supportsStrictMode: false },
        api: 'anthropic-messages',
        models: [{ id: 'claude-sonnet-4.5', api: 'anthropic-messages' }],
      },
    })

    const before = structuredClone(harness.settingsDocument)
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).resolves.toMatchObject({ changed: false })
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.settingsDocument).toEqual(before)
  })

  it('refuses to overwrite a conflicting user-configured Copilot header', async () => {
    const harness = runtime({
      configured: true,
      availableModelIds: ['gpt-6-astra'],
      providerProfile: {
        compat: { supportsStrictMode: false },
        headers: { 'user-agent': 'my-client' },
      },
    })

    const before = structuredClone(harness.settingsDocument)
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).resolves.toMatchObject({ changed: false })
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.settingsDocument).toEqual(before)
  })

  it('does not claim ownership of an existing matching route protocol', async () => {
    const harness = runtime({
      configured: true,
      availableModelIds: ['gpt-6-astra'],
      providerProfile: {
        compat: { supportsStrictMode: false },
        api: 'openai-responses',
        models: [{ id: 'gpt-5.4', api: 'openai-responses' }],
      },
    })

    const before = structuredClone(harness.settingsDocument)
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).resolves.toMatchObject({ changed: false })
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(harness.settingsDocument).toEqual(before)
  })

  async function expectTemporaryRouteRemoved(availableModelIds: readonly string[]): Promise<void> {
    const harness = runtime({
      configured: true,
      availableModelIds,
      providerProfile: activeTemporaryGpt6Profile(),
    })
    harness.settingsDocument['github-copilot'] = {
      temporaryRouteBackup: activeTemporaryRouteBackup(),
    }

    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).resolves.toMatchObject({
      changed: true,
    })
    expect(harness.mutate).toHaveBeenCalledWith('llm-pi-ai', [{
      op: 'unset',
      path: ['providers', 'github-copilot', 'api'],
    }, {
      op: 'set',
      path: ['providers', 'github-copilot', 'models'],
      value: [{ id: 'gpt-5.4', api: 'openai-responses' }],
    }, ...['User-Agent', 'Editor-Version', 'Editor-Plugin-Version', 'Copilot-Integration-Id'].map(name => ({
      op: 'unset', path: ['providers', 'github-copilot', 'headers', name],
    }))], expect.any(Number))
    expect(harness.mutate).toHaveBeenCalledWith('github-copilot', [{
      op: 'unset',
      path: ['temporaryRouteBackup'],
    }], expect.any(Number))
    expect(harness.settingsDocument['llm-pi-ai']).toEqual({
      providers: {
        openai: { apiKeyEnv: 'OPENAI_API_KEY' },
        'github-copilot': {
          customField: 'preserved',
          compat: { supportsStrictMode: false },
          headers: { 'X-Custom': 'preserved' },
          models: [{ id: 'gpt-5.4', api: 'openai-responses' }],
        },
      },
    })
  }

  it('restores the original route after an empty account model list', async () => {
    await expectTemporaryRouteRemoved([])
  })

  it('restores the original route after an unknown-only account model list', async () => {
    await expectTemporaryRouteRemoved(['future-unknown-model'])
  })

  it('reports managed discovery rejections without claiming the Core catalog is outdated', async () => {
    const harness = runtime({ configured: true, availableModelIds: ['unseen-model'],
      providerProfile: { compat: { supportsStrictMode: false }, models: [{ id: 'core-model' }] } })
    harness.services.set('githubCopilotPreview', { getView: () => ({ state: 'ready', models: [],
      rejected: [{ id: 'unseen-model', code: 'UNSUPPORTED_ENDPOINTS' }] }) })
    const view = await harness.controller.start()
    expect(view).toMatchObject({ phase: 'signed-in', accountModels: { rejected: [{ id: 'unseen-model', code: 'UNSUPPORTED_ENDPOINTS' }] } })
    expect(view).not.toHaveProperty('catalog')
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('does not derive canonical readiness from local model availability', async () => {
    const harness = runtime({ configured: true, availableModelIds: ['not-in-installed-catalog'],
      providerProfile: { compat: { supportsStrictMode: false }, models: [{ id: 'claude-sonnet-4.5' }] } })
    const before = structuredClone(harness.settingsDocument)
    await expect(inspectGitHubCopilotProviderProfile(harness.ctx)).resolves.toEqual({ changed: false })
    const view = await harness.controller.status()
    expect(view).toMatchObject({ phase: 'signed-in', route: { state: 'ready' } })
    expect(view).not.toHaveProperty('catalog')
    expect(harness.settingsDocument).toEqual(before)
    expect(harness.mutate).not.toHaveBeenCalled()
  })

  it('never changes the user default selection while restoring canonical configuration', async () => {
    const harness = runtime({ configured: true, providerProfile: activeTemporaryGpt6Profile() })
    harness.settingsDocument['github-copilot'] = { temporaryRouteBackup: activeTemporaryRouteBackup() }
    const selection = { provider: 'user-selected-provider', model: 'user-selected-model' }
    harness.settingsDocument['agent-default-model'] = selection
    await inspectGitHubCopilotProviderProfile(harness.ctx)
    expect(harness.settingsDocument['agent-default-model']).toBe(selection)
    expect(selection).toEqual({ provider: 'user-selected-provider', model: 'user-selected-model' })
    expect(harness.mutate.mock.calls.every(([namespace]) => namespace === 'llm-pi-ai' || namespace === 'github-copilot')).toBe(true)
  })

  it('signs out by deleting only the llm-pi-ai Copilot record and keeps the route profile', async () => {
    const harness = runtime({ configured: true })
    const section = harness.settingsDocument['llm-pi-ai'] as { providers: Record<string, unknown> }
    section.providers['github-copilot'] = {}

    await expect(harness.controller.signOut()).resolves.toMatchObject({ phase: 'signed-out' })
    expect(harness.deleteRecord).toHaveBeenCalledWith(GITHUB_COPILOT_CREDENTIAL_KEY)
    expect(harness.mutate).not.toHaveBeenCalled()
    expect(section.providers['github-copilot']).toEqual({})
  })

  it('fails loudly when DSH did not register the expected authorization flow', async () => {
    const harness = runtime({ withFlow: false })
    await expect(harness.controller.start()).rejects.toThrow(
      /did not register the GitHub Copilot authorization flow/,
    )
  })
})
