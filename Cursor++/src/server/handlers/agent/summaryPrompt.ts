export const SUMMARY_PROMPT_VERSION = 'v6-high-fidelity-handoff'

const MAX_BOUNDARY_START_CHARS = 1200
const MAX_BOUNDARY_END_CHARS = 800
const DETAILED_SUMMARY_SOURCE_TOKEN_THRESHOLD = 20_000
const MINIMUM_DETAILED_SUMMARY_TOKENS = 4_000
const MAXIMUM_MINIMUM_SUMMARY_TOKENS = 10_000
const MINIMUM_TARGET_SUMMARY_TOKENS = 8_000
const MAXIMUM_TARGET_SUMMARY_TOKENS = 24_000

export interface SummaryQualityTargets {
  sourceTokenEstimate: number
  minimumSummaryTokens: number
  targetSummaryTokens: number
}

export function calculateSummaryQualityTargets(sourceTokenEstimate: number): SummaryQualityTargets {
  if (sourceTokenEstimate < DETAILED_SUMMARY_SOURCE_TOKEN_THRESHOLD) {
    return {
      sourceTokenEstimate,
      minimumSummaryTokens: 0,
      targetSummaryTokens: Math.max(1_000, Math.ceil(sourceTokenEstimate * 0.15)),
    }
  }

  return {
    sourceTokenEstimate,
    minimumSummaryTokens: Math.min(
      MAXIMUM_MINIMUM_SUMMARY_TOKENS,
      Math.max(MINIMUM_DETAILED_SUMMARY_TOKENS, Math.ceil(sourceTokenEstimate * 0.03)),
    ),
    targetSummaryTokens: Math.min(
      MAXIMUM_TARGET_SUMMARY_TOKENS,
      Math.max(MINIMUM_TARGET_SUMMARY_TOKENS, Math.ceil(sourceTokenEstimate * 0.08)),
    ),
  }
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function buildSummaryAppendInstruction(params: {
  preservedTailMessageCount: number
  preservedTailFirstMessage?: string
  summarizedMessageCount?: number
  qualityTargets?: SummaryQualityTargets
  retryAfterShortSummaryTokens?: number
}): string {
  const boundaryText = params.preservedTailFirstMessage?.trim() ?? ''
  const boundaryStart = boundaryText.slice(0, MAX_BOUNDARY_START_CHARS)
  const boundaryEnd = boundaryText.length > MAX_BOUNDARY_START_CHARS
    ? boundaryText.slice(-MAX_BOUNDARY_END_CHARS)
    : ''
  const preservedTailScope = params.preservedTailMessageCount > 0
    ? `
The final ${params.preservedTailMessageCount} stored messages are a preserved recent tail.
Summarize only the conversation before that tail. Do not summarize or repeat the preserved tail.
The preserved tail begins with the message identified by these exact excerpts:
<preserved_tail_boundary>
<start>${escapeXmlText(boundaryStart)}</start>${boundaryEnd ? `
<end>${escapeXmlText(boundaryEnd)}</end>` : ''}
</preserved_tail_boundary>`
    : ''
  const qualityRequirements = params.qualityTargets
    ? `
The source interval contains approximately ${params.qualityTargets.sourceTokenEstimate} tokens across ${params.summarizedMessageCount ?? 0} stored messages.
Produce a dense, high-fidelity handoff targeting approximately ${params.qualityTargets.targetSummaryTokens} tokens.${params.qualityTargets.minimumSummaryTokens > 0
      ? ` Do not return fewer than ${params.qualityTargets.minimumSummaryTokens} tokens unless the source genuinely contains less substantive information.`
      : ''}${params.retryAfterShortSummaryTokens !== undefined
      ? ` A previous attempt returned only ${params.retryAfterShortSummaryTokens} tokens and was rejected as too brief.`
      : ''}

Organize the handoff with explicit sections for:
1. User goals, constraints, and decisions.
2. Completed work and exact resulting state.
3. Files, symbols, commands, APIs, identifiers, and configuration values.
4. Errors, failed attempts, diagnostic evidence, and conclusions drawn from them.
5. Tests and verification results, including exact numbers where available.
6. Pending work, unresolved hypotheses, blockers, and the next concrete actions.

Retain exact paths, function names, IDs, timestamps, measurements, limits, error strings, and important command results. Preserve causal reasoning and negative findings, not only final conclusions. Avoid generic prose and do not omit details merely to be concise.`
    : ''

  return `<summarization_request>
Summarize the conversation above for another assistant.
Preserve user requirements, decisions, files, errors, completed work, and pending tasks.
${qualityRequirements}
${preservedTailScope}
Return text only. Do not call tools.
</summarization_request>`
}

export const SUMMARY_APPEND_INSTRUCTION = buildSummaryAppendInstruction({
  preservedTailMessageCount: 0,
})
