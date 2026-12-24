/* eslint-disable no-cond-assign, ts/no-require-imports */
import type { GitProvider } from './git/provider'
import type { Drift } from './scanner/resolution-drift'
import type { BaseSnapshot } from './utils/worktree'
import type {
  BuddyConfig,
  DashboardData,
  FileChange,
  Issue,
  IssueOptions,
  PackageFile,
  PackageUpdate,
  PullRequest,
  UpdateGroup,
  UpdateScanResult,
  VulnerableDependency,
} from './types'
import fs from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { DashboardGenerator } from './dashboard/dashboard-generator'
import { createProvider, resolveProviderToken, supports } from './git/provider'
import { BuddyError } from './types'
import { formatError } from './utils/errors'
import { evaluateAutoMerge, evaluateAutoMergeForUpdates, resolveAutoMergeConfig } from './pr/auto-merge'
import type { CarriedUpdate } from './pr/lifecycle'
import { belongsToGroup, carriedUpdates, CLOSED_BY_BUDDY, completeGroup, declinedPullRequests, isDeclined, refreshedLabels, saysClosedByBuddy, wasClosedByBuddy, withoutHeld, withUpdates } from './pr/lifecycle'
import { AUTOMATIC_LABELS, PullRequestGenerator } from './pr/pr-generator'
import { findGroupForPullRequest, manifestFiles, manifestUpdates, parseManifest } from './pr/pr-manifest'
import { appendUpgradeReport } from './upgrades/wire'
import { EventBus } from './events/bus'
import { createSinks } from './events/sinks'
import type { PackageRule } from './rules/engine'
import type { ReleaseDate, UpdateCandidate, VersionCandidate } from './rules/version-policy'
import type { PullRequestOptions, UpdateSelection, UpdateStrategy } from './types'
import { settleVersion } from './rules/version-policy'
import { applyRules, ecosystemOf, groupsToRules, mergeGroupEffects, resolveRuleEffects, strategyAllows } from './rules/engine'
import { applyTemplate, templateTokensForGroup } from './pr/templates'
import { RegistryClient } from './registry/registry-client'
import { PackageScanner } from './scanner/package-scanner'
import { DeprecatedDependenciesChecker } from './services/deprecated-dependencies-checker'
import { createAdvisoryCheck, SecurityAdvisoryService } from './services/security-advisories'
import { auditRepositoryVulnerabilities } from './services/vulnerability-audit'
import { getGitHubServerUrl } from './utils/endpoints'
import { getGitHubReadToken } from './utils/github-auth'
import { GitHubApiError } from './utils/errors'
import { getUpdateType, groupUpdates, sortUpdatesByPriority } from './utils/helpers'
import { Logger, setDefaultLogger } from './utils/logger'
import { resolveRepositoryConfig } from './utils/repository'
import { rewriteNpmRange } from './utils/npm-range'
import { setJsonString } from './utils/json-edit'
import { isBuddyBranch } from './utils/branches'
import { listTrackedFiles } from './utils/git'
import { getAllLockFilePaths } from './utils/lock-file'
import { mapWithConcurrency } from './utils/concurrency'
import { withBaseSnapshot } from './utils/worktree'
import { isLocationRange } from './utils/dependency-file-parser'

/** How long after closing a pull request buddy may pick it up again. */
const REOPEN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export class Buddy {
  private readonly logger: Logger
  private readonly scanner: PackageScanner
  private readonly registryClient: RegistryClient
  private eventBus: EventBus | null = null
  private readonly dashboardGenerator: DashboardGenerator

  /** Dependencies outside the package registries that could not be looked up. */
  private readonly unchecked = new Set<string>()

  /** Kept for the run, so that an advisory is read once. */
  private readonly advisories: SecurityAdvisoryService

  constructor(
    private readonly config: BuddyConfig,
    private readonly projectPath: string = process.cwd(),
  ) {
    this.logger = new Logger(config.verbose ?? false, config.logLevel)

    // Module-level helpers (dependency-file parsers, lock-file regeneration,
    // the GitHub provider) have no instance to inject into, so they read the
    // process-wide default. Setting it here means one `logLevel` governs every
    // line buddy prints, including from library use.
    setDefaultLogger(this.logger)

    this.advisories = new SecurityAdvisoryService(this.logger)

    // Auto-detect repository owner/name if not configured
    this.resolveRepositoryConfig()

    this.scanner = new PackageScanner(this.projectPath, this.logger, this.config.packages?.ignorePaths)
    this.registryClient = new RegistryClient(this.projectPath, this.logger, this.config)
    this.dashboardGenerator = new DashboardGenerator()
  }

  /**
   * Analyse the major updates in a group before its pull request is opened.
   *
   * Everything here is opt-in and failure-tolerant: without
   * `ai.majorUpgrades.enabled` and a provider key it returns nothing and the
   * pull request is byte-identical to what it would have been. A failed
   * analysis is reported as skipped rather than raised, because a missing
   * report is a far smaller problem than a blocked dependency update.
   *
   * @param updates - Every update in the group, majors and otherwise
   * @param manifests - Manifest changes generated for the group
   * @returns The report, the draft decision, and what a migration changed
   */
  private async analyzeMajors(
    updates: PackageUpdate[],
    manifests: FileChange[],
  ): Promise<{ report: string, draft: boolean, migrated: FileChange[] }> {
    if (!this.config.ai?.majorUpgrades?.enabled || !updates.some(update => update.updateType === 'major'))
      return { report: '', draft: false, migrated: [] }

    // A checkout of its own: a migration writes to it, and the next group's
    // pull request must not pick that up.
    return this.onBaseBranch(snapshot => this.migrateMajors(updates, manifests, snapshot))
  }

  private async migrateMajors(
    updates: PackageUpdate[],
    manifests: FileChange[],
    { path: root, isolated }: BaseSnapshot,
  ): Promise<{ report: string, draft: boolean, migrated: FileChange[] }> {

    const { analyzeGroupMajors } = await import('./upgrades/wire')
    const { createUpgradeTrial } = await import('./upgrades/verify')
    const { createAiClient } = await import('./ai')

    const { ReleaseNotesFetcher } = await import('./services/release-notes-fetcher')
    const fetcher = new ReleaseNotesFetcher(this.logger, this.config, this.projectPath)

    const outcome = await analyzeGroupMajors({
      updates,
      config: this.config,
      workspace: root,
      baseBranch: this.config.repository?.baseBranch || 'main',
      files: await listTrackedFiles(root),
      ai: createAiClient(this.config, this.logger),
      fetchReleases: (name, from, to) => fetcher.fetchSpanReleases(name, from, to),
      // Installing writes to the directory, so only into a throwaway one.
      ...(isolated
        ? { trial: majors => createUpgradeTrial(root, majors, manifests, { allowUnisolatedCommands: this.config.ai?.allowUnisolatedCommands === true }) }
        : {}),
      logger: this.logger,
    })

    const migrated: FileChange[] = []
    for (const path of new Set(outcome.results.flatMap(entry => entry.result.outcome?.changedFiles ?? []))) {
      // The generated manifest wins: it is the change this pull request is for,
      // and the lockfile that goes with it is regenerated when it is committed.
      if (manifests.some(change => change.path === path) || getAllLockFilePaths().includes(basename(path)))
        continue
      const file = Bun.file(join(root, path))
      migrated.push(await file.exists()
        ? { path, content: await file.text(), type: 'create' }
        : { path, content: '', type: 'delete' })
    }

    return { report: outcome.report, draft: outcome.draft, migrated }
  }

  /**
   * Run `use` against a clean snapshot of the branch pull requests target.
   *
   * @param use - Work to do; the snapshot is removed when it settles
   */
  private onBaseBranch<T>(use: (snapshot: BaseSnapshot) => Promise<T>): Promise<T> {
    return withBaseSnapshot({
      projectPath: this.projectPath,
      baseBranch: this.config.repository?.baseBranch || 'main',
      logger: this.logger,
    }, use)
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
    return this.onBaseBranch(snapshot => snapshot.isolated
      ? new Buddy(this.config, snapshot.path).scanForUpdates(selection)
      : this.scanForUpdates(selection))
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
    const scan = options.scan ?? await this.scanBaseBranch()
    // A manifest that had to drop rows names only some of its packages, and
    // matching on a partial set could pick a different group.
    const packages = parseManifest(pr.body)?.truncated ? [] : this.extractPackageUpdatesFromPRBody(pr.body)
    const findGroup = (groups: UpdateGroup[]): UpdateGroup | undefined =>
      findGroupForPullRequest(groups, pr.body, packages.map(update => update.name))
    // The configured strategy may be narrower than that of the run that opened it.
    const found = findGroup(scan.groups) ?? findGroup(await scan.atStrategy?.('all') ?? [])
    const group = found && await this.settleGroup(found, scan, gitProvider, pr)
    if (!group) {
      throw new Error(
        `No current update group matches PR #${pr.number}. Its updates may have landed already, or the grouping changed. `
        + `Run 'buddy update' to open whatever is still needed, then close this one. Available groups: ${scan.groups.map(candidate => candidate.name).join(', ') || 'none'}`,
      )
    }

    const baseBranch = this.config.repository?.baseBranch || 'main'
    if (!options.force && this.checkIfUpdatesMatch(pr.body, group.updates)) {
      // Matching versions say nothing about the branch itself: one cut from an
      // older base can fail CI for reasons long since fixed there.
      const isBehind = await gitProvider.isBranchBehind?.(pr.head, baseBranch).catch(() => false) ?? false
      if (!isBehind)
        return 'current'
      this.logger.info(`🔄 ${pr.head} is behind ${baseBranch}; rebasing`)
    }

    return this.onBaseBranch(async (snapshot) => {
      const fileUpdates = await this.generateAllFileUpdates(group.updates, snapshot.path)
      if (fileUpdates.length === 0) {
        // Committing nothing would leave the branch level with its base, which
        // GitHub reads as merged. Only the checkbox is cleared, so the next
        // run does not try again.
        await gitProvider.updatePullRequest(pr.number, { body: pr.body.replaceAll('- [x] <!-- rebase-check -->', '- [ ] <!-- rebase-check -->') })
        return 'unchanged'
      }

      const { prBody, changes } = await this.describeGroup(group, fileUpdates, new PullRequestGenerator(this.config, this.logger, this.projectPath))
      const decision = evaluateAutoMergeForUpdates(group.updates, pr.labels, this.config, pr.draft)
      if (!decision.eligible)
        await this.withdrawAutoMerge(gitProvider, pr, decision.reason)
      await gitProvider.commitChanges(pr.head, this.commitMessageFor(group, '(rebased)'), changes, baseBranch)

      const title = this.prTitleFor(group)
      await gitProvider.updatePullRequest(pr.number, { title, body: prBody, labels: this.labelsForRefresh(pr, group) })
      await this.events.emit('pr.updated', { number: pr.number, title, url: pr.url })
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
  private async settleGroup(
    group: UpdateGroup,
    scan: UpdateScanResult,
    gitProvider: GitProvider,
    openPR?: PullRequest,
  ): Promise<UpdateGroup | null> {
    const carried = openPR ? this.carriedBy(openPR) : []
    const complete = withoutHeld(
      scan.atStrategy ? await completeGroup(group, carried, scan.atStrategy) : group,
      carried,
      update => this.isHeld(update),
    )

    // An open pull request that already says all of this has nothing to ask.
    if (openPR && this.checkIfUpdatesMatch(openPR.body, complete.updates))
      return complete

    const declined = await this.declinedAmong(complete.updates, gitProvider)
    const updates = complete.updates.filter((update) => {
      // One reopened later is wanted again, whatever was closed before it.
      if (!isDeclined(update, declined) || isDeclined(update, carried))
        return true
      this.logger.info(`🔕 Leaving out ${update.name} ${update.newVersion}: a pull request with it was closed. Reopen that one to get it back`)
      return false
    })

    if (updates.length === 0)
      return null
    return updates.length === complete.updates.length ? complete : withUpdates(complete, updates)
  }

  /** Updates that people turned down by closing a pull request that had one of these. */
  private async declinedAmong(updates: PackageUpdate[], gitProvider: GitProvider): Promise<CarriedUpdate[]> {
    const declined: CarriedUpdate[] = []
    for (const pr of declinedPullRequests(await gitProvider.getPullRequests('closed'))) {
      const carried = this.carriedBy(pr)
      if (updates.some(update => isDeclined(update, carried)) && !await this.closedByOlderBuddy(pr.number, gitProvider))
        declined.push(...carried)
    }
    return declined
  }

  /** Answers of {@link closedByOlderBuddy}, which several groups can ask for. */
  private readonly olderClosures = new Map<number, Promise<boolean>>()

  private closedByOlderBuddy(prNumber: number, gitProvider: GitProvider): Promise<boolean> {
    const known = this.olderClosures.get(prNumber)
    if (known)
      return known
    const answer = (gitProvider.listOwnComments?.(prNumber) ?? Promise.resolve([])).then(saysClosedByBuddy, (error) => {
      this.logger.warn(`⚠️ Could not tell who closed PR #${prNumber}; taking it as declined: ${formatError(error)}`)
      return false
    })
    this.olderClosures.set(prNumber, answer)
    return answer
  }

  private carriedBy(pr: PullRequest): ReturnType<typeof carriedUpdates> {
    return carriedUpdates(pr.body, body => this.extractPackageUpdatesFromPRBody(body))
  }

  /** Everything about a group's pull request apart from its text and branch. */
  private metadataFor(group: UpdateGroup): Pick<PullRequestOptions, 'reviewers' | 'teamReviewers' | 'assignees'> {
    const effects = this.groupEffectsFor(group.updates)
    return {
      reviewers: Buddy.mergeUnique(this.config.pullRequest?.reviewers, effects.reviewers),
      teamReviewers: this.config.pullRequest?.teamReviewers,
      assignees: Buddy.mergeUnique(this.config.pullRequest?.assignees, effects.assignees),
    }
  }

  /**
   * Close a pull request buddy no longer stands behind.
   *
   * Marked as buddy's own doing first: one closed without the mark is taken as
   * somebody declining the update.
   */
  private async retirePullRequest(gitProvider: GitProvider, pr: PullRequest, comment: string, reason: string): Promise<void> {
    await gitProvider.createComment(pr.number, comment)
      .catch(error => this.logger.warn(`⚠️ Could not add close reason comment to PR #${pr.number}:`, error))
    await gitProvider.updatePullRequest(pr.number, { body: `${CLOSED_BY_BUDDY}\n${pr.body}` })
    await gitProvider.closePullRequest(pr.number)
    await this.events.emit('pr.closed', { number: pr.number, title: pr.title, reason })

    if (!isBuddyBranch(pr.head)) {
      this.logger.success(`✅ Closed PR #${pr.number}`)
      return
    }
    // The pull request is closed either way; a branch that would not delete is
    // worth a warning, not a failed run.
    await gitProvider.deleteBranch(pr.head).then(
      () => this.logger.success(`✅ Closed PR #${pr.number} and deleted branch ${pr.head}`),
      error => this.logger.warn(`⚠️ Closed PR #${pr.number} but could not delete ${pr.head}:`, error),
    )
  }

  /**
   * Work out what a group's pull request says and commits.
   *
   * @param group - Updates the pull request carries
   * @param fileUpdates - Manifest changes generated for the group
   * @param prGenerator - Renderer configured for this repository
   */
  private async describeGroup(
    group: UpdateGroup,
    fileUpdates: FileChange[],
    prGenerator: PullRequestGenerator,
  ): Promise<{ prBody: string, draft: boolean, changes: FileChange[] }> {
    const startTime = Date.now()
    const generatedBody = await prGenerator.generateBody(group)
    this.logger.info(`⏱️  PR body generation took ${Date.now() - startTime}ms`)

    // Returns nothing without an AI provider, so the body is byte-identical to
    // the generated one in that case.
    const upgrade = await this.analyzeMajors(group.updates, fileUpdates)

    return {
      prBody: appendUpgradeReport(generatedBody, upgrade.report),
      draft: upgrade.draft,
      changes: [...fileUpdates, ...upgrade.migrated],
    }
  }

  /**
   * Reconcile the configured repository with GITHUB_REPOSITORY.
   *
   * Fills in an unset owner/name, and overrides a configured one that disagrees
   * with the repository actually checked out — see `resolveRepositoryConfig` in
   * `utils/repository` for why the environment wins.
   */
  private resolveRepositoryConfig(): void {
    const resolution = resolveRepositoryConfig(this.config)

    if (resolution.warning)
      this.logger.warn(`⚠️ ${resolution.warning}`)
    else if (resolution.source === 'environment')
      this.logger.info(`Auto-detected repository: ${resolution.owner}/${resolution.name} from GITHUB_REPOSITORY`)
  }

  /** Dependencies of any kind whose latest version could not be looked up. */
  get uncheckedDependencies(): string[] {
    return [...new Set([...this.unchecked, ...this.registryClient.unavailablePackages])].sort()
  }

  /**
   * Scan for dependency updates
   *
   * @param selection - Part of the updates to look at; everything by default
   */
  async scanForUpdates(selection: UpdateSelection = {}): Promise<UpdateScanResult> {
    const startTime = Date.now()
    this.unchecked.clear()
    this.logger.info('Starting dependency update scan...')

    try {
      // Scan for package files
      const scanStartTime = Date.now()
      const packageFiles = await this.scanner.scanProject()
      this.logger.info(`⏱️  Package file scan took ${Date.now() - scanStartTime}ms`)
      const totalPackages = packageFiles.reduce((sum, file) => sum + file.dependencies.length, 0)

      // Get outdated packages from package.json using bun outdated
      let packageJsonUpdates: UpdateCandidate[] = []

      const bunOutdatedStartTime = Date.now()
      if (this.config.packages?.ignore && this.config.packages.ignore.length > 0) {
        // Get all updates first, then filter
        const allUpdates = await this.registryClient.getOutdatedPackages()
        packageJsonUpdates = allUpdates.filter(update => !this.config.packages!.ignore!.includes(update.name))
      }
      else {
        packageJsonUpdates = await this.registryClient.getOutdatedPackages()
      }
      this.logger.info(`⏱️  bun outdated check took ${Date.now() - bunOutdatedStartTime}ms (found ${packageJsonUpdates.length} updates)`)

      // Get outdated packages from dependency files using ts-pantry
      const depFilesStartTime = Date.now()
      const dependencyFileUpdates = await this.checkDependencyFilesForUpdates(packageFiles)
      this.logger.info(`⏱️  Dependency file checks took ${Date.now() - depFilesStartTime}ms (found ${dependencyFileUpdates.length} updates)`)

      // Get outdated GitHub Actions
      const actionsStartTime = Date.now()
      const githubActionsUpdates = await this.checkGitHubActionsForUpdates(packageFiles)
      this.logger.info(`⏱️  GitHub Actions checks took ${Date.now() - actionsStartTime}ms (found ${githubActionsUpdates.length} updates)`)

      // Get outdated Docker images
      const dockerStartTime = Date.now()
      const dockerUpdates = await this.checkDockerfilesForUpdates(packageFiles)
      this.logger.info(`⏱️  Docker image checks took ${Date.now() - dockerStartTime}ms (found ${dockerUpdates.length} updates)`)

      // Get outdated Zig dependencies
      const zigStartTime = Date.now()
      const zigUpdates = await this.checkZigForUpdates(packageFiles)

      // Runtimes declared under `engines`. Both halves of this — resolving a
      // newer runtime and rewriting the constraint — existed and were tested,
      // and no scan step called either, so an engine was listed on the
      // dashboard and never proposed. Opt-in, because bumping one is a
      // deployment decision rather than a dependency one.
      const engineUpdates = this.config.packages?.engines === true
        ? await this.checkEnginesForUpdates(packageFiles)
        : []
      this.logger.info(`⏱️  Zig dependency checks took ${Date.now() - zigStartTime}ms (found ${zigUpdates.length} updates)`)

      // Catalogs are where the version lives in a workspace that uses
      // them: every package.json says `catalog:`, so updating those files
      // would write the protocol string over itself and change nothing.
      const { scanCatalogs } = await import('./scanner/catalog-scan')
      const catalogScan = await scanCatalogs(
        this.projectPath,
        name => this.registryClient.getLatestVersion(name),
        {
          versionsOf: name => this.registryClient.getReleaseVersions(name),
          ...(this.config.packages?.ignore ? { ignore: this.config.packages.ignore } : {}),
          logger: this.logger,
        },
      )
      if (catalogScan.entries.length > 0)
        this.logger.info(`📦 Catalogs: ${catalogScan.updates.length} update(s) across ${catalogScan.entries.length} entr(ies)`)

      // Ecosystems behind the adapter interface: Python, Rust, Go and Ruby.
      // These run as one pass rather than a method each, which is the point of
      // the interface — a fifth ecosystem is a new module, not a new branch here.
      const adapterStartTime = Date.now()
      const { scanEcosystems } = await import('./ecosystems/scan')
      const adapterScan = await scanEcosystems({
        dir: this.projectPath,
        ...(this.config.packages?.includePrerelease !== undefined
          ? { includePrerelease: this.config.packages.includePrerelease }
          : {}),
        ...(this.config.packages?.ignore ? { ignore: this.config.packages.ignore } : {}),
        ...(this.config.packages?.ignorePaths ? { ignorePaths: this.config.packages.ignorePaths } : {}),
        logger: this.logger,
      })
      for (const name of adapterScan.unchecked)
        this.unchecked.add(name)
      if (adapterScan.manifests.length > 0) {
        this.logger.info(
          `⏱️  Ecosystem checks took ${Date.now() - adapterStartTime}ms `
          + `(found ${adapterScan.updates.length} updates across ${adapterScan.manifests.map(entry => entry.ecosystem).join(', ')})`,
        )
      }

      // Merge all updates
      let candidates: UpdateCandidate[] = [
        ...packageJsonUpdates,
        ...dependencyFileUpdates,
        ...githubActionsUpdates,
        ...dockerUpdates,
        ...zigUpdates,
        ...engineUpdates,
        ...adapterScan.updates,
        ...catalogScan.updates,
      ]

      // Apply ignore filter to dependency file updates
      if (this.config.packages?.ignore && this.config.packages.ignore.length > 0) {
        candidates = candidates.filter(update => !this.config.packages!.ignore!.includes(update.name))
      }

      const pinned = this.applyPins(candidates)
      const names = selection.packages?.length ? new Set(selection.packages) : null
      const { updates, groups } = await this.settleUpdates(
        names ? pinned.filter(update => names.has(update.name)) : pinned,
        packageFiles,
        selection.strategy,
      )

      const widened = new Map<string, Promise<UpdateGroup[]>>()
      const atStrategy: UpdateScanResult['atStrategy'] = (strategy) => {
        const settled = widened.get(strategy)
          ?? this.settleUpdates(pinned, packageFiles, strategy, { includeHeld: true }).then(result => result.groups)
        widened.set(strategy, settled)
        return settled
      }

      const scanDuration = Date.now() - startTime

      const result: UpdateScanResult = {
        totalPackages,
        updates,
        groups,
        scannedAt: new Date(),
        duration: scanDuration,
        unchecked: this.uncheckedDependencies,
        atStrategy,
      }

      this.logger.success(`Scan completed in ${scanDuration}ms. Found ${updates.length} updates.`)

      await this.events.emit('scan.completed', {
        total: updates.length,
        major: updates.filter(update => update.updateType === 'major').length,
        minor: updates.filter(update => update.updateType === 'minor').length,
        patch: updates.filter(update => update.updateType === 'patch').length,
      })

      return result
    }
    catch (error) {
      this.logger.error('Failed to scan for updates:', error)
      throw error
    }
  }

  /**
   * Turn what the scan found into the updates to propose, in their groups.
   *
   * @param candidates - Everything found, pins already applied
   * @param packageFiles - Manifests already scanned
   * @param strategy - Strategy to use instead of the configured one
   * @param options - What to leave in
   * @param options.includeHeld - Keep updates that wait for their rule's window
   */
  private async settleUpdates(
    candidates: UpdateCandidate[],
    packageFiles: PackageFile[],
    strategy?: UpdateStrategy,
    options: { includeHeld?: boolean } = {},
  ): Promise<{ updates: PackageUpdate[], groups: UpdateGroup[] }> {
    // Settle each package on the newest version the strategy, the rules and
    // the release age allow, which is not always the newest one published.
    const policyStartTime = Date.now()
    const allowed = await this.applyVersionPolicy(candidates, strategy)
    this.logger.info(`⏱️  Version policy took ${Date.now() - policyStartTime}ms`)

    // Drop updates an `overrides`/`resolutions` entry would defeat at install
    // time. Package rules run last among the filters, so a rule can override
    // what the global strategy allowed rather than being overridden by it.
    const ruled = this.applyPackageRules(await this.dropOverriddenUpdates(allowed, packageFiles))

    // Annotate updates that resolve known vulnerabilities before sorting, so
    // the priority sort can float them to the top.
    const advisoryStartTime = Date.now()
    const annotated = await this.annotateSecurityAdvisories(ruled)
    this.logger.info(`⏱️  Security advisory lookup took ${Date.now() - advisoryStartTime}ms`)

    const prioritizeSecurity = this.config.security?.prioritize ?? true
    const due = options.includeHeld ? annotated : annotated.filter(update => !this.isHeld(update))
    if (due.length < annotated.length)
      this.logger.info(`🕒 ${annotated.length - due.length} update(s) wait for the schedule of a package rule`)
    const updates = sortUpdatesByPriority(due, { prioritizeSecurity })

    // Honor rule-assigned `groupName` even when legacy `packages.groups` is omitted.
    const hasCustomGrouping = Boolean(
      this.config.packages?.groups?.length
      || this.config.packages?.rules?.some(rule => Boolean(rule.groupName)),
    )
    return {
      updates,
      groups: hasCustomGrouping ? this.groupUpdatesByConfig(updates) : groupUpdates(updates, { prioritizeSecurity }),
    }
  }

  /**
   * Apply `pullRequest.titleFormat` to a group's generated title.
   *
   * @param group - Group backing the pull request
   * @returns The configured title, or the generated one when no template is set
   */
  private prTitleFor(group: UpdateGroup): string {
    const template = this.config.pullRequest?.titleFormat
    if (!template)
      return group.title

    return applyTemplate(
      template,
      templateTokensForGroup(group, { title: group.title }, this.config.packages?.strategy),
    )
  }

  /**
   * Apply `pullRequest.commitMessageFormat` to a group's commit message.
   *
   * @param group - Group backing the commit
   * @param suffix - Lifecycle marker such as `(rebased)`, appended after the
   * template so a custom format cannot lose it
   */
  private commitMessageFor(group: UpdateGroup, suffix?: string): string {
    const template = this.config.pullRequest?.commitMessageFormat
    const base = template
      ? applyTemplate(
          template,
          templateTokensForGroup(group, { message: group.title, title: group.title }, this.config.packages?.strategy),
        )
      : group.title

    return suffix ? `${base} ${suffix}` : base
  }

  /**
   * Apply `packages.rules` to the candidate updates.
   *
   * Legacy `packages.groups` are compiled into rules first, so grouping has a
   * single code path rather than two mechanisms that can disagree.
   *
   * @param updates - Candidate updates
   * @returns Updates that survived every matching rule
   */
  private applyPackageRules(updates: PackageUpdate[]): PackageUpdate[] {
    const configured = this.config.packages?.rules ?? []
    const compiled = groupsToRules(this.config.packages?.groups)
    const rules = [...compiled, ...configured]

    if (rules.length === 0)
      return updates

    const applied = applyRules(updates, rules)

    if (applied.length < updates.length)
      this.logger.info(`📋 Package rules dropped ${updates.length - applied.length} update(s)`)

    // Effects are recomputed where they are needed (labels, reviewers,
    // grouping) rather than threaded through every downstream signature.
    return applied.map(entry => entry.update)
  }

  /** Union configured values with rule-supplied ones, dropping duplicates. */
  private static mergeUnique(configured: string[] | undefined, fromRules: string[]): string[] | undefined {
    const merged = [...new Set([...(configured ?? []), ...fromRules])]
    // Undefined rather than empty: the provider treats an empty array as an
    // explicit request for no reviewers.
    return merged.length > 0 ? merged : undefined
  }

  /**
   * Every label a pull request for this group should carry.
   *
   * Four sources union here: the automatic set derived from the update types
   * and manifests in the group, `security.label` when the group resolves a
   * published advisory, whatever `pullRequest.labels` declares, and the labels
   * any matching rule asked for.
   *
   * The security label matters beyond decoration: the `security-only`
   * auto-merge condition tests for it, so a group that resolves an advisory
   * could never satisfy that condition while nothing applied the label.
   *
   * Centralised because the five call sites had drifted — only the creation
   * path folded in rule labels, so refreshing an existing pull request quietly
   * dropped them, and `pullRequest.labels` was read by nothing at all despite
   * being declared and validated.
   *
   * @param group - Updates the pull request will contain
   * @param prGenerator - Generator supplying the automatic labels
   * @returns Labels to set on the pull request
   */
  private labelsFor(group: UpdateGroup, prGenerator: PullRequestGenerator): string[] {
    // Label groups that actually resolve a published advisory. This once
    // matched a hardcoded list of security-adjacent package names, which both
    // missed every real vulnerability outside that list and mislabelled
    // routine updates to packages that merely sound security-related.
    const resolvesAdvisory = group.updates.some(update => (update.securityAdvisories?.length ?? 0) > 0)

    return [...new Set([
      ...prGenerator.generateLabels(group),
      ...(resolvesAdvisory ? [this.config.security?.label ?? 'security'] : []),
      ...(this.config.pullRequest?.labels ?? []),
      ...this.groupEffectsFor(group.updates).labels,
    ])]
  }

  /**
   * Labels for a pull request that already exists: what the group calls for
   * now, and whatever people have added to it.
   */
  private labelsForRefresh(pr: PullRequest, group: UpdateGroup, prGenerator?: PullRequestGenerator): string[] {
    const generator = prGenerator ?? new PullRequestGenerator(this.config, this.logger, this.projectPath)
    return refreshedLabels(pr.labels, this.labelsFor(group, generator), [
      ...AUTOMATIC_LABELS,
      this.config.security?.label ?? 'security',
      ...this.activeRules().flatMap(rule => rule.labels ?? []),
      // One update on its own is labelled with the package's name.
      ...this.carriedBy(pr).map(({ name }) => name.slice(0, 50)),
    ])
  }

  /** Whether an update has to wait for its rule's window. A security fix never does. */
  private isHeld(update: PackageUpdate): boolean {
    return !update.securityAdvisories?.length && Boolean(resolveRuleEffects(update, this.activeRules()).isHeld)
  }

  /** Every rule governing this run, legacy groups compiled in first. */
  private activeRules(): PackageRule[] {
    return [...groupsToRules(this.config.packages?.groups), ...(this.config.packages?.rules ?? [])]
  }

  /**
   * Merge the rule effects of every update in a group.
   *
   * Effects are recomputed here rather than threaded through the scan result,
   * because the scan and the pull request can be separated by a rebase run
   * that never saw the original resolution.
   *
   * @param updates - Updates the pull request will contain
   */
  private groupEffectsFor(updates: PackageUpdate[]): ReturnType<typeof mergeGroupEffects> {
    const rules = this.activeRules()
    if (rules.length === 0)
      return mergeGroupEffects([])

    return mergeGroupEffects(updates.map(update => resolveRuleEffects(update, rules)))
  }

  /**
   * Order groups so the highest-priority ones are created first.
   *
   * Applied before the per-run cap, since a priority that only reordered the
   * pull requests already fitting under the cap would be decorative. Ties keep
   * their original order, so an unprioritised configuration is unaffected.
   *
   * @param groups - Groups in scan order
   */
  private orderGroupsByPriority(groups: UpdateGroup[]): UpdateGroup[] {
    const rules = this.activeRules()
    if (rules.length === 0)
      return groups

    return groups
      .map((group, index) => ({ group, index, priority: this.groupEffectsFor(group.updates).prPriority }))
      .sort((a, b) => b.priority - a.priority || a.index - b.index)
      .map(entry => entry.group)
  }

  /**
   * Drop updates that an `overrides` or `resolutions` entry would defeat.
   *
   * A package pinned by an override cannot be updated by editing the
   * dependency that declares it — the override wins at install time
   * regardless. Proposing one anyway produces a pull request that changes
   * `package.json`, passes CI, merges, and installs exactly the same tree as
   * before. That is worse than no pull request, because it looks like
   * progress.
   *
   * @param updates - Candidate updates
   * @param packageFiles - Manifests already scanned
   * @returns Updates no override holds back
   */
  private async dropOverriddenUpdates(
    updates: PackageUpdate[],
    packageFiles: PackageFile[],
  ): Promise<PackageUpdate[]> {
    const manifests = packageFiles.filter(file => file.type === 'package.json')
    if (manifests.length === 0)
      return updates

    const { collectResolutionPins, pinBlocksUpdate } = await import('./scanner/package-json-extras')

    const pins = new Map<string, { version: string, field: string }>()

    for (const manifest of manifests) {
      try {
        for (const pin of collectResolutionPins(JSON.parse(manifest.content)))
          pins.set(pin.name, { version: pin.version, field: pin.field })
      }
      catch {
        // A manifest that does not parse was already reported by the scanner.
        continue
      }
    }

    if (pins.size === 0)
      return updates

    const NPM_DEPENDENCY_TYPES = new Set([
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
      'catalog',
    ])

    return updates.filter((update) => {
      // `package.json` overrides/resolutions only govern npm/catalog packages,
      // never Docker images, Python/Rust/Go/Ruby packages, or system deps.
      if (!NPM_DEPENDENCY_TYPES.has(update.dependencyType))
        return true

      const pin = pins.get(update.name)
      if (!pin)
        return true

      // Only an override that actually excludes the new version holds it
      // back; one whose range already admits it is not in the way.
      if (!pinBlocksUpdate({ name: update.name, version: pin.version, field: pin.field }, update.newVersion))
        return true

      this.logger.info(
        `🔒 Skipping ${update.name} → ${update.newVersion}: `
        + `${pin.field} pins it to ${pin.version}, which would win at install time`,
      )
      return false
    })
  }

  /**
   * Hold pinned packages at the version named in `packages.pin`.
   *
   * A pin is a ceiling *and* a floor: an update that would move a package past
   * its pin is dropped, and a package sitting somewhere other than its pin
   * gets an update proposed that brings it back — which is what makes a pin
   * enforceable rather than merely advisory. A pin covering a package that is
   * also ignored has no effect, since ignored packages never reach here.
   *
   * @param updates - Candidate updates from all sources
   * @returns Updates with pinned packages dropped or retargeted
   */
  private applyPins(updates: UpdateCandidate[]): UpdateCandidate[] {
    const pins = this.config.packages?.pin
    if (!pins || Object.keys(pins).length === 0)
      return updates

    const result: UpdateCandidate[] = []

    for (const update of updates) {
      const pinned = pins[update.name]
      if (!pinned) {
        result.push(update)
        continue
      }

      const normalizedCurrent = update.currentVersion.trim().replace(/^[\^~>=<v\s]+/i, '')
      const normalizedPin = pinned.trim().replace(/^[\^~>=<v\s]+/i, '')
      if (update.currentVersion === pinned || (normalizedCurrent && normalizedCurrent === normalizedPin)) {
        this.logger.info(`📌 ${update.name} is pinned to ${pinned}, skipping update to ${update.newVersion}`)
        continue
      }

      // The package drifted off its pin — propose moving it back instead of
      // to the latest version.
      this.logger.info(`📌 ${update.name} is pinned to ${pinned}, retargeting update from ${update.newVersion}`)
      // The scan's other versions, and its publish date, belong to a release
      // the pin rules out.
      const { alternatives: _alternatives, publishedAt: _publishedAt, ...rest } = update
      result.push({
        ...rest,
        newVersion: pinned,
        updateType: getUpdateType(update.currentVersion, pinned),
      })
    }

    return result
  }

  /**
   * Attach known-vulnerability data to updates that resolve an advisory.
   *
   * Failures are swallowed deliberately: OSV being unreachable should degrade
   * the annotations, not block a dependency update run that is otherwise fine.
   *
   * @param updates - Candidate updates
   * @returns The same updates, annotated in place where advisories apply
   */
  private async annotateSecurityAdvisories(updates: PackageUpdate[]): Promise<PackageUpdate[]> {
    if (this.config.security?.enabled === false || updates.length === 0)
      return updates

    try {
      const annotated = await this.advisories.annotateUpdates(
        updates,
        this.config.security?.minimumSeverity ?? 'low',
      )

      const flagged = annotated.filter(update => update.securityAdvisories?.length)
      if (flagged.length > 0) {
        await this.events.emit('security.advisories', {
          packages: flagged.map(update => ({
            name: update.name,
            severity: update.securityAdvisories?.[0]?.severity ?? 'unknown',
          })),
        })
      }

      return annotated
    }
    catch (error) {
      this.logger.warn('Security advisory lookup failed, continuing without it:', error)
      return updates
    }
  }

  /**
   * Create pull requests for updates
   */
  async createPullRequests(scanResult: UpdateScanResult): Promise<void> {
    const prStartTime = Date.now()
    this.logger.info('Creating pull requests for updates...')

    try {
      // Check if repository is configured
      if (!this.config.repository)
        throw new BuddyError('Repository configuration required for PR creation. Configure repository.provider, repository.owner, repository.name in buddy.config.ts', 'REPOSITORY_REQUIRED')

      if (!this.config.repository.owner || !this.config.repository.name)
        throw new BuddyError('Repository owner and name are required for PR creation. Set them in buddy.config.ts or ensure GITHUB_REPOSITORY env var is available', 'REPOSITORY_REQUIRED')

      // Resolve primary token from explicit config, provider-specific env vars
      // (GitLab/Bitbucket/GitHub), or legacy BUDDY_BOT_TOKEN.
      // For GitHub, prefer GITHUB_TOKEN for github-actions[bot] attribution and
      // keep BUDDY_TOKEN separate for elevated workflow-file permissions.
      const providerName = this.config.repository.provider || 'github'
      const workflowToken = process.env.BUDDY_TOKEN || process.env.BUDDY_BOT_TOKEN
      const providerToken = this.config.repository.token?.trim()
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
        this.logger.info('✅ BUDDY_TOKEN detected - workflow file permissions enabled')
      }
      else if (providerName === 'github') {
        this.logger.info('ℹ️ No BUDDY_TOKEN — workflow file updates will be skipped')
      }

      // Primary token for API calls, optional workflow token for elevated
      // permissions. The factory decides which implementation to build.
      const gitProvider = await createProvider({
        provider: this.config.repository.provider,
        owner: this.config.repository.owner,
        name: this.config.repository.name,
        token: primaryToken,
        ...(workflowToken ? { workflowToken } : {}),
        ...(this.config.repository.apiUrl ? { apiUrl: this.config.repository.apiUrl } : {}),
      }, { logger: this.logger, projectPath: this.projectPath })

      // Initialize PR generator with config
      const prGenerator = new PullRequestGenerator(this.config, this.logger, this.projectPath)

      // Rate limiting: cap the number of PRs created per run to prevent flooding
      const maxPRsPerRun = this.config.maxPRsPerRun ?? 10
      let prsCreatedThisRun = 0

      // Ordered before the cap, not after: a `prPriority` that only reordered
      // the PRs that already fit would not do the one thing it is for.
      const orderedGroups = this.orderGroupsByPriority(scanResult.groups)

      const failedGroups: { name: string, error: unknown }[] = []

      const baseBranch = this.config.repository.baseBranch || 'main'

      await this.onBaseBranch(async (snapshot) => {
        // Process each group
        for (const group of orderedGroups) {
          try {
            const groupStartTime = Date.now()
            this.logger.info(`Creating PR for group: ${group.name} (${group.updates.length} updates)`)

            // (#1359) Groups that only touch .github/workflows/* require BUDDY_TOKEN
            // with the `workflow` scope — GITHUB_TOKEN can't push to workflow files,
            // and the PR-creation API call also fails ("GitHub Actions is not permitted
            // to create or approve pull requests"). Without elevated permissions, the
            // run would create a branch + empty commit and then fail to open the PR,
            // leaving an orphan. Detect-and-skip so no branch ops happen.
            const isWorkflowOnlyGroup = group.updates.length > 0
              && group.updates.every(u => u.file.includes('.github/workflows/'))
            if (isWorkflowOnlyGroup && !hasWorkflowPermissions) {
              this.logger.warn(`⚠️ Skipping group ${group.name} — workflow-file updates require BUDDY_TOKEN with the workflow scope`)
              continue
            }

            // The previous group's lockfile tools wrote to the snapshot.
            await snapshot.reset()

            const openPRs = await gitProvider.getPullRequests('open')
            const branchName = this.branchFor(group, openPRs)
            const isSimilarTitle = (existing: string, title: string): boolean => this.isSimilarPRTitle(existing, title)
            const existingPR = openPRs.find(pr =>
              belongsToGroup(pr, group, { branch: branchName, title: this.prTitleFor(group) }, isSimilarTitle))

            if (existingPR) {
              this.logger.info(`🔄 Found existing PR #${existingPR.number}: ${existingPR.title}`)

              if (this.shouldAutoClosePR(existingPR, group.updates, snapshot.path)) {
                this.logger.info(`🔒 Auto-closing PR #${existingPR.number} due to config change`)
                await this.retirePullRequest(
                  gitProvider,
                  existingPR,
                  this.generateCloseReason(existingPR, snapshot.path),
                  'no longer produced by the current configuration',
                )
                continue
              }
            }

            const settled = await this.settleGroup(group, scanResult, gitProvider, existingPR)
            if (!settled) {
              this.logger.info(`🔕 Every update in ${group.name} was turned down, skipping`)
              continue
            }

            const fileUpdates = await this.generateAllFileUpdates(settled.updates, snapshot.path)
            // (#1360) For pantry/pkgx-style deps there may legitimately be none
            // (no JS lock/yaml writer for that dep type). Checked before any
            // branch is touched.
            if (fileUpdates.length === 0) {
              this.logger.info(`ℹ️ No file changes for group ${group.name}, skipping — leaving branches untouched`)
              continue
            }

            const title = this.prTitleFor(settled)

            // Everything a pull request says and commits, worked out once and only
            // when one is actually going to be written: release notes cost API
            // calls and a major analysis costs tokens, and most runs find an open
            // pull request that already carries these updates.
            let description: Promise<{ prBody: string, draft: boolean, changes: FileChange[] }> | undefined
            const describe = () => description ??= this.describeGroup(settled, fileUpdates, prGenerator)

            const refresh = async (pr: PullRequest): Promise<void> => {
              const { prBody } = await describe()
              await gitProvider.updatePullRequest(pr.number, {
                title,
                body: prBody,
                labels: this.labelsForRefresh(pr, settled, prGenerator),
                ...this.metadataFor(settled),
              })
              await this.events.emit('pr.updated', { number: pr.number, title, url: pr.url })
              this.logger.info(`🔗 ${pr.url}`)
            }

            if (existingPR) {
              // A mark left from when buddy closed it goes with the next rewrite.
              const isCurrent = this.checkIfUpdatesMatch(existingPR.body, settled.updates) && !wasClosedByBuddy(existingPR)

              // Matching updates are not enough: a pull request whose manifests
              // changed without the lock files they require (opened before
              // pantry.lock was regenerated, say) fails CI until refreshed.
              let missing: string[] = []
              if (isCurrent && gitProvider.getPullRequestFiles) {
                try {
                  const { missingLockFiles } = await import('./utils/lock-file')
                  missing = missingLockFiles(await gitProvider.getPullRequestFiles(existingPR.number), snapshot.path)
                }
                catch (error) {
                  this.logger.warn(`⚠️ Could not list the files of PR #${existingPR.number}; trusting it: ${formatError(error)}`)
                }
              }

              if (isCurrent && missing.length === 0) {
                this.logger.info(`✅ Existing PR has the same updates, skipping creation`)
                continue
              }
              if (missing.length > 0)
                this.logger.info(`🔒 PR #${existingPR.number} has the same updates but does not regenerate ${missing.join(', ')}; refreshing it`)

              const { changes } = await describe()

              // Always recreated from base, even when the content is identical:
              // that is what picks up fixes made on the base since. The full
              // file list goes along either way, because an empty commit would
              // leave the branch equal to base and GitHub closes such a PR.
              const { hasBranchDifferences } = await import('./utils/git')
              const changed = await hasBranchDifferences(changes, existingPR.head, this.projectPath)
              // Before the push, so that nothing merges on the old decision.
              const decision = evaluateAutoMergeForUpdates(settled.updates, existingPR.labels, this.config, existingPR.draft)
              if (!decision.eligible)
                await this.withdrawAutoMerge(gitProvider, existingPR, decision.reason)
              await gitProvider.commitChanges(existingPR.head, this.commitMessageFor(settled, changed ? '(updated)' : '(rebased)'), changes, baseBranch)
              await refresh(existingPR)
              this.logger.success(`✅ Updated existing PR #${existingPR.number}: ${title}`)
              continue
            }

            // Rate limit: stop creating new PRs if we've hit the cap for this run
            if (prsCreatedThisRun >= maxPRsPerRun) {
              this.logger.warn(`⚠️ Rate limit reached: already created ${prsCreatedThisRun} PRs this run (max: ${maxPRsPerRun}). Skipping remaining groups.`)
              break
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
                  this.logger.info(`🔄 Reopening PR #${retired.number}, which Buddy closed earlier`)
                  // GitHub only reopens a pull request whose own branch exists.
                  if (!(await gitProvider.branchExists(retired.head)))
                    await gitProvider.createBranch(retired.head, baseBranch)
                  const { changes } = await describe()
                  await gitProvider.commitChanges(retired.head, this.commitMessageFor(settled, '(reopened)'), changes, baseBranch)
                  await gitProvider.reopenPullRequest!(retired.number)
                  await refresh(retired)
                  this.logger.success(`✅ Reopened and updated PR #${retired.number}: ${title}`)
                  continue
                }
                catch (reopenError) {
                  this.logger.warn(`⚠️ Could not reopen PR #${retired.number}, opening a new one:`, reopenError)
                }
              }
            }

            // A failed reopen can leave the branch behind, restored.
            if (!(await gitProvider.branchExists(branchName)))
              await gitProvider.createBranch(branchName, baseBranch)

            const { prBody, draft, changes } = await describe()
            this.logger.info(`📝 Generated ${changes.length} file changes for ${group.name}`)

            // Commit changes (Renovate-style: branch is created from base, changes applied fresh)
            await gitProvider.commitChanges(branchName, this.commitMessageFor(settled), changes, baseBranch)

            const labels = this.labelsFor(settled, prGenerator)
            const pr = await gitProvider.createPullRequest({
              title,
              body: prBody,
              head: branchName,
              base: baseBranch,
              // A migration a maintainer must check should not look finished.
              draft,
              labels,
              ...this.metadataFor(settled),
            })

            prsCreatedThisRun++
            this.logger.success(`✅ Created PR #${pr.number}: ${pr.title} (${prsCreatedThisRun}/${maxPRsPerRun} this run)`)
            this.logger.info(`🔗 ${pr.url}`)

            await this.events.emit('pr.created', {
              number: pr.number,
              title: pr.title,
              url: pr.url,
              packages: settled.updates.map(update => update.name),
            })

            await this.queueAutoMerge(gitProvider, pr, settled.updates, labels)

            const groupDuration = Date.now() - groupStartTime
            this.logger.info(`⏱️  Total group processing took ${groupDuration}ms`)
          }
          catch (error) {
            // The same gap as a workflow-only group with no BUDDY_TOKEN (#1359),
            // discovered at push time: the token exists but may not write
            // workflows. Skipped with the remedy, like that case, rather than
            // failing every scheduled run until someone changes a permission.
            if (error instanceof Error && error.name === 'WorkflowPermissionError') {
              this.logger.warn(`⚠️ Skipping group ${group.name}: ${error.message}`)
              continue
            }
            this.logger.error(`❌ Failed to create PR for group ${group.name}:`, error)
            failedGroups.push({ name: group.name, error })
          }
        }
      })

      const totalPRDuration = Date.now() - prStartTime

      // One group failing should not stop the others, but it must not end in a
      // success either: a run that reports "completed" while every PR was
      // refused leaves a repository silently out of date for months.
      if (failedGroups.length > 0) {
        const reasons = failedGroups.map(failure => `${failure.name}: ${formatError(failure.error)}`).join('\n  ')
        throw new Error(`Could not create pull requests for ${failedGroups.length} of ${orderedGroups.length} group(s):\n  ${reasons}`)
      }

      this.logger.success(`✅ Completed PR creation for ${scanResult.groups.length} group(s) in ${totalPRDuration}ms`)
    }
    catch (error) {
      this.logger.error('Failed to create pull requests:', error)
      throw error
    }
  }

  /**
   * Check if a version should be respected (like "*", "latest", etc.)
   */
  private shouldRespectVersion(version: string): boolean {
    const respectLatest = this.config.packages?.respectLatest ?? true
    if (!respectLatest)
      return false

    const dynamicIndicators = ['latest', '*', 'main', 'master', 'develop', 'dev']
    const cleanVersion = version.toLowerCase().trim()
    return dynamicIndicators.includes(cleanVersion)
  }

  /**
   * Check dependency files for updates using ts-pantry
   */
  private async checkDependencyFilesForUpdates(packageFiles: PackageFile[]): Promise<UpdateCandidate[]> {
    const { isDependencyFile } = await import('./utils/dependency-file-parser')
    const { resolveDependencyFile } = await import('ts-pantry')

    const updates: UpdateCandidate[] = []

    // Filter to only dependency files (not package.json or lock files)
    const dependencyFiles = packageFiles.filter(file => isDependencyFile(file.path))

    this.logger.info(`⚡ Checking ${dependencyFiles.length} dependency files in parallel...`)

    // PARALLEL: Process all dependency files concurrently
    const filePromises = dependencyFiles.map(async (file) => {
      try {
        this.logger.info(`Checking dependency file: ${file.path}`)

        // Use ts-pantry to resolve latest versions
        const resolved = await resolveDependencyFile(file.path)

        const fileUpdates: UpdateCandidate[] = []

        for (const dep of resolved.allDependencies || []) {
          if (this.shouldRespectVersion(dep.constraint)) {
            this.logger.debug(`Skipping ${dep.name} - version "${dep.constraint}" should be respected`)
            continue
          }

          // Compare constraint version with resolved version
          if (dep.constraint !== dep.version && dep.version) {
            // Extract version prefix (^, ~, >=, etc.) from constraint
            // const prefixMatch = dep.constraint.match(/^(\D*)/)
            // const originalPrefix = prefixMatch ? prefixMatch[1] : ''
            const constraintVersion = dep.constraint.replace(/^[\^~>=<]+/, '')

            // Ensure we only propose upgrades, never downgrades
            if (!this.isNewerVersion(constraintVersion, dep.version)) {
              this.logger.debug(`Skipping ${dep.name} - latest (${dep.version}) is not newer than constraint (${constraintVersion})`)
              continue
            }

            // Determine update type
            const updateType = getUpdateType(constraintVersion, dep.version)

            // Don't add prefix here - let the file updater handle prefix preservation
            // This prevents double prefixes when the constraint already has one
            const newVersion = dep.version

            fileUpdates.push({
              name: dep.name,
              currentVersion: dep.constraint,
              newVersion,
              updateType,
              dependencyType: 'dependencies',
              file: file.path,
              alternatives: async () => {
                const { getAvailableVersions } = await import('ts-pantry')
                const versions = await getAvailableVersions(dep.name as Parameters<typeof getAvailableVersions>[0])
                return versions
                  .filter(version => this.isNewerVersion(constraintVersion, version) && this.isNewerVersion(version, dep.version))
                  .sort((a, b) => Bun.semver.order(b, a))
                  .map(version => ({ version, updateType: getUpdateType(constraintVersion, version) }))
              },
              metadata: undefined, // Could enhance with package metadata later
              releaseNotesUrl: undefined,
              changelogUrl: undefined,
              homepage: undefined,
            })
          }
        }

        return fileUpdates
      }
      catch (error) {
        this.logger.error(`Failed to check dependency file ${file.path}:`, error)
        return []
      }
    })

    // Wait for all file checks to complete
    const fileResults = await Promise.all(filePromises)
    updates.push(...fileResults.flat())

    return updates
  }

  /**
   * Check `build.zig.zon` dependencies for newer upstream releases.
   *
   * Zig package hashes are content-addressed, so an update has to rewrite both
   * the URL and its hash — and only `zig fetch` can compute the replacement.
   * When the toolchain is unavailable the whole pass is skipped rather than
   * proposing a manifest that would fail `zig build` with a hash mismatch.
   *
   * @param packageFiles - Scanned files, filtered to Zig manifests here
   * @returns Updates with the resolved hash carried in metadata
   */
  private async checkZigForUpdates(packageFiles: PackageFile[]): Promise<UpdateCandidate[]> {
    const { isZigManifest } = await import('./utils/zig-parser')
    const { fetchLatestZigVersion, fetchZigHash, isZigAvailable, parseZigSource, zigUrlForVersion }
      = await import('./utils/zig-registry')
    const { fetchGitHubReleases } = await import('./utils/github-releases')

    const zigFiles = packageFiles.filter(file => isZigManifest(file.path))
    if (zigFiles.length === 0)
      return []

    if (!(await isZigAvailable())) {
      this.logger.warn(
        '⚠️ Found Zig manifests but the zig toolchain is not available. '
        + 'Skipping Zig updates: their content-addressed hashes cannot be recomputed without `zig fetch`.',
      )
      return []
    }

    const token = getGitHubReadToken(this.config)
    const candidates = zigFiles.flatMap(file =>
      file.dependencies
        .filter(dep => dep.type === 'zig-dependencies')
        .map(dep => ({ file, dep })),
    )

    this.logger.info(`⚡ Checking ${candidates.length} Zig dependencies...`)

    const results = await Promise.all(candidates.map(async ({ file, dep }): Promise<UpdateCandidate | null> => {
      const url = dep.metadata?.url
      if (!url) {
        this.logger.debug(`Skipping ${dep.name}: no URL recorded`)
        return null
      }

      const source = parseZigSource(url)
      if (!source) {
        this.logger.debug(`Skipping ${dep.name}: only GitHub-hosted Zig dependencies can be checked`)
        return null
      }

      if (!dep.currentVersion || dep.currentVersion === 'unknown' || this.shouldRespectVersion(dep.currentVersion)) {
        this.logger.debug(`Skipping ${dep.name}: version "${dep.currentVersion}" should be respected or is unknown`)
        return null
      }

      const latest = await fetchLatestZigVersion(source, token)
      if (!latest || latest === dep.currentVersion)
        return null

      if (this.compareVersionsSafe(dep.currentVersion, latest) === 'at-or-beyond') {
        this.logger.debug(`Skipping ${dep.name}: ${latest} is not newer than ${dep.currentVersion}`)
        return null
      }

      const newUrl = zigUrlForVersion(url, latest)
      const hash = await fetchZigHash(newUrl)
      if (!hash) {
        this.logger.warn(`⚠️ Skipping ${dep.name} ${dep.currentVersion} → ${latest}: could not compute its package hash`)
        return null
      }

      let listed: Promise<Array<{ version: string, publishedAt?: Date }>> | undefined
      const releases = () => listed ??= fetchGitHubReleases(source.owner, source.repo, token, true).then(entries =>
        entries.map(({ tag, publishedAt }) => ({
          version: tag.trim().replace(/^v/i, ''),
          ...(publishedAt ? { publishedAt } : {}),
        })))

      this.logger.info(`📦 ${dep.name}: ${dep.currentVersion} → ${latest}`)
      return {
        name: dep.name,
        currentVersion: dep.currentVersion,
        newVersion: latest,
        updateType: getUpdateType(dep.currentVersion, latest),
        dependencyType: 'zig-dependencies' as const,
        file: file.path,
        resolved: { url: newUrl, hash },
        publishedAt: async () =>
          (await releases()).find(({ version }) => version === latest)?.publishedAt ?? null,
        alternatives: async () => (await releases())
          .filter(({ version }) => this.compareVersionsSafe(dep.currentVersion, version) === 'behind'
            && this.compareVersionsSafe(version, latest) === 'behind')
          .sort((a, b) => Bun.semver.order(b.version, a.version))
          .map(({ version, publishedAt }) => ({
            version,
            updateType: getUpdateType(dep.currentVersion, version),
            ...(publishedAt ? { publishedAt } : {}),
            resolve: async () => {
              const releaseUrl = zigUrlForVersion(url, version)
              const releaseHash = await fetchZigHash(releaseUrl)
              return releaseHash ? { url: releaseUrl, hash: releaseHash } : null
            },
          })),
      }
    }))

    return results.filter(update => update !== null)
  }

  /**
   * Check workflow actions for newer releases.
   *
   * @param packageFiles - Scanned files, filtered to workflows here
   * @returns Updates, with a commit SHA for actions pinned to one
   */
  private async checkGitHubActionsForUpdates(packageFiles: PackageFile[]): Promise<UpdateCandidate[]> {
    const { fetchActionTagCommit, fetchLatestActionVersion, isGitHubActionsFile, isVersionRef, sameActionVersion } = await import('./utils/github-actions-parser')
    const { fetchGitHubReleases } = await import('./utils/github-releases')
    const githubToken = getGitHubReadToken(this.config)

    const updates: UpdateCandidate[] = []

    // Filter to only GitHub Actions files
    const githubActionsFiles = packageFiles.filter(file => isGitHubActionsFile(file.path))

    this.logger.info(`🔍 Found ${githubActionsFiles.length} GitHub Actions workflow files`)

    // PARALLEL: Collect all action dependencies from all files
    const allActionChecks: Array<{ file: PackageFile, dep: any }> = []
    for (const file of githubActionsFiles) {
      const actionDeps = file.dependencies.filter(dep => dep.type === 'github-actions')
      this.logger.info(`Found ${actionDeps.length} GitHub Actions in ${file.path}`)
      actionDeps.forEach(dep => allActionChecks.push({ file, dep }))
    }

    // PARALLEL: Fetch all action versions concurrently
    this.logger.info(`⚡ Checking ${allActionChecks.length} GitHub Actions in parallel...`)
    const actionPromises = allActionChecks.map(async ({ file, dep }) => {
      try {
        this.logger.info(`Checking action: ${dep.name}@${dep.currentVersion}`)

        if (!dep.currentVersion || dep.currentVersion === 'unknown' || (!dep.metadata?.pinnedSha && this.shouldRespectVersion(dep.currentVersion))) {
          this.logger.debug(`Skipping action ${dep.name}@${dep.currentVersion} - version should be respected`)
          return null
        }

        if (!dep.metadata?.pinnedSha && !isVersionRef(dep.currentVersion)) {
          this.logger.debug(`Skipping ${dep.name}@${dep.currentVersion}: it follows a branch, not a version`)
          return null
        }

        // Fetch latest version for this action
        const latestVersion = await fetchLatestActionVersion(dep.name, githubToken)
        if (latestVersion && !isVersionRef(latestVersion)) {
          this.logger.debug(`Skipping ${dep.name}: its latest release, ${latestVersion}, is not a version`)
          return null
        }

        // Releases between the current version and the newest, for when a
        // policy rules the newest one out.
        const olderReleases = async (current: string): Promise<VersionCandidate[]> => {
          const [owner, repo] = dep.name.split('/')
          const releases = await fetchGitHubReleases(owner!, repo!, githubToken)
          return releases
            .filter(({ tag }) => isVersionRef(tag)
              && tag !== latestVersion
              && !this.isAtOrAheadActionVersion(current, tag)
              && this.isAtOrAheadActionVersion(latestVersion!, tag))
            .sort((a, b) => this.isAtOrAheadActionVersion(a.tag, b.tag) ? -1 : 1)
            .map(({ tag, publishedAt }) => ({
              version: tag,
              updateType: getUpdateType(current, tag),
              ...(publishedAt ? { publishedAt } : {}),
              ...(dep.metadata?.pinnedSha
                ? {
                    resolve: async () => {
                      const sha = await fetchActionTagCommit(dep.name, tag, githubToken)
                      return sha ? { sha } : null
                    },
                  }
                : {}),
            }))
        }

        if (latestVersion && dep.metadata?.pinnedSha) {
          // A SHA pin is compared through its `# vX.Y.Z` comment: a SHA never
          // equals a tag, so comparing them directly proposed an "update" on
          // every run and would have replaced the immutable pin with a tag.
          const pinnedVersion = dep.metadata.pinnedVersion
          if (!pinnedVersion) {
            this.logger.info(`Skipping ${dep.name}@${dep.currentVersion}: a SHA pin without a version comment cannot be compared`)
            return null
          }
          if (sameActionVersion(pinnedVersion, latestVersion) || this.isAtOrAheadActionVersion(pinnedVersion, latestVersion)) {
            this.logger.info(`No update needed for ${dep.name}: already pinned to ${pinnedVersion} (latest: ${latestVersion})`)
            return null
          }
          const sha = await fetchActionTagCommit(dep.name, latestVersion, githubToken)
          if (!sha) {
            this.logger.warn(`Could not resolve ${dep.name}@${latestVersion} to a commit; leaving the SHA pin alone`)
            return null
          }
          const updateType = getUpdateType(pinnedVersion, latestVersion)
          this.logger.info(`Update available: ${dep.name} ${pinnedVersion} → ${latestVersion} (${updateType}, pinned)`)
          return {
            name: dep.name,
            currentVersion: dep.currentVersion,
            newVersion: latestVersion,
            updateType,
            dependencyType: 'github-actions' as const,
            file: file.path,
            metadata: undefined,
            resolved: { sha },
            alternatives: () => olderReleases(pinnedVersion),
            releaseNotesUrl: `${getGitHubServerUrl(this.config)}/${dep.name}/releases`,
            changelogUrl: undefined,
            homepage: `${getGitHubServerUrl(this.config)}/${dep.name}`,
          }
        }

        if (latestVersion) {
          this.logger.info(`Latest version for ${dep.name}: ${latestVersion}`)

          if (latestVersion !== dep.currentVersion && !this.isAtOrAheadActionVersion(dep.currentVersion, latestVersion)) {
            // Determine update type
            const updateType = getUpdateType(dep.currentVersion, latestVersion)

            this.logger.info(`Update available: ${dep.name} ${dep.currentVersion} → ${latestVersion} (${updateType})`)

            return {
              name: dep.name,
              currentVersion: dep.currentVersion,
              newVersion: latestVersion,
              updateType,
              dependencyType: 'github-actions' as const,
              file: file.path,
              metadata: undefined,
              alternatives: () => olderReleases(dep.currentVersion),
              releaseNotesUrl: `${getGitHubServerUrl(this.config)}/${dep.name}/releases`,
              changelogUrl: undefined,
              homepage: `${getGitHubServerUrl(this.config)}/${dep.name}`,
            }
          }
          else {
            this.logger.info(`No update needed for ${dep.name}: already at ${latestVersion}`)
          }
        }
        else {
          this.logger.warn(`Could not fetch latest version for ${dep.name}`)
          this.unchecked.add(dep.name)
        }
        return null
      }
      catch (error) {
        this.logger.warn(`Failed to check version for action ${dep.name}:`, error)
        this.unchecked.add(dep.name)
        return null
      }
    })

    // Wait for all checks to complete
    const actionResults = await Promise.all(actionPromises)
    const validUpdates = actionResults.filter((update): update is NonNullable<typeof update> => update !== null)
    updates.push(...validUpdates)

    this.logger.info(`Generated ${updates.length} GitHub Actions updates`)

    // Additional safety: deduplicate updates by name, version, and file
    // This ensures no duplicate PackageUpdate objects make it to PR generation
    const deduplicatedUpdates = updates.reduce((acc, update) => {
      const existing = acc.find(u =>
        u.name === update.name
        && u.currentVersion === update.currentVersion
        && u.newVersion === update.newVersion
        && u.file === update.file,
      )
      if (!existing) {
        acc.push(update)
      }
      return acc
    }, [] as UpdateCandidate[])

    this.logger.info(`After deduplication: ${deduplicatedUpdates.length} unique GitHub Actions updates`)

    return deduplicatedUpdates
  }

  /**
   * Propose bumps to the runtimes declared under `engines`.
   *
   * Node and Deno publish releases on GitHub; the package managers publish to
   * npm. `resolveEngineVersion` knows which is which, and the lookups are the
   * clients this instance already has, so the npm side shares the registry
   * cache with everything else in the scan.
   *
   * @param packageFiles - Every scanned manifest
   * @returns One update per engine whose constraint no longer admits the newest release
   */
  private async checkEnginesForUpdates(packageFiles: PackageFile[]): Promise<PackageUpdate[]> {
    const { bumpEngineConstraint, engineUpdateType, resolveEngineVersion } = await import('./scanner/package-json-extras')
    const { fetchLatestActionVersion } = await import('./utils/github-actions-parser')

    const engines = packageFiles.flatMap(file =>
      file.dependencies
        .filter(dep => dep.type === 'engines')
        .map(dep => ({ file, dep })),
    )

    if (engines.length === 0)
      return []

    this.logger.info(`⚡ Checking ${engines.length} engine constraint(s)...`)

    const lookups = {
      npm: (name: string) => this.registryClient.getLatestVersion(name),
      // The action fetcher takes `owner/repo` and returns the latest release
      // tag, which is exactly the shape a runtime's GitHub releases have.
      github: (repo: string) => fetchLatestActionVersion(repo, getGitHubReadToken(this.config)),
    }

    const checks = engines.map(async ({ file, dep }): Promise<PackageUpdate | null> => {
      try {
        const latest = await resolveEngineVersion(dep.name, lookups)
        if (!latest)
          return null

        const proposed = bumpEngineConstraint(dep.currentVersion, latest)
        if (!proposed) {
          this.logger.debug(`${dep.name} ${dep.currentVersion} already admits ${latest}`)
          return null
        }

        this.logger.info(`Update available: ${dep.name} ${dep.currentVersion} → ${proposed}`)

        return {
          name: dep.name,
          currentVersion: dep.currentVersion,
          newVersion: proposed,
          updateType: engineUpdateType(dep.currentVersion, proposed),
          dependencyType: 'engines',
          file: file.path,
        }
      }
      catch (error) {
        this.logger.warn(`Could not check engine ${dep.name}:`, error)
        this.unchecked.add(dep.name)
        return null
      }
    })

    return (await Promise.all(checks)).filter((update): update is PackageUpdate => update !== null)
  }

  /**
   * Check Dockerfiles for updates
   */
  private async checkDockerfilesForUpdates(packageFiles: PackageFile[]): Promise<UpdateCandidate[]> {
    const { fetchDockerImageUpgrades, isDockerfile } = await import('./utils/dockerfile-parser')

    const updates: UpdateCandidate[] = []

    // Filter to only Dockerfile files
    const dockerfiles = packageFiles.filter(file => isDockerfile(file.path))

    this.logger.info(`🔍 Found ${dockerfiles.length} Dockerfile(s)`)

    // PARALLEL: Collect all Docker image dependencies from all files
    const allImageChecks: Array<{ file: PackageFile, dep: any }> = []
    for (const file of dockerfiles) {
      const imageDeps = file.dependencies.filter(dep => dep.type === 'docker-image')
      this.logger.info(`Found ${imageDeps.length} Docker images in ${file.path}`)
      imageDeps.forEach(dep => allImageChecks.push({ file, dep }))
    }

    // PARALLEL: Fetch all Docker image versions concurrently
    this.logger.info(`⚡ Checking ${allImageChecks.length} Docker images in parallel...`)
    const imagePromises = allImageChecks.map(async ({ file, dep }) => {
      try {
        this.logger.info(`Checking Docker image: ${dep.name}:${dep.currentVersion}`)

        if (this.shouldRespectVersion(dep.currentVersion)) {
          this.logger.debug(`Skipping ${dep.name} - version "${dep.currentVersion}" should be respected`)
          return null
        }

        // The current tag is passed so its variant and precision survive: an
        // `-alpine` image must not be "updated" to a Debian one.
        const [latestVersion, ...olderVersions] = await fetchDockerImageUpgrades(dep.name, dep.currentVersion, {
          ...(this.config.registries?.docker ? { registries: this.config.registries.docker } : {}),
          ...(this.config.packages?.includePrerelease !== undefined
            ? { includePrerelease: this.config.packages.includePrerelease }
            : {}),
        })

        if (latestVersion) {
          this.logger.info(`Latest version for ${dep.name}: ${latestVersion}`)

          if (latestVersion !== dep.currentVersion) {
            // Determine update type
            const updateType = getUpdateType(dep.currentVersion, latestVersion)

            this.logger.info(`Update available: ${dep.name} ${dep.currentVersion} → ${latestVersion} (${updateType})`)

            return {
              name: dep.name,
              currentVersion: dep.currentVersion,
              newVersion: latestVersion,
              updateType,
              dependencyType: 'docker-image' as const,
              file: file.path,
              alternatives: () => olderVersions.map(version => ({
                version,
                updateType: getUpdateType(dep.currentVersion, version),
              })),
              metadata: undefined,
              releaseNotesUrl: `https://hub.docker.com/r/${dep.name}/tags`,
              changelogUrl: undefined,
              homepage: `https://hub.docker.com/r/${dep.name}`,
            }
          }
          else {
            this.logger.info(`No update needed for ${dep.name}: already at ${latestVersion}`)
          }
        }
        else {
          this.logger.warn(`Could not fetch latest version for Docker image ${dep.name}`)
          this.unchecked.add(dep.name)
        }
        return null
      }
      catch (error) {
        this.logger.warn(`Failed to check version for Docker image ${dep.name}:`, error)
        this.unchecked.add(dep.name)
        return null
      }
    })

    // Wait for all checks to complete
    const imageResults = await Promise.all(imagePromises)
    const validUpdates = imageResults.filter((update): update is NonNullable<typeof update> => update !== null)
    updates.push(...validUpdates)

    this.logger.info(`Generated ${updates.length} Docker image updates`)

    // Deduplicate updates by name, version, and file
    const deduplicatedUpdates = updates.reduce((acc, update) => {
      const existing = acc.find(u =>
        u.name === update.name
        && u.currentVersion === update.currentVersion
        && u.newVersion === update.newVersion
        && u.file === update.file,
      )
      if (!existing) {
        acc.push(update)
      }
      return acc
    }, [] as UpdateCandidate[])

    this.logger.info(`After deduplication: ${deduplicatedUpdates.length} unique Docker image updates`)

    return deduplicatedUpdates
  }

  /**
   * Check if latest version is strictly newer than current
   */
  private isNewerVersion(current: string, latest: string): boolean {
    try {
      return Bun.semver.order(latest.replace(/^[v^~>=<@]+/, ''), current.replace(/^[v^~>=<@]+/, '')) > 0
    }
    catch {
      return false
    }
  }

  /**
   * Compare versions safely, distinguishing between "comparison succeeded"
   * and "comparison failed" (e.g., non-semver versions like GitHub Actions `v4`).
   * Returns:
   *   'at-or-beyond' — current is at or past the target
   *   'behind'       — current is behind the target
   *   'failed'       — could not compare (non-semver, malformed, etc.)
   */
  /**
   * True when both action tags are numeric (`v4`, `v4.2.1`) and `current` is already
   * at or ahead of `candidate`, preventing downgrades from LTS/backport releases.
   */
  private isAtOrAheadActionVersion(current: string, candidate: string): boolean {
    const normalize = (v: string): string | null => {
      const clean = v.trim().replace(/^v/i, '')
      if (!/^\d+(?:\.\d+){0,2}$/.test(clean))
        return null
      const parts = clean.split('.')
      while (parts.length < 3) parts.push('0')
      return parts.join('.')
    }
    const a = normalize(current)
    const b = normalize(candidate)
    if (!a || !b)
      return false
    try {
      return Bun.semver.order(b, a) <= 0
    }
    catch {
      return false
    }
  }

  /**
   * Read declared versions from root and workspace package.json files, keyed by
   * package name. Range prefixes stay in place — compareVersionsSafe strips
   * them. Returns an empty map when no manifests are readable.
   */
  private readDeclaredNpmVersions(root: string = this.projectPath): Map<string, string> {
    const declared = new Map<string, string>()
    const readManifest = (manifestPath: string): void => {
      try {
        if (!fs.existsSync(manifestPath))
          return
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
          const block = manifest[section]
          if (!block || typeof block !== 'object')
            continue
          for (const [name, version] of Object.entries(block)) {
            if (typeof version === 'string' && !declared.has(name))
              declared.set(name, version)
          }
        }
      }
      catch (error) {
        this.logger.debug(`Could not read declared versions from ${manifestPath}:`, error)
      }
    }

    const rootManifest = join(root, 'package.json')
    readManifest(rootManifest)

    // Also inspect workspace package.json files when root declares `workspaces`
    try {
      if (fs.existsSync(rootManifest)) {
        const rootPkg = JSON.parse(fs.readFileSync(rootManifest, 'utf8'))
        const patterns: string[] = Array.isArray(rootPkg.workspaces)
          ? rootPkg.workspaces
          : Array.isArray(rootPkg.workspaces?.packages)
            ? rootPkg.workspaces.packages
            : []
        const { Glob } = require('bun')
        for (const pattern of patterns) {
          if (typeof pattern !== 'string' || pattern.startsWith('!'))
            continue
          const cleanPattern = pattern.replace(/\/+$/, '')
          const glob = new Glob(`${cleanPattern}/package.json`)
          for (const rel of glob.scanSync({ cwd: root, onlyFiles: true })) {
            readManifest(join(root, rel))
          }
        }
      }
    }
    catch (error) {
      this.logger.debug('Could not scan workspace manifests for declared versions:', error)
    }

    return declared
  }

  private compareVersionsSafe(current: string, target: string): 'at-or-beyond' | 'behind' | 'failed' {
    try {
      const cleanTarget = target.replace(/^[v^~>=<@]+/, '')
      const cleanCurrent = current.replace(/^[v^~>=<@]+/, '')

      // Ensure both versions look like semver (at least x.y.z)
      // Short versions like "4" or "v4" are not comparable via semver
      if (!/^\d+\.\d+/.test(cleanTarget) || !/^\d+\.\d+/.test(cleanCurrent)) {
        return 'failed'
      }

      const order = Bun.semver.order(cleanTarget, cleanCurrent)
      return order > 0 ? 'behind' : 'at-or-beyond'
    }
    catch {
      return 'failed'
    }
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
  async generateAllFileUpdates(
    updates: PackageUpdate[],
    root: string = this.projectPath,
  ): Promise<Array<{ path: string, content: string, type: 'update' }>> {
    const fileUpdates: Array<{ path: string, content: string, type: 'update' }> = []

    // Handle package.json updates (merging both dependency and engine edits per file so
    // an engine update and a dependency update to the same `package.json` never overwrite each other).
    const packageJsonUpdates = updates.filter(update =>
      update.file.endsWith('package.json')
      && update.dependencyType !== 'engines'
      && update.dependencyType !== 'catalog'
      && !update.file.includes('.yaml')
      && !update.file.includes('.yml')
      && !update.file.includes('.github/workflows/'),
    )
    const engineUpdates = updates.filter(update => update.dependencyType === 'engines')
    const catalogUpdates = updates.filter(update => update.dependencyType === 'catalog')
    const { applyCatalogUpdates } = await import('./scanner/catalog-scan')

    const updatesByPackageFile = new Map<string, { deps: PackageUpdate[], engines: PackageUpdate[], catalogs: PackageUpdate[] }>()
    const ensureEntry = (file: string) => {
      let entry = updatesByPackageFile.get(file)
      if (!entry) {
        entry = { deps: [], engines: [], catalogs: [] }
        updatesByPackageFile.set(file, entry)
      }
      return entry
    }
    for (const update of packageJsonUpdates)
      ensureEntry(update.file).deps.push(update)
    for (const update of engineUpdates)
      ensureEntry(update.file).engines.push(update)
    // Bun keeps its catalogs in the root manifest, beside the dependencies.
    for (const update of catalogUpdates.filter(update => update.file.endsWith('package.json')))
      ensureEntry(update.file).catalogs.push(update)

    const applyEngineUpdatesFn = engineUpdates.length > 0
      ? (await import('./scanner/package-json-extras')).applyEngineUpdates
      : null

    // Process each package.json file once, combining dependency and engine edits
    const hasCustomProjectPath = root !== process.cwd()
    for (const [packageJsonPath, { deps: packageUpdates, engines: fileEngines, catalogs: fileCatalogs }] of updatesByPackageFile) {
      try {
        const resolvedPath = isAbsolute(packageJsonPath) || !hasCustomProjectPath
          ? packageJsonPath
          : join(root, packageJsonPath)
        const originalContent = fs.readFileSync(resolvedPath, 'utf-8')
        let packageJsonContent = applyCatalogUpdates(originalContent, fileCatalogs, 'package.json')

        if (fileEngines.length > 0 && applyEngineUpdatesFn) {
          packageJsonContent = applyEngineUpdatesFn(packageJsonContent, fileEngines)
          if (packageJsonContent === originalContent)
            this.logger.warn(`⚠️ No engine changes written to ${packageJsonPath}`)
        }

        if (packageUpdates.length > 0) {
          // Parse to understand structure
          const packageJson = JSON.parse(packageJsonContent)

          // Apply updates using string replacement to preserve formatting
          for (const update of packageUpdates) {
            let packageFound = false

            // Clean package name (remove dependency type info like "(dev)")
            const cleanPackageName = update.name.replace(/\s*\(dev\)$/, '').replace(/\s*\(peer\)$/, '').replace(/\s*\(optional\)$/, '')

            // Update the package in EVERY dependency section where it appears
            const dependencySections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']

            for (const section of dependencySections) {
              if (packageJson[section] && packageJson[section][cleanPackageName]) {
                const currentVersionInFile = packageJson[section][cleanPackageName]

                // A workspace, file, link, catalog or git range is left as it is.
                if (typeof currentVersionInFile !== 'string' || isLocationRange(currentVersionInFile)) {
                  packageFound = true
                  continue
                }

                packageFound = true

                // A pin is written exactly as configured, operator included.
                const isRange = /^(?:[\^~>=<]|v\d)/i.test(update.newVersion)
                const newVersion = isRange
                  ? update.newVersion
                  : rewriteNpmRange(currentVersionInFile, update.newVersion, { widen: section === 'peerDependencies' })
                if (newVersion)
                  packageJsonContent = setJsonString(packageJsonContent, [section, cleanPackageName], newVersion)
              }
            }

            if (!packageFound) {
              this.logger.warn(`Package ${cleanPackageName} not found in ${packageJsonPath}`)
            }
          }
        }

        if (packageJsonContent !== originalContent) {
          fileUpdates.push({
            path: packageJsonPath,
            content: packageJsonContent,
            type: 'update' as const,
          })
        }
      }
      catch (error) {
        this.logger.warn(`Failed to update ${packageJsonPath}:`, error)
      }
    }

    // Handle dependency file updates (deps.yaml, dev-deps.yaml, dependencies.yaml, pkgx.yaml, .deps.yaml, etc.)
    const { isDependencyFile, generateDependencyFileUpdates } = await import('./utils/dependency-file-parser')
    const dependencyFileUpdates = updates.filter((update) => {
      if (update.file.includes('.github/workflows/') || update.dependencyType === 'docker-image')
        return false
      const fileName = update.file.split('/').pop() || ''
      return isDependencyFile(update.file) || /(?:^|[-_.])(?:deps|dependencies)\.ya?ml$/i.test(fileName)
    })
    if (dependencyFileUpdates.length > 0) {
      try {
        // Pass only the dependency file updates to avoid cross-contamination
        const depFileUpdates = hasCustomProjectPath
          ? await generateDependencyFileUpdates(dependencyFileUpdates, root)
          : await generateDependencyFileUpdates(dependencyFileUpdates)
        fileUpdates.push(...depFileUpdates)
      }
      catch (error) {
        this.logger.error('Failed to generate dependency file updates:', error)
        // Continue with other updates even if dependency file updates fail
      }
    }

    // Handle Composer updates
    // Only process if we have composer updates to avoid unnecessary processing
    const composerUpdates = updates.filter(update =>
      update.file.endsWith('composer.json') || update.file.endsWith('composer.lock'),
    )
    if (composerUpdates.length > 0) {
      try {
        const { generateComposerUpdates } = await import('./utils/composer-parser')
        // Pass only the composer updates for this specific group to prevent cross-contamination
        const compUpdates = hasCustomProjectPath
          ? await generateComposerUpdates(composerUpdates, root)
          : await generateComposerUpdates(composerUpdates)
        fileUpdates.push(...compUpdates)
      }
      catch (error) {
        this.logger.error('Failed to generate Composer updates:', error)
        // Continue with other updates even if Composer updates fail
      }
    }

    // Handle GitHub Actions updates
    // Only process if we have GitHub Actions updates to avoid unnecessary processing
    const githubActionsUpdates = updates.filter(update =>
      update.file.includes('.github/workflows/'),
    )
    if (githubActionsUpdates.length > 0) {
      try {
        const { generateGitHubActionsUpdates } = await import('./utils/github-actions-parser')
        // Pass only the GitHub Actions updates for this specific group
        const ghActionsUpdates = hasCustomProjectPath
          ? await generateGitHubActionsUpdates(githubActionsUpdates, root)
          : await generateGitHubActionsUpdates(githubActionsUpdates)
        fileUpdates.push(...ghActionsUpdates)
      }
      catch (error) {
        this.logger.error('Failed to generate GitHub Actions updates:', error)
        // Continue with other updates even if GitHub Actions updates fail
      }
    }

    // Handle Dockerfile updates
    // Only process if we have Dockerfile updates to avoid unnecessary processing
    const dockerfileUpdates = updates.filter(update =>
      update.dependencyType === 'docker-image',
    )
    if (dockerfileUpdates.length > 0) {
      try {
        const { generateDockerfileUpdates } = await import('./utils/dockerfile-parser')
        // Pass only the Dockerfile updates for this specific group
        // Passed through so a digest on a private image can be re-resolved
        // with the same credentials the scan used to find the tag.
        const dockerUpdates = hasCustomProjectPath
          ? await generateDockerfileUpdates(
              dockerfileUpdates,
              this.config.registries?.docker,
              root,
            )
          : await generateDockerfileUpdates(
              dockerfileUpdates,
              this.config.registries?.docker,
            )
        fileUpdates.push(...dockerUpdates)
      }
      catch (error) {
        this.logger.error('Failed to generate Dockerfile updates:', error)
        // Continue with other updates even if Dockerfile updates fail
      }
    }

    // Handle Zig manifest updates
    const zigManifestUpdates = updates.filter(update =>
      update.dependencyType === 'zig-dependencies',
    )
    if (zigManifestUpdates.length > 0) {
      try {
        const { generateZigManifestUpdates } = await import('./utils/zig-parser')
        const zigUpdates = hasCustomProjectPath
          ? await generateZigManifestUpdates(zigManifestUpdates, root)
          : await generateZigManifestUpdates(zigManifestUpdates)
        fileUpdates.push(...zigUpdates)
      }
      catch (error) {
        this.logger.error('Failed to generate Zig manifest updates:', error)
        // Continue with other updates even if Zig updates fail
      }
    }

    // pnpm catalog entries live in the workspace file, not in any package.json.
    for (const path of new Set(catalogUpdates.map(update => update.file).filter(file => !file.endsWith('package.json')))) {
      try {
        const original = await Bun.file(join(root, path)).text()
        const content = applyCatalogUpdates(original, catalogUpdates.filter(update => update.file === path), path)

        if (content === original)
          this.logger.warn(`⚠️ No catalog changes written to ${path}`)
        else
          fileUpdates.push({ path, content, type: 'update' })
      }
      catch (error) {
        this.logger.error('Failed to generate pnpm catalog updates:', error)
      }
    }

    fileUpdates.push(...await this.generateAdapterFileUpdates(updates, root))

    return fileUpdates
  }

  /**
   * Write updates for the ecosystems behind the adapter interface.
   *
   * Each adapter owns its own write, because every manifest format has its own
   * quoting and operator vocabulary — a shared rewriter would flatten a
   * Gemfile's `~>` into a pin and a Python `~=` into `==`.
   *
   * Updates are grouped by file so a manifest with several changed
   * dependencies is written once, and applied in sequence against the
   * accumulating content rather than against the original.
   *
   * @param updates - Every update in the group
   * @param root - Directory the manifests are read from
   * @returns File changes for the adapter-owned manifests
   */
  private async generateAdapterFileUpdates(
    updates: PackageUpdate[],
    root: string,
  ): Promise<Array<{ path: string, content: string, type: 'update' }>> {
    const { adapterNamed } = await import('./ecosystems')

    const byFile = new Map<string, PackageUpdate[]>()
    for (const update of updates) {
      if (!adapterNamed(update.dependencyType))
        continue

      const existing = byFile.get(update.file)
      if (existing)
        existing.push(update)
      else
        byFile.set(update.file, [update])
    }

    const changes: Array<{ path: string, content: string, type: 'update' }> = []
    const ecosystems = new Set<string>()

    for (const [file, fileUpdates] of byFile) {
      const adapter = adapterNamed(fileUpdates[0].dependencyType)
      if (!adapter)
        continue

      ecosystems.add(adapter.name)

      try {
        const path = join(root, file)
        const original = await Bun.file(path).text()

        let content = original
        for (const update of fileUpdates) {
          content = adapter.applyUpdate(content, {
            name: update.name,
            currentVersion: update.currentVersion,
            newVersion: update.newVersion,
            section: update.dependencyType,
            ...(update.resolved?.hashes ? { hashes: update.resolved.hashes } : {}),
          })
        }

        // An unchanged file means no dependency matched, which is a parser or
        // writer disagreement rather than a no-op worth committing.
        if (content === original) {
          this.logger.warn(`⚠️ ${adapter.name}: no changes written to ${file}`)
          continue
        }

        changes.push({ path: file, content, type: 'update' })
      }
      catch (error) {
        this.logger.error(`Failed to write ${adapter.name} updates to ${file}:`, error)
      }
    }

    return [...changes, ...await this.regenerateAdapterLockfiles(changes, [...ecosystems], root)]
  }

  /**
   * Bring the adapter ecosystems' lockfiles back in step with their manifests.
   *
   * `regenerateLockfiles` and every adapter's `postWrite` were written, tested
   * and exported, and nothing called them — so a Python, Rust, Go or Ruby
   * manifest was updated and its lockfile left describing the old version.
   * That is precisely the `lockfile-drift` failure `fix-ci` exists to
   * diagnose, arriving on a pull request buddy opened itself.
   *
   * The manifests are written to disk first because `postWrite` runs the
   * ecosystem's own tool against the working tree — it reads the file, not the
   * change about to be committed. That is why `root` should be a base snapshot
   * rather than a checkout somebody is working in.
   *
   * @param changes - Manifest changes already produced
   * @param ecosystems - Ecosystem names whose manifests changed
   * @param root - Directory to write the manifests and run the tools in
   * @returns File changes for the regenerated lockfiles
   */
  private async regenerateAdapterLockfiles(
    changes: Array<{ path: string, content: string, type: 'update' }>,
    ecosystems: string[],
    root: string,
  ): Promise<Array<{ path: string, content: string, type: 'update' }>> {
    if (changes.length === 0 || ecosystems.length === 0)
      return []

    const { regenerateLockfiles } = await import('./ecosystems')

    try {
      for (const change of changes)
        await Bun.write(join(root, change.path), change.content)
    }
    catch (error) {
      // Without the manifests on disk the tools would lock the old versions,
      // which is worse than leaving the lockfile alone.
      this.logger.warn(`⚠️ Could not stage manifests for lockfile regeneration: ${error}`)
      return []
    }

    const { regenerated, notes } = await regenerateLockfiles(root, ecosystems, undefined, changes.map(change => change.path))

    // A missing tool is reported rather than swallowed: the pull request will
    // carry a manifest its lockfile does not match, and that is worth saying.
    for (const note of notes)
      this.logger.info(`ℹ️ ${note}`)

    const locked: Array<{ path: string, content: string, type: 'update' }> = []

    for (const lockfile of regenerated) {
      try {
        locked.push({
          path: lockfile,
          content: await Bun.file(join(root, lockfile)).text(),
          type: 'update',
        })
        this.logger.info(`🔒 Regenerated ${lockfile}`)
      }
      catch (error) {
        this.logger.warn(`⚠️ Could not read the regenerated ${lockfile}: ${error}`)
      }
    }

    return locked
  }

  /**
   * Run the full update process
   */
  async run(): Promise<UpdateScanResult> {
    const scanResult = await this.scanBaseBranch()

    if (scanResult.updates.length === 0) {
      this.logger.info('No updates available!')
      return scanResult
    }

    // Create PRs if configured
    if (this.config.pullRequest) {
      await this.createPullRequests(scanResult)
    }

    return scanResult
  }

  /**
   * Check specific packages for updates
   */
  async checkPackages(packageNames: string[]): Promise<PackageUpdate[]> {
    this.logger.info(`Checking specific packages: ${packageNames.join(', ')}`)
    return this.applyVersionPolicy(await this.registryClient.getUpdatesForPackages(packageNames))
  }

  /**
   * Check packages using glob pattern
   */
  async checkPackagesWithPattern(pattern: string): Promise<PackageUpdate[]> {
    this.logger.info(`Checking packages with pattern: ${pattern}`)
    return this.applyVersionPolicy(await this.registryClient.getUpdatesWithPattern(pattern))
  }

  /**
   * Settle every candidate on the newest version this configuration allows.
   *
   * @param candidates - Updates as the scan found them
   * @param strategy - Strategy to use instead of the configured one
   * @returns The updates that may be proposed, at the version they may move to
   */
  private async applyVersionPolicy(candidates: UpdateCandidate[], strategy = this.config.packages?.strategy ?? 'all'): Promise<PackageUpdate[]> {
    const rules = this.activeRules()
    const isSafe = this.config.security?.enabled === false
      ? () => true
      : createAdvisoryCheck(this.advisories, candidates, this.config.security?.minimumSeverity)
    const settled = await mapWithConcurrency(
      candidates,
      candidate => settleVersion(candidate, async (update, publishedAt) => {
        if (!this.isUpdateTypeAllowed(update, rules, strategy) || !await this.isOldEnough(update, rules, publishedAt))
          return false
        const isAllowed = await isSafe(update)
        if (!isAllowed)
          this.logger.warn(`🔒 Not proposing ${update.name} ${update.newVersion}: it has a known vulnerability that ${update.currentVersion} does not`)
        return isAllowed
      }),
      10,
    )

    const allowed = settled.filter((update): update is PackageUpdate => update !== null)
    if (allowed.length < candidates.length)
      this.logger.info(`📋 Version policy held back ${candidates.length - allowed.length} package(s) with no eligible version`)

    return allowed
  }

  /**
   * Whether the strategy, `excludeMajor` and the package rules permit an
   * update of this size. A rule's own strategy overrides both global settings.
   */
  private isUpdateTypeAllowed(update: PackageUpdate, rules: PackageRule[], strategy: UpdateStrategy): boolean {
    const effects = resolveRuleEffects(update, rules)
    if (!effects.enabled)
      return false

    if (this.config.packages?.excludeMajor && update.updateType === 'major'
      && effects.strategy !== 'all' && effects.strategy !== 'major') {
      return false
    }

    return strategyAllows(effects.strategy ?? strategy, update.updateType)
  }

  /** Whether a version has been public for as long as the configuration asks. */
  private async isOldEnough(update: PackageUpdate, rules: PackageRule[], publishedAt?: ReleaseDate): Promise<boolean> {
    // A rule can hold a package longer, or shorter, than the repository does.
    const required = resolveRuleEffects(update, rules).minimumReleaseAge
      ?? this.config.packages?.minimumReleaseAge
      ?? 0

    if (required === 0)
      return true

    const published = typeof publishedAt === 'function' ? await publishedAt() : publishedAt
    return this.registryClient.meetsMinimumReleaseAge(
      update.name,
      update.newVersion,
      // Pantry packages share npm's dependency types but not its registry.
      ecosystemOf(update) === 'pkgx' ? 'pkgx' : update.dependencyType,
      required,
      published ?? undefined,
    )
  }

  /**
   * Group updates based on configuration
   */
  private groupUpdatesByConfig(updates: PackageUpdate[]): UpdateGroup[] {
    const groups: UpdateGroup[] = []

    // Rule-supplied `groupName` is claimed first, so `packages.rules` and the
    // legacy `packages.groups` produce one set of groups rather than two
    // mechanisms competing for the same updates.
    const { grouped, remaining } = this.groupByRuleNames(updates)
    groups.push(...grouped)

    const ungroupedUpdates = [...remaining]

    // Process configured groups
    if (this.config.packages?.groups) {
      for (const groupConfig of this.config.packages.groups) {
        const groupUpdates: PackageUpdate[] = []

        // Find updates matching group patterns. Use Bun's Glob (already used
        // elsewhere in this file for ignorePaths) instead of the naive
        // `pattern.replace('*', '.*')` → new RegExp, which
        //   (a) didn't escape other regex metacharacters (ReDoS + parse errors), and
        //   (b) only replaced the FIRST `*`, so `@types/*-foo` never matched.
        // Track claimed updates by index for O(n) removal instead of indexOf+splice.
        // eslint-disable-next-line ts/no-require-imports
        const { Glob } = require('bun')
        const claimedIndices = new Set<number>()
        for (const pattern of groupConfig.patterns) {
          let glob: InstanceType<typeof Glob>
          try {
            glob = new Glob(pattern)
          }
          catch (error) {
            this.logger.warn(`Invalid group pattern '${pattern}':`, error)
            continue
          }
          ungroupedUpdates.forEach((update, index) => {
            if (!claimedIndices.has(index) && glob.match(update.name)) {
              groupUpdates.push(update)
              claimedIndices.add(index)
            }
          })
        }
        if (claimedIndices.size > 0) {
          for (let i = ungroupedUpdates.length - 1; i >= 0; i--) {
            if (claimedIndices.has(i))
              ungroupedUpdates.splice(i, 1)
          }
        }

        // Apply group-specific strategy if defined
        let filteredUpdates = groupUpdates
        if (groupConfig.strategy) {
          filteredUpdates = groupUpdates.filter(update => strategyAllows(groupConfig.strategy!, update.updateType))
        }

        // Note: minimum release age filtering is already applied globally before
        // grouping. Push only when something survives the group's strategy filter —
        // an empty group would otherwise reach the PR loop as a no-op entry.
        if (filteredUpdates.length > 0) {

          groups.push({
            name: groupConfig.name,
            updates: filteredUpdates,
            updateType: this.getHighestUpdateType(filteredUpdates),
            title: `chore(deps): update ${groupConfig.name}`,
            body: `Update ${filteredUpdates.length} packages in ${groupConfig.name} group`,
          })
        }
      }
    }

    // Add remaining ungrouped updates as default groups
    if (ungroupedUpdates.length > 0) {
      const prioritizeSecurity = this.config.security?.prioritize ?? true
      const defaultGroups = groupUpdates(ungroupedUpdates, { prioritizeSecurity })
      groups.push(...defaultGroups)
    }

    return groups
  }

  /**
   * Claim updates into the groups their rules named.
   *
   * Only `packages.rules` participates: legacy `packages.groups` keeps its own
   * path below, including its per-group strategy filtering, so existing
   * configurations behave exactly as before.
   *
   * @param updates - Candidate updates
   * @returns The rule-named groups and everything left over
   */
  private groupByRuleNames(updates: PackageUpdate[]): { grouped: UpdateGroup[], remaining: PackageUpdate[] } {
    const rules = this.config.packages?.rules ?? []
    if (rules.length === 0)
      return { grouped: [], remaining: updates }

    const byName = new Map<string, PackageUpdate[]>()
    const remaining: PackageUpdate[] = []

    for (const update of updates) {
      const groupName = resolveRuleEffects(update, rules).groupName
      if (!groupName) {
        remaining.push(update)
        continue
      }

      const existing = byName.get(groupName)
      if (existing)
        existing.push(update)
      else
        byName.set(groupName, [update])
    }

    const grouped = [...byName.entries()].map(([name, groupUpdates]) => ({
      name,
      updates: groupUpdates,
      updateType: this.getHighestUpdateType(groupUpdates),
      title: `chore(deps): update ${name}`,
      body: `Update ${groupUpdates.length} packages in ${name} group`,
    }))

    return { grouped, remaining }
  }

  /**
   * Get the highest update type from a list of updates
   */
  private getHighestUpdateType(updates: PackageUpdate[]): 'major' | 'minor' | 'patch' {
    if (updates.some(u => u.updateType === 'major'))
      return 'major'
    if (updates.some(u => u.updateType === 'minor'))
      return 'minor'
    return 'patch'
  }

  /**
   * Generate a deterministic branch name for a group
   * This ensures the same group always gets the same branch name,
   * preventing duplicate PRs from being created
   */
  private generateBranchName(group: UpdateGroup): string {
    // Normalize group name to create a stable branch name
    const normalizedName = group.name
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9-]/g, '') // Remove any special characters
      .replace(/-+/g, '-') // Collapse multiple hyphens
      .replace(/^-|-$/g, '') // Trim leading/trailing hyphens

    return `buddy/update-${normalizedName}`
  }

  /**
   * The branch for a group's pull request.
   *
   * Names that differ only in punctuation make the same branch. The second
   * group to want it gets a name of its own instead of the first one's pull
   * request.
   */
  private branchFor(group: UpdateGroup, openPRs: PullRequest[]): string {
    const branch = this.generateBranchName(group)
    const isTaken = openPRs.some((pr) => {
      const owner = pr.head === branch && !pr.isFromFork ? parseManifest(pr.body)?.group : undefined
      return owner !== undefined && owner !== group.name
    })
    return isTaken ? `${branch}-${Bun.hash.crc32(group.name).toString(16)}` : branch
  }

  /**
   * Check if two PR titles are similar (for dependency updates)
   * This is used to find existing PRs that should be updated instead of creating new ones
   */
  private isSimilarPRTitle(existingTitle: string, newTitle: string): boolean {
    // Exact match is always similar
    if (existingTitle.toLowerCase() === newTitle.toLowerCase()) {
      return true
    }

    const existingLower = existingTitle.toLowerCase()
    const newLower = newTitle.toLowerCase()

    // Match ecosystem-specific groups: GitHub Actions and Docker have their own PRs
    const existingIsGHActions = existingLower.includes('github actions')
    const newIsGHActions = newLower.includes('github actions')
    if (existingIsGHActions && newIsGHActions)
      return true
    if (existingIsGHActions !== newIsGHActions)
      return false

    const existingIsDocker = existingLower.includes('docker image')
    const newIsDocker = newLower.includes('docker image')
    if (existingIsDocker && newIsDocker)
      return true
    if (existingIsDocker !== newIsDocker)
      return false

    // Match grouped updates: both are for "all non-major" or similar grouped patterns
    const groupedPatterns = [
      /update all non-major/i,
      /update \d+ dependenc(y|ies)/i,
      /update.*\(minor\)/i,
      /update.*\(patch\)/i,
      /update.*\(major\)/i,
    ]

    const existingIsGrouped = groupedPatterns.some(p => p.test(existingTitle))
    const newIsGrouped = groupedPatterns.some(p => p.test(newTitle))

    // If both are grouped updates, they're similar (same PR should be updated)
    if (existingIsGrouped && newIsGrouped) {
      // But differentiate between major and non-major
      const existingIsMajor = existingLower.includes('(major)') || existingLower.includes('major update')
      const newIsMajor = newLower.includes('(major)') || newLower.includes('major update')

      // Only match if both are major or both are non-major
      return existingIsMajor === newIsMajor
    }

    // For single dependency updates, match by package name
    if (newLower.includes('update dependency ')) {
      const newPackageMatch = newTitle.match(/update dependency (\S+)/i)
      const existingPackageMatch = existingTitle.match(/update dependency (\S+)/i)

      if (newPackageMatch && existingPackageMatch) {
        // Only similar if same package name (ignoring version)
        return newPackageMatch[1] === existingPackageMatch[1]
      }
    }

    // If one is grouped and one is individual, they're different
    if (existingIsGrouped !== newIsGrouped) {
      return false
    }

    // Different specific dependencies are different PRs
    if (existingLower.includes('dependency ') && newLower.includes('dependency ')) {
      return false
    }

    // Otherwise, not similar
    return false
  }

  /**
   * Check if existing PR body contains the same package updates
   */
  private checkIfUpdatesMatch(existingPRBody: string, newUpdates: PackageUpdate[]): boolean {
    if (!existingPRBody)
      return false

    // Use the unified extraction method that handles all table formats
    // (both ASCII -> and Unicode → arrows, all package types)
    const existingPRUpdates = this.extractPackageUpdatesFromPRBody(existingPRBody)
    const existingUpdates = new Map<string, { from: string, to: string }>()

    for (const update of existingPRUpdates) {
      existingUpdates.set(update.name, { from: update.currentVersion, to: update.newVersion })
    }

    // Check if all new updates are already covered
    for (const update of newUpdates) {
      const existing = existingUpdates.get(update.name)
      if (!existing) {
        return false // Missing update
      }

      // Normalize versions for comparison (strip prefixes like ^, ~, v, >=)
      const existingTo = existing.to.replace(/^[v^~>=<]+/, '')
      const newVersion = update.newVersion.replace(/^[v^~>=<]+/, '')
      if (existingTo !== newVersion) {
        return false // Different target version
      }
    }

    // Compare against the set of unique package names in `newUpdates` so monorepos
    // declaring the same package in multiple `package.json` files do not fail the
    // count check and loop forever force-pushing unchanged PRs.
    const uniqueNewNames = new Set(newUpdates.map(u => u.name))
    return existingUpdates.size === uniqueNewNames.size
  }

  /**
   * Check if a PR should be auto-closed due to configuration changes
   * This handles cases where:
   * 1. respectLatest config changed from false to true, making dynamic version updates invalid
   * 2. ignorePaths config changed to exclude paths that existing PRs contain updates for
   * 3. Dependency files (like composer.json) were removed from the project
   */
  private shouldAutoClosePR(existingPR: PullRequest, _newUpdates: PackageUpdate[], root: string = this.projectPath): boolean {
    // Check for respectLatest config changes
    const shouldCloseForRespectLatest = this.shouldAutoCloseForRespectLatest(existingPR)
    if (shouldCloseForRespectLatest) {
      return true
    }

    // Check for ignorePaths config changes
    const shouldCloseForIgnorePaths = this.shouldAutoCloseForIgnorePaths(existingPR)
    if (shouldCloseForIgnorePaths) {
      return true
    }

    // Check for removed dependency files
    const shouldCloseForRemovedFiles = this.shouldAutoCloseForRemovedFiles(existingPR, root)
    if (shouldCloseForRemovedFiles) {
      return true
    }

    return false
  }

  /**
   * Check if a PR should be auto-closed due to respectLatest config changes
   */
  private shouldAutoCloseForRespectLatest(existingPR: PullRequest): boolean {
    const respectLatest = this.config.packages?.respectLatest ?? true

    // Only auto-close if respectLatest is true (the new default behavior)
    if (!respectLatest) {
      return false
    }

    // Use the unified extraction method to get actual version data from the PR
    // This avoids false positives from searching the full body text for words like "main"
    const dynamicIndicators = ['latest', '*', 'main', 'master', 'develop', 'dev']
    const prUpdates = this.extractPackageUpdatesFromPRBody(existingPR.body)

    if (prUpdates.length === 0) {
      return false
    }

    // Check if any extracted packages have dynamic versions as their "current" version
    const packagesWithDynamicVersions = prUpdates.filter((update) => {
      const cleanVersion = update.currentVersion.toLowerCase().trim()
      return dynamicIndicators.includes(cleanVersion)
    })

    return packagesWithDynamicVersions.length > 0
  }

  /**
   * Check if a PR should be auto-closed due to ignorePaths config changes
   */
  private shouldAutoCloseForIgnorePaths(existingPR: PullRequest): boolean {
    const ignorePaths = this.config.packages?.ignorePaths
    if (!ignorePaths || ignorePaths.length === 0) {
      return false
    }

    // Extract file paths from the PR body
    const filePaths = this.extractFilePathsFromPRBody(existingPR.body)
    if (filePaths.length === 0) {
      return false
    }

    // Check if any of the files in the PR are now in ignored paths

    const { Glob } = require('bun')

    const ignoredFiles = filePaths.filter((filePath) => {
      // Normalize the file path (remove leading ./ if present)
      const normalizedPath = filePath.replace(/^\.\//, '')

      return ignorePaths.some((pattern) => {
        try {
          const glob = new Glob(pattern)
          return glob.match(normalizedPath)
        }
        catch (error) {
          this.logger.debug(`Failed to match path ${normalizedPath} against pattern ${pattern}: ${error}`)
          return false
        }
      })
    })

    if (ignoredFiles.length > 0) {
      this.logger.debug(`PR #${existingPR.number} contains files now in ignorePaths: ${ignoredFiles.join(', ')}`)
      return true
    }

    return false
  }

  /**
   * Check if a PR should be auto-closed due to removed dependency files
   * This handles cases where dependency files like composer.json, package.json, etc.
   * are completely removed from the project, making existing PRs obsolete
   */
  private shouldAutoCloseForRemovedFiles(existingPR: PullRequest, root: string): boolean {
    try {
      // Extract file paths from the PR body
      const filePaths = this.extractFilePathsFromPRBody(existingPR.body)
      if (filePaths.length === 0) {
        return false
      }

      // Check if any of the dependency files mentioned in the PR no longer exist
      const fs = require('node:fs')
      const path = require('node:path')

      const removedFiles = filePaths.filter((filePath) => {
        const fullPath = path.join(root, filePath)
        return !fs.existsSync(fullPath)
      })

      if (removedFiles.length > 0) {
        this.logger.info(`PR #${existingPR.number} references removed files: ${removedFiles.join(', ')}`)

        // If ignorePaths is configured, check if the removed files are outside ignored paths
        // Don't auto-close for removed files if they are outside ignorePaths (they might just be mock/test paths)
        if (this.config.packages?.ignorePaths && this.config.packages.ignorePaths.length > 0) {
          const { Glob } = require('bun')
          const filesOutsideIgnoredPaths = removedFiles.filter((filePath) => {
            return !this.config.packages!.ignorePaths!.some((pattern) => {
              try {
                return new Glob(pattern).match(filePath)
              }
              catch (error) {
                this.logger.warn(`Invalid glob pattern '${pattern}':`, error)
                return false
              }
            })
          })

          if (filesOutsideIgnoredPaths.length > 0) {
            this.logger.info(`Removed files are outside ignorePaths (${filesOutsideIgnoredPaths.join(', ')}) - not auto-closing PR #${existingPR.number}`)
            return false
          }
        }

        // Special handling for composer files - if composer.json is removed, close all composer-related PRs
        const hasRemovedComposerJson = removedFiles.some(file => file.endsWith('composer.json'))
        if (hasRemovedComposerJson) {
          this.logger.info(`composer.json was removed - PR #${existingPR.number} should be auto-closed`)
          return true
        }

        // For other dependency files, check if the PR is specifically about those files
        const prBodyLower = existingPR.body.toLowerCase()
        const isComposerPR = prBodyLower.includes('composer')
          || removedFiles.some(file => file.includes('composer'))
        const isPackageJsonPR = prBodyLower.includes('package.json')
          || removedFiles.some(file => file.includes('package.json'))
        const isDependencyFilePR = removedFiles.some(file =>
          file.endsWith('deps.yaml')
          || file.endsWith('deps.yml')
          || file.endsWith('dependencies.yaml')
          || file.endsWith('dependencies.yml')
          || file.endsWith('pkgx.yaml')
          || file.endsWith('pkgx.yml'),
        )

        // Auto-close if the PR is specifically about the removed dependency management system
        if (isComposerPR || isPackageJsonPR || isDependencyFilePR) {
          this.logger.info(`PR #${existingPR.number} is about removed dependency system - should be auto-closed`)
          return true
        }
      }

      return false
    }
    catch (error) {
      this.logger.debug(`Failed to check for removed files in PR #${existingPR.number}: ${error}`)
      return false
    }
  }

  /**
   * The notification bus for this run, built once.
   *
   * Built lazily so a configuration with no notification destinations never
   * constructs sinks or reads credentials it does not need.
   */
  private get events(): EventBus {
    if (!this.eventBus) {
      this.eventBus = new EventBus(this.logger)
      for (const sink of createSinks(this.config.notifications as Parameters<typeof createSinks>[0]))
        this.eventBus.register(sink)
    }

    return this.eventBus
  }

  /**
   * Build a GitHub provider from the configured repository and environment
   * tokens, or `null` when either is missing.
   *
   * `GITHUB_TOKEN` is preferred so commits are attributed to
   * `github-actions[bot]` rather than a maintainer's contribution graph;
   * `BUDDY_TOKEN` is the fallback and the source of workflow-file
   * permissions.
   */
  private async createGitProvider(): Promise<GitProvider | null> {
    const repository = this.config.repository
    if (!repository?.owner || !repository.name) {
      this.logger.warn('⚠️ Repository owner and name are required for pull request operations')
      return null
    }

    try {
      return await createProvider({
        provider: repository.provider,
        owner: repository.owner,
        name: repository.name,
        ...(repository.apiUrl ? { apiUrl: repository.apiUrl } : {}),
      }, { logger: this.logger, projectPath: this.projectPath })
    }
    catch (error) {
      // Missing credentials and unsupported providers are both configuration
      // problems, not run failures: the caller degrades rather than aborting.
      this.logger.warn(`⚠️ ${formatError(error)}`)
      return null
    }
  }

  /**
   * Hand a freshly created PR to GitHub's auto-merge queue when it qualifies.
   *
   * Failures here are logged and swallowed: a PR that could not be queued is
   * still a perfectly good PR, and `update-check` will reconsider it on the
   * next run once its checks have reported.
   */
  private async queueAutoMerge(
    gitProvider: GitProvider,
    pr: PullRequest,
    updates: PackageUpdate[],
    labels: string[],
  ): Promise<void> {
    const decision = evaluateAutoMergeForUpdates(updates, labels, this.config, pr.draft)
    if (!decision.eligible) {
      this.logger.debug(`🔀 PR #${pr.number} not auto-merged: ${decision.reason}`)
      return
    }

    const { strategy } = resolveAutoMergeConfig(this.config)
    if (!supports(gitProvider, 'nativeAutoMerge', 'enableAutoMerge')) {
      this.logger.info(`🔀 PR #${pr.number} qualifies for auto-merge but this provider has no merge queue; update-check will merge it once checks pass`)
      return
    }

    try {
      const queued = await gitProvider.enableAutoMerge(pr.number, strategy)
      if (queued)
        this.logger.success(`🔀 PR #${pr.number} queued for auto-merge (${decision.reason})`)
      else
        this.logger.info(`🔀 PR #${pr.number} qualifies for auto-merge but the repository cannot queue it; update-check will merge it once checks pass`)
    }
    catch (error) {
      this.logger.warn(`⚠️ Failed to queue auto-merge for PR #${pr.number}: ${error}`)
    }
  }

  /** Whether the configuration says anything about auto-merge, if only that it is off. */
  private get hasAutoMergeSettings(): boolean {
    return this.config.pullRequest?.autoMerge !== undefined || this.activeRules().some(rule => rule.autoMerge !== undefined)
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
  private async withdrawAutoMerge(gitProvider: GitProvider, pr: PullRequest, reason: string): Promise<void> {
    if (pr.isQueuedToMerge === false || !this.hasAutoMergeSettings || !supports(gitProvider, 'nativeAutoMerge', 'cancelAutoMerge'))
      return
    if (await gitProvider.cancelAutoMerge(pr.number))
      this.logger.warn(`🔀 Withdrew PR #${pr.number} from auto-merge: ${reason}`)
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
    const settings = resolveAutoMergeConfig(this.config)
    // Switched off is not the same as never used: what was queued before has to
    // be taken back.
    if (!settings.enabled && !this.hasAutoMergeSettings)
      return []

    const gitProvider = await this.createGitProvider()
    if (!gitProvider)
      return []

    const merged: number[] = []
    const prs = await gitProvider.getPullRequests('open')

    for (const pr of prs.filter(candidate =>
      isBuddyBranch(candidate.head)
      && (prNumber === undefined || candidate.number === prNumber),
    )) {
      // Leaving the checks aside: waiting for them is what the queue is for.
      const policy = evaluateAutoMerge(pr, this.config, true)
      if (!policy.eligible) {
        this.logger.debug(`🔀 PR #${pr.number} not merged: ${policy.reason}`)
        if (!dryRun && !pr.isFromFork) {
          await this.withdrawAutoMerge(gitProvider, pr, policy.reason)
            .catch(error => this.logger.warn(`⚠️ Could not check whether PR #${pr.number} is still queued to merge: ${formatError(error)}`))
        }
        continue
      }

      // Read before the checks: merging is pinned to this commit, so a push
      // that lands in between fails the merge instead of riding in unchecked.
      const headSha = await gitProvider.getPullRequestHeadSha(pr.number).catch(() => '')
      if (!headSha) {
        this.logger.warn(`⚠️ Not merging PR #${pr.number}: its current commit could not be read`)
        continue
      }
      let checks: 'success' | 'pending' | 'failure' | 'none' = 'none'
      if (settings.requireGreenCI && gitProvider.getPullRequestChecksState) {
        try {
          checks = await gitProvider.getPullRequestChecksState(pr.number)
        }
        catch (error) {
          this.logger.warn(`⚠️ Failed to inspect checks for PR #${pr.number}; treating as pending:`, error)
          checks = 'pending'
        }
      }

      if (settings.requireGreenCI && checks === 'none')
        this.logger.info(`🔀 PR #${pr.number} has no checks, so nothing shows it is safe to merge. Set pullRequest.autoMerge.requireGreenCI to false if this repository has no CI.`)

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
        this.config,
        ciGreen,
      )

      if (!decision.eligible) {
        this.logger.debug(`🔀 PR #${pr.number} not merged: ${decision.reason}`)
        continue
      }

      if (dryRun) {
        this.logger.info(`🔀 [DRY RUN] Would merge PR #${pr.number} (${decision.reason})`)
        merged.push(pr.number)
        continue
      }

      try {
        await gitProvider.mergePullRequest(pr.number, settings.strategy, headSha)
        this.logger.success(`🔀 Merged PR #${pr.number}: ${decision.reason}`)
        await this.events.emit('pr.merged', { number: pr.number, title: pr.title, strategy: settings.strategy })
        merged.push(pr.number)
      }
      catch (error) {
        this.logger.warn(`⚠️ Failed to merge PR #${pr.number}: ${error}`)
      }
    }

    return merged
  }

  /**
   * Extract file paths from PR body
   *
   * Reads the embedded manifest when present, falling back to scraping the
   * rendered tables for PRs opened before manifests existed.
   */
  /**
   * A regex capture from a PR body counts as a repository path only when it
   * looks like one — markdown links, badges and URLs (renovate-era bodies are
   * full of them) must not reach the removed-file check as phantom paths.
   */
  private isPlausibleRepoPath(candidate: string): boolean {
    if (!candidate || /[\s()[\]!`]|:\/\//.test(candidate))
      return false
    return /^[\w@.-]+(?:\/[\w@.-]+)*$/.test(candidate)
  }

  private extractFilePathsFromPRBody(prBody: string): string[] {
    const manifest = parseManifest(prBody)
    if (manifest)
      return manifestFiles(manifest)

    const filePaths: string[] = []

    // Look for file paths in the PR body table (File column)
    // Format: | [package](url) | version | **file** | status |
    const tableRowRegex = /\|\s*\[[^\]]+\]\([^)]*\)\s*\|[^|]*\|\s*\*\*([^*]+)\*\*\s*\|/g
    let match
    while ((match = tableRowRegex.exec(prBody)) !== null) {
      const filePath = match[1].trim()
      if (this.isPlausibleRepoPath(filePath) && !filePaths.includes(filePath)) {
        filePaths.push(filePath)
      }
    }

    // Also look for bold file paths without full table structure
    const boldFileRegex = /\*\*([^*]+\.(?:json|yaml|yml|lock))\*\*/g
    while ((match = boldFileRegex.exec(prBody)) !== null) {
      const filePath = match[1].trim()
      if (this.isPlausibleRepoPath(filePath) && !filePaths.includes(filePath)) {
        filePaths.push(filePath)
      }
    }

    // Also look for file paths in a simpler format
    // Format: | package | version | file | status |
    const simpleTableRowRegex = /\|[^|]+\|[^|]+\|([^|]+)\|[^|]*\|/g
    while ((match = simpleTableRowRegex.exec(prBody)) !== null) {
      const filePath = match[1].trim()
      // Only consider paths that look like file paths (contain / or end with common extensions)
      if (this.isPlausibleRepoPath(filePath) && (filePath.includes('/') || /\.(?:json|yaml|yml|lock)$/.test(filePath)) && !filePaths.includes(filePath)) {
        filePaths.push(filePath)
      }
    }

    // Look for file mentions in release notes or other sections
    const filePathRegex = /(?:^|\s)([\w-]+(?:\/[\w.-]+)*\/[\w.-]+\.(?:json|yaml|yml|lock))(?:\s|$)/gm
    while ((match = filePathRegex.exec(prBody)) !== null) {
      const filePath = match[1].trim()
      if (this.isPlausibleRepoPath(filePath) && !filePaths.includes(filePath)) {
        filePaths.push(filePath)
      }
    }

    return filePaths
  }

  /**
   * Extract package names from PR body
   *
   * Reads the embedded manifest when present, falling back to scraping the
   * rendered tables for PRs opened before manifests existed.
   */
  private extractPackagesFromPRBody(prBody: string): string[] {
    const manifest = parseManifest(prBody)
    if (manifest)
      return [...new Set(manifest.updates.map(update => update.name))]

    const packages: string[] = []

    // Look for package names in the PR body table
    const tableMatch = prBody.match(/\|[^|]*\|[^|]*\|[^|]*\|[^|]*\|/g)
    if (tableMatch) {
      for (const row of tableMatch) {
        // Extract package name from table row - use a more specific pattern to avoid backtracking
        const packageMatch = row.match(/\[([^\]]+)\]\([^)]*\)/)
        if (packageMatch) {
          packages.push(packageMatch[1])
        }
      }
    }

    // Also look for package names in the release notes section
    const releaseNotesMatch = prBody.match(/<summary>([^<]+)<\/summary>/g)
    if (releaseNotesMatch) {
      for (const match of releaseNotesMatch) {
        const packageName = match.replace(/<summary>/, '').replace(/<\/summary>/, '').trim()
        if (packageName && !packages.includes(packageName)) {
          packages.push(packageName)
        }
      }
    }

    return packages
  }

  /**
   * Extract package updates with versions from PR body
   *
   * Reads the embedded manifest when present, falling back to scraping the
   * rendered tables for PRs opened before manifests existed.
   */
  private extractPackageUpdatesFromPRBody(body: string): Array<{ name: string, currentVersion: string, newVersion: string }> {
    const manifest = parseManifest(body)
    if (manifest)
      return manifestUpdates(manifest)

    const updates: Array<{ name: string, currentVersion: string, newVersion: string }> = []
    const seen = new Set<string>()

    // Match table rows with package updates - handles npm, Composer, system deps, and GH Actions
    // npm format:    | [package](link) | [`^version` -> `^version`](diff) | ... |
    // system format: | [package](link) | `^version` → `^version` | ... |
    // GH Actions:    | [action](link) | `v1.2.3` → `v2.0.0` | ... |
    // Composer:      | [package](link) | `version` -> `version` | file | status |
    // Also handles versions without backticks: | [pkg](url) | * → 3.13.5 | ... |
    // Handles both ASCII arrow (->) and Unicode arrow (→)
    const tableRowRegex = /\|\s*\[([^\]]+)\][^|]*\|\s*\[?`?[v^~>=]*([^`|\s]+)`?\s*(?:->|→)\s*`?[v^~>=]*([^`|\s]+)`?\]?/g

    let match

    while ((match = tableRowRegex.exec(body)) !== null) {
      const [, packageName, currentVersion, newVersion] = match
      // Deduplicate by package name (same package can appear in multiple sections)
      if (!seen.has(packageName)) {
        seen.add(packageName)
        updates.push({
          name: packageName,
          currentVersion,
          newVersion,
        })
      }
    }

    return updates
  }

  /**
   * Get configuration summary
   */
  getConfig(): BuddyConfig {
    return this.config
  }

  /**
   * Get project path
   */
  getProjectPath(): string {
    return this.projectPath
  }

  /**
   * Check for and auto-close obsolete PRs due to removed dependency files
   * This is called during the update-check workflow to proactively clean up PRs
   * when projects stop using certain dependency management systems (like Composer)
   */
  async checkAndCloseObsoletePRs(gitProvider: GitProvider, dryRun: boolean = false): Promise<void> {
    // The base branch decides whether a file is gone. The checkout may be a
    // pull request's own branch, which says nothing about what was merged.
    return this.onBaseBranch(snapshot => this.closeObsoletePRs(gitProvider, dryRun, snapshot.path))
  }

  private async closeObsoletePRs(gitProvider: GitProvider, dryRun: boolean, root: string): Promise<void> {
    try {
      this.logger.info('🔍 Scanning for obsolete PRs due to removed dependency files...')

      // Get all open PRs
      const openPRs = await gitProvider.getPullRequests('open')

      // Only check buddy PRs — never close PRs from other tools like Renovate or Dependabot
      const dependencyPRs = openPRs.filter(pr =>
        isBuddyBranch(pr.head)
        || (pr.author === 'github-actions[bot]' && pr.labels.includes('dependencies')),
      )

      this.logger.info(`Found ${dependencyPRs.length} dependency-related PRs to check`)

      let closedCount = 0

      for (const pr of dependencyPRs) {
        try {
          // Check if this PR should be auto-closed due to removed files
          const shouldClose = this.shouldAutoCloseForRemovedFiles(pr, root)

          if (shouldClose) {
            this.logger.info(`🔒 PR #${pr.number} should be auto-closed: ${pr.title}`)

            if (dryRun) {
              this.logger.info(`🔍 [DRY RUN] Would auto-close PR #${pr.number}`)
              closedCount++
            }
            else {
              try {
                // Close the PR with a helpful comment
                const closeReason = this.generateCloseReason(pr, root)

                await this.retirePullRequest(gitProvider, pr, closeReason, 'obsolete — its dependency files no longer exist')

                closedCount++
              }
              catch (closeError) {
                this.logger.error(`❌ Failed to auto-close PR #${pr.number}:`, closeError)
              }
            }
          }
        }
        catch (error) {
          this.logger.warn(`⚠️ Error checking PR #${pr.number}:`, error)
        }
      }

      if (closedCount > 0) {
        this.logger.success(`✅ ${dryRun ? 'Would auto-close' : 'Auto-closed'} ${closedCount} obsolete PR(s)`)
      }
      else {
        this.logger.info('📋 No obsolete PRs found')
      }
    }
    catch (error) {
      this.logger.error('Failed to check for obsolete PRs:', error)
      throw error
    }
  }

  /**
   * Check for and auto-close PRs where dependencies are already at target version
   * This handles cases like PR #125 where the update has already been applied
   */
  async checkAndCloseSatisfiedPRs(gitProvider: GitProvider, dryRun: boolean = false): Promise<void> {
    try {
      this.logger.info('🔍 Checking for PRs where dependencies are already at target version...')

      // Get all open PRs
      const openPRs = await gitProvider.getPullRequests('open')

      // Only check buddy PRs — never close PRs from other tools
      const dependencyPRs = openPRs.filter(pr =>
        isBuddyBranch(pr.head)
        || (pr.author === 'github-actions[bot]' && pr.labels.includes('dependencies')),
      )

      this.logger.info(`Found ${dependencyPRs.length} buddy dependency PRs to validate`)

      if (dependencyPRs.length === 0) {
        this.logger.info('📋 No buddy PRs to check')
        return
      }

      let closedCount = 0

      // Scan current project state once — use strategy 'all' so we see every
      // available update regardless of the config's strategy.  This prevents
      // false-positive closures when, e.g., the config says 'patch' but PRs
      // exist for major updates: without 'all', major updates would be filtered
      // out of the scan, their packages would be absent from currentUpdatesMap,
      // and the PR would be incorrectly considered "satisfied".
      const scanConfig: BuddyConfig = {
        ...this.config,
        packages: {
          ...this.config.packages,
          strategy: 'all',
        },
      }
      // Both the scan and the declared versions come from the base branch. This
      // runs when somebody edits a pull request, and then the checkout is that
      // pull request: its manifests are already at the target version, so
      // reading them closed the very pull request that was asked to be rebased.
      const { currentScanResult, declaredVersions } = await this.onBaseBranch(async snapshot => ({
        currentScanResult: await new Buddy(scanConfig, snapshot.path).scanForUpdates(),
        // Positive evidence for packages the scan no longer lists: what the
        // manifest itself declares. A fully satisfied PR consists entirely of
        // packages absent from an outdated-scan, so without this the closer
        // could never close one.
        declaredVersions: this.readDeclaredNpmVersions(snapshot.path),
      }))
      const currentUpdatesMap = new Map<string, PackageUpdate>()
      for (const update of currentScanResult.updates) {
        currentUpdatesMap.set(update.name, update)
      }

      // Safety: if the scan returned 0 updates, something may be wrong
      // (bun outdated failure, missing node_modules, rate limiting, etc.).
      // Never close PRs based on an empty scan — that would wipe them all out.
      if (currentScanResult.updates.length === 0) {
        this.logger.warn('⚠️ Scan returned 0 updates — skipping satisfied PR check to avoid false-positive closures')
        return
      }

      for (const pr of dependencyPRs) {
        try {
          // Extract package updates from PR body
          const prUpdates = this.extractPackageUpdatesFromPRBody(pr.body)

          if (prUpdates.length === 0) {
            this.logger.debug(`PR #${pr.number}: Could not extract package updates, skipping`)
            continue
          }

          // Safety: extract the declared total from the PR summary table
          // If we extracted fewer packages than declared, our extraction is incomplete
          // and we must NOT close the PR based on partial data
          const totalMatch = pr.body.match(/\*\*Total\*\*\s*\|\s*\*\*(\d+)\*\*/)
          const declaredTotal = totalMatch ? Number.parseInt(totalMatch[1], 10) : 0
          if (declaredTotal > 0 && prUpdates.length < declaredTotal) {
            this.logger.debug(`PR #${pr.number}: Extracted ${prUpdates.length}/${declaredTotal} updates — incomplete extraction, skipping satisfied check`)
            continue
          }

          // Track how many packages we could actually verify vs how many we couldn't find
          let verifiedSatisfied = 0
          let verifiedStillNeeded = 0
          let unverifiable = 0

          // Check if all packages in the PR are already satisfied
          // A package is "satisfied" if:
          // 1. It's already at the target version or newer (confirmed by scan)
          // 2. It's no longer a direct dependency AND we have a healthy scan
          for (const prUpdate of prUpdates) {
            const currentUpdate = currentUpdatesMap.get(prUpdate.name)

            if (!currentUpdate) {
              // Package not in current scan.  This could mean:
              //   a) Already at the target version (genuinely satisfied)
              //   b) Scan missed it (strategy filtering, API failure, etc.)
              // The manifest distinguishes them: a declared version at or
              // beyond the target is positive confirmation of (a).
              const declaredVersion = declaredVersions.get(prUpdate.name)
              if (declaredVersion) {
                const declaredComparison = this.compareVersionsSafe(declaredVersion, prUpdate.newVersion)
                if (declaredComparison === 'at-or-beyond') {
                  this.logger.debug(`PR #${pr.number}: ${prUpdate.name} declared at ${declaredVersion}, at or beyond ${prUpdate.newVersion}`)
                  verifiedSatisfied++
                  continue
                }
                if (declaredComparison === 'behind') {
                  this.logger.debug(`PR #${pr.number}: ${prUpdate.name} declared at ${declaredVersion}, still behind ${prUpdate.newVersion} — the scan missed it`)
                  verifiedStillNeeded++
                  continue
                }
              }
              this.logger.debug(`PR #${pr.number}: ${prUpdate.name} not in current scan and not declared (unverifiable)`)
              unverifiable++
              continue
            }

            // If the PR's target version matches what we currently need,
            // the PR is still relevant
            if (currentUpdate.newVersion === prUpdate.newVersion) {
              this.logger.debug(`PR #${pr.number}: ${prUpdate.name} still needs update to ${prUpdate.newVersion}`)
              verifiedStillNeeded++
              continue
            }

            // Check if current project version is already at or beyond PR target
            // Use a stricter comparison that distinguishes "comparison failed" from "not newer"
            const comparisonResult = this.compareVersionsSafe(currentUpdate.currentVersion, prUpdate.newVersion)

            if (comparisonResult === 'at-or-beyond') {
              this.logger.debug(`PR #${pr.number}: ${prUpdate.name} already at or beyond ${prUpdate.newVersion}`)
              verifiedSatisfied++
            }
            else if (comparisonResult === 'behind') {
              this.logger.debug(`PR #${pr.number}: ${prUpdate.name} still behind ${prUpdate.newVersion}`)
              verifiedStillNeeded++
            }
            else {
              // comparison-failed: can't determine, treat as unverifiable
              this.logger.debug(`PR #${pr.number}: ${prUpdate.name} version comparison inconclusive`)
              unverifiable++
            }
          }

          // Only close the PR if:
          // 1. We found NO packages that still need updating
          // 2. We had ZERO unverifiable packages (every package was positively confirmed)
          // 3. We positively verified at least one package as satisfied
          const satisfied = verifiedStillNeeded === 0 && unverifiable === 0 && verifiedSatisfied > 0

          this.logger.debug(`PR #${pr.number}: verified-satisfied=${verifiedSatisfied}, still-needed=${verifiedStillNeeded}, unverifiable=${unverifiable} → ${satisfied ? 'CLOSE' : 'KEEP'}`)

          if (satisfied) {
            this.logger.info(`✅ PR #${pr.number} is satisfied (dependencies at target version): ${pr.title}`)

            if (dryRun) {
              this.logger.info(`🔍 [DRY RUN] Would close PR #${pr.number}`)
              closedCount++
            }
            else {
              try {
                // All packages were verified as satisfied (no unverifiable ones)
                const packagesAlreadyUpdated = prUpdates.filter((u) => {
                  const current = currentUpdatesMap.get(u.name)
                  const version = current?.currentVersion ?? declaredVersions.get(u.name)
                  if (!version)
                    return false
                  return this.compareVersionsSafe(version, u.newVersion) === 'at-or-beyond'
                })

                let closeComment = `🤖 **Auto-closing satisfied PR**\n\n`

                if (packagesAlreadyUpdated.length > 0) {
                  closeComment += `The following packages are already at the target version or newer:\n\n`
                  packagesAlreadyUpdated.forEach((u) => {
                    closeComment += `- **${u.name}**: ${u.currentVersion} → ${u.newVersion}\n`
                  })
                  closeComment += `\n`
                }

                closeComment += `If this was closed in error, please reopen and add a comment explaining why.`

                await this.retirePullRequest(gitProvider, pr, closeComment, 'satisfied — every package already at or beyond target')

                closedCount++
              }
              catch (closeError) {
                this.logger.error(`❌ Failed to close PR #${pr.number}:`, closeError)
              }
            }
          }
        }
        catch (error) {
          this.logger.warn(`⚠️ Error validating PR #${pr.number}:`, error)
        }
      }

      if (closedCount > 0) {
        this.logger.success(`✅ ${dryRun ? 'Would close' : 'Closed'} ${closedCount} satisfied PR(s)`)
      }
      else {
        this.logger.info('📋 No satisfied PRs found')
      }
    }
    catch (error) {
      this.logger.error('Failed to check for satisfied PRs:', error)
      throw error
    }
  }

  /**
   * Generate a helpful close reason comment for auto-closed PRs
   */
  private generateCloseReason(pr: PullRequest, root: string): string {
    const filePaths = this.extractFilePathsFromPRBody(pr.body)
    const removedFiles = filePaths.filter((filePath) => {
      const fs = require('node:fs')
      const path = require('node:path')
      const fullPath = path.join(root, filePath)
      return !fs.existsSync(fullPath)
    })

    const hasRemovedComposer = removedFiles.some(file => file.includes('composer'))
    const hasRemovedPackageJson = removedFiles.some(file => file.includes('package.json'))
    const hasRemovedDeps = removedFiles.some(file =>
      file.endsWith('deps.yaml') || file.endsWith('deps.yml')
      || file.endsWith('dependencies.yaml') || file.endsWith('dependencies.yml'),
    )

    let reason = '🤖 **Auto-closing obsolete PR**\n\n'

    if (hasRemovedComposer) {
      reason += 'This PR was automatically closed because `composer.json` has been removed from the project, indicating that Composer is no longer used for dependency management.\n\n'
    }
    else if (hasRemovedPackageJson) {
      reason += 'This PR was automatically closed because `package.json` has been removed from the project, indicating that npm/yarn/pnpm is no longer used for dependency management.\n\n'
    }
    else if (hasRemovedDeps) {
      reason += 'This PR was automatically closed because the dependency files it references have been removed from the project.\n\n'
    }
    else {
      reason += 'This PR was automatically closed because the dependency files it references are no longer present in the project.\n\n'
    }

    if (removedFiles.length > 0) {
      reason += `**Removed files:**\n${removedFiles.map(file => `- \`${file}\``).join('\n')}\n\n`
    }

    reason += 'If this was closed in error, please reopen the PR and update the dependency files accordingly.'

    return reason
  }

  /**
   * Create or update dependency dashboard
   */
  async createOrUpdateDashboard(): Promise<Issue> {
    try {
      this.logger.info('Creating or updating dependency dashboard...')

      // Validate configuration
      if (!this.config.repository) {
        throw new Error('Repository configuration is required for dashboard')
      }

      if (!this.config.repository.owner || !this.config.repository.name) {
        throw new Error(
          'Repository owner and name are required for dashboard. '
          + 'Set them in buddy.config.ts or ensure GITHUB_REPOSITORY env var is available.',
        )
      }

      // Use GITHUB_TOKEN as primary (github-actions[bot] attribution)
      const gitProvider = await createProvider({
        provider: this.config.repository.provider,
        owner: this.config.repository.owner,
        name: this.config.repository.name,
        ...(this.config.repository.token ? { token: this.config.repository.token } : {}),
        ...(this.config.repository.apiUrl ? { apiUrl: this.config.repository.apiUrl } : {}),
      }, { logger: this.logger, projectPath: this.projectPath })

      if (!gitProvider.capabilities().issues) {
        throw new Error(
          `The dependency dashboard is an issue, and ${this.config.repository.provider} has no issue tracker. `
          + 'Turn it off with `dashboard: { enabled: false }`.',
        )
      }

      // Collect dashboard data
      const dashboardData = await this.collectDashboardData(gitProvider)

      // Generate dashboard content
      const dashboardConfig = this.config.dashboard || {}
      const { title, body } = this.dashboardGenerator.generateDashboard(dashboardData, {
        showOpenPRs: dashboardConfig.showOpenPRs ?? true,
        showDetectedDependencies: dashboardConfig.showDetectedDependencies ?? true,
        showDeprecatedDependencies: dashboardConfig.showDeprecatedDependencies ?? true,
        includePackageJson: dashboardConfig.includePackageJson ?? true,
        includeDependencyFiles: dashboardConfig.includeDependencyFiles ?? true,
        includeGitHubActions: dashboardConfig.includeGitHubActions ?? true,
        bodyTemplate: dashboardConfig.bodyTemplate,
      })

      const issueOptions: IssueOptions = {
        title: dashboardConfig.title || title,
        body,
        labels: dashboardConfig.labels || ['dependencies', 'dashboard'],
        assignees: dashboardConfig.assignees,
      }

      // Check if dashboard issue already exists
      const existingIssue = await this.findExistingDashboard(gitProvider, dashboardConfig.issueNumber)

      let issue: Issue | null = null

      if (existingIssue) {
        this.logger.info(`Updating existing dashboard issue #${existingIssue.number}`)
        issue = await this.updateDashboardIssue(gitProvider, existingIssue.number, issueOptions)

        if (issue)
          this.logger.success(`✅ Successfully updated dashboard issue #${issue.number}`)
      }

      if (!issue) {
        this.logger.info('Creating new dashboard issue')

        // Double-check for race condition: search again right before creating
        // This helps prevent duplicates if multiple workflow runs are happening simultaneously
        this.logger.info('Performing final check for existing dashboards before creation...')
        const raceCheckIssue = await this.findExistingDashboard(gitProvider, dashboardConfig.issueNumber)

        // Skip the race-check result if it is the issue we just found to be missing
        if (raceCheckIssue && raceCheckIssue.number !== existingIssue?.number) {
          this.logger.info(`Race condition detected! Found existing dashboard #${raceCheckIssue.number} during final check`)
          issue = await this.updateDashboardIssue(gitProvider, raceCheckIssue.number, issueOptions)

          if (issue)
            this.logger.success(`✅ Updated existing dashboard issue #${issue.number} (race condition avoided)`)
        }

        if (!issue) {
          // Safe to create new dashboard
          issue = await gitProvider.createIssue(issueOptions)
          this.logger.success(`✅ Successfully created new dashboard issue #${issue.number}`)
        }
      }

      // Pinning is cosmetic and capped at three issues per repository, so a
      // refusal is reported but never fails the run.
      if (dashboardConfig.pin !== undefined) {
        if (!dashboardConfig.pin)
          await gitProvider.unpinIssue(issue.number)
        else if (supports(gitProvider, 'pinIssues', 'pinIssue'))
          await gitProvider.pinIssue(issue.number)
        else
          this.logger.debug('📌 Provider does not support pinning issues; leaving the dashboard unpinned')
      }

      this.logger.success(`✅ Dashboard updated: ${issue.url}`)
      await this.events.emit('dashboard.updated', { number: issue.number, url: issue.url })
      return issue
    }
    catch (error) {
      this.logger.error('Failed to create or update dashboard:', error)
      throw error
    }
  }

  /**
   * Collect all data needed for the dashboard
   */
  private async collectDashboardData(gitProvider: GitProvider): Promise<DashboardData> {
    const [packageFiles, openPRs] = await Promise.all([
      this.scanner.scanProject(),
      gitProvider.getPullRequests('open'),
    ])

    // Filter PRs to include all dependency updates (from any source: buddy, renovate, etc.)
    // eslint-disable-next-line pickier/no-unused-vars -- pr IS used in the multi-line filter
    const dependencyPRs = openPRs.filter(pr =>
      // Include any PR that appears to be a dependency update
      pr.labels.includes('dependencies')
      || pr.labels.includes('dependency')
      || pr.labels.includes('deps')
      || pr.title.toLowerCase().includes('update')
      || pr.title.toLowerCase().includes('chore(deps)')
      || pr.title.toLowerCase().includes('bump')
      || pr.title.toLowerCase().includes('upgrade')
      || pr.title.toLowerCase().includes('renovate')
      || pr.head.includes('renovate/')
      || pr.head.includes('dependabot/')
      || pr.head.includes('buddy/')
      || isBuddyBranch(pr.head)
      || pr.head.includes('update-')
      || pr.head.includes('bump-'),
    )

    // Categorize package files
    const packageJson = packageFiles.filter(file => file.type === 'package.json')
    const githubActions = packageFiles.filter(file =>
      file.path.includes('.github/workflows/')
      && (file.path.endsWith('.yml') || file.path.endsWith('.yaml')),
    )
    const dependencyFiles = packageFiles.filter(file =>
      !file.path.includes('.github/workflows/')
      && file.type !== 'package.json',
    )

    // Check for deprecated dependencies
    const deprecatedChecker = new DeprecatedDependenciesChecker(this.logger, this.config, this.projectPath)
    const deprecatedDependencies = await deprecatedChecker.checkDeprecatedDependencies(packageFiles)

    // Check for known vulnerabilities in what is currently declared
    const vulnerableDependencies = await this.findVulnerableDependencies(packageFiles)

    // Report packages a dependant's range is holding back
    const cappedDependencies = await this.findCappedDependencies(packageFiles)

    return {
      openPRs: dependencyPRs,
      detectedDependencies: {
        packageJson,
        dependencyFiles,
        githubActions,
      },
      deprecatedDependencies,
      vulnerableDependencies,
      cappedDependencies,
      repository: {
        owner: this.config.repository!.owner,
        name: this.config.repository!.name,
        provider: this.config.repository!.provider,
      },
      lastUpdated: new Date(),
    }
  }

  /**
   * Find packages held below their latest version by a range declared
   * elsewhere in the dependency tree.
   *
   * Only capped packages are returned. A package that is merely behind its
   * lockfile is fixed by the ordinary update path, so reporting it here would
   * duplicate a pull request that already exists.
   *
   * @param packageFiles - Parsed manifests from the scan
   * @returns Capped packages, worst gap first, empty when disabled
   */
  private async findCappedDependencies(packageFiles: PackageFile[]): Promise<Drift[]> {
    if (this.config.packages?.detectResolutionDrift === false)
      return []

    try {
      const { collectDriftInputs } = await import('./scanner/drift-collector')
      const { findDrift } = await import('./scanner/resolution-drift')

      const inputs = await collectDriftInputs(packageFiles, this.registryClient, this.projectPath, this.logger)
      const capped = findDrift(inputs).filter(drift => drift.kind === 'capped')

      if (capped.length > 0)
        this.logger.info(`🔗 ${capped.length} package(s) capped by a dependant's range`)

      return capped
    }
    catch (error) {
      // Drift analysis is advisory; never fail a dashboard run over it.
      this.logger.warn('Resolution drift analysis failed, continuing without it:', error)
      return []
    }
  }

  /**
   * Find declared dependencies with known advisories against their current version.
   *
   * Unlike {@link annotateSecurityAdvisories}, which only reports advisories an
   * available update resolves, this reports everything currently vulnerable —
   * including packages with no fix released yet, which are exactly the ones a
   * maintainer needs to know about.
   *
   * @param packageFiles - Parsed dependency files from the scan
   * @returns Vulnerable dependencies, empty when advisory checks are disabled
   */
  private async findVulnerableDependencies(packageFiles: PackageFile[]): Promise<VulnerableDependency[]> {
    if (this.config.security?.enabled === false)
      return []

    try {
      const report = await auditRepositoryVulnerabilities({
        rootDir: this.projectPath,
        packageFiles,
        minimumSeverity: this.config.security?.minimumSeverity ?? 'low',
        includeLockfiles: true,
        logger: this.logger,
      })
      return report.vulnerabilities
    }
    catch (error) {
      this.logger.warn('Vulnerability check failed, dashboard will omit it:', error)
      return []
    }
  }

  /**
   * Update a dashboard issue, treating a missing issue as recoverable.
   *
   * The issue can disappear between lookup and update — it may have been deleted,
   * transferred, or (before repository resolution was fixed) never have existed in
   * this repository at all. Returning null lets the caller create a fresh dashboard
   * instead of failing the whole run. Permission and other errors still throw, since
   * creating a new issue would fail the same way.
   *
   * @returns The updated issue, or null when it no longer exists
   */
  private async updateDashboardIssue(
    gitProvider: GitProvider,
    issueNumber: number,
    options: IssueOptions,
  ): Promise<Issue | null> {
    try {
      return await gitProvider.updateIssue(issueNumber, options)
    }
    catch (error) {
      const isGone = error instanceof GitHubApiError
        ? error.isNotFound
        : error instanceof Error && 'status' in error && error.status === 404
      if (isGone) {
        this.logger.warn(
          `Dashboard issue #${issueNumber} no longer exists in ${this.config.repository?.owner}/${this.config.repository?.name}; `
          + `creating a replacement dashboard instead.`,
        )
        return null
      }
      throw error
    }
  }

  /**
   * Find existing dashboard issue
   */
  private async findExistingDashboard(gitProvider: GitProvider, issueNumber?: number): Promise<Issue | null> {
    try {
      this.logger.info('Searching for existing dashboard issue...')

      // If issue number is provided, try to get that specific issue
      if (issueNumber) {
        this.logger.info(`Looking for specific dashboard issue #${issueNumber}`)
        const issues = await gitProvider.getIssues('open')
        const specificIssue = issues.find(issue => issue.number === issueNumber)
        if (specificIssue) {
          this.logger.info(`Found specified dashboard issue #${specificIssue.number}: ${specificIssue.title}`)
          return specificIssue
        }
        else {
          this.logger.warn(`Specified dashboard issue #${issueNumber} not found`)
          return null
        }
      }

      // Get all open issues
      const issues = await gitProvider.getIssues('open')
      this.logger.info(`Found ${issues.length} open issues to search through`)

      // Search for existing dashboard with multiple criteria for better matching
      for (const issue of issues) {
        const hasRequiredLabels = issue.labels.includes('dashboard') && issue.labels.includes('dependencies')
        const titleMatches = issue.title.toLowerCase().includes('dependency dashboard')
        const bodyHasMarker = issue.body.includes('This issue lists Buddy updates and detected dependencies')

        // The body marker alone is definitive: buddy writes it and nobody
        // types it by hand. Requiring labels as well made a dashboard whose
        // labels a maintainer removed permanently unfindable, so every run
        // opened a fresh one — which is how duplicates accumulate.
        //
        // Labels plus a title match still count, for dashboards created before
        // the marker existed. A title match on its own deliberately does not:
        // another tool's "Dependency Dashboard" is not ours, and adopting one
        // would overwrite it.
        if (bodyHasMarker || (hasRequiredLabels && titleMatches)) {
          this.logger.info(`Found existing dashboard issue #${issue.number}: ${issue.title}`)
          this.logger.info(`  - Labels: ${issue.labels.join(', ')}`)
          this.logger.info(`  - Title matches: ${titleMatches}`)
          this.logger.info(`  - Body has marker: ${bodyHasMarker}`)
          return issue
        }
      }

      // If no exact match found, log what we found for debugging
      const dashboardLabeled = issues.filter(issue => issue.labels.includes('dashboard'))
      const dependenciesLabeled = issues.filter(issue => issue.labels.includes('dependencies'))
      const titleMatches = issues.filter(issue => issue.title.toLowerCase().includes('dependency dashboard'))

      this.logger.info(`Dashboard search results:`)
      this.logger.info(`  - Issues with 'dashboard' label: ${dashboardLabeled.length}`)
      this.logger.info(`  - Issues with 'dependencies' label: ${dependenciesLabeled.length}`)
      this.logger.info(`  - Issues with 'dependency dashboard' in title: ${titleMatches.length}`)

      if (dashboardLabeled.length > 0) {
        this.logger.info(`Issues with 'dashboard' label:`)
        for (const issue of dashboardLabeled) {
          this.logger.info(`  - #${issue.number}: ${issue.title} (labels: ${issue.labels.join(', ')})`)
        }
      }

      this.logger.info('No existing dashboard issue found')
      return null
    }
    catch (error) {
      // "Found nothing" and "the lookup failed" must not collapse to the same
      // value. The caller treats null as "no dashboard exists" and creates one,
      // so a transient 5xx, timeout or secondary rate-limit on getIssues() would
      // open a duplicate dashboard and still exit 0 - permanent damage from a
      // momentary failure.
      //
      // Both call sites reach this: the initial lookup and the pre-create race
      // check. The race check in particular was no protection at all while it
      // failed open, because whatever broke the first lookup is usually still
      // broken a moment later.
      //
      // A failed run is recoverable - the next scheduled run retries. A duplicate
      // dashboard is not: someone has to notice it and close it by hand.
      this.logger.error(`Failed to search for existing dashboard: ${error}`)
      throw error
    }
  }
}
