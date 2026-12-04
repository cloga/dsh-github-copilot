/**
 * Browser companion for the Models provider-card slot.
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { createElement, useEffect, useState } from 'react'
import type { ReactElement } from 'react'
import type { ProviderCardExtrasOwnerProps, SettingsSectionOwnerProps } from './dsh-supported-types.ts'
import { nativeCaptionStyle } from './native-settings-style.ts'
import {
  GITHUB_COPILOT_PROVIDER_ID,
  GITHUB_COPILOT_PREVIEW_PROVIDER_ID,
} from './copilot-identity.ts'
import githubCopilotRemote from './remote.ts'
import {
  activeAuthorizationNotice,
  authorizationViewFrom,
  catalogWarningOf,
  formatAccountModelsUpdatedAt,
  previewAssignmentMessage,
  routeStatusMessage,
} from './authorization-view-projection.ts'
import type { AccountModelsUpdatedAt } from './authorization-view-projection.ts'
export {
  activeAuthorizationNotice,
  authorizationViewFrom,
  catalogWarningOf,
  formatAccountModelsUpdatedAt,
  previewAssignmentMessage,
  routeStatusMessage,
}
export type { AccountModelsUpdatedAt }
import {
  createAccountSurfaces,
  GitHubCopilotAccountModelsPanel,
  GitHubCopilotAccountModelsSummary,
  GitHubCopilotAccountModelsUpdatedAt,
  GitHubCopilotAccountSurface,
  GitHubCopilotAuthorizationNotice,
  GitHubCopilotCompactAccount,
  GitHubCopilotPreviewFooter,
  GitHubCopilotProviderCard,
  GitHubCopilotSettingsSection,
  isGitHubCopilotAccountRow,
  isLocaleReader,
} from './client-account-ui.ts'
import type { AccountSurfaceSeat } from './client-account-ui.ts'
export {
  createAccountSurfaces,
  GitHubCopilotAccountModelsPanel,
  GitHubCopilotAccountModelsSummary,
  GitHubCopilotAccountModelsUpdatedAt,
  GitHubCopilotAccountSurface,
  GitHubCopilotAuthorizationNotice,
  GitHubCopilotCompactAccount,
  GitHubCopilotPreviewFooter,
  GitHubCopilotProviderCard,
  GitHubCopilotSettingsSection,
  isGitHubCopilotAccountRow,
}
import { NativeSearchModelCard } from './native-search-model-card.ts'
import { installAccountUsagePresentation, installAccountUsageProjections } from './auto-model-presentation.ts'
export { HostedSearchSettingsCard, WebSearchRoutingCard } from './web-search-routing-card.ts'
export { CopilotUsageCard } from './copilot-usage-card.ts'
import { registerCopilotUsageUi } from './copilot-usage-ui.ts'
import { registerContextEvidenceUi } from './context-evidence-ui.ts'
import { registerReplayRecoveryUi } from './replay-recovery-ui.ts'
import { copyAuthorizationCode } from './authorization-code-clipboard.ts'
export { copyAuthorizationCode }
export { GitHubCopilotModelPreferencesPanel } from './model-preferences-card.ts'

export const inject = ['remote', 'slots']

function registerUi(ctx: ClientContext): () => void {
  const surfaces = createAccountSurfaces()
  // Native namespace lookups create traced proxies; capture once per registration.
  const remote = ctx.remote.githubCopilot
  const accountsRemote = ctx.remote.githubCopilotAccounts
  const searchModelControl = createElement(NativeSearchModelConnectionCard, { ctx })
  const localeCandidate: unknown = ctx.get('locale')
  const localeReader = isLocaleReader(localeCandidate) ? localeCandidate : undefined
  const disposeCredentials = ctx.remote.$on('credentials/reference-updated', () => surfaces.invalidate())
  const disposeReset = ctx.on('connection/reset', () => surfaces.invalidate())
  let active = true
  let footerActive = false
  let settingsSectionActive = false
  let disposeFallback: (() => void) | undefined

  const syncFallback = (): void => {
    if (active && settingsSectionActive && !footerActive) {
      if (disposeFallback === undefined) {
        const seat: AccountSurfaceSeat = { kind: 'settings', active: true }
        const dispose = ctx.slots.register({
          name: 'settings.section',
          id: 'github-copilot',
          order: 11,
          label: 'GitHub Copilot',
        }, () => createElement(GitHubCopilotAccountSurface, { surfaces, seat, remote, accountsRemote, searchModelControl, localeReader }))
        disposeFallback = () => { surfaces.revoke(seat); dispose() }
      }
      return
    }
    disposeFallback?.()
    disposeFallback = undefined
  }

  const disposeProviderCardInjection = ctx.slots.inject('settings.models.provider-card', () => {
    const seat: AccountSurfaceSeat = { kind: 'provider', active: true }
    const dispose = ctx.slots.register({
      name: 'settings.models.provider-card',
      key: 'llm-pi-ai',
    }, (props: ProviderCardExtrasOwnerProps) => {
      if (!props.configured && props.provider.provider === GITHUB_COPILOT_PROVIDER_ID && props.provider.settingsNs === 'llm-pi-ai') {
        return createElement('p', { role: 'note', 'data-dsh-github-copilot-native-add-warning': true, style: nativeCaptionStyle },
          'Use the GitHub Copilot account panel to sign in or switch the canonical account. The native GitHub Copilot provider uses that account for future requests; this plugin does not add a second model provider.')
      }
      return createElement(GitHubCopilotAccountSurface, {
        surfaces, seat, remote, accountsRemote, searchModelControl, eligible: isGitHubCopilotAccountRow(props), localeReader,
      })
    })
    return () => { surfaces.revoke(seat); dispose() }
  })

  let disposeFooterInjection: () => void = () => {}
  const reportFooterUnavailable = () => ctx.logger.warn('[github-copilot] COPILOT_PREVIEW_FOOTER_UNAVAILABLE')
  try {
    disposeFooterInjection = ctx.slots.inject('settings.models.footer', () => {
      const seat: AccountSurfaceSeat = { kind: 'footer', active: true }
      let dispose: () => void
      try {
        const spec = ctx.slots.spec?.('settings.models.footer')
        if (spec?.kind !== 'list' || spec.scope !== 'root') {
          reportFooterUnavailable()
          return () => {}
        }
        dispose = ctx.slots.register({
          name: 'settings.models.footer',
          id: GITHUB_COPILOT_PREVIEW_PROVIDER_ID,
          order: 10,
        }, () => createElement(GitHubCopilotAccountSurface, { surfaces, seat, remote, accountsRemote, searchModelControl, localeReader }))
      } catch {
        // Do not withdraw working fallback authorization until footer registration succeeds.
        reportFooterUnavailable()
        return () => {}
      }
      footerActive = true
      syncFallback()
      let removed = false
      return () => {
        if (removed) return
        removed = true
        surfaces.revoke(seat)
        dispose()
        footerActive = false
        syncFallback()
      }
    })
  } catch {
    reportFooterUnavailable()
  }

  // Register after the optional footer so a supported surface has only one owner.
  const disposeSettingsSectionInjection = ctx.slots.inject('settings.section', () => {
    settingsSectionActive = true
    syncFallback()
    return () => {
      settingsSectionActive = false
      syncFallback()
    }
  })

  return () => {
    active = false
    surfaces.dispose()
    disposeCredentials()
    disposeReset()
    disposeFooterInjection()
    disposeProviderCardInjection()
    disposeSettingsSectionInjection()
    disposeFallback?.()
  }
}

export function CopilotPluginSettingsPage(props: {
  searchModelControl?: ReactElement
}) {
  return createElement('div', { 'data-dsh-github-copilot-plugin-settings': true },
    props.searchModelControl ?? createElement('p', { style: nativeCaptionStyle },
      'GitHub Copilot account, model sync, and search model settings are managed in Models → GitHub Copilot → Manage.'))
}
function NativeSearchModelConnectionCard({ ctx }: { ctx: ClientContext }): ReactElement {
  const [services, setServices] = useState<{
    settings: ClientContext['remote']['settings']
    search: ClientContext['remote']['githubCopilotNativeSearch']
  }>()
  useEffect(() => {
    let active = true
    const injection = ctx.inject(['remote.settings', 'remote.githubCopilotNativeSearch'], scope => {
      const captured = { settings: scope.remote.settings, search: scope.remote.githubCopilotNativeSearch }
      if (active) setServices(captured)
      return () => { if (active) setServices(undefined) }
    })
    return () => { active = false; void injection.dispose() }
  }, [ctx])
  return services ? createElement(NativeSearchModelCard, services)
    : createElement('p', { role: 'status', style: nativeCaptionStyle }, 'Copilot search model settings are unavailable.')
}
/** Optional plugin settings must never hold account authorization UI in waiting. */
function registerPluginSettingsUi(ctx: ClientContext): () => void {
  let active = true
  let bundleActive = false
  let footerReady = false
  let sectionActive = false
  let footerSeat: (() => void) | undefined
  let fallback: (() => void) | undefined
  const render = () => createElement(CopilotPluginSettingsPage)
  const syncFallback = () => {
    if (active && footerReady && !bundleActive && footerSeat === undefined) {
      try {
        footerSeat = ctx.slots.register({
          name: 'settings.models.footer', id: 'github-copilot-options', order: 20,
        }, render)
      } catch {
        ctx.logger.warn('[github-copilot] COPILOT_SETTINGS_FOOTER_UNAVAILABLE')
      }
    } else if ((!active || !footerReady || bundleActive) && footerSeat !== undefined) {
      footerSeat()
      footerSeat = undefined
    }
    if (active && sectionActive && !bundleActive && footerSeat === undefined) {
      fallback ??= ctx.slots.register({
        name: 'settings.section', id: 'github-copilot-options', order: 12, label: 'GitHub Copilot options',
      }, render)
    } else {
      fallback?.()
      fallback = undefined
    }
  }
  let bundle: () => void = () => {}
  try {
    bundle = ctx.slots.inject('plugins.bundle.config', () => {
      const spec = ctx.slots.spec?.('plugins.bundle.config')
      if (spec?.kind !== 'keyed' || spec.scope !== 'root') {
        ctx.logger.warn('[github-copilot] COPILOT_SETTINGS_BUNDLE_UNAVAILABLE')
        return () => {}
      }
      let dispose: () => void
      try {
        dispose = ctx.slots.register({
          name: 'plugins.bundle.config', key: 'dsh-github-copilot',
        }, ({ view }) => view === 'page' ? render() : null)
      } catch {
        ctx.logger.warn('[github-copilot] COPILOT_SETTINGS_BUNDLE_UNAVAILABLE')
        return () => {}
      }
      bundleActive = true
      syncFallback()
      return () => {
        dispose()
        bundleActive = false
        syncFallback()
      }
    })
  } catch {
    ctx.logger.warn('[github-copilot] COPILOT_SETTINGS_BUNDLE_UNAVAILABLE')
  }
  let footer: () => void = () => {}
  try {
    footer = ctx.slots.inject('settings.models.footer', () => {
      const spec = ctx.slots.spec?.('settings.models.footer')
      if (spec?.kind !== 'list' || spec.scope !== 'root') return () => {}
      footerReady = true
      syncFallback()
      return () => {
        footerReady = false
        syncFallback()
      }
    })
  } catch { ctx.logger.warn('[github-copilot] COPILOT_SETTINGS_FOOTER_UNAVAILABLE') }
  const section = ctx.slots.inject('settings.section', () => {
    sectionActive = true
    syncFallback()
    return () => { sectionActive = false; syncFallback() }
  })
  return () => {
    active = false
    bundle()
    footer()
    section()
    footerSeat?.()
    fallback?.()
  }
}

/** Mount the plugin-owned Remote namespace and register the Models card seat. */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  const disposeRemote = await ctx.remote.$mount(githubCopilotRemote)
  const ui = ctx.inject(['remote.githubCopilot', 'remote.githubCopilotAccounts', 'slots'], registerUi)
  try {
    await ui
  } catch (error) {
    await ui.dispose()
    await disposeRemote()
    throw error
  }
  const settingsUi = ctx.inject(['slots'], registerPluginSettingsUi)
  const usageUi = ctx.inject(['remote.githubCopilotUsage', 'slots'], registerCopilotUsageUi)
  const contextUi = ctx.inject(['remote', 'slots'], registerContextEvidenceUi)
  const recoveryUi = ctx.inject(['remote.githubCopilotReplayRecovery', 'remote.githubCopilotSessionContinuation', 'slots'], registerReplayRecoveryUi)
  const accountUsageUi = ctx.inject(['remote.githubCopilotTurnSelection', 'remote.githubCopilotSessionAccount', 'slots'], scope => installAccountUsagePresentation({
    slots: scope.slots,
    remote: scope.remote,
    locale: scope.get('locale'),
    diagnostic: code => scope.logger.warn(`[github-copilot] ${code}`),
  }))
  const accountUsageProjections = ctx.inject(['uiConversation', 'slots'], scope => installAccountUsageProjections({
    uiConversation: scope.get('uiConversation'),
    diagnostic: code => scope.logger.warn(`[github-copilot] ${code}`),
  }))
  return async () => {
    await accountUsageProjections.dispose()
    await accountUsageUi.dispose()
    await recoveryUi.dispose()
    await contextUi.dispose()
    await usageUi.dispose()
    await settingsUi.dispose()
    await ui.dispose()
    await disposeRemote()
  }
}
