import { decodeBlob } from './blob'
import { getCachedBlob } from './blobStore'
import type { StablePromptContext, StablePromptEnvironment } from './protocol/types'

const stableEnvironmentFields = [
  'osVersion',
  'workspacePaths',
  'shell',
  'terminalsFolder',
  'agentSharedNotesFolder',
  'agentConversationNotesFolder',
  'timeZone',
  'projectFolder',
  'agentTranscriptsFolder',
  'artifactsFolder',
  'isWorkingDirHomeDir',
  'processWorkingDirectory',
] as const satisfies readonly (keyof StablePromptEnvironment)[]

const stablePromptContextFields = [
  'rules',
  'nonFileRules',
  'disabledTeamRules',
  'cloudRule',
  'agentSkills',
  'skillOptions',
  'customSubagents',
  'tools',
  'mcpInstructions',
  'mcpFileSystemOptions',
  'mcpMetaToolOptions',
  'gitRepos',
  'rulesInfoComplete',
  'envInfoComplete',
  'mcpInfoComplete',
  'agentSkillsInfoComplete',
  'customSubagentsInfoComplete',
  'mcpFileSystemInfoComplete',
  'gitRepoInfoComplete',
  'gitStatusInfoComplete',
] as const satisfies readonly (Exclude<keyof StablePromptContext, 'env'>)[]

const completenessFields = [
  'rulesInfoComplete',
  'envInfoComplete',
  'mcpInfoComplete',
  'agentSkillsInfoComplete',
  'customSubagentsInfoComplete',
  'mcpFileSystemInfoComplete',
  'gitRepoInfoComplete',
  'gitStatusInfoComplete',
] as const

export type PromptContextDomainName
  = | 'rules'
    | 'environment'
    | 'mcp'
    | 'mcpFileSystem'
    | 'skills'
    | 'subagents'
    | 'gitRepositories'

const promptContextDomains: Array<{
  name: PromptContextDomainName
  completenessField: typeof completenessFields[number]
  fields: Array<Exclude<keyof StablePromptContext, 'env'>> | ['env']
}> = [
  {
    name: 'rules',
    completenessField: 'rulesInfoComplete',
    fields: ['rules', 'nonFileRules', 'disabledTeamRules', 'cloudRule'],
  },
  {
    name: 'environment',
    completenessField: 'envInfoComplete',
    fields: ['env'],
  },
  {
    name: 'mcp',
    completenessField: 'mcpInfoComplete',
    fields: ['tools', 'mcpInstructions', 'mcpMetaToolOptions'],
  },
  {
    name: 'mcpFileSystem',
    completenessField: 'mcpFileSystemInfoComplete',
    fields: ['mcpFileSystemOptions'],
  },
  {
    name: 'skills',
    completenessField: 'agentSkillsInfoComplete',
    fields: ['agentSkills', 'skillOptions'],
  },
  {
    name: 'subagents',
    completenessField: 'customSubagentsInfoComplete',
    fields: ['customSubagents'],
  },
  {
    name: 'gitRepositories',
    completenessField: 'gitRepoInfoComplete',
    fields: ['gitRepos'],
  },
]

export interface PromptSnapshot {
  version: 1
  context: StablePromptContext
}

export interface PromptContextMergeResult {
  context: StablePromptContext
  incompleteDomains: PromptContextDomainName[]
  inheritedDomains: PromptContextDomainName[]
}

export interface PromptContextMergeOptions {
  authoritativeDomains?: Iterable<PromptContextDomainName>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function cloneValue<T>(value: T): T {
  return structuredClone(value)
}

function pickStableEnvironment(value: unknown): StablePromptEnvironment | undefined {
  if (!isRecord(value))
    return undefined

  const environment = Object.fromEntries(
    stableEnvironmentFields
      .filter(field => value[field] !== undefined)
      .map(field => [field, cloneValue(value[field])]),
  ) as StablePromptEnvironment
  return Object.keys(environment).length > 0 ? environment : undefined
}

export function pickPromptContext(context: Record<string, unknown>): StablePromptContext {
  const stableContext = Object.fromEntries(
    stablePromptContextFields
      .filter(field => context[field] !== undefined)
      .map(field => [field, cloneValue(context[field])]),
  ) as StablePromptContext
  const environment = pickStableEnvironment(context.env)
  if (environment)
    stableContext.env = environment
  return stableContext
}

function validateCompletenessFields(context: StablePromptContext): void {
  for (const field of completenessFields) {
    if (context[field] !== undefined && typeof context[field] !== 'boolean')
      throw new Error(`request_context_invalid: ${field}`)
  }
}

function inheritDomainFields(
  target: StablePromptContext,
  currentContext: StablePromptContext,
  previousContext: StablePromptContext,
  fields: Array<keyof StablePromptContext>,
): boolean {
  const targetRecord = target as Record<string, unknown>
  const currentRecord = currentContext as Record<string, unknown>
  const previousRecord = previousContext as Record<string, unknown>
  let inheritedAnyField = false

  for (const field of fields) {
    const currentValue = currentRecord[field]
    const previousValue = previousRecord[field]
    if (previousValue === undefined)
      continue

    if (currentValue === undefined || (Array.isArray(currentValue) && currentValue.length === 0)) {
      targetRecord[field] = cloneValue(previousValue)
      inheritedAnyField = true
      continue
    }

    if (isRecord(currentValue) && isRecord(previousValue)) {
      const inheritedObjectFields = Object.keys(previousValue)
        .filter(key => currentValue[key] === undefined)
      if (inheritedObjectFields.length > 0) {
        targetRecord[field] = {
          ...cloneValue(previousValue),
          ...cloneValue(currentValue),
        }
        inheritedAnyField = true
      }
    }
  }

  return inheritedAnyField
}

function repositoriesHaveSameIdentity(
  currentRepository: Record<string, unknown>,
  previousRepository: Record<string, unknown>,
): boolean {
  if (typeof currentRepository.path !== 'string'
    || currentRepository.path !== previousRepository.path) {
    return false
  }

  const optionalIdentityFields = ['remoteUrl', 'repositoryId', 'workspaceUri'] as const
  return optionalIdentityFields.every((field) => {
    const currentValue = currentRepository[field]
    const previousValue = previousRepository[field]
    return currentValue === undefined || previousValue === undefined || currentValue === previousValue
  })
}

/** Git repository identity and status coverage are independent client caches. */
function mergeIncompleteGitStatus(
  currentContext: StablePromptContext,
  previousContext: StablePromptContext,
  mergedContext: StablePromptContext,
): boolean {
  if (currentContext.gitStatusInfoComplete !== false)
    return false
  if (!Array.isArray(mergedContext.gitRepos) || !Array.isArray(previousContext.gitRepos))
    return false

  let inheritedStatus = false
  mergedContext.gitRepos = mergedContext.gitRepos.map((repository) => {
    if (!isRecord(repository) || typeof repository.path !== 'string')
      return repository
    const previousRepository = previousContext.gitRepos?.find(candidate =>
      isRecord(candidate) && repositoriesHaveSameIdentity(repository, candidate))
    if (!previousRepository)
      return repository
    const shouldInheritStatus = repository.status === undefined && previousRepository.status !== undefined
    const shouldInheritBranch = repository.branchName === undefined && previousRepository.branchName !== undefined
    inheritedStatus ||= shouldInheritStatus || shouldInheritBranch
    return {
      ...cloneValue(repository),
      ...(shouldInheritStatus
        ? { status: cloneValue(previousRepository.status) }
        : {}),
      ...(shouldInheritBranch
        ? { branchName: cloneValue(previousRepository.branchName) }
        : {}),
    }
  })
  return inheritedStatus
}

/**
 * Complete domains replace history. Incomplete domains inherit only when a
 * prior snapshot exists; first-turn partial contexts remain valid as-is.
 */
export function mergePromptContext(
  currentContext: Record<string, unknown>,
  previousContext?: StablePromptContext,
  options: PromptContextMergeOptions = {},
): PromptContextMergeResult {
  const normalizedCurrentContext = pickPromptContext(currentContext)
  validateCompletenessFields(normalizedCurrentContext)
  const normalizedPreviousContext = previousContext
    ? pickPromptContext(previousContext as Record<string, unknown>)
    : undefined
  if (normalizedPreviousContext)
    validateCompletenessFields(normalizedPreviousContext)

  const mergedContext = cloneValue(normalizedCurrentContext)
  const incompleteDomains: PromptContextDomainName[] = []
  const inheritedDomains: PromptContextDomainName[] = []
  const authoritativeDomains = new Set(options.authoritativeDomains ?? [])

  for (const domain of promptContextDomains) {
    const domainIsIncomplete = domain.name === 'gitRepositories'
      ? normalizedCurrentContext.gitRepoInfoComplete === false
        || normalizedCurrentContext.gitStatusInfoComplete === false
      : normalizedCurrentContext[domain.completenessField] === false
    if (!domainIsIncomplete)
      continue
    incompleteDomains.push(domain.name)
    if (!normalizedPreviousContext || authoritativeDomains.has(domain.name))
      continue
    const inheritedDomainFields = inheritDomainFields(
      mergedContext,
      normalizedCurrentContext,
      normalizedPreviousContext,
      domain.fields,
    )
    if (inheritedDomainFields)
      inheritedDomains.push(domain.name)
  }

  if (!authoritativeDomains.has('gitRepositories')
    && normalizedPreviousContext
    && mergeIncompleteGitStatus(normalizedCurrentContext, normalizedPreviousContext, mergedContext)
    && !inheritedDomains.includes('gitRepositories')) {
    inheritedDomains.push('gitRepositories')
  }

  return { context: mergedContext, incompleteDomains, inheritedDomains }
}

export function capturePromptSnapshot(
  context?: StablePromptContext | Record<string, unknown>,
): PromptSnapshot | undefined {
  if (!context)
    return undefined
  const normalizedContext = pickPromptContext(context as Record<string, unknown>)
  validateCompletenessFields(normalizedContext)
  return { version: 1, context: normalizedContext }
}

/** Read the newest snapshot directly from the raw JSON root history. */
export function readPromptSnapshot(blobIds: string[]): PromptSnapshot | undefined {
  for (let index = blobIds.length - 1; index >= 0; index--) {
    const blobData = getCachedBlob(blobIds[index]!)
    if (!blobData)
      continue

    const message = decodeBlob(blobData)
    if (!isRecord(message) || !isRecord(message.providerOptions))
      continue
    const cursorOptions = message.providerOptions.cursor
    if (!isRecord(cursorOptions) || cursorOptions.promptSnapshot === undefined)
      continue

    const snapshot = cursorOptions.promptSnapshot
    if (!isRecord(snapshot) || snapshot.version !== 1 || !isRecord(snapshot.context))
      throw new Error('history_configuration_invalid')
    const context = pickPromptContext(snapshot.context)
    validateCompletenessFields(context)
    return { version: 1, context }
  }
  return undefined
}
