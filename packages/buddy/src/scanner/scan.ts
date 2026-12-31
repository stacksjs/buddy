import type { UpdateCandidate } from '../rules/version-policy'
import type { RunContext } from '../run-context'
import type { PackageFile, PackageUpdate, UpdateGroup, UpdateScanResult, UpdateSelection, UpdateStrategy } from '../types'
import { groupUpdatesByConfig } from '../rules/grouping'
import { applyPins } from '../rules/pins'
import { applyPackageRules, applyVersionPolicy, isHeld } from '../rules/policy'
import { getGitHubReadToken } from '../utils/github-auth'
import { groupUpdates, sortUpdatesByPriority } from '../utils/helpers'
import { checkDependencyFilesForUpdates } from './checks/dependency-files'
import { checkDockerfilesForUpdates } from './checks/dockerfiles'
import { checkEnginesForUpdates } from './checks/engines'
import { checkGitHubActionsForUpdates } from './checks/github-actions'
import { checkZigForUpdates } from './checks/zig'
import { dropOverridden } from './overrides'

/** Dependencies of any kind whose latest version could not be looked up. */
export function uncheckedDependencies(context: RunContext): string[] {
  return [...new Set([...context.unchecked, ...context.registry.unavailablePackages])].sort()
}

/**
 * Scan for dependency updates
 *
 * @param selection - Part of the updates to look at; everything by default
 */
export async function scanForUpdates(context: RunContext, selection: UpdateSelection = {}): Promise<UpdateScanResult> {
  const startTime = Date.now()
  context.unchecked.clear()
  context.logger.info('Starting dependency update scan...')

  try {
    // Scan for package files
    const scanStartTime = Date.now()
    const packageFiles = await context.scanner.scanProject()
    context.logger.info(`⏱️  Package file scan took ${Date.now() - scanStartTime}ms`)
    const totalPackages = packageFiles.reduce((sum, file) => sum + file.dependencies.length, 0)

    // Get outdated packages from package.json using bun outdated
    let packageJsonUpdates: UpdateCandidate[] = []

    const bunOutdatedStartTime = Date.now()
    if (context.config.packages?.ignore && context.config.packages.ignore.length > 0) {
      // Get all updates first, then filter
      const allUpdates = await context.registry.getOutdatedPackages()
      packageJsonUpdates = allUpdates.filter(update => !context.config.packages!.ignore!.includes(update.name))
    }
    else {
      packageJsonUpdates = await context.registry.getOutdatedPackages()
    }
    context.logger.info(`⏱️  bun outdated check took ${Date.now() - bunOutdatedStartTime}ms (found ${packageJsonUpdates.length} updates)`)

    // Get outdated packages from dependency files using ts-pantry
    const depFilesStartTime = Date.now()
    const dependencyFileUpdates = await checkDependencyFilesForUpdates(context, packageFiles)
    context.logger.info(`⏱️  Dependency file checks took ${Date.now() - depFilesStartTime}ms (found ${dependencyFileUpdates.length} updates)`)

    // Get outdated GitHub Actions
    const actionsStartTime = Date.now()
    const githubActionsUpdates = await checkGitHubActionsForUpdates(context, packageFiles)
    context.logger.info(`⏱️  GitHub Actions checks took ${Date.now() - actionsStartTime}ms (found ${githubActionsUpdates.length} updates)`)

    // Get outdated Docker images
    const dockerStartTime = Date.now()
    const dockerUpdates = await checkDockerfilesForUpdates(context, packageFiles)
    context.logger.info(`⏱️  Docker image checks took ${Date.now() - dockerStartTime}ms (found ${dockerUpdates.length} updates)`)

    // Get outdated Zig dependencies
    const zigStartTime = Date.now()
    const zigUpdates = await checkZigForUpdates(context, packageFiles)

    // Runtimes declared under `engines`. Both halves of this — resolving a
    // newer runtime and rewriting the constraint — existed and were tested,
    // and no scan step called either, so an engine was listed on the
    // dashboard and never proposed. Opt-in, because bumping one is a
    // deployment decision rather than a dependency one.
    const engineUpdates = context.config.packages?.engines === true
      ? await checkEnginesForUpdates(context, packageFiles)
      : []
    context.logger.info(`⏱️  Zig dependency checks took ${Date.now() - zigStartTime}ms (found ${zigUpdates.length} updates)`)

    // Catalogs are where the version lives in a workspace that uses
    // them: every package.json says `catalog:`, so updating those files
    // would write the protocol string over itself and change nothing.
    const { scanCatalogs } = await import('./catalog-scan')
    const catalogScan = await scanCatalogs(
      context.projectPath,
      name => context.registry.getLatestVersion(name),
      {
        versionsOf: name => context.registry.getReleaseVersions(name),
        ...(context.config.packages?.ignore ? { ignore: context.config.packages.ignore } : {}),
        logger: context.logger,
      },
    )
    if (catalogScan.entries.length > 0)
      context.logger.info(`📦 Catalogs: ${catalogScan.updates.length} update(s) across ${catalogScan.entries.length} entr(ies)`)

    // Ecosystems behind the adapter interface: Python, Rust, Go and Ruby.
    // These run as one pass rather than a method each, which is the point of
    // the interface — a fifth ecosystem is a new module, not a new branch here.
    const adapterStartTime = Date.now()
    const { scanEcosystems } = await import('../ecosystems/scan')
    const adapterScan = await scanEcosystems({
      dir: context.projectPath,
      ...(context.config.packages?.includePrerelease !== undefined
        ? { includePrerelease: context.config.packages.includePrerelease }
        : {}),
      ...(context.config.packages?.ignore ? { ignore: context.config.packages.ignore } : {}),
      ...(context.config.packages?.ignorePaths ? { ignorePaths: context.config.packages.ignorePaths } : {}),
      logger: context.logger,
    })
    for (const name of adapterScan.unchecked)
      context.unchecked.add(name)
    if (adapterScan.manifests.length > 0) {
      context.logger.info(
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
    if (context.config.packages?.ignore && context.config.packages.ignore.length > 0) {
      candidates = candidates.filter(update => !context.config.packages!.ignore!.includes(update.name))
    }

    const pinned = await applyPins(candidates, {
      pins: context.config.packages?.pin ?? {},
      ...(context.config.packages?.ignore ? { ignore: context.config.packages.ignore } : {}),
      packageFiles,
      catalogs: catalogScan.entries,
      commitOf: async (action, tag) => (await import('../utils/github-actions-parser')).fetchActionTagCommit(action, tag, getGitHubReadToken(context.config)),
      logger: context.logger,
    })
    const names = selection.packages?.length ? new Set(selection.packages) : null
    const { updates, groups } = await settleUpdates(
      context,
      names ? pinned.filter(update => names.has(update.name)) : pinned,
      packageFiles,
      selection.strategy,
    )

    const widened = new Map<string, Promise<UpdateGroup[]>>()
    const atStrategy: UpdateScanResult['atStrategy'] = (strategy) => {
      const settled = widened.get(strategy)
        ?? settleUpdates(context, pinned, packageFiles, strategy, { includeHeld: true }).then(result => result.groups)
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
      unchecked: uncheckedDependencies(context),
      atStrategy,
    }

    context.logger.success(`Scan completed in ${scanDuration}ms. Found ${updates.length} updates.`)

    await context.events.emit('scan.completed', {
      total: updates.length,
      major: updates.filter(update => update.updateType === 'major').length,
      minor: updates.filter(update => update.updateType === 'minor').length,
      patch: updates.filter(update => update.updateType === 'patch').length,
    })

    return result
  }
  catch (error) {
    context.logger.error('Failed to scan for updates:', error)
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
export async function settleUpdates(
  context: RunContext,
  candidates: UpdateCandidate[],
  packageFiles: PackageFile[],
  strategy?: UpdateStrategy,
  options: { includeHeld?: boolean } = {},
): Promise<{ updates: PackageUpdate[], groups: UpdateGroup[] }> {
  // Settle each package on the newest version the strategy, the rules and
  // the release age allow, which is not always the newest one published.
  const policyStartTime = Date.now()
  const allowed = await applyVersionPolicy(context, candidates, strategy)
  context.logger.info(`⏱️  Version policy took ${Date.now() - policyStartTime}ms`)

  // Drop updates an `overrides`/`resolutions` entry would defeat at install
  // time. Package rules run last among the filters, so a rule can override
  // what the global strategy allowed rather than being overridden by it.
  const ruled = applyPackageRules(context, await dropOverridden(allowed, packageFiles, context.projectPath, context.logger))

  // Annotate updates that resolve known vulnerabilities before sorting, so
  // the priority sort can float them to the top.
  const advisoryStartTime = Date.now()
  const annotated = await annotateSecurityAdvisories(context, ruled)
  context.logger.info(`⏱️  Security advisory lookup took ${Date.now() - advisoryStartTime}ms`)

  const prioritizeSecurity = context.config.security?.prioritize ?? true
  const due = options.includeHeld ? annotated : annotated.filter(update => !isHeld(context, update))
  if (due.length < annotated.length)
    context.logger.info(`🕒 ${annotated.length - due.length} update(s) wait for the schedule of a package rule`)
  const updates = sortUpdatesByPriority(due, { prioritizeSecurity })

  // Honor rule-assigned `groupName` even when legacy `packages.groups` is omitted.
  const hasCustomGrouping = Boolean(
    context.config.packages?.groups?.length
    || context.config.packages?.rules?.some(rule => Boolean(rule.groupName)),
  )
  return {
    updates,
    groups: hasCustomGrouping ? groupUpdatesByConfig(context, updates) : groupUpdates(updates, { prioritizeSecurity }),
  }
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
export async function annotateSecurityAdvisories(context: RunContext, updates: PackageUpdate[]): Promise<PackageUpdate[]> {
  if (context.config.security?.enabled === false || updates.length === 0)
    return updates

  try {
    const annotated = await context.advisories.annotateUpdates(
      updates,
      context.config.security?.minimumSeverity ?? 'low',
    )

    const flagged = annotated.filter(update => update.securityAdvisories?.length)
    if (flagged.length > 0) {
      await context.events.emit('security.advisories', {
        packages: flagged.map(update => ({
          name: update.name,
          severity: update.securityAdvisories?.[0]?.severity ?? 'unknown',
        })),
      })
    }

    return annotated
  }
  catch (error) {
    context.logger.warn('Security advisory lookup failed, continuing without it:', error)
    return updates
  }
}
