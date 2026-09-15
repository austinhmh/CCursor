import type { PreparedProviderRequest, ProviderRuntime } from '../handlers/llm/providerRuntime'
import type { LLMUsage } from '../handlers/llm/types'
import { randomUUID } from 'node:crypto'
import { expect, it } from 'vitest'
import { flattenModels, loadProviders, resetProvidersCacheForTests } from '../config/providersStore'
import { resetProviderInstanceCache, resolveProviderRuntime } from '../handlers/llm/providerRuntime'

async function readCompletedUsage(
  providerRuntime: ProviderRuntime,
  preparedRequest: PreparedProviderRequest,
): Promise<LLMUsage> {
  for await (const event of providerRuntime.streamPreparedRequest(preparedRequest)) {
    if (event.type === 'done')
      return event.usage
  }
  throw new Error('Live prompt-cache request ended without usage')
}

it.skipIf(process.env.CCURSOR_LIVE_PROMPT_CACHE_E2E !== '1')(
  'reuses a live GPT-5.6 cache breakpoint for a full-prefix compaction request',
  async () => {
    resetProvidersCacheForTests()
    resetProviderInstanceCache()
    loadProviders()

    const configuredModelId = process.env.CCURSOR_LIVE_PROMPT_CACHE_MODEL
      ?? flattenModels().find(({ provider, model }) =>
        provider.type === 'openai-responses' && /^gpt-5\.6(?:-|$)/i.test(model.apiModel))?.model.id
    if (!configuredModelId)
      throw new Error('No configured OpenAI Responses GPT-5.6 model is available for the live cache canary')

    const modelId = configuredModelId
    const providerRuntime = resolveProviderRuntime(modelId)
    expect(providerRuntime.providerName).toBe('openai-responses')

    const conversationId = `live-cache-${randomUUID()}`
    const stablePayload = `Live cache canary ${randomUUID()}\n${'stable-cache-prefix-token '.repeat(3000)}`
    const initialMessages = [
      { role: 'system' as const, content: 'Return exactly OK and do not call tools.' },
      {
        role: 'user' as const,
        content: stablePayload,
        providerOptions: { cursor: { messageKind: 'turn' } },
      },
    ]
    const initialRequest = providerRuntime.prepareStreamRequest({
      messages: initialMessages,
      conversationId,
      maxTokens: 32,
      thinkingOverride: { thinking: false },
    })
    expect(initialRequest.request.promptCacheOptions).toEqual({ mode: 'implicit', ttl: '30m' })
    await readCompletedUsage(providerRuntime, initialRequest)

    const extendedMessages = [
      ...initialMessages,
      { role: 'assistant' as const, content: 'OK' },
      { role: 'user' as const, content: 'Return exactly OK again.' },
    ]
    const extendedRequest = providerRuntime.prepareStreamRequest({
      messages: extendedMessages,
      conversationId,
      maxTokens: 32,
      thinkingOverride: { thinking: false },
    })
    const extendedUsage = await readCompletedUsage(providerRuntime, extendedRequest)
    expect(extendedUsage.cacheReadTokens ?? 0).toBeGreaterThan(0)

    const compactionRequest = providerRuntime.prepareCompactionRequest({
      historyMessages: extendedMessages,
      summaryInstruction: '<summarization_request>Return exactly SUMMARY.</summarization_request>',
      conversationTemplate: extendedRequest,
    })
    expect(compactionRequest.request.messages.slice(0, extendedRequest.request.messages.length))
      .toEqual(extendedRequest.request.messages)
    const compactionUsage = await readCompletedUsage(providerRuntime, compactionRequest)
    expect(compactionUsage.cacheReadTokens ?? 0).toBeGreaterThan(0)
  },
  180_000,
)
