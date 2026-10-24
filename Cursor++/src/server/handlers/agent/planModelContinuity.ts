import type { ParsedRunRequest } from './protocol/types'
import { applyRequestedModelSnapshot } from './protocol/parseRunRequest'
import { logger } from '../../logger'

type ModelSnapshot = NonNullable<ParsedRunRequest['requestedModelSnapshot']>

const MAX_CONVERSATIONS = 128
const latestComposerModels = new Map<string, ModelSnapshot>()

function rememberComposerModel(conversationId: string, snapshot: ModelSnapshot): void {
  latestComposerModels.delete(conversationId)
  latestComposerModels.set(conversationId, structuredClone(snapshot))
  if (latestComposerModels.size > MAX_CONVERSATIONS)
    latestComposerModels.delete(latestComposerModels.keys().next().value!)
}

/**
 * Plan 的 Build 请求携带的是 plan 创建时记录的模型，而不是用户当前在输入框选中的模型。
 * 普通请求一律尊重客户端选择并记为"当前模型"；Build 时改用该会话最近一次的当前模型。
 */
export function preparePlanModel(parsed: ParsedRunRequest): void {
  if (!parsed.conversationId || parsed.isSubagent || parsed.isSummarize || parsed.isBackgroundTaskCompletion)
    return

  if (!parsed.isExecutePlan) {
    if (parsed.requestedModelSnapshot)
      rememberComposerModel(parsed.conversationId, parsed.requestedModelSnapshot)
    return
  }

  const composerModel = latestComposerModels.get(parsed.conversationId)
  if (!composerModel)
    return
  const planRecordedModelId = parsed.modelId
  applyRequestedModelSnapshot(parsed, composerModel)
  logger.info({
    conversationId: parsed.conversationId,
    planRecordedModelId,
    modelId: parsed.modelId,
  }, '[PLAN_MODEL] build uses current composer model')
}

/** 该会话最近一次普通请求里输入框选中的模型；服务端重启后、还没收到普通请求前为 undefined */
export function getLatestComposerModel(conversationId: string): ModelSnapshot | undefined {
  const composerModel = latestComposerModels.get(conversationId)
  return composerModel ? structuredClone(composerModel) : undefined
}

export function resetPlanModelContinuityForTests(): void {
  latestComposerModels.clear()
}
