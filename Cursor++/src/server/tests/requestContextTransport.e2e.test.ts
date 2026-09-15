import type { FastifyInstance } from 'fastify'
import type {
  AgentClientMessage,
  AgentServerMessage,
  ConversationStateStructure,
  InteractionQuery,
  InteractionResponse,
  RequestContext,
} from '../gen/agent_v1_pb'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { createClient } from '@connectrpc/connect'
import { fastifyConnectPlugin } from '@connectrpc/connect-fastify'
import { createConnectTransport } from '@connectrpc/connect-node'
import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setProvidersForTests } from '../config/providersStore'
import { resetAgentDatabaseForTests } from '../database/sqlite'
import {
  AgentClientMessageSchema,
  AgentMode,
  AgentRunRequestSchema,
  AgentService,
  AskQuestionInteractionResponseSchema,
  AskQuestionResultSchema,
  AskQuestionSuccess_AnswerSchema,
  AskQuestionSuccessSchema,
  AssistantMessageSchema,
  ConversationActionSchema,
  ConversationStateStructureSchema,
  ConversationStepSchema,
  ConversationTurnStructureSchema,
  CursorRuleSchema,
  ExtraContextEntrySchema,
  InteractionResponseSchema,
  RequestContextEnvSchema,
  RequestContextSchema,
  RequestedModelSchema,
  ResumeActionSchema,
  SelectedContextSchema,
  SummarizeActionSchema,
  UserMessageActionSchema,
  UserMessageSchema,
} from '../gen/agent_v1_pb'
import { BidiService } from '../gen/aiserver_v1_pb'
import { resetBlobCacheForTests } from '../handlers/agent/blobStore'
import { resetProviderInstanceCache } from '../handlers/llm/providerRuntime'
import registerAgentService from '../services/core/AgentService'
import registerBidiService from '../services/core/BidiService'

const providerTransport = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('../handlers/llm/proxyFetch', () => ({ createProxiedFetch: () => providerTransport.fetch }))
vi.mock('../config/knowledgeBaseStore', () => ({ listKnowledgeItems: () => [] }))

interface ResponsesBody {
  model: string
  instructions?: string
  input: Array<Record<string, unknown>>
  tools?: Array<Record<string, unknown>>
  prompt_cache_key?: string
  prompt_cache_options?: {
    mode: 'implicit'
    ttl: '30m'
  }
  reasoning?: Record<string, unknown>
  service_tier?: string
}

interface TestClientResponder {
  resolveBlob?: (identifier: Uint8Array) => Uint8Array | undefined
  answerQuestion?: (query: InteractionQuery) => InteractionResponse | undefined
}

interface LegacyBlob {
  identifier: Uint8Array
  storedBytes: Uint8Array
}

let server: FastifyInstance
let serverBaseUrl = ''
let databaseDirectory = ''
let previousDatabasePath: string | undefined
const providerRequests: ResponsesBody[] = []
const providerRequestEndpoints: string[] = []

function recordProviderRequest(endpoint: string, options: RequestInit): ResponsesBody {
  const requestBody = JSON.parse(String(options.body)) as ResponsesBody
  providerRequestEndpoints.push(String(endpoint))
  providerRequests.push(requestBody)
  return requestBody
}

function createProviderResponse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

function createTextProviderResponse(text: string): Response {
  return createProviderResponse([
    { type: 'response.output_text.delta', delta: text },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    },
  ])
}

function createPushedContext(params: {
  ruleContent?: string
  rulesInfoComplete: boolean
  webSearchEnabled?: boolean
  webFetchEnabled?: boolean
  readLintsEnabled?: boolean
  supportsMcpAuth?: boolean
  includeMcpNamespace?: boolean
  mcpServerIdentifier?: string
  osVersion?: string
  customSubagentName?: string
}): RequestContext {
  const mcpServerIdentifier = params.mcpServerIdentifier ?? 'example-mcp'
  return create(RequestContextSchema, {
    rules: params.ruleContent
      ? [create(CursorRuleSchema, { content: params.ruleContent })]
      : [],
    env: create(RequestContextEnvSchema, {
      osVersion: params.osVersion ?? 'test-os',
      shell: 'zsh',
      workspacePaths: [],
      projectFolder: databaseDirectory,
      terminalsFolder: join(databaseDirectory, 'terminals'),
      agentTranscriptsFolder: join(databaseDirectory, 'transcripts'),
    }),
    tools: [],
    mcpInstructions: [],
    gitRepos: [],
    customSubagents: params.customSubagentName
      ? [{
          name: params.customSubagentName,
          description: `${params.customSubagentName} description`,
          prompt: `${params.customSubagentName} instructions`,
        }]
      : [],
    agentSkills: [],
    rulesInfoComplete: params.rulesInfoComplete,
    envInfoComplete: true,
    mcpInfoComplete: Boolean(params.includeMcpNamespace),
    agentSkillsInfoComplete: false,
    customSubagentsInfoComplete: true,
    mcpFileSystemInfoComplete: false,
    gitRepoInfoComplete: false,
    gitStatusInfoComplete: false,
    webSearchEnabled: params.webSearchEnabled ?? true,
    webFetchEnabled: params.webFetchEnabled ?? false,
    readLintsEnabled: params.readLintsEnabled ?? true,
    supportsMcpAuth: params.supportsMcpAuth,
    mcpMetaToolOptions: params.includeMcpNamespace
      ? {
          enabled: true,
          mcpDescriptors: [{
            serverName: mcpServerIdentifier,
            serverIdentifier: mcpServerIdentifier,
            tools: [{ toolName: 'search' }],
          }],
        }
      : undefined,
  })
}

function createRunMessage(params: {
  conversationId: string
  messageId: string
  text: string
  requestContext?: RequestContext
  conversationState?: ConversationStateStructure
  extraContextBlobIds?: Uint8Array[]
  prependUserMessages?: Array<{ text: string, messageId: string }>
  supportsDynamicTools?: boolean
}): AgentClientMessage {
  return create(AgentClientMessageSchema, {
    message: {
      case: 'runRequest',
      value: create(AgentRunRequestSchema, {
        conversationId: params.conversationId,
        conversationState: params.conversationState,
        requestedModel: create(RequestedModelSchema, { modelId: 'e2e-responses' }),
        clientSupportsPromptContextUsageRpc: params.supportsDynamicTools ?? false,
        action: create(ConversationActionSchema, {
          action: {
            case: 'userMessageAction',
            value: create(UserMessageActionSchema, {
              userMessage: create(UserMessageSchema, {
                text: params.text,
                messageId: params.messageId,
                mode: AgentMode.AGENT,
                selectedContext: params.extraContextBlobIds?.length
                  ? create(SelectedContextSchema, {
                      extraContextEntries: params.extraContextBlobIds.map(blobId => create(ExtraContextEntrySchema, {
                        dataOrBlobId: { case: 'blobId', value: blobId },
                      })),
                    })
                  : undefined,
              }),
              requestContext: params.requestContext,
              prependUserMessages: params.prependUserMessages,
            }),
          },
        }),
      }),
    },
  })
}

function createResumeMessage(
  conversationId: string,
  conversationState: ConversationStateStructure,
): AgentClientMessage {
  return create(AgentClientMessageSchema, {
    message: {
      case: 'runRequest',
      value: create(AgentRunRequestSchema, {
        conversationId,
        conversationState,
        requestedModel: create(RequestedModelSchema, { modelId: 'e2e-responses' }),
        action: create(ConversationActionSchema, {
          action: {
            case: 'resumeAction',
            value: create(ResumeActionSchema),
          },
        }),
      }),
    },
  })
}

function createSummarizeMessage(
  conversationId: string,
  conversationState: ConversationStateStructure,
  requestContext?: RequestContext,
  supportsDynamicTools = false,
): AgentClientMessage {
  return create(AgentClientMessageSchema, {
    message: {
      case: 'runRequest',
      value: create(AgentRunRequestSchema, {
        conversationId,
        conversationState,
        requestedModel: create(RequestedModelSchema, { modelId: 'e2e-responses' }),
        clientSupportsPromptContextUsageRpc: supportsDynamicTools,
        action: create(ConversationActionSchema, {
          action: {
            case: 'summarizeAction',
            value: create(SummarizeActionSchema),
          },
          ...(requestContext
            ? { requestContextParts: { dynamicContext: requestContext } }
            : {}),
        }),
      }),
    },
  })
}

function createTestTransport() {
  return createConnectTransport({
    baseUrl: serverBaseUrl,
    httpVersion: '1.1',
    useBinaryFormat: true,
    defaultTimeoutMs: 10_000,
  })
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

async function sendRun(
  message: AgentClientMessage,
  responder: TestClientResponder = {},
): Promise<AgentServerMessage[]> {
  const transport = createTestTransport()
  const agentClient = createClient(AgentService, transport)
  const bidiClient = createClient(BidiService, transport)
  const requestId = `e2e-${randomUUID()}`
  let appendSeqno = 0n
  const stream = agentClient.runSSE({ requestId })

  await appendAgentMessage(bidiClient, requestId, appendSeqno++, message)
  const frames: AgentServerMessage[] = []
  for await (const frame of stream) {
    frames.push(frame)

    if (frame.message.case === 'kvServerMessage'
      && frame.message.value.message.case === 'getBlobArgs') {
      const blobData = responder.resolveBlob?.(frame.message.value.message.value.blobId)
      if (!blobData)
        throw new Error('Test client cannot resolve requested blob')
      await appendAgentMessage(
        bidiClient,
        requestId,
        appendSeqno++,
        createBlobResponse(frame.message.value.id, blobData),
      )
    }

    if (frame.message.case === 'interactionQuery') {
      const response = responder.answerQuestion?.(frame.message.value)
      if (!response)
        throw new Error('Test client cannot answer interaction query')
      await appendAgentMessage(
        bidiClient,
        requestId,
        appendSeqno++,
        createInteractionMessage(response),
      )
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

async function uploadConversationBlobs(
  conversationId: string,
  blobs: Array<{ id: Uint8Array, value: Uint8Array }>,
): Promise<void> {
  const agentClient = createClient(AgentService, createTestTransport())
  await agentClient.uploadConversationBlobs({
    conversationId,
    blobs,
    chunkIndex: 0,
    totalChunks: 1,
  })
}

function blobKey(identifier: Uint8Array): string {
  return Buffer.from(identifier).toString('base64')
}

function latestCheckpoint(frames: AgentServerMessage[]): ConversationStateStructure {
  const checkpointFrame = [...frames].reverse().find(frame => frame.message.case === 'conversationCheckpointUpdate')
  if (checkpointFrame?.message.case !== 'conversationCheckpointUpdate')
    throw new Error('Missing conversation checkpoint')
  return checkpointFrame.message.value
}

function acceptAndValidateClientFrames(
  frames: AgentServerMessage[],
  clientBlobs: Map<string, Uint8Array>,
): ConversationStateStructure {
  for (const frame of frames) {
    if (frame.message.case !== 'kvServerMessage'
      || frame.message.value.message.case !== 'setBlobArgs') {
      continue
    }
    const blob = frame.message.value.message.value
    expect(blob.blobId).toHaveLength(32)
    expect(Buffer.from(blob.blobId)).toEqual(createHash('sha256').update(blob.blobData).digest())
    clientBlobs.set(blobKey(blob.blobId), blob.blobData)
  }

  const state = latestCheckpoint(frames)
  for (const identifier of state.rootPromptMessagesJson) {
    expect(identifier).toHaveLength(32)
    const bytes = clientBlobs.get(blobKey(identifier))
    if (!bytes)
      throw new Error(`Missing root blob ${blobKey(identifier)}`)
    expect(() => JSON.parse(Buffer.from(bytes).toString('utf8'))).not.toThrow()
  }

  for (const identifier of state.turns) {
    expect(identifier).toHaveLength(32)
    const bytes = clientBlobs.get(blobKey(identifier))
    if (!bytes)
      throw new Error(`Missing turn blob ${blobKey(identifier)}`)
    const turn = fromBinary(ConversationTurnStructureSchema, bytes)
    expect(turn.turn.case).toBe('agentConversationTurn')
    if (turn.turn.case !== 'agentConversationTurn')
      continue

    const userBytes = clientBlobs.get(blobKey(turn.turn.value.userMessage))
    if (!userBytes)
      throw new Error(`Missing user blob ${blobKey(turn.turn.value.userMessage)}`)
    expect(() => fromBinary(UserMessageSchema, userBytes)).not.toThrow()

    for (const stepIdentifier of turn.turn.value.steps) {
      const stepBytes = clientBlobs.get(blobKey(stepIdentifier))
      if (!stepBytes)
        throw new Error(`Missing step blob ${blobKey(stepIdentifier)}`)
      expect(fromBinary(ConversationStepSchema, stepBytes).message.case).toBeTruthy()
    }
  }
  return state
}

function encodeLegacyJsonBlob(value: unknown): LegacyBlob {
  const storedText = Buffer.from(JSON.stringify(value), 'utf8').toString('base64')
  const identifierText = createHash('sha256').update(storedText).digest('base64')
  return {
    identifier: Buffer.from(identifierText, 'utf8'),
    storedBytes: Buffer.from(storedText, 'utf8'),
  }
}

function encodeLegacyBinaryBlob(bytes: Uint8Array): LegacyBlob {
  const blobData = Buffer.from(bytes).toString('base64')
  const identifierText = createHash('sha256').update(blobData).digest('base64')
  return {
    identifier: Buffer.from(identifierText, 'utf8'),
    storedBytes: bytes,
  }
}

function createLegacyResumeFixture(): {
  conversationState: ConversationStateStructure
  clientBlobs: Map<string, Uint8Array>
  requestedBlobKeys: Set<string>
  legacyRootKeys: Set<string>
  originalUserText: string
} {
  const originalUserText = 'Continue the legacy request'
  const messageId = 'legacy-user-message'
  const roots = [
    encodeLegacyJsonBlob({ role: 'system', content: 'Legacy system prompt' }),
    encodeLegacyJsonBlob({ role: 'user', content: '<user_info>\nOS Version: legacy\n</user_info>' }),
    encodeLegacyJsonBlob({ role: 'user', content: `<user_query>\n${originalUserText}\n</user_query>` }),
    encodeLegacyJsonBlob({ role: 'assistant', content: 'Legacy assistant response' }),
  ]
  const userBlob = encodeLegacyBinaryBlob(toBinary(UserMessageSchema, create(UserMessageSchema, {
    text: originalUserText,
    messageId,
    mode: AgentMode.AGENT,
  })))
  const stepBlob = encodeLegacyBinaryBlob(toBinary(ConversationStepSchema, create(ConversationStepSchema, {
    message: {
      case: 'assistantMessage',
      value: create(AssistantMessageSchema, { text: 'Legacy assistant response' }),
    },
  })))
  const turnBlob = encodeLegacyBinaryBlob(toBinary(
    ConversationTurnStructureSchema,
    create(ConversationTurnStructureSchema, {
      turn: {
        case: 'agentConversationTurn',
        value: {
          userMessage: userBlob.identifier,
          steps: [stepBlob.identifier],
          requestId: messageId,
        },
      },
    }),
  ))

  const allBlobs = [...roots, userBlob, stepBlob, turnBlob]
  const clientBlobs = new Map(allBlobs.map(blob => [blobKey(blob.identifier), blob.storedBytes]))
  return {
    conversationState: create(ConversationStateStructureSchema, {
      rootPromptMessagesJson: roots.map(blob => blob.identifier),
      turns: [turnBlob.identifier],
      mode: AgentMode.AGENT,
      tokenDetails: { usedTokens: 100, maxTokens: 400_000 },
    }),
    clientBlobs,
    requestedBlobKeys: new Set(),
    legacyRootKeys: new Set(roots.map(blob => blobKey(blob.identifier))),
    originalUserText,
  }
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
                questionId: 'e2e_question',
                selectedOptionIds: ['first'],
              })],
            }),
          },
        }),
      }),
    },
  })
}

beforeEach(async () => {
  previousDatabasePath = process.env.BYOK_AGENT_DB_PATH
  databaseDirectory = mkdtempSync(join(tmpdir(), 'ccursor-request-context-e2e-'))
  process.env.BYOK_AGENT_DB_PATH = join(databaseDirectory, 'history.sqlite')
  await resetAgentDatabaseForTests()
  resetBlobCacheForTests()
  resetProviderInstanceCache()
  providerRequests.length = 0
  providerRequestEndpoints.length = 0
  setProvidersForTests({
    $schemaVersion: 1,
    providers: [{
      id: 'request-context-e2e',
      name: 'Request Context E2E',
      type: 'openai-responses',
      baseUrl: 'https://request-context-e2e.invalid/v1',
      auth: { kind: 'apiKey', value: 'e2e-test-key' },
      models: [{
        id: 'e2e-responses',
        apiModel: 'gpt-5.6-e2e',
        displayName: 'Request Context E2E',
        contextTokenLimit: 400_000,
        thinking: false,
      }],
    }],
  })
  providerTransport.fetch.mockReset()
  providerTransport.fetch.mockImplementation(async (endpoint: string, options: RequestInit) => {
    recordProviderRequest(endpoint, options)
    return createTextProviderResponse(`response-${providerRequests.length}`)
  })

  server = Fastify({ logger: false })
  await server.register(fastifyConnectPlugin, {
    routes(router) {
      registerAgentService(router)
      registerBidiService(router)
    },
  })
  serverBaseUrl = await server.listen({ host: '127.0.0.1', port: 0 })
})

afterEach(async () => {
  await server.close()
  await resetAgentDatabaseForTests()
  resetBlobCacheForTests()
  resetProviderInstanceCache()
  if (previousDatabasePath === undefined)
    delete process.env.BYOK_AGENT_DB_PATH
  else
    process.env.BYOK_AGENT_DB_PATH = previousDatabasePath
  rmSync(databaseDirectory, { recursive: true, force: true })
})

describe('request context ConnectRPC end-to-end', () => {
  it('preserves native and legacy upload identifiers through extra-context resolution', async () => {
    const conversationId = randomUUID()
    const nativeText = 'native 32-byte blob identifier content'
    const nativeData = Buffer.from(nativeText, 'utf8')
    const nativeIdentifier = createHash('sha256').update(nativeData).digest()
    const legacyText = 'legacy textual blob identifier content'
    const legacyData = Buffer.from(legacyText, 'utf8')
    const legacyBlobData = legacyData.toString('base64')
    const legacyIdentifier = Buffer.from(
      createHash('sha256').update(legacyBlobData).digest('base64'),
      'utf8',
    )

    await uploadConversationBlobs(conversationId, [
      { id: nativeIdentifier, value: nativeData },
      { id: legacyIdentifier, value: legacyData },
    ])
    const frames = await sendRun(createRunMessage({
      conversationId,
      messageId: 'uploaded-extra-context',
      text: 'Use both uploaded context entries',
      requestContext: createPushedContext({ rulesInfoComplete: false }),
      extraContextBlobIds: [nativeIdentifier, legacyIdentifier],
    }))

    acceptAndValidateClientFrames(frames, new Map())
    expect(providerRequests).toHaveLength(1)
    const serializedProviderRequest = JSON.stringify(providerRequests[0])
    expect(serializedProviderRequest).toContain(nativeText)
    expect(serializedProviderRequest).toContain(legacyText)
  })

  it('inherits only incomplete RequestContext domains across two network turns', async () => {
    const conversationId = randomUUID()
    const clientBlobs = new Map<string, Uint8Array>()
    const firstFrames = await sendRun(createRunMessage({
      conversationId,
      messageId: 'first-user',
      text: 'First question',
      requestContext: createPushedContext({
        ruleContent: 'Stable pushed-context rule',
        rulesInfoComplete: true,
      }),
    }))
    const firstCheckpoint = acceptAndValidateClientFrames(firstFrames, clientBlobs)

    const secondFrames = await sendRun(createRunMessage({
      conversationId,
      messageId: 'second-user',
      text: 'Second question',
      conversationState: firstCheckpoint,
      requestContext: createPushedContext({ rulesInfoComplete: false }),
    }), {
      resolveBlob: identifier => clientBlobs.get(blobKey(identifier)),
    })
    const secondCheckpoint = acceptAndValidateClientFrames(secondFrames, clientBlobs)

    expect(providerRequests).toHaveLength(2)
    expect(JSON.stringify(providerRequests[0].input)).toContain('Stable pushed-context rule')
    expect(providerRequests[1].instructions).toBe(providerRequests[0].instructions)
    expect(providerRequests[1].tools).toEqual(providerRequests[0].tools)
    expect(providerRequests[1].input.slice(0, providerRequests[0].input.length))
      .toEqual(providerRequests[0].input)
    expect(JSON.stringify(providerRequests[1].input.at(-1))).toContain('Second question')
    expect(secondCheckpoint.turns).toHaveLength(2)
  })

  it('keeps the managed MCP auth system surface when a later user turn omits the capability field', async () => {
    const conversationId = randomUUID()
    const clientBlobs = new Map<string, Uint8Array>()
    const firstFrames = await sendRun(createRunMessage({
      conversationId,
      messageId: 'mcp-auth-first-user',
      text: 'First MCP question',
      requestContext: createPushedContext({
        rulesInfoComplete: true,
        supportsMcpAuth: true,
        includeMcpNamespace: true,
      }),
      supportsDynamicTools: true,
    }))
    const firstCheckpoint = acceptAndValidateClientFrames(firstFrames, clientBlobs)

    const staleMetadataBytes = Buffer.from(JSON.stringify({
      role: 'user',
      content: 'stale prompt-surface metadata carrier',
      providerOptions: {
        cursor: {
          messageKind: 'historical-context',
          formatVersion: 1,
          promptSupportsMcpAuth: false,
        },
      },
    }), 'utf8')
    const staleMetadataIdentifier = createHash('sha256').update(staleMetadataBytes).digest()
    clientBlobs.set(blobKey(staleMetadataIdentifier), staleMetadataBytes)
    const pollutedCheckpoint = create(ConversationStateStructureSchema, {
      ...firstCheckpoint,
      rootPromptMessagesJson: [
        ...firstCheckpoint.rootPromptMessagesJson,
        staleMetadataIdentifier,
      ],
    })

    const secondFrames = await sendRun(createRunMessage({
      conversationId,
      messageId: 'mcp-auth-second-user',
      text: 'Second MCP question',
      conversationState: pollutedCheckpoint,
      requestContext: createPushedContext({
        rulesInfoComplete: true,
        includeMcpNamespace: true,
      }),
      supportsDynamicTools: true,
    }), {
      resolveBlob: identifier => clientBlobs.get(blobKey(identifier)),
    })
    acceptAndValidateClientFrames(secondFrames, clientBlobs)

    expect(providerRequests).toHaveLength(2)
    expect(providerRequests[0].instructions).toContain('mcp_auth')
    expect(providerRequests[1].instructions).toBe(providerRequests[0].instructions)
    expect(providerRequests[1].tools).toEqual(providerRequests[0].tools)
  })

  it('reuses managed scaffold roots when restart context would rebuild a different prompt surface', async () => {
    const conversationId = randomUUID()
    const clientBlobs = new Map<string, Uint8Array>()
    const firstFrames = await sendRun(createRunMessage({
      conversationId,
      messageId: 'managed-scaffold-first-user',
      text: 'Create the managed scaffold',
      requestContext: createPushedContext({
        rulesInfoComplete: true,
        supportsMcpAuth: true,
        includeMcpNamespace: true,
        mcpServerIdentifier: 'original-mcp',
        osVersion: 'original-os',
        customSubagentName: 'original-reviewer',
      }),
      supportsDynamicTools: true,
    }))
    const firstCheckpoint = acceptAndValidateClientFrames(firstFrames, clientBlobs)
    const firstRequest = providerRequests[0]!

    const secondFrames = await sendRun(createRunMessage({
      conversationId,
      messageId: 'managed-scaffold-second-user',
      text: 'Continue after the client context changed',
      conversationState: firstCheckpoint,
      requestContext: createPushedContext({
        rulesInfoComplete: true,
        includeMcpNamespace: true,
        mcpServerIdentifier: 'replacement-mcp',
        osVersion: 'replacement-os',
        customSubagentName: 'replacement-reviewer',
      }),
      supportsDynamicTools: true,
    }), {
      resolveBlob: identifier => clientBlobs.get(blobKey(identifier)),
    })
    acceptAndValidateClientFrames(secondFrames, clientBlobs)

    expect(providerRequests).toHaveLength(2)
    expect(providerRequests[1].instructions).toBe(firstRequest.instructions)
    expect(providerRequests[1].input.slice(0, firstRequest.input.length)).toEqual(firstRequest.input)
    expect(providerRequests[1].tools).toEqual(firstRequest.tools)
  })

  it('continues a legacy resume without a current RequestContext or prompt snapshot', async () => {
    const fixture = createLegacyResumeFixture()
    const frames = await sendRun(
      createResumeMessage(randomUUID(), fixture.conversationState),
      {
        resolveBlob: (identifier) => {
          const key = blobKey(identifier)
          fixture.requestedBlobKeys.add(key)
          return fixture.clientBlobs.get(key)
        },
      },
    )
    const checkpoint = acceptAndValidateClientFrames(frames, fixture.clientBlobs)

    expect(providerRequests).toHaveLength(1)
    expect(JSON.stringify(providerRequests[0].input)).toContain(fixture.originalUserText)
    expect(fixture.requestedBlobKeys.size).toBeGreaterThanOrEqual(7)
    expect(checkpoint.rootPromptMessagesJson.every(identifier => identifier.length === 32)).toBe(true)
    expect(checkpoint.rootPromptMessagesJson.some(identifier => fixture.legacyRootKeys.has(blobKey(identifier))))
      .toBe(false)
  })

  it('answers AskQuestion over ConnectRPC and continues into the next provider round', async () => {
    const serializedArguments = JSON.stringify({
      title: 'E2E choice',
      questions: [{
        id: 'e2e_question',
        prompt: 'Choose one',
        options: [
          { id: 'first', label: 'First' },
          { id: 'second', label: 'Second' },
        ],
      }],
    })
    providerTransport.fetch.mockImplementation(async (endpoint: string, options: RequestInit) => {
      recordProviderRequest(endpoint, options)
      if (providerRequests.length === 1) {
        return createProviderResponse([
          {
            type: 'response.output_item.added',
            item: {
              type: 'function_call',
              id: 'fc_ask_1',
              call_id: 'call_ask_1',
              name: 'AskQuestion',
              arguments: '',
            },
          },
          {
            type: 'response.function_call_arguments.delta',
            item_id: 'fc_ask_1',
            delta: serializedArguments,
          },
          {
            type: 'response.output_item.done',
            item: {
              type: 'function_call',
              id: 'fc_ask_1',
              call_id: 'call_ask_1',
              name: 'AskQuestion',
              arguments: serializedArguments,
            },
          },
          {
            type: 'response.completed',
            response: {
              status: 'completed',
              usage: { input_tokens: 100, output_tokens: 10 },
            },
          },
        ])
      }
      return createTextProviderResponse('continued after answer')
    })

    const clientBlobs = new Map<string, Uint8Array>()
    const frames = await sendRun(createRunMessage({
      conversationId: randomUUID(),
      messageId: 'ask-question-user',
      text: 'Ask me a question',
      requestContext: createPushedContext({ rulesInfoComplete: false }),
    }), {
      answerQuestion: createAskQuestionResponse,
    })
    acceptAndValidateClientFrames(frames, clientBlobs)

    const frameCases = frames.map((frame) => {
      if (frame.message.case === 'interactionQuery')
        return 'interactionQuery'
      if (frame.message.case === 'interactionUpdate')
        return frame.message.value.message.case
      return frame.message.case
    })
    const startedIndex = frameCases.indexOf('toolCallStarted')
    const queryIndex = frameCases.indexOf('interactionQuery')
    const completedIndex = frameCases.indexOf('toolCallCompleted')
    const textIndex = frameCases.indexOf('textDelta')
    const checkpointIndex = frameCases.lastIndexOf('conversationCheckpointUpdate')

    expect(startedIndex).toBeGreaterThanOrEqual(0)
    expect(queryIndex).toBeGreaterThan(startedIndex)
    expect(completedIndex).toBeGreaterThan(queryIndex)
    expect(textIndex).toBeGreaterThan(completedIndex)
    expect(checkpointIndex).toBeGreaterThan(textIndex)
    expect(providerRequests).toHaveLength(2)
    const continuationRequest = JSON.stringify(providerRequests[1])
    expect(continuationRequest).toContain('call_ask_1')
    expect(continuationRequest).toContain('first')
    const renderedText = frames
      .filter(frame => frame.message.case === 'interactionUpdate'
        && frame.message.value.message.case === 'textDelta')
      .map(frame => frame.message.case === 'interactionUpdate'
        && frame.message.value.message.case === 'textDelta'
        ? frame.message.value.message.value.text
        : '')
      .join('')
    expect(renderedText).toContain('continued after answer')
  })

  it('restores the cached tool surface when explicit summarize omits RequestContext, then continues from the compacted checkpoint', async () => {
    const conversationId = randomUUID()
    const clientBlobs = new Map<string, Uint8Array>()
    const cacheableRequestContext = createPushedContext({
      rulesInfoComplete: true,
      webSearchEnabled: true,
      webFetchEnabled: true,
      readLintsEnabled: true,
    })
    const compactionTurnMessages = Array.from({ length: 4 }, (_, turnIndex) => ({
      messageId: `compaction-user-${turnIndex}`,
      text: `Compaction turn ${turnIndex} ${'x'.repeat(600)}`,
    }))
    let conversationState: ConversationStateStructure | undefined

    for (const turnMessage of compactionTurnMessages) {
      const frames = await sendRun(createRunMessage({
        conversationId,
        messageId: turnMessage.messageId,
        text: turnMessage.text,
        conversationState,
        requestContext: cacheableRequestContext,
        supportsDynamicTools: true,
      }), {
        resolveBlob: identifier => clientBlobs.get(blobKey(identifier)),
      })
      conversationState = acceptAndValidateClientFrames(frames, clientBlobs)
    }

    const normalRequest = providerRequests.at(-1)!
    providerTransport.fetch.mockImplementation(async (endpoint: string, options: RequestInit) => {
      recordProviderRequest(endpoint, options)
      return createTextProviderResponse(providerRequests.length === 5
        ? 'Concise summary preserving all requirements.'
        : 'continued after explicit compaction')
    })

    const summarizeFrames = await sendRun(createSummarizeMessage(
      conversationId,
      conversationState!,
      undefined,
      true,
    ), {
      resolveBlob: identifier => clientBlobs.get(blobKey(identifier)),
    })
    const compactedCheckpoint = acceptAndValidateClientFrames(summarizeFrames, clientBlobs)
    const summaryRequest = providerRequests[4]!

    expect(summaryRequest.prompt_cache_key).toBe(normalRequest.prompt_cache_key)
    expect(summaryRequest.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '30m' })
    expect(summaryRequest.prompt_cache_options).toEqual(normalRequest.prompt_cache_options)
    expect(summaryRequest.instructions).toBe(normalRequest.instructions)
    expect(summaryRequest.tools).toEqual(normalRequest.tools)
    expect(summaryRequest.reasoning).toEqual(normalRequest.reasoning)
    expect(summaryRequest.service_tier).toEqual(normalRequest.service_tier)
    expect(JSON.stringify(normalRequest.tools)).toContain('WebFetch')
    expect(JSON.stringify(normalRequest.tools)).toContain('WebSearch')
    expect(JSON.stringify(normalRequest.tools)).toContain('ReadLints')
    expect(JSON.stringify(normalRequest.input).match(/prompt_cache_breakpoint/g)).toHaveLength(1)
    expect(JSON.stringify(summaryRequest.input).match(/prompt_cache_breakpoint/g)).toHaveLength(1)
    expect(summaryRequest.input.length).toBeGreaterThan(normalRequest.input.length)
    expect(summaryRequest.input.slice(0, normalRequest.input.length))
      .toEqual(normalRequest.input)
    expect(JSON.stringify(summaryRequest.input.at(-1))).toContain('<summarization_request>')
    expect(JSON.stringify(summaryRequest)).not.toContain('<conversation_transcript>')
    expect(providerRequestEndpoints[4]).toMatch(/\/responses$/)
    expect(providerRequestEndpoints.some(endpoint => endpoint.includes('/responses/compact'))).toBe(false)
    expect(compactedCheckpoint.rootPromptMessagesJson.length)
      .toBeLessThan(conversationState!.rootPromptMessagesJson.length)

    const continuationFrames = await sendRun(createRunMessage({
      conversationId,
      messageId: 'post-compaction-user',
      text: 'Continue after explicit compaction',
      conversationState: compactedCheckpoint,
      requestContext: cacheableRequestContext,
      prependUserMessages: compactionTurnMessages,
      supportsDynamicTools: true,
    }), {
      resolveBlob: identifier => clientBlobs.get(blobKey(identifier)),
    })
    const continuationCheckpoint = acceptAndValidateClientFrames(continuationFrames, clientBlobs)
    const continuationInput = JSON.stringify(providerRequests.at(-1)?.input)
    expect(continuationInput).toContain('Previous conversation summary:')
    expect(continuationInput).toContain('Continue after explicit compaction')
    expect(continuationInput).not.toContain('<historical_context')
    expect(continuationInput).not.toContain('Compaction turn 0')
    expect(continuationCheckpoint.turns.length).toBeGreaterThan(compactedCheckpoint.turns.length)
  })
})
