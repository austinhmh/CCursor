import type { ReasoningEffort, SubagentType } from '../../../shared/subagentConfig'
import { subagentTypes, webToolsSearchModelId } from '../../../shared/subagentConfig'
import { getSubagentConfig, validateSubagentSelection } from '../../config/subagentModelStore'
import { lookupModel } from '../../config/providersStore'

export interface ConfiguredSubagentLaunch {
  modelId: string
  modelParameters: Array<{ id: string, value: string }>
}

export function resolveConfiguredSubagent(subagentType: string, resume: unknown): ConfiguredSubagentLaunch | undefined {
  if (!subagentTypes.includes(subagentType as SubagentType))
    return undefined
  if (typeof resume === 'string' && resume.trim() && resume.trim().toLowerCase() !== 'self')
    return undefined
  const config = getSubagentConfig()
  const configured = config.overrides?.[subagentType as SubagentType] ?? config.default
  if (!configured)
    return undefined
  const selection = validateSubagentSelection(configured)
  const resolved = lookupModel(selection.modelId)!
  const modelParameters: ConfiguredSubagentLaunch['modelParameters'] = []
  if (selection.reasoningEffort !== undefined) {
    modelParameters.push({
      id: resolved.provider.type.startsWith('openai') ? 'reasoning' : 'effort',
      value: selection.reasoningEffort,
    })
  }
  if (selection.fast !== undefined)
    modelParameters.push({ id: 'fast', value: String(selection.fast) })
  if (selection.contextTokenLimit !== undefined)
    modelParameters.push({ id: 'context', value: String(selection.contextTokenLimit) })
  return { modelId: selection.modelId, modelParameters }
}

export interface WebSearchModel {
  modelId: string
  label: string
  reasoningEffort?: ReasoningEffort
}

/** WebSearch 用的模型: webSearch 自己的, 否则 Unified default, 再否则主 agent 当前模型; 选了 Web Tools 时返回 undefined */
export function resolveWebSearchModel(currentModelId: string): WebSearchModel | undefined {
  const config = getSubagentConfig()
  const configured = config.webSearch ?? config.default ?? { modelId: currentModelId }
  if (configured.modelId === webToolsSearchModelId)
    return undefined
  const selection = validateSubagentSelection(configured)
  const resolved = lookupModel(selection.modelId)!
  return {
    modelId: selection.modelId,
    label: `${resolved.provider.name} / ${resolved.model.displayName || resolved.model.apiModel}`,
    ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
  }
}
