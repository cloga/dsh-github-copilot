import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { compareVersions } from './resolve-verifiable-upstream.mjs'
import { verifyDesktopPackageGraph } from './verify-desktop-package-graph.mjs'

export const contractPath = 'tests/fixtures/desktop-shared-package-contracts.json'
export const syncedPaths = ['package.json', 'pnpm-lock.yaml', contractPath]
const versionPattern = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-[0-9A-Za-z.-]+)?$/u
const proofSha = /^[a-f0-9]{40}$/u
const maxDescriptor = 16 * 1024 ** 2
const anchor = '@deepseek-ai/dsh-llm-pi-ai'
const hostFramework = new Set(['@deepseek-ai/cordis', '@deepseek-ai/cordis-plugin-loader', '@deepseek-ai/schemastery'])
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' })

export function applyCandidate(patch) {
  if (git('status', '--porcelain', '--untracked-files=no').trim()) throw new Error('Candidate checkout is not clean')
  const listed = git('apply', '--numstat', '-z', patch).split('\0').filter(Boolean)
  const names = listed.map(line => /^\d+\t\d+\t(.+)$/u.exec(line)?.[1] ?? '').sort()
  if (JSON.stringify(names) !== JSON.stringify([...syncedPaths].sort())) throw new Error('Unexpected candidate patch paths')
  git('apply', '--cached', patch)
  const status = git('diff', '--cached', '--name-status', '--no-renames').trim().split('\n').sort()
  if (JSON.stringify(status) !== JSON.stringify(syncedPaths.map(path => `M\t${path}`).sort())
    || !git('ls-files', '--stage', '--', ...syncedPaths).trim().split('\n').every(line => line.startsWith('100644 '))) {
    throw new Error('Unexpected staged upstream sync files or modes')
  }
  git('diff', '--cached', '--check')
  // Apply to canonical index bytes first, then honor each runner's checkout EOL.
  git('checkout-index', '--force', '--', ...syncedPaths)
  return { base: git('rev-parse', 'HEAD').trim(), tree: git('write-tree').trim() }
}

export function decidePublication({ dryRun, openPr, staged, windows, linux }) {
  if (dryRun || openPr) return 'noop'
  const statuses = [windows, linux]
  if (!staged || statuses.some(status => !['passed', 'compatibility-failed'].includes(status))) return 'blocked'
  return statuses.includes('compatibility-failed') ? 'draft' : 'ready'
}

export function projectDesktopContract(manifest, upstream, bytes) {
  if (bytes.length === 0 || bytes.length > maxDescriptor || !proofSha.test(upstream.commit ?? '')) {
    throw new Error('Invalid Desktop descriptor evidence')
  }
  const descriptor = JSON.parse(bytes.toString('utf8'))
  if (descriptor?.schemaVersion !== 1 || descriptor.platform !== 'win32' || descriptor.arch !== 'x64'
    || descriptor.release?.version !== upstream.version || !Array.isArray(descriptor.sharedPackages)
    || descriptor.sharedPackages.length > 2000) throw new Error('Invalid Desktop shared-package descriptor')
  const packages = new Map()
  for (const item of descriptor.sharedPackages) {
    if (typeof item?.name !== 'string' || !/^(?:@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(item.name)
      || !versionPattern.test(item.version ?? '') || packages.has(item.name)) {
      throw new Error('Invalid or duplicate Desktop shared package')
    }
    packages.set(item.name, item.version)
  }
  if (packages.get(anchor) !== upstream.version) throw new Error('Desktop and official npm versions differ')
  const declared = [...new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...(manifest.dsh?.client?.external ?? []),
  ])].sort()
  return {
    packages,
    contract: {
      id: `desktop-${upstream.version}-signed-installer`,
      runtimeVersion: upstream.version,
      sourceKind: 'official-signed-installer-asar-runtime-descriptor',
      targetSourceCommit: upstream.commit,
      sourceSha256: createHash('sha256').update(bytes).digest('hex'),
      sourceBytes: bytes.length,
      packageCount: packages.size,
      auditedPackages: Object.fromEntries(declared.map(name => [name, packages.get(name) ?? null])),
    },
  }
}

export function syncManifest(manifest, version, packages) {
  const current = manifest.engines.dsh
  if (compareVersions(version, current) <= 0) throw new Error('Refusing to sync a non-newer Core version')
  const synced = structuredClone(manifest)
  synced.engines.dsh = version
  for (const [name, pin] of Object.entries(manifest.peerDependencies ?? {})) {
    if (!name.startsWith('@deepseek-ai/dsh-') && !hostFramework.has(name)) continue
    const actual = packages.get(name)
    if (!actual && !manifest.peerDependenciesMeta?.[name]?.optional) throw new Error(`missing required Desktop peer: ${name}`)
    if (actual) synced.peerDependencies[name] = actual === pin || pin.split(/\s+\|\|\s+/u).includes(actual) ? pin : actual
    else if (name.startsWith('@deepseek-ai/dsh-') && pin === current) synced.peerDependencies[name] = version
  }
  for (const [name, pin] of Object.entries(manifest.devDependencies ?? {})) {
    if (name.startsWith('@deepseek-ai/dsh-') && pin === current) {
      synced.devDependencies[name] = packages.get(name) ?? version
    } else if (hostFramework.has(name) && versionPattern.test(pin) && packages.has(name)) {
      synced.devDependencies[name] = packages.get(name)
    }
  }
  return synced
}

function verifyCandidate(plan, source) {
  const manifest = readJson('package.json')
  const previous = JSON.parse(git('show', 'HEAD:package.json'))
  const fixture = readJson(contractPath)
  const previousFixture = JSON.parse(git('show', `HEAD:${contractPath}`))
  const entry = fixture.contracts.at(-1)
  if (!source || !proofSha.test(plan.commit) || plan.tag !== `dsh-v${plan.version}`
    || git('-C', resolve(source), 'rev-parse', 'HEAD').trim() !== plan.commit
    || manifest.engines.dsh !== plan.version || compareVersions(plan.version, previous.engines.dsh) <= 0
    || manifest.version !== previous.version || manifest.devDependencies?.[anchor] !== plan.version
    || entry?.targetSourceCommit !== plan.commit || entry.runtimeVersion !== plan.version
    || entry.auditedPackages?.[anchor] !== plan.version
    || !isDeepStrictEqual({ ...fixture, contracts: fixture.contracts.slice(0, -1) }, previousFixture)) {
    throw new Error('Candidate does not match its official Core commit or Desktop contract')
  }
  verifyDesktopPackageGraph(manifest, fixture.contracts)
  console.log(`Verified provisional candidate against ${plan.tag} (${plan.commit}); no release qualification claimed`)
}

async function syncDesktop({ plan, archive, ops }) {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.platform !== 'win32') throw new Error('Desktop sync is Windows CI only')
  if (plan.kind !== 'candidate' || !archive || !ops) throw new Error('A verified candidate and extracted archive are required')
  const tools = resolve(ops, 'tools')
  const archivePath = resolve(archive)
  const { boundedHeader } = await import(pathToFileURL(join(tools, 'native-asar-runtime.mjs')).href)
  const reader = createRequire(import.meta.url)(join(tools, 'vendor', 'asar-reader', 'reader.cjs'))
  const file = lstatSync(archivePath)
  if (!file.isFile() || file.isSymbolicLink()) throw new Error('Invalid physical ASAR archive')
  const asar = boundedHeader(archivePath)
  const entry = asar.header.files.dsh?.files?.['desktop-runtime.json']
  if (!entry || entry.link !== undefined || entry.unpacked === true || asar.header.files.dsh.unpacked === true
    || !Number.isSafeInteger(entry.size) || entry.size <= 0 || entry.size > maxDescriptor
    || !/^(?:0|[1-9]\d*)$/u.test(entry.offset ?? '')
    || BigInt(entry.offset) + BigInt(entry.size) > BigInt(file.size - asar.headerSize - 8)) {
    throw new Error('Invalid Desktop descriptor archive entry')
  }
  const bytes = reader.extractFile(archivePath, 'dsh/desktop-runtime.json', false)
  const manifest = readJson('package.json')
  const { contract, packages } = projectDesktopContract(manifest, plan, bytes)
  const synced = syncManifest(manifest, plan.version, packages)
  const fixture = readJson(contractPath)
  if (!Array.isArray(fixture.contracts) || fixture.contracts.some(row => row.runtimeVersion === plan.version)) {
    throw new Error('Desktop contract history is invalid or already contains this version')
  }
  fixture.contracts.push(contract)
  writeJson('package.json', synced)
  writeJson(contractPath, fixture)
  console.log(JSON.stringify({ id: contract.id, audited: Object.keys(contract.auditedPackages).length, packages: contract.packageCount }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: {
    plan: { type: 'string' }, archive: { type: 'string' }, ops: { type: 'string' }, apply: { type: 'string' }, source: { type: 'string' },
  } })
  if (values.apply) console.log(JSON.stringify(applyCandidate(resolve(values.apply))))
  else if (values.source) verifyCandidate(readJson(values.plan), values.source)
  else await syncDesktop({ ...values, plan: readJson(values.plan) })
}
import { execFileSync } from 'node:child_process'
