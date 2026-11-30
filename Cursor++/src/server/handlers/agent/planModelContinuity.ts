import type { ParsedRunRequest } from './protocol/types'
import { applyRequestedModelSnapshot } from './protocol/parseRunRequest'
import { logger } from '../../logger'

type ModelSnapshot = NonNullable<ParsedRunRequest['requestedModelSnapshot']>

const MAX_CONVERSATIONS = 128
const latestComposerModels = new Map<string, ModelSnapshot>()
const subagentLaunchModels = new Map<string, ModelSnapshot>()

function rememberModel(models: Map<string, ModelSnapshot>, conversationId: string, snapshot: ModelSnapshot): void {
  models.delete(conversationId)
  models.set(conversationId, structuredClone(snapshot))
  if (models.size > MAX_CONVERSATIONS)
    models.delete(models.keys().next().value!)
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
      rememberModel(latestComposerModels, parsed.conversationId, parsed.requestedModelSnapshot)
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

/**
 * Task resume 恢复已有子代理时不再下发启动时的模型参数(resolveConfiguredSubagent 对已有 agentId 返回 undefined),
 * 恢复请求的 thinking/effort 和启动时不同, 上游推理档位和缓存前缀都会变。
 * 同一子代理会话一律沿用它第一次启动时的模型快照; 只存内存, Cursor++ 重启后从下一次请求重新记录。
 */
export function prepareSubagentModel(parsed: ParsedRunRequest): void {
  if (!parsed.isSubagent || !parsed.conversationId)
    return

  const launchModel = subagentLaunchModels.get(parsed.conversationId)
  if (!launchModel) {
    if (parsed.requestedModelSnapshot)
      rememberModel(subagentLaunchModels, parsed.conversationId, parsed.requestedModelSnapshot)
    return
  }
  const requestedModelId = parsed.modelId
  applyRequestedModelSnapshot(parsed, launchModel)
  logger.info({
    conversationId: parsed.conversationId,
    requestedModelId,
    modelId: parsed.modelId,
    parameters: launchModel.parameters,
  }, '[SUBAGENT_MODEL] resumed subagent keeps its launch model')
}

/** 该会话最近一次普通请求里输入框选中的模型；服务端重启后、还没收到普通请求前为 undefined */
export function getLatestComposerModel(conversationId: string): ModelSnapshot | undefined {
  const composerModel = latestComposerModels.get(conversationId)
  return composerModel ? structuredClone(composerModel) : undefined
}

export function resetPlanModelContinuityForTests(): void {
  latestComposerModels.clear()
  subagentLaunchModels.clear()
}
