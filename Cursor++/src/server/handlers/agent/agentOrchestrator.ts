import type { AgentServerMessage } from '../../gen/agent_v1_pb';
import { collectExtraContextBlobIds, parseRunRequest, resolveExtraContextBlobs } from './protocol';
import type { AgentSession } from './session';
import { handleSummarizeAction } from './summarizeRuntime';
import { handleConversationRun } from './conversationRuntime';
import { clearPersistedConversationCheckpoint, getPersistedConversationCheckpoint } from '../../database/checkpoints';
import { warmupBlobsAsync } from './blobStore';
import { ensureAndMigrateHistoryRoots, ensureResumeTurnBlobs } from './blobTransfer';
import { logger } from '../../logger';
import { isAgentRunAbortedError } from './wait';
import { makeByokConnectError } from '../errors';
import { ErrorDetails_Error } from '../../gen/aiserver_v1_shared_pb';
import { preparePlanModel, prepareSubagentModel } from './planModelContinuity';
import { mergePromptContext, readPromptSnapshot, type PromptContextDomainName } from './requestContextSnapshot';
import {
    fetchMcpsPart,
    fetchRulesPart,
    fetchSkillsPart,
    fetchSubagentsPart,
} from './requestContextParts';

export async function* handleRunRequest(
    msg: Record<string, unknown>,
    session: AgentSession | null = null,
): AsyncIterable<AgentServerMessage> {
    let parsed = parseRunRequest(msg);
    // kvGetBlob 请求 id — 与 conversationRuntime 的 blobCounter 相互独立。
    // 用高位起始值避开后者(从 0 递增)的取值区间,防止 id 撞号。
    let nextBlobRequestId = 900_000;

    try {
        const allocateBlobId = () => nextBlobRequestId++;
        const migratedRootBlobIds = yield* ensureAndMigrateHistoryRoots(
            parsed.historyBlobIds,
            session,
            allocateBlobId,
        );
        parsed.historyBlobIds = migratedRootBlobIds;

        if (parsed.isResume) {
            const latestTurnBlobId = parsed.historyTurnBlobIds.at(-1);
            if (latestTurnBlobId)
                yield* ensureResumeTurnBlobs(latestTurnBlobId, session, allocateBlobId);
        }

        const previousSnapshot = readPromptSnapshot(migratedRootBlobIds);
        const currentContext = structuredClone(parsed.promptContext ?? {}) as Record<string, unknown>;
        const hasCurrentPromptContext = parsed.promptContext !== undefined;
        const authoritativeDomains = new Set<PromptContextDomainName>();

        const persistedCheckpoint = await getPersistedConversationCheckpoint(parsed.conversationId);
        if (persistedCheckpoint) {
            // 客户端是 source of truth。sqlite checkpoint 仅用于 auto-summarize 持久化,
            // 不用于覆盖客户端的 conversationState。
            const clientSentHistory = parsed.historyBlobIds.length > 0;

            if (!clientSentHistory) {
                // 客户端是 source of truth — 发空就用空, 不从 sqlite 恢复。
                // 空 CS 场景: revert / 新会话。跨模型切换时客户端始终携带 history (日志实证)。
                // sqlite checkpoint 保留不删, 仅用于 auto-summarize 和灾难恢复备份。
                logger.info({
                    conversationId: parsed.conversationId,
                    persistedBlobIds: persistedCheckpoint.rootBlobIds.length,
                }, '[AGENT] empty conversationState with existing checkpoint — trusting client, skipping restore');
            } else {
                // 客户端主动回传了历史 blob → 以客户端为 source of truth。
                // 只在客户端未携带 tokenDetails 时补充一下 sqlite 里缓存的值, 避免上下文用量显示跳变。
                // 注意: summaryArchiveIds 也不做 fallback, 因为客户端已经决定了本轮要带哪些 summary。
                if (!parsed.historyTokenDetails) {
                    parsed.historyTokenDetails = persistedCheckpoint.tokenDetails;
                    logger.debug({
                        conversationId: parsed.conversationId,
                        tokenDetails: parsed.historyTokenDetails,
                    }, '[AGENT] merged tokenDetails from sqlite (client did not provide)');
                }
            }
        }

        // 预热: 将历史 blobs 从 DB 加载到内存缓存, 确保后续 generator 中 getCachedBlob 同步命中。
        // 合并 historyBlobIds + extraContextEntries 的 blob 引用, 一次 warmup 避免多轮磁盘 IO。
        const extraContextBlobIds = collectExtraContextBlobIds(parsed);
        const blobsToWarmup = parsed.historyBlobIds.length > 0 || parsed.historyTurnBlobIds.length > 0 || extraContextBlobIds.length > 0
            ? [...parsed.historyBlobIds, ...parsed.historyTurnBlobIds, ...extraContextBlobIds]
            : [];
        if (blobsToWarmup.length > 0) {
            await warmupBlobsAsync(blobsToWarmup);
        }

        // Cursor 3.13+ ref_only: 四类稳定上下文分别位于客户端 transient blob。
        // 严格串行取回可兼容旧客户端不回 getBlobResult.id 的行为；dual 模式在
        // parseRunRequest 中不暴露这些引用，因此不会重复 fetch。
        if (parsed.rulesBlobId) {
            const rulesPart = yield* fetchRulesPart({
                session,
                blobId: parsed.rulesBlobId,
                allocateBlobId,
            });
            if (rulesPart) {
                currentContext.rules = rulesPart.rules;
                currentContext.nonFileRules = rulesPart.nonFileRules;
                if (rulesPart.cloudRule !== undefined)
                    currentContext.cloudRule = rulesPart.cloudRule;
                else
                    delete currentContext.cloudRule;
                authoritativeDomains.add('rules');
            }
        }
        if (parsed.skillsBlobId) {
            const skillsPart = yield* fetchSkillsPart({
                session,
                blobId: parsed.skillsBlobId,
                allocateBlobId,
            });
            if (skillsPart) {
                currentContext.agentSkills = skillsPart.agentSkills;
                if (skillsPart.skillOptions !== undefined)
                    currentContext.skillOptions = skillsPart.skillOptions;
                else
                    delete currentContext.skillOptions;
                authoritativeDomains.add('skills');
            }
        }
        if (parsed.subagentsBlobId) {
            const subagentsPart = yield* fetchSubagentsPart({
                session,
                blobId: parsed.subagentsBlobId,
                allocateBlobId,
            });
            if (subagentsPart) {
                currentContext.customSubagents = subagentsPart.customSubagents;
                authoritativeDomains.add('subagents');
            }
        }
        if (parsed.mcpsBlobId) {
            const mcpsPart = yield* fetchMcpsPart({
                session,
                blobId: parsed.mcpsBlobId,
                allocateBlobId,
            });
            if (mcpsPart) {
                currentContext.tools = mcpsPart.tools;
                currentContext.mcpInstructions = mcpsPart.mcpInstructions;
                if (mcpsPart.mcpFileSystemOptions !== undefined)
                    currentContext.mcpFileSystemOptions = mcpsPart.mcpFileSystemOptions;
                else
                    delete currentContext.mcpFileSystemOptions;
                if (mcpsPart.mcpMetaToolOptions !== undefined)
                    currentContext.mcpMetaToolOptions = mcpsPart.mcpMetaToolOptions;
                else
                    delete currentContext.mcpMetaToolOptions;
                authoritativeDomains.add('mcp');
                authoritativeDomains.add('mcpFileSystem');
            }
        }

        const hasResolvedCurrentContext = hasCurrentPromptContext || authoritativeDomains.size > 0;
        const contextResolution = hasResolvedCurrentContext
            ? mergePromptContext(currentContext, previousSnapshot?.context, { authoritativeDomains })
            : undefined;
        const effectiveContext = contextResolution?.context ?? previousSnapshot?.context;
        if (contextResolution) {
            logger.debug({
                conversationId: parsed.conversationId,
                incompleteDomains: contextResolution.incompleteDomains,
                inheritedDomains: contextResolution.inheritedDomains,
                authoritativeDomains: [...authoritativeDomains],
            }, '[PROTOCOL] prompt context domains resolved');
        }
        const historyTokenDetails = parsed.historyTokenDetails;
        if (effectiveContext) {
            parsed = parseRunRequest(msg, effectiveContext);
            parsed.historyTokenDetails ??= historyTokenDetails;
        }
        parsed.historyBlobIds = migratedRootBlobIds;

        // Reparse can rebuild extra-context entries from the wire request, so resolve
        // their already-warmed blob IDs only after context restoration is complete.
        if (extraContextBlobIds.length > 0)
            resolveExtraContextBlobs(parsed);

        if (parsed.isSummarize) {
            yield* handleSummarizeAction(parsed, session);
            return;
        }

        const hasUserContent = parsed.userText || parsed.selectedImages.length > 0
        if (!hasUserContent && !parsed.isResume && !parsed.isExecutePlan && !parsed.isBackgroundTaskCompletion) {
            const runRequest = msg.runRequest as Record<string, unknown> | undefined;
            const actionKeys = Object.keys((runRequest?.action as Record<string, unknown> | undefined) ?? {});
            logger.warn({ actionKeys }, '[AGENT] runRequest without a supported action');
            // 静默结束会被客户端当成连接中断并无限重试，必须明确报不可重试的错误。
            throw makeByokConnectError({
                errorCode: ErrorDetails_Error.CUSTOM,
                title: 'Unsupported agent action',
                detail: `Cursor++ cannot handle this request (${actionKeys.join(', ') || 'empty action'}). Send a new message to continue.`,
                isRetryable: false,
            });
        }

        preparePlanModel(parsed);
        prepareSubagentModel(parsed);
        yield* handleConversationRun(parsed, session);
    } catch (error) {
        if (isAgentRunAbortedError(error)) {
            logger.info({
                conversationId: parsed.conversationId,
                execMessageId: error.execMessageId,
                error: error.message,
            }, '[AGENT] run aborted by client exec control message');
            return;
        }
        throw error;
    }
}
