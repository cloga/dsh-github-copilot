import { Context } from '@deepseek-ai/cordis'
import * as Gateway from '@deepseek-ai/dsh-api-gateway/client'
import { TypertGatewayService } from '@deepseek-ai/dsh-api-gateway'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import * as HostConnection from '@deepseek-ai/dsh-client-connection'
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials'
import { describe, expect, it, vi } from 'vitest'
import AccountsController from '../../src/copilot-accounts-host.ts'
import contribution from '../../src/copilot-accounts-remote.ts'
import { fixtureFetchHandler } from './gateway-peer.ts'

describe('account Remote public gateway binding', () => {
  it.each(['source', 'strict'] as const)('uses the actual Client and %s Host gateway without credential projection', async mode => {
    const host = new Context(), client = new Context()
    try {
      const registry = new TypertRegistry(host)
      if (mode === 'strict') registry.register({ package: contribution.package, face: 'host', schemas: [],
        model: { services: [], events: [], objects: [] }, invocations: contribution.descriptors })
      host.provide('settings', {
        describe: () => [{ ns: 'github-copilot', revision: 4, value: {} }],
        mutate: vi.fn(async () => { throw new Error('Unexpected fixture mutation') }),
      })
      let browserRecord: CredentialRecord | undefined
      const read = vi.fn(async (key: string) => {
        if (key === 'llm-pi-ai/github-copilot') return undefined
        expect(key).toBe('client-connection/browser-session')
        return browserRecord
      })
      host.provide('credentials', { listRecords: async () => [], readRecord: read, deleteRecord: vi.fn(),
        modifyRecord: async (key: string, mutate: (record: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>) => {
          expect(key).toBe('client-connection/browser-session')
          browserRecord = await mutate(browserRecord)
          return browserRecord
        },
      })
      await host.plugin(HostConnection, {})
      await vi.waitFor(() => expect(host.get('connection')).toBeDefined())
      const connection = host.get('connection')
      if (!connection) throw new Error('Fixture Connection failed to register')
      const gateway = new TypertGatewayService(host, { websocketHeartbeatIntervalMs: 30000 })
      const handler = fixtureFetchHandler(host, connection)
      let sequence = 0
      const rpc = vi.fn(async (_path: string, method: string, payload: unknown) => {
        const response = await handler.fetch(new Request(`http://fixture.invalid/api/${method}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: `account-${++sequence}`, method, payload }),
        }))
        expect(response.status).toBe(200)
        return (await response.json()).result
      })
      client.provide('typert', { remotes: { register: () => () => {} }, contexts: { getClient: () => undefined } })
      client.provide('connection', { rpc: { call: rpc, open: vi.fn() },
        registerGenerationSource: () => () => {}, start: () => ({ stop: () => {} }),
        generation: { getSnapshot: () => undefined } })
      Gateway.apply(client)
      await client.remote.$mount(contribution)
      let accountsController: AccountsController | undefined
      await host.plugin({ apply(ctx) { accountsController = new AccountsController(ctx) } })
      await expect(client.remote.githubCopilotAccounts.get()).resolves.toMatchObject({
        ok: true, value: { state: 'error', activeAccountId: 'canonical', revision: 4,
          diagnostic: 'COPILOT_ACCOUNTS_EVIDENCE_INCOMPLETE',
          accounts: [{ id: 'canonical', configured: false, identityState: 'unknown' }] },
      })
      const originalGet = accountsController!.host.get.bind(accountsController!.host)
      accountsController!.host.get = async () => ({
        state: 'error', activeAccountId: 'canonical', revision: 4, writable: true, switchable: false,
        accounts: [{ id: 'canonical', configured: false, identityState: 'unknown' }],
        operation: 'verifying', notices: [], diagnostic: 'COPILOT_ACCOUNTS_BUSY',
      })
      await expect(client.remote.githubCopilotAccounts.get()).resolves.toMatchObject({
        ok: true, value: { operation: 'verifying', diagnostic: 'COPILOT_ACCOUNTS_BUSY', notices: [] },
      })
      accountsController!.host.get = originalGet
      await expect(client.remote.githubCopilotAccounts.ensureIdentity()).resolves.toMatchObject({
        ok: true, value: { state: 'error', activeAccountId: 'canonical',
          diagnostic: 'COPILOT_ACCOUNTS_SELECTED_MISSING' },
      })
      await expect(client.remote.githubCopilotAccounts.switchAccount('canonical', 3)).resolves.toMatchObject({
        ok: true, value: { diagnostic: 'COPILOT_ACCOUNTS_CONFLICT' },
      })
      expect(read.mock.calls.every(([key]) => key === 'client-connection/browser-session'
        || key === 'llm-pi-ai/github-copilot')).toBe(true)
      await expect(client.remote.githubCopilotAccounts.reauthorize('11111111-1111-4111-8111-111111111111', 3))
        .resolves.toMatchObject({ ok: true, value: { diagnostic: 'COPILOT_ACCOUNTS_CONFLICT' } })
      await expect(client.remote.githubCopilotAccounts.reauthorizeForEnvironment(
        '11111111-1111-4111-8111-111111111111', 3, 'tenant.ghe.com'))
        .resolves.toMatchObject({ ok: true, value: { diagnostic: 'COPILOT_ACCOUNTS_CONFLICT' } })
      await expect(client.remote.githubCopilotAccounts.addForEnvironment('tenant.ghe.com'))
        .resolves.toMatchObject({ ok: true, value: { diagnostic: 'COPILOT_ACCOUNTS_AUTH_UNAVAILABLE' } })
      await expect(client.remote.githubCopilotAccounts.addForEnvironment('server.example.com')).resolves.toMatchObject(
        mode === 'strict' ? { ok: false, error: { code: 'gateway/input-invalid' } }
          : { ok: true, value: { diagnostic: 'COPILOT_ACCOUNTS_ENTERPRISE_UNSUPPORTED' } })
      await expect(client.remote.githubCopilotAccounts.removeAccount('arbitrary/key', 4)).resolves.toMatchObject(
        mode === 'strict' ? { ok: false, error: { code: 'gateway/input-invalid' } }
          : { ok: true, value: { diagnostic: 'COPILOT_ACCOUNTS_SELECTOR_INVALID' } })
      if (mode === 'strict') {
        await expect(gateway.invoke({ namespace: 'githubCopilotAccounts', method: 'switchAccount',
          args: { accountId: 'canonical', expectedRevision: -1 } })).rejects.toThrow()
      }
    } finally { await client.fiber.dispose(); await host.fiber.dispose() }
  })
})
