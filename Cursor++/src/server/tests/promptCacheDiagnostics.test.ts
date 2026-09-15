import { beforeEach, describe, expect, it } from 'vitest'
import { calculateLargePromptCacheWarmupDelayMs } from '../handlers/agent/promptCacheContinuity'
import {
  preparePromptCacheDiagnostic,
  recordPromptCacheUsage,
  resetPromptCacheDiagnosticsForTests,
} from '../handlers/llm/promptCacheDiagnostics'

function prepare(inputItems: unknown[], options: {
  requestPurpose?: 'conversation' | 'compaction' | 'post-compaction'
  historyPrefixRelation?: 'new' | 'exact' | 'append-only' | 'truncate' | 'reordered' | 'replaced'
  instructions?: string
  tools?: unknown[]
  serviceTier?: string
} = {}) {
  return preparePromptCacheDiagnostic({
    provider: 'openai-responses',
    model: 'gpt-test',
    promptCacheKey: 'private-conversation-key',
    promptSchemaEpoch: 1,
    requestPurpose: options.requestPurpose,
    historyPrefixRelation: options.historyPrefixRelation,
    instructions: options.instructions ?? 'stable instructions',
    tools: options.tools ?? [{ type: 'function', name: 'stable_tool' }],
    serviceTier: options.serviceTier,
    inputItems,
  })!
}

beforeEach(() => {
  resetPromptCacheDiagnosticsForTests()
})

describe('prompt cache diagnostics', () => {
  it('delays only an immediate continuation after a large uncached request', () => {
    expect(calculateLargePromptCacheWarmupDelayMs(271_999, 0)).toBe(0)
    expect(calculateLargePromptCacheWarmupDelayMs(272_000, 1)).toBe(0)
    expect(calculateLargePromptCacheWarmupDelayMs(272_000, 0)).toBe(30_000)
  })

  it('records only anonymous hashes and recognizes append-only provider input', () => {
    const first = prepare([{ role: 'user', content: 'first' }], {
      historyPrefixRelation: 'new',
    })
    const second = prepare([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
    ], {
      historyPrefixRelation: 'append-only',
    })

    expect(first.cacheKeyHash).not.toContain('private-conversation-key')
    expect(first.inputItemHashes.join('')).not.toContain('first')
    expect(second.encodedInputRelation).toBe('append-only')
    expect(second.firstChangedIndex).toBeUndefined()
    expect(second.commonPrefixItems).toBe(1)
    expect(recordPromptCacheUsage({
      diagnostic: second,
      inputTokens: 1000,
      cachedTokens: 0,
    })).toBe('upstream-cold-or-write-delay')
  })

  it('classifies encoded mutations under append-only roots as provider transforms', () => {
    prepare([{ role: 'user', content: 'first' }], {
      historyPrefixRelation: 'new',
    })
    const mutated = prepare([{ role: 'user', content: 'changed first' }], {
      historyPrefixRelation: 'append-only',
    })

    expect(mutated.encodedInputRelation).toBe('replaced')
    expect(mutated.firstChangedIndex).toBe(0)
    expect(recordPromptCacheUsage({
      diagnostic: mutated,
      inputTokens: 1000,
      cachedTokens: 0,
    })).toBe('provider-transform-mutation')
  })

  it('classifies cache-relevant request option changes as provider transforms', () => {
    prepare([{ role: 'user', content: 'first' }], {
      historyPrefixRelation: 'new',
    })
    const mutated = prepare([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'second' },
    ], {
      historyPrefixRelation: 'append-only',
      serviceTier: 'priority',
    })

    expect(mutated.encodedInputRelation).toBe('append-only')
    expect(mutated.promptSurfaceUnchanged).toBe(false)
    expect(recordPromptCacheUsage({
      diagnostic: mutated,
      inputTokens: 1000,
      cachedTokens: 0,
    })).toBe('provider-transform-mutation')
  })

  it('distinguishes history migration, expected post-compaction reset and cache hits', () => {
    const first = prepare([{ role: 'user', content: 'first' }], {
      historyPrefixRelation: 'new',
    })
    expect(recordPromptCacheUsage({
      diagnostic: first,
      inputTokens: 1000,
      cachedTokens: 0,
    })).toBe('new-runtime')

    const migrated = prepare([{ role: 'user', content: 'changed' }], {
      historyPrefixRelation: 'reordered',
    })
    expect(recordPromptCacheUsage({
      diagnostic: migrated,
      inputTokens: 1000,
      cachedTokens: 0,
    })).toBe('history-migration')

    const postCompaction = prepare([{ role: 'assistant', content: 'summary' }], {
      requestPurpose: 'post-compaction',
      historyPrefixRelation: 'truncate',
    })
    expect(recordPromptCacheUsage({
      diagnostic: postCompaction,
      inputTokens: 1000,
      cachedTokens: 0,
    })).toBe('expected-post-compaction-reset')
    expect(recordPromptCacheUsage({
      diagnostic: postCompaction,
      inputTokens: 1000,
      cachedTokens: 512,
    })).toBe('cache-hit')
  })

  it('requires compaction to retain the entire previous provider input', () => {
    prepare([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'tail' },
    ], {
      historyPrefixRelation: 'append-only',
    })
    const compaction = prepare([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'two' },
      { role: 'user', content: 'tail' },
      { role: 'user', content: '<summarization_request />' },
    ], {
      requestPurpose: 'compaction',
      historyPrefixRelation: 'append-only',
    })

    expect(compaction.commonPrefixItems).toBe(3)
    expect(compaction.encodedInputRelation).toBe('append-only')
    expect(compaction.firstChangedIndex).toBeUndefined()
    expect(recordPromptCacheUsage({
      diagnostic: compaction,
      inputTokens: 1000,
      cachedTokens: 0,
    })).toBe('upstream-cold-or-write-delay')
  })

  it('rejects the old compaction shape that truncates to an earlier turn boundary', () => {
    prepare([
      { role: 'user', content: 'old turn' },
      { role: 'assistant', content: 'old answer' },
      { role: 'user', content: 'long current turn' },
    ], {
      historyPrefixRelation: 'append-only',
    })
    const truncatedCompaction = prepare([
      { role: 'user', content: 'old turn' },
      { role: 'assistant', content: 'old answer' },
      { role: 'user', content: '<summarization_request />' },
    ], {
      requestPurpose: 'compaction',
      historyPrefixRelation: 'append-only',
    })

    expect(truncatedCompaction.encodedInputRelation).toBe('replaced')
    expect(truncatedCompaction.firstChangedIndex).toBe(2)
    expect(recordPromptCacheUsage({
      diagnostic: truncatedCompaction,
      inputTokens: 1000,
      cachedTokens: 0,
    })).toBe('provider-transform-mutation')
  })
})
