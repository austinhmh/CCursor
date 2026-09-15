import { createHash } from 'node:crypto'
import { create, fromBinary, toBinary } from '@bufbuild/protobuf'
import { describe, expect, it } from 'vitest'
import {
  ConversationStepSchema,
  ConversationSummaryArchiveSchema,
  ConversationTurnStructureSchema,
  ThinkingMessageSchema,
} from '../gen/agent_v1_pb'
import {
  blobDataMatchesId,
  blobIdFromWireBytes,
  blobIdToWireBytes,
  encodeBinaryBlob,
  encodeBlob,
  isCanonicalBlobId,
  parseCanonicalBlobId,
} from '../handlers/agent/blob'
import { createCompactionArtifacts } from '../handlers/agent/compactionStrategy'
import { checkpoint, kvMessage } from '../handlers/agent/stream'
import { ActiveTurnTracker } from '../handlers/agent/turnTracker'

describe('cursor native blob wire contract', () => {
  it('stores JSON as raw UTF-8 bytes under its exact-byte SHA-256 identifier', () => {
    const message = { role: 'user', content: 'Wire JSON' }
    const blob = encodeBlob(message)
    const rawBytes = Buffer.from(JSON.stringify(message), 'utf8')
    const expectedIdentifier = createHash('sha256').update(rawBytes).digest()
    const frame = kvMessage(1, blob.blobId, blob.blobData)

    expect(isCanonicalBlobId(blob.blobId)).toBe(true)
    expect(blobIdToWireBytes(blob.blobId)).toEqual(expectedIdentifier)
    expect(blobDataMatchesId(blob.blobId, blob.blobData)).toBe(true)
    if (frame.message.case !== 'kvServerMessage' || frame.message.value.message.case !== 'setBlobArgs')
      throw new Error('Missing setBlobArgs')
    expect(frame.message.value.message.value.blobId).toEqual(expectedIdentifier)
    expect(frame.message.value.message.value.blobData).toEqual(rawBytes)
    expect(JSON.parse(Buffer.from(frame.message.value.message.value.blobData).toString('utf8'))).toEqual(message)

    const stateFrame = checkpoint([blob.blobId], 1, 100, 'AGENT_MODE_AGENT')
    if (stateFrame.message.case !== 'conversationCheckpointUpdate')
      throw new Error('Missing checkpoint')
    expect(stateFrame.message.value.rootPromptMessagesJson).toEqual([expectedIdentifier])
  })

  it('keeps protobuf payloads and nested turn references byte-exact', () => {
    const stepBytes = toBinary(ConversationStepSchema, create(ConversationStepSchema, {
      message: {
        case: 'thinkingMessage',
        value: create(ThinkingMessageSchema, { text: 'reasoning' }),
      },
    }))
    const userBlob = encodeBinaryBlob(Buffer.from('user-message'))
    const stepBlob = encodeBinaryBlob(stepBytes)
    const turnBlob = new ActiveTurnTracker(userBlob.blobId, [stepBlob.blobId], 'message-id').materializeTurnBlob()
    const frame = kvMessage(2, turnBlob.blobId, turnBlob.blobData, 'binary', turnBlob.blobDataRaw)

    if (frame.message.case !== 'kvServerMessage' || frame.message.value.message.case !== 'setBlobArgs')
      throw new Error('Missing setBlobArgs')
    expect(frame.message.value.message.value.blobData).toEqual(turnBlob.blobDataRaw)

    const turn = fromBinary(ConversationTurnStructureSchema, turnBlob.blobDataRaw!)
    if (turn.turn.case !== 'agentConversationTurn')
      throw new Error('Missing agent turn')
    expect(Buffer.from(turn.turn.value.userMessage)).toEqual(Buffer.from(blobIdToWireBytes(userBlob.blobId)))
    expect(turn.turn.value.steps.map(stepIdentifier => Buffer.from(stepIdentifier)))
      .toEqual([Buffer.from(blobIdToWireBytes(stepBlob.blobId))])
  })

  it('uses native identifiers inside summary archives without changing compaction policy', () => {
    const sourceBlob = encodeBlob({ role: 'user', content: 'old request' })
    const artifacts = createCompactionArtifacts({
      plan: {
        leading: [],
        summarizeEntries: [{
          blobId: sourceBlob.blobId,
          raw: { role: 'user', content: 'old request' },
          message: { role: 'user', content: 'old request' },
        }],
        keepTail: [],
      },
      summaryText: 'summary',
      previousSummaryArchiveIds: [],
    })

    const archive = artifacts.archiveBlobs[0]
    const decoded = fromBinary(ConversationSummaryArchiveSchema, archive.blobDataRaw!)
    expect(decoded.summarizedMessages.map(identifier => Buffer.from(identifier)))
      .toEqual([Buffer.from(blobIdToWireBytes(sourceBlob.blobId))])
    expect(Buffer.from(decoded.summaryMessage)).toEqual(Buffer.from(blobIdToWireBytes(artifacts.summaryBlobId)))
  })

  it('roundtrips native IDs and preserves historical textual IDs for migration', () => {
    const rawIdentifier = createHash('sha256').update('native').digest()
    const canonicalIdentifier = blobIdFromWireBytes(rawIdentifier)
    expect(blobIdToWireBytes(canonicalIdentifier)).toEqual(rawIdentifier)

    const legacyBlobData = Buffer.from(JSON.stringify({ role: 'user', content: 'Legacy' })).toString('base64')
    const legacyIdentifier = createHash('sha256').update(legacyBlobData).digest('base64')
    const legacyWireIdentifier = Buffer.from(legacyIdentifier, 'utf8')
    expect(blobIdFromWireBytes(legacyWireIdentifier)).toBe(legacyIdentifier)
    expect(Buffer.from(blobIdToWireBytes(legacyIdentifier))).toEqual(legacyWireIdentifier)
    expect(blobDataMatchesId(legacyIdentifier, legacyBlobData)).toBe(true)
  })

  it('sends historical JSON as the exact base64 text bytes used by its legacy hash', () => {
    const message = { role: 'user', content: 'Legacy payload' }
    const legacyBlobData = Buffer.from(JSON.stringify(message), 'utf8').toString('base64')
    const legacyIdentifier = createHash('sha256').update(legacyBlobData).digest('base64')
    const frame = kvMessage(3, legacyIdentifier, legacyBlobData, 'legacy-json')

    if (frame.message.case !== 'kvServerMessage' || frame.message.value.message.case !== 'setBlobArgs')
      throw new Error('Missing setBlobArgs')
    expect(Buffer.from(frame.message.value.message.value.blobId).toString('utf8')).toBe(legacyIdentifier)
    expect(Buffer.from(frame.message.value.message.value.blobData).toString('utf8')).toBe(legacyBlobData)
    expect(createHash('sha256').update(frame.message.value.message.value.blobData).digest('base64'))
      .toBe(legacyIdentifier)
  })

  it('rejects malformed identifiers that claim to be canonical SHA-256 values', () => {
    const malformedIdentifier = 'sha256:not-a-canonical-digest'

    expect(() => parseCanonicalBlobId(malformedIdentifier))
      .toThrow('history_blob_invalid: malformed sha256 identifier')
    expect(() => blobIdToWireBytes(malformedIdentifier))
      .toThrow('history_blob_invalid: malformed sha256 identifier')
    expect(() => isCanonicalBlobId(malformedIdentifier))
      .toThrow('history_blob_invalid: malformed sha256 identifier')
  })
})
