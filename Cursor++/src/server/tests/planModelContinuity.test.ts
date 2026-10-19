import { afterEach, expect, it } from 'vitest'
import { preparePlanModel, recordPlanModeChange, resetPlanModelContinuityForTests } from '../handlers/agent/planModelContinuity'
import { parseRunRequest } from '../handlers/agent/protocol/parseRunRequest'
import { resolveProviderRuntime } from '../handlers/llm/providerRuntime'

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

it('keeps the entire main-agent model selection through Plan and its execution', () => {
  const original = createRequest('plan-conversation', 'AGENT_MODE_AGENT', 'gpt-5.4-medium', 'high', true, 272000)
  expect(original.requestedModelSnapshot).toMatchObject({
    modelId: 'gpt-5.4-medium',
    maxMode: true,
    parameters: [
      { id: 'reasoning', value: 'high' },
      { id: 'fast', value: 'true' },
      { id: 'context', value: '272000' },
    ],
  })
  preparePlanModel(original)
  recordPlanModeChange(original, 'AGENT_MODE_PLAN')

  const plan = createRequest('plan-conversation', 'AGENT_MODE_PLAN', 'claude-sonnet-4', 'low', false, 128000)
  preparePlanModel(plan)
  expect(plan.requestedModelSnapshot).toEqual(original.requestedModelSnapshot)
  expect(plan.clientThinkingLevel).toBe('high')
  expect(plan.clientFast).toBe(true)
  expect(plan.contextTokenLimit).toBe(272000)

  const execution = createRequest('plan-conversation', 'AGENT_MODE_AGENT', 'claude-sonnet-4', 'low', false, 128000)
  execution.isExecutePlan = true
  preparePlanModel(execution)
  expect(execution.requestedModelSnapshot).toEqual(original.requestedModelSnapshot)
  const route = resolveProviderRuntime(execution.modelId)
  const prepared = route.prepareStreamRequest({
    messages: [{ role: 'user', content: 'Execute the plan' }],
    conversationId: execution.conversationId,
    thinkingOverride: { thinking: execution.clientThinking, level: execution.clientThinkingLevel },
    fastOverride: execution.clientFast,
    contextTokenLimitOverride: execution.contextTokenLimit,
  })
  expect(prepared.request).toMatchObject({ model: 'gpt-5.4-medium', thinkingLevel: 'high', serviceTier: 'priority' })
  expect(prepared.request.promptCacheKey).toBe('plan-conversation')

  const retry = createRequest('plan-conversation', 'AGENT_MODE_AGENT', 'claude-sonnet-4', 'low', false, 128000)
  retry.isExecutePlan = true
  preparePlanModel(retry)
  expect(retry.modelId).toBe('gpt-5.4-medium')

  const returning = createRequest('plan-conversation', 'AGENT_MODE_AGENT', 'claude-sonnet-4', 'low', false, 128000)
  preparePlanModel(returning)
  expect(returning.modelId).toBe('gpt-5.4-medium')
  const next = createRequest('plan-conversation', 'AGENT_MODE_AGENT', 'claude-sonnet-4', 'low', false, 128000)
  preparePlanModel(next)
  expect(next.modelId).toBe('claude-sonnet-4')
})

it('does not lock rejected switches or independent subagent selections', () => {
  const original = createRequest('shared', 'AGENT_MODE_AGENT', 'gpt-5.4-medium', 'high', true, 272000)
  preparePlanModel(original)
  const rejected = createRequest('shared', 'AGENT_MODE_AGENT', 'claude-sonnet-4', 'low', false, 128000)
  preparePlanModel(rejected)
  expect(rejected.modelId).toBe('claude-sonnet-4')

  recordPlanModeChange(original, 'AGENT_MODE_PLAN')
  const child = createRequest('shared', 'AGENT_MODE_PLAN', 'claude-sonnet-4', 'low', false, 128000)
  child.isSubagent = true
  preparePlanModel(child)
  expect(child.modelId).toBe('claude-sonnet-4')
  expect(child.contextTokenLimit).toBe(128000)
})

it('restores the model for the first Agent request after leaving Plan without executing it', () => {
  const original = createRequest('returning-conversation', 'AGENT_MODE_AGENT', 'gpt-5.4-medium', 'high', true, 272000)
  preparePlanModel(original)
  recordPlanModeChange(original, 'AGENT_MODE_PLAN')
  recordPlanModeChange(original, 'AGENT_MODE_AGENT')
  const returning = createRequest('returning-conversation', 'AGENT_MODE_AGENT', 'claude-sonnet-4', 'low', false, 128000)
  preparePlanModel(returning)
  expect(returning.modelId).toBe('gpt-5.4-medium')
  expect(returning.clientFast).toBe(true)
})
