import { Context, Service } from '@deepseek-ai/cordis'
import type { Credential } from '@earendil-works/pi-ai'
import vm from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createGitHubCopilotCredentialStore,
  createGitHubCopilotTokenResolver,
  certifyCopilotNativeRefresh,
  observeCopilotNativeRefresh,
} from '../src/copilot-auth.ts'
import { GITHUB_COPILOT_CREDENTIAL_KEY } from '../src/authorization-controller.ts'
import { GITHUB_COPILOT_PREVIEW_PROVIDER_ID } from '../src/copilot-identity.ts'
import { applyRequestAuth } from '../src/copilot-request.ts'
import type { CredentialChangeReason } from '../src/copilot-auth.ts'

interface GrantRecord {
  kind: 'grant'
  payload: Record<string, unknown>
}

function strictJsonRoundTrip<T>(value: T): T {
  const inspect = (candidate: unknown): void => {
    if (
      candidate === null
      || typeof candidate === 'string'
      || typeof candidate === 'boolean'
      || (typeof candidate === 'number' && Number.isFinite(candidate))
    ) return
    if (Array.isArray(candidate)) {
      for (const entry of candidate) inspect(entry)
      return
    }
    if (
      typeof candidate !== 'object'
      || Object.getPrototypeOf(candidate) !== Object.prototype
    ) {
      throw new Error('strict JSON credential store rejected a non-JSON value')
    }
    for (const entry of Object.values(candidate)) inspect(entry)
  }
  inspect(value)
  return JSON.parse(JSON.stringify(value)) as T
}

function runtime(record: GrantRecord | undefined, onCredentialChanged?: () => Promise<void>, mountedProtocol?: unknown): {
  readonly resolve: ReturnType<typeof createGitHubCopilotTokenResolver>
  readonly store: ReturnType<typeof createGitHubCopilotCredentialStore>
  readonly modifyRecord: ReturnType<typeof vi.fn>
  current(): GrantRecord | undefined
} {
  let current = record
  const modifyRecord = vi.fn(async (
    key: string,
    mutate: (value: GrantRecord | undefined) => Promise<GrantRecord | undefined>,
  ) => {
    expect(key).toBe(GITHUB_COPILOT_CREDENTIAL_KEY)
    const next = await mutate(current)
    if (next !== undefined) current = strictJsonRoundTrip(next)
    return current
  })
  const credentials = {
    readRecord: vi.fn(async () => current),
    listRecords: vi.fn(async () => current === undefined ? [] : [{
      key: GITHUB_COPILOT_CREDENTIAL_KEY,
      kind: current.kind,
    }]),
    modifyRecord,
    deleteRecord: vi.fn(async () => { current = undefined }),
  }
  const ctx = new Context()
  ctx.get = ((name: string) => name === 'credentials' ? credentials
    : name === 'llmPiAiModelProtocol' ? mountedProtocol : undefined) as typeof ctx.get
  return {
    resolve: createGitHubCopilotTokenResolver(ctx, onCredentialChanged),
    store: createGitHubCopilotCredentialStore(ctx),
    modifyRecord,
    current: () => current,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('GitHub Copilot credential adapter', () => {
  it.each(['commit', 'missing', 'duplicate', 'changed', 'failed', 'delayed'] as const)(
    'qualifies only a single exact serialized native refresh notification (%s)', async mode => {
      const ctx = new Context()
      const key = GITHUB_COPILOT_CREDENTIAL_KEY
      const next: Credential = { type: 'oauth', refresh: 'synthetic', access: 'rotated', expires: Date.now() + 60_000 }
      let result: Promise<boolean> | undefined
      let duplicate: Promise<boolean> | undefined
      const evidence: { phase: string; reason: CredentialChangeReason }[] = []
      const diagnostic = (phase: string, reason: CredentialChangeReason) => { evidence.push({ phase, reason }) }
      const observer = ctx.extend()
      const isolated = new Context()
      class SyntheticCredentials extends Service {
        constructor(context: Context) { super(context, 'credentials') }
        async readRecord() { return undefined }
        async listRecords() { return [] }
        async deleteRecord() { return undefined }
        async modifyRecord(_key: string, mutate: (value: GrantRecord | undefined) => Promise<GrantRecord | undefined>) {
          const record = await mutate(undefined)
          expect(observeCopilotNativeRefresh(isolated, key)).toBeUndefined()
          expect(observeCopilotNativeRefresh(observer, 'unrelated')).toBeUndefined()
          if (mode !== 'missing' && mode !== 'delayed') result = observeCopilotNativeRefresh(observer, key, diagnostic)
          if (mode === 'duplicate') duplicate = observeCopilotNativeRefresh(observer, key, diagnostic)
          if (mode === 'failed') throw new Error('Synthetic write failure')
          return mode === 'changed' ? { kind: 'grant', payload: { ...next, access: 'external' } } : record
        }
      }
      new SyntheticCredentials(ctx)
      new SyntheticCredentials(isolated)
      expect(ctx.get('credentials')).not.toBe(observer.get('credentials'))
      expect(observeCopilotNativeRefresh(ctx, key)).toBeUndefined()
      await certifyCopilotNativeRefresh(next, next, async grant => ({
        apiKey: grant.access, baseUrl: 'https://api.individual.githubcopilot.com',
      }))
      const operation = createGitHubCopilotCredentialStore(ctx).modify('github-copilot', async () => next)
      if (mode === 'failed') await expect(operation).rejects.toThrow('Synthetic write failure')
      else await operation
      if (mode !== 'missing' && mode !== 'delayed') expect(result).toBeDefined()
      if (result) expect(await result).toBe(mode === 'commit')
      if (result) expect(evidence).toContainEqual({ phase: 'commit', reason:
        mode === 'commit' ? 'qualified' : mode === 'duplicate' ? 'duplicate-notification'
          : mode === 'changed' ? 'commit-mismatch' : 'write-failed' })
      expect(duplicate).toBeUndefined()
      expect(observeCopilotNativeRefresh(ctx, key)).toBeUndefined()
      expect(observeCopilotNativeRefresh(ctx, 'unrelated')).toBeUndefined()
    },
  )
  it('allows distinct plugin listeners to observe one certified refresh while still rejecting duplicate notifications per listener', async () => {
    const ctx = new Context()
    const key = GITHUB_COPILOT_CREDENTIAL_KEY
    const next: Credential = { type: 'oauth', refresh: 'synthetic', access: 'rotated', expires: Date.now() + 60_000 }
    const listenerA = Symbol('listener-a')
    const listenerB = Symbol('listener-b')
    let observedA: Promise<boolean> | undefined
    let observedB: Promise<boolean> | undefined
    let duplicateA: Promise<boolean> | undefined
    const service = {
      readRecord: async () => undefined, listRecords: async () => [], deleteRecord: async () => undefined,
      modifyRecord: async (_key: string, mutate: (value: undefined) => Promise<unknown>) => {
        const record = await mutate(undefined)
        observedA = observeCopilotNativeRefresh(ctx, key, undefined, listenerA)
        observedB = observeCopilotNativeRefresh(ctx, key, undefined, listenerB)
        return record
      },
    }
    ctx.get = ((name: string) => name === 'credentials' ? service : undefined) as typeof ctx.get
    await certifyCopilotNativeRefresh(next, next, async grant => ({
      apiKey: grant.access, baseUrl: 'https://api.individual.githubcopilot.com',
    }))
    await createGitHubCopilotCredentialStore(ctx).modify('github-copilot', async () => next)
    expect(await observedA).toBe(true)
    expect(await observedB).toBe(true)

    // Duplicate notification to the same listener still invalidates the write.
    const dupService = {
      ...service,
      modifyRecord: async (_key: string, mutate: (value: undefined) => Promise<unknown>) => {
        const record = await mutate(undefined)
        observedA = observeCopilotNativeRefresh(ctx, key, undefined, listenerA)
        duplicateA = observeCopilotNativeRefresh(ctx, key, undefined, listenerA)
        observedB = observeCopilotNativeRefresh(ctx, key, undefined, listenerB)
        return record
      },
    }
    ctx.get = ((name: string) => name === 'credentials' ? dupService : undefined) as typeof ctx.get
    await certifyCopilotNativeRefresh(next, next, async grant => ({
      apiKey: grant.access, baseUrl: 'https://api.individual.githubcopilot.com',
    }))
    await createGitHubCopilotCredentialStore(ctx).modify('github-copilot', async () => next)
    expect(await observedA).toBe(false)
    expect(duplicateA).toBeUndefined()
    expect(observedB).toBeUndefined()
  })
  it.each(['account-changed', 'endpoint-changed', 'entitlements-changed', 'expired', 'auth-mismatch'] as const)(
    'reports only the fixed qualification reason without preserving rejected refreshes (%s)', async reason => {
      const ctx = new Context(), key = GITHUB_COPILOT_CREDENTIAL_KEY
      const previous = { type: 'oauth' as const, refresh: 'synthetic', access: 'old', expires: Date.now() + 60_000 }
      const next = { ...previous, access: 'new',
        ...(reason === 'account-changed' ? { refresh: 'synthetic-other' } : {}),
        ...(reason === 'endpoint-changed' ? { enterpriseUrl: 'https://synthetic.ghe.com' } : {}),
        ...(reason === 'entitlements-changed' ? { availableModelIds: ['fixture'] } : {}),
        ...(reason === 'expired' ? { expires: 1 } : {}) }
      const diagnostic = vi.fn()
      const service = {
        readRecord: async () => undefined, listRecords: async () => [], deleteRecord: async () => undefined,
        modifyRecord: async (_key: string, mutate: (value: undefined) => Promise<unknown>) => {
          const record = await mutate(undefined)
          expect(observeCopilotNativeRefresh(ctx, key, diagnostic)).toBeUndefined()
          return record
        },
      }
      ctx.get = ((name: string) => name === 'credentials' ? service : undefined) as typeof ctx.get
      await certifyCopilotNativeRefresh(previous, next, async grant => ({
        apiKey: reason === 'auth-mismatch' ? 'synthetic-mismatch' : grant.access,
        baseUrl: 'https://api.individual.githubcopilot.com',
      }))
      await createGitHubCopilotCredentialStore(ctx).modify('github-copilot', async () => next)
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith('notification', reason)
    },
  )

  it('does not qualify an ordinary store write or notifications during its async mutation', async () => {
    const ctx = new Context()
    const key = GITHUB_COPILOT_CREDENTIAL_KEY
    const service = {
      readRecord: async () => undefined, listRecords: async () => [], deleteRecord: async () => undefined,
      modifyRecord: async (_key: string, mutate: (value: undefined) => Promise<unknown>) => {
        const operation = mutate(undefined)
        expect(observeCopilotNativeRefresh(ctx, key)).toBeUndefined()
        const result = await operation
        expect(observeCopilotNativeRefresh(ctx, key)).toBeUndefined()
        return result
      },
    }
    ctx.get = ((name: string) => name === 'credentials' ? service : undefined) as typeof ctx.get
    await createGitHubCopilotCredentialStore(ctx).modify('github-copilot', async () => ({
      type: 'oauth', refresh: 'synthetic', access: 'unchanged', expires: Date.now() + 60_000,
    }))
  })

  it('does not overwrite request-owned headers with local model metadata', async () => {
    const headers = { 'User-Agent': 'Request-Agent', 'Editor-Version': 'Request-Editor' }
    const harness = runtime({ kind: 'grant', payload: {
      type: 'oauth', refresh: 'synthetic-refresh', access: 'synthetic-access',
      expires: Date.now() + 86_400_000, availableModelIds: ['gpt-6.2-sol'],
    } })
    const fetchMock = vi.fn(async () => { throw new Error('no network in header projection test') })
    vi.stubGlobal('fetch', fetchMock)
    const auth = await harness.resolve('gpt-6.2-sol')
    expect(auth).toBeDefined()
    const request = applyRequestAuth({ protocol: 'openai-responses', model: 'gpt-6.2-sol',
      baseURL: 'https://api.individual.githubcopilot.com', headers, apiKeyEnv: GITHUB_COPILOT_CREDENTIAL_KEY, apiVersion: '2023-06-01' }, auth!)
    expect(request.headers).toEqual(headers)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('does not use an unshipped Core service to authorize arbitrary unknown model IDs', async () => {
    const getCatalogModels = vi.fn(() => [{ id: 'core-only-model', api: 'openai-responses' }])
    const core = { perModelApi: true, precedence: 'model-route-catalog', preservesCatalogProvider: true, getCatalogModels }
    const harness = runtime({ kind: 'grant', payload: {
      type: 'oauth', refresh: 'synthetic-refresh', access: 'synthetic-access',
      expires: Date.now() + 86_400_000, availableModelIds: ['core-only-model'],
    } }, undefined, core)
    const fetchMock = vi.fn(async () => { throw new Error('no network in model ownership test') })
    vi.stubGlobal('fetch', fetchMock)
    await expect(harness.resolve('core-only-model')).rejects.toThrow(/catalog has no GitHub Copilot model/)
    expect(getCatalogModels).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects logical provider mismatches before touching shared credential storage', async () => {
    const ctx = new Context()
    const get = vi.fn(() => { throw new Error('credential storage must not be reached') })
    ctx.get = get as typeof ctx.get
    const store = createGitHubCopilotCredentialStore(ctx, GITHUB_COPILOT_PREVIEW_PROVIDER_ID)
    await expect(store.read('github-copilot')).rejects.toThrow('COPILOT_CREDENTIAL_PROVIDER_MISMATCH')
    await expect(store.modify('github-copilot', async () => undefined)).rejects.toThrow('COPILOT_CREDENTIAL_PROVIDER_MISMATCH')
    await expect(store.delete('other-provider')).rejects.toThrow('COPILOT_CREDENTIAL_PROVIDER_MISMATCH')
    expect(get).not.toHaveBeenCalled()
  })

  it('preserves the canonical grant when a serialized modification declines to change it', async () => {
    const record: GrantRecord = { kind: 'grant', payload: {
      type: 'oauth', refresh: 'synthetic-refresh', access: 'synthetic-access',
      expires: Date.now() + 86_400_000, availableModelIds: ['gpt-6.2-sol'],
    } }
    const harness = runtime(record)
    await expect(harness.store.modify('github-copilot', async () => undefined)).resolves.toMatchObject({ access: 'synthetic-access' })
    expect(harness.current()).toBe(record)
    await harness.store.delete('github-copilot')
    expect(harness.current()).toBeUndefined()
  })

  it('normalizes cross-module OAuth grants for a strict JSON credential store', async () => {
    const credential = vm.runInNewContext(`(() => {
      const value = Object.create(null)
      Object.assign(value, {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: 'opaque-copilot-token',
        expires: 123456789,
        enterpriseUrl: undefined,
        availableModelIds: ['gpt-6.2-sol', 'gpt-5-mini', 'gpt-6.2-sol'],
        availableClassifierModelIds: ['gpt-6-luna-decisions', 'gpt-6-luna-decisions'],
        bigintExtension: 1n,
        functionExtension() {},
        symbolExtension: Symbol('extension'),
        classExtension: new (class Extension {})(),
      })
      Object.defineProperty(value, 'unreadExtension', {
        enumerable: true,
        get() {
          throw new Error('unrelated extension was read')
        },
      })
      return value
    })()`) as Credential
    const harness = runtime(undefined)

    await expect(harness.store.modify('github-copilot', async () => credential)).resolves.toEqual({
      type: 'oauth',
      refresh: 'github-device-grant',
      access: 'opaque-copilot-token',
      expires: 123456789,
      availableModelIds: ['gpt-6.2-sol', 'gpt-5-mini'],
      availableClassifierModelIds: ['gpt-6-luna-decisions'],
    })
    expect(harness.current()).toEqual({
      kind: 'grant',
      payload: {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: 'opaque-copilot-token',
        expires: 123456789,
        availableModelIds: ['gpt-6.2-sol', 'gpt-5-mini'],
        availableClassifierModelIds: ['gpt-6-luna-decisions'],
      },
    })
    expect(Object.getPrototypeOf(harness.current()?.payload)).toBe(Object.prototype)
  })

  it('rejects malformed required OAuth fields without exposing their values', async () => {
    const cases = [
      {
        credential: { type: 'api-key', refresh: 'refresh', access: 'access', expires: 1 },
        field: 'type',
      },
      {
        credential: { type: 'oauth', refresh: '   ', access: 'access', expires: 1 },
        field: 'refresh',
      },
      {
        credential: { type: 'oauth', refresh: 'refresh', access: 123n, expires: 1 },
        field: 'access',
      },
      {
        credential: { type: 'oauth', refresh: 'refresh', access: 'access' },
        field: 'expires',
      },
    ] as const

    for (const { credential, field } of cases) {
      const harness = runtime(undefined)
      const secret = 'must-not-appear'
      const malformed = { ...credential, unsupportedSecret: secret } as unknown as Credential
      let failure: Error | undefined
      try {
        await harness.store.modify('github-copilot', async () => malformed)
      } catch (error) {
        failure = error as Error
      }
      expect(failure?.message).toContain(field)
      expect(failure?.message).not.toContain(secret)
      expect(harness.current()).toBeUndefined()
    }
  })

  it('rejects nonfinite OAuth expiry timestamps', async () => {
    for (const expires of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const harness = runtime(undefined)
      await expect(harness.store.modify('github-copilot', async () => ({
        type: 'oauth',
        refresh: 'refresh',
        access: 'access',
        expires,
      }))).rejects.toThrow(/expires.*finite number/)
    }
  })

  it('rejects invalid OAuth model id collections', async () => {
    for (const availableModelIds of [
      'gpt-6.2-sol',
      ['gpt-6.2-sol', ''],
      ['gpt-6.2-sol', '   '],
      ['gpt-6.2-sol', 42],
    ]) {
      const harness = runtime(undefined)
      await expect(harness.store.modify('github-copilot', async () => ({
        type: 'oauth',
        refresh: 'refresh',
        access: 'access',
        expires: 1,
        availableModelIds,
      } as Credential))).rejects.toThrow(/availableModelIds.*array of non-empty strings/)
    }
    for (const availableClassifierModelIds of [
      'gpt-6.2-sol',
      ['gpt-6.2-sol', ''],
      ['gpt-6.2-sol', '   '],
      ['gpt-6.2-sol', 42],
    ]) {
      const harness = runtime(undefined)
      await expect(harness.store.modify('github-copilot', async () => ({
        type: 'oauth',
        refresh: 'refresh',
        access: 'access',
        expires: 1,
        availableClassifierModelIds,
      } as Credential))).rejects.toThrow(/availableClassifierModelIds.*array of non-empty strings/)
    }
  })

  it('requires a non-empty enterprise URL when the OAuth field is present', async () => {
    const harness = runtime(undefined)
    await expect(harness.store.modify('github-copilot', async () => ({
      type: 'oauth',
      refresh: 'refresh',
      access: 'access',
      expires: 1,
      enterpriseUrl: '',
    }))).rejects.toThrow(/enterpriseUrl.*non-empty string/)
  })

  it('refreshes the llm-pi-ai grant in-place and returns the Copilot API token', async () => {
    const freshToken = 'tid=test;exp=9999999999;proxy-ep=proxy.individual.githubcopilot.com;'
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url === 'https://api.github.com/copilot_internal/v2/token') {
        return new Response(JSON.stringify({
          token: freshToken,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        }), { status: 200 })
      }
      if (url === 'https://api.individual.githubcopilot.com/models') {
        return new Response(JSON.stringify({
          data: [{
            id: 'gpt-6.2-sol',
            model_picker_enabled: true,
            policy: { state: 'enabled' },
            capabilities: { supports: { tool_calls: true } },
          }],
        }), { status: 200 })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const harness = runtime({
      kind: 'grant',
      payload: {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: 'expired-copilot-token',
        expires: 0,
      },
    })

    await expect(harness.resolve('gpt-6.2-sol')).resolves.toMatchObject({
      apiKey: freshToken,
      baseURL: 'https://api.individual.githubcopilot.com',
    })
    expect(harness.modifyRecord).toHaveBeenCalledTimes(1)
    expect(harness.current()).toMatchObject({
      kind: 'grant',
      payload: {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: freshToken,
        availableModelIds: ['gpt-6.2-sol'],
      },
    })
  })

  it('rejects models excluded by the signed-in account model list', async () => {
    const harness = runtime({
      kind: 'grant',
      payload: {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: 'current-copilot-token',
        expires: Date.now() + 86_400_000,
        availableModelIds: ['gpt-5-mini'],
      },
    })

    await expect(harness.resolve('gpt-6.2-sol')).rejects.toThrow(/not available for the signed-in Copilot account/)
  })

  it('reconciles the provider profile after every successful auth resolution', async () => {
    const onCredentialChanged = vi.fn(async () => undefined)
    const freshToken = 'tid=test;exp=9999999999;proxy-ep=proxy.individual.githubcopilot.com;'
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url === 'https://api.github.com/copilot_internal/v2/token') {
        return new Response(JSON.stringify({
          token: freshToken,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        }), { status: 200 })
      }
      if (url === 'https://api.individual.githubcopilot.com/models') {
        return new Response(JSON.stringify({
          data: [{
            id: 'gpt-6.2-sol',
            model_picker_enabled: true,
            policy: { state: 'enabled' },
            capabilities: { supports: { tool_calls: true } },
          }],
        }), { status: 200 })
      }
      throw new Error(`unexpected request: ${url}`)
    }))
    const harness = runtime({
      kind: 'grant',
      payload: {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: 'expired-copilot-token',
        expires: 0,
        availableModelIds: ['gpt-5-mini'],
      },
    }, onCredentialChanged)

    await expect(harness.resolve('gpt-6.2-sol')).resolves.toMatchObject({ apiKey: freshToken })
    await expect(harness.resolve('gpt-6.2-sol')).resolves.toMatchObject({ apiKey: freshToken })
    expect(onCredentialChanged).toHaveBeenCalledTimes(2)
  })

  it('keeps auth usable and retries reconciliation after a transient failure', async () => {
    const onCredentialChanged = vi.fn()
      .mockRejectedValueOnce(new Error('settings unavailable'))
      .mockResolvedValue(undefined)
    const harness = runtime({
      kind: 'grant',
      payload: {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: 'tid=test;exp=9999999999;proxy-ep=proxy.individual.githubcopilot.com;',
        expires: Date.now() + 86_400_000,
        availableModelIds: ['gpt-6.2-sol'],
      },
    }, onCredentialChanged)

    await expect(harness.resolve('gpt-6.2-sol')).resolves.toMatchObject({
      baseURL: 'https://api.individual.githubcopilot.com',
    })
    await expect(harness.resolve('gpt-6.2-sol')).resolves.toMatchObject({
      baseURL: 'https://api.individual.githubcopilot.com',
    })
    expect(onCredentialChanged).toHaveBeenCalledTimes(2)
  })

  it('rechecks model availability after refreshing the credential', async () => {
    const freshToken = 'tid=test;exp=9999999999;proxy-ep=proxy.business.githubcopilot.com;'
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url === 'https://api.github.com/copilot_internal/v2/token') {
        return new Response(JSON.stringify({
          token: freshToken,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        }), { status: 200 })
      }
      if (url === 'https://api.business.githubcopilot.com/models') {
        return new Response(JSON.stringify({
          data: [{
            id: 'gpt-5-mini',
            model_picker_enabled: true,
            policy: { state: 'enabled' },
            capabilities: { supports: { tool_calls: true } },
          }],
        }), { status: 200 })
      }
      throw new Error(`unexpected request: ${url}`)
    }))
    const harness = runtime({
      kind: 'grant',
      payload: {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: 'expired-copilot-token',
        expires: 0,
        availableModelIds: ['gpt-6.2-sol'],
      },
    })

    await expect(harness.resolve('gpt-6.2-sol')).rejects.toThrow(/not available for the signed-in Copilot account/)
    expect(harness.current()).toMatchObject({
      payload: {
        access: freshToken,
        availableModelIds: ['gpt-5-mini'],
      },
    })
  })

  it('resolves temporary GPT-6 Astra auth only when the account exposes it', async () => {
    const harness = runtime({
      kind: 'grant',
      payload: {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: 'tid=test;exp=9999999999;proxy-ep=proxy.individual.githubcopilot.com;',
        expires: Date.now() + 86_400_000,
        availableModelIds: ['gpt-6-astra'],
      },
    })

    await expect(harness.resolve('gpt-6-astra')).resolves.toMatchObject({
      baseURL: 'https://api.individual.githubcopilot.com',
    })
  })

  it('rejects temporary GPT-6 Astra when the account does not expose it', async () => {
    const harness = runtime({
      kind: 'grant',
      payload: {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: 'tid=test;exp=9999999999;proxy-ep=proxy.individual.githubcopilot.com;',
        expires: Date.now() + 86_400_000,
        availableModelIds: ['gpt-6.2-sol'],
      },
    })

    await expect(harness.resolve('gpt-6-astra')).rejects.toThrow(
      /not available for the signed-in Copilot account/,
    )
  })

  it('accepts the credential-specific endpoint for a signed-in GitHub Enterprise domain', async () => {
    const harness = runtime({
      kind: 'grant',
      payload: {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: 'opaque-enterprise-token',
        expires: Date.now() + 86_400_000,
        enterpriseUrl: 'company.ghe.com',
        availableModelIds: ['gpt-6.2-sol'],
      },
    })

    await expect(harness.resolve('gpt-6.2-sol')).resolves.toMatchObject({
      baseURL: 'https://copilot-api.company.ghe.com',
    })
  })

  it('rejects a credential-derived endpoint outside GitHub Copilot boundaries', async () => {
    const harness = runtime({
      kind: 'grant',
      payload: {
        type: 'oauth',
        refresh: 'github-device-grant',
        access: 'tid=test;proxy-ep=proxy.evilgithubcopilot.com;',
        expires: Date.now() + 86_400_000,
        availableModelIds: ['gpt-6.2-sol'],
      },
    })

    await expect(harness.resolve('gpt-6.2-sol')).rejects.toThrow(/untrusted Copilot API base URL/)
  })

  it('fails loudly when the DSH credential record API is unavailable', async () => {
    const ctx = new Context()
    ctx.get = (() => undefined) as typeof ctx.get
    const resolve = createGitHubCopilotTokenResolver(ctx)

    await expect(resolve('gpt-6.2-sol')).rejects.toThrow(/credentials service is unavailable/)
  })
})
