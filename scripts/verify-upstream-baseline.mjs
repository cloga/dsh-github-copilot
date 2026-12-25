import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(await readFile(resolve(root, 'deployment-baseline.json'), 'utf8'))
const [argument] = process.argv.slice(2).filter(value => value !== '--')
const input = argument ?? process.env.DSH_UPSTREAM_ROOT
if (input === undefined || input.length === 0) {
  throw new Error('usage: node scripts/verify-upstream-baseline.mjs <deepseek-harness checkout>')
}
const upstream = resolve(input)

const commit = execFileSync('git', ['-C', upstream, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const baseline = manifest.supportedBaselines.dsh.baselines.find(entry => entry.commit === commit)
if (baseline === undefined) {
  const expected = manifest.supportedBaselines.dsh.baselines.map(entry => entry.commit).join(' or ')
  throw new Error(`expected DSH ${expected}, received ${commit}`)
}

async function assertMarkers(path, markers) {
  const source = await readFile(resolve(upstream, path), 'utf8')
  for (const marker of markers) {
    if (!source.includes(marker)) {
      throw new Error(`DSH ${baseline.release} marker "${marker}" is missing from ${path}`)
    }
  }
}

await assertMarkers('packages/client/ui-settings-models/src/client/index.ts', [
  'settings.section',
])
if (baseline.modelsUi === 'provider-card') {
  await assertMarkers('packages/client/ui-settings-models/src/client/slot-contract.ts', [
    'settings.models.provider-card',
    'settings.models.footer',
  ])
  await assertMarkers('packages/client/ui-chat/src/client/contract/slots.ts', [
    "'conversation.chat.node'", "keyProps: { [Kind in ChatNodeKind]",
  ])
  await assertMarkers('packages/client/ui-chat/src/client/chat/register-node-renderers.ts', [
    "key: 'assistant-step',", 'AssistantNodeView',
  ])
  await assertMarkers('packages/client/ui-conversation/src/client/contract/conversation.ts', [
    'buildLocationData', 'ConversationLocationDataSource', 'ConversationStepDataMap',
  ])
} else {
  await assertMarkers('packages/client/ui-settings-models/src/client/ModelsSection.tsx', [
    'ProviderEditor',
  ])
}
if (baseline.release === '0.2.1-alpha.5') {
  await assertMarkers('packages/client/ui-model-selection/src/client/slots.ts', [
    "'conversation.input.model.label'", "kind: 'single'", "scope: 'session'",
    "placement: 'trigger' | 'menu' | 'option'", 'inline: true',
  ])
  await assertMarkers('packages/core/tools/src/ptc.ts', [
    'code: { type:', 'the BODY of an async function',
    "runtime.programFormat === 'function-body'", 'Programs are never replayed automatically.',
  ])
  await assertMarkers('packages/core/tools/src/ts-types.ts', [
    "programFormat: 'function-body' | 'repl'", 'Only what you print or return is program output.',
  ])
  await assertMarkers('packages/client/ui-chat/src/client/chat/AssistantMarkdown.tsx', [
    "if (block.text.trim() === '') break",
  ])
}
if (['0.2.1-rc.3', '0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)) {
  await assertMarkers('packages/web/web/src/index.ts', [
    'searchProvider: Volatile<string | undefined>',
    'fetchProvider: Volatile<string | undefined>',
    'this.config.searchProvider.get()',
    'this.config.fetchProvider.get()',
  ])
  await assertMarkers('vendor/cosmokit/src/volatile.ts', [
    'export interface Volatile<T>',
    'get(): VolatileSnapshot<T>',
  ])
}
if (['0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)) {
  await assertMarkers('packages/llm/llm-pi-ai/src/config.ts', [
    'export const DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM = 10',
    'source.imageOffloadCountQuantum ?? Math.min(DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM, maxRequestImages)',
  ])
}
if (['0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)) {
  await assertMarkers('packages/web/web/src/types.ts', ['readonly llmProvider?: string'])
  await assertMarkers('packages/web/web/src/index.ts', [
    'this.selectSearchProvider(request.llmProvider)', "'deepseek-official'",
    "'deepseek-search-api'", 'preferredId',
  ])
  await assertMarkers('packages/web/tool-web/src/search.ts', [
    ['0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)
      ? 'exec.agent.session.requestContext()?.provider'
      : 'exec.agent?.session.requestContext()?.provider',
    '...route',
  ])
}
if (['0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)) {
  await assertMarkers('packages/core/tool-registry-native/src/index.ts', [
    'export { NativeToolRegistry }',
    ...(['0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)
      ? ['const root = new NativeToolRegistry()', 'ctx.tools.setRoot(root)', 'allow?: string[] | undefined']
      : ['ctx.tools.setRoot(new NativeToolRegistry())']),
  ])
  await assertMarkers('packages/core/tool-registry-ptc/src/index.ts', [
    'export class PtcToolRegistry',
    'renderToolsSdk',
  ])
}
if (baseline.providerHeaders === 'fetch-validated-discovery') {
  await assertMarkers('packages/llm/llm-pi-ai/src/config.ts', [
    'assertValidHeaders',
    'new Headers([[name, value]])',
  ])
  await assertMarkers('packages/llm/llm-pi-ai/src/discovery.ts', [
    'StoredModelDiscoveryProfile',
    'stored?.headers',
  ])
}
if (baseline.perModelApi === 'model-entry') {
  await assertMarkers('packages/llm/llm-pi-ai/src/config.ts', [
    'api: z.union(supportedProtocols())',
  ])
  await assertMarkers('packages/llm/llm-pi-ai/src/catalog.ts', [
    'entry.api ?? request.api ?? base?.api ?? routeApi',
  ])
}
if (baseline.fileContentHelper === 'contentHasFile') {
  const contentMarkers = ['export function contentHasFile', "block.type === 'file'"]
  if (!baseline.release.startsWith('0.2.0-') && !['0.2.1-alpha.5', '0.2.1-rc.3', '0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)) {
    contentMarkers.push("block.type === 'tool-result' && contentHasFile(block.content)")
  }
  await assertMarkers('packages/llm/llm/src/content.ts', contentMarkers)
  await assertMarkers('packages/llm/llm/src/index.ts', [
    'contentHasFile, contentHasImage',
  ])
}
if (baseline.strictModeCompat === 'route-switch') {
  await assertMarkers('packages/llm/llm-pi-ai/src/config.ts', [
    'supportsStrictMode: z.boolean()',
  ])
  await assertMarkers('packages/llm/llm-pi-ai/src/catalog.ts', [
    'configuredCompatEntries(route)',
    'gate?.[field] !== \'offer\'',
  ])
}
await assertMarkers('packages/core/agent/src/model-selection.ts',
  ['0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)
    ? ["'agent/pre-step'", 'const decision = await next()', 'modelSwitchNotice(previous, modelSelection)']
    : ['const assembled = await next()', 'provider: selected.provider', 'model: selected.model'])
await assertMarkers('packages/llm/llm-pi-ai/src/login.ts', [
  'registerPiAiFlows',
  'recordKeyFor(providerId)',
])
await assertMarkers('packages/llm/llm-pi-ai/src/auth.ts', [
  'credentialStoreFrom',
  'modifyRecord',
])
await assertMarkers('packages/llm/llm-pi-ai/src/catalog.ts', [
  'catalogProviderIds',
  'request.api ?? base?.api ?? routeApi',
])
await assertMarkers('packages/settings/settings/src/index.ts', [
  "op: 'unset'",
  'redactSecrets',
  'expectedRevision',
  'describe(',
])
await assertMarkers('packages/credentials/credentials/src/types.ts', [
  'credentials/record-updated',
])
await assertMarkers('packages/bundle/base/cordis.patch.yml', [
  'llm-pi-ai',
])

if (['0.1.5-alpha.1', '0.1.5-alpha.2', '0.1.5-rc.1', '0.1.5-rc.2', '0.1.6-alpha.1', '0.1.6-alpha.2', '0.2.0-rc.1', '0.2.0-rc.2', '0.2.1-alpha.5', '0.2.1-rc.3', '0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)) {
  for (const path of ['package.json', 'packages/core/session/package.json', 'packages/llm/llm-pi-ai/package.json']) {
    const metadata = JSON.parse(await readFile(resolve(upstream, path), 'utf8'))
    if (metadata.version !== baseline.release) throw new Error(`DSH target package version differs in ${path}`)
  }
  await assertMarkers(
    ['0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)
      ? 'packages/core/session/src/session.ts'
      : 'packages/core/session/src/index.ts',
    ['requestHeader(): EpochHeader | undefined'],
  )
  const sessionFormatVersion = baseline.sessionFormatVersion ?? 3
  await assertMarkers('packages/core/session/src/types.ts', [`SESSION_FORMAT_VERSION = ${sessionFormatVersion}`])
  await assertMarkers('packages/core/agent/src/index.ts', ['currentInitiator(): Agent | undefined'])
  if (['0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)) {
    await assertMarkers('packages/session/session-projection/src/index.ts', [
      'stateOf(session: Session, key: string): unknown',
      'readerFor(session: Session): () => S',
    ])
    await assertMarkers('packages/core/agent/src/model-selection.ts', [
      'pending: selectionSchema',
      "event.type === 'model/selection'",
      "event.type !== 'request/header'",
    ])
  } else {
    await assertMarkers('packages/session/session-projection/src/index.ts', ['stateOf<K extends keyof SessionProjectionStateMap>'])
    await assertMarkers('packages/api/session-controller/src/model-selection-projection.ts', [
      'pending: modelSelectionSchema.nullable()',
      "event.type === 'model/selection'",
      "event.type !== 'request/header'",
    ])
  }
}

if (['0.1.5-alpha.2', '0.1.5-rc.1', '0.1.5-rc.2', '0.1.6-alpha.1', '0.1.6-alpha.2'].includes(baseline.release)) {
  await assertMarkers('packages/llm/llm-pi-ai/src/config.ts', ['modelErrors: ReadonlyMap<string, string>', 'piProvider?: Provider', 'catalogError?: string'])
  await assertMarkers('packages/llm/llm-pi-ai/src/adapter.ts', ['profile.modelErrors.get(model)', "throw new LlmError(failure, 'INVALID_CONFIG')"])
}

if (baseline.release === '0.1.6-alpha.1') {
  await assertMarkers('packages/core/agent/src/index.ts', [
    'async announce(agent: Agent, source: SessionStartSource, signal?: AbortSignal): Promise<void>',
    "await this.ctx.serial(entry.carrier, 'agent/created'",
  ])
  await assertMarkers('packages/core/agent/src/runtime-types.ts', [
    "'agent/created'(this: Scoped<Agent>",
    '@mode serial',
  ])
  await assertMarkers('packages/core/session/src/index.ts', [
    '@deprecated Existing logic may remain unmigrated for now, but new calls are prohibited.',
    'registerMessageProjection(projection: SessionMessageProjection)',
  ])
  await assertMarkers('packages/mcp/mcp-client/src/connection.ts', [
    "versionNegotiation: { mode: 'auto' }",
    'generation.listResources(',
    'request.cursor === undefined ? undefined : { cursor: request.cursor }',
  ])
  await assertMarkers('packages/mcp/mcp-client/package.json', [
    '"@modelcontextprotocol/client": "2.0.0"',
  ])
  await assertMarkers('packages/mcp/mcp-client/src/tools.ts', [
    "client.listTools(undefined, { cacheMode: 'refresh' })",
  ])
  await assertMarkers('packages/mcp/mcp-resources/src/index.ts', [
    "method: 'resources/list' | 'resources/templates/list'; cursor?: string",
  ])
  await assertMarkers('packages/ptc-runtime/ptc-runtime/package.json', [
    '"name": "@deepseek-ai/dsh-ptc-runtime"',
  ])
  await assertMarkers('packages/workflow/workflow-ptc/package.json', [
    '"name": "@deepseek-ai/dsh-workflow-ptc"',
  ])
  await assertMarkers('packages/ptc-runtime/ptc-runtime-node/src/process.ts', [
    'processState.env = Object.create(null) as NodeJS.ProcessEnv',
  ])
  await assertMarkers('packages/sandbox/sandbox/src/index.ts', [
    'abstract confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv>',
  ])
  await assertMarkers('packages/shell/shell/src/index.ts', [
    'abstract start(spec: ShellExecSpec): Promise<ShellProcess>',
  ])
  await assertMarkers('packages/boot/app-boot/src/index.ts', [
    'Inactive entries from the global required list reject startup.',
    'inactive entries produce one warning and leave successful siblings running.',
  ])
  await assertMarkers('packages/boot/app-boot/src/watch-config.ts', [
    'while (state.dirty)',
    "ctx.logger.warn('config reload at %C failed'",
  ])
  await assertMarkers('packages/attachment/attachment-local/src/index.ts', [
    "this.cacheRoot = dshCachePath({ dshHome }, 'attachments')",
    'this.root = join(dshHome, \'attachments\', \'v1\')',
  ])
  await assertMarkers('packages/compaction/compaction-image-offload/src/index.ts', [
    "failure.code !== IMAGE_OFFLOAD_REQUIRED_CODE || failure.offloadImages === undefined",
    "return Promise.resolve<RequestErrorAction>({ kind: 'retry' })",
  ])
  await assertMarkers('packages/compaction/compaction-image-offload/src/projection.ts', [
    "SessionMessageProjection<'image/offload'>",
    "type: 'image/offload'",
  ])
  await assertMarkers('packages/experimental/tool-agent-team/src/index.ts', [
    "name: 'spawn_teammate'",
    "name: 'team_task_list'",
    'nextCursor: cursor + limit',
  ])
  await assertMarkers('packages/experimental/agent-team-profile/cordis.patch.yml', [
    '- id: tool-subagent-fork',
    'disabled: true',
    'maxMembers: 8',
  ])
}

if (baseline.release === '0.1.6-alpha.2' || baseline.release.startsWith('0.2.0-')
  || ['0.2.1-alpha.5', '0.2.1-rc.3', '0.2.2-rc.3', '0.2.2-rc.5', '0.2.3-alpha.4', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)) {
  await assertMarkers('packages/typert/protocol/src/types.ts', ['readonly create: () => TypertSchema'])
  await assertMarkers('packages/typert/registry/src/service.ts', ["typeof codec.create !== 'function'", 'strict codec has no create() factory'])
  await assertMarkers('packages/subagent/subagent/src/descriptor.ts', ['SUBAGENT_DESCRIPTOR_VERSION = 3', 'readonly label: string', 'if (version !== SUBAGENT_DESCRIPTOR_VERSION) return undefined'])
  await assertMarkers('packages/subagent/subagent/src/index.ts', ['snapshotSubagentDescriptor,', 'foldSubagentDescriptor,'])
  if (['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.5'].includes(baseline.release)) {
    await assertMarkers('packages/core/session-data/src/state.ts', ['restoreFromCheckpoint(', 'row.ver !== entry.def.stateVersion', 'stateSchema.parse(row.val)'])
  } else {
    await assertMarkers('packages/session/session-projection/src/index.ts', ['restoreFloor(checkpoint:', 'row.ver !== def.stateVersion', 'def.stateSchema.parse(row.val)'])
  }
  await assertMarkers('packages/client/ui-settings-models/src/client/slot-contract.ts', ["scope: 'root'", 'ModelsFooterOwnerProps'])
  await assertMarkers('packages/web/web/src/index.ts', ['registerSearchProvider(', 'searchProvider', 'WEB_PROVIDER_CONFIGURED_MISSING'])
}
console.log(`Verified DSH ${baseline.release} public seams at ${commit}.`)
