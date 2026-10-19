import type { ParsedRunRequest } from './protocol/types'
import { applyRequestedModelSnapshot } from './protocol/parseRunRequest'
import { logger } from '../../logger'

type ModelSnapshot = NonNullable<ParsedRunRequest['requestedModelSnapshot']>

interface PlanModelState {
  snapshot: ModelSnapshot
  phase: 'agent' | 'plan' | 'returning'
}

const MAX_CONVERSATIONS = 128
const conversationModels = new Map<string, PlanModelState>()

function rememberModel(conversationId: string, state: PlanModelState): void {
  conversationModels.delete(conversationId)
  conversationModels.set(conversationId, state)
  if (conversationModels.size > MAX_CONVERSATIONS)
    conversationModels.delete(conversationModels.keys().next().value!)
}

export function preparePlanModel(parsed: ParsedRunRequest): void {
  if (!parsed.conversationId || parsed.isSubagent || parsed.isSummarize || parsed.isBackgroundTaskCompletion)
    return

  const state = conversationModels.get(parsed.conversationId)
  const isPlan = parsed.mode === 'AGENT_MODE_PLAN'
  if (state?.phase === 'plan' && (isPlan || parsed.isExecutePlan)) {
    applyRequestedModelSnapshot(parsed, state.snapshot)
    if (parsed.isExecutePlan)
      rememberModel(parsed.conversationId, { ...state, phase: 'returning' })
    logger.info({ conversationId: parsed.conversationId, modelId: parsed.modelId }, '[PLAN_MODEL] preserved plan model')
    return
  }
  if (state?.phase === 'returning' && !isPlan) {
    applyRequestedModelSnapshot(parsed, state.snapshot)
    if (!parsed.isExecutePlan)
      conversationModels.delete(parsed.conversationId)
    return
  }
  if (isPlan && state?.phase === 'agent') {
    applyRequestedModelSnapshot(parsed, state.snapshot)
    rememberModel(parsed.conversationId, { ...state, phase: 'plan' })
    return
  }
  if (parsed.requestedModelSnapshot)
    rememberModel(parsed.conversationId, { snapshot: structuredClone(parsed.requestedModelSnapshot), phase: isPlan ? 'plan' : 'agent' })
}

export function recordPlanModeChange(parsed: ParsedRunRequest, mode: string): void {
  if (parsed.isSubagent || !parsed.conversationId)
    return
  if (mode === 'AGENT_MODE_AGENT') {
    const state = conversationModels.get(parsed.conversationId)
    if (state?.phase === 'plan')
      rememberModel(parsed.conversationId, { ...state, phase: 'returning' })
    return
  }
  if (mode !== 'AGENT_MODE_PLAN')
    return
  const snapshot = parsed.requestedModelSnapshot ?? conversationModels.get(parsed.conversationId)?.snapshot
  if (snapshot)
    rememberModel(parsed.conversationId, { snapshot: structuredClone(snapshot), phase: 'plan' })
}

export function resetPlanModelContinuityForTests(): void {
  conversationModels.clear()
}
