import { MessageId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import { filterCopilotToolRequest } from '../src/tool-schema-compat.ts'

function assembly(provider: string) {
  return {
    provider,
    model: 'fixture',
    messages: [],
    tools: [
      {
        name: 'pwsh',
        description: 'Run PowerShell',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            sandbox_permissions: { type: 'string' },
            justification: { type: 'string' },
          },
          required: ['command', 'sandbox_permissions', 'justification'],
        },
      },
      {
        name: 'update_goal',
        description: 'Update the current goal',
        parameters: {
          type: 'object',
          properties: {
            goal_id: { type: 'string' },
            revision: { type: 'number' },
            action: { type: 'string', enum: ['edit', 'pause', 'resume', 'complete', 'blocked'] },
            objective: { type: 'string' },
            max_goal_rounds: { type: 'number' },
            blocked_reason: { type: 'string' },
          },
          required: ['goal_id', 'revision', 'action'],
        },
      },
      {
        name: 'read',
        description: 'Read a file',
        parameters: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
      {
        name: 'run_code',
        description: 'Run code through the selected PTC runtime',
        parameters: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            description: { type: 'string' },
            sandbox_permissions: { type: 'string' },
            justification: { type: 'string' },
          },
          required: ['code', 'description'],
        },
      },
      {
        name: 'team_task_list',
        description: 'List Team tasks with provider-owned pagination',
        parameters: {
          type: 'object',
          properties: {
            cursor: { type: 'integer' },
            limit: { type: 'integer' },
          },
        },
      },
    ],
  }
}

describe('Copilot tool-schema compatibility', () => {
  it('preserves code-first PTC instructions, timeout and native schema ownership', () => {
    const parameters = {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'The body of an async TypeScript function.' },
        description: { type: 'string', description: 'Short program summary' },
        timeoutMs: { type: 'number', description: 'Includes nested tool and approval waits' },
        sandbox_permissions: { type: 'string' },
        justification: { type: 'string' },
      },
      required: ['code', 'description'],
    }
    const tool = {
      name: 'run_code',
      description: 'Execute the BODY of an async function; top-level await and return work. Programs are never replayed automatically.',
      parameters,
    }
    const input = { provider: 'github-copilot-preview', model: 'fixture', messages: [], tools: [tool] }
    const filtered = filterCopilotToolRequest(input)
    const result = filtered.tools![0]!
    expect(result.description).toBe(tool.description)
    expect(Object.keys(result.parameters.properties!)).toEqual(['code', 'description', 'timeoutMs'])
    expect(result.parameters.required).toEqual(['code', 'description'])
    expect(result.parameters.properties).toEqual({
      code: parameters.properties.code, description: parameters.properties.description, timeoutMs: parameters.properties.timeoutMs,
    })
    expect(tool.parameters).toBe(parameters)
    expect(parameters.properties).toHaveProperty('sandbox_permissions')
    expect(filterCopilotToolRequest({ ...input, provider: 'deepseek' }).tools![0]).toBe(tool)
  })

  it('removes escalation properties and required entries only for Copilot', () => {
    const input = assembly('github-copilot-preview')
    const filtered = filterCopilotToolRequest(input)

    expect(filtered).not.toBe(input)
    expect(filtered.tools?.[0]?.parameters).toEqual({
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    })
    expect(filtered.tools?.[2]).toBe(input.tools[2])
    expect(filtered.tools?.[3]?.parameters.properties).toEqual({
      code: { type: 'string' },
      description: { type: 'string' },
    })
    expect(filtered.tools?.[4]).toBe(input.tools[4])
    expect(input.tools[0]?.parameters.properties).toHaveProperty('sandbox_permissions')
    expect(input.tools[0]?.parameters.required).toEqual(['command', 'sandbox_permissions', 'justification'])
  })

  it('preserves the native update_goal schema for Copilot', () => {
    const input = assembly('github-copilot-preview')
    const filtered = filterCopilotToolRequest(input)
    expect(filtered.tools?.[1]).toBe(input.tools[1])
  })

  it('preserves every schema for non-Copilot providers', () => {
    const input = assembly('deepseek')
    expect(filterCopilotToolRequest(input)).toBe(input)
  })

  it('copies managed request declarations and historical additions without mutating native input', () => {
    const tools = assembly('github-copilot-preview').tools
    const input: GenerateOptions = {
      provider: 'github-copilot-preview',
      model: 'fixture',
      messages: [],
      tools,
      toolHistory: { tools, updates: [{ messageId: MessageId('fixture-update'), additions: tools }] },
    }
    Object.freeze(input)
    Object.freeze(input.tools)
    Object.freeze(input.toolHistory)
    Object.freeze(input.toolHistory?.updates)

    const result = filterCopilotToolRequest(input)
    expect(result).not.toBe(input)
    expect(result.tools?.[0]?.parameters.properties).toEqual({ command: { type: 'string' } })
    expect(result.toolHistory?.tools[0]?.parameters.properties).toEqual({ command: { type: 'string' } })
    expect(result.toolHistory?.tools[1]).toBe(input.tools?.[1])
    expect(result.toolHistory?.updates[0]?.additions[1]).toBe(input.tools?.[1])
    expect(input.tools?.[0]?.parameters.properties).toHaveProperty('sandbox_permissions')
    expect(input.toolHistory?.updates[0]?.additions[1]?.parameters).toHaveProperty('properties.objective')
  })

  it('removes uniqueItems only from schema nodes, including nested and reusable schemas', () => {
    const text = Object.freeze({ type: 'string', minLength: 1, maxLength: 20, pattern: '^[a-z]+$' })
    const check = Object.freeze({ type: 'array', uniqueItems: true, minItems: 1, maxItems: 5, items: text })
    const supported = { type: 'integer', minimum: 1, maximum: 10 }
    const required = ['passedChecks', 'uniqueItems']
    const parameters = Object.freeze({
      type: 'object',
      uniqueItems: false,
      description: 'Report the checks that passed',
      properties: {
        passedChecks: check,
        nested: { type: 'array', items: { anyOf: [{ oneOf: [{ allOf: [check] }, true] }] } },
        uniqueItems: supported,
      },
      $defs: { check },
      definitions: { check },
      additionalProperties: false,
      required,
    })
    const tool = { name: 'submit_pr_ready', description: 'Report status', parameters }
    const input = { provider: 'github-copilot-preview', model: 'fixture', messages: [], tools: [tool] }
    const result = filterCopilotToolRequest(input)
    const cleanedCheck = { type: 'array', minItems: 1, maxItems: 5, items: text }
    const cleaned = result.tools?.[0]?.parameters
    expect(cleaned).toEqual({
      type: 'object',
      description: parameters.description,
      properties: {
        passedChecks: cleanedCheck,
        nested: { type: 'array', items: { anyOf: [{ oneOf: [{ allOf: [cleanedCheck] }, true] }] } },
        uniqueItems: supported,
      },
      $defs: { check: cleanedCheck },
      definitions: { check: cleanedCheck },
      additionalProperties: false,
      required,
    })
    expect(Object.getOwnPropertyDescriptor(cleaned?.properties ?? {}, 'uniqueItems')?.value).toBe(supported)
    expect(cleaned?.required).toBe(required)
    expect(parameters.uniqueItems).toBe(false)
    expect(check.uniqueItems).toBe(true)
    for (const provider of ['deepseek', 'github-copilot']) {
      const other = { ...input, provider }
      expect(filterCopilotToolRequest(other)).toBe(other)
    }
  })

  it('sanitizes historical declarations and additions while retaining unaffected references', () => {
    const literal = { uniqueItems: true }
    const plainTools = [{
      name: 'plain',
      description: 'Already compatible',
      parameters: { type: 'object', properties: { uniqueItems: { enum: [literal] } }, default: literal },
    }]
    const additions = [{
      name: 'checks',
      description: 'Contains a tuple schema',
      parameters: { type: 'object', properties: { checks: { items: [{ type: 'array', uniqueItems: true }] } } },
    }]
    const kept = { messageId: MessageId('fixture-kept'), additions: plainTools }
    const update = { messageId: MessageId('fixture-update'), additions }
    const input: GenerateOptions = {
      provider: 'github-copilot-preview',
      model: 'fixture',
      messages: [],
      tools: plainTools,
      toolHistory: { tools: additions, updates: [kept, update] },
    }
    const expected = { type: 'object', properties: { checks: { items: [{ type: 'array' }] } } }
    const result = filterCopilotToolRequest(input)
    expect(result.toolHistory?.tools[0]?.parameters).toEqual(expected)
    expect(result.toolHistory?.updates[1]?.additions[0]?.parameters).toEqual(expected)
    expect(result.toolHistory?.updates[1]?.messageId).toBe(update.messageId)
    expect(result.toolHistory?.updates[0]).toBe(kept)
    expect(result.tools).toBe(plainTools)
    expect(additions[0]?.parameters.properties.checks.items[0]?.uniqueItems).toBe(true)

    const unaffected = { ...input, toolHistory: { tools: plainTools, updates: [kept] } }
    expect(filterCopilotToolRequest(unaffected)).toBe(unaffected)
    const historyOnly = { ...input, toolHistory: { tools: additions, updates: [kept] } }
    expect(filterCopilotToolRequest(historyOnly).toolHistory?.updates).toBe(historyOnly.toolHistory.updates)
  })

  it('leaves other routes and managed requests without affected tools unchanged', () => {
    const tools = assembly('deepseek').tools
    const other: GenerateOptions = { provider: 'deepseek', model: 'fixture', messages: [], tools }
    const canonical: GenerateOptions = { ...other, provider: 'github-copilot' }
    const plain: GenerateOptions = { ...other, provider: 'github-copilot-preview', tools: [tools[2]!] }
    expect(filterCopilotToolRequest(other)).toBe(other)
    expect(filterCopilotToolRequest(canonical)).toBe(canonical)
    expect(filterCopilotToolRequest(plain)).toBe(plain)
  })
})
