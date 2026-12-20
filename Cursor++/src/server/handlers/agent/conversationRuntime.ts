import { fromBinary } from '@bufbuild/protobuf'
import { UserMessageSchema, SimulatedMsgReason, type AgentServerMessage } from '../../gen/agent_v1_pb'
import type { LLMContentBlock, LLMMessage, LLMTool, LLMToolResultBlock } from '../llm/types'
import type { ParsedRunRequest } from './protocol'
import type { AgentSession } from './session'
import type { ToolCallInfo } from './tools'
import { clearDraftCheckpoint, persistConversationCheckpoint } from '../../database/checkpoints'
import { addRequestToTurnUsage, emptyTurnUsage, loadTurnUsages, recordTurnUsage } from '../../database/turnUsage'
import { logger } from '../../logger'
import { resolveProviderRuntime } from '../llm'
import { decodeBlob } from './blob'
import { cacheBlob, getCachedBlob, warmupBlobsAsync } from './blobStore'
import { emitFinalCheckpoint, emitRollingCheckpoint } from './checkpointManager'
import { ContextTokenTracker } from './tokenCounter'
import { estimateMessagesTokens, planCompaction } from './compactionStrategy'
import { extractPlainTextContent, flushMessageBlobs, hydrateHistoryEntries, isFirstRequestAfterLatestCompaction, readManagedHistoryScaffold, rebuildConversationHistory, sendAndCacheBlob } from './historyManager'
import { buildMessages, workspaceUris } from './protocol'
import { editToolCallStreamDelta, heartbeat, kvMessage, partialToolCall, summaryCompleted, summaryStarted, translateStream, userMessageAppended } from './stream'
import { runToolBatch } from './toolBatch'
import { buildModeReminder } from './protocol/prompts/modeReminders'
import { restoreBlobMessageToLLMMessage } from './transcript'
import { ActiveTurnTracker, createCurrentTurnUserMessageBlob, readTurnBaseline } from './turnTracker'
import { configureAgentToolSurface, readStoredAgentPromptSurface, resolveProviderToolsForConversation } from './agentProviderRequest'
import { addUsage, clampTokenDetails, emptyUsageTotals, estimateContextTokens, getAutoCompactThreshold, shouldTriggerCompaction } from './usage'
import { isAgentRunAbortedError, throwIfSessionCancelled } from './wait'
import { isSessionCancelled } from './session'
import { makeProviderError, makeToolError } from '../errors'
import { createRepairDiagnostics, hasRepairMutations, repairConversationHistory } from '../llm/transformMessages'
import type { PreparedProviderRequest } from '../llm/providerRuntime'
import { executeTextCompaction, type TextCompactionResult } from './compactionRuntime'
import { calculateLargePromptCacheWarmupDelayMs, PROMPT_SCHEMA_EPOCH, type RequestPurpose } from './promptCacheContinuity'

const LEADING_DASH_RE = /^-\s*/

const EDIT_TOOL_NAMES = new Set(['ApplyPatch', 'Edit', 'Write', 'EditNotebook'])

const EDIT_TARGET_FIELD: Record<string, string> = {
  ApplyPatch: 'patch',
  Write: 'contents',
  Edit: 'new_string',
  EditNotebook: 'new_string',
}

interface PromptTextDifference {
  firstChangedCharacter: number
  storedLength: number
  generatedLength: number
}

function describePromptTextDifference(
  storedMessage: LLMMessage,
  generatedMessage: LLMMessage,
): PromptTextDifference | undefined {
  const storedText = extractPlainTextContent(storedMessage)
  const generatedText = extractPlainTextContent(generatedMessage)
  if (storedText === generatedText)
    return undefined

  const sharedLength = Math.min(storedText.length, generatedText.length)
  let firstChangedCharacter = 0
  while (firstChangedCharacter < sharedLength
    && storedText[firstChangedCharacter] === generatedText[firstChangedCharacter]) {
    firstChangedCharacter++
  }

  return {
    firstChangedCharacter,
    storedLength: storedText.length,
    generatedLength: generatedText.length,
  }
}

type BreakdownCategory = { id: string, label: string, estimatedTokens: number }

function extractXmlSection(text: string, tag: string): string {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = text.match(new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}>`))
  return match?.[0] ?? ''
}

function splitSubagentDefinitionsFromDescription(description: string): { description: string, subagentDefinitions: string } {
  const marker = 'Available subagent_types and a quick description of what they do:'
  const start = description.indexOf(marker)
  if (start < 0)
    return { description, subagentDefinitions: '' }

  const availableModelsStart = description.indexOf('\n\nAvailable models:', start)
  const nextInstructionsStart = description.indexOf('\n\nWhen speaking to the USER', start)
  const endCandidates = [availableModelsStart, nextInstructionsStart].filter(index => index > start)
  const end = endCandidates.length > 0 ? Math.min(...endCandidates) : description.length
  const subagentDefinitions = description.slice(start, end).trim()
  const cleanedDescription = `${description.slice(0, start).trimEnd()}\n\n${description.slice(end).trimStart()}`.trim()
  return { description: cleanedDescription, subagentDefinitions }
}

function splitSubagentDefinitionsFromTools(tools: LLMTool[]): { sanitizedTools: LLMTool[], subagentDefinitionsText: string } {
  const subagentDefinitions: string[] = []
  const sanitizedTools = tools.map(tool => {
    if (tool.name !== 'Task' && tool.name !== 'Subagent' && !tool.description.includes('Available subagent_types'))
      return tool

    const split = splitSubagentDefinitionsFromDescription(tool.description)
    if (!split.subagentDefinitions)
      return tool

    subagentDefinitions.push(split.subagentDefinitions)
    return { ...tool, description: split.description }
  })

  return {
    sanitizedTools,
    subagentDefinitionsText: subagentDefinitions.join('\n\n'),
  }
}

/** 工具 schema 的计数文本 — 空集不产出 "[]",免得凭空多算 token */
function toolSchemaText(tools: LLMTool[]): string {
  return tools.length > 0 ? JSON.stringify(tools) : ''
}

/**
 * 拼接分类文本,丢掉空片段。
 *
 * 直接用 `${a}\n${b}` 在全空时会得到 "\n",countTokens 记 1 —— 而
 * toBreakdownCategories() 只输出 tokens > 0 的分类,于是 UI 上会凭空
 * 多出一行 "MCP: 1 token"。
 */
function joinSections(...parts: string[]): string {
  return parts.filter(p => p && p.trim() !== '').join('\n')
}

export function buildContextBreakdown(params: {
  systemContent: string
  preambleUserContent: string
  requestMessages: LLMMessage[]
  requestTools: LLMTool[]
  /**
   * MCP 工具名集合 — 用来把 MCP schema 从内置工具里分出来。
   *
   * tools 与 mcp 两个分类按**来源**划分,不按性质:
   *   tools — 内置工具 (含 GetDynamicTools/CallDynamicTool 这两个 meta 工具)
   *   mcp   — 一切 MCP 来的东西
   *
   * 必须这么分,否则 legacy 与 dynamic 两种模式口径会打架:
   * legacy 下 MCP 工具进扁平 requestTools,dynamic 下同一份 schema 走
   * GetDynamicTools 的结果进对话历史 —— 若按性质划分,切模式时数字会莫名跳动,
   * 也就没法回答"我装的 MCP 到底吃了多少 context"这个真正有决策价值的问题。
   */
  mcpToolNames: Set<string>
}): BreakdownCategory[] {
  const tracker = new ContextTokenTracker()

  const toolsText = extractXmlSection(params.systemContent, 'tools')
  // <dynamic_tools> 取代了旧的 <mcp_file_system> 段 (Cursor 3.15.6)。
  // 两个 tag 都抓: 旧段虽已不再生成,但历史会话的 system prompt 里可能还有,
  // 漏掉会让那部分 token 被错记进 system_prompt。
  const dynamicToolsText = extractXmlSection(params.systemContent, 'dynamic_tools')
  const mcpFileSystemText = extractXmlSection(params.systemContent, 'mcp_file_system')
  const systemPromptText = params.systemContent
    .replace(toolsText, '')
    .replace(dynamicToolsText, '')
    .replace(mcpFileSystemText, '')
  const { sanitizedTools, subagentDefinitionsText } = splitSubagentDefinitionsFromTools(params.requestTools)
  // legacy 模式下 MCP 工具混在扁平 requestTools 里,按名字挑出来归 mcp,
  // 与 dynamic 模式的 discovery 结果同一口径
  const builtinToolSchemas = sanitizedTools.filter(t => !params.mcpToolNames.has(t.name))
  const mcpToolSchemas = sanitizedTools.filter(t => params.mcpToolNames.has(t.name))
  tracker.addText('system_prompt', systemPromptText)
  tracker.addText('tools', joinSections(toolsText, toolSchemaText(builtinToolSchemas)))

  const rulesText = extractXmlSection(params.preambleUserContent, 'rules')
  const manuallyAttachedRulesText = extractXmlSection(params.preambleUserContent, 'cursor_rules_context')
  const cloudInstructionsText = extractXmlSection(params.preambleUserContent, 'cloud_instructions')
  const availableSkillsText = extractXmlSection(params.preambleUserContent, 'agent_skills')
  const attachedSkillsText = extractXmlSection(params.preambleUserContent, 'manually_attached_skills')
  const mcpInstructionsText = extractXmlSection(params.preambleUserContent, 'mcp_instructions')
  const attachedSubagentsText = extractXmlSection(params.preambleUserContent, 'attached_subagents')

  tracker.addText('rules', joinSections(rulesText, manuallyAttachedRulesText, cloudInstructionsText))
  tracker.addText('skills', joinSections(availableSkillsText, attachedSkillsText))
  // dynamic_tools 段 / mcp_instructions 段 / legacy 扁平表里的 MCP schema
  // (dynamic 模式下 discovery 结果的那部分在下面按 tool_result 归入同一分类)
  tracker.addText('mcp', joinSections(dynamicToolsText, mcpFileSystemText, mcpInstructionsText, toolSchemaText(mcpToolSchemas)))
  tracker.addText('subagents', joinSections(subagentDefinitionsText, attachedSubagentsText))

  const knownPreambleSections = [
    rulesText,
    manuallyAttachedRulesText,
    cloudInstructionsText,
    availableSkillsText,
    attachedSkillsText,
    mcpInstructionsText,
    attachedSubagentsText,
  ].filter(Boolean)
  let conversationText = params.preambleUserContent
  for (const section of knownPreambleSections)
    conversationText = conversationText.replace(section, '')

  // tool 消息在下面按工具名单独归类,这里排除以免重复计数
  // (OpenAI/Gemini 形态 content 是 string,会被 extractPlainTextContent 直接返回)
  const requestConversationText = params.requestMessages
    .filter(message => message.role !== 'tool')
    .map(message => extractPlainTextContent(message))
    .filter(text => text && text !== params.systemContent && text !== params.preambleUserContent)
    .join('\n')

  // ── 工具结果 ──
  //
  // extractPlainTextContent 只保留 text/thinking block,Anthropic 形态下
  // tool_result 是 content block,整块被过滤掉 —— 实测 6000 字符的结果
  // 计出来是 0。OpenAI 形态(role:'tool' + string content)则正常计入,
  // 两家口径不一致。这里统一按 block/字符串两种形态抽取。
  //
  // GetDynamicTools 的结果本质是 MCP 工具 schema(单个 40 工具的 namespace
  // 查询约 6k tokens),归到 mcp 分类才和 legacy 模式下"工具定义"的口径可比;
  // 留在 conversation 里会让人误以为是对话在膨胀。
  const toolResultTexts: string[] = []
  const mcpDiscoveryTexts: string[] = []
  const cursorDiscoveryTexts: string[] = []
  for (const message of params.requestMessages) {
    for (const { toolName, text } of extractToolResultTexts(message)) {
      if (!text)
        continue
      if (toolName === 'GetDynamicTools') {
        if (isCursorOnlyDynamicDiscovery(text))
          cursorDiscoveryTexts.push(text)
        else
          mcpDiscoveryTexts.push(text)
      }
      else
        toolResultTexts.push(text)
    }
  }

  tracker.addText('tools', joinSections(...cursorDiscoveryTexts))
  tracker.addText('mcp', joinSections(...mcpDiscoveryTexts))
  tracker.addText('conversation', joinSections(conversationText, requestConversationText, ...toolResultTexts))
  return tracker.toBreakdownCategories()
}

/**
 * 抽取消息里的工具结果文本,连同工具名。
 *
 * 两种 provider 形态:
 *   Anthropic — tool_result 作为 user 消息的 content block
 *   OpenAI/Gemini — role:'tool' 消息,content 直接是字符串
 */
function isCursorOnlyDynamicDiscovery(text: string): boolean {
  try {
    const result = JSON.parse(text) as Record<string, unknown>
    if (result.namespace === 'cursor')
      return true
    const namespaces = Array.isArray(result.namespaces) ? result.namespaces as Array<Record<string, unknown>> : []
    if (namespaces.length > 0)
      return namespaces.every(namespace => namespace.namespace === 'cursor')
    const matches = Array.isArray(result.matches) ? result.matches as Array<Record<string, unknown>> : []
    return matches.length > 0 && matches.every(match => match.namespace === 'cursor')
  }
  catch {
    return false
  }
}

function extractToolResultTexts(message: LLMMessage): Array<{ toolName: string, text: string }> {
  if (typeof message.content === 'string') {
    return message.role === 'tool'
      ? [{ toolName: message.toolName ?? '', text: message.content }]
      : []
  }
  return message.content
    .filter((block): block is LLMToolResultBlock => block.type === 'tool_result')
    .map(block => ({ toolName: block.toolName ?? '', text: block.content }))
}

export function detectEditPathFromToolInput(toolName: string, rawInput: string): string {
  const pathKey = toolName === 'EditNotebook' ? 'target_notebook' : 'path'
  const m = rawInput.match(new RegExp(`"${pathKey}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`))
  if (m?.[1]) return decodeJsonStringFragment(m[1])
  if (toolName === 'ApplyPatch') {
    const p = rawInput.match(/\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)(?:\\n|\n)/)
    if (p?.[1]) return p[1].trim()
  }
  return ''
}

export function normalizeDetectedEditPath(rawPath: string): string {
  return rawPath || ''
}

/**
 * 增量 JSON 值提取器 — flat scanner。
 *
 * 从 LLM 流式 tool_use 参数（JSON chunks）中提取:
 * 1. path（通过 regex 在累积文本上匹配）
 * 2. 目标字段值（通过状态机扫描 key/value string pairs）
 *
 * 不做完整 JSON parse。忽略 {/[/]/} 结构字符，只关注 "key":"value"。
 * 对嵌套结构（如旧 edits[] 内的 newText）也能自然工作。
 */
export class EditDeltaExtractor {
  private state: 'SCAN' | 'IN_KEY' | 'COLON' | 'IN_VAL' | 'SKIP_VAL' | 'DONE' = 'SCAN'
  private key = ''
  private esc = false
  private buf = ''
  private readonly target: string
  private pendingOutputCR = false
  detectedPath = ''

  constructor(private readonly toolName: string) {
    this.target = EDIT_TARGET_FIELD[toolName] ?? 'patch'
  }

  feed(delta: string): string | null {
    this.buf += delta
    if (!this.detectedPath) this.detectedPath = detectEditPathFromToolInput(this.toolName, this.buf)
    if (this.state === 'DONE') return null
    let out = ''
    for (let i = 0; i < delta.length; i++) {
      const c = delta[i]
      if (this.esc) { this.esc = false; if (this.state === 'IN_VAL') out += decodeEscape(c); else if (this.state === 'IN_KEY') this.key += c; continue }
      switch (this.state) {
        case 'SCAN': if (c === '"') { this.state = 'IN_KEY'; this.key = '' } break
        case 'IN_KEY': if (c === '\\') { this.esc = true } else if (c === '"') this.state = 'COLON'; else this.key += c; break
        case 'COLON': if (c === ':' || c === ' ' || c === '\t') break; if (c === '"') this.state = this.key === this.target ? 'IN_VAL' : 'SKIP_VAL'; else this.state = 'SCAN'; break
        case 'IN_VAL': if (c === '\\') { if (i + 1 < delta.length) { out += decodeEscape(delta[++i]) } else this.esc = true } else if (c === '"') this.state = 'DONE'; else out += c; break
        case 'SKIP_VAL': if (c === '\\') { if (i + 1 < delta.length) i++; else this.esc = true } else if (c === '"') this.state = 'SCAN'; break
      }
      if (this.state === 'DONE') break
    }
    const normalizedOut = this.normalizeOutputDelta(out, this.state === 'DONE')
    return normalizedOut || null
  }

  private normalizeOutputDelta(text: string, flushPendingCR: boolean): string {
    if (!text) {
      if (flushPendingCR && this.pendingOutputCR) {
        this.pendingOutputCR = false
        return '\n'
      }
      return ''
    }

    let value = text
    let prefix = ''
    if (this.pendingOutputCR) {
      this.pendingOutputCR = false
      if (value.startsWith('\n'))
        value = value.slice(1)
      prefix = '\n'
    }

    if (!flushPendingCR && value.endsWith('\r')) {
      this.pendingOutputCR = true
      value = value.slice(0, -1)
    }

    return prefix + value.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  }
}

function decodeJsonStringFragment(value: string): string {
  return value.replace(/\\(["\\/bfnrt]|u[0-9a-fA-F]{4})/g, (_match, esc: string) => {
    if (esc === 'b') return '\b'
    if (esc === 'f') return '\f'
    if (esc === 'n') return '\n'
    if (esc === 'r') return '\r'
    if (esc === 't') return '\t'
    if (esc.startsWith('u')) return String.fromCharCode(Number.parseInt(esc.slice(1), 16))
    return esc
  })
}

function decodeEscape(ch: string): string {
  switch (ch) {
    case 'n': return '\n'
    case 't': return '\t'
    case '\\': return '\\'
    case '"': return '"'
    case '/': return '/'
    case 'r': return '\r'
    default: return '\\' + ch
  }
}

type EditNewlineStats = {
  chars: number
  crlf: number
  lfOnly: number
  crOnly: number
  crcrlf: number
  mixed: boolean
  trailingNewline: boolean
  maxConsecutiveBlankLines: number
}

function editNewlineStats(text: string): EditNewlineStats {
  let crlf = 0
  let lfOnly = 0
  let crOnly = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\r') {
      if (text[i + 1] === '\n') {
        crlf++
        i++
      } else {
        crOnly++
      }
    } else if (ch === '\n') {
      lfOnly++
    }
  }

  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  let currentBlankRun = 0
  let maxConsecutiveBlankLines = 0
  for (const line of normalized.split('\n')) {
    if (line.trim().length === 0) {
      currentBlankRun++
      maxConsecutiveBlankLines = Math.max(maxConsecutiveBlankLines, currentBlankRun)
    } else {
      currentBlankRun = 0
    }
  }

  return {
    chars: text.length,
    crlf,
    lfOnly,
    crOnly,
    crcrlf: (text.match(/\r\r\n/g) ?? []).length,
    mixed: crlf > 0 && (lfOnly > 0 || crOnly > 0),
    trailingNewline: text.endsWith('\n') || text.endsWith('\r'),
    maxConsecutiveBlankLines,
  }
}

function editToolTargetStats(toolName: string, input: Record<string, unknown>): Record<string, EditNewlineStats> {
  const stats: Record<string, EditNewlineStats> = {}
  const add = (key: string) => {
    const value = input[key]
    if (typeof value === 'string') stats[key] = editNewlineStats(value)
  }
  if (toolName === 'Write') add('contents')
  else if (toolName === 'ApplyPatch') add('patch')
  else {
    add('old_string')
    add('new_string')
  }
  return stats
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function cacheAndBuildKvBlob(id: number, blob: { blobId: string; blobData: string; blobDataRaw?: Uint8Array }): AgentServerMessage {
  cacheBlob(blob.blobId, blob.blobData)
  return blob.blobDataRaw
    ? kvMessage(id, blob.blobId, blob.blobData, 'binary', blob.blobDataRaw)
    : kvMessage(id, blob.blobId, blob.blobData, 'native-json')
}

function recordAssistantBlocksIntoTurn(turn: ActiveTurnTracker | null, blocks: LLMContentBlock[]): Array<{ blobId: string, blobData: string }> {
  if (!turn)
    return []
  const emitted: Array<{ blobId: string, blobData: string }> = []
  for (const block of blocks) {
    if (block.type === 'thinking') {
      const blob = turn.addThinking(block.text)
      if (blob)
        emitted.push(blob)
      continue
    }
    if (block.type === 'text') {
      const blob = turn.addAssistantText(block.text)
      if (blob)
        emitted.push(blob)
    }
  }
  return emitted
}

function extractCompletedToolCall(frame: AgentServerMessage) {
  if (frame.message.case !== 'interactionUpdate')
    return undefined
  const msg = frame.message.value.message
  if (msg.case !== 'toolCallCompleted' || !msg.value.toolCall)
    return undefined
  // 客户端出错重试 (resumeFromCheckpoint) 按 checkpoint 重建气泡, 靠 step 里的 tool_call_id 对上本地气泡;
  // 缺省时它随机生成, 本地的 AskQuestion 对不上就被当成未完成的问卷保留, 每重试一次多出一份
  return { ...msg.value.toolCall, toolCallId: msg.value.callId }
}

type EditStreamDiagnostics = {
  deltaCount: number
  streamContent: string
}

const editExtractors = new Map<string, EditDeltaExtractor>()
const editPathSent = new Set<string>()
const editStreamDiagnostics = new Map<string, EditStreamDiagnostics>()

// Auto-summarize 阈值: 不再用百分比，改为绝对 buffer 模式 (对齐 Claude Code):
//   threshold = (contextTokenLimit - 20K outputReserve) - 13K buffer
// 效果: 200K 模型 ~83.5% 触发, 1M 模型 ~96.7% 触发

function flushPendingAssistantPrefix(params: {
  roundAssistantBlocks: LLMContentBlock[]
  currentThinking: string
  currentText: string
}): {
  currentThinking: string
  currentText: string
} {
  const { roundAssistantBlocks } = params
  let { currentThinking, currentText } = params

  if (currentThinking) {
    roundAssistantBlocks.push({ type: 'thinking', text: currentThinking })
    currentThinking = ''
  }

  if (currentText) {
    roundAssistantBlocks.push({ type: 'text', text: currentText })
    currentText = ''
  }

  return { currentThinking, currentText }
}

/**
 * 在 Agent Run 流内执行 inline auto-summarize。
 *
 * 对应客户端分析中的链路①：服务端在 BiDi 流中自主决定 summarize，
 * 客户端通过 summaryStarted/summaryCompleted 消息被动响应。
 *
 * 流程：
 * 1. yield summaryStarted — 通知客户端开始 summarize
 * 2. 根据当前 allBlobIds 规划 compaction（planCompaction）
 * 3. 调用 LLM 生成摘要文本
 * 4. 生成 compaction artifacts（summary blob + archive）
 * 5. 通过 kv 消息发送新 blob 到客户端
 * 6. yield checkpoint — 回写 compacted ConversationState
 * 7. yield summaryCompleted — 通知客户端 summarize 完成
 * 8. 返回 compacted 状态供后续 round 继续使用
 */
async function* performInlineAutoSummarize(params: {
  parsed: ParsedRunRequest
  allBlobIds: string[]
  summaryArchiveIds: string[]
  turnBlobIds: string[]
  usedTokensEstimate: number
  contextTokenLimit: number
  messages: LLMMessage[]
  route: ReturnType<typeof resolveProviderRuntime>
  conversationTemplate: PreparedProviderRequest
  readPaths: string[]
  clientSupportsDynamicProfile: boolean
  allocateBlobId: () => number
  session: AgentSession | null
}): AsyncGenerator<AgentServerMessage, TextCompactionResult | null> {
  const historyEntries = hydrateHistoryEntries(params.allBlobIds)
  if (historyEntries.length !== params.allBlobIds.length)
    throw new Error('compaction_history_invalid: history contains missing or invalid roots')

  const compactionPlan = planCompaction(historyEntries)
  if (compactionPlan.summarizeEntries.length === 0) {
    logger.info({ conversationId: params.parsed.conversationId }, '[AGENT] auto-summarize: nothing to compact')
    return null
  }

  logger.info({
    conversationId: params.parsed.conversationId,
    totalEntries: historyEntries.length,
    summarizeCount: compactionPlan.summarizeEntries.length,
    keepTailCount: compactionPlan.keepTail.length,
    leadingCount: compactionPlan.leading.length,
    usedTokensEstimate: params.usedTokensEstimate,
    contextTokenLimit: params.contextTokenLimit,
  }, '[AGENT] auto-summarize: starting prefix-preserving compaction')

  yield summaryStarted()
  const result = yield* executeTextCompaction({
    parsed: params.parsed,
    providerRuntime: params.route,
    conversationTemplate: params.conversationTemplate,
    compactionPlan,
    previousSummaryArchiveIds: params.summaryArchiveIds,
    turnBlobIds: params.turnBlobIds,
    currentUsedTokens: params.usedTokensEstimate,
    contextTokenLimit: params.contextTokenLimit,
    readPaths: params.readPaths,
    clientSupportsDynamicProfile: params.clientSupportsDynamicProfile,
    allocateBlobId: params.allocateBlobId,
    session: params.session,
  })
  yield summaryCompleted(result ? 'Chat context summarized.' : 'Compaction skipped because it produced no token reduction.')
  return result
}

export async function* handleConversationRun(
  parsed: ParsedRunRequest,
  session: AgentSession | null,
): AsyncIterable<AgentServerMessage> {
  // 客户端把 stepCompleted 的时长当作整轮已工作时长, 每轮都从这里累计
  const runStartedAt = Date.now()
  const route = resolveProviderRuntime(parsed.modelId)
  const requestedContextTokenLimit = parsed.contextTokenLimit
  if (parsed.contextTokenLimit === undefined) {
    parsed.contextTokenLimit = route.contextTokenLimit
  }
  const contextTokenLimit = parsed.contextTokenLimit ?? route.contextTokenLimit
  logger.debug({
    conversationId: parsed.conversationId,
    modelId: parsed.modelId,
    routeContextTokenLimit: route.contextTokenLimit,
    requestedContextTokenLimit,
    effectiveContextTokenLimit: contextTokenLimit,
    source: requestedContextTokenLimit !== undefined ? 'requestedModel.parameters.context' : 'route.contextTokenLimit',
  }, '[AGENT] context token limit resolved')

  const storedHistoryEntries = parsed.historyBlobIds.length > 0
    ? hydrateHistoryEntries(parsed.historyBlobIds)
    : []
  const storedPromptSurface = storedHistoryEntries.length > 0
    ? readStoredAgentPromptSurface(storedHistoryEntries)
    : undefined
  const managedStoredScaffold = readManagedHistoryScaffold(storedHistoryEntries)
  const managedStoredPromptSurface = managedStoredScaffold
    && storedPromptSurface?.promptSchemaEpoch === PROMPT_SCHEMA_EPOCH
    ? storedPromptSurface
    : undefined
  const restorableStoredPromptSurface = managedStoredPromptSurface
    ?? (storedPromptSurface?.providerSurfaceEpoch === PROMPT_SCHEMA_EPOCH
      ? storedPromptSurface
      : undefined)
  if (restorableStoredPromptSurface?.supportsMcpAuth !== undefined)
    parsed.supportsMcpAuth = restorableStoredPromptSurface.supportsMcpAuth
  const {
    disabledTools: disabledToolsForRun,
    runtimeBuiltinTools,
    llmVisibleMcpTools,
    clientSupportsDynamicProfile,
  } = configureAgentToolSurface(parsed, route, {
    cursorDynamicToolNames: restorableStoredPromptSurface?.cursorDynamicToolNames,
    clientSupportsDynamicProfile: restorableStoredPromptSurface?.clientSupportsDynamicProfile,
  })
  const currentProviderTools = route.listRuntimeTools(
    llmVisibleMcpTools,
    parsed.mode,
    parsed.isSubagent,
    disabledToolsForRun.size > 0 ? disabledToolsForRun : undefined,
    runtimeBuiltinTools,
  )
  const providerToolsForConversation = resolveProviderToolsForConversation(
    restorableStoredPromptSurface?.providerTools,
    currentProviderTools,
  )

  const [generatedSystemMessage, generatedPreambleUserMessage, currentUserMessage] = buildMessages(parsed, route.promptProfile)
  if (storedHistoryEntries.length === 0) {
    const cursorOptions = generatedSystemMessage.providerOptions?.cursor
    if (cursorOptions && typeof cursorOptions === 'object' && !Array.isArray(cursorOptions)) {
      const mutableCursorOptions = cursorOptions as Record<string, unknown>
      mutableCursorOptions.cursorDynamicProfileEnabled = clientSupportsDynamicProfile
      mutableCursorOptions.providerTools = structuredClone(providerToolsForConversation)
      mutableCursorOptions.providerSurfaceEpoch = PROMPT_SCHEMA_EPOCH
    }
  }
  if (!storedPromptSurface?.providerTools) {
    const cursorOptions = currentUserMessage.providerOptions?.cursor
    if (cursorOptions && typeof cursorOptions === 'object' && !Array.isArray(cursorOptions)) {
      const mutableCursorOptions = cursorOptions as Record<string, unknown>
      mutableCursorOptions.cursorDynamicToolNames = parsed.cursorDynamicTools.map(tool => tool.tool)
      mutableCursorOptions.cursorDynamicProfileEnabled = clientSupportsDynamicProfile
      mutableCursorOptions.providerTools = structuredClone(providerToolsForConversation)
      mutableCursorOptions.providerSurfaceEpoch = PROMPT_SCHEMA_EPOCH
      if (parsed.supportsMcpAuth !== undefined)
        mutableCursorOptions.promptSupportsMcpAuth = parsed.supportsMcpAuth
    }
  }
  const systemMessage = managedStoredScaffold?.systemMessage ?? generatedSystemMessage
  const preambleUserMessage = managedStoredScaffold?.configurationMessage ?? generatedPreambleUserMessage
  const systemContent = typeof systemMessage.content === 'string' ? systemMessage.content : ''
  const preambleUserContent = typeof preambleUserMessage.content === 'string' ? preambleUserMessage.content : ''
  if (managedStoredScaffold) {
    logger.info({
      conversationId: parsed.conversationId,
      systemDifference: managedStoredScaffold.systemMessage
        ? describePromptTextDifference(
            managedStoredScaffold.systemMessage,
            generatedSystemMessage,
          )
        : undefined,
      configurationDifference: managedStoredScaffold.configurationMessage
        ? describePromptTextDifference(
            managedStoredScaffold.configurationMessage,
            generatedPreambleUserMessage,
          )
        : undefined,
    }, '[PROMPT_SURFACE] reused immutable managed history scaffold')
  }
  // currentUserMessage.content 可能是 string 或 LLMContentBlock[]（当含图片时）
  const currentUserContentRaw = currentUserMessage.content
  const currentUserText = typeof currentUserContentRaw === 'string'
    ? currentUserContentRaw
    : currentUserContentRaw
        .filter((b): b is Extract<LLMContentBlock, { type: 'text' }> => b.type === 'text')
        .map(b => b.text)
        .join('')
  const currentUserImageCount = typeof currentUserContentRaw === 'string'
    ? 0
    : currentUserContentRaw.filter(b => b.type === 'image').length

  logger.info({
    promptProvider: route.promptProfile.provider,
    promptVariant: route.promptProfile.variant,
    promptStyle: route.promptProfile.systemPromptStyle,
    systemPromptSource: managedStoredScaffold?.systemMessage ? 'stored-history' : 'current-request',
    configurationPromptSource: managedStoredScaffold?.configurationMessage ? 'stored-history' : 'current-request',
    observedSystemPromptHashes: route.promptProfile.observedSystemPromptHashes,
    promptVocabulary: route.promptProfile.promptVocabulary,
    systemPromptLength: systemContent.length,
    preambleUserMessageLength: preambleUserContent.length,
    currentUserMessageLength: currentUserText.length,
    currentUserImageCount,
    hasRulesSection: preambleUserContent.includes('<rules>'),
    hasAgentSkillsSection: preambleUserContent.includes('<agent_skills>'),
    hasAgentTranscriptsSection: preambleUserContent.includes('<agent_transcripts>'),
    hasUserQuerySection: currentUserText.includes('<user_query>'),
    hasMcpSection: systemContent.includes('<mcp_file_system>'),
    hasLinterSection: systemContent.includes('<linter_errors>'),
    hasTerminalSection: systemContent.includes('<terminal_files_information>'),
  }, '[AGENT] built prompt')

  // 后台 job 注册表需要 env.terminalsFolder 构造后台 shell 的终端文件路径
  // ({terminalsFolder}/{shellId}.txt)。在 run 起始把它挂到 session,供 AwaitShell 分流时取用。
  if (session && parsed.env.terminalsFolder)
    session.terminalsFolder = parsed.env.terminalsFolder

  const readContext = {
    cursorRules: parsed.cursorRules,
    agentSkills: parsed.agentSkills,
    workspacePaths: parsed.env.workspacePaths ?? [],
    readPaths: new Set(parsed.readPaths),
  }

  let breakdownCategories: BreakdownCategory[] | undefined

  let blobCounter = 0
  let interactionIdCounter = 1
  let blobIds: string[] = []
  let turnBlobIds = [...parsed.historyTurnBlobIds]
  let messages: LLMMessage[] = []
  let currentSummaryArchiveIds = [...parsed.historySummaryArchiveIds]
  // 连续失败熔断 (对齐 Claude Code MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES=3)
  // 不再用 autoSummarizePerformed 一次性限制——每轮都可重复触发,直至连续失败 3 次停止
  let autoCompactConsecutiveFailures = 0
  const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3
  const syntheticUserMessageId = parsed.isBackgroundTaskCompletion
    ? `background-completion-${Date.now()}`
    : parsed.rawUserMessage?.messageId && typeof parsed.rawUserMessage.messageId === 'string'
      ? parsed.rawUserMessage.messageId
      : `turn-${Date.now()}`
  let activeTurn: ActiveTurnTracker | null = null
  let resumeMessageId: string | undefined
  let resumeUserText: string | undefined

  const sendSystemScaffoldBlob = function* (
    data: { role: string, content: unknown, toolCallId?: string, toolName?: string, isError?: boolean, providerOptions?: Record<string, unknown> },
  ): Generator<AgentServerMessage, void, void> {
    yield* sendAndCacheBlob(kvMessage, 0, data, blobIds)
  }

  const sendOrderedBlob = function* (
    data: { role: string, content: unknown, toolCallId?: string, toolName?: string, isError?: boolean, providerOptions?: Record<string, unknown> },
  ): Generator<AgentServerMessage, void, void> {
    yield* sendAndCacheBlob(kvMessage, ++blobCounter, data, blobIds)
  }

  yield heartbeat()

  if (parsed.isBackgroundTaskCompletion) {
    const completion = parsed.backgroundTaskCompletions[0]
    logger.info({
      conversationId: parsed.conversationId,
      completionCount: parsed.backgroundTaskCompletions.length,
      completions: parsed.backgroundTaskCompletions.map(c => ({
        taskId: c.taskId,
        kind: c.kind,
        status: c.status,
        title: c.title,
        hasDetail: !!c.detail,
        detailLen: c.detail?.length ?? 0,
        hasOutputPath: !!c.outputPath,
        hasThreadId: !!c.threadId,
      })),
      simulatedUserTextLen: parsed.userText.length,
    }, '[AGENT] background task completion: appending simulated user message')
    yield userMessageAppended({
      text: parsed.userText,
      messageId: syntheticUserMessageId,
      mode: parsed.mode,
      simulatedMsgReason: SimulatedMsgReason.BACKGROUND_TASK_COMPLETION,
      simulatedMessageMetadata: completion
        ? {
            ...(completion.title ? { title: completion.title } : {}),
            ...(completion.taskId ? { taskId: completion.taskId } : {}),
          }
        : undefined,
    })
  }

  if (parsed.isResume) {
    if (turnBlobIds.length > 0) {
      const resumed = ActiveTurnTracker.fromTurnBlobId(turnBlobIds[turnBlobIds.length - 1]!)
      if (resumed) {
        if (parsed.historyBlobIds.length === 0)
          throw new Error('resume_history_missing: turn exists without its message history')
        const baseline = readTurnBaseline(turnBlobIds[turnBlobIds.length - 1]!)!
        await warmupBlobsAsync([baseline.userMessageBlobId, ...baseline.stepBlobIds])
        const userBlob = getCachedBlob(baseline.userMessageBlobId)
        if (!userBlob || baseline.stepBlobIds.some(blobId => !getCachedBlob(blobId)))
          throw new Error('resume_turn_missing: turn references unavailable blobs')
        const originalUser = fromBinary(UserMessageSchema, Buffer.from(userBlob, 'base64'))
        if (!originalUser.messageId || (baseline.requestId && baseline.requestId !== originalUser.messageId))
          throw new Error('resume_turn_mismatch: invalid original user identity')
        resumeMessageId = originalUser.messageId
        resumeUserText = originalUser.text
        resumed.setDynamicToolCount(parsed.dynamicToolCount)
        activeTurn = resumed
        turnBlobIds = turnBlobIds.slice(0, -1)
      }
      else {
        throw new Error('resume_turn_invalid: cannot decode the referenced turn')
      }
    }
  }
  const rebuiltHistory = yield* rebuildConversationHistory({
    historyBlobIds: parsed.historyBlobIds,
    prependUserMessages: parsed.prependUserMessages,
    systemMessage,
    preambleUserMessage,
    currentUserMessage,
    isResume: parsed.isResume,
    resumeMessageId,
    resumeUserText,
    sendSystemScaffoldBlob,
    sendOrderedBlob,
  })
  messages = rebuiltHistory.messages
  blobIds = rebuiltHistory.rootBlobIds.slice(parsed.historyBlobIds.length)
  let currentHistoryPrefixRelation = rebuiltHistory.prefixRelation
  let nextRequestPurpose: RequestPurpose = isFirstRequestAfterLatestCompaction(storedHistoryEntries)
    ? 'post-compaction'
    : 'conversation'
  let latestPreparedRequest: PreparedProviderRequest | undefined

  if (rebuiltHistory.currentUserAppended) {
    const { blob, messageId } = createCurrentTurnUserMessageBlob({ parsed, fallbackMessageId: syntheticUserMessageId })
    activeTurn = new ActiveTurnTracker(blob.blobId, [], messageId, parsed.dynamicToolCount)
    yield cacheAndBuildKvBlob(++blobCounter, blob)
  }
  let nextBlobbedMessageIndex = messages.length

  const userPreview = parsed.isExecutePlan && parsed.executePlanContent
    ? `[ExecutePlan] ${parsed.executePlanContent.match(/^---\s*\nname:\s*(.+)/m)?.[1]?.trim() ?? parsed.executePlanFileUri ?? 'plan'}`
    : parsed.userText.length > 80 ? `${parsed.userText.slice(0, 80)}...` : parsed.userText
  logger.info(`[AGENT] → [${route.providerName}/${route.model}] "${userPreview}" (${messages.length} msgs)`)

  const usageTotals = emptyUsageTotals()
  const runTurnId = activeTurn?.requestId ?? syntheticUserMessageId
  let usageTurnId = runTurnId
  // 客户端为后台完成消息另建 UUID 气泡, 服务端的 ID 匹配不上, 所以归到之前最近的真实用户轮次
  for (let turnIndex = parsed.historyTurnBlobIds.length - 1; usageTurnId.startsWith('background-completion-') && turnIndex >= 0; turnIndex--) {
    const historyTurnBlobId = parsed.historyTurnBlobIds[turnIndex]!
    await warmupBlobsAsync([historyTurnBlobId])
    usageTurnId = readTurnBaseline(historyTurnBlobId)?.requestId ?? usageTurnId
  }
  // 仅续接同一轮 (resume / 后台完成) 时叠加已有用量, 重发消息从 0 计
  const recordedTurnUsage = parsed.isResume || usageTurnId !== runTurnId
    ? (await loadTurnUsages([usageTurnId]).catch((error) => {
        logger.warn({ error: (error as Error).message }, '[USAGE] failed to load turn usage')
        return []
      }))[0]
    : undefined
  const turnUsage = recordedTurnUsage ?? emptyTurnUsage(usageTurnId)
  let usedTokensEstimate = Math.max(
    parsed.historyTokenDetails?.usedTokens ?? 0,
    estimateMessagesTokens(messages),
  )
  let nextProviderRoundEarliestStart = 0
  let lastAssistantContent: LLMContentBlock[] | undefined
  let stepCounter = 0
  // cancelAction 到达时连接仍在: 被中断的轮次必须走循环后的统一提交, 否则客户端退回本轮之前的历史,
  // 上游 (如 magpie 常驻的 Claude Code) 已发出的 tool_use 永远等不到结果, 下一轮只能新开进程重放整段对话。
  // 传输层已断开时没有接收方, 照旧直接结束
  const canCommitCancelledTurn = (): boolean => !!session && isSessionCancelled(session) && !session.closed

  for (let round = 0; ; round++) {
    // 轮次边界的中断检查 —— 上一轮工具刚跑完时客户端可能已经中断,
    // 此处拦下可避免白发一次 LLM 请求
    if (session && isSessionCancelled(session)) {
      logger.info({
        conversationId: parsed.conversationId,
        round,
        reason: session.cancelledReason,
      }, '[CANCEL] run cancelled at round boundary')
      if (!canCommitCancelledTurn())
        return
      break
    }

    if (nextProviderRoundEarliestStart > Date.now()) {
      logger.info({
        conversationId: parsed.conversationId,
        round,
        delayMs: nextProviderRoundEarliestStart - Date.now(),
      }, '[PROMPT_CACHE] delaying immediate tool continuation until large cold cache can become readable')
      while (nextProviderRoundEarliestStart > Date.now()) {
        const remainingDelayMs = nextProviderRoundEarliestStart - Date.now()
        await new Promise(resolve => setTimeout(resolve, Math.min(1000, remainingDelayMs)))
        if (session && isSessionCancelled(session)) {
          logger.info({
            conversationId: parsed.conversationId,
            round,
            reason: session.cancelledReason,
          }, '[CANCEL] run cancelled during prompt-cache warmup delay')
          return
        }
        yield heartbeat()
      }
      nextProviderRoundEarliestStart = 0
    }

    const pendingToolCalls: ToolCallInfo[] = []
    const inflightToolCalls = new Map<string, { name: string, input: string }>()
    const roundAssistantBlocks: LLMContentBlock[] = []
    let currentThinking = ''
    let currentText = ''
    const roundUpstreamAbortController = new AbortController()

    try {
      // dynamic namespace 模式 (Cursor 3.15.6): MCP 工具**不进** LLM 可见工具表,
      // 改由 GetDynamicTools 按需发现。parsed.mcpTools 仍保持全量 —— 它是**路由表**,
      // CallDynamicTool 要靠它把 namespace + toolName 映射成 McpArgs。
      //
      // 这两张表此前是同一张,legacy 模式下恰好重合所以没暴露问题;meta 模式下
      // 客户端只发 slim 名单(仅 toolName,无 inputSchema),摊平下发等于给 LLM
      // 一堆没有参数说明的工具。见 analysis/mcp-dynamic-tools.md。
      const preparedRequest = route.prepareStreamRequest({
        messages,
        conversationId: parsed.conversationId,
        requestPurpose: nextRequestPurpose,
        historyPrefixRelation: currentHistoryPrefixRelation,
        extraTools: llmVisibleMcpTools,
        mode: parsed.mode,
        thinkingOverride: {
          thinking: parsed.clientThinking,
          level: parsed.clientThinkingLevel,
          budget: parsed.clientThinkingBudget,
        },
        isSubagent: parsed.isSubagent,
        fastOverride: parsed.clientFast,
        promptCacheTtl: parsed.clientPromptCacheTtl,
        disabledTools: disabledToolsForRun.size > 0 ? disabledToolsForRun : undefined,
        contextTokenLimitOverride: contextTokenLimit,
        builtinToolsOverride: runtimeBuiltinTools,
        providerToolsOverride: providerToolsForConversation,
      })
      latestPreparedRequest = preparedRequest
      nextRequestPurpose = 'conversation'
      currentHistoryPrefixRelation = 'append-only'

      if (!breakdownCategories) {
        breakdownCategories = buildContextBreakdown({
          systemContent,
          preambleUserContent,
          requestMessages: preparedRequest.request.messages,
          requestTools: preparedRequest.request.tools ?? [],
          // 路由表(全量)而非 LLM 可见表 —— legacy 模式下要靠它把扁平
          // requestTools 里的 MCP 工具认出来
          mcpToolNames: new Set(parsed.mcpTools.map(t => t.name)),
        })
      }

      logger.info({
        round,
        codec: route.conversationCodec.name,
        semanticTurns: preparedRequest.conversation.semanticTurns.map(turn => turn.kind),
        toolCatalogProvider: route.toolCatalog.provider,
        toolCatalogVariant: route.toolCatalog.variant,
        builtinsCount: route.toolCatalog.listBuiltins().length,
        runtimeToolsCount: preparedRequest.request.tools?.length ?? 0,
        // 路由表规模 vs 实际下发给 LLM 的规模 — meta 模式下后者恒为 0
        mcpToolsCount: parsed.mcpTools.length,
        mcpToolNames: parsed.mcpTools.map(t => t.name),
        mcpMetaToolEnabled: parsed.mcpMetaTool?.enabled === true,
        llmVisibleMcpToolsCount: llmVisibleMcpTools.length,
      }, '[AGENT] prepared provider conversation')

      const requestStartedAt = Date.now()
      let firstContentAt: number | undefined
      const llmStream = route.streamPreparedRequest(preparedRequest, roundUpstreamAbortController.signal)

      const translatedFrames = translateStream(llmStream, String(++stepCounter), (event) => {
        if (event.type !== 'done')
          firstContentAt ??= Date.now()
        switch (event.type) {
          case 'thinking_delta':
            currentThinking += event.text
            break
          case 'thinking_done':
            // 即使 currentThinking 为空也要保存 — DeepSeek 要求空 reasoning_content 原样回传
            roundAssistantBlocks.push({ type: 'thinking', text: currentThinking, signature: event.signature, sourceModel: `${route.promptProfile.provider}:${route.model}` })
            currentThinking = ''
            break
          case 'text_delta':
            currentText += event.text
            break
          case 'tool_use_start': {
            ({ currentThinking, currentText } = flushPendingAssistantPrefix({
              roundAssistantBlocks,
              currentThinking,
              currentText,
            }))
            inflightToolCalls.set(event.id, { name: event.name, input: '' })
            if (EDIT_TOOL_NAMES.has(event.name)) {
              editExtractors.set(event.id, new EditDeltaExtractor(event.name))
              editStreamDiagnostics.set(event.id, { deltaCount: 0, streamContent: '' })
              logger.debug({ callId: event.id, tool: event.name }, '[EDIT_T] 1.tool_use_start → extractor created')
            }
            break
          }
          case 'tool_use_delta': {
            const current = inflightToolCalls.get(event.id) ?? { name: '', input: '' }
            const accumulatedInput = current.input + event.input
            inflightToolCalls.set(event.id, { ...current, input: accumulatedInput })
            const extractor = editExtractors.get(event.id)
            if (extractor) {
              const content = extractor.feed(event.input)
              const mcid = `${parsed.conversationId}-${round}-${event.id.slice(-4)}`
              const frames: AgentServerMessage[] = []
              if (extractor.detectedPath && !editPathSent.has(event.id)) {
                editPathSent.add(event.id)
                const normalizedPath = normalizeDetectedEditPath(extractor.detectedPath)
                frames.push(partialToolCall(event.id, 'editToolCall', mcid, { path: normalizedPath }))
                logger.debug({ callId: event.id, path: normalizedPath, rawPath: extractor.detectedPath, mcid }, '[EDIT_T] 2.partialToolCall{path}')
                const streamDiag = editStreamDiagnostics.get(event.id)
                logger.debug({
                  callId: event.id,
                  tool: current.name,
                  path: normalizedPath,
                  rawPath: extractor.detectedPath,
                  streamedBeforePath: streamDiag ? {
                    deltaCount: streamDiag.deltaCount,
                    streamContent: editNewlineStats(streamDiag.streamContent),
                  } : undefined,
                  currentDelta: editNewlineStats(event.input),
                  accumulatedInput: editNewlineStats(accumulatedInput),
                  mcid,
                }, '[EDIT_NL] edit path detected during stream')
              }
              if (content) {
                const streamDiag = editStreamDiagnostics.get(event.id)
                if (streamDiag) {
                  streamDiag.deltaCount++
                  streamDiag.streamContent += content
                }
                frames.push(editToolCallStreamDelta(event.id, content, mcid))
                logger.debug({ callId: event.id, contentLen: content.length, hasPath: editPathSent.has(event.id), mcid }, '[EDIT_T] 3.editToolCallDelta')
              }
              if (frames.length > 0) return frames.length === 1 ? frames[0] : frames
            }
            break
          }
          case 'tool_use_done': {
            editExtractors.delete(event.id)
            const pathWasSent = editPathSent.has(event.id)
            const streamDiag = editStreamDiagnostics.get(event.id)
            const current = inflightToolCalls.get(event.id)
            if (current) {
              // 权威参数: done 事件携带的完整 arguments > delta 累积
              const rawArgs = event.arguments ?? current.input ?? ''
              let input: Record<string, unknown> = {}
              try { input = JSON.parse(rawArgs) }
              catch {
                // 模型常把正则、代码里的反斜杠原样写进 JSON 字符串 (如 \d、\( ), 这类非法转义按原意补成 \\ 再解析一次;
                // 仍然解析不了的保持原样, 以空参数交给工具
                try {
                  input = JSON.parse(rawArgs.replace(/\\(?:["\\/bfnrt]|u[\dA-Fa-f]{4})|\\/g, escapeSequence => escapeSequence.length > 1 ? escapeSequence : '\\\\'))
                  logger.warn({ callId: event.id, tool: current.name }, '[AGENT] repaired invalid escapes in tool arguments')
                }
                catch {}
              }
              if (EDIT_TOOL_NAMES.has(current.name)) {
                logger.debug({
                  callId: event.id,
                  tool: current.name,
                  pathWasSentDuringStream: pathWasSent,
                  rawArgs: editNewlineStats(rawArgs),
                  targetFields: editToolTargetStats(current.name, input),
                  streamedContent: streamDiag ? {
                    deltaCount: streamDiag.deltaCount,
                    stats: editNewlineStats(streamDiag.streamContent),
                    suspicious: {
                      hasCrCrLf: /\r\r\n/.test(streamDiag.streamContent),
                      mixedLineEndings: editNewlineStats(streamDiag.streamContent).mixed,
                      hasLargeBlankRun: editNewlineStats(streamDiag.streamContent).maxConsecutiveBlankLines >= 3,
                    },
                  } : undefined,
                }, '[EDIT_NL] final edit tool arguments newline diagnostics')
              }
              pendingToolCalls.push({ callId: event.id, name: current.name, input })
              roundAssistantBlocks.push({ type: 'tool_use', id: event.id, name: current.name, input })
              inflightToolCalls.delete(event.id)
              editPathSent.delete(event.id)
              editStreamDiagnostics.delete(event.id)
            }
            else {
              editPathSent.delete(event.id)
              editStreamDiagnostics.delete(event.id)
            }
            break
          }
          case 'done':
            ({ currentThinking, currentText } = flushPendingAssistantPrefix({
              roundAssistantBlocks,
              currentThinking,
              currentText,
            }))
            Object.assign(usageTotals, addUsage(usageTotals, event.usage))
            // 每次请求结束即写, 被中断的轮次也保留已完成部分
            addRequestToTurnUsage(turnUsage, event.usage, requestStartedAt, event.firstOutputAt ?? firstContentAt)
            recordTurnUsage(turnUsage).catch(error => logger.warn({ error: (error as Error).message }, '[USAGE] failed to record turn usage'))
            // 上下文占用以最新一轮的真实用量为准: 中转网关重试时可能把多次请求的用量累加后返回,
            // 取 max 会让这种虚高值连同客户端回传的 tokenDetails 一直保留; provider 没返回输入用量时才沿用已有估算
            usedTokensEstimate = event.usage.inputTokens > 0
              ? estimateContextTokens(event.usage)
              : Math.max(usedTokensEstimate, estimateContextTokens(event.usage))
            if (route.providerName === 'openai-responses') {
              const warmupDelayMs = calculateLargePromptCacheWarmupDelayMs(
                event.usage.inputTokens,
                event.usage.cacheReadTokens ?? 0,
              )
              if (warmupDelayMs > 0)
                nextProviderRoundEarliestStart = Date.now() + warmupDelayMs
            }
            break
        }
      }, undefined, (event) => {
        if (event.type === 'tool_use_start')
          return `${parsed.conversationId}-${round}-${event.id.slice(-4)}`
      }, runStartedAt)

      for await (const frame of translatedFrames) {
        // LLM 流是一轮里最长的一段停留,中断多半落在这里。逐帧检查把中断
        // 粒度收敛到单个事件 (thinking_delta 级,毫秒量级)。抛出后由下方
        // catch 的 isAgentRunAbortedError 分支干净收尾,半截的
        // roundAssistantBlocks 一并丢弃,不污染历史。
        if (session)
          throwIfSessionCancelled(session)
        yield frame
      }
    }
    catch (e) {
      // 客户端主动中断不是错误 —— 必须先于 makeProviderError 拦下,
      // 否则会被包成 ErrorDetails,在客户端渲染出一条 retry banner:
      // 用户只是发了新消息抢占当前生成,却看到"上一条失败了"。
      if (isAgentRunAbortedError(e)) {
        logger.info({
          conversationId: parsed.conversationId,
          round,
          reason: session?.cancelledReason,
        }, '[CANCEL] LLM stream aborted by client')
        if (!canCommitCancelledTurn())
          return
        break
      }

      // 关键: 不再往对话流 yield textDelta('[BYOK Error] ...') —— 那会让错误文本
      // 伪装成 assistant 的"正常回复", 同时被写进 roundAssistantBlocks 污染历史,
      // 下一轮 LLM 会看到自己刚刚回复了 [BYOK Error] 导致状态错乱。
      //
      // 现在直接抛 ConnectError, 让 AgentService.runSSE 的顶层 catch 把 error
      // 序列化到 SSE trailer。客户端 @connectrpc 解包 aiserver.v1.ErrorDetails
      // 后, composer.maybeThrowErrorAndRetry 会写入 ComposerData.submitErrorDetails,
      // Glass Composer 的 Lzv 组件渲染成 input 正上方的 retry banner。
      logger.error({ error: (e as Error).message, stack: (e as Error).stack }, '[LLM] stream error')
      clearDraftCheckpoint(parsed.conversationId).catch(() => {})
      throw makeProviderError(e, {
        conversationId: parsed.conversationId,
        modelId: parsed.modelId,
        round: String(round),
      })
    }
    finally {
      // provider 生成器停在 await 时, translateStream 的 iterator.return() 只会排队到上游下一个事件;
      // 直接 abort 才能在中断后关闭上游连接。正常结束时请求已完成, abort 无副作用
      roundUpstreamAbortController.abort()
    }

    if (pendingToolCalls.length === 0) {
      const transition = route.transitionRound(messages, roundAssistantBlocks)
      if (transition.assistantAdded) {
        lastAssistantContent = roundAssistantBlocks
        const turnBlobs = recordAssistantBlocksIntoTurn(activeTurn, roundAssistantBlocks)
        for (const blob of turnBlobs)
          yield cacheAndBuildKvBlob(++blobCounter, blob)
      }
      break
    }

    logger.info({ round, toolCalls: pendingToolCalls.map(t => t.name) }, '[AGENT] processing tool calls')
    let flushedToolResults = 0
    let roundTransitioned = false
    const roundContext = route.createRoundContext()
    try {
      const assistantContent = roundAssistantBlocks
      lastAssistantContent = assistantContent
      const turnBlobs = recordAssistantBlocksIntoTurn(activeTurn, assistantContent)
      for (const blob of turnBlobs)
        yield cacheAndBuildKvBlob(++blobCounter, blob)

      const roundImageBlocks: LLMContentBlock[] = []

      const modeReminders: string[] = []
      const toolFrames = runToolBatch({
          toolCalls: pendingToolCalls,
          availableMcpTools: parsed.mcpTools,
          conversationId: parsed.conversationId,
          currentModelId: parsed.modelId,
          mode: parsed.mode,
          onModeChanged: (mode) => {
            parsed.mode = mode
            modeReminders.push(`<system_reminder>Mode changed to ${mode.replace('AGENT_MODE_', '')}. This replaces previous mode restrictions.</system_reminder>\n${buildModeReminder(parsed)}`)
          },
          subagentModelOverrides: parsed.subagentModelOverrides,
          round,
          session,
          roundContext,
          messages,
          allocateExecMessageId: () => ++blobCounter,
          allocateInteractionId: () => interactionIdCounter++,
          imageCollector: roundImageBlocks,
          readContext,
          // GetDynamicTools 需要据此决定取哪些 server、是否补 mcp_auth
          mcpMetaTool: parsed.mcpMetaTool,
          supportsMcpAuth: parsed.supportsMcpAuth,
          cursorDynamicTools: parsed.cursorDynamicTools,
          // 官方 agent-exec 的 projectDir 即 env.projectFolder (~/.cursor/projects/<slug>);缺失时不溢写,
          // 不回退到 workspacePaths[0] (会在用户仓库里建出 agent-tools/)
          projectDir: parsed.env.projectFolder,
          osVersion: parsed.env.osVersion,
        })
      for await (const frame of toolFrames) {
          const completedToolCall = extractCompletedToolCall(frame)
          if (activeTurn && completedToolCall) {
            const toolBlob = activeTurn.addCompletedToolCall(completedToolCall)
            yield cacheAndBuildKvBlob(++blobCounter, toolBlob)
          }
          yield frame
      }

      if (roundContext.pendingToolResults.length > 0) {
        logger.info({
          round,
          stateStrategy: route.stateStrategy.name,
          toolResults: roundContext.pendingToolResults.map(block => ({
            toolUseId: block.toolUseId,
            isError: !!block.isError,
            contentLen: block.content.length,
          })),
        }, '[AGENT] tool results pending provider-state flush')
      }
      const transition = roundContext.transition(messages, assistantContent)
      roundTransitioned = true
      flushedToolResults = transition.flushedToolResults;

      // Append only after all tool results, preserving provider tool-result adjacency.
      if (modeReminders.length > 0)
        messages.push({ role: 'user', content: modeReminders.join('\n') })

      if (roundImageBlocks.length > 0) {
        messages.push({ role: 'user', content: roundImageBlocks })
        logger.info({ count: roundImageBlocks.length }, '[AGENT] injected image blocks from Read tool results')
      }

      ({ nextIndex: nextBlobbedMessageIndex, blobCounter } = yield* flushMessageBlobs(
        kvMessage,
        messages,
        nextBlobbedMessageIndex,
        blobCounter,
        blobIds,
      ))

      usedTokensEstimate = Math.max(usedTokensEstimate, estimateMessagesTokens(messages))

      const allBlobIdsForCheckpoint = [...parsed.historyBlobIds, ...blobIds]
      const materializedTurnBlob = activeTurn?.materializeTurnBlob()
      if (materializedTurnBlob)
        yield cacheAndBuildKvBlob(++blobCounter, materializedTurnBlob)
      const turnBlobIdsForCheckpoint = materializedTurnBlob
        ? [...turnBlobIds, materializedTurnBlob.blobId]
        : turnBlobIds
      yield emitRollingCheckpoint({
        conversationId: parsed.conversationId,
        round,
        nextBlobbedMessageIndex,
        allBlobIds: allBlobIdsForCheckpoint,
        turnBlobIds: turnBlobIdsForCheckpoint,
        summaryArchiveIds: currentSummaryArchiveIds,
        usedTokensEstimate,
        contextTokenLimit,
        mode: parsed.mode,
        lastAssistantContent,
        usageTotals,
        workspaceUris: workspaceUris(parsed),
        modelName: route.model,
        readPaths: [...readContext.readPaths],
        gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
        breakdownCategories,
      })

      // 链路①: 服务端 Agent Run 内自动 summarize
      // 每轮都检查——超阈值就触发 compaction,可重复触发,连续失败 3 次才熔断
      // (对齐 Claude Code autoCompactIfNeeded 的 consecutiveFailures 熔断机制)
      if (autoCompactConsecutiveFailures < MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES
        && shouldTriggerCompaction(usedTokensEstimate, contextTokenLimit)) {
        logger.info({
          conversationId: parsed.conversationId,
          round,
          usedTokensEstimate,
          contextTokenLimit,
          threshold: getAutoCompactThreshold(contextTokenLimit),
          consecutiveFailures: autoCompactConsecutiveFailures,
        }, '[AGENT] auto-summarize: threshold exceeded, triggering inline compaction')

        if (!latestPreparedRequest)
          throw new Error('compaction_request_invalid: missing conversation request template')
        const compactionResult = yield* performInlineAutoSummarize({
          parsed,
          allBlobIds: allBlobIdsForCheckpoint,
          summaryArchiveIds: currentSummaryArchiveIds,
          turnBlobIds: turnBlobIdsForCheckpoint,
          usedTokensEstimate,
          contextTokenLimit,
          messages,
          route,
          conversationTemplate: latestPreparedRequest,
          readPaths: [...readContext.readPaths],
          clientSupportsDynamicProfile,
          allocateBlobId: () => ++blobCounter,
          session,
        })

        if (compactionResult) {
          // 用 compacted 后的状态替换当前状态，继续后续 round
          messages = compactionResult.newMessages
          parsed.historyBlobIds = compactionResult.newBlobIds
          currentSummaryArchiveIds = compactionResult.newSummaryArchiveIds
          usedTokensEstimate = compactionResult.newUsedTokens
          // 重置 blob 追踪：compaction 后 blobIds 都已合并到 parsed.historyBlobIds
          blobIds = []
          blobCounter = 0
          nextBlobbedMessageIndex = messages.length
          autoCompactConsecutiveFailures = 0 // 成功后重置
          currentHistoryPrefixRelation = 'truncate'
          nextRequestPurpose = 'post-compaction'

          logger.info({
            conversationId: parsed.conversationId,
            newMessageCount: messages.length,
            newUsedTokens: usedTokensEstimate,
          }, '[AGENT] auto-summarize: state replaced, continuing agent loop')
        } else {
          autoCompactConsecutiveFailures++
          logger.warn({
            conversationId: parsed.conversationId,
            consecutiveFailures: autoCompactConsecutiveFailures,
            maxFailures: MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES,
          }, '[AGENT] auto-summarize: compaction failed, incrementing failure counter')
        }
      }
    }
    catch (e) {
      if (isAgentRunAbortedError(e)) {
        logger.info({
          conversationId: parsed.conversationId,
          round,
          execMessageId: e.execMessageId,
          error: e.message,
        }, '[AGENT] tool call wait aborted by client; ending current run')
        if (!canCommitCancelledTurn())
          return
        // 尚未完成的工具没有结果, 下一次请求时由 repairConversationHistory 补中断占位结果
        if (!roundTransitioned)
          roundContext.transition(messages, roundAssistantBlocks)
        break
      }

      // Tool call 抛错 (非用户 abort) —— 同样改为 throw ConnectError, 不再伪装
      // 成正常消息写入对话流。当前 round 的 roundAssistantBlocks 里可能含有
      // 半构造的 tool_use block, 我们让它和 error 一起丢弃, 保证客户端点 retry
      // 后从干净状态重发最后一条 human bubble。
      logger.error({ error: (e as Error).message, stack: (e as Error).stack }, '[AGENT] tool call processing error')
      clearDraftCheckpoint(parsed.conversationId).catch(() => {})
      throw makeToolError(e)
    }

    logger.info({ round: round + 1, messages: messages.length, flushedToolResults }, '[AGENT] continuing LLM with tool results')
  }

  ({ nextIndex: nextBlobbedMessageIndex, blobCounter } = yield* flushMessageBlobs(
    kvMessage,
    messages,
    nextBlobbedMessageIndex,
    blobCounter,
    blobIds,
  ))

  usedTokensEstimate = Math.max(usedTokensEstimate, estimateMessagesTokens(messages))

  const finalTurnBlob = activeTurn?.materializeTurnBlob()
  if (finalTurnBlob)
    yield cacheAndBuildKvBlob(++blobCounter, finalTurnBlob)

  yield emitFinalCheckpoint({
    conversationId: parsed.conversationId,
    allBlobIds: [...parsed.historyBlobIds, ...blobIds],
    turnBlobIds: finalTurnBlob ? [...turnBlobIds, finalTurnBlob.blobId] : turnBlobIds,
    summaryArchiveIds: currentSummaryArchiveIds,
    usedTokensEstimate,
    contextTokenLimit,
    mode: parsed.mode,
    lastAssistantContent,
    usageTotals,
    workspaceUris: workspaceUris(parsed),
    modelName: route.model,
    readPaths: [...readContext.readPaths],
    gitRepos: parsed.gitRepos?.map(r => ({ path: r.path, branchName: r.branchName })),
    breakdownCategories,
  })

  // SSE transport 在 response stream 结束后立即关闭底层 WritableIterable,
  // 而客户端 ControlledKvManager 异步处理 setBlobArgs (setBlob + write setBlobResult)
  // 可能还没完成, 导致 "WritableIterable already closed" 错误。
  // 尾部 heartbeat 延长 stream 存活时间, 让客户端处理完最后一批 blob ACK。
  yield heartbeat()
}
