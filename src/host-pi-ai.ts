import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire, findPackageJSON } from 'node:module'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type * as PiAiRoot from '@earendil-works/pi-ai'
import type * as PiAiCopilot from '@earendil-works/pi-ai/providers/github-copilot'
import type * as PiAiAll from '@earendil-works/pi-ai/providers/all'
import type * as PiAiHeaders from '@earendil-works/pi-ai/api/github-copilot-headers'
import type * as PiAiEstimate from '@earendil-works/pi-ai/utils/estimate'

export const HOST_PI_AI_PACKAGE = '@earendil-works/pi-ai'
export const HOST_PI_AI_VERSION = '1.8.0'
export const HOST_PI_AI_PEER = '@deepseek-ai/dsh-llm-pi-ai'

export const HOST_PI_AI_SUBPATHS = Object.freeze([
  '.',
  './providers/github-copilot',
  './providers/all',
  './api/github-copilot-headers',
  './utils/estimate',
] as const)

export type HostPiAiSubpath = typeof HOST_PI_AI_SUBPATHS[number]

export interface HostPiAiManifest {
  readonly manifestPath: string
  readonly manifest: Readonly<Record<string, unknown>>
}

export interface HostPiAiModules {
  readonly manifestPath: string | undefined
  readonly root: Pick<
    typeof PiAiRoot,
    'createModels' | 'defaultProviderAuthContext' | 'getSupportedThinkingLevels' | 'hasApi' | 'lazyStream'
  >
  readonly copilot: Pick<typeof PiAiCopilot, 'githubCopilotProvider'>
  readonly all: Pick<typeof PiAiAll, 'builtinProviders' | 'getBuiltinModels'>
  readonly headers: Pick<typeof PiAiHeaders, 'buildCopilotDynamicHeaders' | 'hasCopilotVisionInput'>
  readonly estimate: Pick<typeof PiAiEstimate, 'estimateContextTokens' | 'estimateMessageTokens'>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function insideDirectory(parent: string, target: string): boolean {
  const suffix = relative(parent, target)
  return suffix === '' || suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix)
}

export function normalizeManifestPath(manifestPath: string): string {
  const absolute = resolve(manifestPath)
  try { return realpathSync(absolute) }
  catch { return absolute }
}

export function sameManifestPath(left: string, right: string): boolean {
  const a = normalizeManifestPath(left)
  const b = normalizeManifestPath(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function readJsonFile(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch (cause) { throw new Error(`COPILOT_HOST_PI_AI_MANIFEST_UNREADABLE: ${path}`, { cause }) }
}

function extractExportTarget(descriptor: unknown): string | undefined {
  if (typeof descriptor === 'string') return descriptor
  if (!isRecord(descriptor)) return undefined
  const keys = Object.keys(descriptor)
  if (!keys.every(key => key === 'types' || key === 'import' || key === 'default')) return undefined
  const hasImport = typeof descriptor.import === 'string'
  const hasDefault = typeof descriptor.default === 'string'
  if (descriptor.import !== undefined && !hasImport) return undefined
  if (descriptor.default !== undefined && !hasDefault) return undefined
  if (hasImport && hasDefault && descriptor.import !== descriptor.default) return undefined
  return hasImport ? descriptor.import as string : hasDefault ? descriptor.default as string : undefined
}

/**
 * Resolve one required subpath strictly through the host pi-ai package's
 * declared `exports` map, rejecting traversal, ambiguous conditions, competing
 * wildcards, and paths escaping the package directory.
 */
export function resolveHostPiAiSubpathUrl(
  manifestPath: string,
  exportsField: unknown,
  subpath: HostPiAiSubpath,
): string {
  if (!isRecord(exportsField)) {
    throw new Error(`COPILOT_HOST_PI_AI_EXPORT_INVALID: ${subpath}`)
  }
  const exact = Object.hasOwn(exportsField, subpath) ? exportsField[subpath] : undefined
  let descriptor: unknown = exact
  let wildcardStem: string | undefined
  if (descriptor === undefined && subpath !== '.') {
    const matches: { readonly descriptor: unknown; readonly stem: string }[] = []
    for (const [pattern, value] of Object.entries(exportsField)) {
      if (!pattern.includes('*')) continue
      const parts = pattern.split('*')
      if (parts.length !== 2) continue
      const [prefix = '', suffix = ''] = parts
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix)
        && prefix.length + suffix.length <= subpath.length) {
        matches.push({ descriptor: value, stem: subpath.slice(prefix.length, subpath.length - suffix.length) })
      }
    }
    if (matches.length !== 1) {
      throw new Error(`COPILOT_HOST_PI_AI_EXPORT_INVALID: ${subpath}`)
    }
    const matched = matches[0]!
    if (matched.stem.length === 0 || !/^[A-Za-z0-9._/-]+$/u.test(matched.stem)
      || matched.stem.split('/').some(part => part === '' || part === '.' || part === '..')) {
      throw new Error(`COPILOT_HOST_PI_AI_EXPORT_INVALID: ${subpath}`)
    }
    descriptor = matched.descriptor
    wildcardStem = matched.stem
  }
  const target = extractExportTarget(descriptor)
  if (target === undefined || !/^\.\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._*-]+\.m?js$/u.test(target)
    || target.split('/').slice(1).some(part => part === '.' || part === '..')) {
    throw new Error(`COPILOT_HOST_PI_AI_EXPORT_INVALID: ${subpath}`)
  }
  const starCount = [...target].filter(character => character === '*').length
  if (starCount !== (wildcardStem === undefined ? 0 : 1)) {
    throw new Error(`COPILOT_HOST_PI_AI_EXPORT_INVALID: ${subpath}`)
  }
  const resolvedRelative = wildcardStem === undefined ? target : target.replace('*', wildcardStem)
  const normalizedManifest = normalizeManifestPath(manifestPath)
  const packageRoot = dirname(normalizedManifest)
  const base = new URL('.', pathToFileURL(normalizedManifest))
  const url = new URL(resolvedRelative, base)
  if (!url.href.startsWith(base.href)) {
    throw new Error(`COPILOT_HOST_PI_AI_EXPORT_ESCAPE: ${subpath}`)
  }
  const candidatePath = fileURLToPath(url)
  if (!insideDirectory(packageRoot, candidatePath)) {
    throw new Error(`COPILOT_HOST_PI_AI_EXPORT_ESCAPE: ${subpath}`)
  }
  const realCandidate = normalizeManifestPath(candidatePath)
  if (!insideDirectory(packageRoot, realCandidate)) {
    throw new Error(`COPILOT_HOST_PI_AI_EXPORT_ESCAPE: ${subpath}`)
  }
  return pathToFileURL(realCandidate).href
}

function findPiAiFromPeerManifest(peerManifestUrl: string): string | undefined {
  let realPeerManifest: string | undefined
  try { realPeerManifest = normalizeManifestPath(fileURLToPath(peerManifestUrl)) }
  catch { realPeerManifest = undefined }
  if (realPeerManifest !== undefined) {
    try {
      const fromPhysical = findPackageJSON(HOST_PI_AI_PACKAGE, pathToFileURL(realPeerManifest).href)
      if (fromPhysical !== undefined) return fromPhysical
    } catch { /* fall through to createRequire lookup */ }
    try {
      const searchPaths = createRequire(realPeerManifest).resolve.paths(HOST_PI_AI_PACKAGE) ?? []
      for (const searchPath of searchPaths) {
        const candidate = join(searchPath, HOST_PI_AI_PACKAGE, 'package.json')
        if (existsSync(candidate)) return candidate
      }
    } catch { /* fall through to direct peer URL resolution */ }
  }
  try {
    return findPackageJSON(HOST_PI_AI_PACKAGE, peerManifestUrl)
  } catch {
    return undefined
  }
}

function resolvePeerManifestUrl(): string {
  // Prefer Node's ESM import.meta.resolve so DSH's profile-resolution ESM hook
  // routes @deepseek-ai/dsh-llm-pi-ai into app.asar/dsh/node_modules. Under
  // Vitest SSR where import.meta.resolve is absent, createRequire().resolve
  // also honors DSH's CJS Module._resolveFilename hook.
  if (typeof import.meta.resolve === 'function') {
    try { return import.meta.resolve('@deepseek-ai/dsh-llm-pi-ai/package.json') }
    catch (cause) { throw new Error(`COPILOT_HOST_PI_AI_PEER_UNAVAILABLE: ${HOST_PI_AI_PEER}`, { cause }) }
  }
  try {
    return pathToFileURL(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-llm-pi-ai/package.json')).href
  } catch (cause) {
    throw new Error(`COPILOT_HOST_PI_AI_PEER_UNAVAILABLE: ${HOST_PI_AI_PEER}`, { cause })
  }
}

/**
 * Resolve and validate the host `@earendil-works/pi-ai@1.8.0` manifest owned by
 * the `@deepseek-ai/dsh-llm-pi-ai` peer.
 */
export function resolveHostPiAiManifest(peerManifestUrl?: string): HostPiAiManifest {
  const adapterManifestUrl = peerManifestUrl ?? resolvePeerManifestUrl()
  const piManifestPath = findPiAiFromPeerManifest(adapterManifestUrl)
  if (piManifestPath === undefined) {
    throw new Error(`COPILOT_HOST_PI_AI_UNAVAILABLE: ${HOST_PI_AI_PACKAGE}`)
  }
  const normalizedPath = normalizeManifestPath(piManifestPath)
  const manifest = readJsonFile(normalizedPath)
  if (!isRecord(manifest) || manifest.name !== HOST_PI_AI_PACKAGE || manifest.version !== HOST_PI_AI_VERSION) {
    const foundVersion = isRecord(manifest) && typeof manifest.version === 'string' ? manifest.version : 'unknown'
    throw new Error(`COPILOT_HOST_PI_AI_VERSION_MISMATCH: expected ${HOST_PI_AI_PACKAGE}@${HOST_PI_AI_VERSION}, found ${foundVersion}`)
  }
  return { manifestPath: normalizedPath, manifest }
}

function requireFunction<T>(module: unknown, name: string, subpath: HostPiAiSubpath): T {
  if (!isRecord(module) || typeof module[name] !== 'function') {
    throw new Error(`COPILOT_HOST_PI_AI_SYMBOL_MISSING: ${subpath}#${name}`)
  }
  return module[name] as T
}

/** Load and verify all five required subpaths from a validated host pi-ai manifest. */
export async function loadHostPiAiFromManifest(manifestPath: string, manifest: Readonly<Record<string, unknown>>): Promise<HostPiAiModules> {
  if (manifest.name !== HOST_PI_AI_PACKAGE || manifest.version !== HOST_PI_AI_VERSION) {
    throw new Error(`COPILOT_HOST_PI_AI_VERSION_MISMATCH: expected ${HOST_PI_AI_PACKAGE}@${HOST_PI_AI_VERSION}`)
  }
  const urls = Object.fromEntries(
    HOST_PI_AI_SUBPATHS.map(subpath => [subpath, resolveHostPiAiSubpathUrl(manifestPath, manifest.exports, subpath)]),
  ) as Record<HostPiAiSubpath, string>
  const [rootMod, copilotMod, allMod, headersMod, estimateMod] = await Promise.all([
    import(/* @vite-ignore */ urls['.']) as Promise<unknown>,
    import(/* @vite-ignore */ urls['./providers/github-copilot']) as Promise<unknown>,
    import(/* @vite-ignore */ urls['./providers/all']) as Promise<unknown>,
    import(/* @vite-ignore */ urls['./api/github-copilot-headers']) as Promise<unknown>,
    import(/* @vite-ignore */ urls['./utils/estimate']) as Promise<unknown>,
  ])
  return {
    manifestPath: normalizeManifestPath(manifestPath),
    root: {
      createModels: requireFunction(rootMod, 'createModels', '.'),
      defaultProviderAuthContext: requireFunction(rootMod, 'defaultProviderAuthContext', '.'),
      getSupportedThinkingLevels: requireFunction(rootMod, 'getSupportedThinkingLevels', '.'),
      hasApi: requireFunction(rootMod, 'hasApi', '.'),
      lazyStream: requireFunction(rootMod, 'lazyStream', '.'),
    },
    copilot: {
      githubCopilotProvider: requireFunction(copilotMod, 'githubCopilotProvider', './providers/github-copilot'),
    },
    all: {
      builtinProviders: requireFunction(allMod, 'builtinProviders', './providers/all'),
      getBuiltinModels: requireFunction(allMod, 'getBuiltinModels', './providers/all'),
    },
    headers: {
      buildCopilotDynamicHeaders: requireFunction(headersMod, 'buildCopilotDynamicHeaders', './api/github-copilot-headers'),
      hasCopilotVisionInput: requireFunction(headersMod, 'hasCopilotVisionInput', './api/github-copilot-headers'),
    },
    estimate: {
      estimateContextTokens: requireFunction(estimateMod, 'estimateContextTokens', './utils/estimate'),
      estimateMessageTokens: requireFunction(estimateMod, 'estimateMessageTokens', './utils/estimate'),
    },
  }
}

export async function loadHostPiAi(peerManifestUrl?: string): Promise<HostPiAiModules> {
  const { manifestPath, manifest } = resolveHostPiAiManifest(peerManifestUrl)
  return loadHostPiAiFromManifest(manifestPath, manifest)
}

function resolveVitestManifestPath(): string | undefined {
  const taggedManifest = process.env.DSH_TAGGED_CORE_MANIFEST
  if (typeof taggedManifest === 'string' && taggedManifest.length > 0) {
    try {
      const parsed = readJsonFile(taggedManifest)
      if (isRecord(parsed) && Array.isArray(parsed.packages)) {
        const adapter = parsed.packages.find(
          (item): item is Record<string, unknown> => isRecord(item) && item.name === HOST_PI_AI_PEER && typeof item.manifestPath === 'string',
        )
        if (adapter !== undefined) {
          return resolveHostPiAiManifest(pathToFileURL(adapter.manifestPath as string).href).manifestPath
        }
      }
    } catch { /* fall through to default resolution */ }
  }
  try {
    return resolveHostPiAiManifest().manifestPath
  } catch {
    try {
      const localManifest = findPackageJSON(HOST_PI_AI_PACKAGE, import.meta.url)
      return localManifest === undefined ? undefined : normalizeManifestPath(localManifest)
    } catch {
      return undefined
    }
  }
}

async function initializeHostPiAi(): Promise<HostPiAiModules> {
  if (process.env.VITEST === 'true') {
    // Vitest runs against TypeScript sources where vi.mock() and side-effect API
    // registrations target Vite's module graph for '@earendil-works/pi-ai'.
    // tsdown defines process.env.VITEST as undefined so this branch is stripped
    // completely from built lib/*.js artifacts.
    const [rootMod, copilotMod, allMod, headersMod, estimateMod] = await Promise.all([
      import('@earendil-works/pi-ai'),
      import('@earendil-works/pi-ai/providers/github-copilot'),
      import('@earendil-works/pi-ai/providers/all'),
      import('@earendil-works/pi-ai/api/github-copilot-headers'),
      import('@earendil-works/pi-ai/utils/estimate'),
    ])
    return {
      manifestPath: resolveVitestManifestPath(),
      root: {
        createModels: rootMod.createModels,
        defaultProviderAuthContext: rootMod.defaultProviderAuthContext,
        getSupportedThinkingLevels: rootMod.getSupportedThinkingLevels,
        hasApi: rootMod.hasApi,
        lazyStream: rootMod.lazyStream,
      },
      copilot: { githubCopilotProvider: copilotMod.githubCopilotProvider },
      all: { builtinProviders: allMod.builtinProviders, getBuiltinModels: allMod.getBuiltinModels },
      headers: {
        buildCopilotDynamicHeaders: headersMod.buildCopilotDynamicHeaders,
        hasCopilotVisionInput: headersMod.hasCopilotVisionInput,
      },
      estimate: {
        estimateContextTokens: estimateMod.estimateContextTokens,
        estimateMessageTokens: estimateMod.estimateMessageTokens,
      },
    }
  }
  return loadHostPiAi()
}

const loaded = await initializeHostPiAi()

export function getHostPiAiManifestPath(): string | undefined {
  if (process.env.VITEST === 'true') {
    return resolveVitestManifestPath()
  }
  return loaded.manifestPath
}

export const {
  createModels,
  defaultProviderAuthContext,
  getSupportedThinkingLevels,
  hasApi,
  lazyStream,
} = loaded.root
export const { githubCopilotProvider } = loaded.copilot
export const { builtinProviders, getBuiltinModels } = loaded.all
export const { buildCopilotDynamicHeaders, hasCopilotVisionInput } = loaded.headers
export const { estimateContextTokens, estimateMessageTokens } = loaded.estimate
