/**
 * Branch prefixes buddy opens pull requests from: the current one, then the
 * one used before the rename to buddy.
 *
 * Every "is this ours" check hard-coded `buddy/`, so pull requests opened from
 * `buddy-bot/` branches before the rename stopped being recognised anywhere:
 * the rebase checkbox found nothing to rebase, stale branches were never
 * cleaned up and auto-merge skipped them, while the update run still matched
 * them by title and kept them open.
 */
export const BUDDY_BRANCH_PREFIXES = ['buddy/', 'buddy-bot/'] as const

/** Whether a branch is one buddy opened a pull request from. */
export function isBuddyBranch(name: string | undefined | null): boolean {
  if (typeof name !== 'string')
    return false
  const normalized = name.replace(/^refs\/heads\//, '')
  return BUDDY_BRANCH_PREFIXES.some((prefix) => {
    if (!normalized.startsWith(prefix))
      return false
    const suffix = normalized.slice(prefix.length)
    return suffix.trim().length > 0 && !suffix.startsWith('/') && !suffix.includes('..')
  })
}
