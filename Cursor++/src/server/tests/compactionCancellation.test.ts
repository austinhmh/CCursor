import type { PreparedProviderRequest, ProviderRuntime } from '../handlers/llm/providerRuntime'
import type { LLMMessage, LLMStreamEvent } from '../handlers/llm/types'
import { expect, it } from 'vitest'
import { executeTextCompaction } from '../handlers/agent/compactionRuntime'
import { emptyParsed } from '../handlers/agent/protocol/shared'
import { createEphemeralSession, pushSessionMessage } from '../handlers/agent/session'
import { AgentRunAbortedError } from '../handlers/agent/wait'

it('stops a running summary as soon as the client cancels and closes the upstream stream', async () => {
  const session = createEphemeralSession('compaction-cancel')
  const historyMessage: LLMMessage = { role: 'user', content: 'Long earlier discussion that should be summarized.' }
  const conversationTemplate = {
    conversation: { normalizedMessages: [historyMessage], semanticTurns: [] },
    request: { model: 'claude-test', messages: [historyMessage] },
  } as PreparedProviderRequest
  let providerStreamCount = 0
  let upstreamStreamClosed = false
  const providerRuntime = {
    model: 'claude-test',
    prepareCompactionRequest: () => ({
      ...conversationTemplate,
      request: { ...conversationTemplate.request, messages: [historyMessage, { role: 'user', content: 'Summarize.' }] },
    }),
    async* streamPreparedRequest(): AsyncIterable<LLMStreamEvent> {
      providerStreamCount++
      try {
        yield { type: 'text_delta', text: 'partial summary' }
        session.cancelledReason = 'user_stopped_generation'
        yield { type: 'text_delta', text: ' that the user no longer wants' }
        yield { type: 'text_delta', text: ' and must never be requested' }
      }
      finally {
        upstreamStreamClosed = true
      }
    },
  } as unknown as ProviderRuntime

  const parsed = emptyParsed()
  parsed.conversationId = 'compaction-cancel'
  const compaction = executeTextCompaction({
    parsed,
    providerRuntime,
    conversationTemplate,
    compactionPlan: {
      leading: [],
      summarizeEntries: [{ blobId: 'history-1', raw: {}, message: historyMessage }],
      keepTail: [],
    } as never,
    previousSummaryArchiveIds: [],
    turnBlobIds: [],
    currentUsedTokens: 100_000,
    contextTokenLimit: 200_000,
    readPaths: [],
    allocateBlobId: () => 1,
    session,
  })

  await expect((async () => {
    for await (const frame of compaction)
      void frame
  })()).rejects.toBeInstanceOf(AgentRunAbortedError)
  expect(upstreamStreamClosed).toBe(true)
  expect(providerStreamCount).toBe(1)
})

it('closes a summary request parked on a silent upstream as soon as cancelAction arrives', async () => {
  const session = createEphemeralSession('compaction-silent-cancel')
  const historyMessage: LLMMessage = { role: 'user', content: 'Long earlier discussion that should be summarized.' }
  const conversationTemplate = {
    conversation: { normalizedMessages: [historyMessage], semanticTurns: [] },
    request: { model: 'claude-test', messages: [historyMessage] },
  } as PreparedProviderRequest
  let upstreamSignal: AbortSignal | undefined
  let markUpstreamParked!: () => void
  const upstreamParked = new Promise<void>((resolve) => {
    markUpstreamParked = resolve
  })
  const providerRuntime = {
    model: 'claude-test',
    prepareCompactionRequest: () => ({
      ...conversationTemplate,
      request: { ...conversationTemplate.request, messages: [historyMessage, { role: 'user', content: 'Summarize.' }] },
    }),
    async* streamPreparedRequest(_preparedRequest: PreparedProviderRequest, signal?: AbortSignal): AsyncIterable<LLMStreamEvent> {
      upstreamSignal = signal
      markUpstreamParked()
      // 模拟静默思考: 只有 abort 能让上游结束等待
      await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }))
      yield { type: 'text_delta', text: 'late summary after the abort' }
    },
  } as unknown as ProviderRuntime

  const parsed = emptyParsed()
  parsed.conversationId = 'compaction-silent-cancel'
  const compaction = executeTextCompaction({
    parsed,
    providerRuntime,
    conversationTemplate,
    compactionPlan: {
      leading: [],
      summarizeEntries: [{ blobId: 'history-1', raw: {}, message: historyMessage }],
      keepTail: [],
    } as never,
    previousSummaryArchiveIds: [],
    turnBlobIds: [],
    currentUsedTokens: 100_000,
    contextTokenLimit: 200_000,
    readPaths: [],
    allocateBlobId: () => 1,
    session,
  })
  const compactionRun = (async () => {
    for await (const frame of compaction)
      void frame
  })()

  await upstreamParked
  pushSessionMessage(session, { conversationAction: { cancelAction: { reason: 'new_message_submitted' } } })
  expect(upstreamSignal?.aborted).toBe(true)
  await expect(compactionRun).rejects.toBeInstanceOf(AgentRunAbortedError)
})
