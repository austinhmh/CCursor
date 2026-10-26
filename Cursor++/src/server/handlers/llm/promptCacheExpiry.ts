/**
 * Anthropic prompt cache 过期时间估算 — 供输入框里的倒计时使用。
 *
 * Anthropic 每次读或写缓存都会让断点重新计时，所以过期时间取最近一次
 * 读写缓存的请求的 message_start 到达时刻 + TTL。读写在服务端开始输出前完成，
 * 这个时刻最接近真实刷新点，误差是网络往返和预填充耗时。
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
  refreshedAt: number,
): void {
  if (!conversationId)
    return
  const expiry: PromptCacheExpiry = {
    conversationId,
    model,
    ttlSeconds,
    refreshedAt,
    expiresAt: refreshedAt + ttlSeconds * 1000,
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
