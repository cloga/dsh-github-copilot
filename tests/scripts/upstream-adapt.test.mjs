import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseDesktopFeed, selectUpstream, compareVersions } from '../../scripts/resolve-verifiable-upstream.mjs'
import { decidePublication, projectDesktopContract, syncManifest, syncedPaths } from '../../scripts/upstream-adapt.mjs'
import { candidateVerdict, rollingAction, validateReport } from '../../scripts/publish-upstream-adapt.mjs'

const sha512 = Buffer.alloc(64).toString('base64')
const url = version => `https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-${version}-win-x64.exe`
const feed = version => parseDesktopFeed(`version: ${version}
files:
  - url: >-
      ${url(version)}
    sha512: >-
      ${sha512}
    size: 311474648
path: >-
  ${url(version)}
sha512: >-
  ${sha512}
`)

test('joint resolution skips a stale installer and locks the next verifiable release', async () => {
  const calls = []
  const result = await selectUpstream({
    versions: ['0.3.0-rc.1', '0.3.0-alpha.1', '0.2.3-alpha.4'],
    installers: [feed('0.3.0-rc.1'), feed('0.3.0-alpha.1')],
    baseline: '0.2.3-alpha.4',
    verify: async version => {
      calls.push(version)
      return version === '0.3.0-rc.1' ? null : { commit: 'a'.repeat(40) }
    },
  })
  assert.deepEqual(calls, ['0.3.0-rc.1', '0.3.0-alpha.1'])
  assert.equal(result.version, '0.3.0-alpha.1')
  assert.equal(result.commit, 'a'.repeat(40))
})

test('a rotated feed can fall back to an existing official historical installer', async () => {
  const calls = []
  const resolved = await selectUpstream({
    versions: ['0.3.0-rc.1', '0.3.0-alpha.1'],
    installers: [],
    baseline: '0.2.3-alpha.4',
    historical: version => [{ version, url: url(version) }],
    verify: async (version, installer) => {
      calls.push(installer.url)
      return version === '0.3.0-alpha.1' ? { commit: 'a'.repeat(40) } : null
    },
  })
  assert.deepEqual(calls, [url('0.3.0-rc.1'), url('0.3.0-alpha.1')])
  assert.equal(resolved.version, '0.3.0-alpha.1')
})

test('discovery ignores uncovered prereleases; manual or transient failures never silently fall back', async () => {
  const options = {
    versions: ['0.3.0-rc.1', '0.3.0-alpha.1'],
    installers: [feed('0.3.0-rc.1')],
    baseline: '0.3.0-rc.1',
    verify: async () => ({ commit: 'a'.repeat(40) }),
  }
  assert.equal((await selectUpstream(options)).kind, 'current')
  await assert.rejects(selectUpstream({ ...options, target: '0.3.0-alpha.1' }), /downgrade/)
  await assert.rejects(selectUpstream({ ...options, baseline: '0.2.3-alpha.4', target: '0.3.0-alpha.1' }), /not jointly verifiable/)
  await assert.rejects(selectUpstream({ ...options, includePrerelease: false }), /no newer jointly verifiable/i)
  await assert.rejects(selectUpstream({ ...options, verify: async () => { throw Error('503') } }), /503/)
  assert.ok(compareVersions('0.3.0-rc.10', '0.3.0-rc.2') > 0)
  assert.ok(compareVersions('0.3.0', '0.3.0-rc.10') > 0)
  assert.throws(() => parseDesktopFeed(JSON.stringify({ url: 'https://example.com' })), /feed/)
  assert.throws(() => parseDesktopFeed(`version: 0.3.0-rc.1\npath: https://example.com/a.exe\nsha512: ${sha512}\n    size: 4\n`), /feed/)
})

test('publishes only resolved, exactly staged candidates with two explicit platform verdicts', () => {
  const ready = { windows: 'passed', linux: 'passed', staged: true }
  assert.equal(decidePublication(ready), 'ready')
  assert.equal(decidePublication({ ...ready, windows: 'compatibility-failed' }), 'draft')
  assert.equal(decidePublication({ ...ready, linux: 'error' }), 'blocked')
  assert.equal(decidePublication({ ...ready, staged: false }), 'blocked')
  assert.equal(decidePublication({ ...ready, dryRun: true }), 'noop')
  assert.equal(decidePublication({ ...ready, openPr: true }), 'noop')
})

test('rolling handoff does not replace agent work or recreate an intentionally closed proposal', () => {
  const target = '0.3.0-rc.1'
  assert.equal(rollingAction({ open: {}, remote: 'first', treeMatches: true }), 'preserve')
  assert.equal(rollingAction({ open: {}, remote: 'agent-commit', treeMatches: false }), 'preserve')
  assert.equal(rollingAction({ remote: 'first', treeMatches: true }), 'recover')
  assert.equal(rollingAction({ remote: 'first', closedTarget: true, treeMatches: true }), 'preserve')
  assert.equal(rollingAction({ remote: 'first', mergedHead: 'first' }), 'push')
  assert.equal(rollingAction({ remote: 'orphan', publisherVersion: '0.3.0-alpha.1', target }), 'push')
  assert.equal(rollingAction({ remote: 'newer', publisherVersion: '0.3.1', target }), 'preserve')
  assert.equal(rollingAction({ remote: 'unowned' }), 'preserve')
})

test('candidate outcome separates compatibility failures from incomplete or infrastructure checks', () => {
  const healthy = {
    candidate: 0, types: 0, 'test-types': 0, build: 0, tests: 0,
    tooling: 0, smoke: 0, pack: 0, tarball: 0,
  }
  assert.equal(validateReport(healthy), 'passed')
  assert.equal(validateReport({ ...healthy, types: 2, pack: null, tarball: null }), 'compatibility-failed')
  assert.equal(validateReport({ ...healthy, pack: 1, tarball: null }), 'compatibility-failed')
  assert.equal(validateReport({ ...healthy, types: 127, pack: null, tarball: null }), 'error')
  assert.equal(validateReport({ ...healthy, pack: null, tarball: null }), 'error')
  const proof = { base: 'base', tree: 'tree' }
  const report = { ...proof, apply: 'success', install: 'success', execute: 'success', checks: healthy }
  assert.equal(candidateVerdict(report, proof), 'passed')
  assert.equal(candidateVerdict(report, { ...proof, tree: 'different' }), 'error')
  assert.equal(candidateVerdict({ ...report, install: 'failure' }, proof), 'error')
})

test('applies precisely the three ordinary sync files and returns the exact Git tree', t => {
  const root = mkdtempSync(join(tmpdir(), 'upstream-adapt-patch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const write = (name, data) => {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${data}\n`)
  }
  const script = fileURLToPath(new URL('../../scripts/upstream-adapt.mjs', import.meta.url))
  const apply = name => execFileSync(process.execPath, [script, '--apply', join(root, name)], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  })
  const fixture = [...syncedPaths, 'outside.txt']
  git('init')
  for (const path of fixture) write(path, 'old')
  git('add', '--', ...fixture)
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'base')
  for (const path of fixture) write(path, 'new')
  git('diff', '--binary', '--output=bad.patch', '--', ...fixture)
  git('diff', '--binary', '--output=good.patch', '--', ...syncedPaths)
  for (const path of fixture) write(path, 'old')
  assert.throws(() => apply('bad.patch'), /Unexpected candidate patch paths/)
  assert.equal(git('diff', '--cached', '--name-only'), '')
  const proof = JSON.parse(apply('good.patch'))
  assert.equal(proof.base, git('rev-parse', 'HEAD'))
  assert.equal(proof.tree, git('write-tree'))
})

test('Desktop contract preserves ownership and exact framework pins without guessing missing peers', () => {
  const manifest = {
    engines: { dsh: '0.2.3-alpha.4', node: '>=22' },
    devDependencies: { '@deepseek-ai/dsh-llm-pi-ai': '0.2.3-alpha.4', '@deepseek-ai/cordis': '4.2.0-alpha.3', zod: '4.6.6', '@earendil-works/pi-ai': '1.8.0', undici: '6.28.1' },
    peerDependencies: { '@deepseek-ai/dsh-llm-pi-ai': '0.2.3-alpha.4', '@deepseek-ai/cordis': '4.2.0-alpha.3' },
    dsh: { client: { external: ['react'] } },
  }
  const upstream = { version: '0.3.0-rc.1', commit: 'b'.repeat(40) }
  const descriptor = Buffer.from(JSON.stringify({
    schemaVersion: 1, platform: 'win32', arch: 'x64', release: { version: upstream.version }, sharedPackages: [
      { name: '@deepseek-ai/dsh-llm-pi-ai', version: upstream.version },
      { name: '@deepseek-ai/cordis', version: '4.2.0' },
      { name: 'zod', version: '4.7.0' },
      { name: '@earendil-works/pi-ai', version: '1.9.0' },
      { name: 'undici', version: '7.0.0' },
    ],
  }))
  const { contract, packages } = projectDesktopContract(manifest, upstream, descriptor)
  assert.equal(contract.auditedPackages.react, null)
  assert.equal(contract.packageCount, 5)
  const synced = syncManifest(manifest, upstream.version, packages)
  assert.equal(synced.peerDependencies['@deepseek-ai/cordis'], '4.2.0')
  assert.equal(synced.devDependencies.zod, '4.6.6')
  assert.equal(synced.devDependencies['@earendil-works/pi-ai'], '1.8.0')
  assert.equal(synced.devDependencies.undici, '6.28.1')
  assert.equal(manifest.engines.dsh, '0.2.3-alpha.4')
  packages.delete('@deepseek-ai/cordis')
  assert.throws(() => syncManifest(manifest, upstream.version, packages), /missing required Desktop peer/)
})
