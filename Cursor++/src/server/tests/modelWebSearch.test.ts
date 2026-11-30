import type { ProviderType } from '../data/defaults'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { webToolsSearchModelId } from '../../shared/subagentConfig'
import { setProvidersForTests } from '../config/providersStore'
import { saveSubagentConfig } from '../config/subagentModelStore'
import { performWebSearch } from '../handlers/agent/web'
import { resetProviderInstanceCache } from '../handlers/llm/providerRuntime'

const configuration = vi.hoisted(() => ({ path: '' }))
// 三个 SDK 都把请求记进 requests，并原样返回 reply
const sdk = vi.hoisted(() => ({ requests: [] as Array<Record<string, any>>, reply: undefined as unknown }))
vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = {
      stream(parameters: Record<string, unknown>) {
        sdk.requests.push(parameters)
        return { finalMessage: async () => sdk.reply }
      },
    }
  },
}))
vi.mock('openai', () => ({
  default: class {
    responses = {
      async create(parameters: Record<string, unknown>) {
        sdk.requests.push(parameters)
        return sdk.reply
      },
    }
  },
}))
vi.mock('@google/genai', async (importOriginal) => {
  const original = await importOriginal<typeof import('@google/genai')>()
  return {
    ...original,
    GoogleGenAI: class {
      models = {
        async generateContent(parameters: Record<string, unknown>) {
          sdk.requests.push(parameters)
          return sdk.reply
        },
      }
    },
  }
})
vi.mock('../config/knowledgeBaseStore', () => ({ listKnowledgeItems: () => [] }))
vi.mock('../config/paths', async importOriginal => ({
  ...await importOriginal<typeof import('../config/paths')>(),
  getSubagentConfigFilePath: () => configuration.path,
}))

const noSearchApis = { providers: [], parallel: false, maxResults: 10 }
let temporaryDirectory: string
beforeEach(() => {
  sdk.requests = []
  temporaryDirectory = mkdtempSync(join(tmpdir(), 'model-web-search-'))
  configuration.path = join(temporaryDirectory, 'subagents.json')
  resetProviderInstanceCache()
  setProvidersForTests({
    $schemaVersion: 1,
    providers: (['anthropic', 'openai-responses', 'gemini', 'openai-chat'] as ProviderType[]).map(providerType => ({
      id: providerType,
      name: providerType,
      type: providerType,
      baseUrl: 'https://example.invalid',
      auth: { kind: 'apiKey', value: 'test-key' },
      models: [{ id: providerType, apiModel: `api-${providerType}`, displayName: providerType, thinking: false, parameters: { effort: ['high'] as const, reasoning: ['high'] as const } }],
    })),
  })
})
afterEach(() => {
  rmSync(temporaryDirectory, { recursive: true, force: true })
  resetProviderInstanceCache()
})

describe('model web search', () => {
  it('asks Anthropic as Claude Code does and returns the summary before the cited pages', async () => {
    await saveSubagentConfig({ schemaVersion: 1, webSearch: { modelId: 'anthropic', reasoningEffort: 'high' } })
    sdk.reply = { content: [
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'go release' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [
        { type: 'web_search_result', title: 'Go 1.27', url: 'https://go.dev/doc/go1.27', encrypted_content: '', page_age: null },
        { type: 'web_search_result', title: 'Go 1.27', url: 'https://go.dev/doc/go1.27', encrypted_content: '', page_age: null },
      ] },
      { type: 'text', text: 'Go 1.27 is out.', citations: [{ type: 'web_search_result_location', url: 'https://go.dev/doc/go1.27', title: 'Go 1.27', cited_text: 'Go 1.27 released', encrypted_index: '' }] },
    ] }
    const refs = await performWebSearch('go release', 'gemini', noSearchApis)
    expect(refs).toEqual([
      { title: 'Search summary (anthropic / anthropic)', url: '', chunk: 'Go 1.27 is out.' },
      { title: 'Go 1.27', url: 'https://go.dev/doc/go1.27', chunk: 'Go 1.27 released' },
    ])
    expect(sdk.requests[0]).toMatchObject({
      model: 'api-anthropic',
      system: 'You are an assistant for performing a web search tool use',
      messages: [{ role: 'user', content: 'Perform a web search for the query: go release' }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }],
      thinking: { type: 'adaptive' },
      output_config: { effort: 'high' },
    })
  })

  it('turns thinking off unless asked and reports a search the API refused', async () => {
    await saveSubagentConfig({ schemaVersion: 1, webSearch: { modelId: 'anthropic' } })
    sdk.reply = { content: [{ type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } }] }
    await expect(performWebSearch('go', 'gemini', noSearchApis)).rejects.toThrow('max_uses_exceeded')
    expect(sdk.requests[0].thinking).toEqual({ type: 'disabled' })
  })

  it('takes OpenAI Responses pages from url citations', async () => {
    await saveSubagentConfig({ schemaVersion: 1, webSearch: { modelId: 'openai-responses' } })
    sdk.reply = {
      output_text: 'Go 1.27 is out.',
      output: [
        { type: 'web_search_call', id: 'ws_1', status: 'completed' },
        { type: 'message', content: [{ type: 'output_text', text: 'Go 1.27 is out.', annotations: [
          { type: 'url_citation', url: 'https://go.dev/doc/go1.27', title: 'Go 1.27', start_index: 0, end_index: 6 },
          { type: 'url_citation', url: 'https://go.dev/doc/go1.27', title: 'Go 1.27', start_index: 7, end_index: 9 },
        ] }] },
      ],
    }
    const refs = await performWebSearch('go release', 'gemini', noSearchApis)
    expect(refs.slice(1)).toEqual([{ title: 'Go 1.27', url: 'https://go.dev/doc/go1.27', chunk: '' }])
    expect(sdk.requests[0]).toMatchObject({ model: 'api-openai-responses', input: 'Perform a web search for the query: go release', tools: [{ type: 'web_search' }], store: false })
  })

  it('takes Gemini pages from grounding, with the sentences each supports', async () => {
    // 没有 webSearch 也没有 Unified default：由主 agent 的模型 (gemini) 搜
    sdk.reply = {
      text: 'Go 1.27 is out.',
      candidates: [{ groundingMetadata: {
        groundingChunks: [{ web: { uri: 'https://vertexaisearch.example/go', title: 'go.dev' } }],
        groundingSupports: [{ segment: { text: 'Go 1.27 is out.' }, groundingChunkIndices: [0] }],
      } }],
    }
    const refs = await performWebSearch('go release', 'gemini', noSearchApis)
    expect(refs[1]).toEqual({ title: 'go.dev', url: 'https://vertexaisearch.example/go', chunk: 'Go 1.27 is out.' })
    expect(sdk.requests[0].config.tools).toEqual([{ googleSearch: {} }])
  })

  it('says what is wrong instead of searching DuckDuckGo', async () => {
    await saveSubagentConfig({ schemaVersion: 1, webSearch: { modelId: 'openai-chat' } })
    await expect(performWebSearch('go', 'gemini', noSearchApis)).rejects.toThrow('has no server-side web search')
    await saveSubagentConfig({ schemaVersion: 1, webSearch: { modelId: 'anthropic' } })
    sdk.reply = { content: [{ type: 'text', text: 'I cannot search.' }] }
    await expect(performWebSearch('go', 'gemini', noSearchApis)).rejects.toThrow('found no pages')
    await saveSubagentConfig({ schemaVersion: 1, webSearch: { modelId: webToolsSearchModelId } })
    sdk.requests = []
    await expect(performWebSearch('go', 'gemini', noSearchApis)).rejects.toThrow('No web search source')
    expect(sdk.requests).toEqual([])
  })
})
