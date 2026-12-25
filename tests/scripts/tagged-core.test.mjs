import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, symlink, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { prepareTaggedCoreFixture, readTaggedGit, taggedRendererRuntimeAliases, TAGGED_CORE_RELEASES } from '../../scripts/verify-tagged-core.mjs'

test('admits the exact 0.2.0-rc.2 source pin while retaining prior tagged baselines', () => {
  assert.deepEqual(TAGGED_CORE_RELEASES, {
    '0.1.2-rc.1': 'a66e4702047846cdaa10c66c9d3df3951f5ea70d',
    '0.1.3-alpha.1': 'd347e703908d0406b7a7ef80e3a0e594d86b2215',
    '0.1.5-alpha.1': '5dda764ed3aa172535a7967b06ff95d9cbfe536a',
    '0.1.5-alpha.2': 'b2e3b2a0125854567a4a5fcba75782e42fe84901',
    '0.1.5-rc.1': '183f08e9c6dde7e36cd2318eaee70b0da08fb35e',
    '0.1.5-rc.2': 'fb2c4b9e698e30edb738bca4cf0618587db7d203',
    '0.1.6-alpha.1': '0a15e36e7f82b6ed45af6fa9759f29b40dcd965d',
    '0.1.6-alpha.2': 'ddefc45fbc7f8e46dd73185e68295696d1297887',
    '0.2.0-rc.1': '4878cdabd87d4041bdaff61d04c966883b9fd07a',
    '0.2.0-rc.2': '639ed015397290b3745d163aafe02ffee4aa3f84',
    '0.2.1-alpha.4': '86a402200d95fecef4529d969836f1fe13c6cb0d',
    '0.2.1-alpha.5': '1517a4dbca0a2789ff1d41ba439600f8547d23fa',
    '0.2.1-rc.3': '1f81c047fc48fa190a683e469daa699857e9afe8',
    '0.2.2-rc.3': '38a6a5c965aa99ab525161efb7cc5cf1fe62fced',
    '0.2.2-rc.5': '9c2670d3bce5275e0d1610272958121af87787bb',
    '0.2.3-alpha.4': 'da0d9842537f4ce472691d53ad9467eaa5a0b0a8',
    '0.3.0-rc.1': 'bb6cdc38265d7e445b9ae6e18ff025cc918a9b87',
    '0.3.0-rc.2': '3c8592f5417a5cb74e52832ac656260f3a3b58ee',
    '0.3.0-rc.3': '181d6850adc0aee018af2e4d66def7f42f23e3be',
    '0.3.0-rc.5': '42235f1263a2e7bd2e07617d27f498dcbb77a261',
  })
})

const release = '0.1.3-alpha.1'
test('reads a tracked-file inventory larger than the default child-process buffer', async () => {
  const core = await mkdtemp(join(tmpdir(), 'copilot-tagged-inventory-'))
  try {
    execFileSync('git', ['init', '-q', core])
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: core, input: '' }).toString().trim()
    const entries = Array.from({ length: 12000 }, (_, index) =>
      `100644 ${blob}\t${String(index).padStart(5, '0')}-${'x'.repeat(100)}.ts\n`).join('')
    execFileSync('git', ['update-index', '--index-info'], { cwd: core, input: entries })
    const inventory = readTaggedGit(core, ['ls-files', '-z'])
    assert.ok(Buffer.byteLength(inventory) > 1024 * 1024)
    assert.equal(inventory.split('\0').length - 1, 12000)
  } finally {
    await rm(core, { recursive: true, force: true })
  }
})

async function fixture(release = '0.1.3-alpha.1') {
  const base = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'copilot-tagged-test-')))
  const root = join(base, 'plugin')
  const core = join(base, 'core')
  const target = join(base, 'scratch')
  await mkdir(join(root, 'tests'), { recursive: true })
  await mkdir(core)
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'dsh-github-copilot', devDependencies: {
    '@earendil-works/pi-ai': ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(release) ? '1.9.0'
      : release === '0.2.3-alpha.4' ? '1.8.0'
      : ['0.2.2-rc.3', '0.2.2-rc.5'].includes(release) ? '1.3.0'
      : release === '0.2.1-alpha.5' || release === '0.2.1-rc.3' ? '1.1.0' : '0.87.1',
  } }))
  await writeFile(join(root, 'tests/preview-route.spec.ts'), 'export {}')
  await writeFile(join(root, 'tests/published-core.spec.ts'), 'export {}')
  await writeFile(join(root, 'tests/single-route.spec.ts'), 'export {}')
  for (const name of ['search-routing.spec.ts', 'routed-web.spec.ts']) {
    await writeFile(join(root, 'tests', name), 'export {}')
  }
  const runner = join(root, 'fake-vitest.mjs')
  await writeFile(runner, 'throw new Error("must not execute during prepare")')
  const tracked = []
  async function source(path, text) {
    await mkdir(join(core, path, '..'), { recursive: true })
    await writeFile(join(core, path), text)
    tracked.push(path)
  }
  await source('vitest.shared.ts', 'export function standardDecoratorPlugin() { return { name: "fixture-decorators" } }\nexport const vitestExecArgv = []\n')
  for (const [dir, name, version] of [
    ['packages/llm/llm', '@deepseek-ai/dsh-llm', release],
    ['packages/llm/llm-pi-ai', '@deepseek-ai/dsh-llm-pi-ai', release],
    ['packages/attachment/attachment', '@deepseek-ai/dsh-attachment', release],
    ['packages/client/ui-renderer', '@deepseek-ai/dsh-client-ui-renderer', release],
    ['vendor/cordis', '@deepseek-ai/cordis', '4.0.2'],
    ['vendor/loader', '@deepseek-ai/cordis-plugin-loader', '1.0.0'],
    ['vendor/group', '@deepseek-ai/cordis-plugin-group', '1.0.0'],
    ['vendor/cosmokit', '@deepseek-ai/cosmokit', '1.8.3'],
  ]) {
    await source(`${dir}/package.json`, JSON.stringify({ name, version, type: 'module', exports: {
      '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
      './package.json': './package.json', './src/*': './src/*',
    } }))
    await source(`${dir}/src/index.ts`, 'export const untouched = true\n')
  }
  await source('packages/compaction/compaction-image-offload/package.json', JSON.stringify({
    name: '@deepseek-ai/dsh-compaction-image-offload',
    version: release,
    type: 'module',
    exports: {
      '.': { types: './lib/types/index.d.ts', default: './lib/index.js' },
      './projection': { types: './lib/types/projection.d.ts', default: './lib/types/projection.js' },
    },
  }))
  await source('packages/compaction/compaction-image-offload/src/index.ts', 'export const untouched = true\n')
  await source('packages/compaction/compaction-image-offload/src/projection.ts', 'export const imageOffloadProjection = {}\n')
  // Resolver-only synthetic inputs: never executed, installed, or used as runtime evidence.
  for (const [name, files] of [
    ['react', ['index.js', 'jsx-runtime.js', 'jsx-dev-runtime.js']],
    ['react-dom', ['index.js', 'client.js']],
    ['use-sync-external-store', ['shim/with-selector.js']],
  ]) {
    for (const file of files) {
      const path = join(core, 'node_modules', name, file)
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, 'throw new Error("resolver fixture must not execute")\n')
    }
  }
  const commands = []
  const git = (_cwd, args) => {
    commands.push(args)
    if (args[0] === 'rev-parse') return `${TAGGED_CORE_RELEASES[release]}\n`
    if (args[0] === 'status') return ''
    if (args[0] === 'ls-files') return `${tracked.join('\0')}\0`
    throw new Error('unexpected git write')
  }
  return { base, root, core, target, release, runner, git, tracked, commands }
}
async function withFixture(run) {
  const value = await fixture()
  try { await run(value) } finally { await rm(value.base, { recursive: true, force: true }) }
}

test('prepares isolated tagged runtime config with exact source identities and no install or build', async () => withFixture(async value => {
  const before = await Promise.all(value.tracked.map(path => readFile(join(value.core, path), 'utf8')))
  const report = await prepareTaggedCoreFixture(value, value)
  assert.equal(report.kind, 'tagged-source-runtime')
  assert.equal(report.coreRoot, value.core)
  assert.equal(report.release, release)
  assert.equal(report.commit, TAGGED_CORE_RELEASES[release])
  assert.ok(Array.isArray(report.packages))
  assert.ok(report.packages.every(item => typeof item.name === 'string' && item.entry.startsWith(value.core) && item.manifestPath.startsWith(value.core)))
  assert.deepEqual((await readdir(value.target)).sort(), ['identity.ts', 'tagged-core-fixture.json', 'vitest.config.mts'])
  assert.deepEqual(report.executed, { install: false, build: false, tests: false })
  assert.deepEqual(report.runner.args, [value.runner, 'run', '--config', report.configPath])
  assert.ok(value.commands.every(args => ['rev-parse', 'status', 'ls-files'].includes(args[0])))
  assert.deepEqual(await Promise.all(value.tracked.map(path => readFile(join(value.core, path), 'utf8'))), before)
  const identity = await readFile(report.identityModule, 'utf8')
  assert.match(identity, /export \{ Context, LlmRuntime, PiAiAdapter \}/)
  assert.match(identity, /TAGGED_CORE_CLASS_IDENTITY_MISMATCH/)
  assert.match(identity, /export const attachmentEntry/)
  assert.ok(identity.includes(value.core.replaceAll('\\', '/')))
}))

test('generated config selects actual tests and scopes vendor aliases to Core source only', async () => withFixture(async value => {
  const report = await prepareTaggedCoreFixture(value, value)
  const config = (await import(pathToFileURL(report.configPath).href)).default
  assert.equal(config.root, value.root)
  assert.equal(config.envDir, value.target)
  assert.ok(config.cacheDir.startsWith(value.target))
  assert.equal(config.esbuild.jsx, 'automatic')
  assert.deepEqual(report.rendererRuntimeAliases, [])
  assert.equal(config.resolve.dedupe, undefined)
  assert.deepEqual(config.test.include, ['tests/preview-route.spec.ts', 'tests/published-core.spec.ts', 'tests/single-route.spec.ts',
    'tests/search-routing.spec.ts', 'tests/routed-web.spec.ts'])
  assert.equal(config.test.env.DSH_CORE_EVIDENCE, 'tagged-source-runtime')
  assert.equal(config.test.env.DSH_TAGGED_CORE_MANIFEST, report.manifestPath)
  assert.equal(config.test.env.DSH_PUBLISHED_CORE_RELEASE, release)
  const llm = config.resolve.alias.find(alias => alias.find.test('@deepseek-ai/dsh-llm'))
  assert.equal(llm.replacement, join(value.core, 'packages/llm/llm/src/index.ts'))
  assert.equal(llm.find.test('@deepseek-ai/dsh-llm-pi-ai'), false)
  const projection = config.resolve.alias.find(alias => alias.find.test('@deepseek-ai/dsh-compaction-image-offload/projection'))
  assert.equal(projection.replacement, join(value.core, 'packages/compaction/compaction-image-offload/src/projection.ts'))
  assert.equal(config.resolve.alias.some(alias => alias.find.test('@earendil-works/pi-ai')), false)
  assert.equal(config.resolve.alias.some(alias => alias.find.test('@deepseek-ai/cosmokit')), false)
  for (const name of ['loader', 'group']) {
    const alias = config.resolve.alias.find(item => item.find.test(`@deepseek-ai/cordis-plugin-${name}`))
    assert.equal(alias.replacement, join(value.core, `vendor/${name}/src/index.ts`))
  }
  const guard = config.plugins.find(plugin => plugin.name === 'tagged-core-public-import-guard')
  const vendor = '@deepseek-ai/cosmokit'
  assert.equal(guard.resolveId(vendor, join(value.core, 'vendor/cordis/src/index.ts')), join(value.core, 'vendor/cosmokit/src/index.ts'))
  assert.equal(guard.resolveId(vendor, join(value.root, 'src/index.ts')), null)
  assert.equal(guard.resolveId(vendor, join(value.core, 'node_modules/pi-ai/index.js')), null)
  assert.equal(guard.resolveId('@earendil-works/pi-ai', join(value.core, 'packages/llm/llm-pi-ai/src/index.ts')), null)
  assert.throws(() => guard.resolveId('@deepseek-ai/dsh-unmapped', join(value.root, 'src/index.ts')), /PUBLIC_EXPORT_UNMAPPED/)
}))

test('maps dual Client runtime exports to the unchanged public Client source', async () => withFixture(async value => {
  const dir = join(value.core, 'packages/api/gateway')
  await mkdir(join(dir, 'src/client'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-api-gateway', version: release, exports: {
    '.': './lib/index.js',
    './client': { types: './lib/types/client/index.d.ts', node: './lib/client.node.js', default: './lib/client.browser.js' },
  } }))
  await writeFile(join(dir, 'src/index.ts'), 'export const host = true\n')
  await writeFile(join(dir, 'src/client/index.ts'), 'export const client = true\n')
  value.tracked.push('packages/api/gateway/package.json', 'packages/api/gateway/src/index.ts', 'packages/api/gateway/src/client/index.ts')
  const report = await prepareTaggedCoreFixture(value, value)
  assert.ok(report.aliases.some(item => item.name === '@deepseek-ai/dsh-api-gateway/client'
    && item.entry === join(dir, 'src/client/index.ts')))
}))

test('maps import-condition mjs vendor exports without aliasing the plugin vendor copy', async () => withFixture(async value => {
  const dir = join(value.core, 'vendor/schemastery')
  await mkdir(join(dir, 'src'), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/schemastery', version: '3.18.2', type: 'module', exports: {
    '.': { types: './lib/types/index.d.ts', import: './lib/index.mjs', require: './lib/index.cjs' },
  } }))
  await writeFile(join(dir, 'src/index.ts'), 'export const schema = true\n')
  value.tracked.push('vendor/schemastery/package.json', 'vendor/schemastery/src/index.ts')
  const report = await prepareTaggedCoreFixture(value, value)
  assert.ok(report.vendors.some(item => item.name === '@deepseek-ai/schemastery' && item.entry === join(dir, 'src/index.ts')))
  const config = (await import(pathToFileURL(report.configPath).href)).default
  const resolver = config.plugins.find(item => item.name === 'tagged-core-public-import-guard')
  assert.equal(resolver.resolveId('@deepseek-ai/schemastery', join(value.core, 'packages/llm/llm/src/retry-policy.ts')), join(dir, 'src/index.ts'))
  assert.equal(resolver.resolveId('@deepseek-ai/schemastery', join(value.root, 'src/config.ts')), null)
}))

for (const release of ['0.1.5-alpha.1', '0.1.5-alpha.2', '0.1.5-rc.1', '0.1.5-rc.2', '0.1.6-alpha.1', '0.1.6-alpha.2', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-alpha.5', '0.2.1-rc.3', '0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5']) {
  test(`selects the actual adapter, Session and Remote regression suite for ${release}`, async () => {
    const recent = ['0.2.1-alpha.5', '0.2.1-rc.3', '0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(release)
    const modern = release.startsWith('0.2.0-') || recent
    const current = release === '0.2.0-rc.2' || recent
    const value = await fixture(release)
    try {
      await mkdir(join(value.root, 'tests/fixtures'))
      for (const name of ['session-context-core.fixture.ts', 'remote-core.fixture.ts']) {
        await writeFile(join(value.root, 'tests/fixtures', name), 'export {}')
      }
      if (release.startsWith('0.1.6-')) {
        await writeFile(join(value.root, 'tests/tool-schema-compat.spec.ts'), 'export {}')
        await writeFile(join(value.root, 'tests/fixtures/copilot-usage-selector-core.fixture.ts'), 'export {}')
      } else if (modern) {
        await writeFile(join(value.root, 'tests/tool-schema-compat.spec.ts'), 'export {}')
      }
      if (release === '0.1.6-alpha.2' || modern) {
        for (const name of ['fixtures/alpha2-contracts-core.fixture.ts', 'fixtures/compaction-pressure-core.fixture.ts', 'remote-codec.spec.ts', 'dual-model-projection.spec.ts']) {
          await writeFile(join(value.root, 'tests', name), 'export {}')
        }
      }
      if (current) {
        await writeFile(join(value.root, 'tests/fixtures/scoped-compaction-core.fixture.ts'), 'export {}')
        await writeFile(join(value.root, 'tests/fixtures/model-exclusions-core.fixture.ts'), 'export {}')
        await writeFile(join(value.root, 'tests/fixtures/turn-usage-core.fixture.ts'), 'export {}')
        await writeFile(join(value.root, 'tests/fixtures/copilot-accounts-persistence-core.fixture.ts'), 'export {}')
        for (const name of ['copilot-accounts-host-core.fixture.ts', 'copilot-accounts-gateway-core.fixture.ts', 'copilot-accounts-request-core.fixture.ts']) {
          await writeFile(join(value.root, 'tests/fixtures', name), 'export {}')
        }
        for (const name of ['copilot-stream-liveness.spec.ts', 'copilot-stream-adapter.spec.ts']) {
          await writeFile(join(value.root, 'tests', name), 'export {}')
        }
        await writeFile(join(value.root, 'tests/fixtures/auto-review-copilot-core.fixture.ts'), 'export {}')
      }
      if (recent) {
        await writeFile(join(value.root, 'tests/fixtures/alpha4-contracts-core.fixture.ts'), 'export {}')
        await writeFile(join(value.root, 'tests/fixtures/copilot-usage-selector-core.fixture.ts'), 'export {}')
      }
      if (['0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(release)) {
        await writeFile(join(value.root, 'tests/native-web-composition.spec.ts'), 'export {}')
        await writeFile(join(value.root, 'tests/dual-model-host.spec.ts'), 'export {}')
        await writeFile(join(value.root, 'tests/loader-composition.spec.ts'), 'export {}')
        await writeFile(join(value.root, 'tests/fixtures/tool-schema-core.fixture.ts'), 'export {}')
        await writeFile(join(value.root, 'tests/fixtures/subagent-copilot-core.fixture.ts'), 'export {}')
        await writeFile(join(value.root, 'tests/fixtures/native-subagent-copilot-core.fixture.ts'), 'export {}')
        await writeFile(join(value.root, 'tests/fixtures/native-model-sync-core.fixture.ts'), 'export {}')
        if (['0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(release)) {
          await writeFile(join(value.root, 'tests/native-copilot-search.spec.ts'), 'export {}')
        }
        value.nativeAddon = join(value.base, 'native-addon')
        const addon = join(value.nativeAddon, 'node_modules/@deepseek-ai/node-addon-system')
        await mkdir(addon, { recursive: true })
        await writeFile(join(addon, 'package.json'), JSON.stringify({
          name: '@deepseek-ai/node-addon-system', version: '0.1.2',
          exports: { './package.json': './package.json', './flock': './flock.js' },
        }))
        await writeFile(join(addon, 'flock.js'), 'throw new Error("resolver fixture must not execute")\n')
        const taggedAddon = join(value.core, 'native/system/packages/entry')
        await mkdir(taggedAddon, { recursive: true })
        await writeFile(join(taggedAddon, 'package.json'), JSON.stringify({ version: '0.1.1' }))
        await assert.rejects(prepareTaggedCoreFixture(value, value), /differs from the tagged package version/)
        await writeFile(join(taggedAddon, 'package.json'), JSON.stringify({ version: '0.1.2' }))
      }
      const report = await prepareTaggedCoreFixture(value, value)
      const config = (await import(pathToFileURL(report.configPath).href)).default
      assert.equal(report.commit, TAGGED_CORE_RELEASES[release])
      assert.equal(config.test.env.DSH_PUBLISHED_CORE_RELEASE, release)
      if (['0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(release)) {
        const guard = config.plugins.find(item => item.name === 'tagged-core-public-import-guard')
        const addon = join(value.nativeAddon, 'node_modules/@deepseek-ai/node-addon-system/flock.js')
        assert.equal(guard.resolveId('@deepseek-ai/node-addon-system/flock', join(value.core, 'packages/session/session-persistence-jsonl/src/lease.ts')), addon)
        assert.equal(guard.resolveId('@deepseek-ai/node-addon-system/flock', join(value.root, 'src/index.ts')), null)
      }
      if (release.startsWith('0.1.6-') || modern) {
        const require = createRequire(join(value.core, 'packages/client/ui-renderer/package.json'))
        const names = ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client',
          'use-sync-external-store/shim/with-selector']
        assert.deepEqual(report.rendererRuntimeAliases.map(item => item.name), names)
        for (const name of names) {
          const alias = config.resolve.alias.find(item => item.find.test(name))
          assert.equal(alias.replacement, require.resolve(name))
          assert.equal(createRequire(alias.replacement).resolve('react'), require.resolve('react'))
        }
        assert.equal(config.resolve.dedupe, undefined)
        assert.equal(config.test.server, undefined)
      }
      assert.deepEqual(config.test.include, ['tests/preview-route.spec.ts', 'tests/published-core.spec.ts', 'tests/single-route.spec.ts',
        'tests/search-routing.spec.ts', 'tests/routed-web.spec.ts',
        ...release.startsWith('0.1.6-') ? ['tests/tool-schema-compat.spec.ts', 'tests/fixtures/copilot-usage-selector-core.fixture.ts'] : [],
        ...modern ? ['tests/tool-schema-compat.spec.ts'] : [],
        ...release === '0.1.6-alpha.2' ? ['tests/fixtures/alpha2-contracts-core.fixture.ts', 'tests/fixtures/compaction-pressure-core.fixture.ts', 'tests/remote-codec.spec.ts', 'tests/dual-model-projection.spec.ts'] : [],
        ...modern ? ['tests/fixtures/alpha2-contracts-core.fixture.ts', 'tests/fixtures/compaction-pressure-core.fixture.ts', 'tests/remote-codec.spec.ts', 'tests/dual-model-projection.spec.ts'] : [],
        ...current ? ['tests/fixtures/scoped-compaction-core.fixture.ts', 'tests/fixtures/model-exclusions-core.fixture.ts', 'tests/fixtures/turn-usage-core.fixture.ts', 'tests/fixtures/copilot-accounts-persistence-core.fixture.ts', 'tests/fixtures/copilot-accounts-host-core.fixture.ts', 'tests/fixtures/copilot-accounts-gateway-core.fixture.ts', 'tests/fixtures/copilot-accounts-request-core.fixture.ts', 'tests/copilot-stream-liveness.spec.ts', 'tests/copilot-stream-adapter.spec.ts'] : [],
        ...current ? ['tests/fixtures/auto-review-copilot-core.fixture.ts'] : [],
        'tests/fixtures/session-context-core.fixture.ts', 'tests/fixtures/remote-core.fixture.ts',
        ...recent ? ['tests/fixtures/alpha4-contracts-core.fixture.ts', 'tests/fixtures/copilot-usage-selector-core.fixture.ts'] : [],
        ...['0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(release) ? ['tests/native-web-composition.spec.ts', 'tests/dual-model-host.spec.ts',
          'tests/loader-composition.spec.ts',
          'tests/fixtures/tool-schema-core.fixture.ts', 'tests/fixtures/subagent-copilot-core.fixture.ts',
          'tests/fixtures/native-subagent-copilot-core.fixture.ts', 'tests/fixtures/native-model-sync-core.fixture.ts'] : [],
        ...['0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(release) ? ['tests/native-copilot-search.spec.ts'] : []])
    } finally { await rm(value.base, { recursive: true, force: true }) }
  })
}

test('rejects an external selector shim resolving a second React instead of hiding it with Vite dedupe', async () => {
  const value = await fixture('0.2.0-rc.1')
  try {
    const split = join(value.core, 'node_modules/use-sync-external-store/node_modules/react')
    await mkdir(split, { recursive: true })
    await writeFile(join(split, 'index.js'), 'throw new Error("split React resolver fixture must not execute")\n')
    const packages = [{ name: '@deepseek-ai/dsh-client-ui-renderer', manifestPath: join(value.core, 'packages/client/ui-renderer/package.json') }]
    assert.throws(() => taggedRendererRuntimeAliases(packages, value.release), /TAGGED_RENDERER_REACT_IDENTITY_MISMATCH: use-sync-external-store/)
  } finally { await rm(value.base, { recursive: true, force: true }) }
})

test('rejects unknown or mismatched release pins before creating scratch', async () => withFixture(async value => {
  await assert.rejects(prepareTaggedCoreFixture({ ...value, release: 'latest' }, value), /unsupported/)
  const git = (_core, args) => args[0] === 'rev-parse' ? 'bad-sha' : ''
  await assert.rejects(prepareTaggedCoreFixture(value, { ...value, git }), /exact release pin/)
  assert.deepEqual((await readdir(value.base)).sort(), ['core', 'plugin'])
}))

test('rejects dirty tracked Core without changing or cleaning it', async () => withFixture(async value => {
  const git = (core, args) => args[0] === 'status' ? ' M packages/llm/llm/src/index.ts' : value.git(core, args)
  await assert.rejects(prepareTaggedCoreFixture(value, { ...value, git }), /must be clean/)
  assert.deepEqual((await readdir(value.base)).sort(), ['core', 'plugin'])
}))

test('refuses existing targets and overlap with either input tree', async () => withFixture(async value => {
  await mkdir(value.target)
  await writeFile(join(value.target, 'sentinel'), 'preserve')
  await assert.rejects(prepareTaggedCoreFixture(value, value), /already exists/)
  assert.equal(await readFile(join(value.target, 'sentinel'), 'utf8'), 'preserve')
  for (const target of [join(value.core, 'tmp'), join(value.root, 'tmp'), value.base]) {
    await assert.rejects(prepareTaggedCoreFixture({ ...value, target }, value), /outside both/)
  }
}))

test('refuses linked scratch parents without writing through them', async () => withFixture(async value => {
  const real = join(value.base, 'real')
  const link = join(value.base, 'link')
  await mkdir(real)
  await symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(prepareTaggedCoreFixture({ ...value, target: join(link, 'scratch') }, value), /linked|nonphysical/)
  assert.deepEqual(await readdir(real), [])
}))

test('does not use untracked source entries or manifests as release evidence', async () => withFixture(async value => {
  const missing = 'packages/llm/llm-pi-ai/src/index.ts'
  const git = (core, args) => args[0] === 'ls-files' ? value.tracked.filter(path => path !== missing).join('\0') : value.git(core, args)
  await assert.rejects(prepareTaggedCoreFixture(value, { ...value, git }), /lacks required public entry/)
  assert.equal(await readFile(join(value.core, missing), 'utf8'), 'export const untouched = true\n')
}))
