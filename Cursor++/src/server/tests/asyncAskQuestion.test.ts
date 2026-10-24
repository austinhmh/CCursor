import { expect, it } from 'vitest'
import { parseRunRequest } from '../handlers/agent/protocol/parseRunRequest'

function createAsyncAnswerRequest(result: Record<string, unknown>) {
  return parseRunRequest({ runRequest: {
    conversationId: 'async-question',
    conversationState: { mode: 'AGENT_MODE_PLAN' },
    action: { asyncAskQuestionCompletionAction: {
      originalToolCallId: 'toolu_question',
      originalArgs: {
        title: 'Design',
        questions: [{
          id: 'memory_limit',
          prompt: 'How should the write replica be bounded?',
          allowMultiple: true,
          options: [
            { id: 'option_busy', label: 'Count BUSY responses' },
            { id: 'option_bytes', label: 'Limit total bytes' },
          ],
        }],
      },
      result,
    } },
    requestedModel: { modelId: 'claude-opus-5-5', parameters: [] },
  } })
}

it('turns an async AskQuestion answer into the next user turn instead of an empty request', () => {
  const parsed = createAsyncAnswerRequest({ success: { answers: [{
    questionId: 'memory_limit',
    selectedOptionIds: ['option_bytes'],
    freeformText: 'Dropped writes must not accumulate',
  }] } })

  expect(parsed.userText).toContain('How should the write replica be bounded?')
  expect(parsed.userText).toContain('Limit total bytes; Dropped writes must not accumulate')
  expect(parsed.mode).toBe('AGENT_MODE_PLAN')
  expect(parsed.isResume).toBe(false)
})

it('reports a dismissed async question so the model does not wait forever', () => {
  const parsed = createAsyncAnswerRequest({ rejected: { reason: 'skipped' } })
  expect(parsed.userText).toBe('The user dismissed the earlier question without answering: skipped.')
})

it('reports a failed async question instead of an empty answer', () => {
  const parsed = createAsyncAnswerRequest({ error: { errorMessage: 'question panel was closed' } })
  expect(parsed.userText).toBe('The earlier question could not be answered: question panel was closed.')
})
