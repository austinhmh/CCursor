import type { FastifyInstance } from 'fastify'
import type {
  AgentClientMessage,
  AgentServerMessage,
  ConversationStateStructure,
  RequestContext,
} from '../gen/agent_v1_pb'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { create, fromBinary, toBinary, toJson } from '@bufbuild/protobuf'
import { createClient } from '@connectrpc/connect'
import { fastifyConnectPlugin } from '@connectrpc/connect-fastify'
import { createConnectTransport } from '@connectrpc/connect-node'
import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'
import { setProvidersForTests } from '../config/providersStore'
import { resetAgentDatabaseForTests } from '../database/sqlite'
import {
  AgentClientMessageSchema,
  AgentMode,
  AgentRunRequestSchema,
  AgentService,
  ConversationActionSchema,
  ConversationStateStructureSchema,
  ConversationStepSchema,
  ConversationTurnStructureSchema,
  RequestContextEnvSchema,
  RequestContextSchema,
  RequestedModelSchema,
  ResumeActionSchema,
  UserMessageActionSchema,
  UserMessageSchema,
} from '../gen/agent_v1_pb'
import { BidiService } from '../gen/aiserver_v1_pb'
import { resetBlobCacheForTests } from '../handlers/agent/blobStore'
import { parseRunRequest } from '../handlers/agent/protocol'
import { resetProviderInstanceCache } from '../handlers/llm/providerRuntime'
import registerAgentService, { setQueuedFollowUpGraceForTests } from '../services/core/AgentService'
import registerBidiService from '../services/core/BidiService'

const providerTransport = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('../handlers/llm/proxyFetch', () => ({ createProxiedFetch: () => providerTransport.fetch }))
vi.mock('../config/knowledgeBaseStore', () => ({ listKnowledgeItems: () => [] }))

interface ResponsesBody {
  input: Array<Record<string, unknown>>
}

interface LocalConversationCandidate {
  conversationId: string
  composerDataText: string
  conversationState: ConversationStateStructure
}

interface DatabaseCounts {
  cursorBlobCount: number
  serverBlobCount: number
  checkpointCount: number
  targetCheckpointCount: number
}

function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function blobKey(identifier: Uint8Array): string {
  return Buffer.from(identifier).toString('base64')
}

function toText(value: unknown): string {
  if (typeof value === 'string')
    return value
  if (value instanceof Uint8Array)
    return Buffer.from(value).toString('utf8')
  throw new Error('Local history row is not textual')
}

function decodeConversationState(composerDataText: string): ConversationStateStructure | undefined {
  const composerData = JSON.parse(composerDataText) as Record<string, unknown>
  const encodedState = composerData.conversationState
  if (typeof encodedState !== 'string' || !encodedState.startsWith('~') || encodedState.length < 2)
    return undefined
  const state = fromBinary(
    ConversationStateStructureSchema,
    Buffer.from(encodedState.slice(1), 'base64'),
  )
  if (state.rootPromptMessagesJson.length === 0 || state.turns.length === 0)
    return undefined
  return state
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
        requestedModel: create(RequestedModelSchema, { modelId: 'local-history-e2e' }),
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

function createPartialContext(projectDirectory: string): RequestContext {
  return create(RequestContextSchema, {
    env: create(RequestContextEnvSchema, {
      osVersion: 'local-history-e2e',
      shell: 'zsh',
      workspacePaths: [],
      projectFolder: projectDirectory,
      terminalsFolder: join(projectDirectory, 'terminals'),
      agentTranscriptsFolder: join(projectDirectory, 'transcripts'),
    }),
    rules: [],
    tools: [],
    mcpInstructions: [],
    gitRepos: [],
    customSubagents: [],
    agentSkills: [],
    rulesInfoComplete: false,
    envInfoComplete: true,
    mcpInfoComplete: false,
    agentSkillsInfoComplete: false,
    customSubagentsInfoComplete: false,
    mcpFileSystemInfoComplete: false,
    gitRepoInfoComplete: false,
    gitStatusInfoComplete: false,
  })
}

function createUserMessage(
  conversationId: string,
  conversationState: ConversationStateStructure,
  projectDirectory: string,
  marker: string,
): AgentClientMessage {
  return create(AgentClientMessageSchema, {
    message: {
      case: 'runRequest',
      value: create(AgentRunRequestSchema, {
        conversationId,
        conversationState,
        requestedModel: create(RequestedModelSchema, { modelId: 'local-history-e2e' }),
        action: create(ConversationActionSchema, {
          action: {
            case: 'userMessageAction',
            value: create(UserMessageActionSchema, {
              userMessage: create(UserMessageSchema, {
                text: marker,
                messageId: `local-history-${randomUUID()}`,
                mode: AgentMode.AGENT,
              }),
              requestContext: createPartialContext(projectDirectory),
            }),
          },
        }),
      }),
    },
  })
}

function createTextProviderResponse(text: string): Response {
  const events = [
    { type: 'response.output_text.delta', delta: text },
    {
      type: 'response.completed',
      response: {
        status: 'completed',
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    },
  ]
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

function createTestTransport(serverBaseUrl: string) {
  return createConnectTransport({
    baseUrl: serverBaseUrl,
    httpVersion: '1.1',
    useBinaryFormat: true,
    defaultTimeoutMs: 60_000,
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

function validateNativeIdentifier(identifier: Uint8Array, bytes: Uint8Array): void {
  expect(identifier).toHaveLength(32)
  expect(Buffer.from(identifier)).toEqual(createHash('sha256').update(bytes).digest())
}

function validateBinaryIdentifier(identifier: Uint8Array, bytes: Uint8Array): void {
  if (identifier.length === 32) {
    validateNativeIdentifier(identifier, bytes)
    return
  }
  const identifierText = Buffer.from(identifier).toString('utf8')
  const expectedText = createHash('sha256')
    .update(Buffer.from(bytes).toString('base64'))
    .digest('base64')
  expect(identifierText).toBe(expectedText)
}

function latestCheckpoint(frames: AgentServerMessage[]): ConversationStateStructure {
  const checkpointFrame = [...frames].reverse().find(frame => frame.message.case === 'conversationCheckpointUpdate')
  if (checkpointFrame?.message.case !== 'conversationCheckpointUpdate')
    throw new Error('Local replay did not produce a checkpoint')
  return checkpointFrame.message.value
}

it.skipIf(process.env.CCURSOR_LOCAL_HISTORY_E2E !== '1')(
  'replays a real local conversation read-only, migrates roots, and continues with partial context',
  async () => {
    const cursorStatePath = process.env.CCURSOR_LOCAL_STATE_DB
      ?? join(homedir(), 'Library/Application Support/Cursor/User/globalStorage/state.vscdb')
    const cursorPlusPath = process.env.CCURSOR_LOCAL_SERVER_DB
      ?? join(homedir(), '.ccursor/cursor.db')
    if (!existsSync(cursorStatePath) || !existsSync(cursorPlusPath))
      throw new Error('Local history databases are unavailable')

    const { DatabaseSync } = await import('node:sqlite')
    const cursorState = new DatabaseSync(cursorStatePath, { readOnly: true })
    const cursorPlusState = new DatabaseSync(cursorPlusPath, { readOnly: true })
    const temporaryDirectory = mkdtempSync(join(tmpdir(), 'ccursor-local-history-e2e-'))
    const previousDatabasePath = process.env.BYOK_AGENT_DB_PATH
    let server: FastifyInstance | undefined

    cursorState.exec('BEGIN')
    cursorPlusState.exec('BEGIN')

    try {
      const cursorBlobStatement = cursorState.prepare(
        'SELECT value FROM cursorDiskKV WHERE key = ? LIMIT 1',
      )
      const serverBlobStatement = cursorPlusState.prepare(
        'SELECT blob_data FROM agent_blobs WHERE blob_id = ? LIMIT 1',
      )
      const clientBlobs = new Map<string, Uint8Array>()

      const readLocalBlob = (identifier: Uint8Array): Uint8Array | undefined => {
        const key = blobKey(identifier)
        const inMemoryBlob = clientBlobs.get(key)
        if (inMemoryBlob)
          return inMemoryBlob

        const cursorKey = `agentKv:blob:${Buffer.from(identifier).toString('hex')}`
        const cursorRow = cursorBlobStatement.get(cursorKey) as Record<string, unknown> | undefined
        if (cursorRow?.value instanceof Uint8Array) {
          const bytes = new Uint8Array(cursorRow.value)
          clientBlobs.set(key, bytes)
          return bytes
        }

        const serverKey = identifier.length === 32
          ? `sha256:${Buffer.from(identifier).toString('base64')}`
          : Buffer.from(identifier).toString('utf8')
        const serverRow = serverBlobStatement.get(serverKey) as Record<string, unknown> | undefined
        if (typeof serverRow?.blob_data !== 'string')
          return undefined

        if (identifier.length === 32) {
          const bytes = Buffer.from(serverRow.blob_data, 'base64')
          clientBlobs.set(key, bytes)
          return bytes
        }

        const internalBytes = Buffer.from(serverRow.blob_data, 'base64')
        let bytes: Uint8Array
        try {
          JSON.parse(internalBytes.toString('utf8'))
          bytes = Buffer.from(serverRow.blob_data, 'utf8')
        }
        catch {
          bytes = internalBytes
        }
        clientBlobs.set(key, bytes)
        return bytes
      }

      const configuredConversationId = process.env.CCURSOR_LOCAL_HISTORY_CONVERSATION_ID
      const candidateRows = configuredConversationId
        ? cursorState.prepare(`
            SELECT h.composerId AS conversationId, k.value AS composerData
            FROM composerHeaders AS h
            JOIN cursorDiskKV AS k ON k.key = 'composerData:' || h.composerId
            WHERE h.composerId = ? AND coalesce(h.isSubagent, 0) = 0
            LIMIT 1
          `).all(configuredConversationId)
        : cursorState.prepare(`
            SELECT h.composerId AS conversationId, k.value AS composerData
            FROM composerHeaders AS h
            JOIN cursorDiskKV AS k ON k.key = 'composerData:' || h.composerId
            WHERE coalesce(h.isSubagent, 0) = 0
            ORDER BY h.lastUpdatedAt DESC
            LIMIT 50
          `).all()

      let candidate: LocalConversationCandidate | undefined
      for (const row of candidateRows as Array<Record<string, unknown>>) {
        try {
          const conversationId = String(row.conversationId ?? '')
          const composerDataText = toText(row.composerData)
          const conversationState = decodeConversationState(composerDataText)
          if (conversationId && conversationState) {
            const systemBytes = readLocalBlob(conversationState.rootPromptMessagesJson[0]!)
            if (!systemBytes)
              continue
            const systemRoot = JSON.parse(Buffer.from(systemBytes).toString('utf8')) as Record<string, unknown>
            const providerOptions = systemRoot.providerOptions as Record<string, unknown> | undefined
            const cursorOptions = providerOptions?.cursor as Record<string, unknown> | undefined
            const promptSchemaEpoch = cursorOptions?.promptSchemaEpoch
            if (!configuredConversationId && promptSchemaEpoch !== undefined)
              continue
            candidate = { conversationId, composerDataText, conversationState }
            break
          }
        }
        catch {
          // Skip malformed recent rows; the selected row must have a usable state.
        }
      }
      if (!candidate) {
        const configuredPrefix = configuredConversationId?.slice(0, 8)
        throw new Error(configuredPrefix
          ? `Configured local conversation ${configuredPrefix} is not replayable`
          : 'No replayable local conversation was found')
      }

      const readCounts = (): DatabaseCounts => ({
        cursorBlobCount: Number((cursorState.prepare(
          'SELECT count(*) AS count FROM cursorDiskKV WHERE key LIKE \'agentKv:blob:%\'',
        ).get() as { count: number }).count),
        serverBlobCount: Number((cursorPlusState.prepare(
          'SELECT count(*) AS count FROM agent_blobs',
        ).get() as { count: number }).count),
        checkpointCount: Number((cursorPlusState.prepare(
          'SELECT count(*) AS count FROM conversation_checkpoints',
        ).get() as { count: number }).count),
        targetCheckpointCount: Number((cursorPlusState.prepare(
          'SELECT count(*) AS count FROM conversation_checkpoints WHERE conversation_id = ?',
        ).get(candidate.conversationId) as { count: number }).count),
      })

      const initialCounts = readCounts()
      const initialComposerDataHash = hashText(candidate.composerDataText)
      const providerRequests: ResponsesBody[] = []

      process.env.BYOK_AGENT_DB_PATH = join(temporaryDirectory, 'history.sqlite')
      await resetAgentDatabaseForTests()
      resetBlobCacheForTests()
      resetProviderInstanceCache()
      const temporaryDatabaseAudit = new DatabaseSync(process.env.BYOK_AGENT_DB_PATH, { readOnly: true })
      const temporaryBlobCount = Number((temporaryDatabaseAudit.prepare(
        'SELECT count(*) AS count FROM agent_blobs',
      ).get() as { count: number }).count)
      temporaryDatabaseAudit.close()
      expect(temporaryBlobCount).toBe(0)
      setProvidersForTests({
        $schemaVersion: 1,
        providers: [{
          id: 'local-history-e2e-provider',
          name: 'Local History E2E',
          type: 'openai-responses',
          baseUrl: 'https://local-history-e2e.invalid/v1',
          auth: { kind: 'apiKey', value: 'local-history-e2e-key' },
          models: [{
            id: 'local-history-e2e',
            apiModel: 'gpt-local-history-e2e',
            displayName: 'Local History E2E',
            contextTokenLimit: 1_000_000,
            thinking: false,
          }],
        }],
      })
      providerTransport.fetch.mockReset()
      providerTransport.fetch.mockImplementation(async (_endpoint: string, options: RequestInit) => {
        providerRequests.push(JSON.parse(String(options.body)) as ResponsesBody)
        return createTextProviderResponse(`local-replay-response-${providerRequests.length}`)
      })

      setQueuedFollowUpGraceForTests(0)
      server = Fastify({ logger: false })
      await server.register(fastifyConnectPlugin, {
        routes(router) {
          registerAgentService(router)
          registerBidiService(router)
        },
      })
      const serverBaseUrl = await server.listen({ host: '127.0.0.1', port: 0 })

      const sendRun = async (message: AgentClientMessage): Promise<AgentServerMessage[]> => {
        const transport = createTestTransport(serverBaseUrl)
        const agentClient = createClient(AgentService, transport)
        const bidiClient = createClient(BidiService, transport)
        const requestId = `local-history-${randomUUID()}`
        let appendSeqno = 0n
        const frames: AgentServerMessage[] = []
        const stream = agentClient.runSSE({ requestId })
        await appendAgentMessage(bidiClient, requestId, appendSeqno++, message)

        for await (const frame of stream) {
          frames.push(frame)
          if (frame.message.case !== 'kvServerMessage')
            continue
          if (frame.message.value.message.case === 'setBlobArgs') {
            const blob = frame.message.value.message.value
            validateNativeIdentifier(blob.blobId, blob.blobData)
            clientBlobs.set(blobKey(blob.blobId), blob.blobData)
            continue
          }
          if (frame.message.value.message.case !== 'getBlobArgs')
            continue

          const blobData = readLocalBlob(frame.message.value.message.value.blobId)
          if (!blobData)
            throw new Error('A required local history blob is unavailable')
          await appendAgentMessage(
            bidiClient,
            requestId,
            appendSeqno++,
            create(AgentClientMessageSchema, {
              message: {
                case: 'kvClientMessage',
                value: {
                  id: frame.message.value.id,
                  message: {
                    case: 'getBlobResult',
                    value: { blobData },
                  },
                },
              },
            }),
          )
        }
        return frames
      }

      const validateCheckpoint = (state: ConversationStateStructure): void => {
        for (const rootIdentifier of state.rootPromptMessagesJson) {
          const rootBytes = readLocalBlob(rootIdentifier)
          if (!rootBytes)
            throw new Error('A final root blob is unavailable')
          validateNativeIdentifier(rootIdentifier, rootBytes)
          expect(() => JSON.parse(Buffer.from(rootBytes).toString('utf8'))).not.toThrow()
        }

        const latestTurnIdentifier = state.turns.at(-1)
        if (!latestTurnIdentifier)
          throw new Error('Final checkpoint has no turn')
        const turnBytes = readLocalBlob(latestTurnIdentifier)
        if (!turnBytes)
          throw new Error('The latest turn blob is unavailable')
        validateNativeIdentifier(latestTurnIdentifier, turnBytes)
        const turn = fromBinary(ConversationTurnStructureSchema, turnBytes)
        if (turn.turn.case !== 'agentConversationTurn')
          throw new Error('The latest turn is not an agent turn')

        const userBytes = readLocalBlob(turn.turn.value.userMessage)
        if (!userBytes)
          throw new Error('The latest turn user blob is unavailable')
        validateBinaryIdentifier(turn.turn.value.userMessage, userBytes)
        expect(() => fromBinary(UserMessageSchema, userBytes)).not.toThrow()

        for (const stepIdentifier of turn.turn.value.steps) {
          const stepBytes = readLocalBlob(stepIdentifier)
          if (!stepBytes)
            throw new Error('A latest-turn step blob is unavailable')
          validateBinaryIdentifier(stepIdentifier, stepBytes)
          expect(fromBinary(ConversationStepSchema, stepBytes).message.case).toBeTruthy()
        }
      }

      const resumeMessage = createResumeMessage(
        candidate.conversationId,
        candidate.conversationState,
      )
      const parsedResume = parseRunRequest(
        toJson(AgentClientMessageSchema, resumeMessage) as Record<string, unknown>,
      )
      expect(parsedResume.historyBlobIds).toHaveLength(candidate.conversationState.rootPromptMessagesJson.length)
      expect(parsedResume.historyTurnBlobIds).toHaveLength(candidate.conversationState.turns.length)

      const firstFrames = await sendRun(resumeMessage)
      const firstCheckpoint = latestCheckpoint(firstFrames)
      validateCheckpoint(firstCheckpoint)
      expect(providerRequests).toHaveLength(1)

      const secondRoundMarker = `local-history-continuation-${randomUUID()}`
      const secondFrames = await sendRun(createUserMessage(
        candidate.conversationId,
        firstCheckpoint,
        temporaryDirectory,
        secondRoundMarker,
      ))
      const secondCheckpoint = latestCheckpoint(secondFrames)
      validateCheckpoint(secondCheckpoint)
      expect(providerRequests).toHaveLength(2)
      expect(secondCheckpoint.rootPromptMessagesJson.length)
        .toBeGreaterThan(firstCheckpoint.rootPromptMessagesJson.length)
      expect(JSON.stringify(providerRequests[1].input).includes(secondRoundMarker)).toBe(true)

      const firstRootKeys = new Set(firstCheckpoint.rootPromptMessagesJson.map(blobKey))
      const preservedRootCount = secondCheckpoint.rootPromptMessagesJson
        .map(blobKey)
        .filter(key => firstRootKeys.has(key))
        .length
      expect(preservedRootCount).toBeGreaterThanOrEqual(
        Math.max(1, firstCheckpoint.rootPromptMessagesJson.length - 2),
      )

      const finalComposerDataRow = cursorState.prepare(
        'SELECT value FROM cursorDiskKV WHERE key = \'composerData:\' || ? LIMIT 1',
      ).get(candidate.conversationId) as Record<string, unknown> | undefined
      if (!finalComposerDataRow)
        throw new Error('Selected composer data disappeared during read-only replay')
      const finalCounts = readCounts()
      expect(finalCounts).toEqual(initialCounts)
      expect(hashText(toText(finalComposerDataRow.value))).toBe(initialComposerDataHash)
    }
    finally {
      if (server)
        await server.close()
      await resetAgentDatabaseForTests()
      resetBlobCacheForTests()
      resetProviderInstanceCache()
      if (previousDatabasePath === undefined)
        delete process.env.BYOK_AGENT_DB_PATH
      else
        process.env.BYOK_AGENT_DB_PATH = previousDatabasePath
      try {
        cursorState.exec('ROLLBACK')
      }
      finally {
        cursorState.close()
      }
      try {
        cursorPlusState.exec('ROLLBACK')
      }
      finally {
        cursorPlusState.close()
      }
      rmSync(temporaryDirectory, { recursive: true, force: true })
    }
  },
  120_000,
)
