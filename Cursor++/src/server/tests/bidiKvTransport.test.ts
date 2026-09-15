import type { ConnectRouter } from '@connectrpc/connect'
import type { AgentClientMessage, AgentServerMessage } from '../gen/agent_v1_pb'
import type { AgentSession } from '../handlers/agent/session'
import { create } from '@bufbuild/protobuf'
import { expect, it, vi } from 'vitest'
import { AgentClientMessageSchema } from '../gen/agent_v1_pb'
import { fetchClientBlobBytes } from '../handlers/agent/blobTransfer'
import registerAgentService from '../services/core/AgentService'

const recovered = vi.hoisted(() => ({ bytes: undefined as Uint8Array | undefined }))
vi.mock('../handlers/agent/agentOrchestrator', () => ({
  async* handleRunRequest(_request: Record<string, unknown>, session: AgentSession) {
    recovered.bytes = yield* fetchClientBlobBytes(session, Buffer.from('referenced-part'), () => 71)
  },
}))

it('forwards HTTP/2 KV responses into the active session instead of dropping them as heartbeats', async () => {
  let run!: (requests: AsyncIterable<AgentClientMessage>) => AsyncIterable<AgentServerMessage>
  registerAgentService({
    service: (_service: unknown, implementation: { run: typeof run }) => { run = implementation.run },
  } as unknown as ConnectRouter)
  const payload = Buffer.from('binary-context-part')
  async function* clientMessages() {
    yield create(AgentClientMessageSchema, { message: { case: 'runRequest', value: { conversationId: 'bidi-kv-contract' } } })
    yield create(AgentClientMessageSchema, { message: { case: 'clientHeartbeat', value: {} } })
    yield create(AgentClientMessageSchema, { message: { case: 'kvClientMessage', value: { id: 71, message: { case: 'getBlobResult', value: { blobData: payload } } } } })
  }
  const frames: AgentServerMessage[] = []
  for await (const frame of run(clientMessages())) frames.push(frame)
  expect(frames).toHaveLength(1)
  expect(frames[0].message.case).toBe('kvServerMessage')
  expect(Buffer.from(recovered.bytes!)).toEqual(payload)
})
