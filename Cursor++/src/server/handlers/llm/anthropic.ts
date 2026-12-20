/**
 * Anthropic Claude Provider
 *
 * 实现 LLMProvider 接口，封装 @anthropic-ai/sdk。
 *
 * 思考模式分支 (Claude 4.x / 4.5 / 4.6):
 *   1. 用户配了 thinkingLevel →
 *        thinking: { type: 'adaptive' } + output_config: { effort }
 *        适用于 Claude Opus 4.5 / Opus 4.6 / Sonnet 4.6 (官方 "adaptive thinking + effort" 姿势)
 *   2. 用户配了 thinkingBudgetTokens →
 *        thinking: { type: 'enabled', budget_tokens: N }
 *        适用于老 4.x (没有 effort 参数) 或手动控制 budget 的场景
 *   3. 都没配但 thinking:true →
 *        fallback: thinking: { type: 'enabled', budget_tokens: min(maxTokens-1, 32768) }
 *        保留旧行为,兼容未升级配置
 *
 * Level → effort 映射:
 *   minimal → low (Anthropic 没有 minimal 档)
 *   low / medium / high / xhigh / max → 同名
 */
import Anthropic from '@anthropic-ai/sdk';
import type { ProviderEntry } from '../../data/defaults';
import type { LLMProvider, LLMStreamRequest, LLMStreamEvent, LLMWebSearchRequest, LLMWebSearchResult } from './types';
import { assertValidAnthropicToolUseContract } from './anthropicContract';
import { applyAnthropicCacheBreakpoints, encodeAnthropicRequestMessages, encodeAnthropicTools } from './conversationCodec';
import { logger } from '../../logger';
import { recordPromptCacheRefresh } from './promptCacheExpiry';
import { createProxiedFetch } from './proxyFetch';
import { createTransformDiagnostics, hasTransformMutations, transformMessages } from './transformMessages';
import { buildDefaultHeaders } from './userAgent';

type AnthropicEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

function mapThinkingLevelToAnthropicEffort(level: NonNullable<LLMStreamRequest['thinkingLevel']>): AnthropicEffort {
    switch (level) {
        case 'minimal': return 'low';     // Anthropic 无 minimal,降级
        case 'low': return 'low';
        case 'medium': return 'medium';
        case 'high': return 'high';
        case 'xhigh': return 'xhigh';
        case 'max': return 'max';
    }
}

export class AnthropicProvider implements LLMProvider {
    readonly name = 'anthropic';
    private client: Anthropic;

    constructor(entry: ProviderEntry) {
        const opts: ConstructorParameters<typeof Anthropic>[0] = {};
        if (entry.baseUrl) {
            opts.baseURL = entry.baseUrl;
        }

        if (entry.auth.kind === 'token') {
            opts.authToken = entry.auth.value;
        } else {
            opts.apiKey = entry.auth.value;
        }

        opts.fetch = createProxiedFetch(entry.proxyUrl);

        const headers = buildDefaultHeaders('anthropic', entry.headers);
        if (headers) {
            opts.defaultHeaders = headers;
        }

        this.client = new Anthropic(opts);
    }

    async *stream(request: LLMStreamRequest, signal?: AbortSignal): AsyncIterable<LLMStreamEvent> {
        const diagnostics = createTransformDiagnostics('anthropic', request.messages.length);
        const transformed = transformMessages(request.messages, 'anthropic', diagnostics, request.model);
        if (hasTransformMutations(diagnostics)) {
            logger.debug({
                provider: 'anthropic',
                model: request.model,
                ...diagnostics,
            }, '[HISTORY_REPAIR] provider conversation transformed');
        }
        const encoded = encodeAnthropicRequestMessages(transformed);
        const cached = applyAnthropicCacheBreakpoints(encoded.system, encoded.messages, request.anthropicCacheTtl);
        assertValidAnthropicToolUseContract(cached.messages);

        const params: Anthropic.MessageCreateParamsStreaming = {
            model: request.model,
            max_tokens: request.maxTokens ?? 8192,
            messages: cached.messages,
            stream: true,
        };

        if (cached.system) {
            params.system = cached.system;
        }

        const tools = encodeAnthropicTools(request.tools);
        if (tools) {
            params.tools = tools;
        }

        if (request.thinking === true && request.thinkingLevel) {
            params.output_config = {
                effort: mapThinkingLevelToAnthropicEffort(request.thinkingLevel),
            };
        }

        if (request.thinking) {
            const maxTok = request.maxTokens ?? 8192;
            if (request.thinkingLevel) {
                // 4.5-opus / 4.6+ 的 adaptive thinking + effort 组合 (effort 上面已发)
                params.thinking = { type: 'adaptive' };
            }
            else if (request.thinkingBudgetTokens !== undefined) {
                // 老路径: 显式 budget_tokens (clamp 到 [1024, maxTokens-1])
                const clamped = Math.max(1024, Math.min(request.thinkingBudgetTokens, maxTok - 1));
                params.thinking = { type: 'enabled', budget_tokens: clamped };
            }
            else {
                // 默认 fallback —— 保持旧行为 (legacy budget)
                params.thinking = {
                    type: 'enabled',
                    budget_tokens: Math.min(maxTok - 1, 32768),
                };
            }
        }

        // 构建 beta headers: thinking → interleaved-thinking, 1M context 等按需追加
        const betas: string[] = [];
        if (request.thinking)
            betas.push('interleaved-thinking-2025-05-14');
        if (request.anthropicBetas)
            betas.push(...request.anthropicBetas.filter(b => !betas.includes(b)));

        const promptCacheTtlSeconds = request.anthropicCacheTtl === '1h' ? 3600 : 300;
        // 用原始事件流而不是 messages.stream(): 后者的 MessageStream 会自己拼接并解析工具参数,
        // 模型给出非法 JSON (参数里的正则、代码带了 \d、\( 这类转义) 时直接让整条流报错,
        // 这一轮输出全部作废、被客户端整轮重试。工具参数交给 conversationRuntime 解析和修正。
        const stream = betas.length > 0
            ? await this.client.beta.messages.create({ ...params, betas } as Anthropic.Beta.Messages.MessageCreateParamsStreaming, { signal })
            : await this.client.messages.create(params, { signal });
        const contentBlocks = new Map<number, { type: string; id?: string; name?: string; signature?: string }>();
        // 与 MessageStream 的合并方式一致: message_start 给出初始用量, message_delta 里的 usage 是累计值
        const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
        let messageStartedAt: number | undefined;
        let firstOutputAt: number | undefined;
        let promptCacheRefreshRecorded = false;
        let stopReason: string | null = null;

        for await (const event of stream) {
            switch (event.type) {
                case 'message_start': {
                    messageStartedAt = Date.now();
                    const startUsage = event.message.usage;
                    usage.input_tokens = startUsage.input_tokens;
                    usage.output_tokens = startUsage.output_tokens;
                    usage.cache_read_input_tokens = startUsage.cache_read_input_tokens ?? 0;
                    usage.cache_creation_input_tokens = startUsage.cache_creation_input_tokens ?? 0;
                    // 缓存读写在服务端开始输出前就已完成并重新计时, 此刻立即推送, 不等长思考或长输出结束
                    if (usage.cache_read_input_tokens || usage.cache_creation_input_tokens) {
                        recordPromptCacheRefresh(request.conversationId, request.model, promptCacheTtlSeconds, messageStartedAt);
                        promptCacheRefreshRecorded = true;
                    }
                    break;
                }
                case 'message_delta': {
                    stopReason = event.delta.stop_reason ?? stopReason;
                    usage.output_tokens = event.usage.output_tokens;
                    usage.input_tokens = event.usage.input_tokens ?? usage.input_tokens;
                    usage.cache_read_input_tokens = event.usage.cache_read_input_tokens ?? usage.cache_read_input_tokens;
                    usage.cache_creation_input_tokens = event.usage.cache_creation_input_tokens ?? usage.cache_creation_input_tokens;
                    break;
                }
                case 'content_block_start': {
                    // 内容不下发的 thinking 块没有 delta, 只能以块开始为首 token
                    firstOutputAt ??= Date.now();
                    const block = event.content_block;
                    if (block.type === 'tool_use') {
                        contentBlocks.set(event.index, { type: block.type, id: block.id, name: block.name });
                        yield { type: 'tool_use_start', id: block.id, name: block.name };
                    } else if (block.type === 'thinking') {
                        contentBlocks.set(event.index, { type: block.type, signature: '' });
                    } else {
                        contentBlocks.set(event.index, { type: block.type });
                    }
                    break;
                }
                case 'content_block_delta': {
                    const blockMeta = contentBlocks.get(event.index);
                    const delta = event.delta;
                    if (delta.type === 'text_delta') {
                        yield { type: 'text_delta', text: delta.text };
                    } else if (delta.type === 'thinking_delta') {
                        yield { type: 'thinking_delta', text: delta.thinking };
                    } else if ((delta as any).type === 'signature_delta' && blockMeta?.type === 'thinking') {
                        blockMeta.signature = (blockMeta.signature ?? '') + (delta as any).signature;
                    } else if (delta.type === 'input_json_delta') {
                        yield {
                            type: 'tool_use_delta',
                            id: blockMeta?.id ?? '',
                            input: delta.partial_json,
                        };
                    }
                    break;
                }
                case 'content_block_stop': {
                    const blockMeta = contentBlocks.get(event.index);
                    if (blockMeta?.type === 'thinking') {
                        yield { type: 'thinking_done', signature: blockMeta.signature };
                    } else if (blockMeta?.type === 'tool_use' && blockMeta.id) {
                        yield { type: 'tool_use_done', id: blockMeta.id };
                    }
                    contentBlocks.delete(event.index);
                    break;
                }
                default:
                    break;
            }
        }

        if (messageStartedAt === undefined) {
            throw new Error('Anthropic stream ended without a message_start event');
        }
        const cacheRead = usage.cache_read_input_tokens;
        const cacheWrite = usage.cache_creation_input_tokens;
        const totalInputTokens = usage.input_tokens + cacheRead + cacheWrite; // Normalize the three disjoint Anthropic input buckets.
        if (cacheRead || cacheWrite) {
            logger.info({
                model: request.model,
                cacheRead,
                cacheWrite,
                input: usage.input_tokens,
                totalInputTokens, // Preserve raw input alongside the normalized total.
            }, '[ANTHROPIC] prompt cache');
            // 部分兼容网关只在 message_delta 里给缓存用量, 只能在流结束后补记; 刷新点仍取 message_start 到达时刻
            if (!promptCacheRefreshRecorded)
                recordPromptCacheRefresh(request.conversationId, request.model, promptCacheTtlSeconds, messageStartedAt);
        }
        yield {
            type: 'done',
            stopReason: stopReason ?? 'end_turn',
            firstOutputAt,
            usage: {
                inputTokens: totalInputTokens, // Downstream consumers receive the complete prompt size.
                outputTokens: usage.output_tokens,
                cacheReadTokens: cacheRead || undefined,
                cacheWriteTokens: cacheWrite || undefined,
            },
        };
    }

    async webSearch(request: LLMWebSearchRequest, signal?: AbortSignal): Promise<LLMWebSearchResult> {
        // 与 Claude Code 自带 WebSearch 的子请求相同: 只带服务端搜索工具, 最多搜 8 次
        const message = await this.client.messages.stream({
            model: request.model,
            max_tokens: request.maxTokens ?? 8192,
            system: request.system,
            messages: [{ role: 'user', content: request.prompt }],
            tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 8 }],
            // 未指定档位时显式关闭: 端点背后的 Claude Code (magpie) 不关就按自己的默认档位思考
            thinking: request.thinkingLevel ? { type: 'adaptive' } : { type: 'disabled' },
            ...(request.thinkingLevel ? { output_config: { effort: mapThinkingLevelToAnthropicEffort(request.thinkingLevel) } } : {}),
        }, { signal }).finalMessage();
        const pages = new Map<string, LLMWebSearchResult['results'][number]>();
        const citedTexts = new Map<string, string[]>();
        const searchErrors: string[] = [];
        let summary = '';
        for (const block of message.content) {
            if (block.type === 'text') {
                summary += block.text;
                for (const citation of block.citations ?? []) {
                    if (citation.type === 'web_search_result_location')
                        citedTexts.set(citation.url, [...(citedTexts.get(citation.url) ?? []), citation.cited_text]);
                }
            } else if (block.type === 'web_search_tool_result') {
                if (!Array.isArray(block.content)) {
                    searchErrors.push(block.content.error_code);
                    continue;
                }
                for (const result of block.content) {
                    if (!pages.has(result.url))
                        pages.set(result.url, { title: result.title, url: result.url, chunk: '' });
                }
            }
        }
        if (pages.size === 0 && searchErrors.length > 0)
            throw new Error(`Anthropic web search failed: ${searchErrors.join(', ')}`);
        return {
            summary,
            results: [...pages.values()].map(page => ({ ...page, chunk: (citedTexts.get(page.url) ?? []).join('\n') })),
        };
    }
}
