import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, appendFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertCleanReleaseVersion, assertDshVersionIdentity, assertReleaseLines, compareVersions,
  dshHostTag, parseVersion, usesCleanReleaseVersioning,
} from './release-policy.mjs'
import { readTarball } from './verify-tarball.mjs'

const NAME = 'dsh-github-copilot'
const REGISTRY = 'https://registry.npmjs.org/'
const REPOSITORY = `cloga/${NAME}`
const READBACK_TIMEOUT_MS = 10 * 60_000
const READBACK_INTERVAL_MS = 15_000
const check = (ok, message) => { if (!ok) throw new Error(message) }
const integrity = bytes => `sha512-${createHash('sha512').update(bytes).digest('base64')}`
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function distributionTag(version) {
  const parsed = parseVersion(version)
  if (usesCleanReleaseVersioning(version)) assertCleanReleaseVersion(version)
  check(parsed.build.length === 0, 'npm versions must not contain build metadata')
  const tag = parsed.prerelease[0] ?? 'latest'
  check(['alpha', 'beta', 'rc', 'latest'].includes(tag), 'Unsupported distribution channel')
  check(tag !== 'latest' || parsed.prerelease.length === 0, 'latest is stable-only')
  return tag
}

function isSameVersionPrereleasePromotion(current, target) {
  const previous = parseVersion(current)
  const next = parseVersion(target)
  return previous.prerelease.length > 0 && next.prerelease.length === 0
    && previous.major === next.major && previous.minor === next.minor && previous.patch === next.patch
    && compareVersions(current, target) < 0
}

export function validatePublicPackage(pkg) {
  check(pkg?.name === NAME && pkg.private === undefined && pkg.type === 'module' && pkg.license === 'MIT',
    'Public package identity, private flag, module type or license differs')
  check(pkg.repository?.url === `git+https://github.com/${REPOSITORY}.git`, 'Public package repository differs')
  check(pkg.publishConfig?.registry === REGISTRY && pkg.publishConfig?.access === 'public'
    && pkg.publishConfig?.tag === distributionTag(pkg.version), 'Public package publishConfig differs')
  for (const hook of ['preinstall', 'install', 'postinstall']) {
    check(!Object.hasOwn(pkg.scripts ?? {}, hook), `Public package must not have ${hook}`)
  }
}

/** Network and process operations are injected; no writes are retried after an uncertain result. */
export async function publishNpm({
  manifest, baseline, bytes, archive, readPackage, readVersion, readTaggedVersion, publish, addTag, allowPublish,
  now = () => performance.now(), wait = sleep, onPending = () => {},
}) {
  validatePublicPackage(manifest)
  check(bytes instanceof Uint8Array && bytes.length > 0, 'Verified archive bytes are required')
  check(typeof allowPublish === 'boolean', 'Explicit npm publication mode is required')
  const expected = integrity(bytes)
  const version = manifest.version
  const tag = distributionTag(version)
  const clean = usesCleanReleaseVersioning(version)
  const core = manifest.engines?.dsh
  const qualified = parseVersion(version).prerelease.includes('dsh')
  let lines
  if (qualified || clean) {
    assertDshVersionIdentity(version, core, baseline?.supportedBaselines?.dsh?.release)
    lines = assertReleaseLines(baseline)
    check(baseline.package?.name === NAME && baseline.package.version === version, 'Archive release mapping differs from manifest')
  }
  const hostTag = clean ? dshHostTag(core) : undefined
  const pkg = await readPackage()
  check(pkg?.name === NAME, 'npm package bootstrap is missing; package ownership and first publication require an authorized maintainer')
  function readTags(remote) {
    const tags = remote?.['dist-tags']
    check(remote?.name === NAME && tags !== null && typeof tags === 'object' && !Array.isArray(tags),
      'Invalid npm dist-tag metadata')
    return tags
  }
  const tags = readTags(pkg)
  const current = tags[tag]
  async function checkHostTag(pointed) {
    if (pointed === undefined || pointed === version) return
    parseVersion(pointed)
    check(typeof readTaggedVersion === 'function', 'Existing host tag requires exact published Core metadata')
    const remote = await readTaggedVersion(pointed)
    check(remote?.name === NAME && remote.version === pointed && remote.engines?.dsh === core,
      'Existing npm host tag does not match the exact DSH Core')
  }
  let currentLine = lines?.find(line => line.version === current)
  if (qualified && current !== undefined && currentLine === undefined) {
    check(typeof readTaggedVersion === 'function', 'Unmapped npm tag requires exact published Core metadata')
    const tagged = await readTaggedVersion(current)
    check(tagged?.name === NAME && tagged.version === current && typeof tagged.engines?.dsh === 'string',
      'Tagged npm version has no verified exact Core metadata')
    if (usesCleanReleaseVersioning(current)) {
      dshHostTag(tagged.engines.dsh)
    } else {
      const previous = parseVersion(current)
      const taggedCore = parseVersion(tagged.engines.dsh)
      const suffix = ['dsh', taggedCore.major.toString(), taggedCore.minor.toString(), taggedCore.patch.toString(), ...taggedCore.prerelease].join('.')
      check(previous.build.length === 0 && taggedCore.build.length === 0
        && previous.prerelease[0] === 'alpha' && /^[1-9]\d*$/.test(previous.prerelease[1] ?? '')
        && previous.prerelease.slice(2).join('.') === suffix,
      'Tagged npm version suffix differs from its verified exact Core metadata')
    }
    currentLine = { version: current, core: tagged.engines.dsh, status: 'published' }
  }
  const differentHistoricalCore = !clean && currentLine !== undefined && currentLine.core !== core
  if (current !== undefined) {
    parseVersion(current)
    const currentTag = distributionTag(current)
    check(currentTag === tag || (!clean && tag === 'latest' && isSameVersionPrereleasePromotion(current, version)),
      'Registry dist-tag points to another channel')
  }
  const existing = await readVersion()
  const verify = remote => check(remote?.name === NAME && remote.version === version && remote.dist?.integrity === expected
    && (!clean || remote.engines?.dsh === core), 'npm version identity or integrity differs; no overwrite or automatic retry')
  const report = reconciled => ({ state: 'published', version, tag, integrity: expected, reconciled, ...(hostTag ? { hostTag } : {}) })
  if (existing !== null) {
    verify(existing)
    check(current !== undefined && (differentHistoricalCore || compareVersions(current, version) >= 0),
      'npm version exists but dist-tag is stranded; maintainer must review before repairing the tag')
    if (hostTag) {
      const pointed = tags[hostTag]
      await checkHostTag(pointed)
      check(pointed !== undefined && compareVersions(pointed, version) >= 0,
        `npm ${hostTag} is stranded; a maintainer must verify and repair it before read-only reconciliation`)
    }
    return report(true)
  }
  check(allowPublish, 'Recovered release archive requires read-only npm reconciliation; missing version is not permission to publish')
  check(current === undefined || compareVersions(current, version) < 0
    || (differentHistoricalCore && currentLine.status === 'published'),
    'Refusing to lower or overwrite a newer registry dist-tag')
  const previousHost = hostTag ? tags[hostTag] : undefined
  if (hostTag) {
    check(typeof addTag === 'function', 'Exact-host npm dist-tag writer is required')
    await checkHostTag(previousHost)
    check(previousHost === undefined || compareVersions(previousHost, version) < 0,
      'Refusing to lower or overwrite a newer npm host dist-tag')
  }
  await publish(['publish', archive, '--tag', tag, '--access', 'public', '--registry', REGISTRY, '--ignore-scripts'])
  const deadline = now() + READBACK_TIMEOUT_MS
  const readUntilVisible = async (label, read, visible) => {
    let notified = false
    while (true) {
      check(now() < deadline, `npm ${label} readback deadline exceeded; no overwrite or automatic retry`)
      const value = await read()
      if (visible(value)) return
      const remaining = deadline - now()
      check(remaining > 0, `npm ${label} readback deadline exceeded; no overwrite or automatic retry`)
      if (!notified) { onPending(label); notified = true }
      await wait(Math.min(READBACK_INTERVAL_MS, remaining))
    }
  }
  await readUntilVisible('version', readVersion, remote => {
    if (remote === null) return false
    verify(remote)
    return true
  })
  await readUntilVisible('dist-tag', readPackage, after => {
    if (after === null) return false
    const afterTag = readTags(after)[tag]
    if (afterTag === undefined) return false
    check(typeof afterTag === 'string', 'Invalid npm dist-tag metadata after publication')
    if (afterTag === version) return true
    if (afterTag === current) return false
    check(distributionTag(afterTag) === tag, 'npm dist-tag points to another channel after publication')
    check(!clean, 'npm main dist-tag changed before host tag publication; stopped without writing the host tag')
    check(!qualified || lines.some(line => line.version === afterTag && line.core === manifest.engines.dsh),
      'npm dist-tag points to an unverified Core line after publication')
    return compareVersions(afterTag, version) >= 0
  })
  if (hostTag) {
    const beforeAdd = readTags(await readPackage())
    check(beforeAdd[tag] === version && (beforeAdd[hostTag] === previousHost || beforeAdd[hostTag] === version),
      'npm dist-tags changed before host tag publication; stopped without writing')
    if (beforeAdd[hostTag] !== version) {
      // OIDC tag writes require a distinct Trusted Publisher permission. Never retry an uncertain write.
      await addTag(['dist-tag', 'add', `${NAME}@${version}`, hostTag, '--registry', REGISTRY])
      await readUntilVisible(hostTag, readPackage, after => {
        if (after === null) return false
        const observed = readTags(after)
        check(observed[tag] === version, 'npm main dist-tag changed during host tag verification')
        const pointed = observed[hostTag]
        if (pointed === version) return true
        check(pointed === previousHost, 'npm host dist-tag changed unexpectedly; no automatic retry')
        return false
      })
    }
  }
  return report(false)
}

export function npmJson(args, { run = spawnSync } = {}) {
  const result = run('npm', [...args, '--json', '--registry', REGISTRY, '--prefer-online', '--fetch-retries=0', '--fetch-timeout=30000'], {
    encoding: 'utf8', shell: false, timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
  })
  let data
  try { data = JSON.parse(result.stdout) } catch {
    throw new Error('npm read failed or returned invalid JSON; authentication/network errors are not absence')
  }
  if (result.status !== 0) {
    if (result.status !== null && data?.error?.code === 'E404') return null
    throw new Error('npm registry read failed; stopped without publishing')
  }
  check(data !== null && typeof data === 'object' && !Array.isArray(data) && !data.error, 'Invalid npm registry metadata')
  return data
}

export function npmPackageTags({ run = spawnSync } = {}) {
  // npm view without a version defaults to latest, which need not exist for an alpha-only package.
  // npm 11.21.0 attempts token exchange even for dist-tag ls; public readback needs no OIDC.
  const env = { ...process.env }
  delete env.NPM_ID_TOKEN
  delete env.ACTIONS_ID_TOKEN_REQUEST_URL
  delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  const result = run('npm', ['dist-tag', 'ls', NAME, '--json', '--registry', REGISTRY,
    '--prefer-online', '--fetch-retries=0', '--fetch-timeout=30000'], {
    env, encoding: 'utf8', shell: false, timeout: 60_000, maxBuffer: 1024 * 1024,
  })
  if (result.status !== 0) {
    let data
    try { data = JSON.parse(result.stdout) } catch {
      throw new Error('npm tag read failed; authentication/network errors are not absence')
    }
    if (result.status !== null && data?.error?.code === 'E404') return null
    throw new Error('npm tag read failed; stopped without publishing')
  }
  // npm 11 dist-tag ls emits lines even with --json.
  const tags = Object.create(null)
  for (const line of result.stdout.trim().split(/\r?\n/)) {
    const match = /^([A-Za-z][A-Za-z0-9._-]*): (\S+)$/.exec(line)
    check(match && !Object.hasOwn(tags, match[1]), 'Invalid or duplicate npm dist-tag response')
    tags[match[1]] = match[2]
  }
  return { name: NAME, 'dist-tags': tags }
}

async function main() {
  check(process.argv.length === 3, 'Usage: node scripts/publish-npm.mjs <version>')
  const version = process.argv[2]
  distributionTag(version)
  check(process.env.GITHUB_ACTIONS === 'true' && process.env.GITHUB_REPOSITORY === REPOSITORY
    && process.env.GITHUB_REF === 'refs/heads/main', 'Automatic npm publishing requires the canonical main CI context')
  check(process.env.ACTIONS_ID_TOKEN_REQUEST_URL && process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
    'Missing npm OIDC capability; configure the caller and child id-token permissions')
  check(!process.env.NODE_AUTH_TOKEN && !process.env.NPM_TOKEN && !process.env.NPM_ID_TOKEN,
    'Automatic npm publishing must use GitHub Actions OIDC, not injected npm tokens')
  const artifactSource = process.env.RELEASE_ARTIFACT_SOURCE
  check(artifactSource === 'packed' || artifactSource === 'recovered', 'Verified release artifact source is required')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const archive = resolve(root, 'artifacts', `${NAME}-${version}.tgz`)
  const bytes = await readFile(archive)
  const files = readTarball(bytes)
  const manifest = JSON.parse(files.get('package/package.json')?.toString('utf8') ?? 'null')
  const baseline = JSON.parse(files.get('package/deployment-baseline.json')?.toString('utf8') ?? 'null')
  check(manifest?.version === version, 'Archive version differs from planned release')
  // GitHub verification immediately before this step establishes the exact tag/commit and asset digests.
  const sums = await readFile(resolve(root, 'artifacts', 'SHA256SUMS'), 'utf8')
  check(sums.trim() === `${createHash('sha256').update(bytes).digest('hex')}  ${NAME}-${version}.tgz`,
    'Archive SHA256SUMS differs')
  const result = await publishNpm({
    manifest, baseline, bytes, archive,
    allowPublish: artifactSource === 'packed',
    readPackage: () => npmPackageTags(),
    readVersion: () => npmJson(['view', `${NAME}@${version}`]),
    readTaggedVersion: tagged => npmJson(['view', `${NAME}@${tagged}`]),
    onPending: label => console.log(`npm ${label} is not yet visible; waiting for bounded read-only verification`),
    publish: runWrite('npm publish failed or has an uncertain outcome; no automatic retry. Rerun to reconcile integrity'),
    addTag: runWrite('npm dist-tag add failed or has an uncertain outcome; verify the host tag and Trusted Publisher dist-tag permission before repair'),
  })
  function runWrite(error) {
    return args => {
      const published = spawnSync('npm', args, { encoding: 'utf8', shell: false, timeout: 180_000,
        maxBuffer: 4 * 1024 * 1024, env: { ...process.env, NPM_CONFIG_FETCH_RETRIES: '0' } })
      check(published.status === 0, error)
    }
  }
  console.log(JSON.stringify(result))
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY,
      `\nVerified npm ${NAME}@${version} (${[result.tag, result.hostTag].filter(Boolean).join(', ')})\n\nIntegrity: \`${result.integrity}\`\n`)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main() } catch (error) {
    console.error(error instanceof Error ? error.message : 'npm publication failed')
    process.exitCode = 1
  }
}
