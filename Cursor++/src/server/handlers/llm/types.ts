/**
 * LLM Provider 统一类型定义
 *
 * 各 provider (Anthropic/OpenAI/Gemini) 实现此接口，
 * Agent/Chat 协议翻译层只依赖这些类型，不直接依赖具体 SDK。
 */
import type { PrefixRelation, RequestPurpose } from '../agent/promptCacheContinuity'

/** 对话消息 */
export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | LLMContentBlock[]
  toolCallId?: string
  toolName?: string
  isError?: boolean
  /** Application metadata retained in local history, never sent to providers. */
  providerOptions?: Record<string, unknown>
}

/** 内容块 (用于 assistant 消息中混合 text + tool_use) */
export type LLMContentBlock
  = | { type: 'text', text: string }
    | { type: 'image', mimeType: string, data: string }
    | { type: 'thinking', text: string, signature?: string, sourceModel?: string, providerOptions?: Record<string, unknown> }
    | { type: 'tool_use', id: string, name: string, input: Record<string, unknown> }
    | { type: 'tool_result', toolUseId: string, toolName?: string, content: string, isError?: boolean }

export type LLMToolResultBlock = Extract<LLMContentBlock, { type: 'tool_result' }>

/** 工具定义 */
export interface LLMTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** Streaming delta 事件 */
export type LLMStreamEvent
  = | { type: 'thinking_delta', text: string }
    | { type: 'thinking_done', signature?: string }
    | { type: 'text_delta', text: string }
    | { type: 'tool_use_start', id: string, name: string }
    | { type: 'tool_use_delta', id: string, input: string }
    | { type: 'tool_use_done', id: string, arguments?: string }
    // firstOutputAt 是模型开始输出的时刻 (含内容不下发的思考); 缺省时由消费方取首个可见事件
    | { type: 'done', usage: LLMUsage, stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | string, firstOutputAt?: number }

/** Token 用量 */
export interface LLMUsage {
  inputTokens: number // Complete prompt tokens, including cache reads and writes.
  outputTokens: number
  cacheReadTokens?: number // Cached subset of inputTokens; do not add it again.
  cacheWriteTokens?: number // Newly cached subset of inputTokens; do not add it again.
}

/** 统一的 streaming 请求参数 */
export interface LLMStreamRequest {
  model: string
  messages: LLMMessage[]
  tools?: LLMTool[]
  maxTokens?: number
  thinking?: boolean
  /** 思考档位 — Anthropic 4.5-opus/4.6+ / OpenAI / Gemini 消费; 见 ProviderModel.thinkingLevel */
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  /** 精确思考预算 — 老 Claude 4.x (legacy budget_tokens) / Gemini 精确覆盖 */
  thinkingBudgetTokens?: number
  /** Explicit OpenAI cache partition key prepared by ProviderRuntime. */
  promptCacheKey?: string
  promptCacheOptions?: {
    mode: 'implicit'
    ttl: '30m'
  }
  requestPurpose?: RequestPurpose
  promptSchemaEpoch?: number
  historyPrefixRelation?: PrefixRelation
  promptSurfaceHash?: string
  /** OpenAI service_tier: "priority" 启用优先推理 */
  serviceTier?: 'priority' | 'default'
  /** Anthropic cache_control 断点 TTL；缺省为 API 默认 5m */
  anthropicCacheTtl?: '1h'
  /** 所属会话，用于按会话记录 prompt cache 过期时间；不发给 provider */
  conversationId?: string
  /** Anthropic beta headers — 如 context-1m, interleaved-thinking 等 */
  anthropicBetas?: string[]
}

/** 一次性的服务端搜索请求: 让模型用自家 API 的搜索工具搜一次 */
export interface LLMWebSearchRequest {
  model: string
  system: string
  prompt: string
  maxTokens?: number
  thinkingLevel?: LLMStreamRequest['thinkingLevel']
}

export interface LLMWebSearchResult {
  /** 模型根据搜索结果写的回答 */
  summary: string
  results: Array<{ title: string, url: string, chunk: string }>
}

/** Provider 接口 — 各 SDK 实现此接口 */
export interface LLMProvider {
  readonly name: string

  /**
   * 返回 async iterator of streaming events
   *
   * signal 单独传而不放进 request: prepareCompactionRequest 会展开上一轮的 request 作为模板,
   * 放进 request 会让压缩请求继承上一轮已 abort 的 signal。
   */
  stream: (request: LLMStreamRequest, signal?: AbortSignal) => AsyncIterable<LLMStreamEvent>

  /** 服务端网页搜索; API 本身没有搜索工具的 provider (Chat Completions) 不实现 */
  webSearch?: (request: LLMWebSearchRequest, signal?: AbortSignal) => Promise<LLMWebSearchResult>
}
