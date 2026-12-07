// @vitest-environment jsdom
import { act, createElement as h, useSyncExternalStore } from 'react'
import * as React from 'react'
import * as Cordis from '@deepseek-ai/cordis'
import * as ReactDOM from 'react-dom'
import * as ReactDOMClient from 'react-dom/client'
import * as ReactJSX from 'react/jsx-runtime'
import * as Slots from '@deepseek-ai/dsh-client-ui-slots'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ComponentType, ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { Context, Service } from '@deepseek-ai/cordis'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { COPILOT_CONTEXT_EVIDENCE, initialContextEvidence } from '../src/context-evidence.ts'
import type { ContextEvidence } from '../src/context-evidence.ts'
import { ContextEvidenceNotice, registerContextEvidenceUi } from '../src/context-evidence-ui.ts'
import { foldContextEvidence } from '../src/context-evidence.ts'
import { COMPACTION_CONTINUATION } from '../src/session-continuation-types.ts'
import { isSessionContinuationRemote } from '../src/session-continuation-ui.ts'

const cleanups: Array<() => void> = []
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }) })
afterEach(async () => {
  await act(async () => { cleanups.splice(0).reverse().forEach(dispose => dispose()) })
  document.body.replaceChildren()
})
const route = { provider: 'github-copilot-preview', model: 'synthetic-model' }
const invalid: ContextEvidence = {
  route, sample: { tokens: 671_709, seq: 2, route }, invalid: true, reason: 'failed-zero',
  incident: { kind: 'failed-zero', seq: 3 },
}
function mount<P extends object>(component: ComponentType<P>, props: P) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => root.unmount())
  return { container, render: async (next = props) => { await act(async () => { root.render(h(component, next)) }) },
    hide: async () => { await act(async () => { root.render(null) }) } }
}
function source<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    set(next: T) { value = next; listeners.forEach(listener => listener()) },
    use() { return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => value) },
  }
}
function fixture(spec = { kind: 'list', scope: 'session' }, connected = true) {
  let component: ComponentType<Record<string, unknown>> | undefined
  let declare: (() => () => void) | undefined
  let remove: (() => void) | undefined
  let connect: (() => () => void) | undefined
  let disconnect: (() => void) | undefined
  const released = vi.fn()
  const continuation = { get: vi.fn(async () => ({ ok: true, value: {
    enabled: true, revision: 1, compaction: { id: 'c', state: 'completed' },
  } })), set: vi.fn() }
  const ctx = {
    remote: { githubCopilotSessionContinuation: continuation },
    get: (name: string): unknown => name === 'slots' ? ctx.slots
      : name === 'remote' ? { githubCopilotSessionContinuation: continuation } : undefined, logger: { warn: vi.fn() },
    inject: vi.fn((_dependencies: string[], callback: (scope: { remote: { githubCopilotSessionContinuation: typeof continuation } }) => () => void) => {
      connect = () => callback(ctx)
      if (connected) disconnect = connect()
      return { dispose: () => { disconnect?.(); disconnect = undefined; connect = undefined } }
    }),
    slots: {
      spec: () => spec,
      inject: vi.fn((_name: string, callback: () => () => void) => {
        declare = callback
        return () => { remove?.() }
      }),
      register: vi.fn((_options: unknown, value: ComponentType<Record<string, unknown>>) => {
        component = value
        return released
      }),
    },
  }
  const dispose = registerContextEvidenceUi(ctx as unknown as Context)
  cleanups.push(dispose)
  return { ctx, continuation, released, component: () => component!, declare: () => { remove = declare?.() },
    connect: () => { disconnect = connect?.() }, disconnect: () => { disconnect?.(); disconnect = undefined }, dispose }
}
describe('additive historical context notice', () => {
  const completed = (): ContextEvidence => [
    { seq: 1, type: 'request/header', data: { header: { config: route } } },
    { seq: 2, type: 'compaction/start', data: { compactionId: 'c' } },
    { seq: 3, type: 'user/message', data: { source: { kind: 'compact-checkpoint', compactionId: 'c' } } },
    { seq: 4, type: 'compaction/end', data: { compactionId: 'c' } },
  ].reduce(foldContextEvidence, initialContextEvidence())
  it.each(['en', 'zh-CN'])('separates native commit, subsequent success and missing sampling in %s', async locale => {
    let evidence = completed()
    const view = mount<ComponentProps<typeof ContextEvidenceNotice>>(ContextEvidenceNotice, { evidence, locale })
    await view.render()
    expect(view.container.querySelector('summary')?.textContent).toContain(locale === 'en' ? 'Compaction completed' : '压缩已完成')
    expect(view.container.textContent).toContain(locale === 'en' ? 'No subsequent normal request' : '尚无已完成的普通请求')
    evidence = foldContextEvidence(evidence, { seq: 5, type: 'step/start', data: { turn: 1, step: 1 } })
    evidence = foldContextEvidence(evidence, { seq: 6, type: 'assistant/message', data: { turn: 1, step: 1,
      message: { source: route }, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'stop' } } }] } })
    await view.render({ evidence, locale })
    expect(view.container.querySelector('summary')?.textContent).toContain(locale === 'en' ? 'subsequent request succeeded' : '后续请求已成功')
    expect(view.container.textContent).not.toContain(locale === 'en' ? 'occupancy awaiting confirmation' : '占用待确认')
    expect(view.container.querySelector('details')?.open).toBe(false)
    expect(view.container.querySelector('[role="progressbar"]')).toBeNull()
  })
  it('keeps sampling separate from a subsequent failure and respects route applicability', async () => {
    const evidence = { ...completed(), sample: { tokens: 42, seq: 6, route }, invalid: false }
    const view = mount<ComponentProps<typeof ContextEvidenceNotice>>(ContextEvidenceNotice, { evidence })
    await view.render()
    expect(view.container.textContent).toContain('input sample is recorded')
    await view.render({ evidence: { ...evidence, invalid: true,
      compaction: evidence.compaction ? { ...evidence.compaction, request: 'failed' } : null } })
    expect(view.container.querySelector('summary')?.textContent).toContain('subsequent request failed')
    expect(view.container.textContent).not.toContain('input sample is recorded')
    await view.render({ evidence, applicable: false })
    expect(view.container.textContent).not.toContain('42 tokens')
    expect(view.container.textContent).not.toContain('input sample is recorded')
  })
  it('keeps a successful zero input sample quiet after transient compaction feedback expires', async () => {
    const evidence = { ...completed(), sample: { tokens: 0, seq: 6, route }, invalid: false }
    const view = mount<ComponentProps<typeof ContextEvidenceNotice>>(ContextEvidenceNotice, {
      evidence, showCompactionResult: false,
    })
    await view.render()
    expect(view.container.textContent).toBe('')
  })
  it('mounts one combined disclosure and reads native commit status without policy writes', async () => {
    vi.useFakeTimers()
    const f = fixture()
    f.declare()
    const useProjection = (key: string) => key === COPILOT_CONTEXT_EVIDENCE ? completed()
      : key === COMPACTION_CONTINUATION ? { id: 'c', running: false } : { next: route }
    const useSession = <T,>(select: (value: unknown) => T): T =>
      select({ sessionId: 'a', removed: false, openState: 'open' })
    const view = mount(f.component(), { sessionId: 'a', useProjection, useSession })
    try {
      await view.render()
      expect(view.container.querySelectorAll('[data-copilot-composer-notice]')).toHaveLength(1)
      expect(view.container.querySelectorAll('[data-copilot-composer-frame]')).toHaveLength(1)
      expect(view.container.querySelector('details')!.style.maxWidth).toBe('none')
      expect(view.container.querySelector('details')!.style.marginInline).toBe('0')
      expect(view.container.querySelector('summary')?.textContent).toContain('Compaction completed')
      expect(view.container.textContent).toContain('Hidden reasoning context was omitted')
      expect(f.continuation.get).toHaveBeenCalledTimes(1)
      expect(f.continuation.get).toHaveBeenCalledWith('a')
      expect(f.continuation.set).not.toHaveBeenCalled()
      await act(async () => { await vi.advanceTimersByTimeAsync(4000) })
      await view.hide()
      expect(vi.getTimerCount()).toBe(0)
      await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
      await view.render({ sessionId: 'a', useProjection, useSession })
      expect(view.container.querySelector('summary')?.textContent).toContain('Compaction completed')
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      expect(view.container.querySelector('summary')).toBeNull()
      expect(view.container.textContent).toBe('')
      expect(view.container.querySelector('[aria-label="Close compaction notice"]')).toBeNull()
      expect(f.continuation.get).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })
  it('keeps native context incidents available without the managed continuation Remote', async () => {
    const f = fixture(undefined, false)
    f.declare()
    const nativeRoute = { provider: 'github-copilot', model: 'native-model' }
    const evidence = { ...invalid, route: nativeRoute, sample: { tokens: 42, seq: 2, route: nativeRoute } }
    const useProjection = (key: string) => key === COPILOT_CONTEXT_EVIDENCE ? evidence
      : key === COMPACTION_CONTINUATION ? undefined : { next: nativeRoute }
    const useSession = <T,>(select: (value: unknown) => T): T =>
      select({ sessionId: 'native', removed: false, openState: 'open' })
    const view = mount(f.component(), { sessionId: 'native', useProjection, useSession })
    await view.render()
    expect(view.container.textContent).toContain('42 tokens')
    expect(f.continuation.get).not.toHaveBeenCalled()
    await act(async () => { f.connect() })
    expect(view.container.textContent).toContain('42 tokens')
    await act(async () => { f.disconnect() })
    expect(view.container.textContent).toContain('42 tokens')
    expect(f.continuation.get).not.toHaveBeenCalled()
  })
  it('binds and revokes the managed continuation Remote without remounting the notice', async () => {
    const f = fixture(undefined, false)
    f.declare()
    const useProjection = (key: string) => key === COPILOT_CONTEXT_EVIDENCE ? completed()
      : key === COMPACTION_CONTINUATION ? { id: 'c', running: false } : { next: route }
    const useSession = <T,>(select: (value: unknown) => T): T =>
      select({ sessionId: 'a', removed: false, openState: 'open' })
    const view = mount(f.component(), { sessionId: 'a', useProjection, useSession })
    await view.render()
    expect(view.container.textContent).toContain('Compaction recovery status is unavailable')
    await act(async () => { f.connect() })
    expect(f.continuation.get).toHaveBeenCalledExactlyOnceWith('a')
    expect(view.container.textContent).toContain('Hidden reasoning context was omitted')
    await act(async () => { f.disconnect() })
    expect(view.container.textContent).toContain('Compaction recovery status is unavailable')
    expect(f.continuation.set).not.toHaveBeenCalled()
  })
  it('keeps the native slot mounted through real Cordis continuation service changes', async () => {
    const ctx = new Context()
    class RemoteRoot extends Service { constructor(context: Context) { super(context, 'remote') } }
    const get = vi.fn(async (_sessionId: string) => ({ ok: true, value: {
      enabled: true, revision: 1, compaction: { id: 'c', state: 'completed' },
    } }))
    class ContinuationRemote extends Service {
      constructor(context: Context) { super(context, 'remote.githubCopilotSessionContinuation') }
      get(sessionId: string) { return get(sessionId) }
      async set() { throw new Error('No continuation writes expected') }
    }
    try {
      let slotsMod: { factory(require: (id: string) => unknown): unknown } | undefined
      const slotsCode = readFileSync(resolve('node_modules/@deepseek-ai/dsh-client-ui-slots/lib/client.js'), 'utf8')
      new Function('window', slotsCode)({ __ModuleLoader__: { load(value: NonNullable<typeof slotsMod>) { slotsMod = value } } })
      const SlotsClient = slotsMod?.factory(() => { throw new Error('Unexpected slots external') })
      let module: { factory(require: (id: string) => unknown): { SlotRegistry: typeof SlotRegistry } } | undefined
      const code = readFileSync(resolve('node_modules/@deepseek-ai/dsh-client-ui-renderer/lib/client.js'), 'utf8')
      new Function('window', code)({ __ModuleLoader__: { load(value: NonNullable<typeof module>) { module = value } } })
      if (!module) throw new Error('Missing published renderer ModuleLoader carrier')
      const loaded = module.factory(id => {
        if (id === 'react') return React
        if (id === 'react-dom') return ReactDOM
        if (id === 'react-dom/client') return ReactDOMClient
        if (id === 'react/jsx-runtime') return ReactJSX
        if (id === '@deepseek-ai/dsh-client-ui-slots') return Slots
        if (id === '@deepseek-ai/dsh-client-ui-slots/client') return SlotsClient
        if (id === '@deepseek-ai/cordis') return Cordis
        throw new Error(`Unexpected renderer external: ${id}`)
      })
      await ctx.plugin(loaded.SlotRegistry)
      await ctx.plugin({ apply(context) { new RemoteRoot(context) } })
      const slots = ctx.slots as unknown as {
        register(options: unknown, render: () => null): () => void
        entriesOfSlot(name: string): readonly { component: ComponentType<Record<string, unknown>> }[]
      }
      const undeclare = slots.register({ name: 'root', children: { 'conversation.input.dock': { kind: 'list', scope: 'session' } } }, () => null)
      const observed: unknown[] = []
      const binding = ctx.inject(['remote', 'slots'], scope => {
        const probe = scope.inject(['remote.githubCopilotSessionContinuation'], child => {
          observed.push(child.remote.githubCopilotSessionContinuation)
        })
        const dispose = registerContextEvidenceUi(scope)
        return () => { dispose(); void probe.dispose() }
      })
      await binding
      expect(slots.entriesOfSlot('conversation.input.dock')).toHaveLength(1)
      const entry = slots.entriesOfSlot('conversation.input.dock')[0]!
      const nativeRoute = { provider: 'github-copilot', model: 'native-model' }
      const nativeEvidence = { ...invalid, route: nativeRoute, sample: { tokens: 42, seq: 2, route: nativeRoute } }
      const selection = source<unknown>({ next: nativeRoute })
      const evidence = source<unknown>(nativeEvidence)
      const lifecycle = source<unknown>(undefined)
      const useProjection = (key: string) => key === COPILOT_CONTEXT_EVIDENCE ? evidence.use()
        : key === COMPACTION_CONTINUATION ? lifecycle.use() : selection.use()
      const useSession = <T,>(select: (value: unknown) => T): T =>
        select({ sessionId: 'native', removed: false, openState: 'open' })
      const view = mount(entry.component, { sessionId: 'native', useProjection, useSession })
      await view.render()
      expect(view.container.textContent).toContain('42 tokens')
      await act(async () => {
        selection.set({ next: route })
        evidence.set(completed())
        lifecycle.set({ id: 'c', running: false })
      })
      expect(view.container.textContent).toContain('Compaction recovery status is unavailable')
      let disposeRemote = async () => {}
      await act(async () => {
        const remote = ctx.plugin({ apply(context) { new ContinuationRemote(context) } })
        await remote
        disposeRemote = async () => { await remote.dispose() }
      })
      await vi.waitFor(() => expect(ctx.get('remote.githubCopilotSessionContinuation')).toBeDefined(), { timeout: 3000 })
      await vi.waitFor(() => expect(observed).toHaveLength(1), { timeout: 3000 })
      expect(isSessionContinuationRemote(observed[0])).toBe(true)
      await vi.waitFor(() => expect(get).toHaveBeenCalledExactlyOnceWith('native'), { timeout: 3000 })
      expect(view.container.textContent).toContain('Hidden reasoning context was omitted')
      await act(async () => { await disposeRemote() })
      expect(view.container.textContent).toContain('Compaction recovery status is unavailable')
      expect(slots.entriesOfSlot('conversation.input.dock')).toHaveLength(1)
      await view.hide()
      await binding.dispose()
      expect(slots.entriesOfSlot('conversation.input.dock')).toHaveLength(0)
      undeclare()
    } finally { await ctx.fiber.dispose() }
  })
  it.each(['en', 'zh-CN'])('matches composer statistics typography without changing disclosure behavior in %s', async locale => {
    const view = mount<ComponentProps<typeof ContextEvidenceNotice>>(ContextEvidenceNotice, { evidence: invalid, locale })
    await view.render()
    const summary = view.container.querySelector('summary')!
    const notice = view.container.querySelector('details')!
    expect(notice.style.fontSize).toBe(summary.style.fontSize)
    expect(notice.style.lineHeight).toBe(summary.style.lineHeight)
    expect(notice.style.width).toBe('100%')
    expect(notice.style.minWidth).toBe('0')
    const frame = view.container.querySelector<HTMLElement>('[data-copilot-composer-frame]')!
    expect(frame.style.paddingInline).toBe('var(--dsh-composer-side-clearance, 0px)')
    expect(frame.style.boxSizing).toBe('border-box')
    for (const paragraph of Array.from(view.container.querySelectorAll('p'))) {
      expect(paragraph.style.marginBlock).toBe('8px')
      expect(paragraph.style.maxWidth).toBe('38rem')
    }
    expect(summary.style.fontFamily).toBe('var(--dsw-font-family, inherit)')
    expect(summary.style.fontSize).toBe('var(--dsh-content-font-size-secondary, 13px)')
    expect(summary.style.lineHeight).toBe('calc(20px + var(--dsh-content-font-delta-secondary, 0px))')
    expect(summary.style.fontWeight).toBe('400')
    expect(summary.style.color).toBe('var(--dsw-alias-label-tertiary, GrayText)')
    expect(summary.style.cursor).toBe('pointer')
    expect(view.container.querySelector('details')!.open).toBe(false)
    await view.render({ evidence: { ...invalid, incident: { kind: 'invalid-sample', seq: 4 } }, locale })
    expect(view.container.querySelector('summary')!.style.cssText).toBe(summary.style.cssText)
  })
  it.each(['en', 'zh-CN'])('labels counts as historical rather than current occupancy in %s', async locale => {
    const view = mount<ComponentProps<typeof ContextEvidenceNotice>>(ContextEvidenceNotice, { evidence: invalid, locale })
    await view.render()
    expect(view.container.textContent).toContain('671,709')
    expect(view.container.textContent).toContain(locale === 'en' ? 'Historical sample, not current occupancy' : '这是历史采样，不是当前占用')
    const disclosure = view.container.querySelector('details')!
    expect(disclosure.open).toBe(false)
    expect(view.container.querySelector('summary')).not.toBeNull()
    expect(view.container.querySelector('[role="progressbar"]')).toBeNull()
  })
  it('hides healthy, unavailable and revoked evidence without inventing counts', async () => {
    const view = mount<ComponentProps<typeof ContextEvidenceNotice>>(ContextEvidenceNotice, { evidence: initialContextEvidence() })
    await view.render()
    expect(view.container.textContent).toBe('')
    await view.render({ evidence: undefined })
    expect(view.container.textContent).toBe('')
    await view.render({ evidence: invalid, applicable: false })
    expect(view.container.textContent).toBe('')
    await view.render({ evidence: { ...invalid, sample: null, invalid: true, reason: 'unknown', incident: null } })
    expect(view.container.textContent).toBe('')
  })
  it('keeps unknown projection evidence diagnostic-only', async () => {
    const f = fixture()
    f.declare()
    const unknown = {
      ...initialContextEvidence(), route, invalid: true, reason: 'unknown' as const,
    }
    const useProjection = (key: string) => key === COPILOT_CONTEXT_EVIDENCE ? unknown
      : key === COMPACTION_CONTINUATION ? undefined : { next: route }
    const useSession = <T,>(select: (value: unknown) => T): T =>
      select({ sessionId: 'a', removed: false, openState: 'open' })
    const view = mount(f.component(), { sessionId: 'a', useProjection, useSession })
    await view.render()
    expect(view.container.textContent).toBe('')
    expect(f.ctx.logger.warn).toHaveBeenCalledWith('[github-copilot] COPILOT_CONTEXT_EVIDENCE_INCOMPLETE')
  })
  it('reacts to only the current open Session and pending selection, preserving the native meter', async () => {
    const f = fixture()
    f.declare()
    expect(f.ctx.slots.register).toHaveBeenCalledWith(
      { name: 'conversation.input.dock', id: 'github-copilot-context-evidence', order: 25 }, expect.any(Function),
    )
    const selection = source<unknown>({ next: route })
    const evidence = source<unknown>(invalid)
    const session = source({ sessionId: 'a', removed: false, openState: 'open' })
    const useProjection = (key: string) => key === COPILOT_CONTEXT_EVIDENCE ? evidence.use()
      : key === COMPACTION_CONTINUATION ? undefined : selection.use()
    const useSession = <T,>(select: (value: unknown) => T): T => select(session.use())
    const view = mount(f.component(), { sessionId: 'a', useProjection, useSession })
    await view.render()
    expect(view.container.textContent).toContain('671,709')
    const close = view.container.querySelector<HTMLButtonElement>('[aria-label="Dismiss context sample warning"]')!
    await act(async () => { close.click() })
    expect(view.container.textContent).toBe('')
    await view.hide()
    await view.render()
    expect(view.container.textContent).toBe('')
    await act(async () => { session.set({ sessionId: 'b', removed: false, openState: 'open' }) })
    await view.render({ sessionId: 'b', useProjection, useSession })
    expect(view.container.textContent).toContain('671,709')
    await act(async () => { session.set({ sessionId: 'a', removed: false, openState: 'open' }) })
    await view.render({ sessionId: 'a', useProjection, useSession })
    expect(view.container.textContent).toBe('')
    await act(async () => {
      evidence.set({ ...invalid, incident: { kind: 'failed-zero', seq: 4 } })
    })
    expect(view.container.textContent).toContain('671,709')
    await act(async () => { evidence.set({
      ...invalid, sample: { tokens: 42, seq: 5, route }, invalid: false, reason: 'none', incident: null,
    }) })
    expect(view.container.textContent).toBe('')
    await act(async () => { selection.set({ next: { ...route, model: 'auto' } }) })
    expect(view.container.textContent).toBe('')
    await act(async () => { selection.set({ next: { ...route, model: 'different' } }) })
    expect(view.container.textContent).not.toContain('671,709')
    await act(async () => { selection.set({ next: { provider: 'other', model: 'auto' } }) })
    expect(view.container.textContent).toBe('')
    await act(async () => { selection.set({ next: route }); session.set({ sessionId: 'b', removed: false, openState: 'open' }) })
    expect(view.container.textContent).toBe('')
    await act(async () => { session.set({ sessionId: 'a', removed: false, openState: 'open' }); evidence.set({ ...invalid, unexpected: true }) })
    expect(view.container.textContent).toBe('')
    await view.render()
    expect(f.ctx.logger.warn).toHaveBeenCalledTimes(1)
    await act(async () => { evidence.set(initialContextEvidence()) })
    expect(view.container.textContent).toBe('')
    expect(document.body.querySelector('[data-native-context]')).toBeNull()
    f.dispose()
    expect(f.released).toHaveBeenCalledTimes(1)
    cleanups.splice(cleanups.indexOf(f.dispose), 1)
  })
  it.each([{ kind: 'single', scope: 'session' }, { kind: 'list', scope: 'root' }])('rejects incompatible slot declarations', spec => {
    const f = fixture(spec)
    f.declare()
    expect(f.ctx.slots.register).not.toHaveBeenCalled()
    expect(f.ctx.logger.warn).toHaveBeenCalledWith('[github-copilot] COPILOT_CONTEXT_SLOT_UNAVAILABLE')
  })
})
