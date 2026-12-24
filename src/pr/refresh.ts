import type { GitProvider } from '../git/provider'
import type { RunContext } from '../run-context'
import type { PackageUpdate, PullRequest, UpdateGroup, UpdateScanResult } from '../types'
import type { CarriedUpdate } from './lifecycle'
import { isHeld } from '../rules/policy'
import { onBaseBranch } from '../run-context'
import { scanBaseBranch } from '../scanner/base-scan'
import { generateAllFileUpdates } from '../updates/files'
import { baseBranchOf } from '../utils/base-branch'
import { formatError } from '../utils/errors'
import { evaluateAutoMergeForUpdates } from './auto-merge'
import { carriedBy, checkIfUpdatesMatch, extractPackageUpdatesFromPRBody } from './body'
import { commitMessageFor, createPrGenerator, describeGroup, labelsForRefresh, prTitleFor } from './describe'
import { completeGroup, declinedPullRequests, isDeclined, saysClosedByBuddy, withoutHeld, withUpdates } from './lifecycle'
import { withdrawAutoMerge } from './merge'
import { findGroupForPullRequest, parseManifest } from './pr-manifest'

/**
 * Recreate an open pull request from the current base branch.
 *
 * @param gitProvider - Provider the pull request lives on
 * @param pr - Pull request to refresh
 * @param options - What to refresh from
 * @param options.scan - Scan of the base branch; taken when not given
 * @param options.force - Refresh even when nothing about it is out of date
 * @returns What happened: `refreshed`, `current` when it needed nothing, or
 * `unchanged` when its group no longer produces any file change
 * @throws {Error} When no update group corresponds to the pull request
 */
export async function refreshPullRequest(
  context: RunContext,
  gitProvider: GitProvider,
  pr: PullRequest,
  options: { scan?: UpdateScanResult, force?: boolean } = {},
): Promise<'refreshed' | 'current' | 'unchanged'> {
  const scan = options.scan ?? await scanBaseBranch(context)
  // A manifest that had to drop rows names only some of its packages, and
  // matching on a partial set could pick a different group.
  const packages = parseManifest(pr.body)?.truncated ? [] : extractPackageUpdatesFromPRBody(pr.body)
  const findGroup = (groups: UpdateGroup[]): UpdateGroup | undefined =>
    findGroupForPullRequest(groups, pr.body, packages.map(update => update.name))
  // The configured strategy may be narrower than that of the run that opened it.
  const found = findGroup(scan.groups) ?? findGroup(await scan.atStrategy?.('all') ?? [])
  const group = found && await settleGroup(context, found, scan, gitProvider, pr)
  if (!group) {
    throw new Error(
      `No current update group matches PR #${pr.number}. Its updates may have landed already, or the grouping changed. `
      + `Run 'buddy update' to open whatever is still needed, then close this one. Available groups: ${scan.groups.map(candidate => candidate.name).join(', ') || 'none'}`,
    )
  }

  const baseBranch = await baseBranchOf(context.config, context.projectPath)
  if (!options.force && checkIfUpdatesMatch(pr.body, group.updates)) {
    // Matching versions say nothing about the branch itself: one cut from an
    // older base can fail CI for reasons long since fixed there.
    const isBehind = await gitProvider.isBranchBehind?.(pr.head, baseBranch).catch(() => false) ?? false
    if (!isBehind)
      return 'current'
    context.logger.info(`🔄 ${pr.head} is behind ${baseBranch}; rebasing`)
  }

  return onBaseBranch(context, async (snapshot) => {
    const fileUpdates = await generateAllFileUpdates(context, group.updates, snapshot.path)
    if (fileUpdates.length === 0) {
      // Committing nothing would leave the branch level with its base, which
      // GitHub reads as merged. Only the checkbox is cleared, so the next
      // run does not try again.
      await gitProvider.updatePullRequest(pr.number, { body: pr.body.replaceAll('- [x] <!-- rebase-check -->', '- [ ] <!-- rebase-check -->') })
      return 'unchanged'
    }

    const { prBody, changes } = await describeGroup(context, group, fileUpdates, await createPrGenerator(context))
    const decision = evaluateAutoMergeForUpdates(group.updates, pr.labels, context.config, pr.draft)
    if (!decision.eligible)
      await withdrawAutoMerge(context, gitProvider, pr, decision.reason)
    await gitProvider.commitChanges(pr.head, commitMessageFor(context, group, '(rebased)'), changes, baseBranch)

    const title = prTitleFor(context, group)
    await gitProvider.updatePullRequest(pr.number, { title, body: prBody, labels: labelsForRefresh(context, pr, group) })
    await context.events.emit('pr.updated', { number: pr.number, title, url: pr.url })
    return 'refreshed'
  })
}

/**
 * Work out which updates a group's pull request should carry.
 *
 * Adds what the open one already has and this run did not look for, and
 * leaves out what somebody turned down by closing an earlier one.
 *
 * @returns The group to propose, or null when nothing is left of it
 */
export async function settleGroup(
  context: RunContext,
  group: UpdateGroup,
  scan: UpdateScanResult,
  gitProvider: GitProvider,
  openPR?: PullRequest,
): Promise<UpdateGroup | null> {
  const carried = openPR ? carriedBy(openPR) : []
  const complete = withoutHeld(
    scan.atStrategy ? await completeGroup(group, carried, scan.atStrategy) : group,
    carried,
    update => isHeld(context, update),
  )

  // An open pull request that already says all of this has nothing to ask.
  if (openPR && checkIfUpdatesMatch(openPR.body, complete.updates))
    return complete

  const declined = await declinedAmong(context, complete.updates, gitProvider)
  const updates = complete.updates.filter((update) => {
    // One reopened later is wanted again, whatever was closed before it.
    if (!isDeclined(update, declined) || isDeclined(update, carried))
      return true
    context.logger.info(`🔕 Leaving out ${update.name} ${update.newVersion}: a pull request with it was closed. Reopen that one to get it back`)
    return false
  })

  if (updates.length === 0)
    return null
  return updates.length === complete.updates.length ? complete : withUpdates(complete, updates)
}

/** Updates that people turned down by closing a pull request that had one of these. */
export async function declinedAmong(context: RunContext, updates: PackageUpdate[], gitProvider: GitProvider): Promise<CarriedUpdate[]> {
  const declined: CarriedUpdate[] = []
  for (const pr of declinedPullRequests(await gitProvider.getPullRequests('closed'))) {
    const carried = carriedBy(pr)
    if (updates.some(update => isDeclined(update, carried)) && !await closedByOlderBuddy(context, pr.number, gitProvider))
      declined.push(...carried)
  }
  return declined
}

export function closedByOlderBuddy(context: RunContext, prNumber: number, gitProvider: GitProvider): Promise<boolean> {
  const known = context.olderClosures.get(prNumber)
  if (known)
    return known
  const answer = (gitProvider.listOwnComments?.(prNumber) ?? Promise.resolve([])).then(saysClosedByBuddy, (error) => {
    context.logger.warn(`⚠️ Could not tell who closed PR #${prNumber}; taking it as declined: ${formatError(error)}`)
    return false
  })
  context.olderClosures.set(prNumber, answer)
  return answer
}
