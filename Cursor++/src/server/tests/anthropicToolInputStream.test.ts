import type { LLMStreamEvent } from '../handlers/llm/types'
import { expect, it, vi } from 'vitest'
import { AnthropicProvider } from '../handlers/llm/anthropic'

const providerTransport = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('../handlers/llm/proxyFetch', () => ({ createProxiedFetch: () => providerTransport.fetch }))

function createAnthropicEventStream(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

it('streams tool input with invalid JSON escapes instead of failing the whole response', async () => {
  // 模型把正则里的反斜杠原样写进参数: \( 在 JSON 字符串里是非法转义,
  // SDK 的 MessageStream 解析到这里会让整条流报错
  const rawToolInput = '{"pattern": "callWithPriority\\(", "path": "src"}'
  providerTransport.fetch.mockResolvedValue(createAnthropicEventStream([
    {
      type: 'message_start',
      message: {
        id: 'msg_tool_input',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_regex', name: 'Grep', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: rawToolInput } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 25 } },
    { type: 'message_stop' },
  ]))

  const provider = new AnthropicProvider({
    id: 'tool-input-test',
    name: 'Tool input test',
    type: 'anthropic',
    baseUrl: 'https://example.invalid',
    auth: { kind: 'apiKey', value: 'test-key' },
    models: [],
  })
  const events: LLMStreamEvent[] = []
  for await (const event of provider.stream({
    model: 'claude-opus-5-5',
    messages: [{ role: 'user', content: 'Search for the call' }],
  })) {
    events.push(event)
  }

  expect(events).toEqual([
    { type: 'tool_use_start', id: 'toolu_regex', name: 'Grep' },
    { type: 'tool_use_delta', id: 'toolu_regex', input: rawToolInput },
    { type: 'tool_use_done', id: 'toolu_regex' },
    {
      type: 'done',
      stopReason: 'tool_use',
      firstOutputAt: expect.any(Number),
      usage: { inputTokens: 352, outputTokens: 25, cacheReadTokens: 300, cacheWriteTokens: 40 },
    },
  ])
})
