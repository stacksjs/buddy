/* eslint-disable no-cond-assign */
import type { Dependency, PackageFile, PackageUpdate, UpdateGroup } from '../types'
import type { Logger } from './logger'
import { manifestFiles, parseManifest } from '../pr/pr-manifest'
import { isDependencyFile, parseDependencyFile } from './dependency-file-parser'
import { getGitHubApiUrl } from './endpoints'
import { fetchWithTimeout } from './http'
import { formatSecurityAdvisorySection } from './security-format'

/**
 * Parse package file content based on file type
 */
export async function parsePackageFile(content: string, filePath: string): Promise<PackageFile | null> {
  try {
    const fileName = filePath.split('/').pop() || ''

    if (fileName === 'package.json') {
      const packageData = JSON.parse(content)
      const dependencies: Dependency[] = []

      // Extract different dependency types
      extractDependencies(packageData.dependencies, 'dependencies', filePath, dependencies)
      extractDependencies(packageData.devDependencies, 'devDependencies', filePath, dependencies)
      extractDependencies(packageData.peerDependencies, 'peerDependencies', filePath, dependencies)
      extractDependencies(packageData.optionalDependencies, 'optionalDependencies', filePath, dependencies)

      return {
        path: filePath,
        type: 'package.json',
        content,
        dependencies,
      }
    }

    // Handle dependency files (deps.yaml, dependencies.yaml, etc.)
    if (isDependencyFile(filePath)) {
      return await parseDependencyFile(filePath, content)
    }

    // Handle Composer files
    if (fileName === 'composer.json' || fileName === 'composer.lock') {
      const { parseComposerFile } = await import('./composer-parser')
      return await parseComposerFile(filePath, content)
    }

    // Add other file type parsers as needed
    return null
  }
  catch {
    return null
  }
}

/**
 * Extract dependencies from dependency object
 */
function extractDependencies(
  deps: Record<string, string> | undefined,
  type: Dependency['type'],
  filePath: string,
  dependencies: Dependency[],
): void {
  if (!deps)
    return

  for (const [name, version] of Object.entries(deps)) {
    dependencies.push({
      name,
      currentVersion: version,
      type,
      file: filePath,
    })
  }
}

/**
 * Detect package manager based on lock files and configuration
 */
export function detectPackageManager(projectPath: string): 'bun' | 'npm' | 'yarn' | 'pnpm' {
  const { existsSync } = require('node:fs')
  const { join } = require('node:path')

  if (existsSync(join(projectPath, 'bun.lockb')) || existsSync(join(projectPath, 'bun.lock')))
    return 'bun'
  if (existsSync(join(projectPath, 'pnpm-lock.yaml')))
    return 'pnpm'
  if (existsSync(join(projectPath, 'yarn.lock')))
    return 'yarn'
  if (existsSync(join(projectPath, 'package-lock.json')))
    return 'npm'

  return 'bun'
}

/**
 * Format commit message for dependency updates
 */
export function formatCommitMessage(updates: PackageUpdate[], template?: string): string {
  if (template) {
    // Support custom templates in the future
    return template
  }

  if (updates.length === 1) {
    const update = updates[0]
    return `chore(deps): update dependency ${update.name} to ${update.newVersion}`
  }

  const majorUpdates = updates.filter(u => u.updateType === 'major')
  const minorUpdates = updates.filter(u => u.updateType === 'minor')
  const patchUpdates = updates.filter(u => u.updateType === 'patch')

  if (majorUpdates.length > 0) {
    return `chore(deps): update ${majorUpdates.length} major dependencies`
  }
  else if (minorUpdates.length > 0) {
    return `chore(deps): update ${minorUpdates.length} minor dependencies`
  }
  else {
    return `chore(deps): update ${patchUpdates.length} patch dependencies`
  }
}

/**
 * Format pull request title
 */
export function formatPRTitle(updates: PackageUpdate[], template?: string): string {
  if (template) {
    return template
  }

  if (updates.length === 1) {
    const update = updates[0]
    return `chore(deps): update dependency ${update.name} to v${update.newVersion}`
  }

  const majorUpdates = updates.filter(u => u.updateType === 'major')

  if (majorUpdates.length > 0) {
    return `chore(deps): update ${majorUpdates.length} major dependencies`
  }
  else {
    return `chore(deps): update all non-major dependencies`
  }
}

/**
 * Format pull request body with update details
 */
export function formatPRBody(updates: PackageUpdate[], template?: string): string {
  if (template) {
    return template
  }

  let body = 'This PR contains the following updates:\n\n'
  body += formatSecurityAdvisorySection(updates)
  body += '| Package | Change | Age | Adoption | Passing | Confidence |\n'
  body += '|---|---|---|---|---|---|\n'

  for (const update of updates) {
    const changeText = `\`${update.currentVersion}\` -> \`${update.newVersion}\``
    const packageName = update.metadata?.homepage
      ? `[${update.name}](${update.metadata.homepage})`
      : update.name

    body += `| ${packageName} | ${changeText} | [![age](https://developer.mend.io/api/mc/badges/age/npm/${update.name}/${update.newVersion}?slim=true)](https://docs.renovatebot.com/merge-confidence/) | [![adoption](https://developer.mend.io/api/mc/badges/adoption/npm/${update.name}/${update.newVersion}?slim=true)](https://docs.renovatebot.com/merge-confidence/) | [![passing](https://developer.mend.io/api/mc/badges/compatibility/npm/${update.name}/${update.currentVersion}/${update.newVersion}?slim=true)](https://docs.renovatebot.com/merge-confidence/) | [![confidence](https://developer.mend.io/api/mc/badges/confidence/npm/${update.name}/${update.currentVersion}/${update.newVersion}?slim=true)](https://docs.renovatebot.com/merge-confidence/) |\n`
  }

  body += '\n---\n\n'

  // Add release notes section if available
  const updatesWithReleaseNotes = updates.filter(u => u.releaseNotesUrl)
  if (updatesWithReleaseNotes.length > 0) {
    body += '### Release Notes\n\n'
    for (const update of updatesWithReleaseNotes) {
      if (update.releaseNotesUrl) {
        body += `<details>\n<summary>${update.name}</summary>\n\n`
        body += `[Release Notes](${update.releaseNotesUrl})\n\n`
        body += '</details>\n\n'
      }
    }
  }

  body += '### Configuration\n\n'
  body += '📅 **Schedule**: Branch creation - At any time (no schedule defined), Automerge - At any time (no schedule defined).\n\n'
  body += '🚦 **Automerge**: Disabled by config. Please merge this manually once you are satisfied.\n\n'
  body += '♻ **Rebasing**: Whenever PR is behind base branch, or you tick the rebase/retry checkbox.\n\n'
  body += '🔕 **Ignore**: Close this PR and you won\'t be reminded about this update again.\n\n'
  body += '---\n\n'
  body += ' - [ ] <!-- rebase-check -->If you want to update/retry this PR, check this box\n\n'
  body += '---\n\n'
  body += 'This PR was generated by [Buddy](https://github.com/stacksjs/buddy).'

  return body
}

/**
 * Generate a deterministic branch name for dependency updates.
 * Branch names are stable (no timestamps) so the same update always
 * maps to the same branch, preventing duplicate PRs across runs.
 */
export function generateBranchName(updates: PackageUpdate[], prefix = 'buddy'): string {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, '') || 'buddy'
  if (updates.length === 1) {
    const update = updates[0]
    const safeName = update.name
      .replace(/[^a-z0-9-]/gi, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '') || 'pkg'
    const safeVersion = update.newVersion
      .replace(/^[\^~>=<\s]+/, '')
      .replace(/[^a-z0-9._-]/gi, '-')
      .replace(/\.{2,}/g, '.')
      .replace(/\.lock$/i, '-lock')
      .replace(/^[-.]+|[-.]+$/g, '') || 'latest'
    return `${cleanPrefix}/update-${safeName}-to-${safeVersion}`
  }

  const majorUpdates = updates.filter(u => u.updateType === 'major')

  if (majorUpdates.length > 0) {
    return `${cleanPrefix}/update-major-dependencies`
  }

  return `${cleanPrefix}/update-dependencies`
}

/**
 * Deduplicate updates by package name and version, keeping the most relevant file
 */
function deduplicateUpdates(updates: PackageUpdate[]): PackageUpdate[] {
  const byKey = new Map<string, PackageUpdate[]>()
  for (const update of updates) {
    const key = `${update.name}:${update.currentVersion}:${update.newVersion}`
    byKey.set(key, [...(byKey.get(key) ?? []), update])
  }

  const result: PackageUpdate[] = []
  for (const candidates of byKey.values()) {
    // Every manifest that declares the dependency is kept: each is a file the
    // pull request has to rewrite. Collapsing them to one left the others on
    // the old range, which for a major bump installs two copies side by side
    // (stripe 23 in payments, 22 in orm, and types that no longer line up).
    const manifests = candidates.filter(update => isManifestFile(update.file))
    if (manifests.length > 0) {
      const seen = new Set<string>()
      for (const update of manifests) {
        if (!seen.has(update.file)) {
          seen.add(update.file)
          result.push(update)
        }
      }
      continue
    }

    // The same package seen through a dependency file or a workflow: keep the
    // most relevant source.
    let best = candidates[0]!
    for (const update of candidates.slice(1)) {
      if (getFilePriority(update.file) > getFilePriority(best.file))
        best = update
    }
    result.push(best)
  }

  return result
}

/** A package manifest a version bump is written into. */
function isManifestFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  const name = normalized.split('/').pop() ?? ''
  return name === 'package.json'
    || name === 'composer.json'
    || name === 'Cargo.toml'
    || name === 'pyproject.toml'
    || name === 'go.mod'
    || name === 'Gemfile'
    || name === 'build.zig.zon'
    || name === 'pnpm-workspace.yaml'
    || name === 'pnpm-workspace.yml'
    || name.endsWith('.gemspec')
    || /^requirements(?:-[\w.-]+)?\.txt$/i.test(name)
    || /^(?:Dockerfile|Containerfile)(?:\.[\w.-]+)?$/i.test(name)
    || /\.(?:dockerfile|containerfile)$/i.test(name)
    || (normalized.includes('.github/workflows/') && /\.ya?ml$/i.test(name))
}

/**
 * Get file priority for deduplication (higher is more important)
 */
function getFilePriority(filePath: string): number {
  if (filePath === 'package.json')
    return 3
  if (filePath.endsWith('composer.json'))
    return 2
  if (filePath.includes('.github/workflows/'))
    return 1
  return 0 // dependency files like deps.yaml
}

/**
 * Group updates based on configuration and type.
 * Separates GitHub Actions and Docker updates into their own dedicated PR groups
 * to prevent mixing dependency ecosystems (like Renovate does).
 */
export function groupUpdates(
  updates: PackageUpdate[],
  options: { prioritizeSecurity?: boolean } = {},
): UpdateGroup[] {
  const { prioritizeSecurity = true } = options
  const groups: UpdateGroup[] = []

  // Deduplicate updates by package name and version - keep the most relevant file
  const allUpdates = deduplicateUpdates(updates)

  // Vulnerability fixes get their own PR, emitted first so the per-run PR cap
  // can never starve them behind routine version bumps. They are removed from
  // the ecosystem groups below to avoid appearing in two PRs.
  const securityUpdates = prioritizeSecurity
    ? allUpdates.filter(u => (u.securityAdvisories?.length ?? 0) > 0)
    : []
  const deduplicatedUpdates = prioritizeSecurity
    ? allUpdates.filter(u => (u.securityAdvisories?.length ?? 0) === 0)
    : allUpdates

  if (securityUpdates.length > 0) {
    groups.push({
      name: 'Security Updates',
      updates: securityUpdates,
      updateType: getHighestUpdateType(securityUpdates),
      title: 'fix(deps): update vulnerable dependencies',
      body: formatPRBody(securityUpdates),
    })
  }

  // Separate by dependency ecosystem first — each ecosystem gets its own PR(s)
  const githubActionsUpdates = deduplicatedUpdates.filter(u => u.dependencyType === 'github-actions')
  const dockerUpdates = deduplicatedUpdates.filter(u => u.dependencyType === 'docker-image')
  const packageUpdates = deduplicatedUpdates.filter(u =>
    u.dependencyType !== 'github-actions' && u.dependencyType !== 'docker-image',
  )

  // GitHub Actions get their own stable group
  if (githubActionsUpdates.length > 0) {
    groups.push({
      name: 'GitHub Actions',
      updates: githubActionsUpdates,
      updateType: getHighestUpdateType(githubActionsUpdates),
      title: 'chore(deps): update github actions',
      body: formatPRBody(githubActionsUpdates),
    })
  }

  // Docker images get their own stable group
  if (dockerUpdates.length > 0) {
    groups.push({
      name: 'Docker Images',
      updates: dockerUpdates,
      updateType: getHighestUpdateType(dockerUpdates),
      title: 'chore(deps): update docker images',
      body: formatPRBody(dockerUpdates),
    })
  }

  // Package updates (npm, composer, pkgx, etc.) — group by update type
  const majorUpdates = packageUpdates.filter(u => u.updateType === 'major')
  const minorUpdates = packageUpdates.filter(u => u.updateType === 'minor')
  const patchUpdates = packageUpdates.filter(u => u.updateType === 'patch')

  // Non-major updates go FIRST (single PR covering many packages).
  // This ensures they're processed before the maxPRsPerRun rate limit is hit
  // by individual major update PRs (each major gets its own PR).
  if (minorUpdates.length > 0 || patchUpdates.length > 0) {
    const nonMajorUpdates = [...minorUpdates, ...patchUpdates]
    groups.push({
      name: 'Non-Major Updates',
      updates: nonMajorUpdates,
      updateType: minorUpdates.length > 0 ? 'minor' : 'patch',
      title: 'chore(deps): update all non-major dependencies',
      body: formatPRBody(nonMajorUpdates),
    })
  }

  // One PR per major update (these come after non-major so the rate limiter
  // doesn't starve the non-major group), covering every manifest that
  // declares the package: a major bump has to move all of them together.
  const majorsByPackage = new Map<string, PackageUpdate[]>()
  for (const majorUpdate of majorUpdates) {
    const key = `${majorUpdate.name}@${majorUpdate.newVersion}`
    majorsByPackage.set(key, [...(majorsByPackage.get(key) ?? []), majorUpdate])
  }
  for (const packageUpdates of majorsByPackage.values()) {
    const majorUpdate = packageUpdates[0]!
    groups.push({
      name: `Major Update - ${majorUpdate.name}`,
      updates: packageUpdates,
      updateType: 'major',
      title: `chore(deps): update dependency ${majorUpdate.name} to ${majorUpdate.newVersion}`,
      body: formatPRBody(packageUpdates),
    })
  }

  return groups
}

/**
 * Get the highest severity update type from a list of updates
 */
function getHighestUpdateType(updates: PackageUpdate[]): 'major' | 'minor' | 'patch' {
  if (updates.some(u => u.updateType === 'major'))
    return 'major'
  if (updates.some(u => u.updateType === 'minor'))
    return 'minor'
  return 'patch'
}

/** Advisory severity ranking, highest first when sorting. */
const SEVERITY_RANK: Record<string, number> = { critical: 4, high: 3, moderate: 2, low: 1 }

/**
 * Highest advisory severity an update resolves, or 0 when it resolves none.
 */
function securityRank(update: PackageUpdate): number {
  let highest = 0
  for (const advisory of update.securityAdvisories ?? [])
    highest = Math.max(highest, SEVERITY_RANK[advisory.severity] ?? 0)
  return highest
}

/**
 * Sort updates by priority.
 *
 * Updates that resolve a known vulnerability sort first, most severe first —
 * a run that hits `maxPRsPerRun` should spend its budget on security fixes
 * before routine version bumps. Everything else keeps the previous ordering:
 * major before minor before patch, then alphabetical.
 *
 * @param updates - Updates to sort, sorted in place
 * @param options.prioritizeSecurity - Float advisory fixes to the top (default: true)
 * @returns The same array, sorted
 */
export function sortUpdatesByPriority(
  updates: PackageUpdate[],
  options: { prioritizeSecurity?: boolean } = {},
): PackageUpdate[] {
  const { prioritizeSecurity = true } = options
  const priority = { major: 3, minor: 2, patch: 1 }

  return updates.sort((a, b) => {
    const aSecurity = prioritizeSecurity ? securityRank(a) : 0
    const bSecurity = prioritizeSecurity ? securityRank(b) : 0

    if (aSecurity !== bSecurity) {
      return bSecurity - aSecurity
    }

    const aPriority = priority[a.updateType]
    const bPriority = priority[b.updateType]

    if (aPriority !== bPriority) {
      return bPriority - aPriority
    }

    // If same priority, sort alphabetically by name
    return a.name.localeCompare(b.name)
  })
}

/**
 * Parse a version pair and classify the update, using Bun's semver.
 *
 * The one implementation of update-type classification. `Buddy` and
 * `VersionResolver` used to carry private variants, and the three disagreed
 * on exactly the inputs that matter: short actions tags ('v4'), v-prefixes,
 * suffixed Docker tags and prereleases.
 *
 * Non-semver input ('latest', 'workspace:*', branch names) and downgrades
 * deliberately degrade to 'patch' — the least-alarming label for a change
 * that cannot be reasoned about.
 */
export function getUpdateType(currentVersion: string, newVersion: string): 'major' | 'minor' | 'patch' {
  // Remove any prefixes like ^, ~, >=, v, @, etc.
  const cleanCurrent = padNumericVersion(currentVersion.replace(/^[v^~>=<@]+/, ''))
  const cleanNew = padNumericVersion(newVersion.replace(/^[v^~>=<@]+/, ''))

  // If not an upgrade or equal, treat as patch (no-op or bugfix)
  try {
    if (Bun.semver.order(cleanNew, cleanCurrent) <= 0)
      return 'patch'
  }
  catch {
    // Fallback to patch if semver fails
    return 'patch'
  }

  // Parse parts manually: parseInt's truncation at the first non-digit is
  // what lets a suffixed Docker tag ('3.19-alpine') classify by its numeric
  // core rather than collapsing to 'patch'.
  const currentParts = cleanCurrent.split('.').map(n => Number.parseInt(n, 10))
  const newParts = cleanNew.split('.').map(n => Number.parseInt(n, 10))

  // Ensure we have at least 3 parts (major.minor.patch)
  while (currentParts.length < 3) currentParts.push(0)
  while (newParts.length < 3) newParts.push(0)

  const [currentMajor, currentMinor] = currentParts
  const [newMajor, newMinor] = newParts

  if (newMajor > currentMajor)
    return 'major'

  if (newMajor === currentMajor && newMinor > currentMinor)
    return 'minor'

  // The guard above confirmed an upgrade with major and minor unchanged: a
  // patch bump, or a prerelease moving under an unchanged triple
  // (1.0.0-beta.1 → 1.0.0). This used to fall through to 'major', which let
  // an excludeMajor filter block a beta graduation as a breaking change.
  return 'patch'
}

/**
 * Pad a short numeric version (including suffixed Docker tags like `20-alpine`
 * or `3.19-alpine`) to major.minor.patch so `Bun.semver.order` compares the
 * numeric core accurately (`20-alpine` -> `20.0.0-alpine`).
 */
function padNumericVersion(version: string): string {
  const dashIndex = version.indexOf('-')
  const core = dashIndex === -1 ? version : version.slice(0, dashIndex)
  const suffix = dashIndex === -1 ? '' : version.slice(dashIndex)
  const parts = core.split('.')
  if (parts.length >= 3 || !parts.every(part => /^\d+$/.test(part)))
    return version
  while (parts.length < 3) parts.push('0')
  return `${parts.join('.')}${suffix}`
}

/**
 * Check if version satisfies semver range
 */
export function satisfiesRange(version: string, range: string): boolean {
  try {
    return Bun.semver.satisfies(version, range)
  }
  catch {
    return false
  }
}

/**
 * Check for PRs that have the rebase checkbox checked
 */
export async function checkForRebaseRequests(token: string, owner: string, repo: string): Promise<Array<{ number: number, branchName: string }>> {
  if (!token) {
    throw new Error('GitHub token is required')
  }

  try {
    const prs: any[] = []
    let nextUrl: string | null = `${getGitHubApiUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=100`
    let pages = 0

    while (nextUrl && pages < 10) {
      pages++
      const response = await fetchWithTimeout(nextUrl, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'buddy',
        },
      })

      if (!response.ok) {
        throw new Error(`GitHub API error: ${response.status} ${response.statusText}`)
      }

      const page = await response.json() as any[]
      if (Array.isArray(page))
        prs.push(...page)

      const linkHeader = response.headers.get('link') ?? ''
      const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel=\u0022next\u0022/)
      if (nextMatch) {
        try {
          const baseOrigin = new URL(getGitHubApiUrl()).origin
          const parsedNext = new URL(nextMatch[1])
          nextUrl = parsedNext.origin === baseOrigin ? parsedNext.toString() : null
        }
        catch {
          nextUrl = null
        }
      }
      else {
        nextUrl = null
      }
    }

    // Filter PRs that have the rebase checkbox checked
    const prsNeedingRebase = prs.filter((pr: any) => {
      if (!pr.body)
        return false

      // Use the same pattern as the CLI for consistency
      // Note: The generated checkbox has a leading space (` - [x]`) so we use \s* to match optional whitespace
      const checkedPattern = /\s*-\s*\[x\]\s*<!--\s*rebase-check\s*-->.*(?:rebase|update)\/retry/i
      return checkedPattern.test(pr.body)
    })

    return prsNeedingRebase.map((pr: any) => ({
      number: pr.number,
      branchName: pr.head.ref,
    }))
  }
  catch (error) {
    throw new Error(`Failed to check for rebase requests: ${error}`)
  }
}

/**
 * Extract package names from PR body
 *
 * Reads the embedded manifest when present, falling back to scraping the
 * rendered tables for PRs opened before manifests existed.
 */
export function extractPackageNamesFromPRBody(body: string | null | undefined): string[] {
  if (!body)
    return []
  const manifest = parseManifest(body)
  if (manifest)
    return [...new Set(manifest.updates.map(update => update.name))]

  const packages: string[] = []

  // Look for package names in the PR body table
  const tableMatch = body.match(/\|[^|]*\|[^|]*\|[^|]*\|[^|]*\|/g)
  if (tableMatch) {
    for (const row of tableMatch) {
      // Extract package name from table row
      const packageMatch = row.match(/\[([^\]]+)\]\([^)]*\)/)
      if (packageMatch) {
        packages.push(packageMatch[1])
      }
    }
  }

  return packages
}

/**
 * Check if a PR should be auto-closed due to configuration changes
 * This handles cases where:
 * 1. respectLatest config changed from false to true, making dynamic version updates invalid
 * 2. ignorePaths config changed to exclude paths that existing PRs contain updates for
 */
export async function checkForAutoClose(pr: any, config: any, logger: Logger): Promise<boolean> {
  // Check for respectLatest config changes
  const shouldCloseForRespectLatest = await checkForAutoCloseRespectLatest(pr, config, logger)
  if (shouldCloseForRespectLatest) {
    return true
  }

  // Check for ignorePaths config changes
  const shouldCloseForIgnorePaths = await checkForAutoCloseIgnorePaths(pr, config, logger)
  if (shouldCloseForIgnorePaths) {
    return true
  }

  return false
}

/**
 * Check if a PR should be auto-closed due to respectLatest config changes
 */
async function checkForAutoCloseRespectLatest(pr: any, config: any, logger: Logger): Promise<boolean> {
  const respectLatest = config.packages?.respectLatest ?? true

  // Only auto-close if respectLatest is true (the new default behavior)
  if (!respectLatest) {
    logger.debug(`🔍 PR #${pr.number}: respectLatest is false, skipping auto-close`)
    return false
  }

  // Extract actual version data from table rows using both arrow formats (-> and →)
  // This avoids false positives from searching the full body text for words like "main"
  const dynamicIndicators = ['latest', '*', 'main', 'master', 'develop', 'dev']

  const manifest = parseManifest(pr.body)
  if (manifest) {
    const dynamic = manifest.updates.filter(update =>
      dynamicIndicators.includes(update.current.toLowerCase().trim()),
    )
    for (const update of dynamic)
      logger.debug(`🔍 PR #${pr.number}: Package ${update.name} has dynamic version "${update.current}"`)

    logger.debug(`🔍 PR #${pr.number}: Should auto-close: ${dynamic.length > 0}`)
    return dynamic.length > 0
  }

  // Regex matches table rows: | [package](url) | `version` → `version` | ... |
  // Handles both ASCII (->) and Unicode (→) arrows, with optional version prefixes (^, ~, v, >=)
  // Also handles versions with or without backtick wrapping (e.g., `* → 3.13.5` or `\`*\` → \`3.13.5\``)
  const tableRowRegex = /\|\s*\[([^\]]+)\][^|]*\|\s*\[?`?[v^~>=]*([^`|\s]+)`?\s*(?:->|→)\s*`?[v^~>=]*([^`|\s]+)`?\]?/g

  let match
  const packagesWithDynamicVersions: string[] = []

  while ((match = tableRowRegex.exec(pr.body)) !== null) {
    const [, packageName, currentVersion] = match
    const cleanVersion = currentVersion.toLowerCase().trim()
    if (dynamicIndicators.includes(cleanVersion)) {
      packagesWithDynamicVersions.push(packageName)
      logger.debug(`🔍 PR #${pr.number}: Package ${packageName} has dynamic version "${cleanVersion}"`)
    }
  }

  const shouldClose = packagesWithDynamicVersions.length > 0
  logger.debug(`🔍 PR #${pr.number}: Packages with dynamic versions: ${packagesWithDynamicVersions.join(', ')}`)
  logger.debug(`🔍 PR #${pr.number}: Should auto-close: ${shouldClose}`)

  return shouldClose
}

/**
 * Check if a PR should be auto-closed due to ignorePaths config changes
 */
async function checkForAutoCloseIgnorePaths(pr: any, config: any, logger: Logger): Promise<boolean> {
  const ignorePaths = config.packages?.ignorePaths
  if (!ignorePaths || ignorePaths.length === 0) {
    logger.debug(`🔍 PR #${pr.number}: No ignorePaths configured, skipping auto-close`)
    return false
  }

  // Extract file paths from the PR body
  const filePaths = extractFilePathsFromPRBody(pr.body)
  if (filePaths.length === 0) {
    logger.debug(`🔍 PR #${pr.number}: No file paths found in PR body`)
    return false
  }

  logger.debug(`🔍 PR #${pr.number}: Found file paths: ${filePaths.join(', ')}`)

  // Check if any of the files in the PR are now in ignored paths
  // eslint-disable-next-line ts/no-require-imports
  const { Glob } = require('bun')

  const ignoredFiles = filePaths.filter((filePath) => {
    // Normalize the file path (remove leading ./ if present)
    const normalizedPath = filePath.replace(/^\.\//, '')

    return ignorePaths.some((pattern: string) => {
      try {
        const glob = new Glob(pattern)
        return glob.match(normalizedPath)
      }
      catch (error) {
        logger.debug(`Failed to match path ${normalizedPath} against pattern ${pattern}: ${error}`)
        return false
      }
    })
  })

  if (ignoredFiles.length > 0) {
    logger.debug(`🔍 PR #${pr.number}: Contains files now in ignorePaths: ${ignoredFiles.join(', ')}`)
    return true
  }

  logger.debug(`🔍 PR #${pr.number}: No files match ignorePaths patterns`)
  return false
}

/**
 * Extract file paths from PR body
 *
 * Reads the embedded manifest when present, falling back to scraping the
 * rendered tables for PRs opened before manifests existed.
 */
function extractFilePathsFromPRBody(prBody: string | null | undefined): string[] {
  if (!prBody)
    return []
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
    if (filePath && !filePaths.includes(filePath)) {
      filePaths.push(filePath)
    }
  }

  // Also look for bold file paths without full table structure
  const boldFileRegex = /\*\*([^*]+\.(?:json|yaml|yml|lock))\*\*/g
  while ((match = boldFileRegex.exec(prBody)) !== null) {
    const filePath = match[1].trim()
    if (filePath && !filePaths.includes(filePath)) {
      filePaths.push(filePath)
    }
  }

  // Also look for file paths in a simpler format
  // Format: | package | version | file | status |
  const simpleTableRowRegex = /\|[^|]+\|[^|]+\|([^|]+)\|[^|]*\|/g
  while ((match = simpleTableRowRegex.exec(prBody)) !== null) {
    const filePath = match[1].trim()
    // Only consider paths that look like file paths (contain / or end with common extensions)
    if (filePath && (filePath.includes('/') || /\.(?:json|yaml|yml|lock)$/.test(filePath)) && !filePaths.includes(filePath)) {
      filePaths.push(filePath)
    }
  }

  // Look for file mentions in release notes or other sections
  const filePathRegex = /(?:^|\s)([\w-]+(?:\/[\w.-]+)*\/[\w.-]+\.(?:json|yaml|yml|lock))(?:\s|$)/gm
  while ((match = filePathRegex.exec(prBody)) !== null) {
    const filePath = match[1].trim()
    if (filePath && !filePaths.includes(filePath)) {
      filePaths.push(filePath)
    }
  }

  return filePaths
}
