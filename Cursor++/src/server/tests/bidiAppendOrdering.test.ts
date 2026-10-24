import type { JsonObject } from '@bufbuild/protobuf'
import { randomUUID } from 'node:crypto'
import { fromJson, toBinary } from '@bufbuild/protobuf'
import { Code } from '@connectrpc/connect'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentClientMessageSchema } from '../gen/agent_v1_pb'
import {
  appendMessage,
  attachSessionTransport,
  closeSession,
  getOrCreateSession,
  MAX_PENDING_APPEND_BYTES,
  MAX_PENDING_APPENDS,
  SESSION_RETENTION_MS,
  waitForMessageMatching,
} from '../handlers/agent/session'
import { AgentRunAbortedError, waitForExecMessageMatching } from '../handlers/agent/wait'

const requestIds = new Set<string>()

function createSession() {
  const requestId = randomUUID()
  requestIds.add(requestId)
  return getOrCreateSession(requestId)
}

function createUserMessage(text: string): JsonObject {
  return { conversationAction: { userMessageAction: { userMessage: { text } } } }
}

function encodeMessage(message: JsonObject): Uint8Array {
  return toBinary(AgentClientMessageSchema, fromJson(AgentClientMessageSchema, message))
}

function appendJson(requestId: string, sequence: bigint, message: JsonObject): void {
  appendMessage(requestId, Buffer.from(encodeMessage(message)).toString('hex'), sequence, new Uint8Array())
}

beforeEach(() => vi.useFakeTimers())

afterEach(() => {
  for (const requestId of requestIds)
    closeSession(requestId)
  vi.advanceTimersByTime(SESSION_RETENTION_MS)
  requestIds.clear()
  vi.useRealTimers()
})

describe('ordered BidiAppend delivery', () => {
  it('holds later input until the missing sequence arrives, across both encodings', async () => {
    const session = createSession()
    const first = createUserMessage('first')
    const second = createUserMessage('second')
    const pending = waitForMessageMatching(session, () => true, null)

    appendMessage(session.requestId, '', 1n, encodeMessage(second))
    expect(session.messages).toEqual([])
    appendJson(session.requestId, 0n, first)

    expect(await pending).toEqual(first)
    expect(await waitForMessageMatching(session, () => true, null)).toEqual(second)
    expect(session.appendSequence?.pending.size).toBe(0)
    expect(session.appendSequence?.pendingBytes).toBe(0)
  })

  it('deduplicates pending and already delivered retries', () => {
    const session = createSession()
    const first = createUserMessage('first')
    const second = createUserMessage('second')
    appendJson(session.requestId, 1n, second)
    appendMessage(session.requestId, '', 1n, encodeMessage(second))
    appendJson(session.requestId, 0n, first)
    appendJson(session.requestId, 0n, first)
    appendJson(session.requestId, 1n, second)
    expect(session.messages).toEqual([first, second])
  })

  it('rejects conflicting pending retries and wakes an existing waiter with the error', async () => {
    const session = createSession()
    appendJson(session.requestId, 1n, createUserMessage('original'))
    const pending = waitForMessageMatching(session, () => true, null)
    expect(() => appendJson(session.requestId, 1n, createUserMessage('conflicting'))).toThrow(/different data/)
    await expect(pending).rejects.toMatchObject({ code: Code.InvalidArgument })
    expect(session.closed).toBe(true)
    expect(session.appendSequence?.pending.size).toBe(0)
  })

  it('counts heartbeat sequence numbers without delivering heartbeats as run input', () => {
    const session = createSession()
    const message = createUserMessage('after heartbeat')
    appendJson(session.requestId, 1n, message)
    appendJson(session.requestId, 0n, { clientHeartbeat: {} })
    expect(session.messages).toEqual([message])
  })

  it('does not round int64 sequence numbers through JavaScript numbers', () => {
    const session = createSession()
    appendJson(session.requestId, 9007199254740992n, createUserMessage('first'))
    appendJson(session.requestId, 9007199254740993n, createUserMessage('second'))
    expect(session.appendSequence?.pending.size).toBe(2)
  })

  it('rejects malformed or inconsistent wire payloads instead of acknowledging them', () => {
    const session = createSession()
    const payload = encodeMessage(createUserMessage('valid'))
    expect(() => appendMessage(session.requestId, 'xyz', 0n, new Uint8Array())).toThrow(/hexadecimal/)
    expect(() => appendMessage(session.requestId, '', -1n, payload)).toThrow(/non-negative/)
    expect(() => appendMessage(session.requestId, '', 0n, new Uint8Array())).toThrow(/requires data/)
    expect(() => appendMessage(session.requestId, '00', 0n, payload)).toThrow(/disagree/)
    expect(session.messages).toEqual([])
  })

  it('fails the active waiter when protobuf decoding fails', async () => {
    const session = createSession()
    const pending = waitForMessageMatching(session, () => true, null)
    expect(() => appendMessage(session.requestId, '', 0n, new Uint8Array([255]))).toThrow(/invalid AgentClientMessage/)
    await expect(pending).rejects.toMatchObject({ code: Code.InvalidArgument })
  })

  it('allows the gap-filling message to drain a completely full reorder buffer', () => {
    const session = createSession()
    const message = createUserMessage('buffered')
    for (let sequence = 1; sequence <= MAX_PENDING_APPENDS; sequence++)
      appendJson(session.requestId, BigInt(sequence), message)
    appendJson(session.requestId, 0n, createUserMessage('gap filler'))
    expect(session.messages).toHaveLength(MAX_PENDING_APPENDS + 1)
    expect(session.appendSequence?.pending.size).toBe(0)
  })

  it('fails closed rather than growing an unbounded reorder buffer', () => {
    const session = createSession()
    const message = createUserMessage('buffered')
    for (let sequence = 1; sequence <= MAX_PENDING_APPENDS; sequence++)
      appendJson(session.requestId, BigInt(sequence), message)
    expect(() => appendJson(session.requestId, BigInt(MAX_PENDING_APPENDS + 1), message)).toThrow(/buffer limit/)
    expect(session.closed).toBe(true)
    expect(session.appendSequence?.pendingBytes).toBe(0)
  })

  it('enforces the encoded byte budget before accepting another out-of-order payload', () => {
    const session = createSession()
    appendJson(session.requestId, 1n, createUserMessage('buffered'))
    if (!session.appendSequence)
      throw new Error('expected a reorder buffer')
    session.appendSequence.pendingBytes = MAX_PENDING_APPEND_BYTES
    expect(() => appendJson(session.requestId, 2n, createUserMessage('over budget'))).toThrow(/buffer limit/)
    expect(session.closed).toBe(true)
  })
})

describe('ordered session lifecycle', () => {
  it('expires unclaimed input but does not apply a gap timeout to an active RunSSE', async () => {
    const unclaimed = createSession()
    appendJson(unclaimed.requestId, 1n, createUserMessage('unclaimed'))
    const active = createSession()
    const controller = new AbortController()
    const detach = attachSessionTransport(active, controller.signal)
    appendJson(active.requestId, 1n, createUserMessage('still waiting for zero'))
    const pending = waitForExecMessageMatching(active, 17, () => true, null)

    vi.advanceTimersByTime(SESSION_RETENTION_MS * 2)
    expect(unclaimed.closed).toBe(true)
    expect(active.closed).toBe(false)
    controller.abort()
    await expect(pending).rejects.toBeInstanceOf(AgentRunAbortedError)
    expect(active.appendSequence?.pending.size).toBe(0)
    detach()
  })

  it('rejects a second consumer without taking ownership of the existing stream', () => {
    const session = createSession()
    const original = new AbortController()
    const duplicate = new AbortController()
    const detach = attachSessionTransport(session, original.signal)
    expect(() => attachSessionTransport(session, duplicate.signal)).toThrow(/already has a RunSSE consumer/)
    duplicate.abort()
    expect(session.closed).toBe(false)
    original.abort()
    expect(session.closed).toBe(true)
    detach()
  })

  it('drops buffered future messages when an in-order cancellation arrives', () => {
    const session = createSession()
    appendJson(session.requestId, 1n, createUserMessage('must not execute'))
    appendJson(session.requestId, 0n, { conversationAction: { cancelAction: { reason: 'user_stopped_generation' } } })
    expect(session.cancelledReason).toBe('user_stopped_generation')
    expect(session.messages).toEqual([])
    expect(session.appendSequence?.pending.size).toBe(0)
  })

  it('silently drops late appends that reach a finished stream', () => {
    const session = createSession()
    appendJson(session.requestId, 0n, createUserMessage('original run'))
    closeSession(session.requestId)
    expect(() => appendJson(session.requestId, 5n, createUserMessage('queued after turn end'))).not.toThrow()
    expect(getOrCreateSession(session.requestId)).toBe(session)
    expect(session.messages).toEqual([])
    vi.advanceTimersByTime(SESSION_RETENTION_MS)
    expect(getOrCreateSession(session.requestId)).not.toBe(session)
  })

  it('lets a new stream reuse the request ID after the previous run finished (RunSSE first)', async () => {
    const finished = createSession()
    const firstController = new AbortController()
    attachSessionTransport(finished, firstController.signal)()
    closeSession(finished.requestId)

    const renewed = getOrCreateSession(finished.requestId, { renewFinished: true })
    expect(renewed).not.toBe(finished)
    const detach = attachSessionTransport(renewed, new AbortController().signal)
    const queued = createUserMessage('queued message')
    appendJson(finished.requestId, 0n, queued)
    expect(await waitForMessageMatching(renewed, () => true, null)).toEqual(queued)
    detach()
  })

  it('lets a new stream reuse the request ID when its first append arrives before RunSSE', async () => {
    const finished = createSession()
    closeSession(finished.requestId)
    const queued = createUserMessage('queued message')
    appendJson(finished.requestId, 0n, queued)

    const renewed = getOrCreateSession(finished.requestId, { renewFinished: true })
    expect(renewed).not.toBe(finished)
    expect(await waitForMessageMatching(renewed, () => true, null)).toEqual(queued)
  })

  it('never replaces a session whose RunSSE consumer is still attached', () => {
    const active = createSession()
    const detach = attachSessionTransport(active, new AbortController().signal)
    expect(getOrCreateSession(active.requestId, { renewFinished: true })).toBe(active)
    detach()
  })
})
