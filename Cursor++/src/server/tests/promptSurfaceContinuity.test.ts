import type { ParsedRunRequest } from '../handlers/agent/protocol/types'
import { describe, expect, it } from 'vitest'
import { readStoredAgentPromptSurface, resolveProviderToolsForConversation } from '../handlers/agent/agentProviderRequest'
import {
  normalizeAgentSkill,
  normalizeCursorRule,
} from '../handlers/agent/contextCatalog'
import {
  buildDynamicToolsSection,
  extractCursorDynamicToolNamesFromSystemPrompt,
} from '../handlers/agent/dynamicTools'
import {
  buildMessages,
  buildPreambleUserMessage,
  buildTurnLocalContext,
} from '../handlers/agent/protocol/messageBuilder'
import { emptyParsed } from '../handlers/agent/protocol/shared'
import { getToolModeRestriction } from '../handlers/agent/toolkit/types'
import { resolveProviderRuntime } from '../handlers/llm/providerRuntime'

function createRichParsed(): ParsedRunRequest {
  return {
    ...emptyParsed(),
    modelId: 'gpt-5.4-medium',
    conversationId: 'prompt-surface',
    mode: 'AGENT_MODE_PLAN',
    userText: 'Implement the request',
    env: {
      osVersion: 'darwin-test',
      shell: 'zsh',
      workspacePaths: ['/workspace'],
      terminalsFolder: '/workspace/terminals',
      agentTranscriptsFolder: '/workspace/transcripts',
    },
    isGitRepo: true,
    ideState: {
      visibleFiles: [{ path: '/workspace/current.ts', totalLines: 20, cursorLine: 4 }],
      recentlyViewedFiles: [{ path: '/workspace/previous.ts', totalLines: 10 }],
    },
    selectedSkills: [normalizeAgentSkill({
      fullPath: '/workspace/.cursor/skills/manual/SKILL.md',
      content: 'Manual skill instructions',
      description: 'Manual skill',
    })],
    selectedCursorRules: [normalizeCursorRule({
      fullPath: '/workspace/.cursor/rules/manual.mdc',
      content: 'Manual rule instructions',
      type: { manuallyAttached: {} },
    })],
    documentations: [{ docId: 'doc-1', name: 'Reference docs' }],
    cursorCommands: [{ name: 'review', content: 'Review this change' }],
    extraContextEntries: [{ data: 'Extra inline context' }],
    codeSelections: [{ content: 'const selected = true', path: '/workspace/current.ts' }],
    terminalSelections: [{ content: 'test output', title: 'Tests' }],
    fileContents: {
      '/workspace/attached.ts': 'export const attached = true',
      '/workspace/agent-transcripts/prior.jsonl': '{"role":"user"}',
    },
    projectLayouts: [{ path: '/workspace/src', files: ['index.ts'] }],
    externalLinks: [{ url: 'https://example.com', uuid: 'link-1', isPdf: false }],
    selectedSubagents: [{ name: 'reviewer' }],
    selectedBrowsers: [{ browserId: 'browser-1', url: 'https://example.org', pageTitle: 'Example' }],
    recentAgentsContext: [{ name: 'Earlier task', path: '/workspace/transcripts/earlier.jsonl' }],
  }
}

describe('stable prompt surface', () => {
  it('keeps all request-local context out of the stable configuration preamble', () => {
    const parsed = createRichParsed()
    const preamble = buildPreambleUserMessage(parsed)
    const currentTurn = buildTurnLocalContext(parsed)
    const requestLocalTags = [
      '<turn_time',
      '<ide_state',
      '<manually_attached_skills>',
      '<cursor_rules_context>',
      '<attached_docs',
      '<cursor_commands',
      '<extra_context',
      '<code_selections',
      '<terminal_selections',
      '<attached_files',
      '<past_chats',
      '<attached_folders',
      '<external_links',
      '<attached_subagents',
      '<attached_browsers',
      '<recent_agents',
      '<user_query>',
    ]

    for (const tag of requestLocalTags)
      expect(preamble).not.toContain(tag)
    for (const tag of requestLocalTags)
      expect(currentTurn).toContain(tag)
    expect(preamble).not.toMatch(/Today's date:/)
  })

  it('renders turn-local sections in one deterministic order while preserving attachment order', () => {
    const parsed = createRichParsed()
    parsed.documentations.push({ docId: 'doc-2', name: 'Second docs' })
    const currentTurn = buildTurnLocalContext(parsed)
    const orderedMarkers = [
      '<system_reminder>',
      '<turn_time',
      '<ide_state',
      '<manually_attached_skills>',
      '<cursor_rules_context>',
      '<attached_docs',
      '<cursor_commands',
      '<extra_context',
      '<code_selections',
      '<terminal_selections',
      '<attached_files',
      '<past_chats',
      '<attached_folders',
      '<external_links',
      '<attached_subagents',
      '<attached_browsers',
      '<recent_agents',
      '<user_query>',
    ]
    const positions = orderedMarkers.map(marker => currentTurn.indexOf(marker))
    expect(positions.every(position => position >= 0)).toBe(true)
    expect(positions).toEqual([...positions].sort((left, right) => left - right))
    expect(currentTurn.indexOf('docId="doc-1"')).toBeLessThan(currentTurn.indexOf('docId="doc-2"'))
  })

  it('sorts set-like skill and MCP catalogs but preserves user-rule precedence', () => {
    const first = createRichParsed()
    first.agentSkills = [
      normalizeAgentSkill({ fullPath: '/z/SKILL.md', content: 'Z', description: 'Z' }),
      normalizeAgentSkill({ fullPath: '/a/SKILL.md', content: 'A', description: 'A' }),
    ]
    first.mcpInstructions = [
      { serverName: 'z-server', serverIdentifier: 'z', instructions: 'Z instructions' },
      { serverName: 'a-server', serverIdentifier: 'a', instructions: 'A instructions' },
    ]
    first.userRules = ['first rule', 'second rule']

    const second = structuredClone(first)
    second.agentSkills.reverse()
    second.mcpInstructions.reverse()
    const firstPreamble = buildPreambleUserMessage(first)
    const secondPreamble = buildPreambleUserMessage(second)

    expect(secondPreamble).toBe(firstPreamble)
    expect(firstPreamble.indexOf('/a/SKILL.md')).toBeLessThan(firstPreamble.indexOf('/z/SKILL.md'))
    expect(firstPreamble.indexOf('server="a-server"')).toBeLessThan(firstPreamble.indexOf('server="z-server"'))
    expect(firstPreamble.indexOf('first rule')).toBeLessThan(firstPreamble.indexOf('second rule'))

    second.userRules.reverse()
    const reorderedRulesPreamble = buildPreambleUserMessage(second)
    expect(reorderedRulesPreamble).not.toBe(firstPreamble)
    expect(reorderedRulesPreamble.indexOf('second rule')).toBeLessThan(reorderedRulesPreamble.indexOf('first rule'))
  })

  it('keeps system and top-level tools stable across Agent, Plan, Ask and Debug modes', () => {
    const parsed = createRichParsed()
    const modes = ['AGENT_MODE_AGENT', 'AGENT_MODE_PLAN', 'AGENT_MODE_ASK', 'AGENT_MODE_DEBUG']
    const systemPrompts = modes.map(mode => buildMessages({ ...parsed, mode })[0].content)
    expect(new Set(systemPrompts).size).toBe(1)
    expect(String(systemPrompts[0])).toContain('<linter_errors>')
    expect(String(systemPrompts[0])).toContain('<terminal_files_information>')

    const runtime = resolveProviderRuntime(parsed.modelId)
    const toolSurfaces = modes.map(mode => runtime.listRuntimeTools([], mode).map(tool => tool.name))
    expect(toolSurfaces.every(tools => JSON.stringify(tools) === JSON.stringify(toolSurfaces[0]))).toBe(true)
    expect(getToolModeRestriction('AGENT_MODE_ASK', 'editToolCall')).toContain('unavailable in Ask mode')
    expect(getToolModeRestriction('AGENT_MODE_PLAN', 'editToolCall')).toBeUndefined()
  })

  it('recovers the exact Cursor dynamic tool list from a persisted system prompt', () => {
    const systemPrompt = buildDynamicToolsSection([
      {
        serverIdentifier: 'cursor',
        toolNames: ['WebSearch', 'ReadLints', 'WebFetch'],
        source: 'cursor',
      },
      {
        serverIdentifier: 'example-mcp',
        toolNames: ['search'],
        source: 'mcp',
      },
    ], true)

    expect(extractCursorDynamicToolNamesFromSystemPrompt(systemPrompt)).toEqual([
      'ReadLints',
      'WebFetch',
      'WebSearch',
    ])
    expect(readStoredAgentPromptSurface([{
      blobId: 'system-root',
      raw: { role: 'system', content: systemPrompt },
      message: { role: 'system', content: systemPrompt },
    }])).toEqual({
      cursorDynamicToolNames: ['ReadLints', 'WebFetch', 'WebSearch'],
      supportsMcpAuth: true,
    })
    expect(extractCursorDynamicToolNamesFromSystemPrompt('No dynamic namespace')).toBeUndefined()
  })

  it('prefers explicit prompt-surface metadata over system-prompt inference', () => {
    expect(readStoredAgentPromptSurface([{
      blobId: 'turn-root',
      raw: {
        role: 'user',
        content: 'request',
        providerOptions: {
          cursor: {
            cursorDynamicToolNames: ['WebSearch'],
            promptSupportsMcpAuth: false,
          },
        },
      },
      message: { role: 'user', content: 'request' },
    }])).toEqual({
      cursorDynamicToolNames: ['WebSearch'],
      supportsMcpAuth: false,
    })
  })

  it('uses the managed system root when stale turn metadata disables MCP auth', () => {
    const systemPrompt = buildDynamicToolsSection([{
      serverIdentifier: 'example-mcp',
      toolNames: ['search'],
      source: 'mcp',
    }], true)

    expect(readStoredAgentPromptSurface([
      {
        blobId: 'system-root',
        raw: { role: 'system', content: systemPrompt },
        message: { role: 'system', content: systemPrompt },
      },
      {
        blobId: 'stale-turn-root',
        raw: {
          role: 'user',
          content: 'request',
          providerOptions: {
            cursor: {
              promptSupportsMcpAuth: false,
            },
          },
        },
        message: { role: 'user', content: 'request' },
      },
    ])).toEqual({
      cursorDynamicToolNames: undefined,
      supportsMcpAuth: true,
    })
  })

  it('uses the managed system root instead of stale turn dynamic-tool metadata', () => {
    const systemPrompt = buildDynamicToolsSection([{
      serverIdentifier: 'cursor',
      toolNames: ['WebSearch'],
      source: 'cursor',
    }], false)

    expect(readStoredAgentPromptSurface([
      {
        blobId: 'system-root',
        raw: {
          role: 'system',
          content: systemPrompt,
          providerOptions: {
            cursor: {
              messageKind: 'system',
              formatVersion: 1,
              promptSchemaEpoch: 1,
            },
          },
        },
        message: { role: 'system', content: systemPrompt },
      },
      {
        blobId: 'stale-turn-root',
        raw: {
          role: 'user',
          content: 'request',
          providerOptions: {
            cursor: {
              cursorDynamicToolNames: ['WebFetch'],
            },
          },
        },
        message: { role: 'user', content: 'request' },
      },
    ])).toEqual({
      cursorDynamicToolNames: ['WebSearch'],
      supportsMcpAuth: false,
      promptSchemaEpoch: 1,
    })
  })

  it('reuses the complete stored provider tool schema and rejects removed tools', () => {
    const storedTools = [{
      name: 'stable_tool',
      description: 'Original cached description',
      inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
    }]
    const currentTools = [{
      name: 'stable_tool',
      description: 'Changed runtime description',
      inputSchema: { type: 'object', properties: { value: { type: 'number' } } },
    }, {
      name: 'new_tool',
      description: 'New runtime tool',
      inputSchema: { type: 'object', properties: {} },
    }]

    expect(resolveProviderToolsForConversation(storedTools, currentTools)).toEqual(storedTools)
    expect(() => resolveProviderToolsForConversation([
      ...storedTools,
      {
        name: 'removed_tool',
        description: 'No longer executable',
        inputSchema: { type: 'object', properties: {} },
      },
    ], currentTools)).toThrow('stored_prompt_surface_unavailable: removed_tool')
  })

  it('restores a current provider-surface snapshot carried by a legacy conversation turn', () => {
    const systemPrompt = buildDynamicToolsSection([{
      serverIdentifier: 'cursor',
      toolNames: ['WebSearch'],
      source: 'cursor',
    }], false)
    const providerTools = [{
      name: 'stable_tool',
      description: 'Frozen provider tool',
      inputSchema: { type: 'object', properties: {} },
    }]

    expect(readStoredAgentPromptSurface([
      {
        blobId: 'legacy-system-root',
        raw: { role: 'system', content: systemPrompt },
        message: { role: 'system', content: systemPrompt },
      },
      {
        blobId: 'surface-snapshot-turn',
        raw: {
          role: 'user',
          content: 'request',
          providerOptions: {
            cursor: {
              cursorDynamicToolNames: ['WebSearch'],
              cursorDynamicProfileEnabled: true,
              providerTools,
              providerSurfaceEpoch: 1,
              promptSupportsMcpAuth: false,
            },
          },
        },
        message: { role: 'user', content: 'request' },
      },
    ])).toEqual({
      cursorDynamicToolNames: ['WebSearch'],
      clientSupportsDynamicProfile: true,
      providerTools,
      providerSurfaceEpoch: 1,
      supportsMcpAuth: false,
    })
  })
})
