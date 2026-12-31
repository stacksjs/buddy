import type { GitProvider } from '../git/provider'
import type { RunContext } from '../run-context'
import type { PackageUpdate, PullRequest } from '../types'
import { createGitProvider } from '../git/configured-provider'
import { supports } from '../git/provider'
import { activeRules } from '../rules/policy'
import { isBuddyBranch } from '../utils/branches'
import { formatError } from '../utils/errors'
import { evaluateAutoMerge, evaluateAutoMergeForUpdates, resolveAutoMergeConfig } from './auto-merge'

/**
 * Hand a freshly created PR to GitHub's auto-merge queue when it qualifies.
 *
 * Failures here are logged and swallowed: a PR that could not be queued is
 * still a perfectly good PR, and `update-check` will reconsider it on the
 * next run once its checks have reported.
 */
export async function queueAutoMerge(
  context: RunContext,
  gitProvider: GitProvider,
  pr: PullRequest,
  updates: PackageUpdate[],
  labels: string[],
): Promise<void> {
  const decision = evaluateAutoMergeForUpdates(updates, labels, context.config, pr.draft)
  if (!decision.eligible) {
    context.logger.debug(`🔀 PR #${pr.number} not auto-merged: ${decision.reason}`)
    return
  }

  const { strategy } = resolveAutoMergeConfig(context.config)
  if (!supports(gitProvider, 'nativeAutoMerge', 'enableAutoMerge')) {
    context.logger.info(`🔀 PR #${pr.number} qualifies for auto-merge but this provider has no merge queue; update-check will merge it once checks pass`)
    return
  }

  try {
    const queued = await gitProvider.enableAutoMerge(pr.number, strategy)
    if (queued)
      context.logger.success(`🔀 PR #${pr.number} queued for auto-merge (${decision.reason})`)
    else
      context.logger.info(`🔀 PR #${pr.number} qualifies for auto-merge but the repository cannot queue it; update-check will merge it once checks pass`)
  }
  catch (error) {
    context.logger.warn(`⚠️ Failed to queue auto-merge for PR #${pr.number}: ${error}`)
  }
}

/** Whether the configuration says anything about auto-merge, if only that it is off. */
export function hasAutoMergeSettings(context: RunContext): boolean {
  return context.config.pullRequest?.autoMerge !== undefined || activeRules(context).some(rule => rule.autoMerge !== undefined)
}

/**
 * Take back a queued merge from a pull request that no longer qualifies.
 *
 * A pull request is queued for the updates it carried then. It can gain a
 * major since, or a maintainer can opt it out or change the rules.
 *
 * A repository that never set up auto-merge has nothing of Buddy's to take
 * back, and a queued merge there is somebody else's.
 *
 * @param gitProvider - Provider the pull request lives on
 * @param pr - The pull request
 * @param reason - Why it does not qualify
 */
export async function withdrawAutoMerge(context: RunContext, gitProvider: GitProvider, pr: PullRequest, reason: string): Promise<void> {
  if (pr.isQueuedToMerge === false || !hasAutoMergeSettings(context) || !supports(gitProvider, 'nativeAutoMerge', 'cancelAutoMerge'))
    return
  if (await gitProvider.cancelAutoMerge(pr.number))
    context.logger.warn(`🔀 Withdrew PR #${pr.number} from auto-merge: ${reason}`)
}

/**
 * Merge open buddy PRs that qualify for auto-merge and have green checks.
 *
 * This is the fallback for repositories where GitHub cannot queue a merge
 * itself — without required checks configured, `enableAutoMerge` is refused,
 * so the decision has to be re-made here once check results exist.
 *
 * @param dryRun - Report what would merge without merging
 * @returns The PR numbers that were merged
 */
export async function mergeEligiblePullRequests(context: RunContext, dryRun = false, prNumber?: number): Promise<number[]> {
  const settings = resolveAutoMergeConfig(context.config)
  // Switched off is not the same as never used: what was queued before has to
  // be taken back.
  if (!settings.enabled && !hasAutoMergeSettings(context))
    return []

  const gitProvider = await createGitProvider(context)
  if (!gitProvider)
    return []

  const merged: number[] = []
  const prs = await gitProvider.getPullRequests('open')

  for (const pr of prs.filter(candidate =>
    isBuddyBranch(candidate.head)
    && (prNumber === undefined || candidate.number === prNumber),
  )) {
    // Leaving the checks aside: waiting for them is what the queue is for.
    const policy = evaluateAutoMerge(pr, context.config, true)
    if (!policy.eligible) {
      context.logger.debug(`🔀 PR #${pr.number} not merged: ${policy.reason}`)
      if (!dryRun && !pr.isFromFork) {
        await withdrawAutoMerge(context, gitProvider, pr, policy.reason)
          .catch(error => context.logger.warn(`⚠️ Could not check whether PR #${pr.number} is still queued to merge: ${formatError(error)}`))
      }
      continue
    }

    // Read before the checks: merging is pinned to this commit, so a push
    // that lands in between fails the merge instead of riding in unchecked.
    const headSha = await gitProvider.getPullRequestHeadSha(pr.number).catch(() => '')
    if (!headSha) {
      context.logger.warn(`⚠️ Not merging PR #${pr.number}: its current commit could not be read`)
      continue
    }
    let checks: 'success' | 'pending' | 'failure' | 'none' = 'none'
    if (settings.requireGreenCI && gitProvider.getPullRequestChecksState) {
      try {
        checks = await gitProvider.getPullRequestChecksState(pr.number)
      }
      catch (error) {
        context.logger.warn(`⚠️ Failed to inspect checks for PR #${pr.number}; treating as pending:`, error)
        checks = 'pending'
      }
    }

    if (settings.requireGreenCI && checks === 'none')
      context.logger.info(`🔀 PR #${pr.number} has no checks, so nothing shows it is safe to merge. Set pullRequest.autoMerge.requireGreenCI to false if this repository has no CI.`)

    // No checks is not a pass. A push made with GITHUB_TOKEN starts no
    // workflow, so a pull request can sit without checks in a repository
    // whose CI would have failed it.
    const ciGreen = checks === 'success'
    const decision = evaluateAutoMerge(
      {
        number: pr.number,
        title: pr.title,
        body: pr.body,
        head: pr.head,
        author: pr.author,
        labels: pr.labels,
        draft: pr.draft,
        isFromFork: pr.isFromFork,
      },
      context.config,
      ciGreen,
    )

    if (!decision.eligible) {
      context.logger.debug(`🔀 PR #${pr.number} not merged: ${decision.reason}`)
      continue
    }

    if (dryRun) {
      context.logger.info(`🔀 [DRY RUN] Would merge PR #${pr.number} (${decision.reason})`)
      merged.push(pr.number)
      continue
    }

    try {
      await gitProvider.mergePullRequest(pr.number, settings.strategy, headSha)
      context.logger.success(`🔀 Merged PR #${pr.number}: ${decision.reason}`)
      await context.events.emit('pr.merged', { number: pr.number, title: pr.title, strategy: settings.strategy })
      merged.push(pr.number)
    }
    catch (error) {
      context.logger.warn(`⚠️ Failed to merge PR #${pr.number}: ${error}`)
    }
  }

  return merged
}
