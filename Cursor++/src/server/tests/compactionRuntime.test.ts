import type { AgentServerMessage } from '../gen/agent_v1_pb'
import type { TextCompactionResult } from '../handlers/agent/compactionRuntime'
import type { HistoryEntry } from '../handlers/agent/historyManager'
import type { LLMStreamEvent } from '../handlers/llm/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeBlob } from '../handlers/agent/blob'
import { cacheBlob, resetBlobCacheForTests } from '../handlers/agent/blobStore'
import { executeTextCompaction } from '../handlers/agent/compactionRuntime'
import { emptyParsed } from '../handlers/agent/protocol/shared'
import { resolveProviderRuntime } from '../handlers/llm/providerRuntime'

const persistence = vi.hoisted(() => ({
  events: [] as string[],
  failBlobPersistence: false,
}))

vi.mock('../database/blobs', () => ({
  persistBlob: vi.fn(async (blobId: string) => {
    persistence.events.push(`blob:${blobId}`)
    if (persistence.failBlobPersistence)
      throw new Error('forced blob persistence failure')
  }),
}))

vi.mock('../database/checkpoints', () => ({
  persistConversationCheckpoint: vi.fn(async () => {
    persistence.events.push('checkpoint')
  }),
}))

function createHistoryEntry(
  role: 'system' | 'user' | 'assistant',
  content: string,
): HistoryEntry {
  const raw = { role, content }
  const blob = encodeBlob(raw)
  cacheBlob(blob.blobId, blob.blobData)
  return { blobId: blob.blobId, raw, message: { role, content } }
}

async function consumeCompaction(
  generator: AsyncGenerator<AgentServerMessage, TextCompactionResult | null, void>,
) {
  const frames: AgentServerMessage[] = []
  for (;;) {
    const next = await generator.next()
    if (next.done)
      return { frames, result: next.value }
    persistence.events.push(`frame:${next.value.message.case}`)
    frames.push(next.value)
  }
}

function createFixture() {
  const entries = [
    createHistoryEntry('system', 'stable system'),
    createHistoryEntry('user', '<user_info>stable configuration</user_info>'),
    createHistoryEntry('user', `first request ${'x'.repeat(1200)}`),
    createHistoryEntry('assistant', `first response ${'y'.repeat(1200)}`),
    createHistoryEntry('user', 'tail request'),
    createHistoryEntry('assistant', 'tail response'),
  ]
  const parsed = {
    ...emptyParsed(),
    modelId: 'gpt-5.4-medium',
    conversationId: 'compaction-cache-key',
    mode: 'AGENT_MODE_AGENT',
  }
  const providerRuntime = resolveProviderRuntime(parsed.modelId)
  const conversationTemplate = providerRuntime.prepareStreamRequest({
    messages: entries.map(entry => entry.message),
    conversationId: parsed.conversationId,
    requestPurpose: 'conversation',
    historyPrefixRelation: 'append-only',
    extraTools: [{
      name: 'test_tool',
      description: 'Stable test tool',
      inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
    }],
    thinkingOverride: { thinking: true, level: 'high' },
  })
  return {
    entries,
    parsed,
    providerRuntime,
    conversationTemplate,
    compactionPlan: {
      leading: entries.slice(0, 2),
      summarizeEntries: entries.slice(2, 4),
      keepTail: entries.slice(4),
    },
  }
}

beforeEach(() => {
  persistence.events = []
  persistence.failBlobPersistence = false
  resetBlobCacheForTests()
  vi.restoreAllMocks()
})

describe('prefix-preserving compaction runtime', () => {
  it('reuses the normal request key, tools and settings while appending only a summary instruction', async () => {
    const fixture = createFixture()
    let capturedRequest = fixture.conversationTemplate
    vi.spyOn(fixture.providerRuntime, 'streamPreparedRequest').mockImplementation(async function* (preparedRequest) {
      capturedRequest = preparedRequest
      yield { type: 'text_delta', text: 'Compact summary' } satisfies LLMStreamEvent
      yield {
        type: 'done',
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 10 },
      } satisfies LLMStreamEvent
    })

    let nextBlobId = 1
    const consumed = await consumeCompaction(executeTextCompaction({
      parsed: fixture.parsed,
      providerRuntime: fixture.providerRuntime,
      conversationTemplate: fixture.conversationTemplate,
      compactionPlan: fixture.compactionPlan,
      previousSummaryArchiveIds: [],
      turnBlobIds: [],
      currentUsedTokens: 10_000,
      contextTokenLimit: 200_000,
      readPaths: [],
      allocateBlobId: () => nextBlobId++,
    }))

    expect(consumed.result).not.toBeNull()
    expect(capturedRequest.request.promptCacheKey).toBe(fixture.conversationTemplate.request.promptCacheKey)
    expect(capturedRequest.request.tools).toEqual(fixture.conversationTemplate.request.tools)
    expect(capturedRequest.request.thinking).toBe(fixture.conversationTemplate.request.thinking)
    expect(capturedRequest.request.thinkingLevel).toBe(fixture.conversationTemplate.request.thinkingLevel)
    expect(capturedRequest.request.requestPurpose).toBe('compaction')
    expect(capturedRequest.request.messages.length)
      .toBeGreaterThan(fixture.conversationTemplate.request.messages.length)
    expect(capturedRequest.request.messages.slice(0, fixture.conversationTemplate.request.messages.length))
      .toEqual(fixture.conversationTemplate.request.messages)
    expect(String(capturedRequest.request.messages.at(-1)?.content)).toContain('<summarization_request>')
    expect(String(capturedRequest.request.messages.at(-1)?.content)).toContain('<preserved_tail_boundary>')
    expect(JSON.stringify(capturedRequest.request.messages)).not.toContain('<conversation_transcript>')
    expect(consumed.result?.newBlobIds.slice(0, fixture.compactionPlan.leading.length))
      .toEqual(fixture.compactionPlan.leading.map(entry => entry.blobId))
    expect(consumed.result?.newBlobIds.slice(-fixture.compactionPlan.keepTail.length))
      .toEqual(fixture.compactionPlan.keepTail.map(entry => entry.blobId))

    const checkpointPersistenceIndex = persistence.events.indexOf('checkpoint')
    const firstPublishedFrameIndex = persistence.events.findIndex(event => event.startsWith('frame:'))
    expect(checkpointPersistenceIndex).toBeGreaterThan(0)
    expect(firstPublishedFrameIndex).toBeGreaterThan(checkpointPersistenceIndex)
  })

  it('rejects provider tool calls and commits the bounded local fallback instead', async () => {
    const fixture = createFixture()
    vi.spyOn(fixture.providerRuntime, 'streamPreparedRequest').mockImplementation(async function* () {
      yield { type: 'text_delta', text: 'Do not trust this partial text' } satisfies LLMStreamEvent
      yield { type: 'tool_use_start', id: 'call-1', name: 'test_tool' } satisfies LLMStreamEvent
      yield { type: 'tool_use_done', id: 'call-1', arguments: '{}' } satisfies LLMStreamEvent
    })

    let nextBlobId = 1
    const consumed = await consumeCompaction(executeTextCompaction({
      parsed: fixture.parsed,
      providerRuntime: fixture.providerRuntime,
      conversationTemplate: fixture.conversationTemplate,
      compactionPlan: fixture.compactionPlan,
      previousSummaryArchiveIds: [],
      turnBlobIds: [],
      currentUsedTokens: 10_000,
      contextTokenLimit: 200_000,
      readPaths: [],
      allocateBlobId: () => nextBlobId++,
    }))

    expect(consumed.result?.summaryText).not.toContain('Do not trust this partial text')
    expect(consumed.result?.summaryText).toContain('first request')
  })

  it('retries an undersized large-history summary and keeps the more detailed result', async () => {
    const fixture = createFixture()
    const detailedSourceEntries = [
      createHistoryEntry('user', `Detailed source request ${'requirement-value '.repeat(12_000)}`),
      createHistoryEntry('assistant', `Detailed source result ${'diagnostic-evidence '.repeat(12_000)}`),
    ]
    const allEntries = [
      ...fixture.compactionPlan.leading,
      ...detailedSourceEntries,
      ...fixture.compactionPlan.keepTail,
    ]
    const conversationTemplate = fixture.providerRuntime.prepareStreamRequest({
      messages: allEntries.map(entry => entry.message),
      conversationId: fixture.parsed.conversationId,
      requestPurpose: 'conversation',
      historyPrefixRelation: 'append-only',
      thinkingOverride: { thinking: true, level: 'high' },
    })
    const preparedRequests: string[] = []
    let providerAttempt = 0
    vi.spyOn(fixture.providerRuntime, 'streamPreparedRequest').mockImplementation(async function* (preparedRequest) {
      providerAttempt++
      preparedRequests.push(String(preparedRequest.request.messages.at(-1)?.content))
      yield {
        type: 'text_delta',
        text: providerAttempt === 1
          ? 'Too short to preserve the source.'
          : `Detailed handoff ${'preserved-evidence '.repeat(6_000)}`,
      } satisfies LLMStreamEvent
      yield {
        type: 'done',
        stopReason: 'end_turn',
        usage: { inputTokens: 100, outputTokens: 10 },
      } satisfies LLMStreamEvent
    })

    let nextBlobId = 1
    const consumed = await consumeCompaction(executeTextCompaction({
      parsed: fixture.parsed,
      providerRuntime: fixture.providerRuntime,
      conversationTemplate,
      compactionPlan: {
        leading: fixture.compactionPlan.leading,
        summarizeEntries: detailedSourceEntries,
        keepTail: fixture.compactionPlan.keepTail,
      },
      previousSummaryArchiveIds: [],
      turnBlobIds: [],
      currentUsedTokens: 200_000,
      contextTokenLimit: 400_000,
      readPaths: [],
      allocateBlobId: () => nextBlobId++,
    }))

    expect(providerAttempt).toBe(2)
    expect(preparedRequests[0]).toContain('dense, high-fidelity handoff')
    expect(preparedRequests[1]).toContain('was rejected as too brief')
    expect(consumed.result?.summaryText).toContain('preserved-evidence')
    expect(consumed.result?.summaryText).not.toBe('Too short to preserve the source.')
  })

  it('refuses to send compaction when the latest provider request is not an exact prefix', async () => {
    const fixture = createFixture()
    const mismatchedTemplate = structuredClone(fixture.conversationTemplate)
    mismatchedTemplate.request.messages[0] = {
      ...mismatchedTemplate.request.messages[0]!,
      content: 'mutated system prefix',
    }
    const streamRequest = vi.spyOn(fixture.providerRuntime, 'streamPreparedRequest')

    let nextBlobId = 1
    const consumed = await consumeCompaction(executeTextCompaction({
      parsed: fixture.parsed,
      providerRuntime: fixture.providerRuntime,
      conversationTemplate: mismatchedTemplate,
      compactionPlan: fixture.compactionPlan,
      previousSummaryArchiveIds: [],
      turnBlobIds: [],
      currentUsedTokens: 10_000,
      contextTokenLimit: 200_000,
      readPaths: [],
      allocateBlobId: () => nextBlobId++,
    }))

    expect(consumed.result).toBeNull()
    expect(streamRequest).not.toHaveBeenCalled()
  })

  it('publishes no compacted checkpoint when direct blob persistence fails', async () => {
    const fixture = createFixture()
    persistence.failBlobPersistence = true
    vi.spyOn(fixture.providerRuntime, 'streamPreparedRequest').mockImplementation(async function* () {
      yield { type: 'text_delta', text: 'Compact summary' } satisfies LLMStreamEvent
    })

    let nextBlobId = 1
    await expect(consumeCompaction(executeTextCompaction({
      parsed: fixture.parsed,
      providerRuntime: fixture.providerRuntime,
      conversationTemplate: fixture.conversationTemplate,
      compactionPlan: fixture.compactionPlan,
      previousSummaryArchiveIds: [],
      turnBlobIds: [],
      currentUsedTokens: 10_000,
      contextTokenLimit: 200_000,
      readPaths: [],
      allocateBlobId: () => nextBlobId++,
    }))).rejects.toThrow('forced blob persistence failure')

    expect(persistence.events).not.toContain('checkpoint')
    expect(persistence.events.some(event => event.startsWith('frame:'))).toBe(false)
  })
})
