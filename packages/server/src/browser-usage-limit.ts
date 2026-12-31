import type { ThreadUsageLimit } from '@harness/contract'

/**
 * What a thread stopped by a usage limit says and offers.
 *
 * Adapted from apps/web/src/components/chat/UsageLimitRecoveryBanner.tsx at
 * T3 Code 54edf6af83e72fefa86c2977afdd762b9075101c. See T3CODE-LICENSE.md.
 */
export interface UsageLimitNotice {
  text: string
  /** Absent when the agent gave no reset time, so there is nothing to wait for. */
  action?: { label: string, resume: boolean }
}

const DAY = 86_400_000

function upcoming(at: number, now: number): string {
  const date = new Date(at)
  const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  if (date.toDateString() === new Date(now).toDateString()) return `at ${time}`
  const day = at - now < 6 * DAY
    ? date.toLocaleDateString(undefined, { weekday: 'long' })
    : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  return `${day} at ${time}`
}

export function usageLimitNotice(limit: ThreadUsageLimit | undefined, now: number): UsageLimitNotice | undefined {
  if (!limit) return undefined
  const { resetsAt, resume } = limit
  if (resetsAt === undefined) return { text: 'Usage limit reached. This agent did not say when it resets, so send a message to try again.' }
  const passed = resetsAt <= now
  if (resume) {
    return {
      text: passed ? 'The usage limit has reset. This thread is about to continue.' : `This thread continues ${upcoming(resetsAt, now)}, when the usage limit resets.`,
      action: { label: 'Do not continue', resume: false },
    }
  }
  return passed
    ? { text: 'The usage limit has reset.', action: { label: 'Continue now', resume: true } }
    : { text: `Usage limit reached. It resets ${upcoming(resetsAt, now)}.`, action: { label: 'Continue at reset', resume: true } }
}

const LONGEST_TIMER = 2_147_483_647

/** Reports the notice now and again when the limit resets. Returns a stop function. */
export function watchUsageLimit(limit: ThreadUsageLimit | undefined, show: (notice: UsageLimitNotice | undefined) => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const update = () => {
    const now = Date.now()
    show(usageLimitNotice(limit, now))
    const wait = (limit?.resetsAt ?? 0) - now
    if (wait > 0) timer = setTimeout(update, Math.min(LONGEST_TIMER, wait))
  }
  update()
  return () => clearTimeout(timer)
}
