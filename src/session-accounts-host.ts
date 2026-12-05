import type { Context } from '@deepseek-ai/cordis'
import { copilotAccountKey } from './account-model-auth.ts'
import { createGitHubCopilotCredentialStore, observeCopilotNativeRefresh } from './copilot-auth.ts'
import { normalizeGitHubCopilotOAuthCredential } from './copilot-grant.ts'
import { GITHUB_COPILOT_CREDENTIAL_KEY, GITHUB_COPILOT_PROVIDER_ID } from './copilot-identity.ts'
import { captureNativeCopilot } from './native-copilot-access.ts'
import type { NativeCopilotSnapshot } from './native-copilot-access.ts'
import { SessionAccountTurns, parseSessionAccounts, resolveSessionAccount, SESSION_ACCOUNTS_MAX } from './session-accounts.ts'
import type { SessionAccountSelection, TurnAccountEvidence } from './session-accounts.ts'
import type { CopilotAccountBinding, CopilotAccountIdentity, CopilotAccountLease } from './copilot-accounts-types.ts'
import { readSettingsNamespace } from './settings-reader.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { githubCopilotSessionAccounts: SessionAccountsHost }
}
interface SessionOwner { readonly session: { readonly id: string } }
interface NativeTurnEvidence {
  readonly session: SessionOwner['session']
  readonly turn: number
  readonly signal: AbortSignal
  readonly accountId: string
  readonly accountKey: string
  readonly models: Set<string>
  deliveredModel?: string
  initialIdentity?: CopilotAccountIdentity
  verifiedAccountKey?: string
  verifiedAccess?: string
  verifiedExpires?: number
  verifiedEnterpriseUrl?: string
  verifiedEntitlements?: string
  credentialEpoch: number
  verifiedCredentialEpoch: number
  valid: boolean
  ended: boolean
  delivered: boolean
  ownsAdmission: boolean
  route?: NativeCopilotSnapshot
  qualification?: Promise<void>
  credentialCheck?: Promise<void>
}

/** Host-only routing owner; credentials remain in the existing account service. */
export class SessionAccountsHost {
  private readonly history = new Map<object, Map<number, TurnAccountEvidence>>()
  readonly turns = new SessionAccountTurns(this.history)
  private readonly nativeAccountTurns = new SessionAccountTurns(this.history)
  private readonly leases = new Map<object, CopilotAccountLease>()
  private readonly nativeTurns = new Map<object, NativeTurnEvidence>()
  private readonly nativeSignals = new WeakMap<AbortSignal, NativeTurnEvidence>()
  private readonly settlingNativeTurns = new Map<object, Map<number, NativeTurnEvidence>>()
  constructor(private readonly ctx: Context) {}
  selected(agent: SessionOwner): SessionAccountSelection {
    const settings = readSettingsNamespace(this.ctx, 'github-copilot')
    if (typeof settings !== 'object' || settings === null) throw new Error('COPILOT_SESSION_ACCOUNTS_SETTINGS_UNAVAILABLE')
    const preferences = parseSessionAccounts('sessionAccounts' in settings ? settings.sessionAccounts : undefined)
    const global = this.ctx.get('githubCopilotAccounts')?.host.capture().accountId
    if (!global) throw new Error('COPILOT_SESSION_ACCOUNTS_UNAVAILABLE')
    return resolveSessionAccount(agent.session.id, preferences, global)
  }
  admit(agent: SessionOwner, turn: number, signal: AbortSignal): CopilotAccountBinding {
    const existing = this.turns.current(agent.session)
    const selected = existing ?? this.selected(agent)
    if (existing) {
      const admission = this.turns.admit(agent.session, turn, signal, selected)
      return this.bindingForAccount(admission.accountId)
    }
    if (this.leases.size >= SESSION_ACCOUNTS_MAX) throw new Error('COPILOT_SESSION_ACCOUNTS_LIMIT')
    const lease = this.ctx.get('githubCopilotAccounts')?.host.acquire(undefined, true, selected.accountId)
    if (!lease) throw new Error('COPILOT_SESSION_ACCOUNTS_UNAVAILABLE')
    try {
      this.turns.admit(agent.session, turn, signal, selected)
      this.leases.set(agent.session, lease)
      this.captureIdentity(signal, selected.accountId)
      return lease.binding
    } catch (error) { lease.release(); throw error }
  }
  admitNative(agent: SessionOwner, turn: number, signal: AbortSignal, accountId: string, model: string): void {
    let binding: CopilotAccountBinding
    try { binding = this.bindingForAccount(accountId) } catch {
      this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_UNAVAILABLE')
      return
    }
    const existing = this.nativeTurns.get(agent.session)
    if (existing) {
      if (existing.turn === turn && existing.signal === signal && existing.accountId === binding.accountId) {
        if (!existing.models.has(model)) {
          existing.models.add(model)
          if (existing.valid && existing.route && !existing.route.accountModelIds?.has(model)) {
            this.invalidateNative(existing)
            this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_UNPROVEN')
          }
        }
        return
      }
      this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_TURN_CONFLICT')
      return
    }
    if (this.nativeSignals.has(signal)) {
      this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_SIGNAL_CONFLICT')
      return
    }
    if (this.nativeTurns.size >= SESSION_ACCOUNTS_MAX) {
      this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_LIMIT')
      return
    }
    const staleSettling = this.settlingNativeTurns.get(agent.session)?.get(turn)
    if (staleSettling) this.invalidateNative(staleSettling)
    const initialIdentity = this.ctx.get('githubCopilotAccounts')?.host.cachedIdentity(binding.accountId)
    const evidence: NativeTurnEvidence = {
      session: agent.session, turn, signal, accountId: binding.accountId, accountKey: binding.key,
      models: new Set([model]), initialIdentity: initialIdentity ? Object.freeze({ ...initialIdentity }) : undefined,
      credentialEpoch: 0, verifiedCredentialEpoch: 0, valid: true, ended: false, delivered: false, ownsAdmission: false,
    }
    this.nativeTurns.set(agent.session, evidence)
    this.nativeSignals.set(signal, evidence)
    evidence.qualification = this.qualifyNative(evidence)
  }
  private nativeCurrent(evidence: NativeTurnEvidence): boolean {
    return evidence.valid && !evidence.signal.aborted && !evidence.ended
      && this.nativeTurns.get(evidence.session) === evidence
      && this.nativeSignals.get(evidence.signal) === evidence
  }
  private nativeSettleable(evidence: NativeTurnEvidence): boolean {
    if (!evidence.valid || evidence.signal.aborted) return false
    if (!evidence.ended) {
      return this.nativeTurns.get(evidence.session) === evidence && this.nativeSignals.get(evidence.signal) === evidence
    }
    return evidence.delivered && this.settlingNativeTurns.get(evidence.session)?.get(evidence.turn) === evidence
  }
  private invalidateNative(evidence: NativeTurnEvidence): void {
    evidence.valid = false
    this.clearSettlingNative(evidence)
    if (evidence.ownsAdmission) {
      this.nativeAccountTurns.end(evidence.session, evidence.turn)
      evidence.ownsAdmission = false
    }
  }
  private clearSettlingNative(evidence: NativeTurnEvidence): void {
    const turns = this.settlingNativeTurns.get(evidence.session)
    if (turns?.get(evidence.turn) !== evidence) return
    turns.delete(evidence.turn)
    if (turns.size === 0) this.settlingNativeTurns.delete(evidence.session)
  }
  private finalizeSettledNative(evidence: NativeTurnEvidence): void {
    if (!evidence.ended) return
    if (evidence.ownsAdmission) {
      this.nativeAccountTurns.end(evidence.session, evidence.turn)
      evidence.ownsAdmission = false
    }
    this.clearSettlingNative(evidence)
  }
  private async qualifyNative(evidence: NativeTurnEvidence): Promise<void> {
    try {
      const accounts = this.ctx.get('githubCopilotAccounts')
      if (!accounts) throw new Error('COPILOT_SESSION_ACCOUNTS_UNAVAILABLE')
      const epochBefore = evidence.credentialEpoch
      const [route, credential, matches] = await Promise.all([
        captureNativeCopilot(this.ctx),
        createGitHubCopilotCredentialStore(this.ctx).read(GITHUB_COPILOT_PROVIDER_ID),
        accounts.host.nativeCredentialMatches(evidence.accountId),
      ])
      if (!this.nativeSettleable(evidence)) return
      if (!matches) {
        this.invalidateNative(evidence)
        this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_MISMATCH')
        return
      }
      if (!route || credential?.type !== 'oauth'
        || ![...evidence.models].every(model => route.accountModelIds?.has(model) === true)) {
        this.invalidateNative(evidence)
        this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_UNPROVEN')
        return
      }
      const normalizedCredential = normalizeGitHubCopilotOAuthCredential(credential)
      const verifiedKey = copilotAccountKey(normalizedCredential)
      const entitlementsOf = (grant: ReturnType<typeof normalizeGitHubCopilotOAuthCredential>) =>
        grant.availableModelIds === undefined ? undefined : JSON.stringify([...grant.availableModelIds].sort())
      if (evidence.credentialEpoch !== epochBefore) {
        if (evidence.credentialCheck !== undefined) {
          await evidence.credentialCheck
          if (!this.nativeSettleable(evidence)) return
        } else {
          this.invalidateNative(evidence)
          this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_MISMATCH')
          return
        }
      }
      let verifiedGrant = normalizedCredential
      let verifiedEpoch = evidence.credentialEpoch
      while (true) {
        if (verifiedEpoch !== epochBefore) {
          const rechecked = await createGitHubCopilotCredentialStore(this.ctx).read(GITHUB_COPILOT_PROVIDER_ID)
          if (!this.nativeSettleable(evidence)) return
          if (rechecked?.type !== 'oauth') {
            this.invalidateNative(evidence)
            this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_MISMATCH')
            return
          }
          const nextGrant = normalizeGitHubCopilotOAuthCredential(rechecked)
          if (copilotAccountKey(nextGrant) !== verifiedKey
            || nextGrant.enterpriseUrl !== normalizedCredential.enterpriseUrl
            || entitlementsOf(nextGrant) !== entitlementsOf(normalizedCredential)
            || !(await accounts.host.nativeCredentialMatches(evidence.accountId))) {
            this.invalidateNative(evidence)
            this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_MISMATCH')
            return
          }
          if (!this.nativeSettleable(evidence)) return
          verifiedGrant = nextGrant
        }
        if (evidence.credentialEpoch === verifiedEpoch) break
        if (evidence.credentialCheck !== undefined) {
          await evidence.credentialCheck
          if (!this.nativeSettleable(evidence)) return
        }
        verifiedEpoch = evidence.credentialEpoch
      }
      evidence.verifiedAccountKey = verifiedKey
      evidence.verifiedAccess = verifiedGrant.access
      evidence.verifiedExpires = verifiedGrant.expires
      evidence.verifiedEnterpriseUrl = verifiedGrant.enterpriseUrl
      evidence.verifiedEntitlements = entitlementsOf(verifiedGrant)
      evidence.verifiedCredentialEpoch = verifiedEpoch
      route.assertCurrent()
      this.nativeAccountTurns.admit(evidence.session, evidence.turn, evidence.signal,
        { accountId: evidence.accountId, source: 'global' })
      evidence.ownsAdmission = true
      evidence.route = route
      if (evidence.initialIdentity) {
        this.nativeAccountTurns.captureIdentity(evidence.signal, evidence.initialIdentity)
      }
      if (!evidence.ended) {
        this.captureIdentity(evidence.signal, evidence.accountId, () => this.nativeCurrent(evidence), this.nativeAccountTurns)
      }
      this.recordNativeEvidence(evidence)
      if (evidence.ended && evidence.credentialEpoch === evidence.verifiedCredentialEpoch) {
        this.finalizeSettledNative(evidence)
      }
    } catch {
      if (this.nativeSettleable(evidence)) {
        this.invalidateNative(evidence)
        this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_UNAVAILABLE')
      }
    }
  }
  private recordNativeEvidence(evidence: NativeTurnEvidence): void {
    if (!this.nativeSettleable(evidence) || !evidence.delivered || !evidence.route
      || evidence.credentialEpoch !== evidence.verifiedCredentialEpoch
      || this.nativeAccountTurns.forSignal(evidence.signal)?.turn !== evidence.turn) return
    if (evidence.deliveredModel !== undefined && !evidence.route.accountModelIds?.has(evidence.deliveredModel)) {
      this.invalidateNative(evidence)
      this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_UNPROVEN')
      return
    }
    try {
      evidence.route.assertCurrent()
      const identity = this.ctx.get('githubCopilotAccounts')?.host.cachedIdentity(evidence.accountId) ?? evidence.initialIdentity
      this.nativeAccountTurns.recordSignal(evidence.signal, identity)
    } catch {
      this.invalidateNative(evidence)
      this.ctx.logger.warn('[github-copilot] %s', 'COPILOT_NATIVE_ACCOUNT_EVIDENCE_UNAVAILABLE')
    }
  }
  recordNativeRequest(signal: AbortSignal, sessionId: string, model: string): void {
    const evidence = this.nativeSignals.get(signal)
    if (!evidence || !this.nativeCurrent(evidence) || evidence.session.id !== sessionId || !evidence.models.has(model)) return
    evidence.delivered = true
    evidence.deliveredModel ??= model
    this.recordNativeEvidence(evidence)
  }
  private sameAccessRefresh(
    previous: { readonly access: string; readonly expires: number },
    stored: { readonly access: string; readonly expires: number },
  ): boolean {
    return stored.access !== previous.access && stored.expires > previous.expires && stored.expires > Date.now()
  }
  private verifySameAccountRefresh(evidence: NativeTurnEvidence, expectedKey: string, epoch: number): void {
    const check = (async () => {
      try {
        const accounts = this.ctx.get('githubCopilotAccounts')
        const stored = await createGitHubCopilotCredentialStore(this.ctx).read(GITHUB_COPILOT_PROVIDER_ID)
        if (!this.nativeSettleable(evidence)) return
        if (stored?.type !== 'oauth') {
          this.invalidateNative(evidence)
          return
        }
        const nextGrant = normalizeGitHubCopilotOAuthCredential(stored)
        const nextEntitlements = nextGrant.availableModelIds === undefined
          ? undefined : JSON.stringify([...nextGrant.availableModelIds].sort())
        if (copilotAccountKey(nextGrant) !== expectedKey
          || nextGrant.enterpriseUrl !== evidence.verifiedEnterpriseUrl
          || nextEntitlements !== evidence.verifiedEntitlements
          || evidence.verifiedAccess === undefined || evidence.verifiedExpires === undefined
          || !this.sameAccessRefresh({ access: evidence.verifiedAccess, expires: evidence.verifiedExpires }, nextGrant)
          || !accounts || !(await accounts.host.nativeCredentialMatches(evidence.accountId))) {
          this.invalidateNative(evidence)
          return
        }
        if (!this.nativeSettleable(evidence)) return
        if (epoch > evidence.verifiedCredentialEpoch) {
          evidence.verifiedAccess = nextGrant.access
          evidence.verifiedExpires = nextGrant.expires
          evidence.verifiedCredentialEpoch = epoch
        }
        if (evidence.credentialEpoch === evidence.verifiedCredentialEpoch && evidence.delivered) {
          this.recordNativeEvidence(evidence)
          this.finalizeSettledNative(evidence)
        }
      } catch {
        if (this.nativeSettleable(evidence)) this.invalidateNative(evidence)
      }
    })()
    evidence.credentialCheck = check
  }
  private readonly refreshListener = Symbol('session-accounts-host')
  credentialChanged(key: string): void {
    const refresh = observeCopilotNativeRefresh(this.ctx, key, undefined, this.refreshListener)
    const active = new Set<NativeTurnEvidence>(this.nativeTurns.values())
    for (const turns of this.settlingNativeTurns.values()) for (const evidence of turns.values()) active.add(evidence)
    for (const evidence of active) {
      if (!evidence.valid || (key !== GITHUB_COPILOT_CREDENTIAL_KEY && key !== evidence.accountKey)) continue
      if (refresh !== undefined) {
        const epoch = ++evidence.credentialEpoch
        const check = refresh.then(async committed => {
          if (!committed) {
            if (evidence.valid) this.invalidateNative(evidence)
            return
          }
          if (!this.nativeSettleable(evidence)) return
          try {
            const latest = await createGitHubCopilotCredentialStore(this.ctx).read(GITHUB_COPILOT_PROVIDER_ID)
            if (latest?.type === 'oauth') {
              const grant = normalizeGitHubCopilotOAuthCredential(latest)
              if (evidence.verifiedAccountKey !== undefined && copilotAccountKey(grant) === evidence.verifiedAccountKey) {
                evidence.verifiedAccess = grant.access
                evidence.verifiedExpires = grant.expires
              }
            }
          } catch { /* Certified commit already validated the same account and endpoint. */ }
          if (!this.nativeSettleable(evidence)) return
          if (epoch > evidence.verifiedCredentialEpoch) evidence.verifiedCredentialEpoch = epoch
          if (evidence.credentialEpoch === evidence.verifiedCredentialEpoch && evidence.delivered) {
            this.recordNativeEvidence(evidence)
            this.finalizeSettledNative(evidence)
          }
        })
        evidence.credentialCheck = check
        continue
      }
      if (key === GITHUB_COPILOT_CREDENTIAL_KEY && evidence.verifiedAccountKey !== undefined) {
        // Native llm-pi-ai refreshes bypass the plugin store; defer invalidation until
        // the canonical record's refresh token + enterprise host can be re-verified.
        const epoch = ++evidence.credentialEpoch
        this.verifySameAccountRefresh(evidence, evidence.verifiedAccountKey, epoch)
        continue
      }
      this.invalidateNative(evidence)
    }
  }
  async awaitNativeEvidence(session: object, turn: number): Promise<void> {
    for (let pass = 0; pass < 4; pass++) {
      const active = this.nativeTurns.get(session)
      const settling = this.settlingNativeTurns.get(session)?.get(turn)
      const candidate = active?.turn === turn ? active : settling
      if (!candidate) return
      const qualification = candidate.qualification
      const credentialCheck = candidate.credentialCheck
      if (!qualification && !credentialCheck) return
      if (qualification) await qualification
      if (credentialCheck) await credentialCheck
      if (candidate.qualification === qualification && candidate.credentialCheck === credentialCheck) return
    }
  }
  end(session: object, turn: number): void {
    const native = this.nativeTurns.get(session)
    if (native?.turn === turn) {
      this.nativeSignals.delete(native.signal)
      this.nativeTurns.delete(session)
      const pendingQualification = !native.ownsAdmission && native.qualification !== undefined
      const pendingCredentialCheck = native.ownsAdmission && native.credentialEpoch !== native.verifiedCredentialEpoch
        && native.credentialCheck !== undefined
      if (native.valid && !native.signal.aborted && native.delivered && (pendingQualification || pendingCredentialCheck)) {
        // Real ordinary native chunks were already delivered during the active turn;
        // let the already in-flight qualification or refresh check settle without extending the active lease.
        native.ended = true
        let turns = this.settlingNativeTurns.get(session)
        if (!turns) {
          turns = new Map()
          this.settlingNativeTurns.set(session, turns)
          if (this.settlingNativeTurns.size > 64) {
            const oldest = this.settlingNativeTurns.keys().next().value!
            for (const stale of this.settlingNativeTurns.get(oldest)?.values() ?? []) this.invalidateNative(stale)
            this.settlingNativeTurns.delete(oldest)
          }
        }
        turns.set(turn, native)
      } else {
        this.invalidateNative(native)
      }
    }
    if (this.turns.current(session)?.turn !== turn) return
    this.leases.get(session)?.release()
    this.leases.delete(session)
    this.turns.end(session, turn)
  }
  remove(session: object): void {
    const native = this.nativeTurns.get(session)
    if (native) {
      this.invalidateNative(native)
      this.nativeSignals.delete(native.signal)
      this.nativeTurns.delete(session)
    }
    for (const settling of this.settlingNativeTurns.get(session)?.values() ?? []) this.invalidateNative(settling)
    this.settlingNativeTurns.delete(session)
    this.nativeAccountTurns.remove(session)
    this.leases.get(session)?.release()
    this.leases.delete(session)
    this.turns.remove(session)
  }
  dispose(): void {
    for (const native of this.nativeTurns.values()) {
      this.invalidateNative(native)
      this.nativeSignals.delete(native.signal)
    }
    this.nativeTurns.clear()
    for (const turns of this.settlingNativeTurns.values()) {
      for (const settling of turns.values()) this.invalidateNative(settling)
    }
    this.settlingNativeTurns.clear()
    this.nativeAccountTurns.clear()
    for (const lease of this.leases.values()) lease.release()
    this.leases.clear()
    this.turns.clear()
  }
  bindingForAccount(accountId: string): CopilotAccountBinding {
    const accounts = this.ctx.get('githubCopilotAccounts')
    if (!accounts) throw new Error('COPILOT_SESSION_ACCOUNTS_UNAVAILABLE')
    return accounts.host.captureAccount(accountId)
  }
  private captureIdentity(
    signal: AbortSignal, accountId: string, eligible: () => boolean = () => true, turns = this.turns,
  ): void {
    const accounts = this.ctx.get('githubCopilotAccounts')
    if (!accounts) throw new Error('COPILOT_SESSION_ACCOUNTS_UNAVAILABLE')
    const cached = accounts.host.cachedIdentity(accountId)
    if (cached) {
      if (eligible()) turns.captureIdentity(signal, cached)
      return
    }
    const admission = turns.forSignal(signal)
    // Non-forcing, account-bound lookup never delays native model delivery.
    void accounts.host.ensureIdentityFor(accountId).then(view => {
      if (turns.forSignal(signal) !== admission || signal.aborted || !eligible()) return
      if (view.state === 'error') {
        this.ctx.logger.warn('[github-copilot] %s', view.diagnostic ?? 'COPILOT_ACCOUNTS_IDENTITY_UNAVAILABLE')
        return
      }
      const identity = accounts.host.cachedIdentity(accountId)
      if (identity) turns.captureIdentity(signal, identity)
    }, () => {
      if (turns.forSignal(signal) === admission && !signal.aborted && eligible()) {
        this.ctx.logger.warn('[github-copilot] COPILOT_ACCOUNTS_IDENTITY_UNAVAILABLE')
      }
    })
  }
  recordRequest(signal?: AbortSignal): void {
    const admission = signal === undefined ? undefined : this.turns.forSignal(signal)
    if (admission && signal) this.turns.recordSignal(signal,
      this.ctx.get('githubCopilotAccounts')?.host.cachedIdentity(admission.accountId))
  }
  requestBinding(signal?: AbortSignal): CopilotAccountBinding {
    const exact = signal === undefined ? undefined : this.turns.forSignal(signal)
    if (exact) return this.bindingForAccount(exact.accountId)
    const agents = this.ctx.get('agents')
    const agent = typeof agents?.currentInitiator === 'function' ? agents.currentInitiator() : undefined
    if (agent) {
      const admitted = this.turns.current(agent.session)
      if (admitted) return this.bindingForAccount(admitted.accountId)
      return this.bindingForAccount(this.selected(agent).accountId)
    }
    const binding = this.ctx.get('githubCopilotAccounts')?.host.capture()
    if (!binding) throw new Error('COPILOT_SESSION_ACCOUNTS_UNAVAILABLE')
    return this.bindingForAccount(binding.accountId)
  }
  async set(agent: SessionOwner, accountId: string | null, revision: number): Promise<void> {
    const accounts = this.ctx.get('githubCopilotAccounts')
    if (!accounts) throw new Error('COPILOT_SESSION_ACCOUNTS_UNAVAILABLE')
    if (accountId !== null) {
      const binding = this.bindingForAccount(accountId)
      await accounts.host.validateAccount(binding)
    }
    const settings = this.ctx.get('settings')
    if (!settings) throw new Error('COPILOT_SESSION_ACCOUNTS_SETTINGS_UNAVAILABLE')
    const descriptor = settings.describe({ redactSecrets: true }).find(row => row.ns === 'github-copilot')
    if (!descriptor || descriptor.revision !== revision) throw new Error('COPILOT_ACCOUNTS_CONFLICT')
    const value: unknown = descriptor.value
    const previous = parseSessionAccounts(typeof value === 'object' && value !== null && 'sessionAccounts' in value ? value.sessionAccounts : undefined)
    const next = previous.filter(row => row.sessionId !== agent.session.id)
    if (accountId !== null) next.push({ sessionId: agent.session.id, accountId })
    if (next.length > SESSION_ACCOUNTS_MAX) throw new Error('COPILOT_SESSION_ACCOUNTS_LIMIT')
    await settings.mutate('github-copilot', [{ op: 'set', path: ['sessionAccounts'], value: next }], revision)
    const actual = this.selected(agent)
    if (actual.source !== (accountId === null ? 'global' : 'session')
      || accountId !== null && actual.accountId !== accountId) throw new Error('COPILOT_SESSION_ACCOUNTS_COMMIT_UNCERTAIN')
  }
}
