import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { distributionTag, npmJson, npmPackageTags, publishNpm, validatePublicPackage } from '../../scripts/publish-npm.mjs'
import { recoverArtifact } from '../../scripts/prepare-release-artifact.mjs'
import { assessPlan } from '../../scripts/release-policy.mjs'

const version = '0.4.0-alpha.18'
const name = 'dsh-github-copilot'
const bytes = Buffer.from('synthetic verified archive')
const sri = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
const sha256 = createHash('sha256').update(bytes).digest('hex')
const sha = '1'.repeat(40)
const manifest = () => ({
  name, version, type: 'module', license: 'MIT',
  repository: { type: 'git', url: `git+https://github.com/cloga/${name}.git` },
  publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/', tag: 'alpha' },
})
const published = () => ({ name, version, dist: { integrity: sri } })
function registry({ existing = null, tag = '0.4.0-alpha.9', missing = false, fail = false } = {}) {
  const calls = []
  let current = existing
  return {
    calls,
    readPackage: async () => missing ? null : { name, 'dist-tags': { alpha: tag } },
    readVersion: async () => current,
    publish: async args => {
      calls.push(args)
      if (fail) throw new Error('synthetic uncertain write')
      current = published()
      tag = version
    },
  }
}
const options = api => ({ manifest: manifest(), bytes, archive: 'artifacts/test.tgz', allowPublish: true, ...api })

function virtualClock() {
  let time = 0
  const sleeps = []
  return {
    sleeps,
    now: () => time,
    wait: async ms => { sleeps.push(ms); time += ms },
  }
}

test('public manifest validation rejects wrong identity, lifecycle hooks and accidental latest', () => {
  validatePublicPackage(manifest())
  for (const changed of [
    { private: true }, { name: '@unexpected/package' }, { license: 'UNLICENSED' },
    { publishConfig: { access: 'public', tag: 'latest', registry: 'https://registry.npmjs.org/' } },
    { scripts: { postinstall: 'unexpected' } }, { repository: { url: 'https://example.com' } },
  ]) assert.throws(() => validatePublicPackage({ ...manifest(), ...changed }))
})

test('distribution channels are explicit and never inferred from lexical version ordering', () => {
  for (const [v, tag] of [['1.0.0-alpha.10', 'alpha'], ['1.0.0-beta.2', 'beta'], ['1.0.0-rc.1', 'rc'], ['1.0.0', 'latest']]) {
    assert.equal(distributionTag(v), tag)
  }
  const stableManifest = { ...manifest(), version: '0.4.0',
    publishConfig: { ...manifest().publishConfig, tag: 'latest' } }
  validatePublicPackage(stableManifest)
  assert.equal(distributionTag(stableManifest.version), stableManifest.publishConfig.tag)
  for (const v of ['0.5.0-alpha', '0.5.0-alpha.0', '0.5.0-alpha.1.dsh.0.2.3.alpha.4',
    '1.0.0-preview.1', 'v1.0.0', '1.0.0+build']) assert.throws(() => distributionTag(v))
})

test('npm metadata reads distinguish E404 from auth, TLS, timeout and malformed responses', () => {
  const run = (status, stdout) => () => ({ status, stdout })
  assert.deepEqual(npmJson(['view', `${name}@${version}`], { run: run(0, JSON.stringify(published())) }), published())
  npmJson(['view', name], { run: (cmd, args) => {
    assert.ok(args.includes('--prefer-online'))
    return { status: 0, stdout: JSON.stringify(published()) }
  } })
  assert.equal(npmJson(['view', name], { run: run(1, '{"error":{"code":"E404"}}') }), null)
  for (const [status, text] of [[1, '{"error":{"code":"ENEEDAUTH"}}'], [1, 'TLS error'],
    [null, '{"error":{"code":"E404"}}'], [0, '[]'], [0, ''], [0, '{"error":{"code":"E404"}}']]) {
    assert.throws(() => npmJson(['view', name], { run: run(status, text) }))
  }
})

test('alpha-only public package discovery uses dist-tag ls without latest or OIDC', () => {
  const result = npmPackageTags({ run: (cmd, args, { env }) => {
    assert.equal(cmd, 'npm')
    assert.deepEqual(args.slice(0, 3), ['dist-tag', 'ls', name])
    assert.ok(args.includes('--prefer-online'))
    assert.equal(Object.keys(env).some(key => /^(NPM_ID_TOKEN|ACTIONS_ID_TOKEN_REQUEST_(URL|TOKEN))$/.test(key)), false)
    return { status: 0, stdout: `alpha: ${version}\n` }
  } })
  assert.equal(result['dist-tags'].alpha, version)
  assert.equal(result['dist-tags'].latest, undefined)
  assert.equal(npmPackageTags({ run: () => ({ status: 1, stdout: '{"error":{"code":"E404"}}' }) }), null)
  for (const stdout of ['', 'alpha: 1.0.0\nalpha: 2.0.0', '{"error":{"code":"E404"}}']) {
    assert.throws(() => npmPackageTags({ run: () => ({ status: 0, stdout }) }))
  }
})

test('new direct publication uses original tgz and verifies registry SRI after one write', async () => {
  const api = registry()
  const result = await publishNpm(options(api))
  assert.equal(result.state, 'published')
  assert.equal(result.integrity, sri)
  assert.deepEqual(api.calls, [['publish', 'artifacts/test.tgz', '--tag', 'alpha', '--access', 'public',
    '--registry', 'https://registry.npmjs.org/', '--ignore-scripts']])
})

test('clean publication verifies exact npm bytes and main tag before writing the exact-host tag', async () => {
  const next = '0.5.0-alpha.1'
  const core = '0.2.3-alpha.4'
  const hostTag = `dsh-${core}`
  const writes = []
  const tags = { latest: '0.4.1', alpha: '0.1.0-alpha.3.dsh.0.2.3.alpha.4' }
  const candidate = { ...manifest(), version: next, engines: { dsh: core } }
  const baseline = {
    package: { name, version: next },
    supportedBaselines: { dsh: { release: core, baselines: [{ release: core }] } },
    releaseLines: [{ core, version: next, status: 'pending' }],
  }
  let versionVerified = false
  let mainVerified = false
  const api = {
    manifest: candidate, baseline, bytes, archive: 'artifacts/test.tgz', allowPublish: true,
    readPackage: async () => {
      if (versionVerified && tags.alpha === next) mainVerified = true
      return { name, 'dist-tags': { ...tags } }
    },
    readVersion: async () => {
      if (tags.alpha !== next) return null
      versionVerified = true
      return { name, version: next, engines: { dsh: core }, dist: { integrity: sri } }
    },
    publish: async args => { writes.push(args); tags.alpha = next },
    addTag: async args => {
      assert.equal(versionVerified && mainVerified, true)
      writes.push(args)
      tags[hostTag] = next
    },
  }
  assert.equal((await publishNpm(api)).hostTag, hostTag)
  assert.deepEqual(writes.map(args => args.slice(0, 4)), [
    ['publish', 'artifacts/test.tgz', '--tag', 'alpha'],
    ['dist-tag', 'add', `${name}@${next}`, hostTag],
  ])
  assert.equal(tags.latest, '0.4.1')
  assert.equal((await publishNpm({ ...api, allowPublish: false })).reconciled, true)
  delete tags[hostTag]
  await assert.rejects(publishNpm({ ...api, allowPublish: false }), /maintainer/)
  assert.equal(writes.length, 2)

  tags.alpha = '0.5.0-alpha.2'
  tags[hostTag] = '0.5.0-alpha.2'
  await assert.rejects(publishNpm({
    ...api, readVersion: async () => ({ name, version: next, engines: { dsh: core }, dist: { integrity: sri } }),
    readTaggedVersion: async version => ({ name, version, engines: { dsh: '0.2.3-alpha.5' } }),
  }), /host tag does not match/)
  assert.equal(writes.length, 2)
})

test('host dist-tag failures are not retried and existing published bytes are only reconciled', async () => {
  const next = '0.5.0-alpha.1'
  const core = '0.2.3-alpha.4'
  const hostTag = `dsh-${core}`
  let published = false
  let attempts = 0
  const api = {
    ...options({}),
    manifest: { ...manifest(), version: next, engines: { dsh: core } },
    baseline: {
      package: { name, version: next },
      supportedBaselines: { dsh: { release: core, baselines: [{ release: core }] } },
      releaseLines: [{ core, version: next, status: 'pending' }],
    },
    readPackage: async () => ({ name, 'dist-tags': { alpha: published ? next : '0.4.2-alpha.16' } }),
    readVersion: async () => published ? { name, version: next, engines: { dsh: core }, dist: { integrity: sri } } : null,
    publish: async () => { assert.equal(published, false); published = true },
    addTag: async () => { attempts++; throw new Error('uncertain tag write') },
  }
  await assert.rejects(publishNpm(api), /uncertain tag write/)
  await assert.rejects(publishNpm({ ...api, allowPublish: false }), new RegExp(`${hostTag.replaceAll('.', '\\.')} is stranded`))
  assert.equal(attempts, 1)
})

test('clean releases cannot lower a mapped cross-host channel or reconcile a regressed pointer', async () => {
  const next = '0.5.0-alpha.1'
  const core = '0.2.3-alpha.4'
  const newerCore = '0.2.3-alpha.5'
  const olderCore = '0.2.1-alpha.4'
  const baseline = {
    package: { name, version: next },
    supportedBaselines: { dsh: { release: core, baselines: [core, newerCore, olderCore].map(release => ({ release })) } },
    releaseLines: [
      { core, version: next, status: 'pending' },
      { core: newerCore, version: '0.6.0-alpha.1', status: 'published' },
      { core: olderCore, version: '0.4.2-alpha.16', status: 'published' },
    ],
  }
  const api = {
    ...options({}), baseline,
    manifest: { ...manifest(), version: next, engines: { dsh: core } },
    readPackage: async () => ({ name, 'dist-tags': { alpha: '0.6.0-alpha.1' } }),
    readVersion: async () => null,
    publish: async () => assert.fail('must not write the main channel'),
    addTag: async () => assert.fail('must not write the host tag'),
  }
  await assert.rejects(publishNpm(api), /Refusing to lower/)
  await assert.rejects(publishNpm({
    ...api, allowPublish: false,
    readPackage: async () => ({ name, 'dist-tags': { alpha: '0.4.2-alpha.16', [`dsh-${core}`]: next } }),
    readVersion: async () => ({ name, version: next, engines: { dsh: core }, dist: { integrity: sri } }),
  }), /dist-tag is stranded/)
})

test('successful publication waits for delayed version and dist-tag visibility without another write', async () => {
  const clock = virtualClock()
  const calls = []
  let written = false
  let versionReads = 0
  let tagReads = 0
  const api = {
    ...clock,
    readPackage: async () => {
      if (!written) return { name, 'dist-tags': { alpha: '0.4.0-alpha.9' } }
      tagReads++
      return { name, 'dist-tags': { alpha: tagReads < 3 ? '0.4.0-alpha.9' : version } }
    },
    readVersion: async () => ++versionReads < 4 ? null : published(),
    publish: async args => { calls.push(args); written = true },
  }

  const result = await publishNpm(options(api))
  assert.equal(result.state, 'published')
  assert.equal(result.integrity, sri)
  assert.equal(calls.length, 1)
  assert.equal(versionReads, 4)
  assert.equal(tagReads, 3)
  assert.deepEqual(clock.sleeps, [15_000, 15_000, 15_000, 15_000])
})

test('missing version or stale dist-tag exhausts one bounded read-only deadline', async () => {
  for (const missing of ['version', 'tag']) {
    const clock = virtualClock()
    const calls = []
    let written = false
    let reads = 0
    const api = {
      ...clock,
      readPackage: async () => ({ name, 'dist-tags': { alpha: '0.4.0-alpha.9' } }),
      readVersion: async () => {
        reads++
        return written && missing === 'tag' ? published() : null
      },
      publish: async args => { calls.push(args); written = true },
    }

    await assert.rejects(publishNpm(options(api)), /readback.*deadline/i)
    assert.equal(calls.length, 1, missing)
    assert.equal(clock.now(), 600_000, missing)
    assert.ok(reads <= 41, missing)
    assert.ok(clock.sleeps.every(ms => ms > 0 && ms <= 15_000), missing)
  }
})

test('version and dist-tag readback share the same deadline', async () => {
  const clock = virtualClock()
  let written = false
  let versionReads = 0
  let writes = 0
  const api = {
    ...clock,
    readPackage: async () => ({ name, 'dist-tags': { alpha: '0.4.0-alpha.9' } }),
    readVersion: async () => ++versionReads <= 34 ? null : published(),
    publish: async () => { writes++; written = true },
  }

  await assert.rejects(publishNpm(options(api)), /dist-tag readback deadline/i)
  assert.equal(written, true)
  assert.equal(writes, 1)
  assert.equal(clock.now(), 600_000)
  assert.equal(versionReads, 35)
})

test('post-publish mismatches and registry errors fail immediately without another write', async () => {
  for (const failure of ['integrity', 'identity', 'network', 'tag-network', 'malformed-tag']) {
    const clock = virtualClock()
    const calls = []
    let written = false
    let postVersionReads = 0
    const api = {
      ...clock,
      readPackage: async () => {
        if (!written) return { name, 'dist-tags': { alpha: '0.4.0-alpha.9' } }
        if (failure === 'tag-network') throw new Error('registry unavailable')
        return { name, 'dist-tags': { alpha: failure === 'malformed-tag' ? 'invalid' : version } }
      },
      readVersion: async () => {
        if (!written) return null
        postVersionReads++
        if (failure === 'network') throw new Error('registry unavailable')
        if (failure === 'integrity') return { ...published(), dist: { integrity: 'wrong' } }
        if (failure === 'identity') return { ...published(), name: 'wrong-package' }
        return published()
      },
      publish: async args => { calls.push(args); written = true },
    }
    await assert.rejects(publishNpm(options(api)))
    assert.equal(calls.length, 1, failure)
    assert.equal(postVersionReads, 1, failure)
    assert.deepEqual(clock.sleeps, [], failure)
  }
})

test('recovered archives reconcile only and never treat an npm 404 as permission to publish', async () => {
  const api = registry()
  await assert.rejects(publishNpm(options({ ...api, allowPublish: false })), /read.only|recovered/i)
  assert.equal(api.calls.length, 0)

  const present = registry({ existing: published(), tag: version })
  const result = await publishNpm(options({ ...present, allowPublish: false }))
  assert.equal(result.reconciled, true)
  assert.equal(present.calls.length, 0)

  const unspecified = options(registry())
  delete unspecified.allowPublish
  await assert.rejects(publishNpm(unspecified), /publication mode/i)
})

test('stable publication promotes its same-version prerelease latest pointer without lowering it', async () => {
  const stableVersion = '0.4.0'
  const stableManifest = {
    ...manifest(),
    version: stableVersion,
    publishConfig: { ...manifest().publishConfig, tag: 'latest' },
  }
  const calls = []
  let current = null
  let latest = '0.4.0-alpha.134'
  const api = {
    readPackage: async () => ({ name, 'dist-tags': { latest } }),
    readVersion: async () => current,
    publish: async args => {
      calls.push(args)
      current = { ...published(), version: stableVersion }
      latest = stableVersion
    },
  }

  const result = await publishNpm(options({ ...api, manifest: stableManifest }))
  assert.equal(result.state, 'published')
  assert.equal(result.tag, 'latest')
  assert.equal(result.integrity, sri)
  assert.deepEqual(calls, [['publish', 'artifacts/test.tgz', '--tag', 'latest', '--access', 'public',
    '--registry', 'https://registry.npmjs.org/', '--ignore-scripts']])
})

test('stable publication waits for its previously valid prerelease latest pointer to advance', async () => {
  const stableVersion = '0.4.0'
  const stableManifest = {
    ...manifest(), version: stableVersion,
    publishConfig: { ...manifest().publishConfig, tag: 'latest' },
  }
  const clock = virtualClock()
  let written = false
  let postTagReads = 0
  let writes = 0
  const api = {
    ...clock,
    readPackage: async () => ({
      name, 'dist-tags': { latest: !written || ++postTagReads === 1 ? '0.4.0-alpha.134' : stableVersion },
    }),
    readVersion: async () => written ? { ...published(), version: stableVersion } : null,
    publish: async () => { writes++; written = true },
  }

  assert.equal((await publishNpm(options({ ...api, manifest: stableManifest }))).state, 'published')
  assert.equal(writes, 1)
  assert.deepEqual(clock.sleeps, [15_000])
})

test('stable publication rejects a latest pointer to a different version prerelease channel', async () => {
  const stableManifest = {
    ...manifest(),
    version: '0.4.0',
    publishConfig: { ...manifest().publishConfig, tag: 'latest' },
  }
  for (const latest of ['0.5.0-alpha.1', '0.4.1']) {
    const api = {
      readPackage: async () => ({ name, 'dist-tags': { latest } }),
      readVersion: async () => null,
      publish: async () => assert.fail('must reject the mismatched or newer tag before writing'),
    }
    const expectedError = latest === '0.4.1' ? /Refusing to lower/ : /another channel/
    await assert.rejects(publishNpm(options({ ...api, manifest: stableManifest })), expectedError)
  }
})

test('same version is read-only only when its integrity matches and tag is not stranded', async () => {
  const api = registry({ existing: published(), tag: version })
  assert.equal((await publishNpm(options(api))).state, 'published')
  assert.equal(api.calls.length, 0)
  await assert.rejects(publishNpm(options(registry({ existing: { ...published(), dist: { integrity: 'sha512-wrong' } } }))), /integrity/)
  await assert.rejects(publishNpm(options(registry({ existing: published() }))), /dist-tag/)
})

test('missing bootstrap, newer tag, malformed tag and unknown registry outcomes fail before writes', async () => {
  for (const config of [{ missing: true }, { tag: '0.4.0-alpha.19' }, { tag: 'not-semver' }]) {
    const api = registry(config)
    await assert.rejects(publishNpm(options(api)))
    assert.equal(api.calls.length, 0)
  }
  const api = registry()
  await assert.rejects(publishNpm({ ...options(api), readPackage: async () => { throw new Error('registry unavailable') } }), /unavailable/)
  assert.equal(api.calls.length, 0)
})

test('uncertain writes and mismatched post-publish integrity never retry or claim success', async () => {
  const api = registry({ fail: true })
  await assert.rejects(publishNpm(options(api)), /uncertain/)
  assert.equal(api.calls.length, 1)
  let reads = 0
  const second = registry()
  await assert.rejects(publishNpm({ ...options(second), readVersion: async () => ++reads === 1 ? null : { ...published(), dist: { integrity: 'wrong' } } }), /integrity/)
  assert.equal(second.calls.length, 1)
})

test('older verified versions do not lower a newer dist-tag on reconciliation', async () => {
  const api = registry({ existing: published(), tag: '0.4.0-alpha.20' })
  assert.equal((await publishNpm(options(api))).state, 'published')
  assert.equal(api.calls.length, 0)
})

test('historical cross-host pointers permit read-only reconciliation but never a downgrade write', async () => {
  const qualifiedVersion = '0.1.0-alpha.1.dsh.0.2.1.alpha.5'
  const core = '0.2.1-alpha.5'
  const baseline = {
    package: { name, version: qualifiedVersion },
    supportedBaselines: { dsh: {
      release: core, baselines: [{ release: '0.2.1-alpha.4' }, { release: core }],
    } },
    releaseLines: [
      { core: '0.2.1-alpha.4', version: '0.4.2-alpha.16', status: 'published' },
      { core, version: qualifiedVersion, status: 'pending' },
    ],
  }
  const candidate = { ...manifest(), version: qualifiedVersion, engines: { dsh: core } }
  let tag = '0.4.2-alpha.16'
  let existing = null
  const calls = []
  const api = {
    manifest: candidate, baseline, bytes, archive: 'artifacts/original.tgz', allowPublish: true,
    readPackage: async () => ({ name, 'dist-tags': { alpha: tag } }),
    readVersion: async () => existing,
    publish: async args => {
      calls.push(args)
      existing = { name, version: qualifiedVersion, dist: { integrity: sri } }
      tag = qualifiedVersion
    },
  }
  await assert.rejects(publishNpm(api), /Refusing to lower/)
  assert.equal(calls.length, 0)
  existing = { name, version: qualifiedVersion, dist: { integrity: sri } }
  assert.equal((await publishNpm(api)).reconciled, true)
  assert.equal(calls.length, 0)
  tag = '0.5.0-alpha.1'
  assert.equal((await publishNpm({
    ...api, allowPublish: false,
    readTaggedVersion: async version => ({ name, version, engines: { dsh: '0.2.3-alpha.4' } }),
  })).reconciled, true)
  assert.equal(calls.length, 0)

  existing = null
  await assert.rejects(publishNpm({
    ...api, readTaggedVersion: async version => ({ name, version, engines: { dsh: '0.2.3-alpha.4' } }),
  }), /Refusing to lower/)
  tag = '0.1.0-alpha.2.dsh.0.2.1.alpha.5'
  await assert.rejects(publishNpm({
    ...api, readTaggedVersion: async version => ({ name, version, engines: { dsh: core } }),
  }), /Refusing to lower/)
  await assert.rejects(publishNpm({ ...api, readTaggedVersion: async () => null }), /no verified exact Core/)
  await assert.rejects(publishNpm({ ...api, baseline: undefined }), /requires engines.dsh/)
  assert.equal(calls.length, 0)
})

test('historical suffixed channel pointers use published Core metadata, not new target numbering', async () => {
  const baseline = JSON.parse(await readFile(new URL('../../deployment-baseline.json', import.meta.url), 'utf8'))
  const core = '0.2.3-alpha.4'
  const line = baseline.releaseLines.find(entry => entry.core === core)
  const targetVersion = '0.1.0-alpha.3.dsh.0.2.3.alpha.4'
  baseline.supportedBaselines.dsh.release = core
  baseline.package.version = line.version = targetVersion
  line.status = 'pending'
  delete line.previousVersion
  baseline.releaseLines = baseline.releaseLines.filter(entry => entry.core === core || entry.status === 'published')
  const candidate = { ...manifest(), version: targetVersion, engines: { dsh: core } }
  const historicalVersion = '0.1.0-alpha.2.dsh.0.2.0.rc.2'
  let tag = historicalVersion
  let existing = null
  const calls = []
  const api = {
    manifest: candidate, baseline, bytes, archive: 'artifacts/original.tgz', allowPublish: true,
    readPackage: async () => ({ name, 'dist-tags': { alpha: tag } }),
    readVersion: async () => existing,
    readTaggedVersion: async current => ({ name, version: current, engines: { dsh: '0.2.0-rc.2' } }),
    publish: async args => {
      calls.push(args)
      existing = { name, version: targetVersion, dist: { integrity: sri } }
      tag = targetVersion
    },
  }
  assert.equal((await publishNpm(api)).reconciled, false)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1], 'artifacts/original.tgz')
  assert.equal((await publishNpm(api)).reconciled, true)
  assert.equal(calls.length, 1)

  existing = null
  tag = historicalVersion
  for (const metadata of [
    null, { name, version: historicalVersion },
    { name: 'unexpected', version: historicalVersion, engines: { dsh: '0.2.0-rc.2' } },
    { name, version: targetVersion, engines: { dsh: '0.2.0-rc.2' } },
    { name, version: historicalVersion, engines: { dsh: core } },
    { name, version: historicalVersion, engines: { dsh: '0.2.0-rc.2+build' } },
  ]) {
    await assert.rejects(publishNpm({ ...api, readTaggedVersion: async () => metadata }))
    assert.equal(calls.length, 1)
  }
  tag = `0.4.2-alpha.19.dsh.${core.replace('-', '.')}`
  await assert.rejects(publishNpm({
    ...api, readTaggedVersion: async current => ({ name, version: current, engines: { dsh: core } }),
  }), /Refusing to lower/)
  assert.equal(calls.length, 1)
})

test('publisher-only recovery plans retain the immutable tagged source instead of the tool revision', () => {
  const originalSha = '2'.repeat(40)
  const result = assessPlan({
    manifest: manifest(), head: sha,
    tagInfo: { type: 'tag', sha: originalSha, manifest: manifest(), isAncestor: true },
    files: ['scripts/publish-npm.mjs', 'tests/scripts/npm-distribution.test.mjs', 'docs/npm-distribution.md'],
    githubRef: 'refs/heads/main',
  })
  assert.equal(result.sha, originalSha)
  assert.equal(result.release, true)
})

test('artifact recovery uses remote original bytes and rejects commit, digest and state drift', async () => {
  const tarName = `${name}-${version}.tgz`
  const sums = Buffer.from(`${sha256}  ${tarName}\n`)
  const files = [{ name: tarName, data: bytes }, { name: 'SHA256SUMS', data: sums }]
  const assets = files.map((f, i) => ({ id: i + 1, name: f.name, state: 'uploaded', size: f.data.length, digest: `sha256:${createHash('sha256').update(f.data).digest('hex')}` }))
  const release = { tag_name: `v${version}`, target_commitish: sha, draft: false, immutable: true, prerelease: true }
  const annotation = { tag: `v${version}`, object: { type: 'commit', sha } }
  const input = { version, sha, release, annotation, assets, readAsset: async id => files[id - 1].data }
  assert.deepEqual(await recoverArtifact(input), { source: 'recovered', files })
  assert.deepEqual(await recoverArtifact({ ...input, release: null, assets: [] }), { source: 'packed', files: null })
  for (const change of [
    { release: { ...release, immutable: false } },
    { annotation: { ...annotation, object: { type: 'commit', sha: '2'.repeat(40) } } },
    { assets: assets.slice(0, 1) },
    { assets: [...assets, assets[0]] },
    { readAsset: async () => Buffer.from('changed') },
  ]) await assert.rejects(recoverArtifact({ ...input, ...change }))
  const draft = await recoverArtifact({ ...input, release: { ...release, draft: true, immutable: false }, assets: assets.slice(0, 1) })
  assert.deepEqual(draft, { source: 'recovered', files })
  const emptyDraft = await recoverArtifact({ ...input, release: { ...release, draft: true, immutable: false }, assets: [] })
  assert.deepEqual(emptyDraft, { source: 'packed', files: null })
})

test('normal release requires npm and OIDC without a silent opt-out', async () => {
  const release = await readFile(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')
  const ci = await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const prepare = await readFile(new URL('../../scripts/prepare-release-artifact.mjs', import.meta.url), 'utf8')
  assert.match(release, /scripts\/publish-npm\.mjs/)
  assert.doesNotMatch(release, /NPM_PUBLISH_ENABLED|continue-on-error|secrets\.NPM_TOKEN/)
  assert.match(ci, /id-token: write/)
  assert.match(release, /id-token: write/)
  assert.match(release, /scripts\/prepare-release-artifact\.mjs/)
  assert.match(prepare, /'--config.ignore-scripts=true', 'pack'/)
  assert.match(release, /ref: \$\{\{ needs\.plan\.outputs\.sha \}\}/)
  assert.match(release, /ref: \$\{\{ github\.sha \}\}\s+path: release-tools/)
  assert.match(release, /publisher_version=.*release-tools\/package\.json/)
  assert.match(release, /node release-tools\/scripts\/prepare-release-artifact\.mjs/)
  assert.match(release, /RELEASE_ARTIFACT_SOURCE: \$\{\{ steps\.artifact\.outputs\.artifact_source \}\}/)
  assert.match(prepare, /artifact_source=\$\{result\.source\}/)
  assert.match(release, /cmp -- "artifacts\/dsh-github-copilot-\$version\.tgz" "release-tools\/artifacts\/dsh-github-copilot-\$version\.tgz"/)
  assert.match(release, /node "release-tools\/scripts\/publish-npm\.mjs" "\$version"/)
})

test('main release survives a skipped PR-only check without bypassing the gate', async () => {
  const ci = await readFile(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const ready = ci.match(/^  release-ready:\r?\n([\s\S]*?)(?=^  release:)/m)?.[1]
  const release = ci.match(/^  release:\r?\n([\s\S]*)$/m)?.[1]
  assert.ok(ready)
  assert.ok(release)
  assert.match(ci, /^  documentation-impact:\r?\n[\s\S]*?    if: \$\{\{ github\.event_name == 'pull_request' \}\}/m)
  assert.match(ready, /needs: \[verify, published-adapter, documentation-impact\]/)
  assert.match(ready, /test "\$VERIFY_RESULT" = success/)
  assert.match(ready, /test "\$PUBLISHED_RESULT" = success/)
  assert.match(ready, /if \[ "\$EVENT_NAME" = pull_request \]; then\s+test "\$DOCUMENTATION_RESULT" = success\s+fi/)
  assert.match(release, /needs: \[release-ready\]/)
  assert.match(release, /uses: \.\/\.github\/workflows\/release\.yml/)
  const condition = release.match(/^    if: \$\{\{ (.+) \}\}$/m)?.[1]
  assert.ok(condition)
  const clauses = condition.split(/\s+&&\s+/)
  assert.deepEqual(clauses, [
    '!cancelled()',
    "github.event_name == 'push'",
    "github.ref == 'refs/heads/main'",
    "needs.release-ready.result == 'success'",
  ])
  for (const [cancelled, event, ref, gate, expected] of [
    [false, 'push', 'refs/heads/main', 'success', true],
    [true, 'push', 'refs/heads/main', 'success', false],
    [false, 'pull_request', 'refs/heads/main', 'success', false],
    [false, 'push', 'refs/heads/feature', 'success', false],
    [false, 'push', 'refs/heads/main', 'failure', false],
    [false, 'push', 'refs/heads/main', 'skipped', false],
  ]) {
    const values = {
      '!cancelled()': !cancelled,
      "github.event_name == 'push'": event === 'push',
      "github.ref == 'refs/heads/main'": ref === 'refs/heads/main',
      "needs.release-ready.result == 'success'": gate === 'success',
    }
    assert.equal(clauses.every(clause => values[clause]), expected)
  }
})
