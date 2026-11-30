import { afterEach, expect, it } from 'vitest'
import { preparePlanModel, prepareSubagentModel, resetPlanModelContinuityForTests } from '../handlers/agent/planModelContinuity'
import { parseRunRequest } from '../handlers/agent/protocol/parseRunRequest'

afterEach(resetPlanModelContinuityForTests)

function createRequest(conversationId: string, mode: string, modelId: string, reasoning: string, fast: boolean, context: number) {
  return parseRunRequest({ runRequest: {
    conversationId,
    action: { userMessageAction: { userMessage: { text: 'Continue', mode } } },
    requestedModel: { modelId, maxMode: true, parameters: [
      { id: 'reasoning', value: reasoning },
      { id: 'fast', value: String(fast) },
      { id: 'context', value: String(context) },
    ] },
  } })
}

it('respects every model switch the user makes in Agent and Plan mode', () => {
  const agentRequest = createRequest('switching', 'AGENT_MODE_AGENT', 'gpt-5.4-medium', 'high', true, 272000)
  preparePlanModel(agentRequest)
  expect(agentRequest.modelId).toBe('gpt-5.4-medium')

  const planRequest = createRequest('switching', 'AGENT_MODE_PLAN', 'claude-sonnet-4', 'low', false, 128000)
  preparePlanModel(planRequest)
  expect(planRequest.modelId).toBe('claude-sonnet-4')
  expect(planRequest.contextTokenLimit).toBe(128000)
})

it('builds a plan with the model currently selected in the composer, not the one recorded on the plan', () => {
  const planRequest = createRequest('build', 'AGENT_MODE_PLAN', 'gpt-6-sol', 'high', true, 272000)
  preparePlanModel(planRequest)

  const followUp = createRequest('build', 'AGENT_MODE_PLAN', 'gpt-6-astra', 'medium', true, 1000000)
  preparePlanModel(followUp)

  const buildRequest = createRequest('build', 'AGENT_MODE_AGENT', 'gpt-6-sol', 'high', true, 272000)
  buildRequest.isExecutePlan = true
  preparePlanModel(buildRequest)
  expect(buildRequest.modelId).toBe('gpt-6-astra')
  expect(buildRequest.requestedModelSnapshot).toEqual(followUp.requestedModelSnapshot)
  expect(buildRequest.clientThinkingLevel).toBe('medium')
  expect(buildRequest.contextTokenLimit).toBe(1000000)

  const afterBuild = createRequest('build', 'AGENT_MODE_AGENT', 'claude-sonnet-4', 'low', false, 128000)
  preparePlanModel(afterBuild)
  expect(afterBuild.modelId).toBe('claude-sonnet-4')
})

it('leaves Build untouched when no composer selection is known and ignores subagent selections', () => {
  const buildRequest = createRequest('unknown', 'AGENT_MODE_AGENT', 'gpt-6-sol', 'high', true, 272000)
  buildRequest.isExecutePlan = true
  preparePlanModel(buildRequest)
  expect(buildRequest.modelId).toBe('gpt-6-sol')

  const parentRequest = createRequest('shared', 'AGENT_MODE_PLAN', 'gpt-6-astra', 'medium', true, 1000000)
  preparePlanModel(parentRequest)
  const childRequest = createRequest('shared', 'AGENT_MODE_AGENT', 'claude-sonnet-4', 'low', false, 128000)
  childRequest.isSubagent = true
  preparePlanModel(childRequest)
  expect(childRequest.modelId).toBe('claude-sonnet-4')

  const sharedBuild = createRequest('shared', 'AGENT_MODE_AGENT', 'gpt-6-sol', 'high', true, 272000)
  sharedBuild.isExecutePlan = true
  preparePlanModel(sharedBuild)
  expect(sharedBuild.modelId).toBe('gpt-6-astra')
})

it('keeps a resumed subagent on the model parameters it was launched with', () => {
  const launch = createRequest('child', 'AGENT_MODE_AGENT', 'claude-fable', 'high', false, 1000000)
  launch.isSubagent = true
  prepareSubagentModel(launch)
  expect(launch.clientThinkingLevel).toBe('high')

  const resumed = parseRunRequest({ runRequest: {
    conversationId: 'child',
    action: { userMessageAction: { userMessage: { text: 'Continue', mode: 'AGENT_MODE_AGENT' } } },
    requestedModel: { modelId: 'claude-fable', parameters: [] },
  } })
  resumed.isSubagent = true
  prepareSubagentModel(resumed)
  expect(resumed.clientThinkingLevel).toBe('high')
  expect(resumed.requestedModelSnapshot).toEqual(launch.requestedModelSnapshot)

  const parent = createRequest('parent', 'AGENT_MODE_AGENT', 'claude-opus', 'low', false, 128000)
  prepareSubagentModel(parent)
  expect(parent.clientThinkingLevel).toBe('low')
})
