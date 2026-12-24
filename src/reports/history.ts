import type { GitProvider } from '../git/provider'
import type { Logger } from '../utils/logger'
import type { ReportMetrics } from './metrics'
import { editFileOnBranch } from '../git/edit-file'
import { isProtectedBranchRefusal } from '../git/provider'
import { formatError } from '../utils/errors'
import { getDefaultLogger } from '../utils/logger'
import { REPORT_PERIODS } from './metrics'

/** Where report snapshots live in the repository. */
export const HISTORY_PATH = '.buddy/reports.jsonl'

/** Branch holding the history when the base branch takes no direct commits. */
export const HISTORY_BRANCH = 'buddy-reports'

/** How many snapshots to keep. */
export const HISTORY_LIMIT = 52

/**
 * Parse a snapshot history.
 *
 * JSONL because it is append-friendly and a corrupt line loses one snapshot
 * rather than the whole history. Unparseable lines are skipped for the same
 * reason — a report should still render when one old entry is damaged.
 *
 * @param content - File content, absent when the file does not exist
 * @returns Snapshots in file order, oldest first
 */
export function parseHistory(content: string | null): ReportMetrics[] {
  if (!content?.trim())
    return []

  const snapshots: ReportMetrics[] = []

  for (const line of content.split('\n')) {
    if (!line.trim())
      continue

    try {
      const parsed = JSON.parse(line) as ReportMetrics
      // A snapshot with missing or non-numeric counters cannot be compared
      // against cleanly and would produce `NaN` deltas.
      if (
        typeof parsed?.period === 'string'
        && (REPORT_PERIODS as readonly string[]).includes(parsed.period)
        && typeof parsed.generatedAt === 'string'
        && parsed.health && typeof parsed.health === 'object'
        && parsed.health.byEcosystem && typeof parsed.health.byEcosystem === 'object' && !Array.isArray(parsed.health.byEcosystem)
        && Number.isFinite(parsed.health.outdated)
        && Number.isFinite(parsed.health.majorBehind)
        && Number.isFinite(parsed.health.vulnerable)
        && Number.isFinite(parsed.health.deprecated)
        && parsed.activity && typeof parsed.activity === 'object'
        && Number.isFinite(parsed.activity.opened)
        && Number.isFinite(parsed.activity.merged)
        && Number.isFinite(parsed.activity.mergeRate)
      ) {
        snapshots.push(parsed)
      }
    }
    catch {
      continue
    }
  }

  return snapshots
}

/**
 * Append a snapshot, trimming the history to its limit.
 *
 * @param existing - Snapshots already stored
 * @param snapshot - The new snapshot
 * @returns The file content to write
 */
export function appendHistory(existing: ReportMetrics[], snapshot: ReportMetrics): string {
  const kept = [...existing, snapshot].slice(-HISTORY_LIMIT)
  return `${kept.map(entry => JSON.stringify(entry)).join('\n')}\n`
}

/**
 * Find the snapshot to compare a new one against.
 *
 * Only snapshots covering the same period are comparable: a 7-day count next
 * to a 30-day one is not a delta, it is a category error that would show as a
 * dramatic improvement or regression that never happened.
 *
 * @param history - Stored snapshots
 * @param period - The period being reported
 * @returns The most recent comparable snapshot, or null
 */
export function findPrevious(history: ReportMetrics[], period: string): ReportMetrics | null {
  for (let index = history.length - 1; index >= 0; index--) {
    if (history[index].period === period)
      return history[index]
  }

  return null
}

/**
 * Read the stored history from the repository.
 *
 * Read from the base branch: the history is trusted input to the deltas a
 * report publishes, and reading it from a feature branch would let that branch
 * decide what the repository's dependency trend looks like.
 *
 * @param provider - Provider to read through
 * @param baseRef - Branch to read from
 * @param logger - Where to report failures
 * @returns Stored snapshots, empty when there are none
 */
export async function loadHistory(
  provider: Pick<GitProvider, 'getFileContent'>,
  baseRef: string,
  logger: Logger = getDefaultLogger(),
): Promise<ReportMetrics[]> {
  for (const branch of [HISTORY_BRANCH, baseRef]) {
    try {
      const history = parseHistory(await provider.getFileContent(HISTORY_PATH, branch))
      if (history.length > 0)
        return history
    }
    catch (error) {
      logger.debug(`No report history at ${HISTORY_PATH} on ${branch}: ${formatError(error)}`)
    }
  }
  return []
}

/**
 * Add a snapshot to the history.
 *
 * It goes to the base branch, or to a branch of its own when the base branch
 * is protected.
 *
 * @param provider - Provider to commit through
 * @param baseRef - Base branch
 * @param snapshot - The new snapshot
 * @param logger - Where to report what was done
 */
export async function recordHistory(
  provider: Pick<GitProvider, 'getFileContent' | 'commitChanges' | 'branchExists' | 'createBranch'>,
  baseRef: string,
  snapshot: ReportMetrics,
  logger: Logger = getDefaultLogger(),
): Promise<void> {
  const record = (branch: string, seed: string | null): Promise<boolean> => editFileOnBranch(provider, {
    branch,
    path: HISTORY_PATH,
    message: 'chore(reports): record dependency metrics snapshot',
    edit: current => appendHistory(parseHistory(current ?? seed), snapshot),
  })

  if (!await provider.branchExists(HISTORY_BRANCH)) {
    try {
      await record(baseRef, null)
      return
    }
    catch (error) {
      if (!isProtectedBranchRefusal(error))
        throw error
      logger.warn(`⚠️ ${baseRef} is protected; keeping the report history on ${HISTORY_BRANCH} instead`)
      await provider.createBranch(HISTORY_BRANCH, baseRef)
    }
  }
  await record(HISTORY_BRANCH, await provider.getFileContent(HISTORY_PATH, baseRef))
}
