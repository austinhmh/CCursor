import { afterEach, expect, it } from 'vitest'
import { listUnexpiredPromptCacheExpiries, onPromptCacheRefresh, recordPromptCacheRefresh, resetPromptCacheExpiryForTests } from '../handlers/llm/promptCacheExpiry'

afterEach(resetPromptCacheExpiryForTests)

it('tracks the latest cache refresh per conversation and notifies listeners', () => {
  const notifiedConversations: string[] = []
  onPromptCacheRefresh(expiry => notifiedConversations.push(expiry.conversationId))

  recordPromptCacheRefresh('conversation-a', 'claude-opus-5-5', 3600, 1_000)
  recordPromptCacheRefresh('conversation-b', 'claude-sonnet-5-5', 300, 2_000)
  recordPromptCacheRefresh('conversation-a', 'claude-opus-5-5', 3600, 5_000)

  expect(listUnexpiredPromptCacheExpiries(10_000)).toEqual([
    { conversationId: 'conversation-b', model: 'claude-sonnet-5-5', ttlSeconds: 300, refreshedAt: 2_000, expiresAt: 302_000 },
    { conversationId: 'conversation-a', model: 'claude-opus-5-5', ttlSeconds: 3600, refreshedAt: 5_000, expiresAt: 3_605_000 },
  ])
  expect(notifiedConversations).toEqual(['conversation-a', 'conversation-b', 'conversation-a'])
})

it('drops expired entries from the snapshot and ignores requests without a conversation', () => {
  recordPromptCacheRefresh(undefined, 'claude-opus-5-5', 300, 1_000)
  recordPromptCacheRefresh('conversation-a', 'claude-opus-5-5', 300, 1_000)

  expect(listUnexpiredPromptCacheExpiries(400_000)).toEqual([])
})
