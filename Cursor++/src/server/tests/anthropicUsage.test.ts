import type { PromptCacheExpiry } from '../handlers/llm/promptCacheExpiry'
import type { LLMStreamEvent } from '../handlers/llm/types'
import { expect, it, vi } from 'vitest'
import { checkpoint } from '../handlers/agent/stream'
import { estimateContextTokens } from '../handlers/agent/usage'
import { AnthropicProvider } from '../handlers/llm/anthropic'
import { onPromptCacheRefresh } from '../handlers/llm/promptCacheExpiry'

const { createMessageStream } = vi.hoisted(() => ({ createMessageStream: vi.fn() }))

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { create: createMessageStream }
    beta = { messages: this.messages }
  },
}))

interface UpstreamUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
}

const usageCases: Array<{
  name: string
  usage: UpstreamUsage
  expectedInputTokens: number
}> = [
  {
    name: 'uncached input',
    usage: { input_tokens: 1200, output_tokens: 300 },
    expectedInputTokens: 1200,
  },
  {
    name: 'cache creation',
    usage: { input_tokens: 2, output_tokens: 100, cache_creation_input_tokens: 8682 },
    expectedInputTokens: 8684,
  },
  {
    name: 'observed cache read and creation',
    usage: { input_tokens: 2, output_tokens: 1044, cache_read_input_tokens: 264191, cache_creation_input_tokens: 8682 },
    expectedInputTokens: 272875,
  },
  {
    name: 'null cache fields',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: null, cache_creation_input_tokens: null },
    expectedInputTokens: 10,
  },
]

it.each(usageCases)('normalizes Anthropic $name without counting caches twice', async ({ usage, expectedInputTokens }) => {
  createMessageStream.mockReset()
  // 原始事件流: 输入侧用量在 message_start, output_tokens 的累计值在 message_delta
  createMessageStream.mockResolvedValue((async function* () {
    yield { type: 'message_start', message: { usage: { ...usage, output_tokens: 1 } } }
    yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: usage.output_tokens } }
  })())

  const provider = new AnthropicProvider({
    id: 'usage-test',
    name: 'Usage test',
    type: 'anthropic',
    baseUrl: 'https://example.invalid',
    auth: { kind: 'apiKey', value: 'test-key' },
    models: [],
  })
  const events: LLMStreamEvent[] = []
  for await (const event of provider.stream({
    model: 'claude-opus-5-5',
    messages: [{ role: 'user', content: 'hello' }],
  })) {
    events.push(event)
  }

  const doneEvent = events.find(event => event.type === 'done')
  if (!doneEvent)
    throw new Error('Expected a completed provider stream')

  expect(doneEvent.usage).toEqual({
    inputTokens: expectedInputTokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens || undefined,
    cacheWriteTokens: usage.cache_creation_input_tokens || undefined,
  })
  expect(estimateContextTokens(doneEvent.usage)).toBe(expectedInputTokens + usage.output_tokens)
})

it('publishes the prompt cache refresh at message_start instead of after the stream ends', async () => {
  const refreshedExpiries: PromptCacheExpiry[] = []
  const stopListening = onPromptCacheRefresh(expiry => refreshedExpiries.push(expiry))
  let refreshesBeforeStreamEnd = 0
  createMessageStream.mockReset()
  createMessageStream.mockResolvedValue((async function* () {
    yield { type: 'message_start', message: { usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 264191 } } }
    // provider 处理完 message_start 才会拉下一个事件, 此时推送应已发生
    refreshesBeforeStreamEnd = refreshedExpiries.length
    yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 300 } }
  })())

  const provider = new AnthropicProvider({
    id: 'usage-test',
    name: 'Usage test',
    type: 'anthropic',
    baseUrl: 'https://example.invalid',
    auth: { kind: 'apiKey', value: 'test-key' },
    models: [],
  })
  const streamStartedAt = Date.now()
  const events: LLMStreamEvent[] = []
  for await (const event of provider.stream({
    model: 'claude-opus-5-5',
    messages: [{ role: 'user', content: 'hello' }],
    conversationId: 'conversation-a',
    anthropicCacheTtl: '1h',
  })) {
    events.push(event)
  }
  stopListening()

  expect(events[events.length - 1]?.type).toBe('done')
  expect(refreshesBeforeStreamEnd).toBe(1)
  expect(refreshedExpiries).toEqual([
    expect.objectContaining({ conversationId: 'conversation-a', ttlSeconds: 3600 }),
  ])
  expect(refreshedExpiries.every(expiry => expiry.refreshedAt >= streamStartedAt && expiry.expiresAt - expiry.refreshedAt === 3_600_000)).toBe(true)
})

it('records the refresh after the stream when cache usage only arrives in message_delta', async () => {
  const refreshedExpiries: PromptCacheExpiry[] = []
  const stopListening = onPromptCacheRefresh(expiry => refreshedExpiries.push(expiry))
  createMessageStream.mockReset()
  createMessageStream.mockResolvedValue((async function* () {
    yield { type: 'message_start', message: { usage: { input_tokens: 2, output_tokens: 1 } } }
    yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 300, cache_creation_input_tokens: 8682 } }
  })())

  const provider = new AnthropicProvider({
    id: 'usage-test',
    name: 'Usage test',
    type: 'anthropic',
    baseUrl: 'https://example.invalid',
    auth: { kind: 'apiKey', value: 'test-key' },
    models: [],
  })
  const events: LLMStreamEvent[] = []
  for await (const event of provider.stream({
    model: 'claude-opus-5-5',
    messages: [{ role: 'user', content: 'hello' }],
    conversationId: 'conversation-b',
  })) {
    events.push(event)
  }
  stopListening()

  expect(events[events.length - 1]?.type).toBe('done')
  expect(refreshedExpiries).toEqual([
    expect.objectContaining({ conversationId: 'conversation-b', ttlSeconds: 300 }),
  ])
})

it.each([0, 1, 131411, 137543, 273919])('keeps checkpoint categories consistent with %i used tokens', (usedTokens) => {
  const originalCategories = [
    { id: 'system_prompt', label: 'System prompt', estimatedTokens: 2613 },
    { id: 'tools', label: 'Tool definitions', estimatedTokens: 5576 },
    { id: 'rules', label: 'Rules', estimatedTokens: 16269 },
    { id: 'skills', label: 'Skills', estimatedTokens: 6272 },
    { id: 'mcp', label: 'MCP & dynamic tools', estimatedTokens: 3391 },
    { id: 'conversation', label: 'Conversation', estimatedTokens: 103422 },
  ]
  const categories = structuredClone(originalCategories)
  const frame = checkpoint([], usedTokens, 1000000, 'AGENT_MODE_AGENT', undefined, {
    breakdownCategories: categories,
  })
  if (frame.message.case !== 'conversationCheckpointUpdate')
    throw new Error('Expected a conversation checkpoint')

  const tokenDetails = frame.message.value.tokenDetails
  expect(tokenDetails?.usedTokens).toBe(usedTokens)
  expect(categories).toEqual(originalCategories)

  if (usedTokens === 0) {
    expect(tokenDetails?.breakdown).toBeUndefined()
    return
  }

  const breakdown = tokenDetails?.breakdown
  if (!breakdown)
    throw new Error('Expected a nonempty token breakdown')

  expect(breakdown.totalUsedTokens).toBe(usedTokens)
  expect(breakdown.categories.reduce((total, category) => total + category.estimatedTokens, 0)).toBe(usedTokens)
  expect(breakdown.categories.every(category => Number.isInteger(category.estimatedTokens) && category.estimatedTokens > 0)).toBe(true)

  if (usedTokens >= 137543) {
    expect(breakdown.categories.slice(0, 5).map(category => category.estimatedTokens))
      .toEqual(originalCategories.slice(0, 5).map(category => category.estimatedTokens))
    expect(breakdown.categories.find(category => category.id === 'conversation')?.estimatedTokens)
      .toBe(usedTokens - 34121)
  }
  else {
    for (const originalCategory of originalCategories) {
      const assignedTokens = breakdown.categories.find(category => category.id === originalCategory.id)?.estimatedTokens ?? 0
      const proportionalTokens = originalCategory.estimatedTokens * usedTokens / 137543
      expect(Math.abs(assignedTokens - proportionalTokens)).toBeLessThan(1)
    }
  }
})

it('forwards the abort signal to the Anthropic SDK request', async () => {
  createMessageStream.mockReset()
  createMessageStream.mockResolvedValue((async function* () {
    yield { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } }
  })())
  const provider = new AnthropicProvider({
    id: 'abort-signal-test',
    name: 'Abort signal test',
    type: 'anthropic',
    baseUrl: 'https://example.invalid',
    auth: { kind: 'apiKey', value: 'test-key' },
    models: [],
  })
  const roundAbortController = new AbortController()
  for await (const event of provider.stream({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hello' }] }, roundAbortController.signal))
    void event

  expect(createMessageStream).toHaveBeenCalledWith(expect.anything(), { signal: roundAbortController.signal })
})
