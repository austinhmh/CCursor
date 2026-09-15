import type { LLMTool } from '../llm/types'
import type { ProviderRuntime } from '../llm/providerRuntime'
import type { ParsedRunRequest } from './protocol'
import { logger } from '../../logger'
import {
  contextualizeDynamicMetaTools,
  extractCursorDynamicToolNamesFromSystemPrompt,
  partitionCursorBuiltinTools,
  shouldEnableBuiltinDynamicProfile,
  systemPromptIncludesMcpAuthTool,
} from './dynamicTools'
import type { HistoryEntry } from './historyManager'
import { PROMPT_SCHEMA_EPOCH } from './promptCacheContinuity'
import { contextualizeSubagentTools } from './subagentCatalog'
import { readTurnBaseline } from './turnTracker'

export interface AgentToolSurface {
  disabledTools: Set<string>
  runtimeBuiltinTools: LLMTool[]
  llmVisibleMcpTools: LLMTool[]
  clientSupportsDynamicProfile: boolean
  staticToolCount: number
}

export interface AgentToolSurfaceOptions {
  cursorDynamicToolNames?: readonly string[]
  clientSupportsDynamicProfile?: boolean
}

export interface StoredAgentPromptSurface {
  cursorDynamicToolNames?: string[]
  clientSupportsDynamicProfile?: boolean
  providerTools?: LLMTool[]
  providerSurfaceEpoch?: number
  supportsMcpAuth?: boolean
  promptSchemaEpoch?: number
}

interface StoredProviderSurfaceSnapshot {
  cursorDynamicToolNames?: string[]
  clientSupportsDynamicProfile?: boolean
  providerTools: LLMTool[]
  supportsMcpAuth?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readStoredProviderTools(value: unknown): LLMTool[] | undefined {
  if (value === undefined)
    return undefined
  if (!Array.isArray(value) || !value.every(tool =>
    isRecord(tool)
    && typeof tool.name === 'string'
    && typeof tool.description === 'string'
    && isRecord(tool.inputSchema))) {
    throw new Error('history_tool_surface_invalid')
  }
  return structuredClone(value as LLMTool[])
}

function readStoredDynamicToolNames(value: unknown): string[] | undefined {
  if (value === undefined)
    return undefined
  if (!Array.isArray(value) || !value.every(toolName => typeof toolName === 'string'))
    throw new Error('history_tool_surface_invalid')
  return [...new Set(value)]
}

export function resolveProviderToolsForConversation(
  storedProviderTools: readonly LLMTool[] | undefined,
  currentProviderTools: readonly LLMTool[],
): LLMTool[] {
  if (!storedProviderTools)
    return structuredClone([...currentProviderTools])

  const availableToolNames = new Set(currentProviderTools.map(tool => tool.name))
  const unavailableToolNames = storedProviderTools
    .map(tool => tool.name)
    .filter(toolName => !availableToolNames.has(toolName))
  if (unavailableToolNames.length > 0)
    throw new Error(`stored_prompt_surface_unavailable: ${[...new Set(unavailableToolNames)].join(', ')}`)
  return structuredClone([...storedProviderTools])
}

export function readStoredAgentPromptSurface(
  historyEntries: HistoryEntry[],
): StoredAgentPromptSurface {
  let latestMetadataDynamicToolNames: string[] | undefined
  let metadataSupportsMcpAuth: boolean | undefined
  let latestProviderSurfaceSnapshot: StoredProviderSurfaceSnapshot | undefined
  for (let entryIndex = historyEntries.length - 1; entryIndex >= 0; entryIndex--) {
    const providerOptions = historyEntries[entryIndex]?.raw.providerOptions
    if (!providerOptions || typeof providerOptions !== 'object' || Array.isArray(providerOptions))
      continue
    const cursorOptions = (providerOptions as Record<string, unknown>).cursor
    if (!cursorOptions || typeof cursorOptions !== 'object' || Array.isArray(cursorOptions))
      continue
    const cursorMetadata = cursorOptions as Record<string, unknown>
    const toolNames = cursorMetadata.cursorDynamicToolNames
    if (latestMetadataDynamicToolNames === undefined && toolNames !== undefined)
      latestMetadataDynamicToolNames = readStoredDynamicToolNames(toolNames)
    if (metadataSupportsMcpAuth === undefined && typeof cursorMetadata.promptSupportsMcpAuth === 'boolean')
      metadataSupportsMcpAuth = cursorMetadata.promptSupportsMcpAuth
    if (!latestProviderSurfaceSnapshot
      && cursorMetadata.providerSurfaceEpoch === PROMPT_SCHEMA_EPOCH) {
      const providerTools = readStoredProviderTools(cursorMetadata.providerTools)
      if (providerTools) {
        latestProviderSurfaceSnapshot = {
          cursorDynamicToolNames: readStoredDynamicToolNames(cursorMetadata.cursorDynamicToolNames),
          ...(typeof cursorMetadata.cursorDynamicProfileEnabled === 'boolean'
            ? { clientSupportsDynamicProfile: cursorMetadata.cursorDynamicProfileEnabled }
            : {}),
          providerTools,
          ...(typeof cursorMetadata.promptSupportsMcpAuth === 'boolean'
            ? { supportsMcpAuth: cursorMetadata.promptSupportsMcpAuth }
            : {}),
        }
      }
    }
  }

  const storedSystemEntry = historyEntries
    .find(entry => entry.message.role === 'system' && typeof entry.message.content === 'string')
  const storedSystemPrompt = storedSystemEntry?.message.content
  const storedSystemCursorOptions = storedSystemEntry?.raw.providerOptions
    && typeof storedSystemEntry.raw.providerOptions === 'object'
    && !Array.isArray(storedSystemEntry.raw.providerOptions)
    ? (storedSystemEntry.raw.providerOptions as Record<string, unknown>).cursor
    : undefined
  const promptSchemaEpoch = storedSystemCursorOptions
    && typeof storedSystemCursorOptions === 'object'
    && !Array.isArray(storedSystemCursorOptions)
    && typeof (storedSystemCursorOptions as Record<string, unknown>).promptSchemaEpoch === 'number'
    ? (storedSystemCursorOptions as Record<string, unknown>).promptSchemaEpoch as number
    : undefined
  if (typeof storedSystemPrompt === 'string') {
    const systemMetadataToolNames = storedSystemCursorOptions
      && typeof storedSystemCursorOptions === 'object'
      && !Array.isArray(storedSystemCursorOptions)
      ? (storedSystemCursorOptions as Record<string, unknown>).cursorDynamicToolNames
      : undefined
    const storedDynamicProfile = storedSystemCursorOptions
      && typeof storedSystemCursorOptions === 'object'
      && !Array.isArray(storedSystemCursorOptions)
      && typeof (storedSystemCursorOptions as Record<string, unknown>).cursorDynamicProfileEnabled === 'boolean'
      ? (storedSystemCursorOptions as Record<string, unknown>).cursorDynamicProfileEnabled as boolean
      : undefined
    const storedProviderTools = readStoredProviderTools(
      storedSystemCursorOptions && typeof storedSystemCursorOptions === 'object' && !Array.isArray(storedSystemCursorOptions)
        ? (storedSystemCursorOptions as Record<string, unknown>).providerTools
        : undefined,
    )
    const normalizedSystemMetadataToolNames = readStoredDynamicToolNames(systemMetadataToolNames)
    const systemPromptToolNames = extractCursorDynamicToolNamesFromSystemPrompt(storedSystemPrompt)
    const managedSystemToolNames = normalizedSystemMetadataToolNames
      ?? systemPromptToolNames
    const systemSupportsMcpAuth = systemPromptIncludesMcpAuthTool(storedSystemPrompt)
    if (metadataSupportsMcpAuth !== undefined && metadataSupportsMcpAuth !== systemSupportsMcpAuth) {
      logger.warn({
        metadataSupportsMcpAuth,
        systemSupportsMcpAuth,
      }, '[DYNAMIC-TOOLS] stored prompt metadata disagrees with managed system root; using system root')
    }
    if (promptSchemaEpoch === PROMPT_SCHEMA_EPOCH) {
      const effectiveDynamicProfile = storedDynamicProfile
        ?? latestProviderSurfaceSnapshot?.clientSupportsDynamicProfile
      const immutableSystemToolNames = managedSystemToolNames
        ?? latestProviderSurfaceSnapshot?.cursorDynamicToolNames
        ?? (effectiveDynamicProfile !== undefined ? [] : undefined)
      const effectiveProviderTools = storedProviderTools
        ?? latestProviderSurfaceSnapshot?.providerTools
      if (latestMetadataDynamicToolNames !== undefined
        && immutableSystemToolNames !== undefined
        && JSON.stringify(latestMetadataDynamicToolNames) !== JSON.stringify(immutableSystemToolNames)) {
        logger.warn({
          metadataDynamicToolNames: latestMetadataDynamicToolNames,
          systemDynamicToolNames: immutableSystemToolNames,
        }, '[DYNAMIC-TOOLS] stored turn metadata disagrees with managed system root; using system root')
      }
      return {
        cursorDynamicToolNames: immutableSystemToolNames,
        ...(effectiveDynamicProfile !== undefined
          ? { clientSupportsDynamicProfile: effectiveDynamicProfile }
          : {}),
        ...(effectiveProviderTools
          ? { providerTools: effectiveProviderTools }
          : {}),
        ...(latestProviderSurfaceSnapshot ? { providerSurfaceEpoch: PROMPT_SCHEMA_EPOCH } : {}),
        supportsMcpAuth: systemSupportsMcpAuth,
        promptSchemaEpoch,
      }
    }
    return {
      cursorDynamicToolNames: latestProviderSurfaceSnapshot?.cursorDynamicToolNames
        ?? latestMetadataDynamicToolNames
        ?? managedSystemToolNames,
      ...(latestProviderSurfaceSnapshot?.clientSupportsDynamicProfile !== undefined
        ? { clientSupportsDynamicProfile: latestProviderSurfaceSnapshot.clientSupportsDynamicProfile }
        : {}),
      ...(latestProviderSurfaceSnapshot
        ? {
            providerTools: latestProviderSurfaceSnapshot.providerTools,
            providerSurfaceEpoch: PROMPT_SCHEMA_EPOCH,
          }
        : {}),
      supportsMcpAuth: systemSupportsMcpAuth,
      ...(promptSchemaEpoch !== undefined ? { promptSchemaEpoch } : {}),
    }
  }
  return latestProviderSurfaceSnapshot
    ? {
        cursorDynamicToolNames: latestProviderSurfaceSnapshot.cursorDynamicToolNames,
        clientSupportsDynamicProfile: latestProviderSurfaceSnapshot.clientSupportsDynamicProfile,
        providerTools: latestProviderSurfaceSnapshot.providerTools,
        providerSurfaceEpoch: PROMPT_SCHEMA_EPOCH,
        supportsMcpAuth: latestProviderSurfaceSnapshot.supportsMcpAuth,
      }
    : {
        cursorDynamicToolNames: latestMetadataDynamicToolNames,
        supportsMcpAuth: metadataSupportsMcpAuth,
      }
}

export function configureAgentToolSurface(
  parsed: ParsedRunRequest,
  providerRuntime: ProviderRuntime,
  options: AgentToolSurfaceOptions = {},
): AgentToolSurface {
  const storedCursorDynamicToolNames = options.cursorDynamicToolNames
  const restoringStoredToolSurface = storedCursorDynamicToolNames !== undefined
    || options.clientSupportsDynamicProfile !== undefined
  const disabledTools = new Set<string>()
  if (!restoringStoredToolSurface) {
    if (!parsed.webFetchEnabled)
      disabledTools.add('WebFetch')
    if (!parsed.webSearchEnabled)
      disabledTools.add('WebSearch')
    if (!parsed.readLintsEnabled)
      disabledTools.add('ReadLints')
  }

  const previousDynamicToolCount = [...parsed.historyTurnBlobIds]
    .reverse()
    .map(turnBlobId => readTurnBaseline(turnBlobId)?.dynamicToolCount)
    .find(count => count !== undefined)
  const clientSupportsDynamicProfile = options.clientSupportsDynamicProfile
    ?? (restoringStoredToolSurface
      ? true
      : shouldEnableBuiltinDynamicProfile({
          clientSupportsDynamicTools: parsed.clientSupportsDynamicTools,
          mcpMetaToolEnabled: parsed.mcpMetaTool?.enabled === true,
          previousDynamicToolCount,
          isSubagent: parsed.isSubagent,
        }))
  const contextualizedBuiltinTools = contextualizeSubagentTools(
    providerRuntime.toolCatalog.listBuiltins(),
    parsed.customSubagents,
  )
  const visibleBuiltinTools = providerRuntime.listRuntimeTools(
    [],
    parsed.mode,
    parsed.isSubagent,
    restoringStoredToolSurface ? undefined : disabledTools,
    contextualizedBuiltinTools,
  )
  const availableCursorPartition = partitionCursorBuiltinTools(
    visibleBuiltinTools,
    clientSupportsDynamicProfile,
  )
  const cursorPartition = (() => {
    if (!restoringStoredToolSurface)
      return availableCursorPartition

    const expectedToolNames = new Set(storedCursorDynamicToolNames ?? [])
    const availableToolNames = new Set(availableCursorPartition.dynamicTools.map(tool => tool.tool))
    const unavailableToolNames = [...expectedToolNames].filter(toolName => !availableToolNames.has(toolName))
    if (unavailableToolNames.length > 0) {
      throw new Error(`stored_prompt_surface_unavailable: ${unavailableToolNames.join(', ')}`)
    }

    return {
      staticTools: availableCursorPartition.staticTools,
      dynamicTools: availableCursorPartition.dynamicTools.filter(tool => expectedToolNames.has(tool.tool)),
    }
  })()
  parsed.cursorDynamicTools = cursorPartition.dynamicTools
  parsed.dynamicToolCount = cursorPartition.dynamicTools.length
  const runtimeBuiltinTools = contextualizeDynamicMetaTools(
    contextualizedBuiltinTools,
    parsed.cursorDynamicTools,
  )
  const hiddenCursorTools = restoringStoredToolSurface
    ? availableCursorPartition.dynamicTools
    : cursorPartition.dynamicTools
  for (const tool of hiddenCursorTools)
    disabledTools.add(tool.tool)

  const hasMcpDynamicNamespaces = parsed.mcpMetaTool?.enabled === true
    && parsed.mcpMetaTool.descriptors.length > 0
  const hasAnyDynamicNamespaces = hasMcpDynamicNamespaces || parsed.cursorDynamicTools.length > 0
  if (!hasAnyDynamicNamespaces) {
    disabledTools.add('GetDynamicTools')
    disabledTools.add('CallDynamicTool')
  }

  const effectivePreviousDynamicToolCount = previousDynamicToolCount
    ?? (parsed.historyTurnBlobIds.length > 0 ? 0 : undefined)
  parsed.dynamicToolTransitionReminder = !parsed.isBackgroundTaskCompletion
    && parsed.dynamicToolCount > 0
    && effectivePreviousDynamicToolCount === 0

  const llmVisibleMcpTools = parsed.mcpMetaTool?.enabled ? [] : parsed.mcpTools
  logger.info({
    conversationId: parsed.conversationId,
    transport: parsed.requestContextTransport,
    clientSupportsDynamicProfile,
    profile: parsed.cursorDynamicTools.length > 0 ? 'final' : 'all-static',
    cursorDynamicToolCount: parsed.cursorDynamicTools.length,
    cursorDynamicToolNames: parsed.cursorDynamicTools.map(tool => tool.tool),
    previousDynamicToolCount,
    effectivePreviousDynamicToolCount,
    transitionReminder: parsed.dynamicToolTransitionReminder,
    surfaceSource: restoringStoredToolSurface ? 'stored-history' : 'current-request',
    mcpMode: parsed.mcpMetaTool?.enabled ? 'dynamic_namespace' : 'legacy_flat',
    routingTableSize: parsed.mcpTools.length,
    llmVisibleMcpToolsCount: llmVisibleMcpTools.length,
    staticToolCount: cursorPartition.staticTools.length,
  }, '[DYNAMIC-TOOLS] stable provider tool surface resolved')

  return {
    disabledTools,
    runtimeBuiltinTools,
    llmVisibleMcpTools,
    clientSupportsDynamicProfile,
    staticToolCount: cursorPartition.staticTools.length,
  }
}
