import type { GitProvider } from '../git/provider'
import type { RunContext } from '../run-context'
import type { FileChange, PullRequest, UpdateGroup, UpdateScanResult } from '../types'
import process from 'node:process'
import { findDashboard } from '../dashboard/find-dashboard'
import { renderWaiting, withWaitingSection } from '../dashboard/waiting'
import { outdatedLockFiles } from '../git/lock-files'
import { createProvider, resolveProviderToken, supports } from '../git/provider'
import { orderGroupsByPriority } from '../rules/policy'
import { onBaseBranch } from '../run-context'
import { BuddyError } from '../types'
import { generateAllFileUpdates } from '../updates/files'
import { baseBranchOf } from '../utils/base-branch'
import { formatError } from '../utils/errors'
import { evaluateAutoMergeForUpdates } from './auto-merge'
import { checkIfUpdatesMatch, isSimilarPRTitle } from './body'
import { generateCloseReason, retirePullRequest, shouldAutoClosePR } from './close'
import { branchFor, commitMessageFor, createPrGenerator, describeGroup, labelsFor, labelsForRefresh, metadataFor, prTitleFor } from './describe'
import { belongsToGroup, wasClosedByBuddy } from './lifecycle'
import { queueAutoMerge, withdrawAutoMerge } from './merge'
import { settleGroup } from './refresh'

/** How long after closing a pull request buddy may pick it up again. */
const REOPEN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Create pull requests for updates
 */
export async function createPullRequests(context: RunContext, scanResult: UpdateScanResult): Promise<void> {
  const prStartTime = Date.now()
  context.logger.info('Creating pull requests for updates...')

  try {
    // Check if repository is configured
    if (!context.config.repository)
      throw new BuddyError('Repository configuration required for PR creation. Configure repository.provider, repository.owner, repository.name in buddy.config.ts', 'REPOSITORY_REQUIRED')

    if (!context.config.repository.owner || !context.config.repository.name)
      throw new BuddyError('Repository owner and name are required for PR creation. Set them in buddy.config.ts or ensure GITHUB_REPOSITORY env var is available', 'REPOSITORY_REQUIRED')

    // Resolve primary token from explicit config, provider-specific env vars
    // (GitLab/Bitbucket/GitHub), or legacy BUDDY_BOT_TOKEN.
    // For GitHub, prefer GITHUB_TOKEN for github-actions[bot] attribution and
    // keep BUDDY_TOKEN separate for elevated workflow-file permissions.
    const providerName = context.config.repository.provider || 'github'
    const workflowToken = process.env.BUDDY_TOKEN || process.env.BUDDY_BOT_TOKEN
    const providerToken = context.config.repository.token?.trim()
      || resolveProviderToken(providerName)?.token
      || (providerName === 'github' ? workflowToken : undefined)
    if (!providerToken) {
      throw new BuddyError(
        providerName === 'github'
          ? 'GITHUB_TOKEN or BUDDY_TOKEN environment variable required for PR creation'
          : `${providerName.toUpperCase()}_TOKEN or BUDDY_TOKEN environment variable required for ${providerName} PR creation`,
        'TOKEN_REQUIRED',
      )
    }

    const primaryToken = providerToken
    const hasWorkflowPermissions = !!workflowToken

    if (workflowToken) {
      context.logger.info('✅ BUDDY_TOKEN detected - workflow file permissions enabled')
    }
    else if (providerName === 'github') {
      context.logger.info('ℹ️ No BUDDY_TOKEN — workflow file updates will be skipped')
    }

    // Primary token for API calls, optional workflow token for elevated
    // permissions. The factory decides which implementation to build.
    const gitProvider = await createProvider({
      provider: context.config.repository.provider,
      owner: context.config.repository.owner,
      name: context.config.repository.name,
      token: primaryToken,
      ...(workflowToken ? { workflowToken } : {}),
      ...(context.config.repository.apiUrl ? { apiUrl: context.config.repository.apiUrl } : {}),
    }, { logger: context.logger, projectPath: context.projectPath })

    // Initialize PR generator with config
    const prGenerator = await createPrGenerator(context)

    // Rate limiting: cap the number of PRs created per run to prevent flooding
    const maxPRsPerRun = context.config.maxPRsPerRun ?? 10
    let prsCreatedThisRun = 0
    const waiting: UpdateGroup[] = []

    // Ordered before the cap, not after: a `prPriority` that only reordered
    // the PRs that already fit would not do the one thing it is for.
    const orderedGroups = orderGroupsByPriority(context, scanResult.groups)

    const failedGroups: { name: string, error: unknown }[] = []

    const baseBranch = await baseBranchOf(context.config, context.projectPath)

    await onBaseBranch(context, async (snapshot) => {
      // Process each group
      for (const group of orderedGroups) {
        try {
          const groupStartTime = Date.now()
          context.logger.info(`Creating PR for group: ${group.name} (${group.updates.length} updates)`)

          // (#1359) Groups that only touch .github/workflows/* require BUDDY_TOKEN
          // with the `workflow` scope — GITHUB_TOKEN can't push to workflow files,
          // and the PR-creation API call also fails ("GitHub Actions is not permitted
          // to create or approve pull requests"). Without elevated permissions, the
          // run would create a branch + empty commit and then fail to open the PR,
          // leaving an orphan. Detect-and-skip so no branch ops happen.
          const isWorkflowOnlyGroup = group.updates.length > 0
            && group.updates.every(u => u.file.includes('.github/workflows/'))
          if (isWorkflowOnlyGroup && !hasWorkflowPermissions) {
            context.logger.warn(`⚠️ Skipping group ${group.name} — workflow-file updates require BUDDY_TOKEN with the workflow scope`)
            continue
          }

          // The previous group's lockfile tools wrote to the snapshot.
          await snapshot.reset()

          const openPRs = await gitProvider.getPullRequests('open')
          const branchName = branchFor(group, openPRs)
          const isSimilarTitle = (existing: string, title: string): boolean => isSimilarPRTitle(existing, title)
          const existingPR = openPRs.find(pr =>
            belongsToGroup(pr, group, { branch: branchName, title: prTitleFor(context, group) }, isSimilarTitle))

          if (existingPR) {
            context.logger.info(`🔄 Found existing PR #${existingPR.number}: ${existingPR.title}`)

            if (shouldAutoClosePR(context, existingPR, group.updates, snapshot.path)) {
              context.logger.info(`🔒 Auto-closing PR #${existingPR.number} due to config change`)
              await retirePullRequest(
                context,
                gitProvider,
                existingPR,
                generateCloseReason(existingPR, snapshot.path),
                'no longer produced by the current configuration',
              )
              continue
            }
          }

          const settled = await settleGroup(context, group, scanResult, gitProvider, existingPR)
          if (!settled) {
            context.logger.info(`🔕 Every update in ${group.name} was turned down, skipping`)
            continue
          }

          const fileUpdates = await generateAllFileUpdates(context, settled.updates, snapshot.path)
          // (#1360) For pantry/pkgx-style deps there may legitimately be none
          // (no JS lock/yaml writer for that dep type). Checked before any
          // branch is touched.
          if (fileUpdates.length === 0) {
            context.logger.info(`ℹ️ No file changes for group ${group.name}, skipping — leaving branches untouched`)
            continue
          }

          const title = prTitleFor(context, settled)

          // Everything a pull request says and commits, worked out once and only
          // when one is actually going to be written: release notes cost API
          // calls and a major analysis costs tokens, and most runs find an open
          // pull request that already carries these updates.
          let description: Promise<{ prBody: string, draft: boolean, changes: FileChange[] }> | undefined
          const describe = () => description ??= describeGroup(context, settled, fileUpdates, prGenerator)

          const refresh = async (pr: PullRequest): Promise<void> => {
            const { prBody } = await describe()
            await gitProvider.updatePullRequest(pr.number, {
              title,
              body: prBody,
              labels: labelsForRefresh(context, pr, settled, prGenerator),
              ...metadataFor(context, settled),
            })
            await context.events.emit('pr.updated', { number: pr.number, title, url: pr.url })
            context.logger.info(`🔗 ${pr.url}`)
          }

          if (existingPR) {
            // A mark left from when buddy closed it goes with the next rewrite.
            const isCurrent = checkIfUpdatesMatch(existingPR.body, settled.updates) && !wasClosedByBuddy(existingPR)

            // Matching updates are not enough: a pull request whose manifests
            // changed without the lock files they require (opened before
            // pantry.lock was regenerated, say) fails CI until refreshed.
            let missing: string[] = []
            if (isCurrent && gitProvider.getPullRequestFiles) {
              try {
                const { missingLockFiles } = await import('../utils/lock-file')
                missing = missingLockFiles(await gitProvider.getPullRequestFiles(existingPR.number), snapshot.path)
              }
              catch (error) {
                context.logger.warn(`⚠️ Could not list the files of PR #${existingPR.number}; trusting it: ${formatError(error)}`)
              }
              // One that comes out the same has nothing to add: waiting for it
              // to change would refresh the same pull request on every run.
              missing = await outdatedLockFiles(missing, fileUpdates, snapshot)
            }

            if (isCurrent && missing.length === 0) {
              context.logger.info(`✅ Existing PR has the same updates, skipping creation`)
              continue
            }
            if (missing.length > 0)
              context.logger.info(`🔒 PR #${existingPR.number} has the same updates but does not regenerate ${missing.join(', ')}; refreshing it`)

            const { changes } = await describe()

            // Always recreated from base, even when the content is identical:
            // that is what picks up fixes made on the base since. The full
            // file list goes along either way, because an empty commit would
            // leave the branch equal to base and GitHub closes such a PR.
            const { hasBranchDifferences } = await import('../utils/git')
            const changed = await hasBranchDifferences(changes, existingPR.head, context.projectPath)
            // Before the push, so that nothing merges on the old decision.
            const decision = evaluateAutoMergeForUpdates(settled.updates, existingPR.labels, context.config, existingPR.draft)
            if (!decision.eligible)
              await withdrawAutoMerge(context, gitProvider, existingPR, decision.reason)
            await gitProvider.commitChanges(existingPR.head, commitMessageFor(context, settled, changed ? '(updated)' : '(rebased)'), changes, baseBranch)
            await refresh(existingPR)
            context.logger.success(`✅ Updated existing PR #${existingPR.number}: ${title}`)
            continue
          }

          // Rate limit: stop creating new PRs if we've hit the cap for this run
          if (prsCreatedThisRun >= maxPRsPerRun) {
            // Only opening is limited: what comes after may be open already.
            context.logger.warn(`⏳ ${group.name} waits for the next run: this one opened ${prsCreatedThisRun} pull request(s), the most maxPRsPerRun allows`)
            waiting.push(settled)
            continue
          }

          // One buddy closed itself, because the update looked done or the
          // configuration ruled it out, is picked up again rather than
          // duplicated. One a person closed never is. A provider that cannot
          // reopen has nothing to look for.
          if (supports(gitProvider, 'reopenPullRequests', 'reopenPullRequest')) {
            const retired = (await gitProvider.getPullRequests('closed')).find(pr => pr.state === 'closed'
              && !pr.mergedAt
              && wasClosedByBuddy(pr)
              && Date.now() - pr.updatedAt.getTime() < REOPEN_WINDOW_MS
              && belongsToGroup(pr, settled, { branch: branchName, title }, isSimilarTitle))

            if (retired) {
              try {
                context.logger.info(`🔄 Reopening PR #${retired.number}, which Buddy closed earlier`)
                // GitHub only reopens a pull request whose own branch exists.
                if (!(await gitProvider.branchExists(retired.head)))
                  await gitProvider.createBranch(retired.head, baseBranch)
                const { changes } = await describe()
                await gitProvider.commitChanges(retired.head, commitMessageFor(context, settled, '(reopened)'), changes, baseBranch)
                await gitProvider.reopenPullRequest!(retired.number)
                await refresh(retired)
                context.logger.success(`✅ Reopened and updated PR #${retired.number}: ${title}`)
                continue
              }
              catch (reopenError) {
                context.logger.warn(`⚠️ Could not reopen PR #${retired.number}, opening a new one:`, reopenError)
              }
            }
          }

          // A failed reopen can leave the branch behind, restored.
          if (!(await gitProvider.branchExists(branchName)))
            await gitProvider.createBranch(branchName, baseBranch)

          const { prBody, draft, changes } = await describe()
          context.logger.info(`📝 Generated ${changes.length} file changes for ${group.name}`)

          // Commit changes (Renovate-style: branch is created from base, changes applied fresh)
          await gitProvider.commitChanges(branchName, commitMessageFor(context, settled), changes, baseBranch)

          const labels = labelsFor(context, settled, prGenerator)
          const pr = await gitProvider.createPullRequest({
            title,
            body: prBody,
            head: branchName,
            base: baseBranch,
            // A migration a maintainer must check should not look finished.
            draft,
            labels,
            ...metadataFor(context, settled),
          })

          prsCreatedThisRun++
          context.logger.success(`✅ Created PR #${pr.number}: ${pr.title} (${prsCreatedThisRun}/${maxPRsPerRun} this run)`)
          context.logger.info(`🔗 ${pr.url}`)

          await context.events.emit('pr.created', {
            number: pr.number,
            title: pr.title,
            url: pr.url,
            packages: settled.updates.map(update => update.name),
          })

          await queueAutoMerge(context, gitProvider, pr, settled.updates, labels)

          const groupDuration = Date.now() - groupStartTime
          context.logger.info(`⏱️  Total group processing took ${groupDuration}ms`)
        }
        catch (error) {
          // The same gap as a workflow-only group with no BUDDY_TOKEN (#1359),
          // discovered at push time: the token exists but may not write
          // workflows. Skipped with the remedy, like that case, rather than
          // failing every scheduled run until someone changes a permission.
          if (error instanceof Error && error.name === 'WorkflowPermissionError') {
            context.logger.warn(`⚠️ Skipping group ${group.name}: ${error.message}`)
            continue
          }
          context.logger.error(`❌ Failed to create PR for group ${group.name}:`, error)
          failedGroups.push({ name: group.name, error })
        }
      }
    })

    await recordWaiting(context, gitProvider, waiting, maxPRsPerRun)

    const totalPRDuration = Date.now() - prStartTime

    // One group failing should not stop the others, but it must not end in a
    // success either: a run that reports "completed" while every PR was
    // refused leaves a repository silently out of date for months.
    if (failedGroups.length > 0) {
      const reasons = failedGroups.map(failure => `${failure.name}: ${formatError(failure.error)}`).join('\n  ')
      throw new Error(`Could not create pull requests for ${failedGroups.length} of ${orderedGroups.length} group(s):\n  ${reasons}`)
    }

    context.logger.success(`✅ Completed PR creation for ${scanResult.groups.length} group(s) in ${totalPRDuration}ms`)
  }
  catch (error) {
    context.logger.error('Failed to create pull requests:', error)
    throw error
  }
}

/** Show on the dashboard, when there is one, which updates a run had no room for. */
export async function recordWaiting(context: RunContext, gitProvider: GitProvider, waiting: UpdateGroup[], limit: number): Promise<void> {
  if (context.config.dashboard?.enabled === false || !gitProvider.capabilities().issues)
    return

  try {
    const dashboard = await findDashboard(gitProvider, context.config, context.logger)
    if (!dashboard)
      return
    const body = withWaitingSection(dashboard.body, renderWaiting(waiting, limit))
    if (body !== dashboard.body)
      await gitProvider.updateIssue(dashboard.number, { body })
  }
  catch (error) {
    context.logger.warn(`⚠️ Could not list the waiting updates on the dashboard: ${formatError(error)}`)
  }
}
