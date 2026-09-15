export const PROMPT_SCHEMA_EPOCH = 1

// Extended-context cold writes can remain unreadable briefly after completion;
// delaying only >272K tool continuations avoids a second full-price request.
const LARGE_PROMPT_CACHE_WARMUP_MIN_INPUT_TOKENS = 272_000
const LARGE_PROMPT_CACHE_WARMUP_DELAY_MS = 30_000

export type RequestPurpose = 'conversation' | 'compaction' | 'post-compaction'

export type PrefixRelation
  = | 'new'
    | 'exact'
    | 'append-only'
    | 'truncate'
    | 'reordered'
    | 'replaced'

export interface PrefixComparison {
  relation: PrefixRelation
  firstChangedIndex?: number
}

export function buildPromptCacheKey(conversationId: string): string {
  return PROMPT_SCHEMA_EPOCH === 1
    ? conversationId
    : `${conversationId}:prompt-${PROMPT_SCHEMA_EPOCH}`
}

export function calculateLargePromptCacheWarmupDelayMs(
  inputTokens: number,
  cachedTokens: number,
): number {
  return inputTokens >= LARGE_PROMPT_CACHE_WARMUP_MIN_INPUT_TOKENS && cachedTokens === 0
    ? LARGE_PROMPT_CACHE_WARMUP_DELAY_MS
    : 0
}

export function comparePrefixIdentifiers(
  previousIdentifiers: string[],
  nextIdentifiers: string[],
): PrefixComparison {
  if (previousIdentifiers.length === 0)
    return { relation: 'new' }

  const sharedLength = Math.min(previousIdentifiers.length, nextIdentifiers.length)
  let firstChangedIndex: number | undefined
  for (let index = 0; index < sharedLength; index++) {
    if (previousIdentifiers[index] !== nextIdentifiers[index]) {
      firstChangedIndex = index
      break
    }
  }

  if (firstChangedIndex === undefined) {
    if (previousIdentifiers.length === nextIdentifiers.length)
      return { relation: 'exact' }
    if (previousIdentifiers.length < nextIdentifiers.length)
      return { relation: 'append-only' }
    return { relation: 'truncate', firstChangedIndex: nextIdentifiers.length }
  }

  const remainingPreviousIdentifiers = previousIdentifiers.slice().sort()
  const remainingNextIdentifiers = nextIdentifiers.slice().sort()
  const hasSameIdentifiers = remainingPreviousIdentifiers.length === remainingNextIdentifiers.length
    && remainingPreviousIdentifiers.every((identifier, index) => identifier === remainingNextIdentifiers[index])

  return {
    relation: hasSameIdentifiers ? 'reordered' : 'replaced',
    firstChangedIndex,
  }
}
