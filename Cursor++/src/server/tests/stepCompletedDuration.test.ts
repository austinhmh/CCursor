import type { LLMStreamEvent } from '../handlers/llm/types'
import { expect, it } from 'vitest'
import { translateStream } from '../handlers/agent/stream'

async function* finishedToolRound(): AsyncIterable<LLMStreamEvent> {
  yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } }
}

async function collectStepDurations(stepDurationStartedAt?: number): Promise<number[]> {
  const stepDurations: number[] = []
  for await (const frame of translateStream(finishedToolRound(), '3', undefined, undefined, undefined, stepDurationStartedAt)) {
    if (frame.message.case === 'interactionUpdate' && frame.message.value.message.case === 'stepCompleted')
      stepDurations.push(Number(frame.message.value.message.value.stepDurationMs))
  }
  return stepDurations
}

it('reports stepCompleted duration from the run start when the caller provides it', async () => {
  const stepDurations = await collectStepDurations(Date.now() - 90_000)
  expect(stepDurations).toHaveLength(1)
  expect(stepDurations[0]).toBeGreaterThanOrEqual(90_000)
})

it('keeps the per-round duration when no run start is given', async () => {
  const stepDurations = await collectStepDurations()
  expect(stepDurations).toHaveLength(1)
  expect(stepDurations[0]).toBeLessThan(90_000)
})
