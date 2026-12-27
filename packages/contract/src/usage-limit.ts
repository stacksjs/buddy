/**
 * What a thread remembers when its agent ran out of allowance.
 *
 * Adapted from apps/server/src/orchestration-v2/usageLimitRecovery.ts at
 * T3 Code 54edf6af83e72fefa86c2977afdd762b9075101c. See T3CODE-LICENSE.md.
 */
export interface UsageLimitStop {
  /** When the allowance returns, in epoch milliseconds, if the agent said so. */
  resetsAt?: number
}

export interface ThreadUsageLimit extends UsageLimitStop {
  /** The turn the limit ended. */
  turnId: number
  /** Continue by itself once the allowance returns. */
  resume: boolean
}

/** What Harness sends to pick a limited turn up again. */
export const usageLimitContinuation = 'Continue where you left off.'

/** A reset time already behind the failure would only start the same failure again. */
export function usageLimitReset(stop: UsageLimitStop | undefined, failedAt: number): number | undefined {
  const resetsAt = stop?.resetsAt
  return typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) && resetsAt > failedAt ? resetsAt : undefined
}
