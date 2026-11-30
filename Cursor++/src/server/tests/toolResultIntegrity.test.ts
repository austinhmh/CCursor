import type { JsonObject } from '@bufbuild/protobuf'
import type { AgentServerMessage } from '../gen/agent_v1_pb'
import type { AgentSession } from '../handlers/agent/session'
import type { LLMMessage, LLMToolResultBlock } from '../handlers/llm/types'
import { randomUUID } from 'node:crypto'
import { fromJson, toBinary, toJsonString } from '@bufbuild/protobuf'
import { ConnectError } from '@connectrpc/connect'
import { describe, expect, it } from 'vitest'
import { AgentClientMessageSchema, AgentServerMessageSchema } from '../gen/agent_v1_pb'
import { ErrorDetailsSchema } from '../gen/aiserver_v1_shared_pb'
import { finalizeExecTool } from '../handlers/agent/execRuntime'
import { appendMessage, closeSession, createEphemeralSession, getOrCreateSession, markSessionClosed, pushSessionMessage } from '../handlers/agent/session'
import { buildToolArgs } from '../handlers/agent/toolBuilders'
import { buildExecToolResult, buildShellToolResult, buildToolResultText } from '../handlers/agent/toolResults'
import { buildExecArgs } from '../handlers/agent/tools'
import { makeToolError } from '../handlers/errors'
import { anthropicStateStrategy } from '../handlers/llm/stateStrategy'

function startShellFinalization(session: AgentSession) {
  const messages: LLMMessage[] = []
  const results: LLMToolResultBlock[] = []
  const frames: AgentServerMessage[] = []
  const completion = (async () => {
    for await (const frame of finalizeExecTool({
      session,
      toolName: 'Shell',
      callId: 'shell-integrity',
      cursorToolType: 'shellToolCall',
      execMessageId: 17,
      modelCallId: 'offline-model',
      startedArgs: { command: 'offline-not-executed', toolCallId: 'shell-integrity' },
      input: { command: 'offline-not-executed' },
      roundContext: {
        createToolResult: anthropicStateStrategy.createToolResult.bind(anthropicStateStrategy),
        recordToolResult(_messages, result) { results.push(result) },
      },
      messages,
    })) {
      frames.push(frame)
    }
  })()
  return { completion, results, frames }
}

describe('shell transport results', () => {
  it.each([
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ])('preserves stdout and a nonzero exit for arrival order %s, %s, %s', async (...arrivalOrder) => {
    const session = getOrCreateSession(randomUUID())
    const messages: JsonObject[] = [
      { execClientMessage: { id: 17, shellStream: { stdout: { data: 'AUDIT_OUTPUT\n' } } } },
      { execClientMessage: { id: 17, shellStream: { exit: { code: 23, cwd: '/offline' } } } },
      { execClientControlMessage: { streamClose: { id: 17 } } },
    ]
    try {
      for (const sequence of arrivalOrder) {
        const bytes = toBinary(AgentClientMessageSchema, fromJson(AgentClientMessageSchema, messages[sequence]))
        appendMessage(session.requestId, '', BigInt(sequence), bytes)
      }
      const observed = startShellFinalization(session)
      await observed.completion
      expect(observed.results).toHaveLength(1)
      expect(observed.results[0]).toMatchObject({ isError: true })
      expect(observed.results[0].content).toContain('AUDIT_OUTPUT')
      expect(observed.results[0].content).toContain('exit_code: 23')
      expect(observed.frames.map(frame => toJsonString(AgentServerMessageSchema, frame)).join('\n')).toContain('"exitCode":23')
    }
    finally {
      closeSession(session.requestId)
    }
  })

  it('reports a closed shell stream without an exit as a failed call the round goes on from', async () => {
    const session = createEphemeralSession(randomUUID())
    pushSessionMessage(session, { execClientMessage: { id: 17, shellStream: { stdout: { data: 'partial output' } } } })
    pushSessionMessage(session, { execClientControlMessage: { streamClose: { id: 17 } } })
    const observed = startShellFinalization(session)
    await observed.completion
    expect(observed.results).toHaveLength(1)
    expect(observed.results[0].isError).toBe(true)
    expect(observed.results[0].content).toContain('exit_code: -1')
    expect(observed.results[0].content).toContain('partial output')
    expect(observed.results[0].content).toContain('may already have executed')
    expect(observed.frames.some(frame => toJsonString(AgentServerMessageSchema, frame).includes('toolCallCompleted'))).toBe(true)
  })

  it('never reports success after the connection closes without an exit', async () => {
    const session = createEphemeralSession(randomUUID())
    pushSessionMessage(session, { execClientMessage: { id: 17, shellStream: { stdout: { data: 'partial output' } } } })
    markSessionClosed(session)
    const observed = startShellFinalization(session)
    const error = await observed.completion.catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(ConnectError)
    if (!(error instanceof ConnectError))
      throw new Error('expected a structured transport error')
    const details = error.findDetails(ErrorDetailsSchema)[0]
    expect(details.details?.isRetryable).toBe(false)
    expect(details.details?.detail).toContain('may already have executed')
    expect(makeToolError(error)).toBe(error)
    expect(observed.results).toEqual([])
    expect(observed.frames.every(frame => !toJsonString(AgentServerMessageSchema, frame).includes('toolCallCompleted'))).toBe(true)
  })

  it('accepts a received exit frame whose proto3 zero code is omitted', async () => {
    const session = createEphemeralSession(randomUUID())
    pushSessionMessage(session, { execClientMessage: { id: 17, shellStream: { exit: {} } } })
    const observed = startShellFinalization(session)
    await observed.completion
    expect(observed.results[0].isError).toBeFalsy()
    expect(observed.results[0].content).toContain('exit_code: 0')
  })

  it.each([
    { event: { rejected: { reason: 'not approved' } }, isError: true, text: 'not approved' },
    { event: { permissionDenied: { error: 'not permitted' } }, isError: true, text: 'not permitted' },
    { event: { backgrounded: { shellId: 41, pid: 1234, msToWait: 0 } }, isError: false, text: 'Shell ID: 41' },
  ])('preserves explicit terminal event $event', async ({ event, isError, text }) => {
    const session = createEphemeralSession(randomUUID())
    pushSessionMessage(session, { execClientMessage: { id: 17, shellStream: event } })
    const observed = startShellFinalization(session)
    await observed.completion
    expect(Boolean(observed.results[0].isError)).toBe(isError)
    expect(observed.results[0].content).toContain(text)
  })
})

describe('shell parameter contract', () => {
  it.each([0, 1234, 45000])('passes public arguments and preserves block_until_ms=%s', (timeout) => {
    const input = {
      command: 'offline-not-executed',
      working_directory: '/requested/directory',
      workingDirectory: '/legacy/directory',
      block_until_ms: timeout,
      timeout: 7000,
    }
    for (const argumentsObject of [buildToolArgs('Shell', input, 'shell-arguments'), buildExecArgs('Shell', input, 'shell-arguments')]) {
      expect(argumentsObject.workingDirectory).toBe('/requested/directory')
      expect(argumentsObject.timeout).toBe(timeout)
    }
    const result = buildShellToolResult(input, { stdout: '', stderr: '', exitCode: 0, cwd: '' })
    expect(result.result.value.workingDirectory).toBe('/requested/directory')
  })

  it('keeps legacy aliases and the existing default timeout', () => {
    expect(buildExecArgs('Shell', { command: 'offline', cwd: '/legacy', timeout: 0 }, 'legacy')).toMatchObject({ workingDirectory: '/legacy', timeout: 0 })
    expect(buildExecArgs('Shell', { command: 'offline' }, 'default')).toMatchObject({ workingDirectory: '', timeout: 30000 })
  })
})

describe('tool result text preservation', () => {
  it('does not let a long command consume the stdout and stderr budget', () => {
    const input = { command: `LONG_COMMAND_${'c'.repeat(6000)}` }
    const stdout = 'o'.repeat(6000)
    const stderr = 'e'.repeat(4000)
    const result = buildShellToolResult(input, { stdout, stderr, exitCode: 23 })
    const text = buildToolResultText('shellToolCall', result, input)
    expect(text).toBe(`exit_code: 23\n\nstdout:\n${stdout}\n\nstderr:\n${stderr}`)
    expect(result.result.value.command).toBe(input.command)
  })

  it('keeps the existing head/tail guard even for direct results without truncation fields', () => {
    const input = { command: 'offline' }
    const output = `HEAD_MARKER${'x'.repeat(15000)}TAIL_MARKER`
    const text = buildToolResultText('shellToolCall', { result: { case: 'success', value: { output, exitCode: 0 } } }, input)
    expect(text).toContain('HEAD_MARKER')
    expect(text).toContain('TAIL_MARKER')
    expect(text).toContain('chars elided')
    expect(text.length).toBeLessThan(10300)
  })

  it.each([false, true])('preserves client-returned Read content and its truncated=%s metadata', (truncated) => {
    const input = { path: '/offline/large.txt' }
    const content = `START\n${'line\n'.repeat(4000)}END`
    const result = buildExecToolResult('readToolCall', {
      readResult: { success: { path: input.path, content, truncated, rangeApplied: true } },
    }, input)
    expect(buildToolResultText('readToolCall', result, input)).toBe(content)
    expect(result.result.value.truncated).toBe(truncated)
    expect(result.result.value.rangeApplied).toBe(true)
  })
})
