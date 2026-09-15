import { createHash } from 'node:crypto'
import { logger } from '../../logger'
import { comparePrefixIdentifiers, type PrefixRelation, type RequestPurpose } from '../agent/promptCacheContinuity'

const MAX_DIAGNOSTIC_KEYS = 128
const LOGGED_HASH_LENGTH = 16

interface EncodedPromptSnapshot {
  instructionsHash: string
  instructionsLength: number
  toolsHash: string
  toolsCount: number
  requestOptionsHash: string
  inputItemHashes: string[]
}

export interface PromptCacheRequestDiagnostic {
  cacheKeyHash: string
  requestPurpose: RequestPurpose
  promptSchemaEpoch: number
  historyPrefixRelation?: PrefixRelation
  preparedPromptSurfaceHash?: string
  promptCacheMode?: string
  promptCacheTtl?: string
  instructionsHash: string
  instructionsLength: number
  toolsHash: string
  toolsCount: number
  requestOptionsHash: string
  inputItemHashes: string[]
  inputItemCount: number
  encodedInputRelation: PrefixRelation
  firstChangedIndex?: number
  commonPrefixItems: number
  promptSurfaceUnchanged: boolean
  hadPreviousRuntimeRequest: boolean
}

const previousSnapshots = new Map<string, EncodedPromptSnapshot>()

function hashBytes(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('base64url')
}

function serializeForHash(value: unknown): string {
  if (value === undefined)
    return '<undefined>'
  return typeof value === 'string' ? value : JSON.stringify(value) ?? '<undefined-json>'
}

function hashValue(value: unknown): string {
  return hashBytes(serializeForHash(value))
}

function shortenHash(hash: string): string {
  return hash.slice(0, LOGGED_HASH_LENGTH)
}

function countCommonPrefix(leftItems: string[], rightItems: string[]): number {
  const sharedLength = Math.min(leftItems.length, rightItems.length)
  let commonItems = 0
  while (commonItems < sharedLength && leftItems[commonItems] === rightItems[commonItems])
    commonItems++
  return commonItems
}

function rememberSnapshot(mapKey: string, snapshot: EncodedPromptSnapshot): void {
  previousSnapshots.delete(mapKey)
  previousSnapshots.set(mapKey, snapshot)
  while (previousSnapshots.size > MAX_DIAGNOSTIC_KEYS) {
    const oldestKey = previousSnapshots.keys().next().value as string | undefined
    if (!oldestKey)
      break
    previousSnapshots.delete(oldestKey)
  }
}

export function preparePromptCacheDiagnostic(options: {
  provider: 'openai-chat' | 'openai-responses'
  model: string
  promptCacheKey?: string
  requestPurpose?: RequestPurpose
  promptSchemaEpoch?: number
  historyPrefixRelation?: PrefixRelation
  preparedPromptSurfaceHash?: string
  promptCacheOptions?: {
    mode: string
    ttl: string
  }
  instructions?: unknown
  tools?: unknown[]
  reasoning?: unknown
  include?: unknown
  serviceTier?: unknown
  toolChoice?: unknown
  inputItems: unknown[]
}): PromptCacheRequestDiagnostic | undefined {
  if (!options.promptCacheKey)
    return undefined

  const cacheKeyDigest = hashBytes(options.promptCacheKey)
  const mapKey = `${options.provider}:${options.model}:${cacheKeyDigest}`
  const currentSnapshot: EncodedPromptSnapshot = {
    instructionsHash: hashValue(options.instructions),
    instructionsLength: serializeForHash(options.instructions).length,
    toolsHash: hashValue(options.tools),
    toolsCount: options.tools?.length ?? 0,
    requestOptionsHash: hashValue({
      promptCacheOptions: options.promptCacheOptions,
      reasoning: options.reasoning,
      include: options.include,
      serviceTier: options.serviceTier,
      toolChoice: options.toolChoice,
    }),
    inputItemHashes: options.inputItems.map(hashValue),
  }
  const previousSnapshot = previousSnapshots.get(mapKey)
  const inputComparison = previousSnapshot
    ? comparePrefixIdentifiers(previousSnapshot.inputItemHashes, currentSnapshot.inputItemHashes)
    : { relation: 'new' as const }
  const commonPrefixItems = previousSnapshot
    ? countCommonPrefix(previousSnapshot.inputItemHashes, currentSnapshot.inputItemHashes)
    : 0
  const promptSurfaceUnchanged = !!previousSnapshot
    && previousSnapshot.instructionsHash === currentSnapshot.instructionsHash
    && previousSnapshot.toolsHash === currentSnapshot.toolsHash
    && previousSnapshot.requestOptionsHash === currentSnapshot.requestOptionsHash
  const diagnostic: PromptCacheRequestDiagnostic = {
    cacheKeyHash: shortenHash(cacheKeyDigest),
    requestPurpose: options.requestPurpose ?? 'conversation',
    promptSchemaEpoch: options.promptSchemaEpoch ?? 1,
    historyPrefixRelation: options.historyPrefixRelation,
    preparedPromptSurfaceHash: options.preparedPromptSurfaceHash
      ? shortenHash(options.preparedPromptSurfaceHash)
      : undefined,
    promptCacheMode: options.promptCacheOptions?.mode,
    promptCacheTtl: options.promptCacheOptions?.ttl,
    instructionsHash: shortenHash(currentSnapshot.instructionsHash),
    instructionsLength: currentSnapshot.instructionsLength,
    toolsHash: shortenHash(currentSnapshot.toolsHash),
    toolsCount: currentSnapshot.toolsCount,
    requestOptionsHash: shortenHash(currentSnapshot.requestOptionsHash),
    inputItemHashes: currentSnapshot.inputItemHashes.map(shortenHash),
    inputItemCount: currentSnapshot.inputItemHashes.length,
    encodedInputRelation: inputComparison.relation,
    firstChangedIndex: inputComparison.firstChangedIndex,
    commonPrefixItems,
    promptSurfaceUnchanged,
    hadPreviousRuntimeRequest: previousSnapshot !== undefined,
  }

  rememberSnapshot(mapKey, currentSnapshot)
  logger.info(diagnostic, '[PROMPT_CACHE] encoded provider request')
  return diagnostic
}

export function recordPromptCacheUsage(options: {
  diagnostic?: PromptCacheRequestDiagnostic
  inputTokens: number
  cachedTokens: number
}): string | undefined {
  const diagnostic = options.diagnostic
  if (!diagnostic)
    return undefined

  const hitRate = options.inputTokens > 0
    ? options.cachedTokens / options.inputTokens
    : 0
  const classification = (() => {
    if (options.cachedTokens > 0)
      return 'cache-hit'
    if (diagnostic.requestPurpose === 'post-compaction')
      return 'expected-post-compaction-reset'
    if (!diagnostic.hadPreviousRuntimeRequest)
      return 'new-runtime'
    if (diagnostic.historyPrefixRelation === 'reordered'
      || diagnostic.historyPrefixRelation === 'replaced') {
      return 'history-migration'
    }
    const providerPrefixPreserved = diagnostic.promptSurfaceUnchanged
      && (diagnostic.encodedInputRelation === 'exact'
        || diagnostic.encodedInputRelation === 'append-only')
    if ((diagnostic.historyPrefixRelation === 'exact'
      || diagnostic.historyPrefixRelation === 'append-only')
      && !providerPrefixPreserved) {
      return 'provider-transform-mutation'
    }
    if (providerPrefixPreserved)
      return 'upstream-cold-or-write-delay'
    return 'cache-miss-unclassified'
  })()

  logger.info({
    ...diagnostic,
    inputTokens: options.inputTokens,
    cachedTokens: options.cachedTokens,
    hitRate,
    classification,
  }, '[PROMPT_CACHE] provider usage')
  return classification
}

export function resetPromptCacheDiagnosticsForTests(): void {
  previousSnapshots.clear()
}
