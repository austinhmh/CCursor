import { create, toBinary } from '@bufbuild/protobuf';
import { ConversationSummaryArchiveSchema } from '../../gen/agent_v1_pb';
import { cacheBlob } from './blobStore';
import { blobIdToWireBytes, encodeBinaryBlob, encodeBlob } from './blob';
import {
    COMPACTION_LONG_BODY_KEEP_TAIL,
    COMPACTION_LONG_BODY_THRESHOLD,
    COMPACTION_MEDIUM_BODY_KEEP_TAIL,
    COMPACTION_MEDIUM_BODY_THRESHOLD,
} from './constants';
import type { LLMMessage, LLMTool } from '../llm/types';
import type { HistoryEntry } from './historyManager';
import { collectPrependIdentityMetadata, isPreambleUserMessage } from './historyManager';
import { PROMPT_SCHEMA_EPOCH } from './promptCacheContinuity';

export interface CompactionPlan {
    leading: HistoryEntry[];
    summarizeEntries: HistoryEntry[];
    keepTail: HistoryEntry[];
}

export interface CompactionArtifacts {
    summaryText: string;
    summaryBlobId: string;
    summaryBlobData: string;
    archiveBlobs: Array<{ blobId: string; blobData: string; blobDataRaw?: Uint8Array }>;
    nextRootBlobIds: string[];
    nextSummaryArchiveIds: string[];
}

/**
 * 被摘要吞掉的 MCP schema 占位符。
 *
 * GetDynamicTools 返回的是工具 schema —— 事实性数据,不是对话历史。
 * 把它原样喂给摘要器有两个害处:
 *   1. 单次 namespace 查询约 6k tokens,白白撑大 summary prompt
 *   2. 摘要成自然语言后 schema 精度丢失,而 LLM 会"记得"自己查过这些工具,
 *      于是拿着编造的参数去调 CallDynamicTool
 *
 * 好在 <dynamic_tools> 段在 system prompt 里,compaction 的 leading 会完整保留 ——
 * namespace 清单不丢,只丢 schema。所以这里显式告诉后续轮次"重查一次"即可。
 */
const DYNAMIC_TOOLS_SCHEMA_PLACEHOLDER
    = '<tool schemas omitted from summary — call GetDynamicTools again before using these tools>';

function formatToolResultForSummary(toolName: string | undefined, content: string): string {
    if (toolName === 'GetDynamicTools')
        return `[tool result] GetDynamicTools: ${DYNAMIC_TOOLS_SCHEMA_PLACEHOLDER}`;
    return `[tool result] ${toolName ?? ''}: ${content.trim()}`;
}

export function formatMessageForSummary(message: LLMMessage): string {
    const lines: string[] = [];

    if (typeof message.content === 'string') {
        const text = message.content.trim();
        // OpenAI/Gemini 形态: 工具结果是 role='tool' 的字符串消息。
        // 只拦 GetDynamicTools,其余保持原有输出格式不动。
        if (message.role === 'tool' && message.toolName === 'GetDynamicTools')
            lines.push(formatToolResultForSummary(message.toolName, text));
        else if (text)
            lines.push(text);
    } else {
        for (const block of message.content) {
            switch (block.type) {
                case 'text':
                    if (block.text.trim()) lines.push(block.text.trim());
                    break;
                case 'thinking':
                    if (block.text.trim()) lines.push(`[thinking] ${block.text.trim()}`);
                    break;
                case 'tool_use':
                    lines.push(`[tool call] ${block.name} ${JSON.stringify(block.input)}`);
                    break;
                case 'tool_result':
                    // Anthropic 形态: 工具结果是 user 消息里的 content block
                    lines.push(formatToolResultForSummary(block.toolName ?? block.toolUseId, block.content));
                    break;
            }
        }
    }

    const text = lines.join('\n').trim();
    return text ? `${message.role}:\n${text}` : '';
}

export function estimateTextTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / 4));
}

export function estimateMessagesTokens(messages: Array<LLMMessage | { role: string; content: string }>): number {
    return messages.reduce((sum, message) => sum + estimateTextTokens(typeof message.content === 'string' ? message.content : formatMessageForSummary(message as LLMMessage)), 0);
}

export function planCompaction(entries: HistoryEntry[]): CompactionPlan {
    const leading: HistoryEntry[] = [];
    let index = 0;

    if (entries[index]?.message.role === 'system') {
        leading.push(entries[index]);
        index += 1;
    }
    if (entries[index] && isPreambleUserMessage(entries[index].message)) {
        leading.push(entries[index]);
        index += 1;
    }

    const body = entries.slice(index);
    let keepTailCount = body.length > COMPACTION_LONG_BODY_THRESHOLD
        ? COMPACTION_LONG_BODY_KEEP_TAIL
        : body.length > COMPACTION_MEDIUM_BODY_THRESHOLD
            ? COMPACTION_MEDIUM_BODY_KEEP_TAIL
            : 0;
    let summarizeCount = Math.max(0, body.length - keepTailCount);

    if (summarizeCount === 0 && body.length > COMPACTION_MEDIUM_BODY_THRESHOLD) {
        keepTailCount = COMPACTION_MEDIUM_BODY_KEEP_TAIL;
        summarizeCount = Math.max(0, body.length - keepTailCount);
    }

    // Move the split to the beginning of a complete user/assistant/tool turn.
    while (summarizeCount > 0) {
        const first = body[summarizeCount];
        if (!first) break;
        if (!isHumanTurnBoundary(first)) {
            summarizeCount--;
            continue;
        }
        while (summarizeCount > 0 && isHistoricalContextEntry(body[summarizeCount - 1]!))
            summarizeCount--;
        break;
    }

    return {
        leading,
        summarizeEntries: body.slice(0, summarizeCount),
        keepTail: body.slice(summarizeCount),
    };
}

function isHumanTurnBoundary(entry: HistoryEntry): boolean {
    if (entry.message.role !== 'user')
        return false;
    if (isHistoricalContextEntry(entry))
        return false;
    return typeof entry.message.content === 'string'
        || !entry.message.content.some(block => block.type === 'tool_result');
}

function isHistoricalContextEntry(entry: HistoryEntry): boolean {
    const providerOptions = entry.raw.providerOptions;
    if (!providerOptions || typeof providerOptions !== 'object' || Array.isArray(providerOptions))
        return false;
    const cursorOptions = (providerOptions as Record<string, unknown>).cursor;
    return isHistoricalCursorMetadata(cursorOptions);
}

function isHistoricalCursorMetadata(value: unknown): boolean {
    return !!value
        && typeof value === 'object'
        && !Array.isArray(value)
        && (value as Record<string, unknown>).messageKind === 'historical-context';
}

export function createCompactionArtifacts(params: {
    plan: CompactionPlan;
    summaryText: string;
    previousSummaryArchiveIds: string[];
    promptSupportsMcpAuth?: boolean;
    clientSupportsDynamicProfile?: boolean;
    providerTools?: LLMTool[];
}): CompactionArtifacts {
    const summarizedPrependMetadata = collectPrependIdentityMetadata(params.plan.summarizeEntries);
    const latestPromptSnapshot = [...params.plan.leading, ...params.plan.summarizeEntries]
        .reverse()
        .map(entry => {
            const providerOptions = entry.raw.providerOptions;
            if (!providerOptions || typeof providerOptions !== 'object' || Array.isArray(providerOptions))
                return undefined;
            const cursorOptions = (providerOptions as Record<string, unknown>).cursor;
            if (!cursorOptions || typeof cursorOptions !== 'object' || Array.isArray(cursorOptions))
                return undefined;
            return (cursorOptions as Record<string, unknown>).promptSnapshot;
        })
        .find(snapshot => snapshot !== undefined);
    const latestCursorDynamicToolNames = [
        ...params.plan.leading,
        ...params.plan.summarizeEntries,
        ...params.plan.keepTail,
    ]
        .reverse()
        .map(entry => {
            const providerOptions = entry.raw.providerOptions;
            if (!providerOptions || typeof providerOptions !== 'object' || Array.isArray(providerOptions))
                return undefined;
            const cursorOptions = (providerOptions as Record<string, unknown>).cursor;
            if (!cursorOptions || typeof cursorOptions !== 'object' || Array.isArray(cursorOptions))
                return undefined;
            const toolNames = (cursorOptions as Record<string, unknown>).cursorDynamicToolNames;
            return Array.isArray(toolNames) && toolNames.every(toolName => typeof toolName === 'string')
                ? [...new Set(toolNames)]
                : undefined;
        })
        .find(toolNames => toolNames !== undefined);
    const summaryBlob = encodeBlob({
        role: 'assistant',
        content: `Previous conversation summary:\n${params.summaryText}`,
        providerOptions: {
            cursor: {
                isSummary: true,
                messageKind: 'summary',
                formatVersion: 1,
                promptSchemaEpoch: PROMPT_SCHEMA_EPOCH,
                requestPurpose: 'post-compaction',
                preservedTailMessageCount: params.plan.keepTail.length,
                parentSummaryArchiveIds: params.previousSummaryArchiveIds,
                ...(summarizedPrependMetadata.sourceKeys.length > 0
                    ? { sourceKeys: summarizedPrependMetadata.sourceKeys }
                    : {}),
                ...(Object.keys(summarizedPrependMetadata.sourceTextHashes).length > 0
                    ? { sourceTextHashes: summarizedPrependMetadata.sourceTextHashes }
                    : {}),
                ...(latestCursorDynamicToolNames !== undefined
                    ? { cursorDynamicToolNames: latestCursorDynamicToolNames }
                    : {}),
                ...(params.clientSupportsDynamicProfile !== undefined
                    ? { cursorDynamicProfileEnabled: params.clientSupportsDynamicProfile }
                    : {}),
                ...(params.providerTools !== undefined
                    ? {
                        providerTools: structuredClone(params.providerTools),
                        providerSurfaceEpoch: PROMPT_SCHEMA_EPOCH,
                    }
                    : {}),
                ...(params.promptSupportsMcpAuth !== undefined
                    ? { promptSupportsMcpAuth: params.promptSupportsMcpAuth }
                    : {}),
                ...(latestPromptSnapshot !== undefined ? { promptSnapshot: latestPromptSnapshot } : {}),
            },
        },
    });
    cacheBlob(summaryBlob.blobId, summaryBlob.blobData);

    const archiveSourceBlobIds = params.plan.summarizeEntries.map(entry => entry.blobId);

    const archiveBlobs: Array<{ blobId: string; blobData: string; blobDataRaw?: Uint8Array }> = [];
    let nextSummaryArchiveIds = [...params.previousSummaryArchiveIds];
    if (archiveSourceBlobIds.length > 0) {
        const archiveMessage = create(ConversationSummaryArchiveSchema, {
            summarizedMessages: archiveSourceBlobIds.map(blobIdToWireBytes),
            summary: params.summaryText,
            windowTail: params.plan.keepTail.length,
            summaryMessage: blobIdToWireBytes(summaryBlob.blobId),
        });
        const archiveBlob = encodeBinaryBlob(toBinary(ConversationSummaryArchiveSchema, archiveMessage));
        cacheBlob(archiveBlob.blobId, archiveBlob.blobData);
        archiveBlobs.push(archiveBlob);
        nextSummaryArchiveIds = [...new Set([...nextSummaryArchiveIds, archiveBlob.blobId])];
    }

    return {
        summaryText: params.summaryText,
        summaryBlobId: summaryBlob.blobId,
        summaryBlobData: summaryBlob.blobData,
        archiveBlobs,
        nextRootBlobIds: [
            ...params.plan.leading.map(entry => entry.blobId),
            summaryBlob.blobId,
            ...params.plan.keepTail.map(entry => entry.blobId),
        ],
        nextSummaryArchiveIds,
    };
}
