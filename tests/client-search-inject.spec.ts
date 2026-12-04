// @vitest-environment jsdom
import { Context, Service } from '@deepseek-ai/cordis'
import { act, createElement } from 'react'
import type { ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { apply, CopilotPluginSettingsPage, HostedSearchSettingsCard, inject } from '../src/client.ts'

// Actual Cordis dependency tracing and the actual Client apply/render callback.
// The mounted test uses real React DOM and Cordis tracing; Remote transport and
// slot declarations are synthetic. No live Host, credentials or network searches.
class NamedService extends Service {
  constructor(ctx: Context, name: string) { super(ctx, name) }
}

const copilotNamespace = { ns: 'github-copilot', revision: 7, value: {
  enabled: true, probe: true, providers: ['github-copilot'], idleTimeoutMs: 300_000, followParentModel: false,
  searchRouting: { searchProvider: 'auto', defaultSearchProvider: 'none' },
}, schema: {}, applies: 'live' as const, secrets: [], autoGenerate: false }

async function fixture(footer: boolean, routingAvailable = false, bundle = true, _optionsAvailable = true, continuationAvailable = true) {
  const root = new Context()
  const registrations = new Map<string, { name: string; key?: string; render: (props?: { view: string }) => ReactElement | null }>()
  let remoteDisposals = 0
  const describeSettings = vi.fn(async () => ({ ok: true as const, value: { writable: true, hasDocument: true,
    namespaces: [copilotNamespace] } }))
  const mutateSettings = vi.fn(async (ns: string) => ({ ok: true as const, value: { ...copilotNamespace, ns, revision: 8, autoGenerate: false } }))
  const status = vi.fn(async () => ({ ok: true as const, value: {
    phase: 'signed-out' as const, configured: false, writable: true, inFlight: false, notices: [],
  } }))
  const continuationDefaults = vi.fn(async () => ({ ok: true, value: { enabled: false, revision: 0 } }))
  const setContinuationDefault = vi.fn(async () => ({ ok: true, value: { enabled: false, revision: 0 } }))
  let settingsRemote!: SettingsRemote
  class CopilotRemote extends NamedService {
    constructor(ctx: Context) { super(ctx, 'remote.githubCopilot') }
    status = status
  }
  class ContinuationRemote extends NamedService {
    constructor(ctx: Context) { super(ctx, 'remote.githubCopilotSessionContinuation') }
    defaults = continuationDefaults
    setDefault = setContinuationDefault
  }
  class SettingsRemote extends NamedService {
    constructor(ctx: Context) { super(ctx, 'remote.settings'); settingsRemote = this }
    describe = describeSettings
    mutate = mutateSettings
  }
  class RoutingRemote extends NamedService {
    constructor(ctx: Context) { super(ctx, 'remote.githubCopilotSearchRouting') }
    async providers() { return { ok: true, value: { supported: true, providers: [{ id: 'github-copilot-hosted' }] } } }
  }
  class Remote extends NamedService {
    constructor(ctx: Context) { super(ctx, 'remote') }
    async $mount() { return this.ctx.effect(() => () => { remoteDisposals++ }) }
    $on() { return () => {} }
  }
  class Slots extends NamedService {
    constructor(ctx: Context) { super(ctx, 'slots') }
    spec(name: string) { return { kind: name === 'plugins.bundle.config' ? 'keyed' : 'list', scope: 'root' } }
    inject(name: string, callback: () => () => void) {
      if ((bundle && name === 'plugins.bundle.config') || name === 'settings.section' || (footer && name === 'settings.models.footer')) return this.ctx.effect(callback)
      return () => {}
    }
    register(options: { name: string; id?: string; key?: string }, render: (props?: { view: string }) => ReactElement | null) {
      return this.ctx.effect(() => {
        const id = options.name === 'plugins.bundle.config' ? settingsId : options.id!
        registrations.set(id, { name: options.name, key: options.key, render })
        return () => { registrations.delete(id) }
      })
    }
  }
  await root.plugin({ apply(ctx) {
    new Remote(ctx)
    new Slots(ctx)
    new CopilotRemote(ctx)
    new NamedService(ctx, 'remote.githubCopilotAccounts')
    if (continuationAvailable) new ContinuationRemote(ctx)
    new SettingsRemote(ctx)
  } })
  const addRouting = () => root.plugin({ apply(ctx) { new RoutingRemote(ctx) } })
  const addContinuation = () => root.plugin({ apply(ctx) { new ContinuationRemote(ctx) } })
  const addDiagnostics = () => root.plugin({ apply(ctx) {
    class DiagnosticsRemote extends NamedService {
      constructor() { super(ctx, 'remote.githubCopilotDiagnostics') }
      async get() { throw new Error('retired diagnostics Remote must not be used') }
    }
    new DiagnosticsRemote()
  } })
  const addNativeSearch = () => root.plugin({ apply(ctx) {
    class NativeSearchRemote extends NamedService {
      constructor() { super(ctx, 'remote.githubCopilotNativeSearch') }
      async models() { return { ok: true, value: { models: [{ id: 'synthetic-responses-model' }] } } }
    }
    new NativeSearchRemote()
  } })
  if (routingAvailable) await addRouting()
  const client = root.plugin({ inject, apply })
  await client
  return { root, client, registrations, addRouting, addContinuation, addDiagnostics, addNativeSearch, describeSettings, mutateSettings, status, continuationDefaults, setContinuationDefault, settings: settingsRemote, remoteDisposals: () => remoteDisposals }
}

const settingsId = 'github-copilot-options'

describe('plugin settings without a search Remote', () => {
  it('mounts the search model selector inside Models Manage when its native Remote becomes available', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const f = await fixture(true, false, true)
    const element = document.createElement('div')
    const mounted = createRoot(element)
    try {
      await act(async () => { mounted.render(f.registrations.get('github-copilot-preview')!.render({ view: 'page' })) })
      const manageButton = Array.from(element.querySelectorAll('button')).find(button => button.textContent === 'Manage')
      expect(manageButton).toBeDefined()
      await act(async () => { manageButton!.click() })
      expect(element.textContent).toContain('Copilot search model settings are unavailable')
      let nativeSearch!: ReturnType<typeof f.addNativeSearch>
      await act(async () => { nativeSearch = f.addNativeSearch(); await nativeSearch })
      expect(element.querySelector('[data-dsh-native-search-model]')).not.toBeNull()
      expect(element.textContent).toContain('synthetic-responses-model')
      expect(f.mutateSettings).not.toHaveBeenCalled()
      await act(async () => { await nativeSearch.dispose() })
      expect(element.textContent).toContain('Copilot search model settings are unavailable')
    } finally {
      await act(async () => { mounted.unmount(); await f.root.fiber.dispose() })
      Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    }
  })
  it('does not mount local diagnostics even when a legacy Remote is present', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const f = await fixture(true, false, true)
    const element = document.createElement('div')
    const mounted = createRoot(element)
    try {
      await act(async () => { mounted.render(f.registrations.get(settingsId)!.render({ view: 'page' })) })
      expect(element.querySelector('[data-dsh-parent-model-follow]')).toBeNull()
      expect(element.querySelector('[data-dsh-web-search-routing]')).toBeNull()
      expect(element.textContent).not.toContain('Local diagnostics')
      expect(element.textContent).not.toContain('Diagnostics controls are unavailable')
      let diagnostics!: ReturnType<typeof f.addDiagnostics>
      await act(async () => { diagnostics = f.addDiagnostics(); await diagnostics })
      expect(element.textContent).not.toContain('Local diagnostics')
      await act(async () => { await diagnostics.dispose() })
      expect(element.textContent).not.toContain('Local diagnostics')
    } finally {
      await act(async () => { mounted.unmount(); await f.root.fiber.dispose() })
      Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    }
  })
  it.each([
    { footer: true, bundle: true, seat: 'plugins.bundle.config' },
    { footer: true, bundle: false, seat: 'settings.models.footer' },
    { footer: false, bundle: false, seat: 'settings.section' },
  ])('renders the settings callback in $seat without search services', async ({ footer, bundle, seat }) => {
    const f = await fixture(footer, false, bundle)
    try {
      await vi.waitFor(() => expect(f.registrations.has(settingsId)).toBe(true))
      const registration = f.registrations.get(settingsId)!
      expect(registration.name).toBe(seat)
      if (bundle) expect(registration.key).toBe('dsh-github-copilot')
      if (bundle) expect(f.registrations.has('github-copilot-preview')).toBe(true)
      const element = registration.render({ view: 'page' })!
      expect(element.type).toBe(CopilotPluginSettingsPage)
      expect(element.props).not.toHaveProperty('settings')
      expect(element.props).not.toHaveProperty('copilot')
      expect(element.props).not.toHaveProperty('routing')
      if (bundle) expect(registration.render({ view: 'summary' })).toBeNull()
      await f.client.dispose()
      expect(f.registrations.size).toBe(0)
      expect(f.remoteDisposals()).toBe(1)
    } finally { await f.root.fiber.dispose() }
  })

  it.each([true, false])('does not render or write retired parent-model settings (bundle=%s)', async bundle => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const f = await fixture(true, false, bundle)
    const container = document.createElement('div')
    document.body.append(container)
    const mounted = createRoot(container)
    try {
      await vi.waitFor(() => expect(f.registrations.has(settingsId)).toBe(true))
      const render = () => f.registrations.get(settingsId)!.render({ view: 'page' })
      await act(async () => { mounted.render(render()) })
      await act(async () => { mounted.render(render()) })
      expect(container.querySelector('[data-dsh-parent-model-follow]')).toBeNull()
      expect(f.mutateSettings).not.toHaveBeenCalled()
      expect(container.querySelector('[data-dsh-web-search-routing]')).toBeNull()
    } finally {
      await act(async () => { mounted.unmount(); await f.root.fiber.dispose() })
      container.remove()
      Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    }
  })

  it('keeps account and settings UI stable when a legacy search Remote appears or disappears', async () => {
    const f = await fixture(true, false)
    try {
      expect(f.registrations.has('github-copilot-preview')).toBe(true)
      const settings = f.registrations.get(settingsId)
      expect(settings).toBeDefined()
      const routing = f.addRouting()
      await routing
      expect(f.registrations.get(settingsId)).toBe(settings)
      await routing.dispose()
      expect(f.registrations.get(settingsId)).toBe(settings)
      expect(f.registrations.has('github-copilot-preview')).toBe(true)
    } finally { await f.root.fiber.dispose() }
  })

  it('keeps one account owner without mounting legacy continuation when its Remote changes', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const f = await fixture(true, true, true, true, false)
    const container = document.createElement('div')
    const mounted = createRoot(container)
    try {
      const render = f.registrations.get('github-copilot-preview')!.render
      const first = render()!
      expect(first.props.remote.name).toBe('remote.githubCopilot')
      await act(async () => { mounted.render(first) })
      await vi.waitFor(() => expect(f.status).toHaveBeenCalledOnce())
      const owner = first.props.surfaces.getSnapshot()!.account
      await act(async () => {
        Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Manage')!.click()
      })
      expect(container.textContent).toContain('Model preferences')
      const expectRetired = () => {
        expect(container.textContent).not.toContain('New Session continuation default')
        expect(container.textContent).not.toContain('COPILOT_CONTINUATION_STATUS_UNAVAILABLE')
        expect(f.continuationDefaults).not.toHaveBeenCalled()
        expect(f.setContinuationDefault).not.toHaveBeenCalled()
      }
      expectRetired()
      let continuation!: ReturnType<typeof f.addContinuation>
      await act(async () => { continuation = f.addContinuation(); await continuation })
      expectRetired()
      const attached = f.registrations.get('github-copilot-preview')!.render()!
      expect(attached.props.surfaces).toBe(first.props.surfaces)
      expect(attached.props.remote).toBe(first.props.remote)
      expect(attached.props.surfaces.getSnapshot()!.account).toBe(owner)
      expect(f.status).toHaveBeenCalledOnce()
      await act(async () => { await continuation.dispose() })
      expectRetired()
      const detached = f.registrations.get('github-copilot-preview')!.render()!
      expect(detached.props.surfaces).toBe(first.props.surfaces)
      expect(detached.props.remote).toBe(first.props.remote)
      expect(detached.props.surfaces.getSnapshot()!.account).toBe(owner)
      expect(f.status).toHaveBeenCalledOnce()
    } finally {
      await act(async () => { mounted.unmount(); await f.root.fiber.dispose() })
      Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    }
  })

  it('saves only edited hosted-search leaves in the existing namespace without broadening the route allowlist', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const f = await fixture(true, true, true, true)
    const container = document.createElement('div')
    document.body.append(container)
    const mounted = createRoot(container)
    try {
      await vi.waitFor(() => expect(f.registrations.has(settingsId)).toBe(true))
      await act(async () => { mounted.render(createElement(HostedSearchSettingsCard, { settings: f.settings })) })
      const probe = container.querySelector<HTMLInputElement>('[data-dsh-copilot-search-option="probe"]')!
      expect(probe.checked).toBe(true)
      expect(container.querySelector<HTMLInputElement>('[data-dsh-copilot-search-option="providers"]')!.value).toBe('github-copilot')
      await act(async () => { probe.click() })
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-copilot-search-options-save]')!.click() })
      expect(f.mutateSettings).toHaveBeenCalledExactlyOnceWith('github-copilot', [
        { op: 'set', path: ['probe'], value: false },
      ], 7)
      expect(container.textContent).toContain('Saved Copilot search options.')
      const providers = container.querySelector<HTMLInputElement>('[data-dsh-copilot-search-option="providers"]')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(providers, 'github-copilot,github-copilot')
        providers.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-copilot-search-options-save]')!.click() })
      expect(container.textContent).toContain('Enter distinct route IDs')
      expect(f.mutateSettings).toHaveBeenCalledOnce()
    } finally {
      await act(async () => { mounted.unmount(); await f.root.fiber.dispose() })
      container.remove()
      Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    }
  })

  it('preserves advanced search edits on a revision conflict without reporting success', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    const f = await fixture(true, true, true, true)
    f.mutateSettings.mockResolvedValueOnce({ ok: false, error: { code: 'settings-conflict', message: 'PRIVATE_REMOTE_ERROR' } } as never)
    const container = document.createElement('div')
    document.body.append(container)
    const mounted = createRoot(container)
    try {
      await vi.waitFor(() => expect(f.registrations.has(settingsId)).toBe(true))
      await act(async () => { mounted.render(createElement(HostedSearchSettingsCard, { settings: f.settings })) })
      const probe = container.querySelector<HTMLInputElement>('[data-dsh-copilot-search-option="probe"]')!
      await act(async () => { probe.click() })
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-copilot-search-options-save]')!.click() })
      expect(probe.checked).toBe(false)
      expect(container.textContent).toContain('Search settings changed since you opened this page')
      expect(container.textContent).not.toContain('PRIVATE_REMOTE_ERROR')
      expect(container.textContent).not.toContain('Saved Copilot search options.')
      expect(f.mutateSettings).toHaveBeenCalledOnce()
    } finally {
      await act(async () => { mounted.unmount(); await f.root.fiber.dispose() })
      container.remove()
      Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
    }
  })
})
