import type { GitProvider } from '../git/provider'
import type { RunContext } from '../run-context'
import type { BuddyConfig, PackageUpdate, PullRequest } from '../types'
import fs from 'node:fs'
import { join } from 'node:path'
import { createRunContext, onBaseBranch } from '../run-context'
import { scanForUpdates } from '../scanner/scan'
import { compareVersionsSafe } from '../scanner/checks/versions'
import { isBuddyBranch } from '../utils/branches'
import { extractFilePathsFromPRBody, extractPackageUpdatesFromPRBody } from './body'
import { CLOSED_BY_BUDDY } from './lifecycle'

/**
 * Close a pull request buddy no longer stands behind.
 *
 * Marked as buddy's own doing first: one closed without the mark is taken as
 * somebody declining the update.
 */
export async function retirePullRequest(context: RunContext, gitProvider: GitProvider, pr: PullRequest, comment: string, reason: string): Promise<void> {
  await gitProvider.createComment(pr.number, comment)
    .catch(error => context.logger.warn(`⚠️ Could not add close reason comment to PR #${pr.number}:`, error))
  await gitProvider.updatePullRequest(pr.number, { body: `${CLOSED_BY_BUDDY}\n${pr.body}` })
  await gitProvider.closePullRequest(pr.number)
  await context.events.emit('pr.closed', { number: pr.number, title: pr.title, reason })

  if (!isBuddyBranch(pr.head)) {
    context.logger.success(`✅ Closed PR #${pr.number}`)
    return
  }
  // The pull request is closed either way; a branch that would not delete is
  // worth a warning, not a failed run.
  await gitProvider.deleteBranch(pr.head).then(
    () => context.logger.success(`✅ Closed PR #${pr.number} and deleted branch ${pr.head}`),
    error => context.logger.warn(`⚠️ Closed PR #${pr.number} but could not delete ${pr.head}:`, error),
  )
}

/**
 * Check if a PR should be auto-closed due to configuration changes
 * This handles cases where:
 * 1. respectLatest config changed from false to true, making dynamic version updates invalid
 * 2. ignorePaths config changed to exclude paths that existing PRs contain updates for
 * 3. Dependency files (like composer.json) were removed from the project
 */
export function shouldAutoClosePR(context: RunContext, existingPR: PullRequest, _newUpdates: PackageUpdate[], root: string = context.projectPath): boolean {
  // Check for respectLatest config changes
  const shouldCloseForRespectLatest = shouldAutoCloseForRespectLatest(context, existingPR)
  if (shouldCloseForRespectLatest) {
    return true
  }

  // Check for ignorePaths config changes
  const shouldCloseForIgnorePaths = shouldAutoCloseForIgnorePaths(context, existingPR)
  if (shouldCloseForIgnorePaths) {
    return true
  }

  // Check for removed dependency files
  const shouldCloseForRemovedFiles = shouldAutoCloseForRemovedFiles(context, existingPR, root)
  if (shouldCloseForRemovedFiles) {
    return true
  }

  return false
}

/**
 * Check if a PR should be auto-closed due to respectLatest config changes
 */
export function shouldAutoCloseForRespectLatest(context: RunContext, existingPR: PullRequest): boolean {
  const respectLatest = context.config.packages?.respectLatest ?? true

  // Only auto-close if respectLatest is true (the new default behavior)
  if (!respectLatest) {
    return false
  }

  // Use the unified extraction method to get actual version data from the PR
  // This avoids false positives from searching the full body text for words like "main"
  const dynamicIndicators = ['latest', '*', 'main', 'master', 'develop', 'dev']
  const prUpdates = extractPackageUpdatesFromPRBody(existingPR.body)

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
export function shouldAutoCloseForIgnorePaths(context: RunContext, existingPR: PullRequest): boolean {
  const ignorePaths = context.config.packages?.ignorePaths
  if (!ignorePaths || ignorePaths.length === 0) {
    return false
  }

  // Extract file paths from the PR body
  const filePaths = extractFilePathsFromPRBody(existingPR.body)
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
        context.logger.debug(`Failed to match path ${normalizedPath} against pattern ${pattern}: ${error}`)
        return false
      }
    })
  })

  if (ignoredFiles.length > 0) {
    context.logger.debug(`PR #${existingPR.number} contains files now in ignorePaths: ${ignoredFiles.join(', ')}`)
    return true
  }

  return false
}

/**
 * Check if a PR should be auto-closed due to removed dependency files
 * This handles cases where dependency files like composer.json, package.json, etc.
 * are completely removed from the project, making existing PRs obsolete
 */
export function shouldAutoCloseForRemovedFiles(context: RunContext, existingPR: PullRequest, root: string): boolean {
  try {
    // Extract file paths from the PR body
    const filePaths = extractFilePathsFromPRBody(existingPR.body)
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
      context.logger.info(`PR #${existingPR.number} references removed files: ${removedFiles.join(', ')}`)

      // If ignorePaths is configured, check if the removed files are outside ignored paths
      // Don't auto-close for removed files if they are outside ignorePaths (they might just be mock/test paths)
      if (context.config.packages?.ignorePaths && context.config.packages.ignorePaths.length > 0) {
        const { Glob } = require('bun')
        const filesOutsideIgnoredPaths = removedFiles.filter((filePath) => {
          return !context.config.packages!.ignorePaths!.some((pattern) => {
            try {
              return new Glob(pattern).match(filePath)
            }
            catch (error) {
              context.logger.warn(`Invalid glob pattern '${pattern}':`, error)
              return false
            }
          })
        })

        if (filesOutsideIgnoredPaths.length > 0) {
          context.logger.info(`Removed files are outside ignorePaths (${filesOutsideIgnoredPaths.join(', ')}) - not auto-closing PR #${existingPR.number}`)
          return false
        }
      }

      // Special handling for composer files - if composer.json is removed, close all composer-related PRs
      const hasRemovedComposerJson = removedFiles.some(file => file.endsWith('composer.json'))
      if (hasRemovedComposerJson) {
        context.logger.info(`composer.json was removed - PR #${existingPR.number} should be auto-closed`)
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
        context.logger.info(`PR #${existingPR.number} is about removed dependency system - should be auto-closed`)
        return true
      }
    }

    return false
  }
  catch (error) {
    context.logger.debug(`Failed to check for removed files in PR #${existingPR.number}: ${error}`)
    return false
  }
}

/**
 * Check for and auto-close obsolete PRs due to removed dependency files
 * This is called during the update-check workflow to proactively clean up PRs
 * when projects stop using certain dependency management systems (like Composer)
 */
export async function checkAndCloseObsoletePRs(context: RunContext, gitProvider: GitProvider, dryRun: boolean = false): Promise<void> {
  // The base branch decides whether a file is gone. The checkout may be a
  // pull request's own branch, which says nothing about what was merged.
  return onBaseBranch(context, snapshot => closeObsoletePRs(context, gitProvider, dryRun, snapshot.path))
}

export async function closeObsoletePRs(context: RunContext, gitProvider: GitProvider, dryRun: boolean, root: string): Promise<void> {
  try {
    context.logger.info('🔍 Scanning for obsolete PRs due to removed dependency files...')

    // Get all open PRs
    const openPRs = await gitProvider.getPullRequests('open')

    // Only check buddy PRs — never close PRs from other tools like Renovate or Dependabot
    const dependencyPRs = openPRs.filter(pr =>
      isBuddyBranch(pr.head)
      || (pr.author === 'github-actions[bot]' && pr.labels.includes('dependencies')),
    )

    context.logger.info(`Found ${dependencyPRs.length} dependency-related PRs to check`)

    let closedCount = 0

    for (const pr of dependencyPRs) {
      try {
        // Check if this PR should be auto-closed due to removed files
        const shouldClose = shouldAutoCloseForRemovedFiles(context, pr, root)

        if (shouldClose) {
          context.logger.info(`🔒 PR #${pr.number} should be auto-closed: ${pr.title}`)

          if (dryRun) {
            context.logger.info(`🔍 [DRY RUN] Would auto-close PR #${pr.number}`)
            closedCount++
          }
          else {
            try {
              // Close the PR with a helpful comment
              const closeReason = generateCloseReason(pr, root)

              await retirePullRequest(context, gitProvider, pr, closeReason, 'obsolete — its dependency files no longer exist')

              closedCount++
            }
            catch (closeError) {
              context.logger.error(`❌ Failed to auto-close PR #${pr.number}:`, closeError)
            }
          }
        }
      }
      catch (error) {
        context.logger.warn(`⚠️ Error checking PR #${pr.number}:`, error)
      }
    }

    if (closedCount > 0) {
      context.logger.success(`✅ ${dryRun ? 'Would auto-close' : 'Auto-closed'} ${closedCount} obsolete PR(s)`)
    }
    else {
      context.logger.info('📋 No obsolete PRs found')
    }
  }
  catch (error) {
    context.logger.error('Failed to check for obsolete PRs:', error)
    throw error
  }
}

/**
 * Check for and auto-close PRs where dependencies are already at target version
 * This handles cases like PR #125 where the update has already been applied
 */
export async function checkAndCloseSatisfiedPRs(context: RunContext, gitProvider: GitProvider, dryRun: boolean = false): Promise<void> {
  try {
    context.logger.info('🔍 Checking for PRs where dependencies are already at target version...')

    // Get all open PRs
    const openPRs = await gitProvider.getPullRequests('open')

    // Only check buddy PRs — never close PRs from other tools
    const dependencyPRs = openPRs.filter(pr =>
      isBuddyBranch(pr.head)
      || (pr.author === 'github-actions[bot]' && pr.labels.includes('dependencies')),
    )

    context.logger.info(`Found ${dependencyPRs.length} buddy dependency PRs to validate`)

    if (dependencyPRs.length === 0) {
      context.logger.info('📋 No buddy PRs to check')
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
      ...context.config,
      packages: {
        ...context.config.packages,
        strategy: 'all',
      },
    }
    // Both the scan and the declared versions come from the base branch. This
    // runs when somebody edits a pull request, and then the checkout is that
    // pull request: its manifests are already at the target version, so
    // reading them closed the very pull request that was asked to be rebased.
    const { currentScanResult, declaredVersions } = await onBaseBranch(context, async snapshot => ({
      currentScanResult: await scanForUpdates(createRunContext(scanConfig, snapshot.path)),
      // Positive evidence for packages the scan no longer lists: what the
      // manifest itself declares. A fully satisfied PR consists entirely of
      // packages absent from an outdated-scan, so without this the closer
      // could never close one.
      declaredVersions: readDeclaredNpmVersions(context, snapshot.path),
    }))
    const currentUpdatesMap = new Map<string, PackageUpdate>()
    for (const update of currentScanResult.updates) {
      currentUpdatesMap.set(update.name, update)
    }

    // Safety: if the scan returned 0 updates, something may be wrong
    // (bun outdated failure, missing node_modules, rate limiting, etc.).
    // Never close PRs based on an empty scan — that would wipe them all out.
    if (currentScanResult.updates.length === 0) {
      context.logger.warn('⚠️ Scan returned 0 updates — skipping satisfied PR check to avoid false-positive closures')
      return
    }

    for (const pr of dependencyPRs) {
      try {
        // Extract package updates from PR body
        const prUpdates = extractPackageUpdatesFromPRBody(pr.body)

        if (prUpdates.length === 0) {
          context.logger.debug(`PR #${pr.number}: Could not extract package updates, skipping`)
          continue
        }

        // Safety: extract the declared total from the PR summary table
        // If we extracted fewer packages than declared, our extraction is incomplete
        // and we must NOT close the PR based on partial data
        const totalMatch = pr.body.match(/\*\*Total\*\*\s*\|\s*\*\*(\d+)\*\*/)
        const declaredTotal = totalMatch ? Number.parseInt(totalMatch[1], 10) : 0
        if (declaredTotal > 0 && prUpdates.length < declaredTotal) {
          context.logger.debug(`PR #${pr.number}: Extracted ${prUpdates.length}/${declaredTotal} updates — incomplete extraction, skipping satisfied check`)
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
              const declaredComparison = compareVersionsSafe(declaredVersion, prUpdate.newVersion)
              if (declaredComparison === 'at-or-beyond') {
                context.logger.debug(`PR #${pr.number}: ${prUpdate.name} declared at ${declaredVersion}, at or beyond ${prUpdate.newVersion}`)
                verifiedSatisfied++
                continue
              }
              if (declaredComparison === 'behind') {
                context.logger.debug(`PR #${pr.number}: ${prUpdate.name} declared at ${declaredVersion}, still behind ${prUpdate.newVersion} — the scan missed it`)
                verifiedStillNeeded++
                continue
              }
            }
            context.logger.debug(`PR #${pr.number}: ${prUpdate.name} not in current scan and not declared (unverifiable)`)
            unverifiable++
            continue
          }

          // If the PR's target version matches what we currently need,
          // the PR is still relevant
          if (currentUpdate.newVersion === prUpdate.newVersion) {
            context.logger.debug(`PR #${pr.number}: ${prUpdate.name} still needs update to ${prUpdate.newVersion}`)
            verifiedStillNeeded++
            continue
          }

          // Check if current project version is already at or beyond PR target
          // Use a stricter comparison that distinguishes "comparison failed" from "not newer"
          const comparisonResult = compareVersionsSafe(currentUpdate.currentVersion, prUpdate.newVersion)

          if (comparisonResult === 'at-or-beyond') {
            context.logger.debug(`PR #${pr.number}: ${prUpdate.name} already at or beyond ${prUpdate.newVersion}`)
            verifiedSatisfied++
          }
          else if (comparisonResult === 'behind') {
            context.logger.debug(`PR #${pr.number}: ${prUpdate.name} still behind ${prUpdate.newVersion}`)
            verifiedStillNeeded++
          }
          else {
            // comparison-failed: can't determine, treat as unverifiable
            context.logger.debug(`PR #${pr.number}: ${prUpdate.name} version comparison inconclusive`)
            unverifiable++
          }
        }

        // Only close the PR if:
        // 1. We found NO packages that still need updating
        // 2. We had ZERO unverifiable packages (every package was positively confirmed)
        // 3. We positively verified at least one package as satisfied
        const satisfied = verifiedStillNeeded === 0 && unverifiable === 0 && verifiedSatisfied > 0

        context.logger.debug(`PR #${pr.number}: verified-satisfied=${verifiedSatisfied}, still-needed=${verifiedStillNeeded}, unverifiable=${unverifiable} → ${satisfied ? 'CLOSE' : 'KEEP'}`)

        if (satisfied) {
          context.logger.info(`✅ PR #${pr.number} is satisfied (dependencies at target version): ${pr.title}`)

          if (dryRun) {
            context.logger.info(`🔍 [DRY RUN] Would close PR #${pr.number}`)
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
                return compareVersionsSafe(version, u.newVersion) === 'at-or-beyond'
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

              await retirePullRequest(context, gitProvider, pr, closeComment, 'satisfied — every package already at or beyond target')

              closedCount++
            }
            catch (closeError) {
              context.logger.error(`❌ Failed to close PR #${pr.number}:`, closeError)
            }
          }
        }
      }
      catch (error) {
        context.logger.warn(`⚠️ Error validating PR #${pr.number}:`, error)
      }
    }

    if (closedCount > 0) {
      context.logger.success(`✅ ${dryRun ? 'Would close' : 'Closed'} ${closedCount} satisfied PR(s)`)
    }
    else {
      context.logger.info('📋 No satisfied PRs found')
    }
  }
  catch (error) {
    context.logger.error('Failed to check for satisfied PRs:', error)
    throw error
  }
}

/**
 * Read declared versions from root and workspace package.json files, keyed by
 * package name. Range prefixes stay in place — compareVersionsSafe strips
 * them. Returns an empty map when no manifests are readable.
 */
export function readDeclaredNpmVersions(context: RunContext, root: string = context.projectPath): Map<string, string> {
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
      context.logger.debug(`Could not read declared versions from ${manifestPath}:`, error)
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
    context.logger.debug('Could not scan workspace manifests for declared versions:', error)
  }

  return declared
}

/**
 * Generate a helpful close reason comment for auto-closed PRs
 */
export function generateCloseReason(pr: PullRequest, root: string): string {
  const filePaths = extractFilePathsFromPRBody(pr.body)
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
