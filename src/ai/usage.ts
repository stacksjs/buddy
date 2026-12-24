import type { AiUsage } from './types'

/** What every client of this process has used so far. */
const spent = { requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }

/** Add what one request took. */
export function recordAiUsage(usage: AiUsage): void {
  spent.requests++
  spent.inputTokens += usage.inputTokens
  spent.cachedInputTokens += usage.cachedInputTokens ?? 0
  spent.outputTokens += usage.outputTokens
}

/**
 * Say in one line what this run has asked of the AI provider.
 *
 * @returns The line, or null when nothing was asked
 */
export function describeAiUsage(): string | null {
  if (spent.requests === 0)
    return null
  const count = (tokens: number): string => tokens.toLocaleString('en-US')
  const cached = spent.cachedInputTokens > 0 ? ` (${count(spent.cachedInputTokens)} from the cache)` : ''
  return `🧮 AI usage: ${count(spent.requests)} request${spent.requests === 1 ? '' : 's'}, `
    + `${count(spent.inputTokens)} input tokens${cached}, ${count(spent.outputTokens)} output tokens`
}
