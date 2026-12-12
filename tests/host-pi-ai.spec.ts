import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HOST_PI_AI_PACKAGE,
  HOST_PI_AI_SUPPORTED_VERSIONS,
  HOST_PI_AI_VERSION,
  isSupportedHostPiAiVersion,
  loadHostPiAi,
  loadHostPiAiFromManifest,
  resolveHostPiAiManifest,
  resolveHostPiAiSubpathUrl,
  sameManifestPath,
} from '../src/host-pi-ai.ts'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

async function createMockPeerLayout(options: {
  readonly piName?: string
  readonly piVersion?: string
  readonly exports?: unknown
  readonly omitPi?: boolean
  readonly missingSymbol?: boolean
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'copilot-host-pi-ai-'))
  directories.push(root)
  const peerDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai')
  const peerManifest = join(peerDir, 'package.json')
  await mkdir(peerDir, { recursive: true })
  await writeFile(peerManifest, JSON.stringify({ name: '@deepseek-ai/dsh-llm-pi-ai', version: '0.2.3-alpha.4' }))

  const piDir = join(root, 'node_modules', '@earendil-works', 'pi-ai')
  const piManifest = join(piDir, 'package.json')
  if (!options.omitPi) {
    const files: Record<string, string> = {
      'dist/index.js': options.missingSymbol
        ? 'export const createModels = () => ({})\n'
        : [
          'export const createModels = () => ({})',
          'export const defaultProviderAuthContext = () => ({})',
          'export const getSupportedThinkingLevels = () => []',
          'export const hasApi = () => true',
          'export const lazyStream = () => ({})',
        ].join('\n'),
      'dist/providers/github-copilot.js': 'export const githubCopilotProvider = () => ({ id: "github-copilot" })\n',
      'dist/providers/all.js': 'export const builtinProviders = () => []; export const getBuiltinModels = () => []\n',
      'dist/api/github-copilot-headers.js': 'export const buildCopilotDynamicHeaders = () => ({}); export const hasCopilotVisionInput = () => false\n',
      'dist/utils/estimate.js': 'export const estimateContextTokens = () => ({ tokens: 0 }); export const estimateMessageTokens = () => 0\n',
    }
    for (const [relativePath, content] of Object.entries(files)) {
      const full = join(piDir, relativePath)
      await mkdir(dirname(full), { recursive: true })
      await writeFile(full, content)
    }
    const exportsMap = options.exports ?? {
      '.': { types: './dist/index.d.ts', import: './dist/index.js' },
      './providers/*': { types: './dist/providers/*.d.ts', import: './dist/providers/*.js' },
      './api/*': { types: './dist/api/*.d.ts', import: './dist/api/*.js' },
      './utils/*': { types: './dist/utils/*.d.ts', import: './dist/utils/*.js' },
    }
    await writeFile(piManifest, JSON.stringify({
      name: options.piName ?? HOST_PI_AI_PACKAGE,
      version: options.piVersion ?? HOST_PI_AI_VERSION,
      type: 'module',
      exports: exportsMap,
    }))
  }
  return { root, peerDir, peerManifest, piDir, piManifest }
}

describe('host pi-ai loader', () => {
  it('resolves and loads the real allowlisted host @earendil-works/pi-ai via @deepseek-ai/dsh-llm-pi-ai', async () => {
    const resolved = resolveHostPiAiManifest()
    expect(resolved.manifest.name).toBe(HOST_PI_AI_PACKAGE)
    expect(isSupportedHostPiAiVersion(resolved.manifest.version)).toBe(true)
    const loaded = await loadHostPiAi()
    expect(sameManifestPath(loaded.manifestPath!, resolved.manifestPath)).toBe(true)
    expect(typeof loaded.root.createModels).toBe('function')
    expect(typeof loaded.root.defaultProviderAuthContext).toBe('function')
    expect(typeof loaded.root.getSupportedThinkingLevels).toBe('function')
    expect(typeof loaded.root.hasApi).toBe('function')
    expect(typeof loaded.root.lazyStream).toBe('function')
    expect(typeof loaded.copilot.githubCopilotProvider).toBe('function')
    expect(typeof loaded.all.builtinProviders).toBe('function')
    expect(typeof loaded.all.getBuiltinModels).toBe('function')
    expect(typeof loaded.headers.buildCopilotDynamicHeaders).toBe('function')
    expect(typeof loaded.headers.hasCopilotVisionInput).toBe('function')
    expect(typeof loaded.estimate.estimateContextTokens).toBe('function')
    expect(typeof loaded.estimate.estimateMessageTokens).toBe('function')
  })

  it('loads all five required subpaths from validated peer-owned pi-ai@1.8.0 and pi-ai@1.9.0 layouts', async () => {
    for (const version of HOST_PI_AI_SUPPORTED_VERSIONS) {
      expect(isSupportedHostPiAiVersion(version)).toBe(true)
      const fixture = await createMockPeerLayout({ piVersion: version })
      const loaded = await loadHostPiAi(pathToFileURL(fixture.peerManifest).href)
      expect(sameManifestPath(loaded.manifestPath!, fixture.piManifest)).toBe(true)
      expect(loaded.copilot.githubCopilotProvider()).toEqual({ id: 'github-copilot' })
    }
  })

  it('prefers the physical peer-owned pi-ai over a sibling devDependency when the peer is symlinked', async () => {
    const physical = await createMockPeerLayout()
    const outer = await createMockPeerLayout({ piVersion: '1.7.0' })
    const linkedScope = join(outer.root, 'linked', 'node_modules', '@deepseek-ai')
    await mkdir(linkedScope, { recursive: true })
    const linkedPeerDir = join(linkedScope, 'dsh-llm-pi-ai')
    await symlink(physical.peerDir, linkedPeerDir, process.platform === 'win32' ? 'junction' : 'dir')
    const siblingPiDir = join(outer.root, 'linked', 'node_modules', '@earendil-works', 'pi-ai')
    await mkdir(siblingPiDir, { recursive: true })
    await writeFile(join(siblingPiDir, 'package.json'), JSON.stringify({
      name: HOST_PI_AI_PACKAGE, version: '1.7.0', type: 'module',
    }))
    const resolved = resolveHostPiAiManifest(pathToFileURL(join(linkedPeerDir, 'package.json')).href)
    expect(sameManifestPath(resolved.manifestPath, physical.piManifest)).toBe(true)
    expect(resolved.manifest.version).toBe(HOST_PI_AI_VERSION)
  })

  it('rejects missing pi-ai, mismatched package names, and unsupported versions outside 1.8.0/1.9.0', async () => {
    const missing = await createMockPeerLayout({ omitPi: true })
    expect(() => resolveHostPiAiManifest(pathToFileURL(missing.peerManifest).href))
      .toThrow('COPILOT_HOST_PI_AI_UNAVAILABLE')

    for (const unsupported of ['1.7.0', '1.10.0', '2.0.0']) {
      expect(isSupportedHostPiAiVersion(unsupported)).toBe(false)
      const wrongVersion = await createMockPeerLayout({ piVersion: unsupported })
      expect(() => resolveHostPiAiManifest(pathToFileURL(wrongVersion.peerManifest).href))
        .toThrow('COPILOT_HOST_PI_AI_VERSION_MISMATCH')
    }

    const wrongName = await createMockPeerLayout({ piName: '@earendil-works/other' })
    expect(() => resolveHostPiAiManifest(pathToFileURL(wrongName.peerManifest).href))
      .toThrow('COPILOT_HOST_PI_AI_VERSION_MISMATCH')
  })

  it('rejects traversal, competing wildcards, ambiguous conditions, and symlink escapes', async () => {
    const fixture = await createMockPeerLayout()
    expect(() => resolveHostPiAiSubpathUrl(
      fixture.piManifest,
      { './providers/*': { import: '../../outside/*.js' } },
      './providers/all',
    )).toThrow('COPILOT_HOST_PI_AI_EXPORT_INVALID')

    expect(() => resolveHostPiAiSubpathUrl(
      fixture.piManifest,
      {
        './providers/*': { import: './dist/providers/*.js' },
        './providers/a*': { import: './dist/providers/a*.js' },
      },
      './providers/all',
    )).toThrow('COPILOT_HOST_PI_AI_EXPORT_INVALID')

    expect(() => resolveHostPiAiSubpathUrl(
      fixture.piManifest,
      { '.': { import: './dist/index.js', node: './dist/other.js' } },
      '.',
    )).toThrow('COPILOT_HOST_PI_AI_EXPORT_INVALID')

    expect(() => resolveHostPiAiSubpathUrl(
      fixture.piManifest,
      { '.': { import: './dist/index.js', default: './dist/other.js' } },
      '.',
    )).toThrow('COPILOT_HOST_PI_AI_EXPORT_INVALID')

    const outsideDir = join(fixture.root, 'outside-dir')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(join(outsideDir, 'index.js'), 'export const escaped = true\n')
    const linkDir = join(fixture.piDir, 'dist', 'escaped')
    await symlink(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => resolveHostPiAiSubpathUrl(
      fixture.piManifest,
      { '.': { import: './dist/escaped/index.js' } },
      '.',
    )).toThrow('COPILOT_HOST_PI_AI_EXPORT_ESCAPE')
  })

  it('rejects a host pi-ai package missing required exported symbols', async () => {
    const fixture = await createMockPeerLayout({ missingSymbol: true })
    const resolved = resolveHostPiAiManifest(pathToFileURL(fixture.peerManifest).href)
    await expect(loadHostPiAiFromManifest(resolved.manifestPath, resolved.manifest))
      .rejects.toThrow('COPILOT_HOST_PI_AI_SYMBOL_MISSING')
  })
})
