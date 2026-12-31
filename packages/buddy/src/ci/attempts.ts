/**
 * How many times Buddy has already tried to repair a pull request.
 *
 * `attemptFix` refuses to keep trying past `maxAttempts`, but it can only do
 * that if someone tells it how many attempts came before — and a CI job has no
 * memory of its own. The count therefore lives on the pull request, the same
 * place review state does, because it is the only store that survives the run.
 */

/** Marker carrying the attempt count, hidden in the pull request body. */
const MARKER_REGEX_GLOBAL = /<!--\s*buddy:fix-ci\s+v(\d+)\s*([\s\S]*?)-->/g

/** Schema version emitted by this build. */
export const FIX_ATTEMPTS_VERSION = 1

/** Attempt bookkeeping for one pull request. */
export interface FixAttemptState {
  /** Repairs attempted so far, successful or not */
  attempts: number
  /** Times failed jobs were run again; counted apart, so flakes do not use up the repairs */
  reruns?: number
  /** ISO timestamp of the most recent attempt */
  lastAttemptAt: string
}

/**
 * Read the attempt count out of a pull request body.
 *
 * A missing or unreadable marker reads as zero attempts rather than as an
 * error: the guard exists to stop a loop, and refusing to act because the
 * bookkeeping is unparseable would be a worse failure than one extra try.
 *
 * @param body - Pull request body, possibly null
 * @returns The recorded state, or `null` when absent or unreadable
 */
export function parseFixAttempts(body: string | null | undefined): FixAttemptState | null {
  if (!body)
    return null

  // Read the last valid marker so an earlier stale/forged marker cannot pin the count.
  let result: FixAttemptState | null = null
  for (const match of body.matchAll(MARKER_REGEX_GLOBAL)) {
    try {
      const parsed = JSON.parse(match[2].trim()) as Partial<FixAttemptState>
      const attempts = Number(parsed.attempts)
      if (!Number.isFinite(attempts) || attempts < 0)
        continue

      result = {
        attempts: Math.floor(attempts),
        ...(Number(parsed.reruns) > 0 ? { reruns: Math.floor(Number(parsed.reruns)) } : {}),
        lastAttemptAt: typeof parsed.lastAttemptAt === 'string' ? parsed.lastAttemptAt : new Date(0).toISOString(),
      }
    }
    catch {
      // Skip unreadable markers and keep scanning.
    }
  }
  return result
}

/**
 * Record an attempt on a pull request body.
 *
 * Counted per pull request rather than per commit, deliberately. Buddy's own
 * repair pushes a commit, so keying the count to the head sha would reset it
 * every time a fix landed and defeat the guard it exists to provide.
 *
 * @param body - Current pull request body
 * @param attempts - Total attempts including the one just made
 * @param reruns - Total times failed jobs were run again
 * @param now - Timestamp to record
 * @returns The body with exactly one, current, marker
 * @example
 * ```ts
 * const attempts = (parseFixAttempts(pr.body)?.attempts ?? 0) + 1
 * await provider.updatePullRequest(number, { body: upsertFixAttempts(pr.body, attempts) })
 * ```
 */
export function upsertFixAttempts(body: string | null | undefined, attempts: number, reruns: number = 0, now: Date = new Date()): string {
  const state: FixAttemptState = { attempts, ...(reruns > 0 ? { reruns } : {}), lastAttemptAt: now.toISOString() }
  const marker = `<!-- buddy:fix-ci v${FIX_ATTEMPTS_VERSION}\n${JSON.stringify(state)}\n-->`
  const withoutMarker = (body ?? '').replace(MARKER_REGEX_GLOBAL, '').trimEnd()

  return `${withoutMarker}\n\n${marker}`
}
