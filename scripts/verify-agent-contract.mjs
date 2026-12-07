import { access, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateIterationReview } from './iteration-review.mjs'
import { hasValidSkillFrontmatter } from './reflect.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function verifyReflectionSkillFrontmatter(skillPath, skillText) {
  if (!hasValidSkillFrontmatter(skillText)) {
    throw new Error(`Agent contract: self-reflection harness skill ${skillPath} must have valid YAML frontmatter`)
  }
}

export function verifyCurrentCoreTemplate(template, release) {
  const targets = [...template.matchAll(/All Windows\/Linux exact current DSH (\S+) tagged-source/g)]
  if (targets.length !== 1 || targets[0][1] !== release) {
    throw new Error('Agent contract: current-Core PR template must match package engines.dsh exactly once')
  }
}

export function verifyCurrentCoreDocument(text, release) {
  const targets = [...text.matchAll(/^Current source target: official DSH `([^`]+)`/gm)]
  if (targets.length !== 1 || targets[0][1] !== release) {
    throw new Error('Agent contract: current-Core document must match package engines.dsh exactly once')
  }
}

export function verifyDocumentationReview(policy, template, workflow) {
  if (policy?.implementation !== 'scripts/verify-documentation-impact.mjs'
    || JSON.stringify(policy.impact) !== JSON.stringify(['user-facing', 'unchanged'])
    || JSON.stringify(policy.requiredDocuments) !== JSON.stringify(['README.md', 'README.zh.md', 'docs/*.md'])
    || policy.detailsRequired !== true || policy.versionOnlyInsufficient !== true
    || JSON.stringify(policy.deliveryClasses) !== JSON.stringify(['repository-only', 'plugin-update', 'explicit-plugin-artifact', 'release-recovery'])
    || policy.rerunOnBodyEdit !== true || policy.semanticReview !== 'agent-or-human-required'
    || !template.includes('### Documentation impact') || !template.includes('- Behavior:')
    || !template.includes('- Docs:') || !template.includes('- Details:')
    || !template.includes('## Release delivery') || !template.includes('- Classification:')
    || !template.includes('- Authorization:')
    || !workflow.includes('types: [opened, synchronize, reopened, edited]')
    || !workflow.includes('node scripts/verify-documentation-impact.mjs')
    || !workflow.includes('needs: [verify, published-adapter, documentation-impact]')
    || !workflow.includes('test "$DOCUMENTATION_RESULT" = success')) {
    throw new Error('Agent contract: documentation impact review or CI gate is missing')
  }
}

export function verifyCurrentTaskStatus(contract) {
  const statuses = {
    autointent: 'retired-legacy-only',
    autorouting: 'retired-legacy-only',
    models: 'native-selection-managed-route-no-plugin-auto-or-follow',
    search: 'native-web-canonical-backend-legacy-router-retired',
    client: 'native-controls-legacy-router-not-mounted',
  }
  if (Object.entries(statuses).some(([name, status]) => {
    const task = contract.tasks?.[name]
    return task?.runtimeStatus !== status || typeof task.riskContext !== 'string'
      || !task.riskContext.toLowerCase().includes('historical')
  })
    || typeof contract.tasks?.continuation?.accountUiBoundary !== 'string'
    || !contract.tasks.continuation.accountUiBoundary.includes('no add-only OAuth entry in Chat')
    || !contract.tasks.continuation.accountUiBoundary.includes('no new-Session default in Models')
    || !contract.tasks.search.read?.includes('src/native-copilot-search.ts')
    || !contract.tasks.search.tests?.includes('tests/native-copilot-search.spec.ts')
    || !contract.tasks.client.read?.includes('src/native-search-model-card.ts')) {
    throw new Error('Agent contract: current task status and historical routing boundaries must remain explicit')
  }
}

export function extractRuntimeRegistrations(indexSource) {
  const registrations = new Set()
  const patterns = [
    /\b(install[A-Z][A-Za-z0-9_]*)\s*\(/g,
    /\b(create[A-Z][A-Za-z0-9_]*)\s*\(/g,
    /\bnew\s+([A-Z][A-Za-z0-9_]*)\s*\(/g,
    /\bplugin\(\s*([A-Za-z][A-Za-z0-9_]*)\b/g,
    /\b(assertDshCompatibility|ensureAuthorization)\s*\(/g,
  ]
  for (const pattern of patterns) {
    for (const match of indexSource.matchAll(pattern)) {
      const symbol = match[1]
      if (symbol === 'AuthorizationService') continue
      registrations.add(symbol)
    }
  }
  return [...registrations].sort()
}

export async function verifyPostInstallVerification(acceptance, indexSource, skillText, verifyFile, installSkillText) {
  const postInstall = acceptance?.postInstallVerification
  if (!postInstall || postInstall.skill !== '.github/skills/dsh-desktop-e2e/SKILL.md'
    || postInstall.installSkill !== '.github/skills/dsh-desktop-install/SKILL.md'
    || postInstall.runtimeEntrypoint !== 'src/index.ts'
    || postInstall.enforcedBy !== 'scripts/verify-agent-contract.mjs'
    || postInstall.idleTurnCheckBeforeRestart !== true
    || postInstall.requireStage4FollowThrough !== true
    || !Array.isArray(postInstall.retiredCompatRegistrations)
    || !Array.isArray(postInstall.capabilities) || postInstall.capabilities.length === 0) {
    throw new Error('Agent contract: postInstallVerification registry is missing or incomplete')
  }
  for (const [label, path, text] of [
    ['e2e skill', postInstall.skill, skillText],
    ['install skill', postInstall.installSkill, installSkillText],
  ]) {
    if (typeof text !== 'string' || !hasValidSkillFrontmatter(text)) {
      throw new Error(`Agent contract: postInstallVerification ${label} (${path}) must have valid YAML frontmatter`)
    }
    if (!text.includes('~/.dsh/sessions') || !text.includes('turn/start') || !text.includes('turn/end')
      || !text.includes('openTurn')) {
      throw new Error(`Agent contract: postInstallVerification ${label} (${path}) must document the pre-restart active-turn idle check`)
    }
    if (!text.includes('Stage 4') || !text.includes('acceptance.postInstallVerification.capabilities')) {
      throw new Error(`Agent contract: postInstallVerification ${label} (${path}) must document Stage 4 follow-through`)
    }
  }
  const seenIds = new Set()
  const coveredRegistrations = new Set(postInstall.retiredCompatRegistrations)
  for (const capability of postInstall.capabilities) {
    if (typeof capability?.id !== 'string' || !/^[a-z0-9-]+$/.test(capability.id) || seenIds.has(capability.id)) {
      throw new Error(`Agent contract: postInstallVerification has invalid or duplicate capability id "${capability?.id}"`)
    }
    seenIds.add(capability.id)
    if (!['4.1', '4.2'].includes(capability.stage)
      || typeof capability.title !== 'string' || capability.title.length === 0
      || typeof capability.check !== 'string' || capability.check.length < 10
      || !Array.isArray(capability.registrations) || capability.registrations.length === 0
      || !Array.isArray(capability.owningFiles) || capability.owningFiles.length === 0) {
      throw new Error(`Agent contract: postInstallVerification capability "${capability.id}" is incomplete`)
    }
    if (!skillText.includes(capability.id)) {
      throw new Error(`Agent contract: postInstallVerification capability "${capability.id}" is missing from ${postInstall.skill}`)
    }
    for (const filePath of capability.owningFiles) await verifyFile(filePath)
    for (const registration of capability.registrations) coveredRegistrations.add(registration)
  }
  const runtimeRegistrations = extractRuntimeRegistrations(indexSource)
  const uncovered = runtimeRegistrations.filter(symbol => !coveredRegistrations.has(symbol))
  if (uncovered.length > 0) {
    throw new Error(`Agent contract: postInstallVerification is missing runtime registrations from src/index.ts: ${uncovered.join(', ')}`)
  }
}

export async function verifyAgentContract(root = repositoryRoot) {
  const contract = JSON.parse(await readFile(resolve(root, 'agent-contract.json'), 'utf8'))
  const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))
  const require = (condition, message) => { if (!condition) throw new Error(`Agent contract: ${message}`) }
  require(contract.schemaVersion === 1, 'unsupported schemaVersion')
  verifyCurrentTaskStatus(contract)
  const review = contract.tasks?.autorouting?.iterationReview
  require(review?.report === 'docs/auto-iteration-review.json'
    && review.policy === 'docs/evidence-driven-iteration.md'
    && review.requiredBeforeImplementation === true && review.missingEvidenceMustBeExplicit === true
    && review.automaticUpload === false && review.followUpRequired === true,
  'Auto iteration review must require prior evidence, explicit missing data, local-only sharing and follow-up')
  const implementation = contract.boundaries?.implementationScope
  require(implementation?.mode === 'plugin-only', 'plugin-only implementation policy is missing')
  const productScope = contract.boundaries?.confirmedProductScope
  require(productScope?.source === 'user-confirmed #455/#456 on 2026-11-14'
    && productScope.product === 'lightweight-native-github-copilot-model-integration'
    && productScope.desktopCandidate === pkg.engines.dsh
    && productScope.desktopCandidateQualified === false
    && productScope.desktopCandidateQualificationScope === 'desktop-artifact-and-live-acceptance'
    && JSON.stringify(productScope.retirePluginOwned) === JSON.stringify([
      'auto', 'parent-model-follow', 'hosted-search-routing', 'managed-model-route',
    ])
    && JSON.stringify(productScope.productionCopilotModelProviders) === JSON.stringify(['github-copilot'])
    && productScope.preserve.includes('native-copilot-oauth')
    && productScope.preserve.includes('account-isolation')
    && productScope.preserve.includes('account-advertised-model-capabilities')
    && productScope.preserve.includes('copilot-account-quota')
    && productScope.preserve.includes('stored-data-without-rewriting')
    && productScope.routeTarget === 'native-github-copilot'
    && productScope.legacyConversationContinuationRequired === false
    && productScope.enhancementPolicy === 'preserve-useful-remove-only-demonstrably-redundant'
    && productScope.nativeModelCapabilityCompatibility === 'best-effort-account-and-metadata-driven-with-exact-release-tests'
    && productScope.subagentSelectionAndInvocationRequired === true
    && productScope.parentChildPolicyOwner === 'dsh-native-only'
    && productScope.hydrafusion === 'out-of-scope'
    && productScope.supersedesConflictingLegacyProductRequirements === true,
  'confirmed Copilot-only model integration scope must supersede conflicting legacy product requirements')
  const implementationKeys = ['mode', 'coreInspection', 'allowedIntegration', 'coreSourceChanges', 'coreArtifactPatching', 'coreRuntimeMonkeyPatching', 'corePatchDependency', 'coreCommitPrRelease', 'unsupportedCapability', 'scopeException']
  require(Object.keys(implementation).every(key => implementationKeys.includes(key)), 'plugin-only policy contains an unrecognized override')
  require(implementation.coreInspection === 'read-only', 'plugin-only Core inspection must remain read-only')
  require(implementation.allowedIntegration === 'published-public-apis', 'plugin-only integrations must use published public APIs')
  for (const field of ['coreSourceChanges', 'coreArtifactPatching', 'coreRuntimeMonkeyPatching', 'corePatchDependency', 'coreCommitPrRelease']) {
    require(implementation[field] === false, `plugin-only policy must forbid ${field}`)
  }
  require(implementation.unsupportedCapability === 'report-limitation-and-plugin-local-alternative', 'plugin-only missing capabilities must not trigger Core patches')
  require(implementation.scopeException === 'separate-explicit-human-request-only', 'plugin-only scope must not expand from an inferred compatibility task')
  const nativeSync = contract.tasks?.models
  require(nativeSync?.nativeHeaderBoundary?.includes('llm-pi-ai/request-headers')
    && nativeSync.nativeHeaderBoundary.includes('Preserve explicit headers, DSH attribution and native OAuth')
    && nativeSync.read?.includes('src/native-copilot-headers.ts')
    && nativeSync.tests?.includes('tests/native-copilot-headers.spec.ts'),
  'native IDE headers must retain public-hook ownership and bounded regression coverage')
  require(nativeSync?.nativeModelSyncBoundary?.includes('One explicit confirmation')
    && nativeSync.nativeModelSyncBoundary.includes('verified capability model sync without skipping models')
    && nativeSync.nativeModelSyncBoundary.includes('Missing native IDs are advisory, not skipped')
    && nativeSync.nativeModelSyncBoundary.includes('non-forcing preview')
    && nativeSync.nativeModelSyncBoundary.includes('native adapter-owned pi-ai catalog')
    && nativeSync.nativeModelSyncBoundary.includes('headroom-safe maxTokens (< contextWindow - 65536)')
    && nativeSync.nativeModelSyncBoundary.includes('omitting unknown capabilities')
    && nativeSync.nativeModelSyncBoundary.includes('For missing native IDs with no configured route API')
    && nativeSync.nativeModelSyncBoundary.includes('preserve an existing supported route API')
    && nativeSync.nativeModelSyncBoundary.includes('preserve supportsStrictMode: false only when at least one synced Responses or Completions model supports it')
    && nativeSync.nativeModelSyncBoundary.includes('unproven route compatibility')
    && nativeSync.nativeModelSyncBoundary.includes('CAS the model list and only the conditionally authorized route API together')
    && nativeSync.nativeModelSyncBoundary.includes('read back both user and effective values')
    && nativeSync.nativeModelSyncBoundary.includes('No profile creation, automatic sync')
    && nativeSync.read?.includes('src/native-model-sync.ts')
    && nativeSync.read?.includes('src/native-copilot-payload-guard.ts')
    && nativeSync.tests?.includes('tests/native-model-sync.spec.ts')
    && nativeSync.tests?.includes('tests/native-copilot-payload-guard.spec.ts')
    && nativeSync.tests?.includes('tests/fixtures/native-model-sync-core.fixture.ts'),
  'native model sync must retain verified capability sync without skipping, explicit confirmation, conditional route API proof, narrow CAS, readback and bounded tests')
  require(!contract.boundaries?.approvalRequired?.includes('merge'), 'merge must not require a separate approval')
  require(!contract.boundaries?.approvalRequired?.includes('release'), 'release delivery must not require a second blanket release approval')
  for (const boundary of ['install into a user profile', 'sign-out', 'worktree checkout']) {
    require(contract.boundaries?.approvalRequired?.includes(boundary), `${boundary} approval boundary is missing`)
  }
  const release = contract.boundaries?.releaseDelivery
  require(release?.mode === 'important-update-follow-through' && release.repeatApprovalRequired === false, 'release delivery follow-through is missing')
  require(release.userRestrictionsTakePrecedence === true && release.otherChangesRequireExplicitReleaseRequest === true, 'release delivery must respect user scope and exclude implicit unrelated releases')
  const deliveryClassification = {
    basis: 'consumer-impact-before-package-or-version-changes',
    repositoryOnlyCompletion: 'reviewed-merge-and-green-required-ci',
    repositoryOnlyArtifacts: 'no-new-version-no-whitelist-expansion',
    explicitArtifactRequest: 'plugin-artifact-specific-not-generic-publish',
    shippedArtifacts: 'preserve-existing-release-policy-and-immutable-bytes',
    installation: 'no-runtime-benefit-no-local-upgrade',
    reporting: 'separate-repository-release-installation-runtime',
  }
  require(release.deliveryClassification
    && Object.keys(release.deliveryClassification).length === Object.keys(deliveryClassification).length
    && Object.entries(deliveryClassification).every(([key, value]) => release.deliveryClassification[key] === value),
  'delivery classification must separate repository engineering from plugin artifacts and local upgrades')
  require(JSON.stringify(release.importantChanges) === JSON.stringify(['user-visible-feature', 'behavior-fix', 'compatibility-fix', 'security-fix', 'stability-fix']), 'release delivery change classes differ')
  require(JSON.stringify(release.requiredConditions) === JSON.stringify(['reviewed-merge', 'green-required-ci', 'fresh-annotated-tag', 'verified-release-assets']), 'release delivery prerequisites differ')
  require(release.localGateWhenRegistryBlocked === 'record-environment-blocker-and-require-complete-github-ci', 'blocked local gate must require full GitHub CI')
  const agentGuide = await readFile(resolve(root, 'AGENTS.md'), 'utf8')
  require(agentGuide.includes('### Classify delivery before packaging (#502)'),
    'delivery classification guidance is missing')
  require(agentGuide.includes('Post-release / upgrade follow-through (#545)')
    && agentGuide.includes('~/.dsh/sessions')
    && agentGuide.includes('turn/start')
    && agentGuide.includes('turn/end')
    && agentGuide.includes('acceptance.postInstallVerification.capabilities'),
  'post-release/upgrade follow-through guidance must require idle-turn check and Stage 4 verification')
  const workspace = contract.boundaries?.workspaceIsolation
  const workspaceRequirements = {
    default: 'app-managed-worktree-when-authorized',
    nonWorktree: 'inspect-and-preserve-shared-workspace',
    temporaryArtifacts: 'session-owned-outside-checkout',
    existingFiles: 'preserve-never-hide-or-delete-for-gates',
    delivery: 'review-explicit-commit-and-respect-tool-policy',
    escalation: 'once-for-genuine-blocker-or-risk',
    enforcement: 'advisory-not-a-sandbox',
  }
  require(workspace && Object.keys(workspace).length === Object.keys(workspaceRequirements).length
    && Object.entries(workspaceRequirements).every(([key, value]) => workspace[key] === value)
    && agentGuide.includes('## Session isolation and temporary artifacts (#442)'),
  'workspace isolation must preserve user files, authorized worktrees and delivery tool boundaries')
  const autonomy = contract.boundaries?.autonomousExecution
  const autonomyRequirements = {
    mode: 'scoped-authorization-follow-through',
    authorization: 'retain-explicit-target-scope-limits-until-complete-or-revoked',
    routineWork: 'safe-inspection-and-bounded-recovery-without-repeat-prompts',
    restartRecovery: 'one-same-target-start-if-confirmed-stopped-and-within-consent',
    toolPolicy: 'never-override-tool-consent-or-refusal',
    interruption: 'tool-report-not-human-intent',
    retryBudget: 'preserve-across-continuations',
    blockers: 'report-once-continue-independent-work',
    completion: 'verified-or-explicitly-blocked-never-fabricated-success',
    enforcement: 'advisory-contract-drift-only',
  }
  require(autonomy && Object.keys(autonomy).length === Object.keys(autonomyRequirements).length
    && Object.entries(autonomyRequirements).every(([key, value]) => autonomy[key] === value)
    && agentGuide.includes('### Scoped autonomous execution (#491)')
    && agentGuide.includes('Tool consent, refusal and interruption controls take precedence.')
    && /Do not repeat\s+the same question or unchanged waiting message\./.test(agentGuide),
  'autonomous execution must retain scoped consent, bounded recovery, tool controls and truthful non-repeating handoffs')
  const loop = contract.boundaries?.autonomousLoop
  require(loop
    && JSON.stringify(loop.phases) === JSON.stringify(['scope-and-self-plan', 'execute', 'deterministic-verify', 'bounded-self-repair', 'deliver'])
    && Array.isArray(loop.decisionTiers?.act) && loop.decisionTiers.act.includes('self-plan') && loop.decisionTiers.act.includes('bounded-self-repair')
    && Array.isArray(loop.decisionTiers?.decideAndState) && loop.decisionTiers.decideAndState.includes('routine-design')
    && Array.isArray(loop.decisionTiers?.askOnceAt) && loop.decisionTiers.askOnceAt.includes('install into a user profile')
    && Number.isInteger(loop.repairBudget?.maxLocalRepairRounds) && loop.repairBudget.maxLocalRepairRounds >= 1
    && Number.isInteger(loop.repairBudget?.maxCiRepairRounds) && loop.repairBudget.maxCiRepairRounds >= 1
    && loop.repairBudget?.loopBreakOnRepeatedFailure === true
    && JSON.stringify(loop.preCompletionCheck) === JSON.stringify(['node', 'scripts/agent.mjs', 'check-ready', '--json'])
    && loop.legacyReferenceDoc === 'docs/agent-legacy-reference.md'
    && agentGuide.includes('### Autonomous engineering loop (#517)')
    && agentGuide.includes('docs/agent-legacy-reference.md'),
  'autonomous loop must define self-directed phases, decision tiers, bounded repair budgets, check-ready gate and legacy reference doc')
  const reflection = contract.boundaries?.reflectionHarness
  require(reflection
    && reflection.innerLoopCritic?.isolatedReadOnlyContext === true
    && JSON.stringify(reflection.innerLoopCritic?.inputs) === JSON.stringify(['acceptance-criteria', 'git-diff', 'verification-output'])
    && reflection.innerLoopCritic?.excludeWorkerRationale === true
    && Number.isInteger(reflection.innerLoopCritic?.maxCriticRepairRounds)
    && reflection.innerLoopCritic.maxCriticRepairRounds >= 1
    && reflection.innerLoopCritic.maxCriticRepairRounds <= 3
    && JSON.stringify(reflection.innerLoopCritic?.verdictValues) === JSON.stringify(['PASS', 'BLOCK'])
    && JSON.stringify(reflection.innerLoopCritic?.packetCommand) === JSON.stringify(['node', 'scripts/agent.mjs', 'reflect', 'critic-packet', '--json'])
    && reflection.innerLoopCritic?.skill === '.github/skills/independent-critic-review/SKILL.md'
    && reflection.outerLoopReflection?.ledgerLocation === 'external-outside-checkout'
    && JSON.stringify(reflection.outerLoopReflection?.promotionOrder) === JSON.stringify(['deterministic-check', 'on-demand-skill', 'user-memory', 'discard'])
    && reflection.outerLoopReflection?.neverSilentMainEdit === true
    && reflection.outerLoopReflection?.skillsDir === '.github/skills'
    && reflection.outerLoopReflection?.skill === '.github/skills/harness-reflection/SKILL.md'
    && Number.isInteger(reflection.antiBloat?.agentGuideMaxBytes)
    && reflection.antiBloat.agentGuideMaxBytes > 0
    && reflection.antiBloat.agentGuideMaxBytes <= 102400
    && reflection.antiBloat?.preferCodeChecksOverPromptRules === true
    && reflection.antiBloat?.pruneStaleRulesDuringReflection === true
    && Buffer.byteLength(agentGuide, 'utf8') <= reflection.antiBloat.agentGuideMaxBytes
    && agentGuide.includes('### Self-reflection harness (#534)')
    && agentGuide.includes('.github/skills/independent-critic-review/SKILL.md')
    && agentGuide.includes('.github/skills/harness-reflection/SKILL.md'),
  'self-reflection harness must enforce isolated critic review, external friction ledger, promotion funnel, and AGENTS.md byte budget')
  require(agentGuide.includes('### Confirmed product scope (#455, #456)')
    && agentGuide.includes('When any later legacy detail in this guide conflicts with this confirmed scope'),
  'the confirmed product scope must be authoritative over historical guide details')
  require(agentGuide.includes('local validation blocked') && agentGuide.includes('complete required GitHub CI matrix')
    && agentGuide.includes('Never weaken or skip CI'), 'blocked local gate guidance is missing')
  require(JSON.stringify(release.completionEvidence) === JSON.stringify(['published-release-url', 'tag-and-commit', 'asset-and-sha256', 'npm-version-and-integrity']), 'release delivery completion evidence differs')
  const file = async path => {
    require(typeof path === 'string' && !path.startsWith('/') && !path.includes('..') && !path.includes('\\') && !path.includes(':'), 'unsafe relative path')
    await access(resolve(root, path))
  }
  require(Array.isArray(contract.entrypoints) && contract.entrypoints.includes('AGENTS.md'), 'authoritative entrypoint is missing')
  for (const path of contract.entrypoints) await file(path)
  require(contract.tasks && Object.keys(contract.tasks).length > 0, 'task directory is missing')
  require(contract.tasks.accounts?.read?.includes('docs/copilot-accounts.md')
    && contract.tasks.accounts?.tests?.includes('tests/copilot-accounts-card.spec.ts')
    && contract.tasks.accounts?.risk?.includes('never grant copies')
    && contract.tasks.accounts?.risk?.includes('second storage service')
    && contract.tasks.accounts?.risk?.includes('Models alone')
    && contract.tasks.accounts?.read?.includes('src/session-accounts-host.ts')
    && contract.tasks.accounts?.tests?.includes('tests/session-accounts-host.spec.ts')
    && contract.tasks.accounts?.risk?.includes('Freeze before Auto assessment')
    && contract.tasks.accounts?.risk?.includes('No durable account events')
    && agentGuide.includes('Approved multi-account ownership extension (#297, #474)'),
  'account ownership must preserve native authorization, shared storage, Session turn freezing and bounded historical evidence')
  const nativeAccountEvidence = contract.tasks.accounts?.nativeTurnEvidenceBoundary
  require(nativeAccountEvidence?.includes('explicitly configured native IDs')
    && nativeAccountEvidence.includes('never qualifies reviewer/search protocols')
    && nativeAccountEvidence.includes('canonical OAuth and selected-account equality')
    && nativeAccountEvidence.includes('same Session/turn/signal/model and marked ordinary stream delivery')
    && nativeAccountEvidence.includes('Credential/configuration changes, cancellation, turn end and disposal')
    && nativeAccountEvidence.includes('not billing or reconstruction')
    && contract.tasks.accounts?.read?.includes('src/native-copilot-access.ts')
    && contract.tasks.accounts?.tests?.includes('tests/native-copilot-access.spec.ts')
    && contract.tasks.accounts?.tests?.includes('tests/fixtures/auto-review-copilot-core.fixture.ts'),
  'native account evidence must keep account-only model membership separate from protocol qualification and preserve delivery fences')
  require(contract.tasks.accounts?.read?.includes('src/copilot-login-environment.ts')
    && contract.tasks.accounts?.tests?.includes('tests/scripts/copilot-login-environment.test.mjs')
    && contract.tasks.accounts?.loginEnvironmentBoundary?.includes('tenant.ghe.com')
    && contract.tasks.accounts?.loginEnvironmentBoundary?.includes('Native OAuth redirect control is unavailable')
    && contract.tasks.accounts?.loginEnvironmentBoundary?.includes(`pi-ai ${pkg.devDependencies['@earendil-works/pi-ai']}`)
    && contract.tasks.accounts?.loginEnvironmentBoundary?.includes('GHES and Enterprise quota remain unsupported')
    && agentGuide.includes('Login environments (#424)'),
  'login environments must preserve native OAuth, strict tenant hosts and explicit unsupported boundaries')
  require(contract.tasks.autointent?.read?.includes('docs/automatic-model-routing.md')
    && contract.tasks.autointent?.tests?.includes('tests/fixtures/session-context-core.fixture.ts')
    && contract.tasks.autointent?.risk?.includes('No Core projection replacement'),
  'Auto intent continuity must preserve public projection ownership and exact-source regression evidence')
  require(contract.tasks.history?.read?.includes('src/turn-usage-evidence.ts')
    && contract.tasks.history?.tests?.includes('tests/fixtures/turn-usage-core.fixture.ts')
    && contract.tasks.history?.risk?.includes('No fabricated zero usage, partial token totals'),
  'missing Turn Usage explanation must preserve native accounting and exact-source evidence')
  require(contract.tasks.context?.read?.includes('src/context-usage.ts')
    && contract.tasks.context?.tests?.includes('tests/fixtures/turn-usage-core.fixture.ts')
    && contract.tasks.context?.risk?.includes('Never filter or delay shared native usage'),
  'context diagnostics must preserve shared native usage and exact-source accounting evidence')
  require(Object.values(contract.tasks).some(task => task.read?.includes('src/request-upload-evidence.ts')
    && task.tests?.includes('tests/request-upload-evidence.spec.ts')
    && task.requestBodyEvidenceBoundary?.includes('supplier receipt')
    && task.requestBodyEvidenceBoundary?.includes('dispose subscriptions')),
  'request upload diagnostics must retain scoped lifecycle ownership and local-only evidence limits')
  require(contract.tasks.diagnostics?.runtimeStatus === 'retired-no-collection'
    && contract.tasks.diagnostics?.read?.includes('src/request-body-composition.ts')
    && contract.tasks.diagnostics?.tests?.includes('tests/loader-composition.spec.ts')
    && contract.tasks.diagnostics?.tests?.includes('tests/client-search-inject.spec.ts')
    && contract.tasks.diagnostics?.tests?.includes('tests/remote-codec.spec.ts')
    && contract.tasks.diagnostics?.tests?.includes('tests/request-body-composition.spec.ts')
    && contract.tasks.diagnostics?.compositionBoundary?.includes('Keep replay validation/recovery at 16 MiB')
    && contract.tasks.diagnostics?.risk?.includes('existing data untouched')
    && contract.tasks.diagnostics?.risk?.includes('true settings never enable collection')
    && agentGuide.includes('Local diagnostics is retired (#499)'),
  'retired Local diagnostics must preserve data and settings without collection or changes to immediate 408 guidance')
  require(contract.tasks.compatibility?.responsesCompressionBoundary?.includes('defaults false')
    && contract.tasks.compatibility?.responsesCompressionBoundary?.includes('original JSON admission/replay/evidence')
    && contract.tasks.compatibility?.responsesCompressionBoundary?.includes('no identity resend')
    && contract.tasks.compatibility?.read?.includes('src/responses-request-compression.ts')
    && contract.tasks.compatibility?.tests?.includes('tests/responses-request-compression.spec.ts'),
  'managed Responses gzip must remain default-off, bounded and lossless through its public Fetch seam')
  require(contract.tasks.compatibility?.risk?.includes(`official dsh-v${pkg.engines.dsh}`)
    && contract.tasks.compatibility?.risk?.includes(`pi-ai ${pkg.devDependencies['@earendil-works/pi-ai']}`),
  'compatibility guidance must match the exact current Core and pi-ai versions')
  require(contract.tasks.continuation?.processingBoundary?.includes('never recursively traverse')
    && contract.tasks.continuation?.processingBoundary?.includes('atomic baseline commit')
    && contract.tasks.continuation?.tests?.includes('tests/fixtures/compaction-pressure-core.fixture.ts')
    && agentGuide.includes('Continuation processing is reasoning-only'),
  'continuation must retain bounded cancellable reasoning-only work and native compaction evidence')
  require(contract.tasks.compaction?.automaticRecoveryBoundary?.includes('Default-on only in the explicitly selected replacement')
    && contract.tasks.compaction?.automaticRecoveryBoundary?.includes('at most 16 calls')
    && contract.tasks.compaction?.automaticRecoveryBoundary?.includes('No 408/network/auth/quota fallback')
    && agentGuide.includes('automaticRecovery: false'),
  'automatic segmented recovery must retain explicit composition, capacity-only escalation and bounded native ownership')
  require(contract.tasks.compaction?.planningBoundary?.includes('tokenMeter.estimateMessage')
    && contract.tasks.compaction?.planningBoundary?.includes('never compare content bytes directly with a token budget')
    && contract.tasks.compaction?.planningBoundary?.includes('final native converted admission'),
  'compaction planning must use native token units without weakening final admission')
  require(contract.tasks.compaction?.visibleHistoryBoundary?.includes('Persistent Session visible-history policy')
    && contract.tasks.compaction?.visibleHistoryBoundary?.includes('revoked after settlement or teardown')
    && contract.tasks.compaction?.visibleHistoryBoundary?.includes('legacy next-turn-only consent is not summary consent')
    && contract.tasks.compaction?.visibleHistoryBoundary?.includes('Disabled/unknown policy never silently enables loss')
    && contract.tasks.compaction?.read?.includes('src/compaction-replay.ts')
    && contract.tasks.compaction?.tests?.includes('tests/compaction-replay.spec.ts')
    && contract.tasks.compaction?.read?.includes('src/compaction-continuation.ts')
    && /Never silently enable a disabled or\s+unknown persistent policy/.test(agentGuide),
  'visible-history summary consent requires persistent or one-operation authorization, native boundaries and truthful status')
  for (const [name, task] of Object.entries(contract.tasks)) {
    require(/^[a-z]+$/.test(name), 'invalid task id')
    require(typeof task.purpose === 'string' && typeof task.risk === 'string', `${name} needs purpose and risk`)
    require(Array.isArray(task.read) && task.read.length > 0 && Array.isArray(task.tests), `${name} needs read/tests lists`)
    for (const path of [...task.read, ...task.tests]) await file(path)
  }
  for (const script of ['agent:describe', 'agent:doctor', 'agent:plan', 'verify:agent', 'test:scripts', 'typecheck:tests', 'verify:tarball']) {
    require(typeof pkg.scripts[script] === 'string', `missing package script ${script}`)
  }
  validateIterationReview(JSON.parse(await readFile(resolve(root, review.report), 'utf8')))
  await file(review.policy)
  const template = await readFile(resolve(root, '.github/PULL_REQUEST_TEMPLATE.md'), 'utf8')
  verifyCurrentCoreTemplate(template, pkg.engines.dsh)
  verifyCurrentCoreDocument(agentGuide, pkg.engines.dsh)
  for (const path of ['docs/model-compatibility-acceptance.md', 'docs/image-input-compatibility.md']) {
    verifyCurrentCoreDocument(await readFile(resolve(root, path), 'utf8'), pkg.engines.dsh)
  }
  const acceptance = contract.acceptance
  require(acceptance?.mode === 'evidence-consistency-only'
    && acceptance.policy === 'docs/agent-acceptance.md'
    && acceptance.implementation === 'scripts/acceptance.mjs'
    && acceptance.executed === false
    && JSON.stringify(acceptance.command) === JSON.stringify(['node', 'scripts/agent.mjs', 'accept',
      '--contract', 'CONTRACT_FILE', '--report', 'REPORT_FILE'])
    && acceptance.cleanHeadRequired === true && acceptance.executionVerified === false
    && acceptance.independenceVerified === false && acceptance.automaticUpload === false,
  'acceptance evidence must retain clean-HEAD integrity and explicit unverified execution/independence')
  require(JSON.stringify(acceptance.liveUi) === JSON.stringify({
    schemaVersion: 2, ci: 'guarded-exact-head', source: 'report-consistency-only',
    browserManualRequireLiveContract: true,
    upgradeSource: 'exact-github-release-url-or-verified-cache',
    appLifecycle: 'fresh-discovery-consented-launch-safe-skip-rediscovery-final',
    disposition: 'separate-explicit-residual-risk-no-required-waiver',
    automaticClosure: false,
    maxNavigationMethods: 2, maxObservationMs: 120000,
  }), 'live UI acceptance must retain bounded navigation, exact-head CI and unverified report semantics')
  await file(acceptance.policy)
  await file(acceptance.implementation)
  await file(acceptance.postInstallVerification?.skill)
  await file(acceptance.postInstallVerification?.installSkill)
  await file(acceptance.postInstallVerification?.runtimeEntrypoint)
  for (const skillPath of [reflection.innerLoopCritic.skill, reflection.outerLoopReflection.skill]) {
    await file(skillPath)
    const skillText = await readFile(resolve(root, skillPath), 'utf8')
    verifyReflectionSkillFrontmatter(skillPath, skillText)
  }
  const indexSource = await readFile(resolve(root, acceptance.postInstallVerification.runtimeEntrypoint), 'utf8')
  const e2eSkillText = await readFile(resolve(root, acceptance.postInstallVerification.skill), 'utf8')
  const installSkillText = await readFile(resolve(root, acceptance.postInstallVerification.installSkill), 'utf8')
  await verifyPostInstallVerification(acceptance, indexSource, e2eSkillText, file, installSkillText)
  require(JSON.stringify(contract.localDelivery) === JSON.stringify({
    mode: 'reported-state-only',
    policy: 'docs/agent-acceptance.md',
    implementation: 'scripts/local-delivery.mjs',
    command: ['node', 'scripts/agent.mjs', 'local-delivery', '--state', 'STATE_FILE'],
    executesActions: false,
    writesState: false,
    authorizationVerified: false,
    acceptanceVerified: false,
  }), 'local delivery must remain a read-only reported-state aid, not authorization or acceptance')
  await file(contract.localDelivery.implementation)
  const executionPolicy = JSON.parse(await readFile(resolve(root, 'agent-execution-policy.json'), 'utf8'))
  require(executionPolicy.schemaVersion === 1 && executionPolicy.repository === 'cloga/dsh-github-copilot'
    && executionPolicy.ownerTask === 'tooling' && executionPolicy.maxTaskScopes === 128
    && JSON.stringify(executionPolicy.environments?.['local-auxiliary']?.operations) === JSON.stringify(['scripts-test'])
    && JSON.stringify(executionPolicy.environments?.['github-actions-evidence']?.operations) === JSON.stringify(['ci-evidence'])
    && executionPolicy.operations?.['dependency-install']?.kind === 'network'
    && executionPolicy.operations['dependency-install'].maxFailures === 0
    && executionPolicy.operations?.['scripts-test']?.environment === 'local-auxiliary'
    && executionPolicy.operations['scripts-test'].maxFailures === 2
    && JSON.stringify(executionPolicy.operations['scripts-test'].argv) === JSON.stringify([
      'node', '--test', 'tests/scripts/agent.test.mjs', 'tests/scripts/acceptance.test.mjs',
      'tests/scripts/environment-guardrails.test.mjs', 'tests/scripts/autonomy-evaluation.test.mjs',
    ])
    && executionPolicy.operations?.['ci-evidence']?.environment === 'github-actions-evidence'
    && executionPolicy.operations['ci-evidence'].maxFailures === 2
    && executionPolicy.operations['ci-evidence'].maxApiCalls === 3
    && executionPolicy.operations['ci-evidence'].requestTimeoutMs === 15000
    && executionPolicy.operations['ci-evidence'].workflowPath === '.github/workflows/ci.yml'
    && JSON.stringify(executionPolicy.operations['ci-evidence'].requiredJobs) === JSON.stringify([
      'verify (ubuntu-latest)', 'verify (windows-latest)',
      'Published adapter (ubuntu-latest)', 'Published adapter (windows-latest)', 'release-ready',
    ])
    && JSON.stringify(executionPolicy.operations['ci-evidence'].optionalJobs) === JSON.stringify([
      { name: 'release', allowedConclusions: ['success', 'skipped'] },
    ]), 'environment policy must retain explicit environments, refusal, bounded budgets and exact CI jobs')
  await file('agent-execution-policy.json')
  await file('docs/environment-evidence-guardrails.md')
  require(contract.tasks.tooling.read.includes('agent-execution-policy.json')
    && contract.tasks.tooling.read.includes('scripts/local-delivery.mjs')
    && contract.tasks.tooling.read.includes('scripts/autonomy-evaluation.mjs')
    && contract.tasks.tooling.read.includes('docs/agent-autonomy-evaluation.md')
    && contract.tasks.tooling.read.includes('scripts/environment-guard.mjs')
    && contract.tasks.tooling.read.includes('docs/environment-evidence-guardrails.md')
    && contract.tasks.tooling.tests.includes('tests/scripts/environment-guardrails.test.mjs')
    && contract.tasks.tooling.tests.includes('tests/scripts/autonomy-evaluation.test.mjs')
    && contract.tasks.tooling.risk.includes('cannot prevent direct shell bypass')
    && agentGuide.includes('cannot prevent direct shell bypass')
    && agentGuide.includes('Do not retry local dependency restoration'),
  'environment and CI guardrails must remain documented, bounded and registered')
  require(contract.tasks.tooling.read.includes(acceptance.policy)
    && contract.tasks.tooling.read.includes(acceptance.implementation)
    && template.includes('### Acceptance evidence'), 'acceptance evidence entrypoints are missing')
  require(template.includes('### Iteration evidence'), 'PR iteration evidence is missing')
  for (const script of ['verify:agent', 'typecheck:tests', 'test:scripts']) {
    require(pkg.scripts.verify.includes(`pnpm ${script}`), `${script} is absent from the full gate`)
  }
  for (const path of ['AGENTS.md', 'CONTRIBUTING.md', '.github/PULL_REQUEST_TEMPLATE.md', 'README.md', 'README.zh.md']) {
    const text = await readFile(resolve(root, path), 'utf8')
    require(text.includes('plugin-only'), `plugin-only guidance is missing from ${path}`)
    require(text.includes('Assisted-by'), `${path} needs accurate tool attribution guidance`)
    require(!text.includes('required co-author trailer') && !text.includes('repository-required co-author trailer'), `${path} mandates unverified co-author attribution`)
  }
  const ciWorkflow = await readFile(resolve(root, '.github/workflows/ci.yml'), 'utf8')
  const releaseWorkflow = await readFile(resolve(root, '.github/workflows/release.yml'), 'utf8')
  verifyDocumentationReview(contract.tasks.tooling.documentationReview, template, ciWorkflow)
  require(contract.tasks.tooling.read.includes('scripts/verify-documentation-impact.mjs')
    && contract.tasks.tooling.tests.includes('tests/scripts/agent.test.mjs')
    && contract.tasks.tooling.risk.includes('agent or human semantic review remains required'),
  'documentation impact must retain its implementation, regression and semantic-review boundary')
  require(ciWorkflow.includes('verify:') && ciWorkflow.includes('runs-on: ${{ matrix.os }}')
    && ciWorkflow.includes('os: [ubuntu-latest, windows-latest]')
    && ciWorkflow.includes('name: Published adapter (${{ matrix.os }})')
    && ciWorkflow.includes('release-ready:')
    && ciWorkflow.includes('uses: ./.github/workflows/release.yml'),
  'CI evidence job names must match the required Windows/Linux matrix and published-adapter checks')
  require(releaseWorkflow.includes('workflow_call:') && releaseWorkflow.includes('scripts/release-policy.mjs --plan')
    && releaseWorkflow.includes('scripts/publish-release.mjs'), 'release workflow must plan and publish the exact main commit')
  require(releaseWorkflow.includes('scripts/publish-npm.mjs') && releaseWorkflow.includes('scripts/prepare-release-artifact.mjs')
    && releaseWorkflow.includes('id-token: write') && ciWorkflow.includes('id-token: write'),
  'release workflow must recover the original artifact and require npm OIDC delivery')
  return { schemaVersion: 1, ok: true, taskCount: Object.keys(contract.tasks).length }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await verifyAgentContract()))
}
