/**
 * Idle background context compaction planning (adapted conceptually from T3
 * Code's IdleCompaction.ts).
 */

import type { SessionState } from '@harness/engine'
import { contextWindowTokensFor } from './workspace-parity'

export const IDLE_COMPACTION_MIN_TOKENS = 100_000
export const IDLE_COMPACTION_CACHE_LEAD_MS = 2 * 60_000

export interface IdleCompactionDecision {
  shouldCompact: boolean
  reason: string
  contextTokens: number
  contextWindowTokens: number
  utilizationPercent: number
}

/**
 * Decide whether an idle session should run proactive background compaction
 * before its prompt cache expires or before hitting context overflow.
 */
export function evaluateIdleCompaction(
  session: Pick<SessionState, 'state' | 'driverKind' | 'model' | 'turns' | 'pendingApprovals' | 'pendingInputs'>,
  options: {
    contextTokens?: number
    hasPendingBackgroundTasks?: boolean
    cacheExpiresAt?: number | null
    minContextTokens?: number
    cacheLeadMs?: number
    forceRatio?: number
    now?: number
  } = {},
): IdleCompactionDecision {
  const contextWindowTokens = contextWindowTokensFor(session.driverKind, session.model)
  const measuredTokens = options.contextTokens ?? session.turns.reduce(
    (sum, turn) => sum + (turn.tokensIn ?? 0) + (turn.tokensOut ?? 0),
    0,
  )
  const utilizationPercent = contextWindowTokens > 0
    ? Math.min(100, Math.round((measuredTokens / contextWindowTokens) * 100))
    : 0

  const base = {
    contextTokens: measuredTokens,
    contextWindowTokens,
    utilizationPercent,
  }

  if (session.state !== 'idle') {
    return { ...base, shouldCompact: false, reason: 'session-not-idle' }
  }
  if ((session.pendingApprovals?.length ?? 0) > 0 || (session.pendingInputs?.length ?? 0) > 0) {
    return { ...base, shouldCompact: false, reason: 'awaiting-human-response' }
  }
  if (options.hasPendingBackgroundTasks) {
    return { ...base, shouldCompact: false, reason: 'background-tasks-active' }
  }

  const minTokens = options.minContextTokens ?? IDLE_COMPACTION_MIN_TOKENS
  if (measuredTokens < minTokens) {
    return { ...base, shouldCompact: false, reason: 'below-min-context-threshold' }
  }

  const forceRatio = options.forceRatio ?? 0.85
  if (measuredTokens / contextWindowTokens >= forceRatio) {
    return { ...base, shouldCompact: true, reason: 'high-context-utilization' }
  }

  const now = options.now ?? Date.now()
  const leadMs = options.cacheLeadMs ?? IDLE_COMPACTION_CACHE_LEAD_MS
  if (typeof options.cacheExpiresAt === 'number' && options.cacheExpiresAt > now && (options.cacheExpiresAt - now) <= leadMs) {
    return { ...base, shouldCompact: true, reason: 'prompt-cache-expiring-soon' }
  }

  return { ...base, shouldCompact: false, reason: 'cache-still-warm' }
}
