import { randomUUID } from 'crypto';
import type { AgentServerMessage } from '../../gen/agent_v1_pb';
import { workspaceUris, type ParsedRunRequest } from './protocol';
import type { AgentSession } from './session';
import { heartbeat, checkpoint, summaryCompleted, summaryStarted } from './stream';
import { clampTokenDetails, computeContextUsagePercent } from './usage';
import { resolveProviderRuntime } from '../llm';
import { hydrateHistoryEntries } from './historyManager';
import { estimateMessagesTokens, planCompaction } from './compactionStrategy';
import { executePreCompactHook } from './hookRuntime';
import { persistConversationCheckpoint } from '../../database/checkpoints';
import { logger } from '../../logger';
import { configureAgentToolSurface, readStoredAgentPromptSurface, resolveProviderToolsForConversation } from './agentProviderRequest';
import { executeTextCompaction, type TextCompactionResult } from './compactionRuntime';
import { isAgentRunAbortedError } from './wait';

export async function* handleSummarizeAction(
    parsed: ParsedRunRequest,
    session: AgentSession | null,
): AsyncIterable<AgentServerMessage> {
    const route = resolveProviderRuntime(parsed.modelId);
    const hydratedHistoryEntries = hydrateHistoryEntries(parsed.historyBlobIds);
    const missingHistoryBlobs = Math.max(0, parsed.historyBlobIds.length - hydratedHistoryEntries.length);
    const historyEntries = hydratedHistoryEntries;
    const compactionPlan = planCompaction(historyEntries);
    const currentTokenDetails = clampTokenDetails(
        parsed.historyTokenDetails?.usedTokens ?? estimateMessagesTokens(historyEntries.map(entry => entry.message)),
        parsed.historyTokenDetails?.maxTokens ?? parsed.contextTokenLimit ?? route.contextTokenLimit,
    );
    const contextUsagePercent = computeContextUsagePercent(currentTokenDetails.usedTokens, currentTokenDetails.maxTokens);
    const generationId = randomUUID();

    logger.info({
        conversationId: parsed.conversationId,
        model: route.model,
        historyBlobIds: parsed.historyBlobIds.length,
        hydratedEntries: hydratedHistoryEntries.length,
        missingBlobs: missingHistoryBlobs,
        summarizeEntries: compactionPlan.summarizeEntries.length,
        keepTail: compactionPlan.keepTail.length,
        contextUsagePercent: contextUsagePercent.toFixed(1),
        usedTokens: currentTokenDetails.usedTokens,
        maxTokens: currentTokenDetails.maxTokens,
    }, '[SUMMARIZE] action started');

    yield heartbeat();

    const hookMessage = yield* executePreCompactHook({
        session,
        conversationId: parsed.conversationId,
        generationId,
        modelId: parsed.modelId,
        contextUsagePercent,
        contextTokens: currentTokenDetails.usedTokens,
        contextWindowSize: currentTokenDetails.maxTokens,
        messageCount: historyEntries.length,
        messagesToCompact: compactionPlan.summarizeEntries.length,
        isFirstCompaction: parsed.historySummaryArchiveIds.length === 0,
        execMessageId: 1,
    });

    yield summaryStarted();
    // 原历史先作为 checkpoint 发出:summarize 被中断、跳过或没有缩减时不会再有新的 checkpoint,
    // 客户端顶层 conversationState 若停在空值,下一次发送会带空状态,整段上下文丢失。
    yield checkpoint(
        parsed.historyBlobIds,
        currentTokenDetails.usedTokens,
        currentTokenDetails.maxTokens,
        parsed.mode,
        undefined,
        {
            turnBlobIds: parsed.historyTurnBlobIds,
            summaryArchiveIds: parsed.historySummaryArchiveIds,
            workspaceUris: workspaceUris(parsed),
            readPaths: parsed.readPaths,
            modelName: route.model,
            gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
        },
    );

    if (missingHistoryBlobs > 0) {
        logger.warn({
            conversationId: parsed.conversationId,
            requestedBlobs: parsed.historyBlobIds.length,
            resolvedBlobs: hydratedHistoryEntries.length,
            missingHistoryBlobs,
        }, '[AGENT] summarizeAction skipped due to incomplete history');

        await persistConversationCheckpoint({
            kind: 'committed',
            conversationId: parsed.conversationId,
            rootBlobIds: parsed.historyBlobIds,
            turnBlobIds: parsed.historyTurnBlobIds,
            summaryArchiveIds: parsed.historySummaryArchiveIds,
            tokenDetails: currentTokenDetails,
            mode: parsed.mode,
            updatedAt: Date.now(),
        });

        yield summaryCompleted(hookMessage ?? 'Compaction deferred: conversation history is incomplete.');
        return;
    }

    if (compactionPlan.summarizeEntries.length === 0) {
        await persistConversationCheckpoint({
            kind: 'committed',
            conversationId: parsed.conversationId,
            rootBlobIds: parsed.historyBlobIds,
            turnBlobIds: parsed.historyTurnBlobIds,
            summaryArchiveIds: parsed.historySummaryArchiveIds,
            tokenDetails: currentTokenDetails,
            mode: parsed.mode,
            updatedAt: Date.now(),
        });

        yield summaryCompleted(hookMessage ?? 'Conversation already compact enough.');
        return;
    }

    const storedPromptSurface = readStoredAgentPromptSurface(historyEntries);
    if (storedPromptSurface.supportsMcpAuth !== undefined)
        parsed.supportsMcpAuth = storedPromptSurface.supportsMcpAuth;
    const toolSurface = configureAgentToolSurface(parsed, route, {
        cursorDynamicToolNames: storedPromptSurface.cursorDynamicToolNames,
        clientSupportsDynamicProfile: storedPromptSurface.clientSupportsDynamicProfile,
    });
    const currentProviderTools = route.listRuntimeTools(
        toolSurface.llmVisibleMcpTools,
        parsed.mode,
        parsed.isSubagent,
        toolSurface.disabledTools.size > 0 ? toolSurface.disabledTools : undefined,
        toolSurface.runtimeBuiltinTools,
    );
    const providerToolsForConversation = resolveProviderToolsForConversation(
        storedPromptSurface.providerTools,
        currentProviderTools,
    );
    const conversationTemplate = route.prepareStreamRequest({
        messages: historyEntries.map(entry => entry.message),
        conversationId: parsed.conversationId,
        requestPurpose: 'conversation',
        historyPrefixRelation: 'exact',
        extraTools: toolSurface.llmVisibleMcpTools,
        mode: parsed.mode,
        thinkingOverride: {
            thinking: parsed.clientThinking,
            level: parsed.clientThinkingLevel,
            budget: parsed.clientThinkingBudget,
        },
        isSubagent: parsed.isSubagent,
        fastOverride: parsed.clientFast,
        promptCacheTtl: parsed.clientPromptCacheTtl,
        disabledTools: toolSurface.disabledTools.size > 0 ? toolSurface.disabledTools : undefined,
        contextTokenLimitOverride: currentTokenDetails.maxTokens,
        builtinToolsOverride: toolSurface.runtimeBuiltinTools,
        providerToolsOverride: providerToolsForConversation,
    });
    let nextBlobId = 1;
    let result: TextCompactionResult | null;
    try {
        result = yield* executeTextCompaction({
            parsed,
            providerRuntime: route,
            conversationTemplate,
            compactionPlan,
            previousSummaryArchiveIds: parsed.historySummaryArchiveIds,
            turnBlobIds: parsed.historyTurnBlobIds,
            currentUsedTokens: currentTokenDetails.usedTokens,
            contextTokenLimit: currentTokenDetails.maxTokens,
            readPaths: parsed.readPaths,
            clientSupportsDynamicProfile: toolSurface.clientSupportsDynamicProfile,
            allocateBlobId: () => nextBlobId++,
            session,
        });
    }
    catch (error) {
        if (!isAgentRunAbortedError(error))
            throw error;
        logger.info({ conversationId: parsed.conversationId, reason: session?.cancelledReason }, '[SUMMARIZE] cancelled by client; keeping previous history');
        yield summaryCompleted('Summarization cancelled.');
        return;
    }
    yield summaryCompleted(
        hookMessage
        ?? (result
            ? 'Chat context summarized.'
            : 'Compaction skipped because it produced no token reduction.'),
    );
}
