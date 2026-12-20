/**
 * 每轮对话累计的 prompt cache 用量与计时 — 供转录区页脚显示。
 *
 * turnId 是用户气泡的 bubbleId，与客户端页脚持有的 humanBubbleId 相同。
 * 平均 TTFT = ttftTotalMs / timedRequestCount，TPS = timedOutputTokens / generationTotalMs，都不含工具执行时间。
 */
import type { LLMUsage } from '../handlers/llm/types'
import { getAgentDatabase } from './sqlite'

export interface TurnUsage {
  turnId: string
  cacheReadTokens: number
  cacheWriteTokens: number
  timedRequestCount: number
  ttftTotalMs: number
  timedOutputTokens: number
  generationTotalMs: number
}

type TurnUsageListener = (usage: TurnUsage) => void

const updateListeners = new Set<TurnUsageListener>()

export function onTurnUsageUpdate(listener: TurnUsageListener): () => void {
  updateListeners.add(listener)
  return () => updateListeners.delete(listener)
}

export function emptyTurnUsage(turnId: string): TurnUsage {
  return {
    turnId,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    timedRequestCount: 0,
    ttftTotalMs: 0,
    timedOutputTokens: 0,
    generationTotalMs: 0,
  }
}

/** 把一次模型请求累加进 turnUsage；没有首 token 时刻或输出用量的请求只计 cache，不计时 */
export function addRequestToTurnUsage(
  turnUsage: TurnUsage,
  requestUsage: LLMUsage,
  requestStartedAt: number,
  firstOutputAt: number | undefined,
  requestEndedAt = Date.now(),
): void {
  turnUsage.cacheReadTokens += requestUsage.cacheReadTokens ?? 0
  turnUsage.cacheWriteTokens += requestUsage.cacheWriteTokens ?? 0
  if (firstOutputAt === undefined || requestUsage.outputTokens <= 0)
    return
  turnUsage.timedRequestCount += 1
  turnUsage.ttftTotalMs += firstOutputAt - requestStartedAt
  turnUsage.timedOutputTokens += requestUsage.outputTokens
  turnUsage.generationTotalMs += requestEndedAt - firstOutputAt
}

export async function loadTurnUsages(turnIds: string[]): Promise<TurnUsage[]> {
  if (turnIds.length === 0)
    return []
  const placeholders = turnIds.map(() => '?').join(',')
  return getAgentDatabase().all<TurnUsage>(
    `SELECT turn_id AS turnId,
            cache_read_tokens AS cacheReadTokens,
            cache_write_tokens AS cacheWriteTokens,
            timed_request_count AS timedRequestCount,
            ttft_total_ms AS ttftTotalMs,
            timed_output_tokens AS timedOutputTokens,
            generation_total_ms AS generationTotalMs
     FROM turn_usage WHERE turn_id IN (${placeholders})`,
    turnIds,
  )
}

/** usage 必须是该轮的最新累计值，会覆盖已有记录 */
export async function recordTurnUsage(usage: TurnUsage): Promise<void> {
  for (const listener of updateListeners)
    listener(usage)
  await getAgentDatabase().run(
    `INSERT OR REPLACE INTO turn_usage (
       turn_id, cache_read_tokens, cache_write_tokens,
       timed_request_count, ttft_total_ms, timed_output_tokens, generation_total_ms, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      usage.turnId,
      usage.cacheReadTokens,
      usage.cacheWriteTokens,
      usage.timedRequestCount,
      usage.ttftTotalMs,
      usage.timedOutputTokens,
      usage.generationTotalMs,
      Date.now(),
    ],
  )
}
