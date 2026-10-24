import type { FastifyInstance } from 'fastify'
import type {
  AgentClientMessage,
  AgentServerMessage,
  ConversationStateStructure,
  InteractionQuery,
  InteractionResponse,
  RequestContext,
} from '../gen/agent_v1_pb'
import type { OpenAIResponsesObservation } from '../handlers/llm/openai-responses'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { createClient } from '@connectrpc/connect'
import { fastifyConnectPlugin } from '@connectrpc/connect-fastify'
import { createConnectTransport } from '@connectrpc/connect-node'
import Fastify from 'fastify'
import { expect, it } from 'vitest'
import { flattenModels, loadProviders, resetProvidersCacheForTests } from '../config/providersStore'
import { loadPersistedBlob } from '../database/blobs'
import { getPersistedConversationCheckpoint } from '../database/checkpoints'
import {
  closeAgentDatabase,
  initDatabase,
  resetAgentDatabaseForTests,
} from '../database/sqlite'
import {
  AgentClientMessageSchema,
  AgentMode,
  AgentRunRequestSchema,
  AgentService,
  AskQuestionInteractionResponseSchema,
  AskQuestionResultSchema,
  AskQuestionSuccess_AnswerSchema,
  AskQuestionSuccessSchema,
  ConversationActionSchema,
  ConversationStateStructureSchema,
  ConversationStepSchema,
  ConversationTurnStructureSchema,
  CursorRuleSchema,
  InteractionResponseSchema,
  RequestContextEnvSchema,
  RequestContextSchema,
  RequestedModelSchema,
  SummarizeActionSchema,
  UserMessageActionSchema,
  UserMessageSchema,
} from '../gen/agent_v1_pb'
import { BidiService } from '../gen/aiserver_v1_pb'
import { blobIdFromWireBytes } from '../handlers/agent/blob'
import { resetBlobCacheForTests } from '../handlers/agent/blobStore'
import {
  setOpenAIResponsesObserverForTests,
} from '../handlers/llm/openai-responses'
import { resetPromptCacheDiagnosticsForTests } from '../handlers/llm/promptCacheDiagnostics'
import { resetProviderInstanceCache } from '../handlers/llm/providerRuntime'
import registerAgentService, { setQueuedFollowUpGraceForTests } from '../services/core/AgentService'
import registerBidiService from '../services/core/BidiService'

interface CompletedOpenAIObservation {
  sequence: number
  requestPurpose?: OpenAIResponsesObservation['requestPurpose']
  request: Extract<OpenAIResponsesObservation, { phase: 'request' }>['request']
  inputTokens: number
  outputTokens: number
  cachedTokens: number
}

interface RunningServer {
  instance: FastifyInstance
  baseUrl: string
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds))
}

function blobKey(identifier: Uint8Array): string {
  return Buffer.from(identifier).toString('base64')
}

function createLiveRequestContext(params: {
  projectDirectory: string
  stableRule?: string
  rulesInfoComplete: boolean
  osVersion: string
  mcpServerIdentifier: string
  supportsMcpAuth?: boolean
}): RequestContext {
  return create(RequestContextSchema, {
    rules: params.stableRule
      ? [create(CursorRuleSchema, { content: params.stableRule })]
      : [],
    env: create(RequestContextEnvSchema, {
      osVersion: params.osVersion,
      shell: 'zsh',
      workspacePaths: [],
      projectFolder: params.projectDirectory,
      terminalsFolder: join(params.projectDirectory, 'terminals'),
      agentTranscriptsFolder: join(params.projectDirectory, 'transcripts'),
    }),
    tools: [],
    mcpInstructions: [],
    gitRepos: [],
    customSubagents: [],
    agentSkills: [],
    rulesInfoComplete: params.rulesInfoComplete,
    envInfoComplete: true,
    mcpInfoComplete: true,
    agentSkillsInfoComplete: true,
    customSubagentsInfoComplete: true,
    mcpFileSystemInfoComplete: true,
    gitRepoInfoComplete: true,
    gitStatusInfoComplete: true,
    webSearchEnabled: false,
    webFetchEnabled: false,
    readLintsEnabled: true,
    supportsMcpAuth: params.supportsMcpAuth,
    mcpMetaToolOptions: {
      enabled: true,
      mcpDescriptors: [{
        serverName: params.mcpServerIdentifier,
        serverIdentifier: params.mcpServerIdentifier,
        tools: [{ toolName: 'search' }],
      }],
    },
  })
}

function createUserRunMessage(params: {
  conversationId: string
  conversationState?: ConversationStateStructure
  messageId: string
  modelId: string
  requestContext?: RequestContext
  text: string
}): AgentClientMessage {
  return create(AgentClientMessageSchema, {
    message: {
      case: 'runRequest',
      value: create(AgentRunRequestSchema, {
        conversationId: params.conversationId,
        conversationState: params.conversationState,
        requestedModel: create(RequestedModelSchema, { modelId: params.modelId }),
        clientSupportsPromptContextUsageRpc: true,
        action: create(ConversationActionSchema, {
          action: {
            case: 'userMessageAction',
            value: create(UserMessageActionSchema, {
              userMessage: create(UserMessageSchema, {
                text: params.text,
                messageId: params.messageId,
                mode: AgentMode.AGENT,
              }),
              requestContext: params.requestContext,
            }),
          },
        }),
      }),
    },
  })
}

function createSummarizeRunMessage(params: {
  conversationId: string
  conversationState: ConversationStateStructure
  modelId: string
}): AgentClientMessage {
  return create(AgentClientMessageSchema, {
    message: {
      case: 'runRequest',
      value: create(AgentRunRequestSchema, {
        conversationId: params.conversationId,
        conversationState: params.conversationState,
        requestedModel: create(RequestedModelSchema, { modelId: params.modelId }),
        clientSupportsPromptContextUsageRpc: true,
        action: create(ConversationActionSchema, {
          action: {
            case: 'summarizeAction',
            value: create(SummarizeActionSchema),
          },
        }),
      }),
    },
  })
}

function createBlobResponse(id: number, blobData: Uint8Array): AgentClientMessage {
  return create(AgentClientMessageSchema, {
    message: {
      case: 'kvClientMessage',
      value: {
        id,
        message: {
          case: 'getBlobResult',
          value: { blobData },
        },
      },
    },
  })
}

function createAskQuestionResponse(query: InteractionQuery): InteractionResponse | undefined {
  if (query.query.case !== 'askQuestionInteractionQuery')
    return undefined
  return create(InteractionResponseSchema, {
    id: query.id,
    result: {
      case: 'askQuestionInteractionResponse',
      value: create(AskQuestionInteractionResponseSchema, {
        result: create(AskQuestionResultSchema, {
          result: {
            case: 'success',
            value: create(AskQuestionSuccessSchema, {
              answers: [create(AskQuestionSuccess_AnswerSchema, {
                questionId: 'live_cache_probe',
                selectedOptionIds: ['continue'],
              })],
            }),
          },
        }),
      }),
    },
  })
}

function createInteractionMessage(response: InteractionResponse): AgentClientMessage {
  return create(AgentClientMessageSchema, {
    message: {
      case: 'interactionResponse',
      value: response,
    },
  })
}

function createPreCompactHookResponse(id: number, execId: string): AgentClientMessage {
  return create(AgentClientMessageSchema, {
    message: {
      case: 'execClientMessage',
      value: {
        id,
        execId,
        message: {
          case: 'executeHookResult',
          value: {
            response: {
              response: {
                case: 'preCompact',
                value: {},
              },
            },
          },
        },
      },
    },
  })
}

async function startLiveAgentServer(): Promise<RunningServer> {
  setQueuedFollowUpGraceForTests(0)
  const instance = Fastify({ logger: false })
  await instance.register(fastifyConnectPlugin, {
    routes(router) {
      registerAgentService(router)
      registerBidiService(router)
    },
  })
  const baseUrl = await instance.listen({ host: '127.0.0.1', port: 0 })
  return { instance, baseUrl }
}

async function appendAgentMessage(
  bidiClient: ReturnType<typeof createClient<typeof BidiService>>,
  requestId: string,
  appendSeqno: bigint,
  message: AgentClientMessage,
): Promise<void> {
  await bidiClient.bidiAppend({
    requestId: { requestId },
    data: Buffer.from(toBinary(AgentClientMessageSchema, message)).toString('hex'),
    appendSeqno,
  })
}

async function sendLiveRun(params: {
  baseUrl: string
  clientBlobs: Map<string, Uint8Array>
  message: AgentClientMessage
  interactionDelayMs?: number
}): Promise<AgentServerMessage[]> {
  const transport = createConnectTransport({
    baseUrl: params.baseUrl,
    httpVersion: '1.1',
    useBinaryFormat: true,
    defaultTimeoutMs: 600_000,
  })
  const agentClient = createClient(AgentService, transport)
  const bidiClient = createClient(BidiService, transport)
  const requestId = `live-agent-cache-${randomUUID()}`
  let appendSeqno = 0n
  const stream = agentClient.runSSE({ requestId })
  await appendAgentMessage(bidiClient, requestId, appendSeqno++, params.message)

  const frames: AgentServerMessage[] = []
  for await (const frame of stream) {
    frames.push(frame)

    if (frame.message.case === 'kvServerMessage'
      && frame.message.value.message.case === 'setBlobArgs') {
      const blob = frame.message.value.message.value
      expect(blob.blobId).toHaveLength(32)
      expect(Buffer.from(blob.blobId)).toEqual(createHash('sha256').update(blob.blobData).digest())
      params.clientBlobs.set(blobKey(blob.blobId), blob.blobData)
      continue
    }

    if (frame.message.case === 'kvServerMessage'
      && frame.message.value.message.case === 'getBlobArgs') {
      const blobData = params.clientBlobs.get(blobKey(frame.message.value.message.value.blobId))
      if (!blobData)
        throw new Error('Live client cannot resolve a requested conversation blob')
      await appendAgentMessage(
        bidiClient,
        requestId,
        appendSeqno++,
        createBlobResponse(frame.message.value.id, blobData),
      )
      continue
    }

    if (frame.message.case === 'interactionQuery') {
      const response = createAskQuestionResponse(frame.message.value)
      if (!response)
        throw new Error('Live cache test received an unexpected interaction type')
      if (params.interactionDelayMs)
        await sleep(params.interactionDelayMs)
      await appendAgentMessage(
        bidiClient,
        requestId,
        appendSeqno++,
        createInteractionMessage(response),
      )
      continue
    }

    if (frame.message.case === 'execServerMessage'
      && frame.message.value.message.case === 'executeHookArgs') {
      await appendAgentMessage(
        bidiClient,
        requestId,
        appendSeqno++,
        createPreCompactHookResponse(frame.message.value.id, frame.message.value.execId),
      )
    }
  }
  return frames
}

function acceptAndValidateFrames(
  frames: AgentServerMessage[],
  clientBlobs: Map<string, Uint8Array>,
): ConversationStateStructure {
  const checkpointFrame = [...frames].reverse().find(frame => frame.message.case === 'conversationCheckpointUpdate')
  if (checkpointFrame?.message.case !== 'conversationCheckpointUpdate')
    throw new Error('Live AgentService run did not produce a conversation checkpoint')

  const conversationState = checkpointFrame.message.value
  for (const rootIdentifier of conversationState.rootPromptMessagesJson) {
    const rootBytes = clientBlobs.get(blobKey(rootIdentifier))
    if (!rootBytes)
      throw new Error('Live AgentService checkpoint references an unavailable root blob')
    expect(Buffer.from(rootIdentifier)).toEqual(createHash('sha256').update(rootBytes).digest())
    expect(() => JSON.parse(Buffer.from(rootBytes).toString('utf8'))).not.toThrow()
  }

  for (const turnIdentifier of conversationState.turns) {
    const turnBytes = clientBlobs.get(blobKey(turnIdentifier))
    if (!turnBytes)
      throw new Error('Live AgentService checkpoint references an unavailable turn blob')
    const turn = fromBinary(ConversationTurnStructureSchema, turnBytes)
    if (turn.turn.case !== 'agentConversationTurn')
      throw new Error('Live AgentService checkpoint contains an invalid turn')

    const userBytes = clientBlobs.get(blobKey(turn.turn.value.userMessage))
    if (!userBytes)
      throw new Error('Live AgentService turn references an unavailable user blob')
    expect(() => fromBinary(UserMessageSchema, userBytes)).not.toThrow()

    for (const stepIdentifier of turn.turn.value.steps) {
      const stepBytes = clientBlobs.get(blobKey(stepIdentifier))
      if (!stepBytes)
        throw new Error('Live AgentService turn references an unavailable step blob')
      expect(fromBinary(ConversationStepSchema, stepBytes).message.case).toBeTruthy()
    }
  }
  return conversationState
}

function createLegacyProviderSurfaceCheckpoint(
  conversationState: ConversationStateStructure,
  clientBlobs: Map<string, Uint8Array>,
): ConversationStateStructure {
  const systemIdentifier = conversationState.rootPromptMessagesJson[0]
  if (!systemIdentifier)
    throw new Error('Live AgentService checkpoint has no system root')
  const systemBytes = clientBlobs.get(blobKey(systemIdentifier))
  if (!systemBytes)
    throw new Error('Live AgentService system root is unavailable')

  const systemRoot = JSON.parse(Buffer.from(systemBytes).toString('utf8')) as Record<string, unknown>
  const providerOptions = systemRoot.providerOptions as Record<string, unknown> | undefined
  const cursorOptions = providerOptions?.cursor as Record<string, unknown> | undefined
  if (cursorOptions) {
    delete cursorOptions.promptSchemaEpoch
    delete cursorOptions.cursorDynamicToolNames
    delete cursorOptions.cursorDynamicProfileEnabled
    delete cursorOptions.providerTools
    delete cursorOptions.providerSurfaceEpoch
  }
  const legacySystemBytes = Buffer.from(JSON.stringify(systemRoot), 'utf8')
  const legacySystemIdentifier = createHash('sha256').update(legacySystemBytes).digest()
  clientBlobs.set(blobKey(legacySystemIdentifier), legacySystemBytes)

  return create(ConversationStateStructureSchema, {
    ...conversationState,
    rootPromptMessagesJson: [
      legacySystemIdentifier,
      ...conversationState.rootPromptMessagesJson.slice(1),
    ],
  })
}

async function waitForPersistedCheckpoint(
  conversationId: string,
  conversationState: ConversationStateStructure,
): Promise<void> {
  const expectedRootBlobIds = conversationState.rootPromptMessagesJson.map(blobIdFromWireBytes)
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const checkpoint = await getPersistedConversationCheckpoint(conversationId)
    const rootsMatch = checkpoint
      && JSON.stringify(checkpoint.rootBlobIds) === JSON.stringify(expectedRootBlobIds)
    if (rootsMatch) {
      const persistedRoots = await Promise.all(expectedRootBlobIds.map(loadPersistedBlob))
      if (persistedRoots.every(blobData => blobData !== undefined))
        return
    }
    await sleep(50)
  }
  throw new Error('Live AgentService checkpoint and roots were not durably persisted before restart')
}

function countCacheBreakpoints(request: CompletedOpenAIObservation['request']): number {
  return JSON.stringify(request).match(/prompt_cache_breakpoint/g)?.length ?? 0
}

function expectStableRequestSurface(
  previous: CompletedOpenAIObservation,
  current: CompletedOpenAIObservation,
): void {
  expect(current.request.model).toBe(previous.request.model)
  expect(current.request.instructions).toBe(previous.request.instructions)
  expect(current.request.tools).toEqual(previous.request.tools)
  expect(current.request.reasoning).toEqual(previous.request.reasoning)
  expect(current.request.include).toEqual(previous.request.include)
  expect(current.request.service_tier).toEqual(previous.request.service_tier)
  expect(current.request.prompt_cache_key).toBe(previous.request.prompt_cache_key)
  expect(current.request.prompt_cache_options).toEqual(previous.request.prompt_cache_options)
}

function expectInputPrefix(
  previous: CompletedOpenAIObservation,
  current: CompletedOpenAIObservation,
): void {
  if (!Array.isArray(previous.request.input) || !Array.isArray(current.request.input))
    throw new Error('Live AgentService cache test expected array-form Responses input')
  expect(current.request.input.slice(0, previous.request.input.length)).toEqual(previous.request.input)
}

it.skipIf(process.env.CCURSOR_LIVE_AGENT_PROMPT_CACHE_E2E !== '1')(
  'preserves real GPT-5.6 cache reuse across tool rounds, service restarts and explicit compaction',
  async () => {
    const previousDatabasePath = process.env.BYOK_AGENT_DB_PATH
    const databaseDirectory = mkdtempSync(join(tmpdir(), 'ccursor-live-agent-cache-'))
    process.env.BYOK_AGENT_DB_PATH = join(databaseDirectory, 'history.sqlite')
    const clientBlobs = new Map<string, Uint8Array>()
    const observationsBySequence = new Map<number, Partial<CompletedOpenAIObservation>>()
    let runningServer: RunningServer | undefined

    const recordObservation = (observation: OpenAIResponsesObservation): void => {
      const existing = observationsBySequence.get(observation.sequence) ?? {
        sequence: observation.sequence,
      }
      if (observation.phase === 'request') {
        Object.assign(existing, {
          requestPurpose: observation.requestPurpose,
          request: observation.request,
        })
      }
      else {
        Object.assign(existing, {
          requestPurpose: observation.requestPurpose,
          inputTokens: observation.inputTokens,
          outputTokens: observation.outputTokens,
          cachedTokens: observation.cachedTokens,
        })
      }
      observationsBySequence.set(observation.sequence, existing)
    }

    const completedAfter = (previousSequence: number): CompletedOpenAIObservation[] => [...observationsBySequence.values()]
      .filter((record): record is CompletedOpenAIObservation =>
        record.sequence !== undefined
        && record.sequence > previousSequence
        && record.request !== undefined
        && record.inputTokens !== undefined
        && record.outputTokens !== undefined
        && record.cachedTokens !== undefined)
      .sort((left, right) => left.sequence - right.sequence)

    const latestSequence = (): number => Math.max(0, ...observationsBySequence.keys())

    const restartServer = async (): Promise<void> => {
      if (runningServer)
        await runningServer.instance.close()
      await closeAgentDatabase()
      resetBlobCacheForTests()
      resetProviderInstanceCache()
      resetPromptCacheDiagnosticsForTests()
      await initDatabase()
      runningServer = await startLiveAgentServer()
    }

    try {
      resetProvidersCacheForTests()
      resetProviderInstanceCache()
      resetPromptCacheDiagnosticsForTests()
      loadProviders()
      const configuredModels = flattenModels()
      const configuredModelId = process.env.CCURSOR_LIVE_PROMPT_CACHE_MODEL
        ?? configuredModels.find(({ provider, model }) =>
          provider.type === 'openai-responses' && /^gpt-5\.6(?:-|$)/i.test(model.apiModel))?.model.id
      if (!configuredModelId)
        throw new Error('No configured OpenAI Responses GPT-5.6 model is available for the live AgentService cache test')
      const configuredModel = configuredModels.find(({ model }) => model.id === configuredModelId)
      if (!configuredModel || configuredModel.provider.type !== 'openai-responses')
        throw new Error(`Configured live cache model ${configuredModelId} is not an OpenAI Responses model`)

      await resetAgentDatabaseForTests()
      setOpenAIResponsesObserverForTests(recordObservation)
      runningServer = await startLiveAgentServer()

      const conversationId = `live-agent-cache-${randomUUID()}`
      const stableRule = `Live upstream cache continuity rule.\n${'Keep this exact stable cache prefix. '.repeat(500)}`
      const firstContext = createLiveRequestContext({
        projectDirectory: databaseDirectory,
        stableRule,
        rulesInfoComplete: true,
        osVersion: 'live-cache-os-a',
        mcpServerIdentifier: 'live-cache-mcp-a',
        supportsMcpAuth: true,
      })

      const firstStageStart = latestSequence()
      const firstFrames = await sendLiveRun({
        baseUrl: runningServer.baseUrl,
        clientBlobs,
        interactionDelayMs: 3000,
        message: createUserRunMessage({
          conversationId,
          messageId: 'live-cache-first-turn',
          modelId: configuredModelId,
          requestContext: firstContext,
          text: 'For this live cache test, call AskQuestion exactly once. Use question id live_cache_probe, offer option id continue, call no other tool, and after the answer respond exactly LIVE_TOOL_OK.',
        }),
      })
      const firstCheckpoint = acceptAndValidateFrames(firstFrames, clientBlobs)
      const firstStageRequests = completedAfter(firstStageStart)
      expect(firstFrames.some(frame => frame.message.case === 'interactionQuery')).toBe(true)
      expect(firstStageRequests.length).toBeGreaterThanOrEqual(2)
      expect(firstStageRequests[0]!.inputTokens).toBeGreaterThan(1024)
      const initialRequest = firstStageRequests[0]!
      const toolContinuationRequest = firstStageRequests[1]!
      expect(initialRequest.request.model).toBe(configuredModel.model.apiModel)
      expect(initialRequest.request.reasoning).toBeDefined()
      expect(initialRequest.request.include).toContain('reasoning.encrypted_content')
      if (configuredModel.model.thinkingLevel)
        expect(initialRequest.request.reasoning?.effort).toBe(configuredModel.model.thinkingLevel)
      if (configuredModel.model.fastMode)
        expect(initialRequest.request.service_tier).toBe('priority')
      expect(JSON.stringify(toolContinuationRequest.request.input)).toContain('"type":"reasoning"')
      expectStableRequestSurface(initialRequest, toolContinuationRequest)
      expectInputPrefix(initialRequest, toolContinuationRequest)
      expect(countCacheBreakpoints(initialRequest.request)).toBe(1)
      expect(countCacheBreakpoints(toolContinuationRequest.request)).toBe(1)
      expect(toolContinuationRequest.cachedTokens).toBeGreaterThan(0)
      await waitForPersistedCheckpoint(conversationId, firstCheckpoint)

      const legacySurfaceCheckpoint = createLegacyProviderSurfaceCheckpoint(firstCheckpoint, clientBlobs)
      await restartServer()
      const secondContext = createLiveRequestContext({
        projectDirectory: databaseDirectory,
        rulesInfoComplete: false,
        osVersion: 'live-cache-os-b',
        mcpServerIdentifier: 'live-cache-mcp-b',
      })
      const restartStageStart = latestSequence()
      const restartFrames = await sendLiveRun({
        baseUrl: runningServer.baseUrl,
        clientBlobs,
        message: createUserRunMessage({
          conversationId,
          conversationState: legacySurfaceCheckpoint,
          messageId: 'live-cache-restart-turn',
          modelId: configuredModelId,
          requestContext: secondContext,
          text: 'Respond exactly LIVE_RESTART_OK without calling tools.',
        }),
      })
      const restartCheckpoint = acceptAndValidateFrames(restartFrames, clientBlobs)
      const restartRequests = completedAfter(restartStageStart)
      expect(restartRequests).toHaveLength(1)
      const restartRequest = restartRequests[0]!
      const previousCompletedRequest = firstStageRequests.at(-1)!
      expectStableRequestSurface(previousCompletedRequest, restartRequest)
      expectInputPrefix(previousCompletedRequest, restartRequest)
      expect(countCacheBreakpoints(restartRequest.request)).toBe(1)
      expect(restartRequest.cachedTokens).toBeGreaterThan(0)
      await waitForPersistedCheckpoint(conversationId, restartCheckpoint)

      const compactionStageStart = latestSequence()
      const compactionFrames = await sendLiveRun({
        baseUrl: runningServer.baseUrl,
        clientBlobs,
        message: createSummarizeRunMessage({
          conversationId,
          conversationState: restartCheckpoint,
          modelId: configuredModelId,
        }),
      })
      const compactedCheckpoint = acceptAndValidateFrames(compactionFrames, clientBlobs)
      const compactionRequests = completedAfter(compactionStageStart)
      expect(compactionRequests).toHaveLength(1)
      const compactionRequest = compactionRequests[0]!
      expect(compactionRequest.requestPurpose).toBe('compaction')
      expectStableRequestSurface(restartRequest, compactionRequest)
      expectInputPrefix(restartRequest, compactionRequest)
      expect(countCacheBreakpoints(compactionRequest.request)).toBe(1)
      expect(compactionRequest.cachedTokens).toBeGreaterThan(0)
      expect(JSON.stringify(compactionRequest.request.input)).toContain('<summarization_request>')
      expect(compactedCheckpoint.rootPromptMessagesJson.length)
        .toBeLessThan(restartCheckpoint.rootPromptMessagesJson.length)
      expect(compactedCheckpoint.summaryArchives).not.toHaveLength(0)
      await waitForPersistedCheckpoint(conversationId, compactedCheckpoint)

      await restartServer()
      const postCompactionStageStart = latestSequence()
      const postCompactionFrames = await sendLiveRun({
        baseUrl: runningServer.baseUrl,
        clientBlobs,
        message: createUserRunMessage({
          conversationId,
          conversationState: compactedCheckpoint,
          messageId: 'live-cache-post-compaction-turn',
          modelId: configuredModelId,
          text: 'Respond exactly LIVE_POST_COMPACTION_OK without calling tools.',
        }),
      })
      acceptAndValidateFrames(postCompactionFrames, clientBlobs)
      const postCompactionRequests = completedAfter(postCompactionStageStart)
      expect(postCompactionRequests).toHaveLength(1)
      const postCompactionRequest = postCompactionRequests[0]!
      expect(postCompactionRequest.requestPurpose).toBe('post-compaction')
      expectStableRequestSurface(compactionRequest, postCompactionRequest)
      expect(countCacheBreakpoints(postCompactionRequest.request)).toBe(1)
      expect(postCompactionRequest.cachedTokens).toBeGreaterThan(0)
      const postCompactionInput = JSON.stringify(postCompactionRequest.request.input)
      expect(postCompactionInput).toContain('Previous conversation summary:')
      expect(postCompactionInput).toContain('LIVE_POST_COMPACTION_OK')
    }
    finally {
      setOpenAIResponsesObserverForTests(undefined)
      if (runningServer)
        await runningServer.instance.close()
      await closeAgentDatabase()
      resetBlobCacheForTests()
      resetProviderInstanceCache()
      resetPromptCacheDiagnosticsForTests()
      resetProvidersCacheForTests()
      if (previousDatabasePath === undefined)
        delete process.env.BYOK_AGENT_DB_PATH
      else
        process.env.BYOK_AGENT_DB_PATH = previousDatabasePath
      rmSync(databaseDirectory, { recursive: true, force: true })
    }
  },
  600_000,
)
