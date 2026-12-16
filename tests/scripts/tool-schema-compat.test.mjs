import assert from 'node:assert/strict'
import test from 'node:test'
import { filterCopilotToolRequest } from '../../src/tool-schema-compat.ts'

test('sanitizes cyclic Copilot schemas without mutating or detaching back-references', () => {
  const clean = { type: 'string' }
  const cleanParameters = { properties: { clean } }
  clean.not = cleanParameters
  const unchanged = {
    provider: 'github-copilot-preview',
    model: 'fixture',
    messages: [],
    tools: [{ name: 'clean', description: 'Unchanged', parameters: cleanParameters }],
  }
  assert.equal(filterCopilotToolRequest(unchanged), unchanged)

  const child = { type: 'array' }
  const parameters = { type: 'object', uniqueItems: true, properties: { child, clean } }
  child.items = parameters
  Object.freeze(child)
  Object.freeze(parameters)
  const input = {
    ...unchanged,
    tools: [{ name: 'cycle', description: 'Back-reference', parameters }],
  }
  const filtered = filterCopilotToolRequest(input).tools[0].parameters
  assert.equal(Object.hasOwn(filtered, 'uniqueItems'), false)
  assert.equal(filtered.properties.child.items, filtered)
  assert.equal(filtered.properties.clean, clean)
  assert.equal(child.items, parameters)
  assert.equal(parameters.uniqueItems, true)
})
