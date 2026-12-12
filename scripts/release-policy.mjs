import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPOSITORY = 'cloga/dsh-github-copilot'
const PACKAGE_NAME = 'dsh-github-copilot'
export const PLUGIN_DISPLAY_NAME = 'GitHub Copilot for DSH'
const cleanVersionFloor = '0.5.0-alpha.1'
const importantPaths = new Set([
  'cordis.patch.yml', 'deployment-baseline.json',
  'package.json', 'locale/en.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml',
  'scripts/autonomy-evaluation.mjs', 'scripts/check-search-composition.mjs',
  'scripts/release-policy.mjs', 'scripts/select-core-release.mjs', 'tests/fixtures/autonomy-evaluation.json',
  'tsconfig.json', 'tsconfig.tests.json', 'tsdown.config.ts', 'vitest.config.ts',
])
const importantPrefixes = ['src/', 'lib/']
const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

function normalizePath(file) {
  if (typeof file !== 'string') throw new Error('Changed file paths must be strings')
  return file.replaceAll('\\', '/').replace(/^(\.\/)+/, '')
}

export function isImportantFile(file) {
  const path = normalizePath(file)
  return importantPaths.has(path) || importantPrefixes.some(prefix => path.startsWith(prefix))
}

export function parseVersion(version) {
  if (typeof version !== 'string') throw new Error(`Invalid version ${JSON.stringify(version)}: expected canonical SemVer`)
  const match = semverPattern.exec(version)
  if (!match) throw new Error(`Invalid version ${JSON.stringify(version)}: expected canonical SemVer`)
  return {
    major: BigInt(match[1]), minor: BigInt(match[2]), patch: BigInt(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
    build: match[5] === undefined ? [] : match[5].split('.'),
  }
}

export function compareVersions(left, right) {
  const a = parseVersion(left)
  const b = parseVersion(right)
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0
    return a.prerelease.length === 0 ? 1 : -1
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length)
  for (let index = 0; index < length; index++) {
    const leftId = a.prerelease[index]
    const rightId = b.prerelease[index]
    if (leftId === undefined || rightId === undefined) return leftId === undefined ? -1 : 1
    if (leftId === rightId) continue
    const leftNumeric = /^\d+$/.test(leftId)
    const rightNumeric = /^\d+$/.test(rightId)
    if (leftNumeric && rightNumeric) return BigInt(leftId) > BigInt(rightId) ? 1 : -1
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    return leftId > rightId ? 1 : -1
  }
  return 0
}

export function isPrereleaseVersion(version) {
  return parseVersion(version).prerelease.length > 0
}

export function usesCleanReleaseVersioning(version) {
  const { major, minor, patch } = parseVersion(version)
  return compareVersions(`${major}.${minor}.${patch}`, '0.5.0') >= 0
}

export function assertCleanReleaseVersion(version) {
  const { prerelease, build } = parseVersion(version)
  if (build.length || (prerelease.length && (prerelease.length !== 2
    || !['alpha', 'beta', 'rc'].includes(prerelease[0]) || !/^[1-9]\d*$/.test(prerelease[1])))) {
    throw new Error('Expected clean release SemVer: X.Y.Z or X.Y.Z-(alpha|beta|rc).N with a positive iteration')
  }
}

export function dshHostTag(core) {
  assertCleanReleaseVersion(core)
  return `dsh-${core}`
}

export function assertDshVersionIdentity(version, engineVersion, baselineVersion) {
  if (typeof engineVersion !== 'string' || typeof baselineVersion !== 'string') {
    throw new Error('DSH version identity requires engines.dsh and the deployment baseline release')
  }
  if (engineVersion !== baselineVersion) {
    throw new Error(`engines.dsh ${engineVersion} does not match deployment baseline ${baselineVersion}`)
  }
  const plugin = parseVersion(version)
  const core = parseVersion(engineVersion)
  if (usesCleanReleaseVersioning(version)) {
    assertCleanReleaseVersion(version)
    dshHostTag(engineVersion)
    return
  }
  if (plugin.build.length > 0 || core.build.length > 0) {
    throw new Error('DSH version identity must not use build metadata')
  }
  if (plugin.major !== 0n || plugin.minor !== 1n || plugin.patch !== 0n
    || plugin.prerelease[0] !== 'alpha'
    || !/^[1-9]\d*$/.test(plugin.prerelease[1] ?? '')) {
    throw new Error('exact-Core plugin versions must use 0.1.0-alpha.<positive iteration> before the DSH suffix')
  }
  const marker = plugin.prerelease.lastIndexOf('dsh')
  if (marker !== 2) {
    throw new Error('plugin prerelease must include its exact DSH Core version as a .dsh.<version> suffix')
  }
  const expected = ['dsh', core.major.toString(), core.minor.toString(), core.patch.toString(), ...core.prerelease].join('.')
  const actual = plugin.prerelease.slice(marker).join('.')
  if (actual !== expected) {
    throw new Error(`plugin prerelease DSH suffix ${actual} does not match ${engineVersion}; expected ${expected}`)
  }
}

export function assertReleaseLines(baseline) {
  const lines = baseline?.releaseLines
  if (!Array.isArray(lines) || lines.length === 0) throw new Error('Exact-Core release mapping is missing')
  const cores = new Set()
  const versions = new Set()
  for (const line of lines) {
    if (!line || !['published', 'pending'].includes(line.status)) throw new Error('Invalid release mapping status')
    parseVersion(line.core)
    parseVersion(line.version)
    if (cores.has(line.core) || versions.has(line.version)) throw new Error('Duplicate release mapping')
    cores.add(line.core)
    versions.add(line.version)
    if (usesCleanReleaseVersioning(line.version) || parseVersion(line.version).prerelease.includes('dsh')) {
      assertDshVersionIdentity(line.version, line.core, line.core)
    } else if (line.status !== 'published') {
      throw new Error('Only historical published anchors may omit the DSH suffix')
    }
    if (!baseline.supportedBaselines?.dsh?.baselines?.some(entry => entry.release === line.core)) {
      throw new Error(`Release mapping has no exact Core baseline: ${line.core}`)
    }
    if (line.previousVersion !== undefined) {
      if (line.status !== 'pending' || versions.has(line.previousVersion)
        || compareVersions(line.previousVersion, line.version) >= 0) {
        throw new Error('Invalid previous version for a pending exact-Core release')
      }
      assertDshVersionIdentity(line.previousVersion, line.core, line.core)
      versions.add(line.previousVersion)
    }
  }
  const current = lines.find(line => line.core === baseline.supportedBaselines?.dsh?.release)
  if (current?.version !== baseline.package?.version) throw new Error('Current release mapping differs from package version')
  return lines
}

export function selectCoreRelease(baseline, core) {
  parseVersion(core)
  const line = assertReleaseLines(baseline).find(entry => entry.core === core)
  if (!line) throw new Error(`No release mapping for exact DSH Core ${core}`)
  return {
    ...line,
    ...(line.status === 'published' ? {
      npmSpec: `${PACKAGE_NAME}@${line.version}`,
      releaseUrl: `https://github.com/${REPOSITORY}/releases/tag/v${line.version}`,
      archiveUrl: exactInstallUrl(line.version),
    } : {}),
  }
}

export async function verifyCoreReleaseAvailability(baseline, core, { fetchImpl = fetch } = {}) {
  const line = selectCoreRelease(baseline, core)
  const result = await verifyMappedRelease(line, fetchImpl)
  if (result.status !== 'published' && line.previousVersion !== undefined) {
    return verifyMappedRelease({ core, version: line.previousVersion, status: 'published' }, fetchImpl)
  }
  return result
}

async function verifyMappedRelease(line, fetchImpl) {
  const { core } = line
  const version = line.version
  const releaseResponse = await fetchImpl(
    `https://api.github.com/repos/${REPOSITORY}/releases/tags/v${version}`,
    { headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15_000) },
  )
  if (releaseResponse.status === 404) {
    if (line.status === 'published') throw new Error(`Mapped GitHub Release v${version} is not observable`)
    return { ...line, status: 'pending' }
  }
  if (!releaseResponse.ok) throw new Error(`GitHub Release lookup failed (${releaseResponse.status})`)
  let release
  try { release = await releaseResponse.json() } catch { throw new Error('GitHub Release metadata is invalid') }
  if (release?.tag_name !== `v${version}` || release.draft !== false
    || release.prerelease !== isPrereleaseVersion(version)
    || !Array.isArray(release.assets)
    || !release.assets.some(asset => asset.name === `${PACKAGE_NAME}-${version}.tgz`)
    || !release.assets.some(asset => asset.name === 'SHA256SUMS')) {
    throw new Error(`GitHub Release v${version} does not match the mapped published prerelease assets`)
  }
  const npmResponse = await fetchImpl(
    `https://registry.npmjs.org/${PACKAGE_NAME}/${encodeURIComponent(version)}`,
    { signal: AbortSignal.timeout(15_000) },
  )
  if (npmResponse.status === 404) {
    if (line.status === 'published') throw new Error(`Mapped npm version ${version} is not observable`)
    return { ...line, status: 'incomplete' }
  }
  if (!npmResponse.ok) throw new Error(`npm version lookup failed (${npmResponse.status})`)
  let npm
  try { npm = await npmResponse.json() } catch { throw new Error('npm version metadata is invalid') }
  if (npm?.name !== PACKAGE_NAME || npm.version !== version
    || npm.engines?.dsh !== core) {
    throw new Error(`npm ${PACKAGE_NAME}@${version} does not verify exact DSH Core ${core}`)
  }
  return {
    ...line, status: 'published',
    npmSpec: `${PACKAGE_NAME}@${version}`,
    releaseUrl: `https://github.com/${REPOSITORY}/releases/tag/v${version}`,
    archiveUrl: exactInstallUrl(version),
  }
}

function exactInstallUrl(version) {
  return `https://github.com/${REPOSITORY}/releases/download/v${version}/${PACKAGE_NAME}-${version}.tgz`
}

function assertReadmeMetadata(readme, label, version) {
  const url = exactInstallUrl(version)
  if (typeof readme !== 'string' || !readme.includes(url)) {
    throw new Error(`${label} must include the exact release install URL ${url}`)
  }
}

export function assertReleaseMetadata({ version, readme, readmeZh, baseline, dshVersion, peers }) {
  parseVersion(version)
  assertReadmeMetadata(readme, 'README.md', version)
  assertReadmeMetadata(readmeZh, 'README.zh.md', version)
  if (!baseline || baseline.package?.name !== PACKAGE_NAME || baseline.package?.version !== version) {
    throw new Error(`deployment-baseline.json package must identify ${PACKAGE_NAME} at version ${version}`)
  }
  if (baseline.baseline?.source !== `https://github.com/${REPOSITORY}`) {
    throw new Error(`deployment-baseline.json baseline.source must be https://github.com/${REPOSITORY}`)
  }
  if (dshVersion !== undefined || baseline.supportedBaselines?.dsh?.release !== undefined) {
    assertDshVersionIdentity(version, dshVersion, baseline.supportedBaselines?.dsh?.release)
    assertReleaseLines(baseline)
    for (const [name, range] of Object.entries(peers ?? {})) {
      if (name.startsWith('@deepseek-ai/dsh-') && range !== dshVersion) {
        throw new Error(`Core peer ${name} differs from exact engines.dsh ${dshVersion}`)
      }
    }
  }
}

export function assessChange({ baseManifest, manifest, files, readme, readmeZh, baseline }) {
  if (manifest?.name !== PACKAGE_NAME || baseManifest?.name !== PACKAGE_NAME) {
    throw new Error(`Both package manifests must identify ${PACKAGE_NAME}`)
  }
  const version = manifest.version
  const comparison = compareVersions(version, baseManifest.version)
  if (!Array.isArray(files)) throw new Error('Changed files must be an array')
  const important = files.some(isImportantFile)
  const newCoreLine = typeof manifest.engines?.dsh === 'string'
    && typeof baseManifest.engines?.dsh === 'string'
    && manifest.engines.dsh !== baseManifest.engines.dsh
  if (comparison < 0) throw new Error(`Version downgrade is forbidden: ${baseManifest.version} -> ${version}`)
  if ((important || newCoreLine) && comparison <= 0) {
    throw new Error(`Important changes require a strictly newer SemVer than ${baseManifest.version}; update package.json, both READMEs, and deployment-baseline.json`)
  }
  const bumped = comparison > 0
  if (bumped) {
    assertCleanReleaseVersion(version)
    if (manifest.engines?.dsh !== undefined && compareVersions(version, cleanVersionFloor) < 0) {
      throw new Error(`New exact-Core releases must be at least ${cleanVersionFloor}`)
    }
  }
  if (newCoreLine) {
    const lines = assertReleaseLines(baseline)
    if (!lines.some(line => line.core === baseManifest.engines.dsh
      && line.version === baseManifest.version && line.status === 'published')) {
      throw new Error('New Core line must preserve the previous published exact-Core anchor')
    }
  }
  if (bumped || manifest.engines?.dsh !== undefined || parseVersion(version).prerelease.includes('dsh')) assertReleaseMetadata({
    version, readme, readmeZh, baseline, dshVersion: manifest.engines?.dsh, peers: manifest.peerDependencies,
  })
  return { important, bumped, version }
}

function assertSha(sha, label) {
  if (typeof sha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) {
    throw new Error(`${label} must resolve to a full Git commit SHA`)
  }
}

export function assessPlan({ manifest, head, tagInfo = null, files = [], githubRef = '' }) {
  if (manifest?.name !== PACKAGE_NAME) throw new Error(`package.json must identify ${PACKAGE_NAME}`)
  const version = manifest.version
  parseVersion(version)
  if (usesCleanReleaseVersioning(version)) {
    assertCleanReleaseVersion(version)
    dshHostTag(manifest.engines?.dsh)
  }
  assertSha(head, 'HEAD')
  const tag = `v${version}`
  const recovery = githubRef.startsWith('refs/tags/')
  if (recovery && githubRef !== `refs/tags/${tag}`) {
    throw new Error(`Tag recovery requires GITHUB_REF refs/tags/${tag}; received ${githubRef}`)
  }
  if (tagInfo === null) {
    if (recovery) throw new Error(`Tag recovery requires existing annotated tag ${tag} pointing to HEAD; fetch tags first`)
    return { release: true, tag, sha: head, prerelease: isPrereleaseVersion(version) }
  }
  if (tagInfo.type !== 'tag') throw new Error(`${tag} must be an annotated tag; lightweight tags are not accepted`)
  assertSha(tagInfo.sha, tag)
  if (tagInfo.manifest?.name !== PACKAGE_NAME) throw new Error(`${tag} package.json must identify ${PACKAGE_NAME}`)
  parseVersion(tagInfo.manifest.version)
  if (tagInfo.manifest.version !== version) throw new Error(`${tag} package.json version ${tagInfo.manifest.version} does not match ${version}`)
  if (tagInfo.sha === head) return { release: true, tag, sha: head, prerelease: isPrereleaseVersion(version) }
  if (recovery) throw new Error(`Tag recovery requires ${tag} to point to HEAD (${head})`)
  if (!Array.isArray(files)) throw new Error('Changed files must be an array')
  if (files.some(isImportantFile)) {
    throw new Error(`merged important changes lack a new version: ${tag} does not point to HEAD; bump package.json, both READMEs, and deployment-baseline.json`)
  }
  if (tagInfo.isAncestor !== true) throw new Error(`${tag} is not an ancestor of HEAD; fetch complete history and investigate the release tag`)
  // Re-run publication against the exact tagged commit even when only docs/tests
  // followed it. This reconciles a missing release, stranded draft, incomplete
  // assets, or an uncertain prior write instead of silently treating a tag as
  // proof that publication completed. An already immutable release is read-only.
  return { release: true, tag, sha: tagInfo.sha, prerelease: isPrereleaseVersion(version) }
}

export function parseChangedFiles(output) {
  if (output === '') return []
  if (typeof output !== 'string' || !output.endsWith('\0')) throw new Error('Expected NUL-terminated git diff --name-only -z output')
  return output.slice(0, -1).split('\0')
}

function parseJson(text, label) {
  try { return JSON.parse(text) } catch (error) { throw new Error(`Cannot parse ${label}: ${error.message}`) }
}

export function runCli(args, {
  cwd = process.cwd(), env = process.env,
  git = argv => spawnSync('git', argv, { cwd, encoding: 'utf8', shell: false }),
  appendOutput = (path, text) => appendFileSync(path, text, 'utf8'),
  log = text => console.log(text),
} = {}) {
  const planning = args.length === 1 && args[0] === '--plan'
  const checking = args.length === 2 && args[0] === '--base'
  if (!planning && !checking) throw new Error('Usage: node scripts/release-policy.mjs --base REF | --plan')
  const base = checking ? args[1] : null
  if (checking && (typeof base !== 'string' || !base || /^-/.test(base) || /[\0\r\n]/.test(base))) {
    throw new Error('--base requires a non-option Git ref without NUL or line breaks')
  }
  const invokeGit = (argv, allowMissing = false) => {
    const result = git(argv)
    if (result.status === 0) return result.stdout ?? ''
    if (allowMissing && result.status === 1) return null
    const detail = result.error?.message || result.stderr?.trim() || `exit ${result.status}`
    throw new Error(`git ${argv[0]} failed: ${detail}. Ensure the base ref, tags and complete history are fetched`)
  }
  const readHead = name => invokeGit(['show', `HEAD:${name}`])
  const changedSince = ref => parseChangedFiles(invokeGit(['diff', '--name-only', '-z', '--no-renames', ref, 'HEAD', '--']))
  const manifest = parseJson(readHead('package.json'), 'package.json')
  let decision
  if (checking) {
    decision = assessChange({
      baseManifest: parseJson(invokeGit(['show', `${base}:package.json`]), `${base}:package.json`),
      manifest, files: changedSince(base), readme: readHead('README.md'), readmeZh: readHead('README.zh.md'),
      baseline: parseJson(readHead('deployment-baseline.json'), 'deployment-baseline.json'),
    })
  } else {
    const head = invokeGit(['rev-parse', '--verify', 'HEAD^{commit}']).trim()
    const ref = `refs/tags/v${manifest.version}`
    const exists = invokeGit(['show-ref', '--verify', '--quiet', ref], true) !== null
    let tagInfo = null
    let files = []
    if (exists) {
      const type = invokeGit(['cat-file', '-t', ref]).trim()
      if (type !== 'tag') throw new Error(`${ref} must be an annotated tag; lightweight tags are not accepted`)
      const sha = invokeGit(['rev-parse', '--verify', `${ref}^{commit}`]).trim()
      tagInfo = {
        type, sha, manifest: parseJson(invokeGit(['show', `${ref}:package.json`]), `${ref}:package.json`),
        isAncestor: sha === head || invokeGit(['merge-base', '--is-ancestor', sha, head], true) !== null,
      }
      if (sha !== head) files = changedSince(sha)
    }
    decision = assessPlan({ manifest, head, tagInfo, files, githubRef: env.GITHUB_REF ?? '' })
    if (env.GITHUB_OUTPUT) appendOutput(env.GITHUB_OUTPUT, `release=${decision.release}\ntag=${decision.tag}\nsha=${decision.sha}\nprerelease=${decision.prerelease}\n`)
  }
  log(JSON.stringify(decision))
  return decision
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { runCli(process.argv.slice(2)) } catch (error) {
    console.error(`Release policy: ${error.message}`)
    process.exitCode = 1
  }
}
