import { fromBinary } from '@bufbuild/protobuf'
import type { AgentServerMessage } from '../../gen/agent_v1_pb'
import { ConversationTurnStructureSchema } from '../../gen/agent_v1_pb'
import type { AgentSession } from './session'
import {
  blobDataMatchesId,
  blobIdFromWireBytes,
  blobIdToWireBytes,
  decodeBlob,
  encodeBlob,
  isCanonicalBlobId,
} from './blob'
import { cacheBlob, getCachedBlob, warmupBlobsAsync } from './blobStore'
import { kvGetBlob, kvMessage } from './stream'
import {
  throwIfSessionCancelled,
  waitForMessageMatchingWithHeartbeat,
  waitForPromiseWithHeartbeat,
} from './wait'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateHistoryMessage(value: unknown): asserts value is Record<string, unknown> {
  if (!isRecord(value)
    || !['system', 'user', 'assistant', 'tool'].includes(String(value.role))
    || !(typeof value.content === 'string' || Array.isArray(value.content))) {
    throw new Error('history_blob_invalid: message')
  }
}

/** Keep gets strictly sequential because older clients omit the response id. */
export async function* fetchClientBlobBytes(
  session: AgentSession | null,
  blobId: Uint8Array,
  allocateId: () => number,
): AsyncGenerator<AgentServerMessage, Uint8Array, void> {
  if (!session)
    throw new Error('client_blob_unavailable: no session')
  throwIfSessionCancelled(session)
  if (session.closed)
    throw new Error('client_blob_unavailable: connection closed')

  const requestId = allocateId()
  yield kvGetBlob(requestId, blobId)
  const message = yield* waitForMessageMatchingWithHeartbeat(
    session,
    (candidate) => {
      const kvMessageCandidate = candidate.kvClientMessage as Record<string, unknown> | undefined
      return !!kvMessageCandidate?.getBlobResult
        && (kvMessageCandidate.id === undefined || Number(kvMessageCandidate.id) === requestId)
    },
    10_000,
  )

  throwIfSessionCancelled(session)
  if (!message)
    throw new Error('client_blob_unavailable: timeout or connection closed')

  const kvClientMessage = message.kvClientMessage as Record<string, unknown>
  const result = kvClientMessage.getBlobResult as Record<string, unknown>
  if (result.error)
    throw new Error('client_blob_unavailable: client returned error')
  if (result.blobData instanceof Uint8Array)
    return result.blobData
  if (typeof result.blobData === 'string')
    return Buffer.from(result.blobData, 'base64')
  if (result.blobData === undefined)
    return new Uint8Array()
  throw new Error('client_blob_invalid: invalid bytes')
}

async function* ensureStoredBlob(
  blobId: string,
  kind: 'json' | 'binary',
  session: AgentSession | null,
  allocateId: () => number,
): AsyncGenerator<AgentServerMessage, string, void> {
  yield* waitForPromiseWithHeartbeat(warmupBlobsAsync([blobId]))
  let blobData = getCachedBlob(blobId)
  if (blobData === undefined) {
    const wireBytes = yield* fetchClientBlobBytes(session, blobIdToWireBytes(blobId), allocateId)
    blobData = kind === 'json' && !isCanonicalBlobId(blobId)
      ? Buffer.from(wireBytes).toString('utf8')
      : Buffer.from(wireBytes).toString('base64')
  }

  if (!blobDataMatchesId(blobId, blobData))
    throw new Error(`history_blob_mismatch: ${blobId}`)
  if (getCachedBlob(blobId) === undefined)
    cacheBlob(blobId, blobData)
  return blobData
}

async function* ensureJsonRootBlob(
  blobId: string,
  session: AgentSession | null,
  allocateId: () => number,
): AsyncGenerator<AgentServerMessage, string, void> {
  return yield* ensureStoredBlob(blobId, 'json', session, allocateId)
}

async function* ensureBinaryBlob(
  blobId: string,
  session: AgentSession | null,
  allocateId: () => number,
): AsyncGenerator<AgentServerMessage, Uint8Array, void> {
  const blobData = yield* ensureStoredBlob(blobId, 'binary', session, allocateId)
  return Buffer.from(blobData, 'base64')
}

/** Restore direct JSON roots and migrate historical textual IDs to native IDs. */
export async function* ensureAndMigrateHistoryRoots(
  blobIds: string[],
  session: AgentSession | null,
  allocateId: () => number,
): AsyncGenerator<AgentServerMessage, string[], void> {
  const migratedIds: string[] = []
  for (const blobId of blobIds) {
    const blobData = yield* ensureJsonRootBlob(blobId, session, allocateId)
    const message = decodeBlob(blobData)
    validateHistoryMessage(message)

    if (isCanonicalBlobId(blobId)) {
      migratedIds.push(blobId)
      continue
    }

    const migratedBlob = encodeBlob(message)
    cacheBlob(migratedBlob.blobId, migratedBlob.blobData)
    yield kvMessage(allocateId(), migratedBlob.blobId, migratedBlob.blobData)
    migratedIds.push(migratedBlob.blobId)
  }
  return migratedIds
}

/** Restore only the latest resume turn and its direct user/step references. */
export async function* ensureResumeTurnBlobs(
  turnBlobId: string,
  session: AgentSession | null,
  allocateId: () => number,
): AsyncGenerator<AgentServerMessage, void, void> {
  const turnBytes = yield* ensureBinaryBlob(turnBlobId, session, allocateId)
  const turn = fromBinary(ConversationTurnStructureSchema, turnBytes)
  if (turn.turn.case !== 'agentConversationTurn')
    throw new Error('resume_turn_invalid')

  yield* ensureBinaryBlob(
    blobIdFromWireBytes(turn.turn.value.userMessage),
    session,
    allocateId,
  )
  for (const stepIdentifier of turn.turn.value.steps) {
    yield* ensureBinaryBlob(
      blobIdFromWireBytes(stepIdentifier),
      session,
      allocateId,
    )
  }
}
