import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  auditBuiltBundleImports,
  extractRuntimeImportSpecifiers,
  importsRuntimePackage,
  packageNameFromSpecifier,
} from '../../scripts/runtime-imports.mjs'

test('detects static, side-effect, dynamic and require runtime imports including subpaths', () => {
  for (const source of [
    'import { x } from "@deepseek-ai/dsh-jobs";',
    'export { x } from "@deepseek-ai/dsh-jobs";',
    'import "@deepseek-ai/dsh-jobs";',
    'await import("@deepseek-ai/dsh-jobs/view");',
    'require("@deepseek-ai/dsh-jobs");',
    '__require("@deepseek-ai/dsh-jobs");',
    'import.meta.resolve("@deepseek-ai/dsh-jobs/package.json");',
  ]) assert.equal(importsRuntimePackage(source, '@deepseek-ai/dsh-jobs'), true, source)
})

test('package metadata, comments, regexes, property calls, and unrelated packages are not runtime imports', () => {
  for (const source of [
    'const metadata = {"devDependencies":{"@deepseek-ai/dsh-jobs":"0.2.0-rc.2"}};',
    'import { x } from "@deepseek-ai/dsh-jobs-local";',
    '// import { x } from "@deepseek-ai/dsh-jobs";',
    '/* require("@deepseek-ai/dsh-jobs") */',
    'const re = /from "@deepseek-ai\\/dsh-jobs"/g; const msg = "require(\'@deepseek-ai/dsh-jobs\')";',
    'function require(x) { return x }; obj.require("@deepseek-ai/dsh-jobs"); obj.import("@deepseek-ai/dsh-jobs");',
  ]) assert.equal(importsRuntimePackage(source, '@deepseek-ai/dsh-jobs'), false, source)
})

test('extracts bare package names and audits built lib bundles against peers and client externals', () => {
  assert.equal(packageNameFromSpecifier('./chunk.js'), undefined)
  assert.equal(packageNameFromSpecifier('#package.json'), undefined)
  assert.equal(packageNameFromSpecifier('@deepseek-ai/dsh-llm/subpath'), '@deepseek-ai/dsh-llm')
  assert.equal(packageNameFromSpecifier('undici/lib/agent'), 'undici')
  assert.deepEqual(
    extractRuntimeImportSpecifiers('import fs from "node:fs"; import { Context } from "@deepseek-ai/cordis"; export * from "./chunk.js";'),
    ['node:fs', '@deepseek-ai/cordis', './chunk.js'],
  )
  const manifest = {
    peerDependencies: { '@deepseek-ai/cordis': '4.2.0-alpha.3', '@deepseek-ai/dsh-llm-pi-ai': '0.2.3-alpha.4' },
    dsh: { client: { external: ['react'] } },
  }
  const clean = auditBuiltBundleImports([
    ['lib/index.js', 'import "node:tls"; import net from "net"; import { Context } from "@deepseek-ai/cordis"; import.meta.resolve("@deepseek-ai/dsh-llm-pi-ai/package.json"); import "./chunk.js"; import pkg from "#package.json";'],
    ['lib/client.js', 'window.__ModuleLoader__.load({ id: "dsh-github-copilot", factory: (require) => { const React = require("react"); return React; } });'],
    ['lib/remote.js', 'export default { descriptors: [] };'],
  ], manifest)
  assert.equal(clean.checkedFiles, 3)
  assert.deepEqual(clean.violations, [])

  const leaked = auditBuiltBundleImports([
    ['lib/index.js', 'import { z } from "zod"; import { Agent } from "undici"; import { createModels } from "@earendil-works/pi-ai";'],
    ['lib/client.js', 'window.__ModuleLoader__.load({ id: "dsh-github-copilot", factory: (require) => { require("react"); require("zod"); } });'],
  ], manifest)
  assert.deepEqual(leaked.violations.map(v => `${v.file}:${v.packageName}`), [
    'lib/index.js:zod',
    'lib/index.js:undici',
    'lib/index.js:@earendil-works/pi-ai',
    'lib/client.js:zod',
  ])
})

test('preserves import detection across import.meta.url, object keys, nested templates, and control-flow regexes', () => {
  assert.deepEqual(
    extractRuntimeImportSpecifiers('const __require = createRequire(import.meta.url)\nconst x = require("evil-pkg")\nimport { a } from "@deepseek-ai/cordis"'),
    ['evil-pkg', '@deepseek-ai/cordis'],
  )
  assert.deepEqual(
    extractRuntimeImportSpecifiers('const m = { import: "./a.js" }\nconst y = require("evil-pkg")\nimport { a } from "@deepseek-ai/cordis"'),
    ['evil-pkg', '@deepseek-ai/cordis'],
  )
  assert.deepEqual(
    extractRuntimeImportSpecifiers('const s = `${`a`}` / 2; const t = "from \\"zod\\""; import { z } from "zod";'),
    ['zod'],
  )
  assert.deepEqual(
    extractRuntimeImportSpecifiers('if (x) /["\']/g.test(y); import { z } from "zod";'),
    ['zod'],
  )
  assert.deepEqual(
    extractRuntimeImportSpecifiers('export { foo }\nconst y = require("evil-pkg")\nimport { z } from "@deepseek-ai/cordis"'),
    ['evil-pkg', '@deepseek-ai/cordis'],
  )
  assert.deepEqual(
    extractRuntimeImportSpecifiers('import { class as C } from "evil-pkg"; export * as ns from "@deepseek-ai/cordis";'),
    ['evil-pkg', '@deepseek-ai/cordis'],
  )
})
