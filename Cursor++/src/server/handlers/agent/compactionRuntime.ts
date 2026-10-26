import type { AgentServerMessage } from '../../gen/agent_v1_pb'
import type { PreparedProviderRequest, ProviderRuntime } from '../llm/providerRuntime'
import type { LLMMessage } from '../llm/types'
import { workspaceUris, type ParsedRunRequest } from './protocol'
import type { CompactionPlan } from './compactionStrategy'
import { isSessionCancelled, type AgentSession } from './session'
import { throwIfSessionCancelled } from './wait'
import { persistBlob } from '../../database/blobs'
import { persistConversationCheckpoint } from '../../database/checkpoints'
import { logger } from '../../logger'
import {
  createCompactionArtifacts,
  estimateMessagesTokens,
  formatMessageForSummary,
} from './compactionStrategy'
import { extractPlainTextContent, hydrateHistoryEntries } from './historyManager'
import { buildSummaryAppendInstruction, calculateSummaryQualityTargets } from './summaryPrompt'
import { checkpoint, heartbeat, kvMessage, summary } from './stream'
import { countTokens } from './tokenCounter'
import { clampTokenDetails } from './usage'

const LEADING_DASH_RE = /^-\s*/

export interface TextCompactionResult {
  newBlobIds: string[]
  newSummaryArchiveIds: string[]
  newUsedTokens: number
  newMessages: LLMMessage[]
  summaryText: string
}

function buildLocalSummary(compactionPlan: CompactionPlan, targetSummaryTokens: number): string {
  const formattedMessages = compactionPlan.summarizeEntries
    .map(entry => formatMessageForSummary(entry.message).trim())
    .filter(Boolean)
  if (formattedMessages.length === 0)
    return '- Prior conversation compacted.'

  const maximumSummaryCharacters = Math.max(4_000, targetSummaryTokens * 4)
  const perMessageCharacterBudget = Math.max(
    256,
    Math.min(4_096, Math.floor(maximumSummaryCharacters / formattedMessages.length)),
  )
  const excerpts = formattedMessages.map((message, messageIndex) => {
    if (message.length <= perMessageCharacterBudget)
      return `### Stored message ${messageIndex + 1}\n${message}`

    const prefixLength = Math.floor(perMessageCharacterBudget * 0.65)
    const suffixLength = perMessageCharacterBudget - prefixLength
    return `### Stored message ${messageIndex + 1}\n${message.slice(0, prefixLength)}\n[...middle omitted by deterministic fallback...]\n${message.slice(-suffixLength)}`
  })

  return `Provider summary was unavailable. The following deterministic excerpts preserve coverage across all compacted messages.\n\n${excerpts.join('\n\n')}`
    .slice(0, maximumSummaryCharacters)
}

function hasExactMessagePrefix(
  expectedPrefix: LLMMessage[],
  messages: LLMMessage[],
): boolean {
  if (messages.length < expectedPrefix.length)
    return false
  return expectedPrefix.every((expectedMessage, messageIndex) =>
    JSON.stringify(messages[messageIndex]) === JSON.stringify(expectedMessage))
}

export async function* executeTextCompaction(options: {
  parsed: ParsedRunRequest
  providerRuntime: ProviderRuntime
  conversationTemplate: PreparedProviderRequest
  compactionPlan: CompactionPlan
  previousSummaryArchiveIds: string[]
  turnBlobIds: string[]
  currentUsedTokens: number
  contextTokenLimit: number
  readPaths: string[]
  clientSupportsDynamicProfile?: boolean
  allocateBlobId: () => number
  session?: AgentSession | null
}): AsyncGenerator<AgentServerMessage, TextCompactionResult | null, void> {
  const fullHistoryMessages = [
    ...options.compactionPlan.leading,
    ...options.compactionPlan.summarizeEntries,
    ...options.compactionPlan.keepTail,
  ].map(entry => entry.message)
  const preservedTailFirstMessage = options.compactionPlan.keepTail[0]?.message
  const summarizedSourceText = options.compactionPlan.summarizeEntries
    .map(entry => formatMessageForSummary(entry.message))
    .filter(Boolean)
    .join('\n\n')
  const qualityTargets = calculateSummaryQualityTargets(countTokens(summarizedSourceText))
  const previousProviderMessages = options.conversationTemplate.request.messages
  const maximumProviderAttempts = qualityTargets.minimumSummaryTokens > 0 ? 2 : 1
  let bestProviderSummaryText = ''
  let bestProviderSummaryTokens = 0

  for (let attemptIndex = 0; attemptIndex < maximumProviderAttempts; attemptIndex++) {
    if (options.session)
      throwIfSessionCancelled(options.session)
    const summaryInstruction = buildSummaryAppendInstruction({
      preservedTailMessageCount: options.compactionPlan.keepTail.length,
      preservedTailFirstMessage: preservedTailFirstMessage
        ? extractPlainTextContent(preservedTailFirstMessage)
        : undefined,
      summarizedMessageCount: options.compactionPlan.summarizeEntries.length,
      qualityTargets,
      ...(attemptIndex > 0
        ? { retryAfterShortSummaryTokens: bestProviderSummaryTokens }
        : {}),
    })
    const preparedSummaryRequest = options.providerRuntime.prepareCompactionRequest({
      historyMessages: fullHistoryMessages,
      summaryInstruction,
      conversationTemplate: options.conversationTemplate,
    })
    if (!hasExactMessagePrefix(previousProviderMessages, preparedSummaryRequest.request.messages)) {
      logger.warn({
        conversationId: options.parsed.conversationId,
        previousProviderMessageCount: previousProviderMessages.length,
        compactionMessageCount: preparedSummaryRequest.request.messages.length,
        attempt: attemptIndex + 1,
      }, '[COMPACTION] skipped because latest provider request is not an exact prefix')
      return null
    }
    logger.info({
      conversationId: options.parsed.conversationId,
      previousProviderMessageCount: previousProviderMessages.length,
      compactionMessageCount: preparedSummaryRequest.request.messages.length,
      preservedTailMessageCount: options.compactionPlan.keepTail.length,
      summarizedMessageCount: options.compactionPlan.summarizeEntries.length,
      sourceTokenEstimate: qualityTargets.sourceTokenEstimate,
      minimumSummaryTokens: qualityTargets.minimumSummaryTokens,
      targetSummaryTokens: qualityTargets.targetSummaryTokens,
      attempt: attemptIndex + 1,
      fullPreviousRequestPrefixPreserved: true,
    }, '[COMPACTION] provider request prefix validated')

    let providerSummaryText = ''
    let providerAttemptHadToolCall = false
    let lastHeartbeatTime = Date.now()
    const summaryUpstreamAbortController = new AbortController()
    // 这里直接 for-await provider 流, 没有心跳唤醒循环: 上游静默时收到 cancelAction,
    // 要等下一个事件才会走到下面的取消检查, 所以由监听器在中断到达时立即关闭上游。
    // 监听器每来一条上行消息都会触发, 只在 cancelAction 已记录时 abort
    const abortSummaryOnCancel = (): void => {
      if (options.session && isSessionCancelled(options.session))
        summaryUpstreamAbortController.abort()
    }
    options.session?.listeners.add(abortSummaryOnCancel)
    try {
      const summaryStream = options.providerRuntime.streamPreparedRequest(preparedSummaryRequest, summaryUpstreamAbortController.signal)
      for await (const event of summaryStream) {
        // 抛出会让 for-await 关闭 provider 流，上游 HTTP 请求随之中止，不再继续计费
        if (options.session)
          throwIfSessionCancelled(options.session)
        if (event.type === 'text_delta')
          providerSummaryText += event.text
        if (event.type === 'tool_use_start' || event.type === 'tool_use_done')
          providerAttemptHadToolCall = true
        if (Date.now() - lastHeartbeatTime >= 4000) {
          yield heartbeat()
          lastHeartbeatTime = Date.now()
        }
      }
    }
    catch (error) {
      // 客户端中断不是 provider 失败，不能吞掉后进入下一次重试
      if (options.session)
        throwIfSessionCancelled(options.session)
      logger.warn({
        conversationId: options.parsed.conversationId,
        attempt: attemptIndex + 1,
        error: error instanceof Error ? error.message : String(error),
      }, '[COMPACTION] provider summary attempt failed')
      continue
    }
    finally {
      options.session?.listeners.delete(abortSummaryOnCancel)
      summaryUpstreamAbortController.abort()
    }

    if (providerAttemptHadToolCall) {
      logger.warn({
        conversationId: options.parsed.conversationId,
        attempt: attemptIndex + 1,
      }, '[COMPACTION] provider attempted a tool call; rejecting summary attempt')
      continue
    }

    const candidateSummary = providerSummaryText.trim()
    const candidateSummaryTokens = countTokens(candidateSummary)
    if (candidateSummaryTokens > bestProviderSummaryTokens) {
      bestProviderSummaryText = candidateSummary
      bestProviderSummaryTokens = candidateSummaryTokens
    }
    if (candidateSummary && candidateSummaryTokens >= qualityTargets.minimumSummaryTokens)
      break

    logger.warn({
      conversationId: options.parsed.conversationId,
      attempt: attemptIndex + 1,
      sourceTokenEstimate: qualityTargets.sourceTokenEstimate,
      summaryTokens: candidateSummaryTokens,
      minimumSummaryTokens: qualityTargets.minimumSummaryTokens,
      willRetry: attemptIndex + 1 < maximumProviderAttempts,
    }, '[COMPACTION] provider summary was below the detail threshold')
  }

  if (options.session)
    throwIfSessionCancelled(options.session)
  let summaryText = bestProviderSummaryText
  if (!summaryText)
    summaryText = buildLocalSummary(options.compactionPlan, qualityTargets.targetSummaryTokens)

  logger.info({
    conversationId: options.parsed.conversationId,
    sourceTokenEstimate: qualityTargets.sourceTokenEstimate,
    summaryTokens: countTokens(summaryText),
    minimumSummaryTokens: qualityTargets.minimumSummaryTokens,
    targetSummaryTokens: qualityTargets.targetSummaryTokens,
    usedLocalFallback: bestProviderSummaryText.length === 0,
  }, '[COMPACTION] summary quality measured')

  const artifacts = createCompactionArtifacts({
    plan: options.compactionPlan,
    summaryText,
    previousSummaryArchiveIds: options.previousSummaryArchiveIds,
    promptSupportsMcpAuth: options.parsed.supportsMcpAuth,
    clientSupportsDynamicProfile: options.clientSupportsDynamicProfile,
    providerTools: options.conversationTemplate.request.tools ?? [],
  })
  const compactedTokenDetails = clampTokenDetails(
    estimateMessagesTokens([
      ...options.compactionPlan.leading.map(entry => entry.message),
      { role: 'assistant', content: `Previous conversation summary:\n${artifacts.summaryText}` },
      ...options.compactionPlan.keepTail.map(entry => entry.message),
    ]),
    options.contextTokenLimit,
  )
  if (compactedTokenDetails.usedTokens >= options.currentUsedTokens) {
    logger.warn({
      conversationId: options.parsed.conversationId,
      previousUsedTokens: options.currentUsedTokens,
      compactedUsedTokens: compactedTokenDetails.usedTokens,
    }, '[COMPACTION] summary produced no token reduction; keeping previous checkpoint')
    return null
  }

  const expectedRootBlobIds = [
    ...options.compactionPlan.leading.map(entry => entry.blobId),
    artifacts.summaryBlobId,
    ...options.compactionPlan.keepTail.map(entry => entry.blobId),
  ]
  if (JSON.stringify(artifacts.nextRootBlobIds) !== JSON.stringify(expectedRootBlobIds)) {
    throw new Error('compaction_history_invalid: compacted roots do not preserve the planned leading and tail roots')
  }
  const compactedEntries = hydrateHistoryEntries(artifacts.nextRootBlobIds)
  if (compactedEntries.length !== artifacts.nextRootBlobIds.length)
    throw new Error('compaction_history_invalid: compacted root could not be restored')

  await persistBlob(artifacts.summaryBlobId, artifacts.summaryBlobData)
  await Promise.all(artifacts.archiveBlobs.map(archiveBlob =>
    persistBlob(archiveBlob.blobId, archiveBlob.blobData)))
  await persistConversationCheckpoint({
    kind: 'committed',
    conversationId: options.parsed.conversationId,
    rootBlobIds: artifacts.nextRootBlobIds,
    turnBlobIds: options.turnBlobIds,
    summaryArchiveIds: artifacts.nextSummaryArchiveIds,
    tokenDetails: compactedTokenDetails,
    mode: options.parsed.mode,
    updatedAt: Date.now(),
  })

  yield summary(summaryText)
  yield kvMessage(
    options.allocateBlobId(),
    artifacts.summaryBlobId,
    artifacts.summaryBlobData,
    'native-json',
  )
  for (const archiveBlob of artifacts.archiveBlobs) {
    yield kvMessage(
      options.allocateBlobId(),
      archiveBlob.blobId,
      archiveBlob.blobData,
      'binary',
      archiveBlob.blobDataRaw,
    )
  }
  yield checkpoint(
    artifacts.nextRootBlobIds,
    compactedTokenDetails.usedTokens,
    compactedTokenDetails.maxTokens,
    options.parsed.mode,
    undefined,
    {
      turnBlobIds: options.turnBlobIds,
      summaryArchiveIds: artifacts.nextSummaryArchiveIds,
      workspaceUris: workspaceUris(options.parsed),
      readPaths: options.readPaths,
      modelName: options.providerRuntime.model,
      gitRepos: options.parsed.gitRepos?.map(repository => ({
        path: repository.path,
        branchName: repository.branchName,
      })),
    },
  )

  logger.info({
    conversationId: options.parsed.conversationId,
    previousUsedTokens: options.currentUsedTokens,
    compactedUsedTokens: compactedTokenDetails.usedTokens,
    previousArchiveCount: options.previousSummaryArchiveIds.length,
    nextArchiveCount: artifacts.nextSummaryArchiveIds.length,
  }, '[COMPACTION] committed prefix-preserving text summary')

  return {
    newBlobIds: artifacts.nextRootBlobIds,
    newSummaryArchiveIds: artifacts.nextSummaryArchiveIds,
    newUsedTokens: compactedTokenDetails.usedTokens,
    newMessages: compactedEntries.map(entry => entry.message),
    summaryText,
  }
}
