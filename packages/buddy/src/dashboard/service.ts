import type { GitProvider } from '../git/provider'
import type { RunContext } from '../run-context'
import type { Drift } from '../scanner/resolution-drift'
import type { DashboardData, Issue, IssueOptions, PackageFile, VulnerableDependency } from '../types'
import { basename } from 'node:path'
import { createProvider, supports } from '../git/provider'
import { findUnmanagedVersions } from '../scanner/unmanaged'
import { DeprecatedDependenciesChecker } from '../services/deprecated-dependencies-checker'
import { lockfileEcosystem } from '../services/lockfile-graph'
import { auditRepositoryVulnerabilities } from '../services/vulnerability-audit'
import { isBuddyBranch } from '../utils/branches'
import { formatError, GitHubApiError } from '../utils/errors'
import { createPathMatcher } from '../utils/globs'
import { getAllLockFilePaths } from '../utils/lock-file'
import { DashboardGenerator } from './dashboard-generator'
import { findDashboard } from './find-dashboard'
import { waitingSection, withWaitingSection } from './waiting'

/**
 * Create or update dependency dashboard
 */
export async function createOrUpdateDashboard(context: RunContext): Promise<Issue> {
  try {
    context.logger.info('Creating or updating dependency dashboard...')

    // Validate configuration
    if (!context.config.repository) {
      throw new Error('Repository configuration is required for dashboard')
    }

    if (!context.config.repository.owner || !context.config.repository.name) {
      throw new Error(
        'Repository owner and name are required for dashboard. '
        + 'Set them in buddy.config.ts or ensure GITHUB_REPOSITORY env var is available.',
      )
    }

    // Use GITHUB_TOKEN as primary (github-actions[bot] attribution)
    const gitProvider = await createProvider({
      provider: context.config.repository.provider,
      owner: context.config.repository.owner,
      name: context.config.repository.name,
      ...(context.config.repository.token ? { token: context.config.repository.token } : {}),
      ...(context.config.repository.apiUrl ? { apiUrl: context.config.repository.apiUrl } : {}),
    }, { logger: context.logger, projectPath: context.projectPath })

    if (!gitProvider.capabilities().issues) {
      throw new Error(
        `The dependency dashboard is an issue, and ${context.config.repository.provider} has no issue tracker. `
        + 'Turn it off with `dashboard: { enabled: false }`.',
      )
    }

    // Collect dashboard data
    const dashboardData = await collectDashboardData(context, gitProvider)

    // Generate dashboard content
    const dashboardConfig = context.config.dashboard || {}
    const { title, body } = new DashboardGenerator().generateDashboard(dashboardData, {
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
    const existingIssue = await findDashboard(gitProvider, context.config, context.logger)

    let issue: Issue | null = null

    if (existingIssue) {
      context.logger.info(`Updating existing dashboard issue #${existingIssue.number}`)
      issue = await updateDashboardIssue(context, gitProvider, existingIssue, issueOptions)

      if (issue)
        context.logger.success(`✅ Successfully updated dashboard issue #${issue.number}`)
    }

    if (!issue) {
      context.logger.info('Creating new dashboard issue')

      // Double-check for race condition: search again right before creating
      // This helps prevent duplicates if multiple workflow runs are happening simultaneously
      context.logger.info('Performing final check for existing dashboards before creation...')
      const raceCheckIssue = await findDashboard(gitProvider, context.config, context.logger)

      // Skip the race-check result if it is the issue we just found to be missing
      if (raceCheckIssue && raceCheckIssue.number !== existingIssue?.number) {
        context.logger.info(`Race condition detected! Found existing dashboard #${raceCheckIssue.number} during final check`)
        issue = await updateDashboardIssue(context, gitProvider, raceCheckIssue, issueOptions)

        if (issue)
          context.logger.success(`✅ Updated existing dashboard issue #${issue.number} (race condition avoided)`)
      }

      if (!issue) {
        // Safe to create new dashboard
        issue = await gitProvider.createIssue(issueOptions)
        context.logger.success(`✅ Successfully created new dashboard issue #${issue.number}`)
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
        context.logger.debug('📌 Provider does not support pinning issues; leaving the dashboard unpinned')
    }

    context.logger.success(`✅ Dashboard updated: ${issue.url}`)
    await context.events.emit('dashboard.updated', { number: issue.number, url: issue.url })
    return issue
  }
  catch (error) {
    context.logger.error('Failed to create or update dashboard:', error)
    throw error
  }
}

/**
 * Collect all data needed for the dashboard
 */
export async function collectDashboardData(context: RunContext, gitProvider: GitProvider): Promise<DashboardData> {
  const [packageFiles, openPRs] = await Promise.all([
    context.scanner.scanProject(),
    gitProvider.getPullRequests('open'),
  ])

  // By branch, not by title or label: somebody's own "update the docs" is not
  // a dependency update, and ticking its box would do nothing.
  const dependencyPRs = openPRs.filter(pr => isBuddyBranch(pr.head) || /^(?:renovate|dependabot)\//.test(pr.head))

  // Categorize package files
  // A lock file lists everything anything depends on, which nobody here declared.
  const declared = packageFiles.filter(file => !lockfileEcosystem(file.path) && !getAllLockFilePaths().includes(basename(file.path)))
  const packageJson = declared.filter(file => file.type === 'package.json')
  const githubActions = declared.filter(file =>
    file.type === 'github-actions' || file.path.includes('.github/workflows/')
    && (file.path.endsWith('.yml') || file.path.endsWith('.yaml')),
  )
  const dependencyFiles = declared.filter(file =>
    !file.path.includes('.github/workflows/')
    && file.type !== 'package.json',
  )

  // Check for deprecated dependencies
  const deprecatedChecker = new DeprecatedDependenciesChecker(context.logger, context.config, context.projectPath)
  const deprecatedDependencies = await deprecatedChecker.checkDeprecatedDependencies(declared)

  // Check for known vulnerabilities in what is currently declared
  const { vulnerable: vulnerableDependencies, incomplete: securityCheckIncomplete } = await findVulnerableDependencies(context, packageFiles)

  // Report packages a dependant's range is holding back
  const cappedDependencies = await findCappedDependencies(context, packageFiles)
  // Without patterns a matcher accepts everything, which here would hide it all.
  const ignorePaths = context.config.packages?.ignorePaths ?? []
  const ignored = ignorePaths.length > 0 ? createPathMatcher(ignorePaths) : null

  return {
    openPRs: dependencyPRs,
    detectedDependencies: {
      packageJson,
      dependencyFiles,
      githubActions,
    },
    deprecatedDependencies,
    vulnerableDependencies,
    ...(securityCheckIncomplete ? { securityCheckIncomplete } : {}),
    cappedDependencies,
    unmanagedVersions: await findUnmanagedVersions(context.projectPath, file => ignored?.matches(file) ?? false),
    repository: {
      owner: context.config.repository!.owner,
      name: context.config.repository!.name,
      provider: context.config.repository!.provider,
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
export async function findCappedDependencies(context: RunContext, packageFiles: PackageFile[]): Promise<Drift[]> {
  if (context.config.packages?.detectResolutionDrift === false)
    return []

  try {
    const { collectDriftInputs } = await import('../scanner/drift-collector')
    const { findDrift } = await import('../scanner/resolution-drift')

    const inputs = await collectDriftInputs(packageFiles, context.registry, context.projectPath, context.logger)
    const capped = findDrift(inputs).filter(drift => drift.kind === 'capped')

    if (capped.length > 0)
      context.logger.info(`🔗 ${capped.length} package(s) capped by a dependant's range`)

    return capped
  }
  catch (error) {
    // Drift analysis is advisory; never fail a dashboard run over it.
    context.logger.warn('Resolution drift analysis failed, continuing without it:', error)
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
 * @returns Vulnerable dependencies, and why the answer is not the whole one
 */
export async function findVulnerableDependencies(context: RunContext, packageFiles: PackageFile[]): Promise<{ vulnerable: VulnerableDependency[], incomplete?: string }> {
  if (context.config.security?.enabled === false)
    return { vulnerable: [] }

  try {
    const report = await auditRepositoryVulnerabilities({
      rootDir: context.projectPath,
      packageFiles,
      minimumSeverity: context.config.security?.minimumSeverity ?? 'low',
      includeLockfiles: true,
      ignorePaths: context.config.packages?.ignorePaths ?? [],
      logger: context.logger,
    })
    return { vulnerable: report.vulnerabilities }
  }
  catch (error) {
    context.logger.warn('Vulnerability check failed, and the dashboard will say so:', error)
    return { vulnerable: [], incomplete: formatError(error) }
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
export async function updateDashboardIssue(
  context: RunContext,
  gitProvider: GitProvider,
  existing: Issue,
  options: IssueOptions,
): Promise<Issue | null> {
  const issueNumber = existing.number
  const both = (current: string[] = [], configured: string[] = []): string[] => [...new Set([...current, ...configured])]
  try {
    return await gitProvider.updateIssue(issueNumber, {
      ...options,
      body: withWaitingSection(options.body, waitingSection(existing.body)),
      // Setting these replaces them, and people add their own.
      labels: both(existing.labels, options.labels),
      ...(options.assignees ? { assignees: both(existing.assignees, options.assignees) } : {}),
    })
  }
  catch (error) {
    const isGone = error instanceof GitHubApiError
      ? error.isNotFound
      : error instanceof Error && 'status' in error && error.status === 404
    if (isGone) {
      context.logger.warn(
        `Dashboard issue #${issueNumber} no longer exists in ${context.config.repository?.owner}/${context.config.repository?.name}; `
        + `creating a replacement dashboard instead.`,
      )
      return null
    }
    throw error
  }
}
