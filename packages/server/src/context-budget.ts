/**
 * Model-aware context window budget breakdown and compaction advisor.
 *
 * Breaks live thread token usage into system, conversation, tool outputs,
 * attachments, and remaining headroom, then emits concrete token-saving
 * recommendations before a thread hits context overflow.
 */

export type ContextBudgetStatus = 'healthy' | 'warning' | 'critical'

export type ContextCompactionAction =
  | 'compact-tool-outputs'
  | 'summarize-older-turns'
  | 'prune-attachments'

export interface ContextBudgetRecommendation {
  action: ContextCompactionAction
  label: string
  estimatedSavingsTokens: number
}

export interface ContextBudgetInput {
  model: string
  maxTokensOverride?: number
  systemTokens?: number
  conversationTokens?: number
  toolOutputTokens?: number
  attachmentTokens?: number
  turnCount?: number
}

export interface ContextBudgetReport {
  model: string
  windowTokens: number
  usedTokens: number
  headroomTokens: number
  usedPct: number
  status: ContextBudgetStatus
  estimatedRemainingTurns: number | null
  breakdown: {
    system: number
    conversation: number
    toolOutputs: number
    attachments: number
  }
  recommendations: ContextBudgetRecommendation[]
}

const MODEL_WINDOWS: ReadonlyArray<[RegExp, number]> = [
  [/claude.*(?:1m|long)/iu, 1_000_000],
  [/claude-(?:opus|sonnet|haiku)-4/iu, 200_000],
  [/claude-3/iu, 200_000],
  [/gpt-5|codex/iu, 400_000],
  [/o[134](?:-|$)/iu, 200_000],
  [/gpt-4\.1/iu, 1_000_000],
  [/gpt-4o/iu, 128_000],
  [/gemini-(?:2|3)/iu, 1_000_000],
  [/grok-4/iu, 256_000],
  [/grok-3/iu, 131_072],
  [/deepseek|qwen/iu, 131_072],
]

export function resolveModelContextWindow(model: string, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 1024) {
    return Math.trunc(override)
  }
  const normalized = (model || '').trim()
  for (const [pattern, tokens] of MODEL_WINDOWS) {
    if (pattern.test(normalized)) return tokens
  }
  return 200_000
}

/** Fast, deterministic token approximation (~4 chars/token for English/code). */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / 4)
}

export function evaluateContextBudget(input: ContextBudgetInput): ContextBudgetReport {
  const windowTokens = resolveModelContextWindow(input.model, input.maxTokensOverride)
  const system = Math.max(0, Math.trunc(input.systemTokens ?? 0))
  const conversation = Math.max(0, Math.trunc(input.conversationTokens ?? 0))
  const toolOutputs = Math.max(0, Math.trunc(input.toolOutputTokens ?? 0))
  const attachments = Math.max(0, Math.trunc(input.attachmentTokens ?? 0))

  const usedTokens = system + conversation + toolOutputs + attachments
  const headroomTokens = Math.max(0, windowTokens - usedTokens)
  const usedPct = Number(Math.min(100, (usedTokens / windowTokens) * 100).toFixed(1))

  const status: ContextBudgetStatus = usedPct >= 90
    ? 'critical'
    : usedPct >= 75
      ? 'warning'
      : 'healthy'

  const turns = Math.max(0, Math.trunc(input.turnCount ?? 0))
  let estimatedRemainingTurns: number | null = null
  if (turns > 0 && (conversation + toolOutputs) > 0) {
    const avgPerTurn = Math.max(1, Math.round((conversation + toolOutputs) / turns))
    estimatedRemainingTurns = Math.floor(headroomTokens / avgPerTurn)
  }

  const recommendations: ContextBudgetRecommendation[] = []
  if (usedPct >= 60) {
    if (toolOutputs >= Math.round(windowTokens * 0.15)) {
      recommendations.push({
        action: 'compact-tool-outputs',
        label: 'Compact verbose tool outputs from earlier turns',
        estimatedSavingsTokens: Math.round(toolOutputs * 0.7),
      })
    }
    if (conversation >= Math.round(windowTokens * 0.25) && turns >= 6) {
      recommendations.push({
        action: 'summarize-older-turns',
        label: 'Summarize earlier conversation turns into a concise checkpoint',
        estimatedSavingsTokens: Math.round(conversation * 0.55),
      })
    }
    if (attachments >= Math.round(windowTokens * 0.1)) {
      recommendations.push({
        action: 'prune-attachments',
        label: 'Drop stale file attachments no longer referenced',
        estimatedSavingsTokens: Math.round(attachments * 0.65),
      })
    }
  }
  recommendations.sort((a, b) => b.estimatedSavingsTokens - a.estimatedSavingsTokens)

  return {
    model: input.model || 'default',
    windowTokens,
    usedTokens,
    headroomTokens,
    usedPct,
    status,
    estimatedRemainingTurns,
    breakdown: {
      system,
      conversation,
      toolOutputs,
      attachments,
    },
    recommendations,
  }
}
