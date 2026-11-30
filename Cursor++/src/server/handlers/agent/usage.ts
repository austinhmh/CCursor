import type { LLMUsage } from '../llm/types';

export interface UsageTotals {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
}

export function emptyUsageTotals(): UsageTotals {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
    };
}

export function addUsage(totals: UsageTotals, usage: LLMUsage): UsageTotals {
    return {
        inputTokens: totals.inputTokens + usage.inputTokens,
        outputTokens: totals.outputTokens + usage.outputTokens,
        cacheReadTokens: totals.cacheReadTokens + (usage.cacheReadTokens ?? 0),
        cacheWriteTokens: totals.cacheWriteTokens + (usage.cacheWriteTokens ?? 0),
    };
}

/**
 * 近似当前会话上下文占用。
 *
 * inputTokens 代表本轮完整 prompt 规模(含全部历史消息), 是最准确的上下文大小信号。
 * outputTokens 代表本轮新增 assistant 内容, 下一轮会被加入 prompt。
 * 两者相加 ≈ 下一轮的预期 inputTokens, 作为"下一轮上下文压力"的近似。
 */
export function estimateContextTokens(usage: LLMUsage): number {
    return Math.max(0, usage.inputTokens + usage.outputTokens);
}

export function clampTokenDetails(usedTokens: number, maxTokens: number): { usedTokens: number; maxTokens: number } {
    const safeMax = Math.max(1, maxTokens);
    return {
        usedTokens: Math.max(0, Math.min(usedTokens, safeMax)),
        maxTokens: safeMax,
    };
}

export function computeContextUsagePercent(usedTokens: number, maxTokens: number): number {
    const { usedTokens: safeUsed, maxTokens: safeMax } = clampTokenDetails(usedTokens, maxTokens);
    return Number(((safeUsed / safeMax) * 100).toFixed(2));
}

/**
 * 自动压缩触发判定 — 绝对 buffer + 比例上限
 *
 * 参考 Claude Code (buffer=13K, outputReserve=20K) 但为 Cursor IDE 场景加大预留:
 *
 * Cursor Agent 每轮有 IDE 专属固定开销——system prompt + preamble (~15K),
 * 注册工具 schema (~10K), rules/skills/MCP instructions (~5K),
 * exec 通道封装 + blob 元数据开销。比 CLI 环境多 ~20-30K。
 *
 *   outputReserve = min(maxOutputTokens, 20K)   (未传时 maxOutputTokens=8192)
 *   threshold = min(maxTokens - outputReserve - bufferTokens(20K), maxTokens × 90%)
 *
 * 固定余量与窗口大小无关, 大窗口下触发点会逼近 100% (700K → ~96%), 而一轮并行读的
 * 工具结果就可能吃掉这点余量, 所以按 90% 封顶。按默认预留测算, 两者在 ~282K 交汇:
 *   128K 模型: threshold=99808  → ~78%
 *   200K 模型: threshold=171808 → ~86%
 *   700K 模型: threshold=630000 → 90%
 *   1M 模型:  threshold=900000 → 90%
 */
const AUTOCOMPACT_BUFFER_TOKENS = 20_000
const MAX_OUTPUT_RESERVE = 20_000
const AUTOCOMPACT_MAX_USAGE_RATIO = 0.9

export function getAutoCompactThreshold(maxTokens: number, maxOutputTokens = 8192): number {
    const outputReserve = Math.min(maxOutputTokens, MAX_OUTPUT_RESERVE)
    const effective = maxTokens - outputReserve
    const bufferedThreshold = effective - AUTOCOMPACT_BUFFER_TOKENS
    const usageRatioThreshold = Math.floor(maxTokens * AUTOCOMPACT_MAX_USAGE_RATIO)
    return Math.min(bufferedThreshold, usageRatioThreshold)
}

export function shouldTriggerCompaction(usedTokens: number, maxTokens: number, thresholdPercent?: number): boolean {
    if (thresholdPercent !== undefined) {
        return computeContextUsagePercent(usedTokens, maxTokens) >= thresholdPercent;
    }
    return usedTokens >= getAutoCompactThreshold(maxTokens);
}
