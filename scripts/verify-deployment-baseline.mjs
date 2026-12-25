import { access, readFile, readdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { assertTaggedRuntimeClosure } from './tagged-runtime-closure.mjs'
import { validatePublicPackage } from './publish-npm.mjs'
import { assertDshVersionIdentity, assertReleaseLines, PLUGIN_DISPLAY_NAME, usesCleanReleaseVersioning } from './release-policy.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function read(path) {
  assert(typeof path === 'string' && path.length > 0 && !path.startsWith('/')
    && !path.includes('\\') && !path.includes(':') && !path.split('/').includes('..'), 'unsafe evidence path')
  return readFile(resolve(root, path), 'utf8')
}

async function readJson(path) {
  return JSON.parse(await read(path))
}

function assert(condition, message) {
  if (!condition) throw new Error(`deployment baseline verification failed: ${message}`)
}

const parsedSources = new Map()
async function syntax(path) {
  if (!parsedSources.has(path)) {
    const source = ts.createSourceFile(path, await read(path), ts.ScriptTarget.Latest, true,
      path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
    assert(source.parseDiagnostics.length === 0, `invalid TypeScript evidence syntax: ${path}`)
    parsedSources.set(path, source)
  }
  return parsedSources.get(path)
}

// Required test evidence must be an actual enabled call, not a comment that
// happens to contain it('...'). Parameterized templates retain their exact name.
function testFactory(node) {
  if (ts.isIdentifier(node)) return node.text === 'it' || node.text === 'test'
  const factory = ts.isCallExpression(node) ? node.expression : ts.isTaggedTemplateExpression(node) ? node.tag : undefined
  return factory !== undefined && ts.isPropertyAccessExpression(factory)
    && (factory.name.text === 'each' || factory.name.text === 'for')
    && testFactory(factory.expression)
}
async function testNames(path) {
  const names = new Set()
  const visit = node => {
    if (ts.isCallExpression(node) && testFactory(node.expression)) {
      const name = node.arguments[0]
      const body = node.arguments[1]
      let disabled = false
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)
          && ts.isIdentifier(parent.expression.expression) && parent.expression.expression.text === 'describe'
          && ['skip', 'todo', 'only'].includes(parent.expression.name.text)) disabled = true
      }
      if (!disabled && body && (ts.isArrowFunction(body) || ts.isFunctionExpression(body))
        && name && (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name))) names.add(name.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(await syntax(path))
  return names
}

function modelLabel(node) {
  if (ts.isIdentifier(node)) return ['id', 'modelId', 'modelName', 'candidateId'].includes(node.text)
  return ts.isPropertyAccessExpression(node) && ['id', 'name'].includes(node.name.text)
    && ts.isIdentifier(node.expression) && /model|descriptor|candidate|entry|item/i.test(node.expression.text)
}
async function verifyGenericSource(path) {
  const source = await syntax(path)
  const comparison = new Set([ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken])
  const visit = node => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const imported = node.moduleSpecifier.text
      assert(!/^@deepseek-ai\/dsh-[^/]+\/(?:src|lib)(?:\/|$)/u.test(imported), `${path} imports unpublished Core internals`)
      assert(!/(?:^|\/)temporary-models(?:\.ts|\.js)?$/u.test(imported), `${path} imports the legacy static model table into generic routing`)
    }
    if (ts.isIdentifier(node)) assert(node.text !== 'GITHUB_COPILOT_PREVIEW_MODEL_ID', `${path} retains an exact-model routing constant`)
    if (ts.isStringLiteral(node)) assert(node.text !== 'llmPiAiModelProtocol', `${path} depends on an unshipped Core service`)
    if (ts.isBinaryExpression(node) && comparison.has(node.operatorToken.kind)) {
      const literal = modelLabel(node.left) ? node.right : modelLabel(node.right) ? node.left : undefined
      if (literal && ts.isStringLiteral(literal)) assert(literal.text === '', `${path} compares a model identifier/name to a fixed literal`)
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && modelLabel(node.expression.expression) && ['startsWith', 'endsWith', 'includes', 'match', 'search'].includes(node.expression.name.text)) {
      const pattern = node.arguments[0]
      if (pattern && ts.isStringLiteral(pattern)) assert(!/[a-z0-9]/iu.test(pattern.text), `${path} routes by a model-name pattern`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

const packageJson = await readJson('package.json')
const manifest = await readJson('deployment-baseline.json')
const readme = await read('README.md')
const readmeZh = await read('README.zh.md')
const releaseWorkflow = (await read('.github/workflows/release.yml')).replaceAll('\r\n', '\n')
const releaseTag = `v${packageJson.version}`
const releaseAsset = `dsh-github-copilot-${packageJson.version}.tgz`
const releaseBaseUrl = `https://github.com/cloga/dsh-github-copilot/releases/download/${releaseTag}`
const releaseUrl = `${releaseBaseUrl}/${releaseAsset}`
const releaseChecksumUrl = `${releaseBaseUrl}/SHA256SUMS`
const displayLocale = 'locale/en.json'

assert(manifest.schemaVersion === 1, 'schemaVersion must be 1')
assert(manifest.baseline?.kind === 'standalone-dsh-plugin', 'standalone ownership marker is missing')
assert(manifest.baseline?.source === 'https://github.com/cloga/dsh-github-copilot', 'canonical source changed')
assert(manifest.package?.name === packageJson.name, 'package name differs')
assert(manifest.package?.version === packageJson.version, 'package version differs')
validatePublicPackage(packageJson)
if (usesCleanReleaseVersioning(packageJson.version)) {
  assert(packageJson.exports?.[`./${displayLocale}`] === `./${displayLocale}` && packageJson.files.includes(displayLocale),
    'DSH plugin display locale must be exported and packed')
  assert((await readJson(displayLocale)).meta?.title === PLUGIN_DISPLAY_NAME
    && packageJson.description.startsWith(`${PLUGIN_DISPLAY_NAME}:`), 'Plugin display metadata differs')
}
assert(manifest.evidence?.kind === 'source-and-synthetic-test-inventory', 'evidence scope must distinguish local inventory from live proof')
assert(manifest.evidence.peerRangeMeaning === 'package-admission-not-runtime-validation', 'peer admission must not claim every Core runtime is validated')
for (const limit of ['live-discovery', 'live-model-transport', 'all-admitted-core-versions', 'published-release', 'local-upgrade']) {
  assert(manifest.evidence.doesNotProve?.includes(limit), `evidence limit is missing: ${limit}`)
}
for (const [path, content] of [['README.md', readme], ['README.zh.md', readmeZh]]) {
  if (usesCleanReleaseVersioning(packageJson.version)) {
    assert(content.split(/\r?\n/, 1)[0] === `# ${PLUGIN_DISPLAY_NAME}`, `${path} plugin display title differs`)
  }
  const urls = content.match(/https:\/\/github\.com\/cloga\/dsh-github-copilot\/releases\/download\/v[^\s/)]+\/[^\s)]+/g) ?? []
  assert(urls.filter(url => url === releaseUrl).length === 2, `${path} must use the current tarball URL for install and verification`)
  assert(urls.filter(url => url === releaseChecksumUrl).length === 1, `${path} checksum URL differs from package version`)
  assert(urls.every(url => url === releaseUrl || url === releaseChecksumUrl), `${path} contains a stale release URL`)
  assert(content.includes(`dsh plugin --profile web add ${releaseUrl}`), `${path} install command must name the target profile and current asset`)
  assert(content.includes('sha256sum --check SHA256SUMS'), `${path} must document release checksum verification`)
}
assert(readme.includes('[简体中文](./README.zh.md)'), 'README.md must link the Chinese guide')
assert(readmeZh.includes('[English](./README.md)'), 'README.zh.md must link the English guide')
assert(manifest.supportedBaselines?.node === packageJson.engines?.node, 'Node baseline differs')
assert(packageJson.engines.node === '>=22.19.0', 'Node floor must cover the pi-ai runtime dependency')
assertDshVersionIdentity(
  packageJson.version,
  packageJson.engines?.dsh,
  manifest.supportedBaselines?.dsh?.release,
)
assertReleaseLines(manifest)
assert(
  Object.keys(packageJson.dependencies ?? {}).length === 0
    && Object.keys(packageJson.optionalDependencies ?? {}).length === 0,
  'published plugin must declare zero runtime dependencies (reuse host peers or bundle plugin-owned libs)',
)
assert(
  packageJson.devDependencies?.['@earendil-works/pi-ai'] === manifest.supportedBaselines?.piAi,
  'pi-ai development/host-reused version differs',
)
assert(
  Object.keys(manifest.supportedBaselines?.runtimeDependencies ?? {}).length === 0,
  'runtimeDependencies baseline must remain empty for self-contained packaging',
)
const notices = await read('THIRD_PARTY_NOTICES.md')
for (const [dependency, info] of Object.entries(manifest.supportedBaselines?.hostReusedDependencies ?? {})) {
  assert(packageJson.dependencies?.[dependency] === undefined
    && packageJson.optionalDependencies?.[dependency] === undefined, `${dependency} must not be a private runtime dependency`)
  assert(packageJson.devDependencies?.[dependency] === info.version, `${dependency} host-reused version differs`)
  if (dependency === '@earendil-works/pi-ai') {
    assert(
      JSON.stringify(info.runtimeSupportedVersions) === JSON.stringify(['1.9.0']),
      `${dependency} host-reused runtimeSupportedVersions must match ['1.9.0']`,
    )
  }
  assert(typeof packageJson.peerDependencies?.[info.ownerPeer] === 'string', `${dependency} owner peer ${info.ownerPeer} is missing`)
  assert(packageJson.peerDependenciesMeta?.[info.ownerPeer]?.optional !== true, `${dependency} owner peer ${info.ownerPeer} must be required`)
}
for (const [dependency, range] of Object.entries(manifest.supportedBaselines?.bundledDependencies ?? {})) {
  assert(packageJson.dependencies?.[dependency] === undefined
    && packageJson.optionalDependencies?.[dependency] === undefined, `${dependency} bundled library must not be a runtime dependency`)
  assert(packageJson.devDependencies?.[dependency] === range, `${dependency} bundled version differs`)
  assert(notices.includes(`## ${dependency} (${range})`), `THIRD_PARTY_NOTICES.md must attribute bundled ${dependency}@${range}`)
}
assert(packageJson.files?.includes('THIRD_PARTY_NOTICES.md'), 'package.json files must ship THIRD_PARTY_NOTICES.md')
for (const [dependency, range] of Object.entries(manifest.supportedBaselines?.sharedPeerDependencies ?? {})) {
  assert(packageJson.dependencies?.[dependency] === undefined
    && packageJson.optionalDependencies?.[dependency] === undefined, `${dependency} must not be a private runtime dependency`)
  assert(packageJson.peerDependencies?.[dependency] === range, `${dependency} shared peer range differs`)
  assert(packageJson.peerDependenciesMeta?.[dependency]?.optional !== true, `${dependency} shared peer must be required`)
  assert(typeof packageJson.devDependencies?.[dependency] === 'string', `${dependency} development dependency is missing`)
}
assert(
  JSON.stringify(manifest.supportedBaselines?.clientExternals) === JSON.stringify({
    react: { range: '^18.2.0', owner: 'dsh-client-module-static-singleton', nodeGraph: false },
  }),
  'Client external ownership evidence differs',
)
assert(JSON.stringify(packageJson.dsh?.client?.external) === JSON.stringify(['react']),
  'Client must declare the singleton React ModuleLoader external')
assert(packageJson.dependencies?.react === undefined && packageJson.optionalDependencies?.react === undefined
  && packageJson.peerDependencies?.react === undefined, 'React must stay outside the Node package graph')
assert(packageJson.devDependencies?.react === manifest.supportedBaselines.clientExternals.react.range,
  'React development range differs from the Client external contract')
assert(
  JSON.stringify(manifest.supportedBaselines?.desktopSharedPackageContracts) === JSON.stringify([
    {
      id: 'desktop-0.1.5-rc.2-installed-runtime',
      sourceSha256: '210cacaf3842643ef6c124fd23cb3b67caf7008e97868c733550b56ba7a1e836',
      packageCount: 241,
      scope: 'historical-ownership-only-not-current-compatibility',
    },
    {
      id: 'desktop-0.1.6-alpha.1-generated-package-set',
      sourceSha256: '51b25ad67e6b0198edca0ec9baf8ebd06d26217dd33d1a2a4cce7e881382e6ea',
      packageCount: 246,
      scope: 'historical-ownership-only-not-current-compatibility',
      descriptorStatus: 'not-materialized',
    },
    {
      id: 'desktop-0.2.0-rc.2-signed-runtime',
      sourceSha256: '29561160fb7825c3968708f5700564f4381a976985fc270ee5dcc42e5a0a3a54',
      packageCount: 287,
      scope: 'installed-signed-desktop-peer-ownership-only-not-loaded-plugin',
    },
    {
      id: 'desktop-0.2.2-rc.5-signed-nightly-installer',
      sourceSha256: 'bc7390d0088b9a4e850e3e3bf3c4bf7e3eaf09752c0505d20b6f8215640ee0e8',
      packageCount: 336,
      scope: 'signed-installer-advertised-peer-ownership-only-not-loaded-plugin',
    },
    {
      id: 'desktop-0.2.3-alpha.4-signed-nightly-installer',
      sourceSha256: 'cd5f2ad6080a0b7c0334b3fc74f94911ac8b2b4b87971c36ba859eea50c86ad6',
      packageCount: 381,
      scope: 'signed-installer-advertised-peer-ownership-only-not-loaded-plugin',
    },
    {
      id: 'desktop-0.3.0-rc.1-signed-installer',
      sourceSha256: '22115c5264d6370c7c9737eca1fda30ff7ec3b54fd502cfebead8ea04d958ab0',
      packageCount: 390,
      scope: 'signed-installer-advertised-peer-ownership-only-not-loaded-plugin',
    },
    {
      id: 'desktop-0.3.0-rc.2-signed-installer',
      sourceSha256: '9910b4fdf158e784943d9f175b4bb4cfee362a29c3beea664c02c2fd9bba8f39',
      packageCount: 389,
      scope: 'signed-installer-advertised-peer-ownership-only-not-loaded-plugin',
    },
    {
      id: 'desktop-0.3.0-rc.3-signed-installer',
      sourceSha256: 'bc8068c708d8a2e9e11aff2aae6bf27675b99da03791a34225c0a0bcca971996',
      packageCount: 389,
      scope: 'signed-installer-advertised-peer-ownership-only-not-loaded-plugin',
    },
    {
      id: 'desktop-0.3.0-rc.5-signed-installer',
      sourceSha256: 'f29576fe1300a1e14b335cfc0b3b0e4420ca1af936873bd35d15282e958ad381',
      packageCount: 389,
      scope: 'signed-installer-advertised-peer-ownership-only-not-loaded-plugin',
    },
  ]),
  'Desktop shared-package contract evidence differs',
)
assert(
  manifest.capabilities?.some(capability => capability.id === 'desktop-shared-package-ownership'),
  'Desktop shared-package ownership capability is missing',
)
assert(
  manifest.capabilities?.some(capability => capability.id === 'strict-remote-result-codecs'),
  'strict Remote result codec capability is missing',
)
assert(
  manifest.capabilities?.some(capability => capability.id === 'strict-json-oauth-grant-normalization'),
  'strict JSON OAuth grant normalization capability is missing',
)

const peerRange = manifest.supportedBaselines?.dsh?.peerRange
assert(
  peerRange === '0.3.0-rc.5',
  'DSH peer range must admit only the exact current official target',
)
assert(packageJson.engines?.dsh === peerRange, 'top-level engines.dsh must declare the same host compatibility range')
const dshBaselines = manifest.supportedBaselines?.dsh?.baselines ?? []
assert(dshBaselines.length === 21, 'all twenty-one DSH pins must remain as qualification evidence')
assert(new Set(dshBaselines.map(entry => entry.release)).size === 21, 'DSH baseline releases must be unique')
const currentDsh = manifest.supportedBaselines.dsh
assert(JSON.stringify(currentDsh.admittedReleases) === JSON.stringify(['0.3.0-rc.5']),
  'only the exact current DSH release may be admitted')
assert(currentDsh.release === '0.3.0-rc.5'
  && currentDsh.tag === 'dsh-v0.3.0-rc.5'
  && currentDsh.commit === '42235f1263a2e7bd2e07617d27f498dcbb77a261',
  'current Core target must be the exact official 0.3.0-rc.5 tag')
assert(
  dshBaselines.some(entry => entry.release === '0.1.1-rc.2'
    && entry.commit === 'a772dbbde82780bff2b9394427e9f0a24cafa1d5'
    && entry.basedOnCommit === 'b150a551b8d465e31e418e1b2eaf5e79bbb7d28e'
    && entry.source === 'https://github.com/cloga/deepseek-harness'
    && entry.branch === 'cloga-pi-ai-model-api'
    && entry.modelsUi === 'settings-section-fallback'
    && entry.perModelApi === 'model-entry'),
  'controlled DSH Desktop rc.2 baseline is missing',
)
assert(
  dshBaselines.some(entry => entry.release === '0.1.2-rc.1'
    && entry.commit === 'a66e4702047846cdaa10c66c9d3df3951f5ea70d'
    && entry.modelsUi === 'provider-card'
    && entry.providerHeaders === 'fetch-validated-discovery'),
  'DSH rc.1 baseline is missing',
)
assert(
  dshBaselines.some(entry => entry.release === '0.1.3-alpha.1'
    && entry.tag === 'dsh-v0.1.3-alpha.1'
    && entry.commit === 'd347e703908d0406b7a7ef80e3a0e594d86b2215'
    && entry.modelsUi === 'provider-card'
    && entry.providerHeaders === 'fetch-validated-discovery'
    && entry.fileContentHelper === 'contentHasFile'),
  'DSH alpha.1 baseline is missing',
)
const officialCore = dshBaselines.find(entry => entry.release === '0.1.5-alpha.1')
assert(officialCore?.tag === 'dsh-v0.1.5-alpha.1'
  && officialCore.commit === '5dda764ed3aa172535a7967b06ff95d9cbfe536a'
  && officialCore.source === 'https://github.com/deepseek-ai/deepseek-harness'
  && officialCore.modelsUi === 'provider-card'
  && officialCore.providerHeaders === 'fetch-validated-discovery'
  && officialCore.strictModeCompat === 'route-switch'
  && officialCore.fileContentHelper === 'contentHasFile', 'official DSH 0.1.5-alpha.1 baseline is missing')
assert(officialCore.evidenceScope === 'unchanged-tagged-source-target'
  && officialCore.standaloneNpmArtifacts === 'not-tested'
  && officialCore.managedProviderValidation === 'synthetic-tagged-source-runtime', '0.1.5-alpha.1 must retain bounded tagged-source evidence, not artifact or live proof')
assert(JSON.stringify(officialCore.runtimeTests) === JSON.stringify([
  'tests/preview-route.spec.ts', 'tests/published-core.spec.ts', 'tests/single-route.spec.ts',
  'tests/fixtures/session-context-core.fixture.ts', 'tests/fixtures/remote-core.fixture.ts',
]), 'target tagged-runtime evidence inventory differs')
for (const path of officialCore.runtimeTests) await access(resolve(root, path))
const alpha2Core = dshBaselines.find(entry => entry.release === '0.1.5-alpha.2')
assert(alpha2Core?.tag === 'dsh-v0.1.5-alpha.2'
  && alpha2Core.commit === 'b2e3b2a0125854567a4a5fcba75782e42fe84901'
  && alpha2Core.source === officialCore.source && alpha2Core.modelsUi === officialCore.modelsUi
  && alpha2Core.providerHeaders === officialCore.providerHeaders && alpha2Core.strictModeCompat === officialCore.strictModeCompat
  && alpha2Core.fileContentHelper === officialCore.fileContentHelper
  && alpha2Core.evidenceScope === officialCore.evidenceScope && alpha2Core.standaloneNpmArtifacts === 'not-tested'
  && alpha2Core.managedProviderValidation === 'synthetic-tagged-source-runtime'
  && alpha2Core.resolvedProfileDiagnostics === 'plugin-owned-empty-modelErrors'
  && JSON.stringify(alpha2Core.runtimeTests) === JSON.stringify(officialCore.runtimeTests), 'alpha2 must retain exact bounded source-runtime evidence and profile diagnostics')
for (const [release, tag, commit] of [
  ['0.1.5-rc.1', 'dsh-v0.1.5-rc.1', '183f08e9c6dde7e36cd2318eaee70b0da08fb35e'],
  ['0.1.5-rc.2', 'dsh-v0.1.5-rc.2', 'fb2c4b9e698e30edb738bca4cf0618587db7d203'],
]) {
  const rcCore = dshBaselines.find(entry => entry.release === release)
  assert(rcCore?.tag === tag && rcCore.commit === commit
    && rcCore.source === officialCore.source && rcCore.modelsUi === officialCore.modelsUi
    && rcCore.providerHeaders === officialCore.providerHeaders && rcCore.strictModeCompat === officialCore.strictModeCompat
    && rcCore.fileContentHelper === officialCore.fileContentHelper
    && rcCore.evidenceScope === officialCore.evidenceScope && rcCore.standaloneNpmArtifacts === 'not-tested'
    && rcCore.managedProviderValidation === 'synthetic-tagged-source-runtime'
    && rcCore.resolvedProfileDiagnostics === 'plugin-owned-empty-modelErrors'
    && JSON.stringify(rcCore.runtimeTests) === JSON.stringify(officialCore.runtimeTests), `${release} must retain exact bounded source-runtime evidence and profile diagnostics`)
}
for (const dependency of manifest.supportedBaselines?.dsh?.packages ?? []) {
  assert(packageJson.peerDependencies?.[dependency] === peerRange, `${dependency} peer range differs`)
  assert(
    packageJson.devDependencies?.[dependency] === manifest.supportedBaselines.dsh.developmentRelease,
    `${dependency} development dependency must use the exact published baseline`,
  )
}

assert(manifest.supportedBaselines.dsh.developmentRelease === '0.3.0-rc.5', 'development must use the current official API baseline')
const declaredPackages = [...manifest.supportedBaselines.dsh.packages].sort()
const actualDshPeers = Object.keys(packageJson.peerDependencies).filter(name => name.startsWith('@deepseek-ai/dsh-')).sort()
assert(JSON.stringify(declaredPackages) === JSON.stringify(actualDshPeers), 'Core peer package inventory differs')
for (const [name, version] of Object.entries(packageJson.devDependencies)) {
  if (name.startsWith('@deepseek-ai/dsh-')) assert(version === manifest.supportedBaselines.dsh.developmentRelease, `${name} must use the exact development Core version`)
}
assert(packageJson.dependencies?.['@deepseek-ai/dsh-authorization'] === undefined
  && packageJson.devDependencies['@deepseek-ai/dsh-authorization'] === '0.3.0-rc.5',
  'authorization must use the Host peer at runtime and the current official development baseline')
assert(manifest.supportedBaselines.piAi === '1.9.0', 'managed provider evidence targets exact pi-ai 1.9.0')
const oldCore = dshBaselines.find(entry => entry.release === '0.1.1-rc.2')
assert(oldCore.evidenceScope === 'historical-regression-only' && oldCore.managedProviderValidation === 'not-verified', 'historical rc.2 must not claim new managed-provider validation')
const devCore = dshBaselines.find(entry => entry.release === '0.1.2-rc.1')
assert(devCore.evidenceScope === 'published-api-target' && devCore.managedProviderValidation === 'synthetic-published-adapter', 'rc.1 evidence must stay scoped to synthetic published-adapter tests')
assert(JSON.stringify(devCore.managedProviderTests) === JSON.stringify(['tests/preview-provider.spec.ts', 'tests/preview-route.spec.ts', 'tests/pi-provider-bridge.spec.ts']), 'published adapter evidence inventory differs')
const alphaCore = dshBaselines.find(entry => entry.release === '0.1.3-alpha.1')
assert(alphaCore.evidenceScope === 'unchanged-tagged-source-target'
  && alphaCore.standaloneNpmArtifacts === 'not-published'
  && alphaCore.managedProviderValidation === 'not-verified', 'alpha.1 source evidence must not pretend unavailable npm artifacts were tested')
const nativeHeaders = manifest.capabilities?.find(capability => capability.id === 'native-copilot-ide-headers')
assert(nativeHeaders?.required === true
  && nativeHeaders.evidenceScope === 'synthetic-native-stream-not-live-supplier'
  && nativeHeaders.sourceMarkers?.some(marker => marker.file === 'src/native-copilot-headers.ts'
    && marker.marker === 'llm-pi-ai/request-headers')
  && nativeHeaders.tests?.some(entry => entry.file === 'tests/fixtures/auto-review-copilot-core.fixture.ts'),
'native IDE headers must retain public-hook and synthetic native-stream evidence')
const nativeSync = manifest.capabilities?.find(capability => capability.id === 'confirmed-native-model-sync')
assert(nativeSync?.required === true
  && nativeSync.evidenceScope === 'tagged-native-settings-and-resolution-with-synthetic-catalog-proof-plus-separate-adapter-ownership-tests-not-live-provider'
  && nativeSync.sourceMarkers?.some(marker => marker.file === 'src/native-model-sync.ts'
    && marker.marker === 'planNativeModelSyncRouteApi')
  && nativeSync.sourceMarkers?.some(marker => marker.file === 'src/authorization-controller.ts'
    && marker.marker === "path: ['providers', GITHUB_COPILOT_PROVIDER_ID, 'api']")
  && nativeSync.tests?.some(entry => entry.file === 'tests/native-model-sync.spec.ts'
    && entry.name === 'sets one route API for missing catalog IDs only when account and existing native APIs agree')
  && nativeSync.tests?.some(entry => entry.file === 'tests/fixtures/native-model-sync-core.fixture.ts')
  && nativeSync.tests?.some(entry => entry.file === 'tests/fixtures/native-model-sync-core.fixture.ts'
    && entry.name === 'syncs a confirmed snapshot and conditional route API through real native Settings and model resolution across restart using synthetic catalog proof')
  && (await read('.github/workflows/ci.yml')).includes("['native-model-sync-core.fixture.ts',1]"),
  'native model sync evidence must retain conditional route API proof and bounded tagged-source fixture coverage')
const nativeAccountEvidence = manifest.capabilities?.find(capability => capability.id === 'copilot-session-accounts')
const reviewerAccountAssertion = 'expected all 37 native reviewer/account tests, none skipped'
assert(nativeAccountEvidence?.tests?.some(entry => entry.file === 'tests/native-copilot-access.spec.ts'
    && entry.name === 'qualifies the explicitly configured model ID only for account attribution')
  && nativeAccountEvidence.tests.some(entry => entry.file === 'tests/fixtures/auto-review-copilot-core.fixture.ts'
    && entry.name === 'records %s through real Loader qualification and synthetic stream delivery')
  && (await read('.github/workflows/ci.yml')).split(reviewerAccountAssertion).length === 3,
  'native account evidence must retain separate account qualification and executed synthetic delivery coverage')
const nativeWeb = manifest.capabilities?.find(capability => capability.id === 'native-web-ownership')
assert(nativeWeb?.required === true && nativeWeb.evidenceScope === 'native-web-composition-and-synthetic-tool-execution-not-live-search',
  'native web ownership must retain bounded composition evidence, not claim live search')
for (const [file, name] of [
  ['tests/native-web-composition.spec.ts', 'leaves the configured native web entry unchanged in the plugin overlay'],
  ['tests/native-web-composition.spec.ts', 'keeps native web tool execution for a Copilot Agent before and after plugin disposal'],
  ['tests/native-copilot-search.spec.ts', 'preserves native route-specific search preferences when Copilot search is not selected'],
  ['tests/native-copilot-search.spec.ts', 'honors explicit Copilot search selection over the native route preference'],
  ['tests/loader-composition.spec.ts', 'does not rewrite an existing provider profile when web is unavailable'],
  ['tests/config.spec.ts', 'preserves legacy search configuration without exposing it as an active setting'],
]) {
  assert(nativeWeb.tests?.some(entry => entry.file === file && entry.name === name), `native web acceptance is missing ${name}`)
}
const nativeSubagent = manifest.capabilities?.find(capability => capability.id === 'native-subagent-copilot-invocation')
assert(nativeSubagent?.required === true
  && nativeSubagent.evidenceScope === 'synthetic-two-account-tagged-source-native-provider-child-invocation-with-default-switch-and-explicit-model-configuration-not-live-or-session-account-policy'
  && nativeSubagent.tests?.some(entry => entry.file === 'tests/fixtures/subagent-copilot-core.fixture.ts'
    && entry.name === 'routes native Copilot children across a confirmed account switch')
  && nativeSubagent.tests?.some(entry => entry.file === 'tests/fixtures/native-subagent-copilot-core.fixture.ts'
    && entry.name === 'selects and concurrently dispatches native Copilot subagents with the plugin %s')
  && nativeSubagent.tests?.some(entry => entry.file === 'tests/session-accounts-host.spec.ts'
    && entry.name === 'freezes a running turn while allowing later Session/default choices independently'),
  'native subagent invocation must retain explicitly scoped source and account isolation evidence')
const hostEntry = await read('src/index.ts')
const clientEntry = await read('src/client.ts')
const overlay = await read('cordis.patch.yml')
assert(!/githubCopilotSearchRouter|resolveCandidates|routeSearchTools/u.test(hostEntry),
  'plugin Host must not own native web routing')
assert(hostEntry.includes('const provider = createNativeCopilotSearch(scope)')
  && hostEntry.includes('scope.effect(() => scope.web.registerSearchProvider(provider))')
  && hostEntry.includes('new NativeCopilotSearchController(scope, provider)')
  && (hostEntry.match(/registerSearchProvider/gu) ?? []).length === 1,
  'plugin Host may register only the optional native Copilot search backend')
const nativeSearch = await read('src/native-copilot-search.ts')
assert(nativeSearch.includes('available: () => active && selected()')
  && nativeSearch.includes("value.searchProvider === 'github-copilot-hosted'")
  && nativeSearch.includes('pending.size >= 4') && nativeSearch.includes('AbortSignal.timeout(25000)')
  && !/settings\.mutate|registerAdapter|registerConfigurableProviders/u.test(nativeSearch),
  'native search must preserve explicit native selection, bounded work and native ownership')
assert(!clientEntry.includes('ctx.remote.githubCopilotSearchRouting'), 'plugin Client must not activate retired search routing')
assert(!/github-copilot-(?:original-web|web-delegate|routed-web)/u.test(overlay),
  'plugin overlay must not isolate or replace native web')
const metadata = manifest.capabilities?.find(capability => capability.id === 'account-driven-provider-metadata')
const autoIntent = manifest.capabilities?.find(capability => capability.id === 'managed-copilot-auto-intent-continuity')
assert(autoIntent?.required === true
  && autoIntent.activation === 'retired-removed'
  && autoIntent.sourceMarkers.some(item => item.file === 'docs/automatic-model-routing.md'),
  'retired Auto intent must record explicit removal while retaining historical documentation')
assert(!/installAutoModelRouting|installParentModelFollow/u.test(hostEntry)
  && !(await read('src/preview-route.ts')).includes('installAutoModelRouting')
  && !clientEntry.includes('installAutoModelPresentation'),
  'retired plugin Auto and parent-follow must not be reactivated')
const retiredAuto = manifest.capabilities?.find(capability => capability.id === 'managed-copilot-auto-model-routing')
assert(retiredAuto?.required === true && retiredAuto.activation === 'retired-preserve-legacy-settings'
  && retiredAuto.tests.some(item => item.name === 'does not publish retired Auto routes or silently redirect their old selections')
  && retiredAuto.tests.some(item => item.name === 'leaves an explicit child route unchanged even when legacy parent-follow settings are present')
  && retiredAuto.tests.some(item => item.name === 'retains retired Auto settings as hidden legacy values without changing saved data'),
  'retired routing must preserve legacy settings and reject silent model substitution')
assert(metadata?.activation === 'validated-account-endpoints-and-capabilities', 'managed models must follow account endpoint and capability evidence')
const publicAdapter = manifest.capabilities?.find(capability => capability.id === 'public-adapter-account-model-route')
assert(publicAdapter?.activation === 'published-adapter-and-native-sdk', 'managed route must reuse the public adapter and native SDK')
assert(publicAdapter.sourceMarkers.some(item => item.file === 'src/request-body-timeout-marker.ts' && item.marker === 'COPILOT_REQUEST_BODY_TIMEOUT')
  && (await read('src/request-body-timeout.ts')).includes('REQUEST_BODY_TIMEOUT_MARKER'),
  'managed request-body timeout guidance must retain explicit source evidence')
assert(publicAdapter.tests.some(item => item.file === 'tests/request-body-timeout.spec.ts'),
  'managed request-body timeout observation must retain bounded/cancellation regression evidence')
assert(publicAdapter.sourceMarkers.some(item => item.file === 'src/responses-request-compression.ts' && item.marker === 'MAXIMUM_WORK_BYTES')
  && publicAdapter.sourceMarkers.some(item => item.file === 'src/responses-request-compression.ts'
    && item.marker === 'satisfiesCompressionSavings')
  && (await read('src/responses-request-compression.ts')).includes('Z_BEST_SPEED')
  && publicAdapter.tests.some(item => item.file === 'tests/responses-request-compression.spec.ts'
    && item.name === 'losslessly gzips eligible JSON and sets exact HTTP encoding and length without mutating headers'),
  'managed Responses compression must retain bounded lossless encoding and native admission evidence')
for (const [file, name] of [
  ['tests/responses-request-compression.spec.ts', 'skips bodies above the compression work limit'],
  ['tests/responses-request-compression.spec.ts', 'requires both the absolute and proportional savings thresholds'],
  ['tests/config.spec.ts', 'keeps managed Responses request compression default-off and boolean-only'],
  ['tests/preview-provider.spec.ts', 'preserves published-adapter JSON and usage across identity and gzip encoding'],
  ['tests/preview-provider.spec.ts', 'keeps caller-owned Fetch unchanged and does not resend a gzip 415 response'],
  ['tests/preview-provider.spec.ts', 'rechecks the request/account fence with both opt-ins and never dispatches revoked work'],
  ['tests/preview-provider.spec.ts', 'keeps native %s transport when the option is enabled'],
  ['tests/preview-provider.spec.ts', 'sends gzip with correct framing through Node Fetch'],
  ['tests/preview-provider.spec.ts', 'keeps original JSON for replay-scope checks after gzip without retiring the account'],
  ['tests/preview-provider.spec.ts', 'recompresses identical native JSON after HTTP 408 retries without an identity resend'],
  ['tests/preview-route.spec.ts', 'reads compression policy when a prepared Responses call reaches lazy HTTP dispatch'],
  ['tests/preview-route.spec.ts', 'does not let compressed wire bytes bypass native hard context admission'],
  ['tests/request-body-timeout.spec.ts', 'distinguishes original JSON composition from compressed HTTP body bytes'],
  ['tests/request-body-timeout.spec.ts', 'reports a skipped opt-in compression reason without changing identity diagnostics'],
]) {
  assert(publicAdapter.tests.some(item => item.file === file && item.name === name),
    `managed Responses compression must retain acceptance case: ${file}: ${name}`)
}
assert(publicAdapter.sourceMarkers.some(item => item.file === 'src/request-upload-evidence.ts' && item.marker === 'createRequestUploadObserver')
  && publicAdapter.tests.some(item => item.file === 'tests/request-upload-evidence.spec.ts'),
  'managed upload evidence must retain request-scoped public-event regression evidence')
assert(publicAdapter.sourceMarkers.some(item => item.file === 'src/copilot-stream-liveness.ts' && item.marker === 'COPILOT_STREAM_IDLE_TIMEOUT'),
  'managed byte-idle handling must retain explicit source evidence')
for (const name of [
  'allows real late output after the original semantic-idle boundary',
  'retains a native hard semantic deadline for an endless heartbeat stream',
]) {
  assert(publicAdapter.tests.some(item => item.file === 'tests/copilot-stream-adapter.spec.ts' && item.name === name),
    `managed liveness must retain unchanged-adapter regression: ${name}`)
}
assert(!manifest.capabilities.some(capability => capability.id === 'capability-gated-mixed-copilot-protocols'), 'unshipped Core capability requirement must be retired')
const genericSources = ['src/account-model-catalog.ts', 'src/account-model-source.ts', 'src/account-model-auth.ts', 'src/preview-provider.ts', 'src/preview-route.ts', 'src/pi-provider-bridge.ts', 'src/request-budget.ts', 'src/compaction-pressure.ts', 'src/pre-step-pressure.ts']
for (const path of genericSources) await verifyGenericSource(path)
assert(!(await read('src/model-protocol.ts')).includes('llmPiAiModelProtocol'), 'local catalog facts must not depend on an unshipped Core service')
const legacyRestore = manifest.capabilities.find(capability => capability.id === 'legacy-global-override-restoration')
assert(legacyRestore?.activation === 'legacy-restoration-only' && legacyRestore.newGlobalProtocolOverrides === false, 'legacy restoration must not acquire a new global protocol override')
assert(manifest.capabilities?.some(capability => capability.id === 'responses-public-reasoning-and-safe-replay-delegation'), 'Responses reasoning and Core replay delegation evidence is missing')

const reasoningPresentation = manifest.capabilities?.find(capability => capability.id === 'replay-safe-copilot-reasoning-presentation')
assert(reasoningPresentation?.activation === 'native-alpha4-client-renderer'
  && reasoningPresentation.owner === '@deepseek-ai/dsh-client-ui-chat', 'empty reasoning presentation must remain native-owned')
assert(!(await read('src/client.ts')).includes('installReasoningPresentation'), 'retired reasoning renderer interception must not return')
assert((await read('src/client.ts')).includes("export const inject = ['remote', 'slots']"), 'optional Chat services must not become authorization prerequisites')

const compatibility = await read('src/compatibility.ts')
assert(compatibility.includes(`peerRange: '${peerRange}'`), 'runtime compatibility range differs')
assert(compatibility.includes(`release: '${currentDsh.release}'`), 'runtime current Core target differs')
assert(compatibility.includes(`supportedReleases: [${currentDsh.admittedReleases.map(entry => `'${entry}'`).join(', ')}]`), 'runtime supported Core release inventory differs')
assert(
  compatibility.includes(`developmentRelease: '${manifest.supportedBaselines.dsh.developmentRelease}'`),
  'runtime development release differs',
)

assert(Array.isArray(manifest.capabilities) && manifest.capabilities.length > 0, 'capability inventory is missing')
const capabilityIds = new Set(manifest.capabilities.map(capability => capability.id))
assert(capabilityIds.size === manifest.capabilities.length, 'capability IDs must be unique')
const missingEvidence = []
for (const required of ['confirmed-native-model-sync', 'independent-copilot-accounts', 'account-quota-composer-usage', 'account-driven-provider-metadata', 'account-scoped-discovery-snapshot',
  'public-adapter-account-model-route', 'managed-request-budget-and-compaction-policy', 'managed-model-generation-and-lifetime', 'managed-http-auth-rejection-recovery', 'managed-responses-replay-scope-isolation', 'account-discovery-native-oauth',
  'canonical-owner-preservation', 'native-route-account-metadata', 'legacy-route-conflict-protection', 'legacy-global-override-restoration',
  'read-only-status-and-explicit-discovery', 'shared-copilot-credential-refresh', 'compact-account-row-and-auth-disclosure']) {
  assert(capabilityIds.has(required), `required plugin-only capability is missing: ${required}`)
}
for (const capability of manifest.capabilities) {
  assert(capability.required === true, `${capability.id} must be required`)
  assert(capability.sourceMarkers?.length > 0, `${capability.id} has no source evidence`)
  assert(capability.activation === 'retired-removed' || capability.tests?.length > 0, `${capability.id} has no test evidence`)
  for (const evidence of capability.sourceMarkers) {
    if (!(await read(evidence.file)).includes(evidence.marker))
      missingEvidence.push(`${capability.id} marker missing from ${evidence.file}: ${evidence.marker}`)
  }
  for (const test of capability.tests) {
    if (!(await testNames(test.file)).has(test.name))
      missingEvidence.push(`${capability.id} enabled test missing: ${test.name} (${test.file})`)
  }
}
assert(missingEvidence.length === 0, missingEvidence.join('\n'))
const alpha016Core = dshBaselines.find(entry => entry.release === '0.1.6-alpha.1')
assert(alpha016Core?.tag === 'dsh-v0.1.6-alpha.1'
  && alpha016Core.commit === '0a15e36e7f82b6ed45af6fa9759f29b40dcd965d'
  && alpha016Core.source === officialCore.source && alpha016Core.modelsUi === officialCore.modelsUi
  && alpha016Core.providerHeaders === officialCore.providerHeaders
  && alpha016Core.strictModeCompat === officialCore.strictModeCompat
  && alpha016Core.hostGrants === 'no-public-api-no-plugin-coupling'
  && alpha016Core.fileContentHelper === officialCore.fileContentHelper
  && alpha016Core.agentCreation === 'awaited-serial-agent-created'
  && alpha016Core.sessionHistory === 'request-header-and-projections-no-new-sync-history'
  && alpha016Core.mcpSdk === 'client-v2-tools-and-resource-pagination'
  && alpha016Core.ptcRuntime === 'dsh-ptc-runtime-and-workflow-ptc'
  && alpha016Core.sandboxShell === 'async-cancellable-preparation'
  && alpha016Core.configHotReload === 'serialized-coalesced-last-good-recovery'
  && alpha016Core.optionalPlugins === 'startup-policy-owned-by-consumer'
  && alpha016Core.attachmentCache === 'request-variants-under-dsh-cache-normalized-path-stable'
  && alpha016Core.imageOffload === 'durable-projection-then-retry'
  && alpha016Core.teamTools === 'spawn-teammate-and-provider-owned-task-pagination'
  && alpha016Core.evidenceScope === officialCore.evidenceScope
  && alpha016Core.standaloneNpmArtifacts === 'not-tested'
  && alpha016Core.managedProviderValidation === 'synthetic-tagged-source-runtime'
  && alpha016Core.resolvedProfileDiagnostics === 'plugin-owned-empty-modelErrors'
  && JSON.stringify(alpha016Core.runtimeTests) === JSON.stringify([
    'tests/preview-route.spec.ts', 'tests/published-core.spec.ts', 'tests/single-route.spec.ts',
    'tests/search-routing.spec.ts', 'tests/routed-web.spec.ts',
    'tests/tool-schema-compat.spec.ts', 'tests/fixtures/session-context-core.fixture.ts',
    'tests/fixtures/remote-core.fixture.ts',
  ]), '0.1.6-alpha.1 must declare exact lifecycle, MCP, PTC, sandbox, attachment, Team and source-runtime evidence')

const alpha0162Core = dshBaselines.find(entry => entry.release === '0.1.6-alpha.2')
assert(alpha0162Core?.tag === 'dsh-v0.1.6-alpha.2' && alpha0162Core.commit === 'ddefc45fbc7f8e46dd73185e68295696d1297887'
  && alpha0162Core.source === officialCore.source && alpha0162Core.modelsUi === officialCore.modelsUi
  && alpha0162Core.providerHeaders === officialCore.providerHeaders
  && alpha0162Core.strictModeCompat === officialCore.strictModeCompat
  && alpha0162Core.fileContentHelper === officialCore.fileContentHelper
  && alpha0162Core.agentCreation === alpha016Core.agentCreation
  && alpha0162Core.sessionHistory === alpha016Core.sessionHistory
  && alpha0162Core.strictRemoteCodecs === 'create-factories-with-legacy-schema-bridge'
  && alpha0162Core.roleChildDescriptorVersion === 3
  && alpha0162Core.roleChildCacheVersion === 2
  && alpha0162Core.roleChildHistory === 'unknown-legacy-history-fail-closed'
  && alpha0162Core.runtimeDependencies === 'public-resolution-and-unload'
  && alpha0162Core.clientSessionContext === 'multiple-session-owner-isolation'
  && alpha0162Core.evidenceScope === officialCore.evidenceScope
  && alpha0162Core.standaloneNpmArtifacts === 'not-tested'
  && alpha0162Core.managedProviderValidation === 'synthetic-tagged-source-runtime'
  && alpha0162Core.resolvedProfileDiagnostics === 'plugin-owned-empty-modelErrors'
  && JSON.stringify(alpha0162Core.runtimeTests) === JSON.stringify([
    ...alpha016Core.runtimeTests.slice(0, -2), 'tests/fixtures/alpha2-contracts-core.fixture.ts',
    'tests/fixtures/compaction-pressure-core.fixture.ts', 'tests/remote-codec.spec.ts', 'tests/dual-model-projection.spec.ts',
    ...alpha016Core.runtimeTests.slice(-2),
  ]), '0.1.6-alpha.2 must declare exact codec, child, dependency lifetime, Client owner and bounded source-runtime targets')
for (const path of alpha0162Core.runtimeTests) await access(resolve(root, path))

const rc020Core = dshBaselines.find(entry => entry.release === '0.2.0-rc.1')
assert(rc020Core?.tag === 'dsh-v0.2.0-rc.1' && rc020Core.commit === '4878cdabd87d4041bdaff61d04c966883b9fd07a'
  && rc020Core.source === officialCore.source && rc020Core.desktopRelease === '0.2.0-rc.1'
  && rc020Core.modelsUi === officialCore.modelsUi
  && rc020Core.providerHeaders === officialCore.providerHeaders
  && rc020Core.strictModeCompat === officialCore.strictModeCompat
  && rc020Core.fileContentHelper === officialCore.fileContentHelper
  && rc020Core.strictRemoteCodecs === alpha0162Core.strictRemoteCodecs
  && rc020Core.roleChildDescriptorVersion === alpha0162Core.roleChildDescriptorVersion
  && rc020Core.roleChildCacheVersion === alpha0162Core.roleChildCacheVersion
  && rc020Core.roleChildHistory === alpha0162Core.roleChildHistory
  && rc020Core.runtimeDependencies === alpha0162Core.runtimeDependencies
  && rc020Core.clientSessionContext === alpha0162Core.clientSessionContext
  && rc020Core.evidenceScope === 'unchanged-tagged-source-target'
  && rc020Core.standaloneNpmArtifacts === 'tested'
  && rc020Core.desktopPackageSet === 'not-materialized'
  && rc020Core.managedProviderValidation === 'synthetic-tagged-source-runtime'
  && rc020Core.resolvedProfileDiagnostics === alpha0162Core.resolvedProfileDiagnostics
  && JSON.stringify(rc020Core.runtimeTests) === JSON.stringify(alpha0162Core.runtimeTests),
  '0.2.0-rc.1 must declare exact source, package and bounded compatibility evidence without claiming Desktop package-set validation')
for (const path of rc020Core.runtimeTests) await access(resolve(root, path))
const rc0202Core = dshBaselines.find(entry => entry.release === '0.2.0-rc.2')
assert(rc0202Core?.tag === 'dsh-v0.2.0-rc.2' && rc0202Core.commit === '639ed015397290b3745d163aafe02ffee4aa3f84'
  && rc0202Core.source === rc020Core.source && rc0202Core.desktopRelease === '0.2.0-rc.2'
  && rc0202Core.modelsUi === rc020Core.modelsUi
  && rc0202Core.providerHeaders === rc020Core.providerHeaders
  && rc0202Core.strictRemoteCodecs === rc020Core.strictRemoteCodecs
  && rc0202Core.sessionFormatVersion === rc020Core.sessionFormatVersion
  && rc0202Core.evidenceScope === 'unchanged-tagged-source-target'
  && rc0202Core.standaloneNpmArtifacts === 'tested'
  && rc0202Core.desktopPackageSet === 'installed-descriptor-audited'
  && JSON.stringify(rc0202Core.runtimeTests) === JSON.stringify([
    ...rc020Core.runtimeTests.slice(0, -2), 'tests/fixtures/scoped-compaction-core.fixture.ts', 'tests/fixtures/model-exclusions-core.fixture.ts',
    ...rc020Core.runtimeTests.slice(-2),
  ]),
  '0.2.0-rc.2 must retain bounded source, npm and signed Desktop peer evidence')
for (const path of rc0202Core.runtimeTests) await access(resolve(root, path))
const alpha0214Core = dshBaselines.find(entry => entry.release === '0.2.1-alpha.5')
assert(alpha0214Core?.tag === 'dsh-v0.2.1-alpha.5' && alpha0214Core.commit === '1517a4dbca0a2789ff1d41ba439600f8547d23fa'
  && alpha0214Core.source === rc0202Core.source
  && alpha0214Core.desktopRelease === 'not-verified'
  && alpha0214Core.desktopPackageSet === 'not-materialized'
  && alpha0214Core.strictRemoteCodecs === rc0202Core.strictRemoteCodecs
  && alpha0214Core.roleChildDescriptorVersion === 3 && alpha0214Core.sessionFormatVersion === 4
  && alpha0214Core.standaloneNpmArtifacts === 'tested'
  && alpha0214Core.evidenceScope === 'unchanged-tagged-source-target',
  'alpha.5 must retain exact public runtime evidence without claiming Desktop artifact acceptance')
for (const path of alpha0214Core.runtimeTests) await access(resolve(root, path))
for (const path of ['tests/fixtures/alpha4-contracts-core.fixture.ts', 'tests/fixtures/copilot-usage-selector-core.fixture.ts',
  'tests/fixtures/auto-review-copilot-core.fixture.ts', 'tests/fixtures/copilot-accounts-persistence-core.fixture.ts']) {
  assert(alpha0214Core.runtimeTests.includes(path), `alpha.5 native qualification is missing ${path}`)
}
const rc3Core = dshBaselines.find(entry => entry.release === '0.2.1-rc.3')
assert(rc3Core?.tag === 'dsh-v0.2.1-rc.3' && rc3Core.commit === '1f81c047fc48fa190a683e469daa699857e9afe8'
  && rc3Core.source === rc0202Core.source
  && rc3Core.desktopRelease === 'not-verified'
  && rc3Core.desktopPackageSet === 'not-materialized'
  && rc3Core.webRuntimeConfig === 'volatile-provider-getters-required-config'
  && rc3Core.reviewerIdentity === 'exact-package-version-and-published-callback-identity'
  && rc3Core.evidenceScope === 'unchanged-tagged-source-target'
  && rc3Core.standaloneNpmArtifacts === 'tested',
  '0.2.1-rc.3 must retain its bounded historical qualification')
for (const path of rc3Core.runtimeTests) await access(resolve(root, path))
const candidateCore = dshBaselines.find(entry => entry.release === currentDsh.release)
assert(candidateCore?.tag === currentDsh.tag && candidateCore.commit === currentDsh.commit
  && candidateCore.source === rc0202Core.source
  && candidateCore.desktopRelease === 'official-windows-stable-mirror-hash-signature-verified'
  && candidateCore.desktopPackageSet === 'signed-installer-runtime-descriptor-audited-not-effective-profile'
  && candidateCore.webRuntimeConfig === 'volatile-provider-getters-required-config'
  && candidateCore.webSearchSelection === 'native-route-preference-with-explicit-copilot-selection'
  && candidateCore.reviewerIdentity === 'exact-package-version-and-published-callback-identity'
  && candidateCore.evidenceScope === 'unchanged-tagged-source-target'
  && candidateCore.standaloneNpmArtifacts === 'not-tested'
  && candidateCore.managedProviderValidation === 'not-verified',
  '0.3.0-rc.5 must not claim unrun runtime or artifact qualification')
for (const path of candidateCore.runtimeTests) await access(resolve(root, path))
for (const path of ['tests/native-web-composition.spec.ts', 'tests/native-copilot-search.spec.ts', 'tests/dual-model-host.spec.ts', 'tests/fixtures/native-model-sync-core.fixture.ts', 'tests/fixtures/auto-review-copilot-core.fixture.ts',
  'tests/fixtures/alpha4-contracts-core.fixture.ts']) {
  assert(candidateCore.runtimeTests.includes(path), `current candidate qualification is missing ${path}`)
}

const pluginSourcePaths = (await readdir(resolve(root, 'src'), { recursive: true }))
  .filter(path => path.endsWith('.ts'))
for (const sourcePath of pluginSourcePaths) {
  const source = await readFile(resolve(root, 'src', sourcePath), 'utf8')
  assert(!/@deepseek-ai\/dsh-(?:code-runtime|ptc-runtime|workflow-ptc|workflow-worker-thread|mcp|sandbox|shell|experimental-agent-team)/u.test(source),
    `plugin source must not acquire unowned 0.1.6 service dependencies: src/${sourcePath}`)
  assert(!/\b(?:HostGrant|hostGrants|spawn_teammate|team_task_(?:create|list|get|update))\b/u.test(source),
    `plugin source must not register or couple to Team/host-grant APIs: src/${sourcePath}`)
  assert(!/agent\/session-start|\.snapshotEvents\(|\.eventAt\(|\.ownEvents\(/u.test(source),
    `plugin production source must use 0.1.6 agent/created and projected Session state: src/${sourcePath}`)
}

const index = await read('src/index.ts')
for (const symbol of manifest.requiredExports?.['.'] ?? []) {
  assert(index.includes(symbol), `root export ${symbol} is missing`)
}
const expectedExportSubpaths = ['.', './client', './remote', './routed-web', './web-delegate', './manual-compaction-recovery', './deployment-baseline.json', './package.json']
if (usesCleanReleaseVersioning(packageJson.version)) expectedExportSubpaths.push(`./${displayLocale}`)
const declaredExportSubpaths = Object.keys(manifest.requiredExports ?? {}).sort()
const packageExportSubpaths = Object.keys(packageJson.exports ?? {}).sort()
assert(JSON.stringify(declaredExportSubpaths) === JSON.stringify([...expectedExportSubpaths].sort()), 'required export inventory differs')
assert(JSON.stringify(packageExportSubpaths) === JSON.stringify([...expectedExportSubpaths].sort()), 'package export set differs')

// A validated account metadata snapshot is allowed; an external proxy,
// ambient token dependency, or private Core import is not.
const guardedSources = [
  ...genericSources,
  'src/index.ts',
  'src/plan.ts',
  'src/copilot-auth.ts',
  'src/copilot-grant.ts',
  'src/search-routing.ts',
  'src/routed-web.ts',
  'src/web-delegate.ts',
  'src/search-backend.ts',
  'scripts/check-search-composition.mjs',
  'package.json',
  'cordis.patch.yml',
]
for (const path of guardedSources) {
  const source = await read(path)
  assert(!source.includes('copilot2api'), `${path} retains an external proxy dependency`)
  assert(!source.includes('COPILOT_GITHUB_TOKEN'), `${path} retains a placeholder token dependency`)
  assert(!source.includes('dsh-web-search-provider'), `${path} retains an external search integration dependency`)
  assert(!/@deepseek-ai\/dsh-[^/'"\s]+\/(?:src|lib)\//u.test(source), `${path} imports private Core artifacts`)
}
for (const path of genericSources) {
  assert(!/\b(?:process|Bun|Deno)\s*\.\s*env\b/u.test(await read(path)), `${path} reads ambient environment credentials`)
}

const agents = await read('AGENTS.md')
for (const heading of [
  '## Product and architecture',
  '## File map',
  '## Non-negotiable invariants',
  '## Supported DSH seams',
  '## Distribution and release invariants',
  '## Mechanical verification',
  '## Issue, branch, and PR workflow',
]) {
  assert(agents.includes(heading), `AGENTS.md is missing ${heading}`)
}
assert((await read('CLAUDE.md')).includes('[AGENTS.md](./AGENTS.md)'), 'CLAUDE.md must link AGENTS.md')
assert((await read('CONTRIBUTING.md')).includes('GitHub Releases and npm are the default distribution channels'), 'CONTRIBUTING.md release contract is missing')
assert((await read('SECURITY.md')).includes('/security/advisories/new'), 'SECURITY.md private reporting path is missing')
assert((await read('.github/PULL_REQUEST_TEMPLATE.md')).includes('## Contract checklist'), 'pull request contract checklist is missing')
assert((await read('.github/ISSUE_TEMPLATE/bug.yml')).includes('DSH baseline'), 'bug issue form is missing the DSH baseline')

for (const path of [
  'AGENTS.md',
  'CONTRIBUTING.md',
  'README.md',
  'README.zh.md',
  '.github/ISSUE_TEMPLATE/bug.yml',
  '.github/PULL_REQUEST_TEMPLATE.md',
]) {
  const source = await read(path)
  assert(!source.includes('0.1.2-alpha.5'), `${path} retains the superseded alpha.5 release`)
  assert(!source.includes('db6bdc3576c2d4e7c965e8e3ed0c2a731eed87f5'), `${path} retains the superseded alpha.5 commit`)
}

const workflow = (await read('.github/workflows/ci.yml')).replaceAll('\r\n', '\n')
assertTaggedRuntimeClosure(workflow)
assertTaggedRuntimeClosure(releaseWorkflow)
assert(workflow.includes('commit: 42235f1263a2e7bd2e07617d27f498dcbb77a261')
  && workflow.includes('ref: ${{ matrix.commit }}')
  && !workflow.includes('matrix.dsh.'), 'CI must gate the exact current DSH source, not historical pins')
const publishedAdapterJob = workflow.split('\n  published-adapter:\n')[1]?.split('\n  release-ready:\n')[0] ?? ''
for (const file of ['tests/copilot-stream-liveness.spec.ts', 'tests/copilot-stream-adapter.spec.ts']) {
  assert(publishedAdapterJob.includes(file) && (await read('scripts/verify-tagged-core.mjs')).includes(file),
    `managed liveness regression must run against published and tagged adapters: ${file}`)
}
assert(publishedAdapterJob.includes('--release 0.3.0-rc.5')
  && publishedAdapterJob.includes('--candidate true')
  && publishedAdapterJob.includes('DSH_PUBLISHED_CORE_RELEASE: 0.3.0-rc.5')
  && publishedAdapterJob.includes('vitest.candidate-published.config.ts')
  && !publishedAdapterJob.includes('matrix.release'), 'published-artifact CI must target only exact DSH 0.3.0-rc.5')
const subagentClosure = "pnpm install --frozen-lockfile --filter '@deepseek-ai/dsh-subagent...'"
for (const [path, source] of [['CI', workflow], ['Release', releaseWorkflow]]) {
  assert(source.includes(subagentClosure), `${path} must install the alpha2 native child-descriptor closure`)
}
assert(workflow.includes(`working-directory: dsh-upstream\n        run: ${subagentClosure}`),
  'CI must install the native child-descriptor closure in its exact pinned Core checkout')
for (const command of [
  '42235f1263a2e7bd2e07617d27f498dcbb77a261',
  'pnpm install --frozen-lockfile',
  "pnpm install --frozen-lockfile --filter '@deepseek-ai/dsh-llm-pi-ai...'",
  'node scripts/verify-tagged-core.mjs prepare',
  'node node_modules/vitest/vitest.mjs run --config',
  'pnpm verify:upstream -- dsh-upstream',
  'pnpm verify:controlled-core -- dsh-upstream',
  'pnpm verify',
  'pnpm pack --pack-destination artifacts',
]) {
  assert(workflow.includes(command), `CI is missing ${command}`)
}
for (const marker of [
  'workflow_call:',
  'group: dsh-github-copilot-release',
  "github.event_name == 'push' && github.ref == 'refs/heads/main'",
  'fetch-depth: 0',
  'scripts/release-policy.mjs --plan',
  '42235f1263a2e7bd2e07617d27f498dcbb77a261',
  '--release 0.3.0-rc.5',
  'node scripts/verify-tagged-core.mjs prepare',
  'node node_modules/vitest/vitest.mjs run --config',
  'pnpm verify:upstream -- dsh-upstream',
  'pnpm verify:controlled-core -- dsh-upstream',
  'scripts/publish-release.mjs',
  'scripts/prepare-release-artifact.mjs',
  'scripts/publish-npm.mjs',
  'id-token: write',
  'npm@11.21.0',
]) {
  assert(releaseWorkflow.includes(marker), `Release workflow is missing ${marker}`)
}
for (const marker of [
  'release-ready:',
  'Require all compatibility and package checks',
  'scripts/release-policy.mjs --base',
  'uses: ./.github/workflows/release.yml',
]) assert(workflow.includes(marker), `CI release gate is missing ${marker}`)
const orderedReleaseSteps = [
  'fetch-depth: 0',
  'path: release-tools',
  '- run: pnpm install --frozen-lockfile',
  '- name: Install pinned Core pi-ai closure',
  '- run: pnpm verify:upstream -- dsh-upstream',
  '- run: pnpm verify:controlled-core -- dsh-upstream',
  '- name: Verify plugin package',
  '- name: Recover original release archive or pack once',
  'node release-tools/scripts/prepare-release-artifact.mjs',
  '- name: Verify packed archive',
  'pnpm verify:tarball --',
  '- name: Write and verify SHA-256 manifest',
  'sha256sum -- *.tgz > SHA256SUMS',
  'sha256sum --check SHA256SUMS',
  '- name: Publish exact annotated tag and immutable GitHub Release',
  'scripts/publish-release.mjs',
  '- name: Publish the same verified archive to npm and verify integrity',
  'publisher_version=',
  'cmp -- artifacts/SHA256SUMS release-tools/artifacts/SHA256SUMS',
  'node "release-tools/scripts/publish-npm.mjs"',
]
let priorReleaseStep = -1
for (const step of orderedReleaseSteps) {
  const index = releaseWorkflow.indexOf(step)
  assert(index > priorReleaseStep, `Release workflow step is missing or out of order: ${step}`)
  priorReleaseStep = index
}
try {
  await access(resolve(root, '.github/workflows/publish.yml'))
  assert(false, 'obsolete npm Publish workflow still exists')
} catch (error) {
  if (error?.code !== 'ENOENT') throw error
}

const patch = await read('cordis.patch.yml')
assert(!/^\s*(?:-\s*)?searchProvider\s*:/mu.test(patch), 'bundle must not override the profile-wide search provider')
assert((patch.match(/^- insert:/gmu) ?? []).length === 1, 'bundle patch must have one insert')
assert((patch.match(/^\s+- id: github-copilot$/gmu) ?? []).length === 1, 'bundle patch must have one integration entry')

console.log(`Verified ${manifest.baseline.id} ${manifest.package.version} (${manifest.capabilities.length} capabilities).`)
