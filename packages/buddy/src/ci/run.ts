/**
 * Repair a failing run, from wherever the request came from.
 *
 * The CLI had this inline, which was fine while it was the only caller. The
 * `@buddy fix-ci` comment needs the same sequence — resolve a run, read its
 * log, diagnose, report, count the attempt — and a second copy would drift
 * from the first the way the two review paths did.
 */
import { neutralizeMarkers } from '../review/marker'
import { emitEvent } from '../events'
import type { PullRequest } from '../types'
import type { BuddyConfig } from '../types'
import type { GitProvider } from '../git/provider'
import type { Logger } from '../utils/logger'
import type { ChangedEntry } from '../agent/changes'
import type { FailureKind } from './classify'
import { findPullRequest } from '../git/lookup'
import { assertSupports, supports } from '../git/provider'
import { baseBranchOf } from '../utils/base-branch'
import { formatError } from '../utils/errors'
import { getDefaultLogger } from '../utils/logger'
import { parseFixAttempts, upsertFixAttempts } from './attempts'
import { failsOnBaseBranch, latestFailurePerWorkflow } from './base'
import { attemptFix } from './fix'

/** Inputs to a repair run. */
export interface RunFixCiOptions {
  config: BuddyConfig
  provider: GitProvider
  /** Run to diagnose; resolved from the pull request when absent */
  runId?: number
  /** Pull request to report on, and where the attempt counter lives */
  prNumber?: number
  /** Diagnose and report without changing anything */
  dryRun?: boolean
  /** Diagnose without repairing, because the caller has nowhere to repair */
  analysisOnly?: boolean
  /** Directory repairs run in */
  workspace?: string
  logger?: Logger
}

/**
 * Find the run a pull request is currently red on.
 *
 * Restricted to the head commit deliberately. A branch keeps its old runs, and
 * diagnosing one from three pushes ago would produce a confident report about
 * a failure somebody already fixed.
 *
 * @param provider - Provider to read runs from
 * @param pr - The pull request in question
 * @param logger - Optional logger
 * @returns The failing run's id, or `null` when nothing at the head has failed
 */
async function resolveFailingRun(
  provider: GitProvider,
  pr: PullRequest,
  logger: Logger,
): Promise<number | null> {
  if (!supports(provider, 'ciRuns', 'listWorkflowRuns'))
    return null

  try {
    const headSha = await provider.getPullRequestHeadSha(pr.number)
    const runs = await provider.listWorkflowRuns(pr.head, { status: 'completed', limit: 30 })
    const atHead = headSha ? runs.filter(run => run.headSha === headSha) : runs

    return latestFailurePerWorkflow(atHead)[0]?.id ?? null
  }
  catch (error) {
    logger.debug(`Could not resolve the failing run for #${pr.number}: ${formatError(error)}`)
    return null
  }
}

/**
 * Diagnose a failing run and repair it when the fix is clear.
 *
 * Shared by `buddy fix-ci` and the `@buddy fix-ci` comment so both resolve the
 * run, apply the anti-loop guard and report the same way.
 *
 * @param options - Repository context and repair settings
 * @returns A short status line describing what happened
 * @example
 * ```ts
 * const status = await runFixCi({ config, provider, prNumber: 128 })
 * ```
 */
export async function runFixCi(options: RunFixCiOptions): Promise<string> {
  const logger = options.logger ?? getDefaultLogger()
  const { config, provider } = options
  const workspace = options.workspace ?? process.cwd()

  assertSupports(provider, 'ciLogs', 'getWorkflowRunLogs', 'reading CI logs')

  // The pull request carries the attempt counter, so it is fetched before
  // anything else that might spend one.
  let pullRequest: PullRequest | undefined
  if (options.prNumber) {
    pullRequest = await findPullRequest(provider, options.prNumber, 'all')
    if (!pullRequest)
      throw new Error(`Pull request #${options.prNumber} was not found`)
    // It can be merged while its checks are still running, which is no failure.
    if (pullRequest.state !== 'open')
      return `Pull request #${options.prNumber} is ${pullRequest.state}, so there is nothing to repair.`
  }

  const runId = options.runId
    ?? (pullRequest ? await resolveFailingRun(provider, pullRequest, logger) : null)

  if (!runId) {
    if (!pullRequest)
      throw new Error('No run to diagnose. Pass --run-id, or --pr to look for the failing run of a pull request')
    return 'Nothing is failing at the head of this pull request, so there is nothing to diagnose.'
  }

  const log = await provider.getWorkflowRunLogs(runId)
  if (!log) {
    logger.warn(`⚠️ Could not read the logs for run ${runId}; nothing to diagnose`)
    return `Could not read the logs for run ${runId}. They may have expired.`
  }

  const { attempts: priorAttempts = 0, reruns: priorReruns = 0 } = parseFixAttempts(pullRequest?.body) ?? {}
  const baseBranch = pullRequest?.base || await baseBranchOf(config, workspace)

  // Capability-gated rather than assumed: a provider that cannot read a run
  // history still gets the full diagnosis, it just cannot tell an inherited
  // failure from a new one.
  const canReadRuns = supports(provider, 'ciRuns', 'listWorkflowRuns')
  const canRerun = supports(provider, 'ciRuns', 'rerunWorkflowRun')

  // A repair is committed on top of what is checked out. Anywhere but the head
  // of the branch, that would push unrelated commits onto it, or be refused.
  // The branch of a fork is not in this repository, but one of the same name
  // can be: pushing there would land the fork's commits on it.
  const isFromFork = pullRequest?.isFromFork === true
  if (isFromFork)
    logger.warn(`⚠️ #${options.prNumber} comes from a fork, whose branch cannot be pushed to; diagnosing without repairing`)
  const analysisOnly = Boolean(options.analysisOnly)
    || isFromFork
    || Boolean(pullRequest && !options.dryRun && !await isAtHeadOf(provider, pullRequest, workspace, logger))

  const { createAiClient } = await import('../ai')
  const { testCommandOf } = await import('../agent/stacked')

  const outcome = await attemptFix({
    log,
    priorAttempts,
    priorReruns,
    workspace,
    baseBranch,
    ...(pullRequest?.head ? { branch: pullRequest.head } : {}),
    // The agent edits files. Where there is no branch to edit, it must not run
    // at all rather than run against whatever happens to be checked out.
    ai: analysisOnly ? null : createAiClient(config, logger),
    ...(config.ai?.allowUnisolatedCommands ? { allowUnisolatedCommands: true } : {}),
    testCommand: testCommandOf(config),
    ...(options.prNumber ? { repairCommand: `buddy fix-ci --run-id ${runId} --pr ${options.prNumber}` } : {}),
    logger,
    dryRun: Boolean(options.dryRun),
    analysisOnly,
    ...(canReadRuns
      ? {
          checkBase: (kind: FailureKind) => failsOnBaseBranch(
            {
              listWorkflowRuns: (branch, listOptions) => provider.listWorkflowRuns!(branch, listOptions),
              getWorkflowRunLogs: id => provider.getWorkflowRunLogs!(id),
            },
            baseBranch,
            kind,
            logger,
          ),
        }
      : {}),
    ...(canRerun ? { rerun: () => provider.rerunWorkflowRun!(runId) } : {}),
    ...(analysisOnly
      ? {}
      : {
          regenerateLockfile: () => regenerateLockfile(workspace, baseBranch, logger, pullRequest?.head),
          publish: changes => publishFix(changes, { workspace, baseBranch, logger, ...(pullRequest ? { branch: pullRequest.head } : {}) }),
        }),
  })

  logger.info(`\n${outcome.report}\n`)

  if (options.prNumber && !options.dryRun) {
    // One failure being on the base branch too says nothing about the next one.
    const notice = outcome.notice && `${outcome.notice} ${outcome.failure.kind}`
    // Somebody who asks gets an answer; a workflow that runs on every failure
    // need not repeat one that has not changed.
    if (!notice || options.analysisOnly || !await hasNotice(provider, options.prNumber, notice, logger)) {
      const marker = notice ? `\n${noticeMarker(notice)}` : ''
      await provider.createComment(options.prNumber, `${neutralizeMarkers(outcome.report)}${marker}`)
    }

    // Only what changed something counts. A diagnosis can be asked for as often
    // as somebody likes without using up the repairs.
    const isRepair = outcome.action === 'mechanical-fix' || outcome.action === 'agent-fix'
    if ((isRepair || outcome.reran) && pullRequest) {
      try {
        // Re-fetch the latest PR body before upserting so concurrent edits are not clobbered.
        const fresh = await findPullRequest(provider, pullRequest.number).catch(() => undefined)
        const latestBody = fresh?.body ?? pullRequest.body
        const latest = parseFixAttempts(latestBody)

        await provider.updatePullRequest(options.prNumber, {
          body: upsertFixAttempts(
            latestBody,
            Math.max(priorAttempts, latest?.attempts ?? 0) + (isRepair ? 1 : 0),
            Math.max(priorReruns, latest?.reruns ?? 0) + (outcome.reran ? 1 : 0),
          ),
        })
      }
      catch (error) {
        logger.warn(`Could not record the fix attempt on PR #${options.prNumber}: ${formatError(error)}`)
      }
    }
  }

  await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'fixci.completed', {
    ...(options.prNumber ? { number: options.prNumber } : {}),
    action: outcome.action,
    fixed: outcome.fixed,
  })

  return `${outcome.action}${outcome.fixed ? ' (fixed)' : ''}`
}

const noticeMarker = (notice: string): string => `<!-- buddy:fix-ci-notice ${notice} -->`

/** Whether Buddy already said this on the pull request, or may have. */
async function hasNotice(provider: GitProvider, prNumber: number, notice: string, logger: Logger): Promise<boolean> {
  try {
    const own = await provider.listOwnComments?.(prNumber) ?? []
    return own.some(body => body.trimEnd().endsWith(noticeMarker(notice)))
  }
  catch (error) {
    logger.warn(`⚠️ Not commenting on #${prNumber}, because its earlier comments could not be read: ${formatError(error)}`)
    return true
  }
}

/** Whether the workspace has the pull request's latest commit checked out. */
async function isAtHeadOf(provider: GitProvider, pr: PullRequest, workspace: string, logger: Logger): Promise<boolean> {
  const { runGit } = await import('../utils/git')
  try {
    const [head, checkedOut] = await Promise.all([
      provider.getPullRequestHeadSha(pr.number),
      runGit(['rev-parse', '--verify', 'HEAD'], workspace),
    ])
    if (head === checkedOut.trim())
      return true
    logger.warn(`⚠️ ${workspace} is not at the head of ${pr.head}; diagnosing without repairing`)
  }
  catch (error) {
    logger.warn(`⚠️ Could not compare the checkout with ${pr.head}; diagnosing without repairing: ${formatError(error)}`)
  }
  return false
}

/** The branch a repair goes to, unless that is the one everybody builds on. */
async function repairBranch(workspace: string, baseBranch: string, logger: Logger, branch?: string): Promise<string | undefined> {
  const { runGit } = await import('../utils/git')
  const target = branch ?? (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], workspace)).trim()
  if (target !== baseBranch)
    return target
  logger.warn(`⚠️ Not pushing a repair straight to ${baseBranch}`)
}

/** Commit an agent's changes, lock files included, and push them to the branch under repair. */
async function publishFix(
  changes: { entries: ChangedEntry[], commit: string },
  context: { workspace: string, baseBranch: string, branch?: string, logger: Logger },
): Promise<boolean> {
  const { workspace, baseBranch, logger } = context
  const { missingLockFiles, regenerateLockFiles } = await import('../utils/lock-file')
  const { commitAndPush } = await import('../utils/git')
  const paths = changes.entries.map(entry => entry.path)

  try {
    const branch = await repairBranch(workspace, baseBranch, logger, context.branch)
    if (!branch)
      return false

    if (missingLockFiles(paths, workspace).length > 0) {
      const { assertSafeToInstall } = await import('../agent/changes')
      await assertSafeToInstall(workspace, changes.commit, changes.entries)
      const { lockFiles, failures } = await regenerateLockFiles(paths, workspace)
      if (failures.length > 0)
        throw new Error(`Could not regenerate the lock files: ${failures.join('; ')}`)
      paths.push(...lockFiles)
    }

    return await commitAndPush(paths, 'fix: repair the failing CI run', workspace, branch, { onto: changes.commit })
  }
  catch (error) {
    logger.warn(`⚠️ Could not push the repair: ${formatError(error)}`)
    return false
  }
}

/**
 * Regenerate every lock file in the workspace and land the result.
 *
 * @param workspace - Directory to regenerate in
 * @param baseBranch - Branch that only changes through pull requests
 * @param logger - Logger for per-manager failures
 * @param branch - Optional PR head branch to push to explicitly
 * @returns What was rewritten, and whether it reached the branch
 */
async function regenerateLockfile(
  workspace: string,
  baseBranch: string,
  logger: Logger,
  branch?: string,
): Promise<{ regenerated: boolean, pushed: boolean, unsupported?: boolean }> {
  const { regenerateLockFile, detectRequiredPackageManagers, lockFileFor, hasLockFile } = await import('../utils/lock-file')
  const { commitAndPush } = await import('../utils/git')

  // Detection keys off the manifests a lock file is derived from, so a
  // repository with several ecosystems regenerates each of them. Only a
  // manager whose lock file the workspace actually has is repairable here.
  const managers = detectRequiredPackageManagers(['package.json', 'composer.json'], workspace)
    .filter(manager => hasLockFile(manager, workspace))

  if (managers.length === 0)
    return { regenerated: false, pushed: false, unsupported: true }

  const regeneratedPaths: string[] = []

  for (const manager of managers) {
    const result = await regenerateLockFile(manager, workspace)
    if (result.success) {
      const lockPath = lockFileFor(manager, workspace)
      if (lockPath)
        regeneratedPaths.push(lockPath)
    }
    else {
      logger.warn(`⚠️ ${result.message}`)
    }
  }

  if (regeneratedPaths.length === 0)
    return { regenerated: false, pushed: false }

  // Rewriting the file in a workspace that is about to be thrown away repairs
  // nothing. The job checked this branch out with credentials, so the commit
  // is a local one rather than a branch recreation.
  try {
    const target = await repairBranch(workspace, baseBranch, logger, branch)
    if (!target)
      return { regenerated: true, pushed: false }
    const pushed = await commitAndPush(
      regeneratedPaths,
      'fix(deps): regenerate the lock file\n\nThe lock file had drifted from the manifest, which failed CI.',
      workspace,
      target,
    )
    return { regenerated: true, pushed }
  }
  catch (error) {
    logger.warn(`⚠️ Could not push the regenerated lock file: ${formatError(error)}`)
    return { regenerated: true, pushed: false }
  }
}
