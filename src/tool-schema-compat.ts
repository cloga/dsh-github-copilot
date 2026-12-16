import type { GenerateOptions, ToolSchema } from '@deepseek-ai/dsh-llm'

import { GITHUB_COPILOT_PREVIEW_PROVIDER_ID } from './copilot-identity.ts'
const ESCALATION_FIELDS = new Set(['sandbox_permissions', 'justification'])
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas', 'dependencies'])
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])
const SCHEMA_VALUES = new Set([
  'additionalProperties', 'additionalItems', 'unevaluatedProperties', 'unevaluatedItems',
  'items', 'contains', 'propertyNames', 'not', 'if', 'then', 'else', 'contentSchema',
])

type SchemaKind = 'schema' | 'map' | 'list'
interface SchemaNode {
  value: object
  kind: SchemaKind
  parents: SchemaNode[]
  children: [string, SchemaNode][]
}

function childKind(kind: SchemaKind, key: string, value: unknown): SchemaKind | undefined {
  if (kind !== 'schema') return 'schema'
  if (SCHEMA_MAPS.has(key)) return 'map'
  if (SCHEMA_LISTS.has(key) || (key === 'items' && Array.isArray(value))) return 'list'
  if (SCHEMA_VALUES.has(key)) return 'schema'
}

function withoutUnsupportedKeywords(parameters: ToolSchema['parameters']): ToolSchema['parameters'] {
  const seen = {
    schema: new WeakMap<object, SchemaNode>(),
    map: new WeakMap<object, SchemaNode>(),
    list: new WeakMap<object, SchemaNode>(),
  }
  const nodes: SchemaNode[] = []
  function visit(value: object, kind: SchemaKind): SchemaNode {
    const known = seen[kind].get(value)
    if (known !== undefined) return known
    const node: SchemaNode = { value, kind, parents: [], children: [] }
    seen[kind].set(value, node)
    nodes.push(node)
    return node
  }

  const root = visit(parameters, 'schema')
  const changed = new Set<SchemaNode>()
  for (const node of nodes) {
    if (node.kind === 'schema' && Object.hasOwn(node.value, 'uniqueItems')) changed.add(node)
    for (const [key, value] of Object.entries(node.value)) {
      const kind = childKind(node.kind, key, value)
      if (kind === undefined || typeof value !== 'object' || value === null
        || Array.isArray(value) !== (kind === 'list')) continue
      const child = visit(value, kind)
      node.children.push([key, child])
      child.parents.push(node)
    }
  }

  // Follow parent links first so shared schemas and cycles are copied only where needed.
  for (const node of changed) {
    for (const parent of node.parents) changed.add(parent)
  }
  if (!changed.has(root)) return parameters
  const cleaned = { ...parameters }
  const copies = new Map<SchemaNode, object>([[root, cleaned]])
  for (const node of changed) {
    if (node !== root) copies.set(node, Array.isArray(node.value) ? node.value.slice() : { ...node.value })
  }
  for (const [node, copy] of copies) {
    if (node.kind === 'schema') Reflect.deleteProperty(copy, 'uniqueItems')
    for (const [key, child] of node.children) {
      const replacement = copies.get(child)
      if (replacement !== undefined) Object.defineProperty(copy, key, { value: replacement })
    }
  }
  return cleaned
}

function objectProperties(tool: ToolSchema): Record<string, unknown> | undefined {
  const properties = tool.parameters.properties
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) return undefined
  return properties as Record<string, unknown>
}

function withoutEscalationFields(tool: ToolSchema): ToolSchema {
  const properties = objectProperties(tool)
  if (properties === undefined) return tool
  const entries = Object.entries(properties)
  if (!entries.some(([name]) => ESCALATION_FIELDS.has(name))) return tool
  const filteredProperties = Object.fromEntries(entries.filter(([name]) => !ESCALATION_FIELDS.has(name)))
  const required = Array.isArray(tool.parameters.required)
    ? tool.parameters.required.filter(name => typeof name !== 'string' || !ESCALATION_FIELDS.has(name))
    : undefined
  return {
    ...tool,
    parameters: {
      ...tool.parameters,
      properties: filteredProperties,
      ...required === undefined ? {} : { required },
    },
  }
}

function makeCopilotCompatible(tool: ToolSchema): ToolSchema {
  const filtered = withoutEscalationFields(tool)
  const parameters = withoutUnsupportedKeywords(filtered.parameters)
  return parameters === filtered.parameters ? filtered : { ...filtered, parameters }
}

function mapChanged<T>(values: T[], transform: (value: T) => T): T[]
function mapChanged<T>(values: readonly T[], transform: (value: T) => T): readonly T[]
function mapChanged<T>(values: readonly T[], transform: (value: T) => T): readonly T[] {
  let changed: T[] | undefined
  values.forEach((value, index) => {
    const result = transform(value)
    if (changed === undefined && result !== value) changed = values.slice()
    if (changed !== undefined) changed[index] = result
  })
  return changed ?? values
}

/**
 * Adapt only the managed route's provider-facing declarations. Core retains its
 * frozen request, conditional-tool selection, execution and recorded history.
 */
export function filterCopilotToolRequest(options: GenerateOptions): GenerateOptions {
  if (options.provider !== GITHUB_COPILOT_PREVIEW_PROVIDER_ID) return options
  const tools = options.tools === undefined ? undefined : mapChanged(options.tools, makeCopilotCompatible)
  const originalHistory = options.toolHistory
  let toolHistory = originalHistory
  if (originalHistory !== undefined) {
    const historyTools = mapChanged(originalHistory.tools, makeCopilotCompatible)
    const updates = mapChanged(originalHistory.updates, update => {
      const additions = mapChanged(update.additions, makeCopilotCompatible)
      return additions === update.additions ? update : { ...update, additions }
    })
    if (historyTools !== originalHistory.tools || updates !== originalHistory.updates) {
      toolHistory = { ...originalHistory, tools: historyTools, updates }
    }
  }
  if (tools === options.tools && toolHistory === originalHistory) return options
  return { ...options, ...tools === undefined ? {} : { tools }, ...toolHistory === undefined ? {} : { toolHistory } }
}
