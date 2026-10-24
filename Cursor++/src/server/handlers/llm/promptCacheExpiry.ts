/**
 * Anthropic prompt cache 过期时间估算 — 供输入框里的倒计时使用。
 *
 * Anthropic 每次读或写缓存都会让断点重新计时，所以过期时间取最近一次
 * 命中缓存的请求的开始时间 + TTL。开始时间早于服务端真正处理前缀的时刻，
 * 估算结果只会偏短，不会让用户误以为缓存还在。
 *
 * 按 conversationId 记录：renderer 用输入框所在会话的 data-composer-id / data-glass-agent-id 取对应会话。
 */

export interface PromptCacheExpiry {
  conversationId: string
  model: string
  ttlSeconds: number
  refreshedAt: number
  expiresAt: number
}

type PromptCacheRefreshListener = (expiry: PromptCacheExpiry) => void

const MAX_TRACKED_CONVERSATIONS = 256

const latestExpiryByConversation = new Map<string, PromptCacheExpiry>()
const refreshListeners = new Set<PromptCacheRefreshListener>()

export function recordPromptCacheRefresh(
  conversationId: string | undefined,
  model: string,
  ttlSeconds: number,
  requestStartedAt: number,
): void {
  if (!conversationId)
    return
  const expiry: PromptCacheExpiry = {
    conversationId,
    model,
    ttlSeconds,
    refreshedAt: requestStartedAt,
    expiresAt: requestStartedAt + ttlSeconds * 1000,
  }
  // 重新插入让 Map 的迭代顺序保持“最近刷新在后”，超限时淘汰最久未刷新的会话
  latestExpiryByConversation.delete(conversationId)
  latestExpiryByConversation.set(conversationId, expiry)
  if (latestExpiryByConversation.size > MAX_TRACKED_CONVERSATIONS) {
    const oldestConversationId = latestExpiryByConversation.keys().next().value
    if (oldestConversationId !== undefined)
      latestExpiryByConversation.delete(oldestConversationId)
  }
  for (const listener of refreshListeners)
    listener(expiry)
}

export function listUnexpiredPromptCacheExpiries(now = Date.now()): PromptCacheExpiry[] {
  return [...latestExpiryByConversation.values()].filter(expiry => expiry.expiresAt > now)
}

export function onPromptCacheRefresh(listener: PromptCacheRefreshListener): () => void {
  refreshListeners.add(listener)
  return () => refreshListeners.delete(listener)
}

export function resetPromptCacheExpiryForTests(): void {
  latestExpiryByConversation.clear()
  refreshListeners.clear()
}
