import type { GitProvider } from './git/provider'
import type { RunContext } from './run-context'
import type { BuddyConfig, Issue, PackageUpdate, PullRequest, UpdateScanResult, UpdateSelection } from './types'
import process from 'node:process'
import { createOrUpdateDashboard } from './dashboard/service'
import { checkAndCloseObsoletePRs, checkAndCloseSatisfiedPRs } from './pr/close'
import { createPullRequests } from './pr/create'
import { mergeEligiblePullRequests } from './pr/merge'
import { refreshPullRequest } from './pr/refresh'
import { applyVersionPolicy } from './rules/policy'
import { createRunContext } from './run-context'
import { scanBaseBranch } from './scanner/base-scan'
import { scanForUpdates, uncheckedDependencies } from './scanner/scan'
import { generateAllFileUpdates } from './updates/files'

/**
 * Dependency updates for one project: finding them, proposing them, and
 * looking after the pull requests that carry them.
 */
export class Buddy {
  private readonly context: RunContext

  constructor(config: BuddyConfig, projectPath: string = process.cwd()) {
    this.context = createRunContext(config, projectPath)
  }

  /**
   * Scan the base branch rather than whatever is checked out.
   *
   * A pull request changes the base branch, so what is outdated there is what
   * matters: a checkout may be on a feature branch, mid-edit, or weeks behind.
   *
   * @param selection - Part of the updates to look at; everything by default
   * @returns Updates available for the base branch
   */
  async scanBaseBranch(selection?: UpdateSelection): Promise<UpdateScanResult> {
    return await scanBaseBranch(this.context, selection)
  }

  /**
   * Scan for dependency updates
   *
   * @param selection - Part of the updates to look at; everything by default
   */
  async scanForUpdates(selection: UpdateSelection = {}): Promise<UpdateScanResult> {
    return await scanForUpdates(this.context, selection)
  }

  /** Dependencies of any kind whose latest version could not be looked up. */
  get uncheckedDependencies(): string[] {
    return uncheckedDependencies(this.context)
  }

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
  async refreshPullRequest(
    gitProvider: GitProvider,
    pr: PullRequest,
    options: { scan?: UpdateScanResult, force?: boolean } = {},
  ): Promise<'refreshed' | 'current' | 'unchanged'> {
    return await refreshPullRequest(this.context, gitProvider, pr, options)
  }

  /**
   * Create pull requests for updates
   */
  async createPullRequests(scanResult: UpdateScanResult): Promise<void> {
    await createPullRequests(this.context, scanResult)
  }

  /**
   * Generate file changes for updates (package.json, dependency files, GitHub Actions, etc.)
   *
   * @param updates - Updates to write
   * @param root - Directory the manifests are read from; some ecosystems also
   * run their package manager there, so pass a base snapshot when the result
   * is going to a pull request
   * @returns Changed files, with repository-relative paths
   */
  async generateAllFileUpdates(updates: PackageUpdate[], root?: string): Promise<Array<{ path: string, content: string, type: 'update' }>> {
    return await generateAllFileUpdates(this.context, updates, root)
  }

  /**
   * Run the full update process
   */
  async run(): Promise<UpdateScanResult> {
    const scanResult = await this.scanBaseBranch()

    if (scanResult.updates.length === 0) {
      this.context.logger.info('No updates available!')
      return scanResult
    }

    // Create PRs if configured
    if (this.context.config.pullRequest)
      await this.createPullRequests(scanResult)

    return scanResult
  }

  /**
   * Check specific packages for updates
   */
  async checkPackages(packageNames: string[]): Promise<PackageUpdate[]> {
    this.context.logger.info(`Checking specific packages: ${packageNames.join(', ')}`)
    return await applyVersionPolicy(this.context, await this.context.registry.getUpdatesForPackages(packageNames))
  }

  /**
   * Check packages using glob pattern
   */
  async checkPackagesWithPattern(pattern: string): Promise<PackageUpdate[]> {
    this.context.logger.info(`Checking packages with pattern: ${pattern}`)
    return await applyVersionPolicy(this.context, await this.context.registry.getUpdatesWithPattern(pattern))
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
  async mergeEligiblePullRequests(dryRun = false, prNumber?: number): Promise<number[]> {
    return await mergeEligiblePullRequests(this.context, dryRun, prNumber)
  }

  /**
   * Check for and auto-close obsolete PRs due to removed dependency files
   * This is called during the update-check workflow to proactively clean up PRs
   * when projects stop using certain dependency management systems (like Composer)
   */
  async checkAndCloseObsoletePRs(gitProvider: GitProvider, dryRun: boolean = false): Promise<void> {
    await checkAndCloseObsoletePRs(this.context, gitProvider, dryRun)
  }

  /**
   * Check for and auto-close PRs where dependencies are already at target version
   * This handles cases like PR #125 where the update has already been applied
   */
  async checkAndCloseSatisfiedPRs(gitProvider: GitProvider, dryRun: boolean = false): Promise<void> {
    await checkAndCloseSatisfiedPRs(this.context, gitProvider, dryRun)
  }

  /**
   * Create or update dependency dashboard
   */
  async createOrUpdateDashboard(): Promise<Issue> {
    return await createOrUpdateDashboard(this.context)
  }

  /**
   * Get configuration summary
   */
  getConfig(): BuddyConfig {
    return this.context.config
  }

  /**
   * Get project path
   */
  getProjectPath(): string {
    return this.context.projectPath
  }
}
