import type { CLI } from '@stacksjs/clapp'
import type { CLIOptions } from './shared'
import type { GitProvider } from '../../src/git/provider'
import type { BuddyConfig, UpdateScanResult } from '../../src/types'
import process from 'node:process'
import { version } from '../../package.json'
import { hasDashboardActions, parseDashboardActions, uncheckDashboardActions } from '../../src/dashboard/dashboard-actions'
import { findDashboard } from '../../src/dashboard/find-dashboard'
import { emitEvent } from '../../src/events'
import { findPullRequest } from '../../src/git/lookup'
import { assertSupports } from '../../src/git/provider'
import { isBuddyBranch } from '../../src/utils/branches'
import { formatError } from '../../src/utils/errors'
import { Logger } from '../../src/utils/logger'
import { resolveConfig, providerFor } from './shared'

// Helper function to check if rebase checkbox is checked
function checkRebaseCheckbox(body: string): boolean {
  // Look for the checked rebase checkbox pattern - handle both "rebase/retry" and "update/retry"
  // Note: The generated checkbox has a leading space (` - [x]`) so we use \s* to match optional whitespace
  const checkedPattern = /\s*-\s*\[x\]\s*<!--\s*rebase-check\s*-->.*(?:rebase|update)\/retry/i
  return checkedPattern.test(body)
}

/** What to say about each way a rebase can end. */
export const REBASE_OUTCOMES = {
  refreshed: 'Rebased, and brought the updates in it up to date.',
  current: 'Already up to date, so there was nothing to rebase.',
  unchanged: 'Rebasing would change no files, so the branch was left alone.',
} as const

/**
 * Bring one of Buddy's pull requests up to date.
 *
 * @param config - Resolved configuration
 * @param provider - Where the pull request is
 * @param number - The pull request
 * @param force - Go ahead even if its branch looks current
 * @returns How it ended
 * @throws {Error} When there is no such pull request, or it is not Buddy's
 */
export async function rebasePullRequest(config: BuddyConfig, provider: GitProvider, number: number, force = false): Promise<keyof typeof REBASE_OUTCOMES> {
  const pullRequest = await findPullRequest(provider, number)
  if (!pullRequest)
    throw new Error(`Could not find open pull request #${number}`)
  if (!isBuddyBranch(pullRequest.head))
    throw new Error(`#${number} is not a pull request of Buddy's (branch: ${pullRequest.head})`)

  const { Buddy } = await import('../../src/buddy')
  return await new Buddy(config).refreshPullRequest(provider, pullRequest, { force })
}

/** Commands that bring open pull requests up to date. */
export function registerRebaseCommands(cli: CLI): void {
  cli
    .command('rebase <pr-number>', 'Rebase/retry a pull request by recreating it with latest updates')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--force', 'Force rebase even if PR appears to be up to date')
    .example('buddy rebase 17')
    .example('buddy rebase 17 --verbose')
    .example('buddy rebase 17 --force')
    .action(async (prNumber: string, options: CLIOptions & { force?: boolean }) => {
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options)

      try {
        logger.info(`🔄 Rebasing/retrying PR #${prNumber}...`)

        // Check if repository is configured
        if (!config.repository) {
          logger.error('❌ Repository configuration required for PR operations')
          logger.info('Configure repository.provider, repository.owner, repository.name in buddy.config.ts')
          process.exit(1)
        }

        const gitProvider = await providerFor(config, 'PR operations', logger)
        const outcome = await rebasePullRequest(config, gitProvider, Number(prNumber), options.force)
        logger.success(REBASE_OUTCOMES[outcome])
        if (outcome === 'current')
          logger.info('💡 Use --force to rebase anyway')
      }
      catch (error) {
        logger.error('Rebase failed:', error)
        process.exit(1)
      }
    })

  cli
    .command('update-check', 'Check all open buddy PRs for rebase checkbox and auto-rebase if checked')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--dry-run', 'Check but don\'t actually rebase')
    .example('buddy update-check')
    .example('buddy update-check --verbose')
    .example('buddy update-check --dry-run')
    .action(async (options: CLIOptions) => {
      const { Buddy } = await import('../../src/buddy')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options)

      try {
        // Check if repository is configured
        if (!config.repository) {
          logger.error('❌ Repository configuration required for PR operations')
          logger.info('Configure repository.provider, repository.owner, repository.name in buddy.config.ts')
          process.exit(1)
        }

        const gitProvider = await providerFor(config, 'PR operations', logger)

        // Step 0: Read the dashboard issue's checkboxes. A maintainer ticking a
        // box there is the same request as ticking one in the PR itself, so the
        // two are resolved into a single set of branches before any rebasing.
        const dashboard = gitProvider.capabilities().issues
          ? await findDashboard(gitProvider, config, logger).catch((error) => {
              logger.warn(`⚠️ Could not load the dependency dashboard: ${formatError(error)}`)
              return null
            })
          : null
        const dashboardActions = parseDashboardActions(dashboard?.body)

        if (hasDashboardActions(dashboardActions)) {
          logger.info(`📋 Dashboard requests: ${dashboardActions.rebaseBranches.length} branch(es)`
            + `${dashboardActions.rebaseAll ? ', rebase all' : ''}`
            + `${dashboardActions.manualRun ? ', manual run' : ''}`)
        }

        const requestedBranches = new Set(dashboardActions.rebaseBranches)

        // Step 1: Check for rebase checkboxes using GitHub API (proper body access)
        logger.info('🔍 Checking for PRs with rebase checkbox enabled...')

        const buddy = new Buddy(config)
        let scan: UpdateScanResult | undefined
        let rebasedCount = 0
        let checkedPRs = 0
        // One step failing must not stop the others, and must not pass for
        // success either: the run fails once they have all had their turn.
        const failures: string[] = []
        const recordFailure = (step: string, error: unknown): void => {
          logger.error(`❌ Could not ${step}:`, error)
          failures.push(`${step}: ${formatError(error)}`)
        }

        try {
          // Get all open PRs via GitHub API to access the raw body
          const openPRs = await gitProvider.getPullRequests('open')

          // Filter to buddy PRs (branches starting with buddy/)
          const buddyPRs = openPRs.filter(pr => isBuddyBranch(pr.head))

          logger.info(`📋 Found ${buddyPRs.length} buddy PRs to check for rebase requests`)

          for (const pr of buddyPRs) {
            checkedPRs++
            const requestedFromDashboard = dashboardActions.rebaseAll || requestedBranches.has(pr.head)
            const hasRebaseChecked = checkRebaseCheckbox(pr.body || '') || requestedFromDashboard

            if (hasRebaseChecked) {
              logger.info(`🔄 PR #${pr.number} has rebase ${requestedFromDashboard ? 'requested from the dashboard' : 'checkbox checked'}`)

              if (options.dryRun) {
                logger.info(`🔍 [DRY RUN] Would rebase PR #${pr.number}`)
                rebasedCount++
              }
              else {
                logger.info(`🔄 Rebasing PR #${pr.number} via rebase command...`)

                try {
                  // Forced because a person ticked "rebase/retry": the up-to-date
                  // check would otherwise decline a branch whose updates still
                  // match. Every request shares one scan of the base branch.
                  scan ??= await buddy.scanBaseBranch()
                  await buddy.refreshPullRequest(gitProvider, pr, { scan, force: true })
                  rebasedCount++

                  logger.success(`✅ Successfully rebased PR #${pr.number}`)
                }
                catch (rebaseError) {
                  recordFailure(`rebase PR #${pr.number}`, rebaseError)
                }
              }
            }
          }

          if (rebasedCount > 0) {
            logger.success(`✅ ${options.dryRun ? 'Would rebase' : 'Successfully rebased'} ${rebasedCount} PR(s)`)
          }
          else if (checkedPRs > 0) {
            logger.info('📋 No PRs have rebase checkbox enabled')
          }
        }
        catch (error) {
          recordFailure('check for rebase requests', error)
        }

        // Step 1b: Clear the dashboard checkboxes and honour a manual run
        // request. Unticking happens whether or not the rebases succeeded —
        // leaving a box ticked would replay the same request every run.
        if (hasDashboardActions(dashboardActions) && dashboard) {
          if (options.dryRun) {
            logger.info('🔍 [DRY RUN] Would clear dashboard checkboxes')
          }
          else {
            try {
              await gitProvider.updateIssue(dashboard.number, {
                body: uncheckDashboardActions(dashboard.body || ''),
              })
              logger.success('✅ Cleared dashboard checkboxes')
            }
            catch (error) {
              recordFailure('clear the dashboard checkboxes', error)
            }
          }

          if (dashboardActions.manualRun) {
            logger.info('🔄 Dashboard requested a full update run...')
            if (options.dryRun) {
              logger.info('🔍 [DRY RUN] Would run a full scan and create PRs')
            }
            else {
              try {
                const scanResult = scan ??= await buddy.scanBaseBranch()
                if (scanResult.updates.length > 0)
                  await buddy.createPullRequests(scanResult)
                else
                  logger.info('✅ No updates found during the requested run')
              }
              catch (error) {
                recordFailure('run the requested update', error)
              }
            }
          }
        }

        // Step 2: Check for satisfied PRs (dependencies already at target version)
        logger.info('\n✅ Checking for PRs with satisfied dependencies...')
        try {
          await buddy.checkAndCloseSatisfiedPRs(gitProvider, !!options.dryRun)
        }
        catch (error) {
          recordFailure('check for satisfied PRs', error)
        }

        // Step 3: Check for obsolete PRs (composer files removed, etc.)
        logger.info('\n🔍 Checking for obsolete PRs due to removed dependency files...')
        try {
          await buddy.checkAndCloseObsoletePRs(gitProvider, !!options.dryRun)
        }
        catch (error) {
          recordFailure('check for obsolete PRs', error)
        }

        // Step 4: Merge PRs that qualify for auto-merge and have green checks.
        // Repositories without required checks can't use GitHub's own queue, so
        // the decision is re-made here now that check results exist.
        let mergedCount = 0
        try {
          const merged = await buddy.mergeEligiblePullRequests(!!options.dryRun)
          mergedCount = merged.length

          if (mergedCount > 0)
            logger.success(`🔀 ${options.dryRun ? 'Would merge' : 'Merged'} ${mergedCount} PR(s)`)
        }
        catch (error) {
          recordFailure('process auto-merge', error)
        }

        // Step 5: Run branch cleanup (uses local git commands, no API calls)
        logger.info('\n🧹 Running branch cleanup...')
        assertSupports(gitProvider, 'branchHousekeeping', 'cleanupStaleBranches', 'branch cleanup')
        const result = await gitProvider.cleanupStaleBranches(2, !!options.dryRun)

        if (options.dryRun) {
          logger.info(`🔍 [DRY RUN] Would delete ${result.deleted.length} stale branches`)
        }
        else {
          logger.success(`🎉 Cleanup complete: ${result.deleted.length} branches deleted, ${result.failed.length} failed`)
        }

        // Summary
        if (rebasedCount > 0 || mergedCount > 0 || result.deleted.length > 0) {
          logger.success(`\n🎉 Update-check complete: ${rebasedCount} PR(s) rebased, ${mergedCount} merged, ${result.deleted.length} branches cleaned`)
        }

        if (result.failed.length > 0)
          failures.push(`delete ${result.failed.length} stale branch(es): ${result.failed.join(', ')}`)
        if (failures.length > 0)
          throw new Error(`${failures.length} step(s) failed:\n  ${failures.join('\n  ')}`)
      }
      catch (error) {
        logger.error('update-check failed:', error)
        await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'run.failed', { command: 'update-check', error: error instanceof Error ? error.message : String(error) })
        process.exit(1)
      }
    })
}
