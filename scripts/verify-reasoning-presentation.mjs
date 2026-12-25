import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFile, writeFile, rm, realpath, lstat } from 'node:fs/promises'
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanupOwnedFixture, CONTROLLED_CORE_TIMEOUT_MS } from './lib/controlled-core.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argument = process.argv.slice(2).find(value => value !== '--')
if (!argument) throw new Error('usage: node scripts/verify-reasoning-presentation.mjs <clean exact Core checkout>')
const core = await realpath(argument)
const supported = new Set([
  'a66e4702047846cdaa10c66c9d3df3951f5ea70d',
  'd347e703908d0406b7a7ef80e3a0e594d86b2215',
  '5dda764ed3aa172535a7967b06ff95d9cbfe536a',
  'b2e3b2a0125854567a4a5fcba75782e42fe84901',
  '183f08e9c6dde7e36cd2318eaee70b0da08fb35e',
  'fb2c4b9e698e30edb738bca4cf0618587db7d203',
  '0a15e36e7f82b6ed45af6fa9759f29b40dcd965d',
  'ddefc45fbc7f8e46dd73185e68295696d1297887',
  '639ed015397290b3745d163aafe02ffee4aa3f84',
  '86a402200d95fecef4529d969836f1fe13c6cb0d',
  '1517a4dbca0a2789ff1d41ba439600f8547d23fa',
  '1f81c047fc48fa190a683e469daa699857e9afe8',
  '38a6a5c965aa99ab525161efb7cc5cf1fe62fced',
  '9c2670d3bce5275e0d1610272958121af87787bb',
  'da0d9842537f4ce472691d53ad9467eaa5a0b0a8',
  'bb6cdc38265d7e445b9ae6e18ff025cc918a9b87',
  '3c8592f5417a5cb74e52832ac656260f3a3b58ee',
  '181d6850adc0aee018af2e4d66def7f42f23e3be',
  '42235f1263a2e7bd2e07617d27f498dcbb77a261',
])
const gitOptions = { cwd: core, encoding: 'utf8', timeout: 15000 }
const commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], gitOptions).trim()
if (!supported.has(commit)) throw new Error(`unsupported reasoning presentation fixture Core revision: ${commit}`)
if (execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=no'], gitOptions).trim()) {
  throw new Error('reasoning presentation fixture requires a clean tracked Core checkout')
}
const fixtureRelative = 'packages/client/ui-conversation/tests/copilot-reasoning-presentation.client.spec.ts'
const target = join(core, fixtureRelative)
const parent = await realpath(dirname(target))
const suffix = relative(core, parent)
if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix) || parent !== dirname(target)) {
  throw new Error('reasoning presentation fixture refuses a symlink or junction ancestor')
}
const require = createRequire(join(core, 'package.json'))
const pluginRequire = createRequire(join(root, 'package.json'))
if (pluginRequire('react/package.json').version !== require('react/package.json').version) {
  throw new Error('reasoning presentation fixture requires matching plugin and Core React versions')
}
const vitestManifest = require.resolve('vitest/package.json')
const vitestCli = join(dirname(vitestManifest), 'vitest.mjs')
const fixture = await readFile(join(root, 'tests/fixtures/reasoning-presentation-core.fixture.ts'), 'utf8')
const autoModulePath = join(root, 'src/auto-model-presentation.ts').replaceAll('\\', '/')
const bytes = Buffer.from(fixture.replace("'__COPILOT_AUTO_MODULE__'", JSON.stringify(autoModulePath))
  .replace("'__COPILOT_REACT_MODULE__'", JSON.stringify(pluginRequire.resolve('react').replaceAll('\\', '/'))))
let identity
let failure
try {
  await writeFile(target, bytes, { flag: 'wx' })
  identity = await lstat(target, { bigint: true })
  execFileSync(process.execPath, [vitestCli, 'run', fixtureRelative], {
    cwd: core, stdio: 'inherit', timeout: CONTROLLED_CORE_TIMEOUT_MS,
  })
  console.log(`Verified reasoning presentation with real Core registry and assembler at ${commit}; no live profile was changed.`)
} catch (error) {
  failure = error
  throw error
} finally {
  if (identity !== undefined) {
    try {
      await cleanupOwnedFixture(target, parent, identity, bytes, rm)
    } catch (error) {
      if (failure !== undefined) throw new AggregateError([failure, error], error.message)
      throw error
    }
  }
}
