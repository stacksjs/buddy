import type { BuddyConfig, PackageMetadata, PackageUpdate } from '../types'
import type { UpdateCandidate, VersionCandidate } from '../rules/version-policy'
import type { Logger } from '../utils/logger'
import { Glob } from 'bun'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { PackageRegistryError } from '../types'
import { AsyncMemo, DEFAULT_CONCURRENCY, mapWithConcurrency } from '../utils/concurrency'
import { isLocationRange } from '../utils/dependency-file-parser'
import { getComposerRegistryUrl, getGitHubApiUrl, getNpmRegistryUrl } from '../utils/endpoints'
import { getUpdateType } from '../utils/helpers'
import { fetchJsonOrNull, fetchWithTimeout } from '../utils/http'
import { rewriteNpmRange } from '../utils/npm-range'
import { shouldSkipPackageDirectory, shouldSkipRelativePackagePath } from '../utils/package-paths'

export interface BunOutdatedResult {
  name: string
  current: string
  update: string
  latest: string
  workspace?: string
  file?: string
}

interface PackageDeclaration {
  file: string
  version: string
  dependencyType: 'dependencies' | 'devDependencies' | 'peerDependencies' | 'optionalDependencies'
  workspace?: string
}

/** Whether a name is one of the space-separated names or globs in a filter. */
function matchesFilter(name: string, filter: string): boolean {
  return filter.split(/\s+/).filter(Boolean).some(pattern => pattern === name || new Glob(pattern).match(name))
}

// Narrow shapes for the external API responses this file consumes.
// Everything is `?` because the providers can and do change fields — we only
// assert that what we actually touch is at least structurally present.
interface NpmVersionManifest {
  name?: string
  version?: string
  description?: string
  homepage?: string
  license?: string | { type?: string }
  keywords?: string[]
  author?: string | { name?: string, email?: string }
  repository?: string | { url?: string }
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  deprecated?: string
}

interface NpmRegistryPackument {
  name?: string
  description?: string
  homepage?: string
  license?: string | { type?: string }
  keywords?: string[]
  author?: string | { name?: string, email?: string }
  repository?: string | { url?: string }
  'dist-tags'?: Record<string, string>
  versions?: Record<string, NpmVersionManifest>
  /** Publish timestamps keyed by version, plus `created` and `modified`. */
  time?: Record<string, string>
}

interface NpmSearchResponse {
  objects?: Array<{
    package: {
      name: string
      version: string
      description?: string
      keywords?: string[]
    }
  }>
}

interface PackagistVersionEntry {
  /** ISO 8601 publish timestamp */
  time?: string
  description?: string
  homepage?: string
  license?: string | string[]
  keywords?: string[]
  authors?: Array<{ name?: string }>
  source?: { url?: string }
  require?: Record<string, string>
  'require-dev'?: Record<string, string>
}

interface PackagistResponse {
  package?: {
    name?: string
    versions?: Record<string, PackagistVersionEntry>
    downloads?: { monthly?: number }
  }
}

// Package / workspace identifiers are the only things we ever pass to `bun` / `composer`
// as CLI args. Disallow a leading `-` so flag injection (e.g. `--cwd=…`) is impossible.
const SAFE_PKG_ARG = /^(?!-)[\w.@/*+-]+$/

function assertSafePkgArg(arg: string, label: string): void {
  if (!SAFE_PKG_ARG.test(arg)) {
    throw new PackageRegistryError(
      `Refusing to pass untrusted ${label} to bun: ${JSON.stringify(arg)}`,
    )
  }
}

/**
 * Build headers for a GitHub API request, including auth when a token is
 * available.
 *
 * Anonymous requests are capped at 60 per hour and cannot see private repos,
 * which silently degrades release-date and action-version lookups on any busy
 * runner.
 */
function githubHeaders(config?: BuddyConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'Accept': 'application/vnd.github.v3+json',
    'User-Agent': 'buddy',
  }

  const token = config?.repository?.token
    || process.env.BUDDY_TOKEN
    || process.env.GITHUB_TOKEN
    || process.env.GH_TOKEN

  if (token)
    headers.Authorization = `Bearer ${token}`

  return headers
}

/**
 * Coerce a version field from `bun outdated --json` to a trimmed string.
 *
 * Bun has emitted versions both as bare strings and as `{ version }` objects
 * across releases, so both are accepted rather than silently dropping the row.
 */
function asVersionString(value: unknown): string {
  if (typeof value === 'string')
    return value.trim()
  if (value && typeof value === 'object' && 'version' in value) {
    const nested = (value as { version?: unknown }).version
    if (typeof nested === 'string')
      return nested.trim()
  }
  return ''
}

export class RegistryClient {
  /**
   * Full npm packuments, memoized for the lifetime of the client.
   *
   * A single scan asks about the same package from several angles — latest
   * version, PR metadata, publish date for `minimumReleaseAge` — and each of
   * those used to cost its own network round-trip or `bun info` subprocess.
   * Caching the packument collapses them into one request per package.
   *
   * The full (non-abbreviated) document is fetched because the abbreviated
   * form omits both `time` and the descriptive fields PR bodies need.
   *
   * A failed lookup is cached as `null` rather than retried per call site: the
   * transport has already exhausted its own retries by that point, so asking
   * again would only multiply the delay for a package the scan can proceed
   * without.
   */
  private readonly packumentCache = new AsyncMemo<NpmRegistryPackument | null>()

  /** Packagist responses, memoized for the same reason as {@link packumentCache}. */
  private readonly composerCache = new AsyncMemo<PackagistResponse | null>()

  constructor(
    private readonly projectPath: string,
    private readonly logger: Logger,
    private readonly config: BuddyConfig | undefined = undefined,
    /** Maximum concurrent registry requests. */
    private readonly concurrency: number = DEFAULT_CONCURRENCY,
  ) {}

  /**
   * Drop every memoized registry response.
   *
   * Call between logically separate scans in a long-lived process; a single
   * CLI invocation never needs it.
   */
  clearCache(): void {
    this.packumentCache.clear()
    this.composerCache.clear()
  }

  /**
   * Fetch and memoize a package's full npm packument.
   *
   * @param packageName - Package to resolve
   * @returns The packument, or `null` when the package is unknown or the
   * registry is unreachable
   */
  private async fetchPackument(packageName: string): Promise<NpmRegistryPackument | null> {
    return this.packumentCache.get(packageName, async () => {
      const registry = getNpmRegistryUrl(packageName, this.config, this.projectPath)
      const url = `${registry}/${encodeURIComponent(packageName).replace('%40', '@')}`

      try {
        const response = await fetchWithTimeout(url, {
          headers: { 'User-Agent': 'buddy' },
          onRetry: ({ delayMs, reason }) =>
            this.logger.debug(`Retrying ${packageName} in ${Math.round(delayMs / 1000)}s (${reason})`),
        })

        if (!response.ok) {
          // A 404 is ordinary (private or renamed package); anything else is
          // worth surfacing because it silently degrades the scan.
          const log = response.status === 404 ? this.logger.debug : this.logger.warn
          log.call(this.logger, `No registry data for ${packageName}: HTTP ${response.status}`)
          return null
        }

        return await response.json() as NpmRegistryPackument
      }
      catch (error) {
        this.logger.warn(`Failed to fetch registry data for ${packageName}:`, error)
        return null
      }
    })
  }

  /**
   * Fetch and memoize a Composer package's Packagist record.
   *
   * @param packageName - Vendor-qualified package name, e.g. `laravel/framework`
   * @returns The Packagist response, or `null` when unavailable
   */
  private async fetchComposerPackage(packageName: string): Promise<PackagistResponse | null> {
    return this.composerCache.get(packageName, async () => {
      const registry = getComposerRegistryUrl(this.config)

      try {
        const response = await fetchWithTimeout(`${registry}/packages/${packageName}.json`, {
          headers: { 'User-Agent': 'buddy' },
        })

        if (!response.ok)
          return null

        return await response.json() as PackagistResponse
      }
      catch (error) {
        this.logger.warn(`Failed to get Composer metadata for ${packageName}:`, error)
        return null
      }
    })
  }

  /**
   * Check if a version should be respected (not updated)
   * This prevents updating "latest", "*", or other dynamic version indicators
   */
  public shouldRespectVersion(version: string): boolean {
    const respectLatest = this.config?.packages?.respectLatest ?? true

    if (!respectLatest) {
      return false
    }

    // Check for dynamic version indicators that should not be updated
    const dynamicIndicators = ['latest', '*', 'main', 'master', 'develop', 'dev']
    const cleanVersion = version.toLowerCase().trim()

    return dynamicIndicators.includes(cleanVersion)
  }

  /**
   * Get outdated packages using bun outdated command
   */
  async getOutdatedPackages(filter?: string): Promise<UpdateCandidate[]> {
    this.logger.info('Checking for outdated packages...')

    try {
      // Skip `bun outdated` when the project clearly uses a different JS lockfile
      // (npm/yarn/pnpm without bun.lock/bun.lockb) or is a non-JS repo (no package.json
      // alongside a Composer/Rust/Go/Python/Ruby manifest).
      const hasRootPackageJson = fs.existsSync(path.join(this.projectPath, 'package.json'))
      const hasBunLock = fs.existsSync(path.join(this.projectPath, 'bun.lock')) || fs.existsSync(path.join(this.projectPath, 'bun.lockb'))
      const hasOtherJsLock = fs.existsSync(path.join(this.projectPath, 'package-lock.json'))
        || fs.existsSync(path.join(this.projectPath, 'yarn.lock'))
        || fs.existsSync(path.join(this.projectPath, 'pnpm-lock.yaml'))
      const isNonJsRepo = !hasRootPackageJson && (
        fs.existsSync(path.join(this.projectPath, 'composer.json'))
        || fs.existsSync(path.join(this.projectPath, 'Cargo.toml'))
        || fs.existsSync(path.join(this.projectPath, 'go.mod'))
        || fs.existsSync(path.join(this.projectPath, 'pyproject.toml'))
        || fs.existsSync(path.join(this.projectPath, 'Gemfile'))
      )
      const shouldRunBunOutdated = !isNonJsRepo && (!hasOtherJsLock || hasBunLock)

      // Get updates from bun outdated (compares installed vs available)
      const bunResults = shouldRunBunOutdated ? await this.runBunOutdated(filter) : []

      // Get updates from workspace packages
      const workspaceResults = isNonJsRepo ? [] : await this.getWorkspaceOutdatedPackages(shouldRunBunOutdated)

      // Get updates from package.json comparison (package.json version vs latest available)
      const packageJsonResults = isNonJsRepo ? [] : await this.getPackageJsonOutdated(filter)

      // Merge results, prioritizing bun outdated for current version info
      const allResults = new Map<string, BunOutdatedResult>()

      // Add bun outdated results first
      for (const result of bunResults) {
        allResults.set(result.name, result)
      }

      // Add workspace results (these have priority over package.json fallback)
      for (const result of workspaceResults) {
        if (!allResults.has(result.name)) {
          allResults.set(result.name, result)
        }
      }

      // Add package.json results if not already present or if they show a different issue
      for (const result of packageJsonResults) {
        const existing = allResults.get(result.name)
        if (!existing) {
          // Package not in bun outdated, but package.json has old version
          allResults.set(result.name, result)
        }
      }

      // Metadata lookups are independent per package and dominate scan time on
      // large trees, so they run concurrently rather than one round-trip at a
      // time. Order is preserved by `mapWithConcurrency`.
      const candidates = [...allResults.values()].filter((result) => {
        if (filter && !matchesFilter(result.name, filter))
          return false
        if (this.shouldRespectVersion(result.current)) {
          this.logger.debug(`Skipping ${result.name} - version "${result.current}" should be respected`)
          return false
        }
        return true
      })

      const declarations = candidates.length > 0 ? await this.findPackageDeclarations() : new Map<string, PackageDeclaration[]>()
      const ignoredPaths = this.config?.packages?.ignorePaths?.map(pattern => new Glob(pattern)) ?? []
      const updatesByPackage = await mapWithConcurrency(
        candidates,
        async (result): Promise<UpdateCandidate[]> => {
          const locations = declarations.get(result.name) ?? [{ file: 'package.json', version: result.current, dependencyType: 'dependencies' as const }]
          const applicable = locations.flatMap((location) => {
            if (ignoredPaths.some(glob => glob.match(location.file)) || isLocationRange(location.version) || this.shouldRespectVersion(location.version))
              return []

            // A resolved version from Bun applies only to its own manifest.
            const matchesResult = result.file
              ? location.file === result.file
              : result.workspace
                ? location.workspace === result.workspace
                : location.file === 'package.json'
            let satisfiesDeclared = false
            if (matchesResult) {
              try {
                satisfiesDeclared = Bun.semver.satisfies(result.current, location.version)
              }
              catch {
                satisfiesDeclared = false
              }
            }
            const currentVersion = satisfiesDeclared
              ? result.current
              : this.cleanVersionRange(location.version)
            if (!currentVersion)
              return []

            try {
              if (Bun.semver.order(currentVersion, result.latest) >= 0)
                return []
            }
            catch {
              return []
            }

            return [{ location, currentVersion }]
          })
          if (applicable.length === 0)
            return []

          const metadata = await this.getPackageMetadata(result.name)
          return applicable.flatMap(({ location, currentVersion }) => {
            const [newest, ...older] = this.upgradesFor(location, currentVersion, result.latest, metadata)
            if (!newest)
              return []

            return [{
              file: location.file,
              currentVersion,
              dependencyType: location.dependencyType,
              name: result.name,
              newVersion: newest.version,
              updateType: newest.updateType,
              alternatives: () => older,
              metadata,
              releaseNotesUrl: this.getReleaseNotesUrl(result.name, metadata),
              changelogUrl: this.getChangelogUrl(result.name, metadata),
              homepage: metadata?.homepage,
            }]
          })
        },
        this.concurrency,
      )
      const updates = updatesByPackage.flat()

      // Also check for Composer packages if composer.json exists
      const composerJsonPath = path.join(this.projectPath, 'composer.json')

      if (fs.existsSync(composerJsonPath)) {
        try {
          const composerUpdates = await this.getComposerOutdatedPackages()
          updates.push(...composerUpdates)
        }
        catch (error) {
          this.logger.warn('Failed to check Composer packages:', error)
        }
      }

      this.logger.success(`Found ${updates.length} package updates`)
      return updates
    }
    catch (error) {
      this.logger.error('Failed to check for outdated packages:', error)
      throw new PackageRegistryError(
        `Failed to check for outdated packages: ${error instanceof Error ? error.message : 'Unknown error'}`,
      )
    }
  }

  /**
   * Versions a declaration could move to, newest first.
   *
   * @param location - Where the package is declared
   * @param currentVersion - Version it is on
   * @param latest - Newest version the registry offers
   * @param metadata - Registry record listing every published version
   */
  private upgradesFor(
    location: PackageDeclaration,
    currentVersion: string,
    latest: string,
    metadata?: PackageMetadata,
  ): VersionCandidate[] {
    const includePrerelease = this.config?.packages?.includePrerelease ?? false
    const deprecated = new Set(metadata?.deprecatedVersions ?? [])
    const isUpgrade = (version: string): boolean => {
      try {
        return Bun.semver.order(version, currentVersion) > 0 && Bun.semver.order(version, latest) < 0
      }
      catch {
        return false
      }
    }

    const older = (metadata?.versions ?? [])
      .filter(version => !deprecated.has(version)
        && (includePrerelease || !this.isPrerelease(version))
        && isUpgrade(version))
      .sort((a, b) => Bun.semver.order(b, a))

    // A version the declared range has no way to adopt, or already covers by
    // design, would be proposed again on every run and never change a file.
    const widen = location.dependencyType === 'peerDependencies'
    return [latest, ...older]
      .filter(version => rewriteNpmRange(location.version, version, { widen }) !== null)
      .map(version => ({ version, updateType: getUpdateType(currentVersion, version) }))
  }

  /**
   * Get updates for specific packages
   */
  async getUpdatesForPackages(packageNames: string[]): Promise<UpdateCandidate[]> {
    const filter = packageNames.join(' ')
    return this.getOutdatedPackages(filter)
  }

  /**
   * Get updates using glob patterns
   */
  async getUpdatesWithPattern(pattern: string): Promise<UpdateCandidate[]> {
    return this.getOutdatedPackages(pattern)
  }

  /**
   * Get package metadata from the registry.
   *
   * Reads from the memoized packument rather than spawning `bun info`, so a
   * scan that already resolved this package's latest version pays nothing for
   * its metadata.
   *
   * @param packageName - Package to describe
   * @returns Metadata, or `undefined` when the package cannot be resolved
   */
  async getPackageMetadata(packageName: string): Promise<PackageMetadata | undefined> {
    try {
      assertSafePkgArg(packageName, 'package name')
      const packument = await this.fetchPackument(packageName)
      if (!packument)
        return undefined

      const versions = Object.keys(packument.versions ?? {})
      const latestVersion = packument['dist-tags']?.latest ?? versions[versions.length - 1] ?? ''
      // Descriptive fields live on the latest version manifest; the packument
      // root carries stale copies for packages that stopped updating them.
      const manifest = packument.versions?.[latestVersion] ?? {}

      const repository = manifest.repository ?? packument.repository
      const license = manifest.license ?? packument.license
      const author = manifest.author ?? packument.author

      return {
        name: manifest.name ?? packument.name ?? packageName,
        description: manifest.description ?? packument.description,
        repository: typeof repository === 'string' ? repository : repository?.url,
        homepage: manifest.homepage ?? packument.homepage,
        license: typeof license === 'string' ? license : license?.type,
        author: typeof author === 'string' ? author : author?.name,
        keywords: manifest.keywords ?? packument.keywords,
        latestVersion,
        versions,
        deprecatedVersions: versions.filter(version => packument.versions?.[version]?.deprecated),
        weeklyDownloads: undefined, // Would need a separate downloads API call
        dependencies: manifest.dependencies,
        devDependencies: manifest.devDependencies,
        peerDependencies: manifest.peerDependencies,
      }
    }
    catch (error) {
      this.logger.warn(`Failed to get metadata for ${packageName}:`, error)
      return undefined
    }
  }

  /**
   * Check if a package exists in the registry.
   *
   * @param packageName - Package to look up
   * @returns Whether the registry has a record for it
   */
  async packageExists(packageName: string): Promise<boolean> {
    try {
      assertSafePkgArg(packageName, 'package name')
      return (await this.fetchPackument(packageName)) !== null
    }
    catch {
      return false
    }
  }

  /**
   * Get the latest publishable version of a package.
   *
   * @param packageName - Package to resolve
   * @returns Latest version honouring `packages.includePrerelease`, or `null`
   */
  async getLatestVersion(packageName: string): Promise<string | null> {
    try {
      return await this.getLatestVersionFromNpm(packageName)
    }
    catch {
      return null
    }
  }

  /**
   * Published versions eligible under the same release policy as updates.
   * Full metadata deliberately retains historical releases. Those must not
   * become dashboard update targets when `latest` moved to a lower version
   * line, or when prereleases are excluded by configuration.
   */
  async getReleaseVersions(packageName: string): Promise<string[]> {
    const latest = await this.getLatestVersion(packageName)
    if (!latest)
      return []

    const packument = await this.fetchPackument(packageName)
    const includePrerelease = this.config?.packages?.includePrerelease ?? false
    return Object.keys(packument?.versions ?? {}).filter((version) => {
      if (!includePrerelease && this.isPrerelease(version))
        return false
      try {
        return Bun.semver.order(version, latest) <= 0
      }
      catch {
        return false
      }
    })
  }

  /**
   * Get latest version from the npm registry, respecting prerelease settings.
   *
   * Prefers the `latest` dist-tag, which is what a bare `install` resolves to,
   * and only falls back to sorting the full version list when that tag is
   * missing or points at a prerelease the config excludes.
   */
  private async getLatestVersionFromNpm(packageName: string): Promise<string | null> {
    const packument = await this.fetchPackument(packageName)
    if (!packument)
      return null

    const versions = Object.keys(packument.versions ?? {})
    if (versions.length === 0)
      return null

    const includePrerelease = this.config?.packages?.includePrerelease ?? false

    const distTagLatest = packument['dist-tags']?.latest
    if (distTagLatest && (includePrerelease || !this.isPrerelease(distTagLatest)))
      return distTagLatest

    const candidates = includePrerelease
      ? versions
      : versions.filter(version => !this.isPrerelease(version))

    if (candidates.length === 0)
      return null

    const sorted = [...candidates].sort((a, b) => {
      try {
        return Bun.semver.order(b, a) // Descending
      }
      catch {
        return 0
      }
    })

    return sorted[0] || null
  }

  /**
   * Check if a version is a semver prerelease (anything with a `-prerelease` segment
   * before any `+build` metadata, e.g. `1.0.0-0`, `1.0.0-alpha.1`, `2.0.0-pre.1`).
   */
  private isPrerelease(version: string): boolean {
    return version.split('+')[0].includes('-')
  }

  /**
   * Run `bun outdated` and parse its results.
   *
   * Prefers `--json`, which is stable machine-readable output. The rendered
   * table is only parsed as a fallback for Bun versions that predate the flag:
   * that parser depends on box-drawing characters and column positions, so it
   * silently drops rows when names are truncated or the layout shifts.
   *
   * @param filter - Optional space-separated package specs to narrow the check
   * @returns Outdated packages reported by Bun
   * @throws {PackageRegistryError} When the command itself fails
   */
  private async runBunOutdated(filter?: string): Promise<BunOutdatedResult[]> {
    const filterArgs: string[] = []
    if (filter) {
      // Filter is a space-separated list of package specs from user config / CLI.
      // Validate each token so a value like `--cwd=/tmp` can't sneak in as an arg.
      for (const token of filter.split(/\s+/).filter(Boolean)) {
        assertSafePkgArg(token, 'package filter')
        filterArgs.push(token)
      }
    }

    try {
      const jsonOutput = await this.runCommand('bun', ['outdated', '--json', ...filterArgs])
      const parsed = this.parseBunOutdatedJson(jsonOutput)
      if (parsed)
        return parsed

      this.logger.debug('bun outdated --json produced unrecognized output, falling back to table parsing')
    }
    catch (error) {
      // An unknown flag means this Bun predates `--json`; anything else is a
      // real failure and is re-raised after the fallback attempt fails too.
      this.logger.debug('bun outdated --json unavailable, falling back to table parsing:', error)
    }

    try {
      const output = await this.runCommand('bun', ['outdated', ...filterArgs])
      return this.parseBunOutdatedOutput(output)
    }
    catch (error) {
      this.logger.error('Failed to run bun outdated:', error)
      const cause = error instanceof Error ? error.message : String(error)
      throw new PackageRegistryError(`bun outdated command failed: ${cause}`)
    }
  }

  /**
   * Parse the JSON form of `bun outdated`.
   *
   * Accepts both shapes Bun has emitted: a bare array of entries, and an
   * object keyed by package name. Returns `null` when the output is not JSON
   * at all, which is the signal to fall back to table parsing.
   *
   * @param output - Raw stdout from `bun outdated --json`
   * @returns Parsed entries, or `null` when the output is not usable JSON
   */
  private parseBunOutdatedJson(output: string): BunOutdatedResult[] | null {
    const trimmed = output.trim()
    if (!trimmed || (!trimmed.startsWith('[') && !trimmed.startsWith('{')))
      return null

    let data: unknown
    try {
      data = JSON.parse(trimmed)
    }
    catch {
      return null
    }

    const rows: Array<Record<string, unknown>> = Array.isArray(data)
      ? data as Array<Record<string, unknown>>
      : Object.entries(data as Record<string, unknown>).map(([name, value]) => ({
          name,
          ...(value && typeof value === 'object' ? value as Record<string, unknown> : {}),
        }))

    const results: BunOutdatedResult[] = []
    for (const row of rows) {
      const name = typeof row.name === 'string' ? row.name : undefined
      const current = asVersionString(row.current)
      const latest = asVersionString(row.latest)
      if (!name || !current || !latest)
        continue

      const result: BunOutdatedResult = {
        name,
        current,
        update: asVersionString(row.update) || latest,
        latest,
      }

      const workspace = typeof row.workspace === 'string' ? row.workspace : undefined
      if (workspace)
        result.workspace = workspace

      results.push(result)
    }

    return results
  }

  /**
   * Parse the rendered table form of `bun outdated`.
   *
   * Fallback only — see {@link runBunOutdated}.
   */
  private parseBunOutdatedOutput(output: string): BunOutdatedResult[] {
    const results: BunOutdatedResult[] = []

    // Remove ANSI color codes
    const ansiEscape = `${String.fromCharCode(27)}[`
    const cleanOutput = output.replace(new RegExp(`${ansiEscape}[0-9;]*m`, 'g'), '')
    const cleanLines = cleanOutput.split('\n').filter(line => line.trim())

    // Skip header lines and parse table format
    let dataStarted = false
    for (const line of cleanLines) {
      if (line.includes('Package') && line.includes('Current') && line.includes('Update')) {
        dataStarted = true
        continue
      }

      if (!dataStarted || !line.trim())
        continue

      // Skip lines that are just separators (both | and Unicode characters)
      if (line.match(/^[│├─┼┤└┴┘┌┬┐|\-\s]+$/))
        continue

      // Parse table format - handle both | and │ separators
      let parts: string[]
      if (line.includes('│')) {
        // Unicode box-drawing characters (terminal output)
        parts = line.split('│').map(part => part.trim())
      }
      else {
        // Regular pipe characters (programmatic output)
        parts = line.split('|').map(part => part.trim())
      }

      if (parts.length >= 4) {
        // For Unicode format, indices are 1,2,3,4 (first is empty)
        // For pipe format, indices are 1,2,3,4 (first is empty)
        // When using --filter, there's an additional Workspace column at index 5
        let name = parts[1]?.trim() || ''
        const current = parts[2]?.trim() || ''
        const update = parts[3]?.trim() || ''
        const latest = parts[4]?.trim() || ''
        const workspace = parts.length >= 6 ? parts[5]?.trim() : undefined

        // Clean package name - remove dependency type suffixes that bun outdated adds
        name = name.replace(/\s*\(dev\)$/, '').replace(/\s*\(peer\)$/, '').replace(/\s*\(optional\)$/, '')

        if (name && current && latest && name !== 'Package') {
          const result: BunOutdatedResult = {
            name,
            current,
            update,
            latest,
          }

          if (workspace && workspace !== 'Workspace') {
            result.workspace = workspace
          }

          results.push(result)
        }
      }
    }

    return results
  }

  /**
   * Check package.json versions against latest available versions
   */
  private async getPackageJsonOutdated(filter?: string): Promise<BunOutdatedResult[]> {
    try {
      const packageJsonPath = path.join(this.projectPath, 'package.json')

      if (!fs.existsSync(packageJsonPath)) {
        return []
      }

      let packageJson: Record<string, unknown>
      try {
        const raw = fs.readFileSync(packageJsonPath, 'utf-8')
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new PackageRegistryError(`package.json at ${packageJsonPath} is not a JSON object`)
        }
        packageJson = parsed as Record<string, unknown>
      }
      catch (parseError) {
        if (parseError instanceof PackageRegistryError)
          throw parseError
        const cause = parseError instanceof Error ? parseError.message : String(parseError)
        throw new PackageRegistryError(`Failed to parse ${packageJsonPath}: ${cause}`)
      }

      // Only spread fields that are actually plain objects — a string or array
      // here (malformed but valid JSON) would otherwise produce garbage keys
      // downstream that fail in confusing ways inside `bun info`.
      const depsOf = (field: string): Record<string, string> => {
        const value = packageJson[field]
        return value && typeof value === 'object' && !Array.isArray(value)
          ? value as Record<string, string>
          : {}
      }
      const allDeps: Record<string, string> = {
        ...depsOf('optionalDependencies'),
        ...depsOf('peerDependencies'),
        ...depsOf('devDependencies'),
        ...depsOf('dependencies'),
      }

      const packageNames = Object.keys(allDeps)
      const ignoredPackages = this.config?.packages?.ignore || []

      // Narrow to packages worth a network lookup before fanning out, so the
      // concurrency budget is spent only on real candidates. Resolving the
      // clean version here also carries it into the worker already narrowed to
      // a string.
      const candidates = (filter
        ? packageNames.filter(name => matchesFilter(name, filter))
        : packageNames
      ).flatMap((packageName) => {
        const declared = allDeps[packageName]
        if (!declared || ignoredPackages.includes(packageName))
          return []
        if (isLocationRange(declared) || this.shouldRespectVersion(declared))
          return []
        // A `workspace:` protocol version has no semver meaning to compare.
        const cleanVersion = this.cleanVersionRange(declared)
        return cleanVersion ? [{ packageName, cleanVersion }] : []
      })

      // One registry request per package, several in flight at once. Serially
      // this was the single slowest step of a scan on a large dependency tree.
      const resolved = await mapWithConcurrency(
        candidates,
        async ({ packageName, cleanVersion }): Promise<BunOutdatedResult | null> => {
          const latestVersion = await this.getLatestVersion(packageName)
          if (!latestVersion)
            return null

          try {
            if (Bun.semver.order(cleanVersion, latestVersion) >= 0)
              return null
          }
          catch {
            return null
          }

          return {
            name: packageName,
            current: cleanVersion,
            update: latestVersion,
            latest: latestVersion,
          }
        },
        this.concurrency,
      )

      return resolved.filter((result): result is BunOutdatedResult => result !== null)
    }
    catch (error) {
      this.logger.warn('Failed to check package.json versions:', error)
      return []
    }
  }

  /**
   * Clean version range to get the base version (remove ^, ~, etc.)
   */
  private cleanVersionRange(version: string): string | null {
    // Handle workspace: protocol - skip these as they're not meant for semver comparison
    if (version.startsWith('workspace:')) {
      return null
    }

    // Remove common range indicators (^, ~, >=, <=, >, <, =)
    return version.replace(/^[\^~>=<\s]+/, '').trim()
  }

  /**
   * Run a command and return its output
   */
  private async runCommand(command: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: this.projectPath,
        stdio: 'pipe',
      })

      let stdout = ''
      let stderr = ''

      child.stdout?.on('data', (data) => {
        stdout += data.toString()
      })

      child.stderr?.on('data', (data) => {
        stderr += data.toString()
      })

      child.on('close', (code) => {
        if (code === 0) {
          resolve(stdout)
        }
        else {
          reject(new Error(`Command failed with code ${code}: ${stderr}`))
        }
      })

      child.on('error', (error) => {
        reject(error)
      })
    })
  }

  /**
   * Generate release notes URL based on package metadata
   */
  private getReleaseNotesUrl(packageName: string, metadata?: PackageMetadata): string | undefined {
    if (!metadata?.repository)
      return undefined

    // Extract GitHub repo URL
    const repoMatch = metadata.repository.match(/github\.com[/:]([^/]+\/[^/]+)/)
    if (repoMatch) {
      const repoPath = repoMatch[1].replace('.git', '')
      return `https://github.com/${repoPath}/releases`
    }

    return undefined
  }

  /**
   * Generate changelog URL based on package metadata
   */
  private getChangelogUrl(packageName: string, metadata?: PackageMetadata): string | undefined {
    if (!metadata?.repository)
      return undefined

    // Extract GitHub repo URL
    const repoMatch = metadata.repository.match(/github\.com[/:]([^/]+\/[^/]+)/)
    if (repoMatch) {
      const repoPath = repoMatch[1].replace('.git', '')
      return `https://github.com/${repoPath}/blob/main/CHANGELOG.md`
    }

    return undefined
  }

  /**
   * Filter updates by workspace (for monorepos)
   */
  async getUpdatesForWorkspace(workspaceName: string): Promise<PackageUpdate[]> {
    try {
      assertSafePkgArg(workspaceName, 'workspace name')
      const args = ['outdated', '--filter', workspaceName]
      const output = await this.runCommand('bun', args)
      const bunResults = this.parseBunOutdatedOutput(output)

      const updates: PackageUpdate[] = []
      for (const result of bunResults) {
        const updateType = getUpdateType(result.current, result.latest)
        const metadata = await this.getPackageMetadata(result.name)

        updates.push({
          name: result.name,
          currentVersion: result.current,
          newVersion: result.latest,
          updateType,
          dependencyType: 'dependencies',
          file: `${workspaceName}/package.json`,
          metadata,
          releaseNotesUrl: this.getReleaseNotesUrl(result.name, metadata),
          changelogUrl: this.getChangelogUrl(result.name, metadata),
          homepage: metadata?.homepage,
        })
      }

      return updates
    }
    catch (error) {
      this.logger.warn(`Failed to get updates for workspace ${workspaceName}:`, error)
      return []
    }
  }

  /**
   * Search packages using npm registry API (doesn't require npm CLI)
   */
  async searchPackages(query: string, limit = 10): Promise<Array<{
    name: string
    version: string
    description?: string
    keywords?: string[]
  }>> {
    try {
      const encodedQuery = encodeURIComponent(query)
      const registry = getNpmRegistryUrl(undefined, this.config, this.projectPath)
      const url = `${registry}/-/v1/search?text=${encodedQuery}&size=${limit}`

      const response = await fetchWithTimeout(url, {
        headers: { 'User-Agent': 'buddy' },
      })

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`)
      }

      const data = await response.json() as NpmSearchResponse

      return data.objects?.map(obj => ({
        name: obj.package.name,
        version: obj.package.version,
        description: obj.package.description,
        keywords: obj.package.keywords,
      })) ?? []
    }
    catch (error) {
      this.logger.warn(`Failed to search packages via registry API:`, error)
      return []
    }
  }

  /**
   * Get outdated Composer packages
   */
  async getComposerOutdatedPackages(): Promise<PackageUpdate[]> {
    this.logger.info('Checking for outdated Composer packages...')
    const updates: PackageUpdate[] = []

    try {
      // First check if composer is available
      this.logger.info('🔍 Checking Composer availability...')
      try {
        const composerVersion = await this.runCommand('composer', ['--version'])
        this.logger.info('✅ Composer version:', composerVersion.split('\n')[0])
      }
      catch (error) {
        this.logger.info('❌ Composer not available:', error)
        this.logger.warn('Composer not found, skipping Composer package updates')
        return []
      }

      // First, let's log what composer.json contains
      const composerJsonPath = path.join(this.projectPath, 'composer.json')
      this.logger.info(`🔍 Reading composer.json from: ${composerJsonPath}`)

      if (!fs.existsSync(composerJsonPath)) {
        this.logger.info('❌ composer.json not found')
        return []
      }

      const composerJsonContent = fs.readFileSync(composerJsonPath, 'utf8')
      const composerJsonData = JSON.parse(composerJsonContent)

      this.logger.info('📦 composer.json require packages:', Object.keys(composerJsonData.require || {}))
      this.logger.info('📦 composer.json require-dev packages:', Object.keys(composerJsonData['require-dev'] || {}))

      // Run composer outdated to get available updates (including require-dev packages)
      this.logger.info('🔍 Running composer outdated (including dev dependencies)...')
      const composerOutput = await this.runCommand('composer', ['outdated', '--format=json'])
      this.logger.info('📊 Raw composer outdated output length:', composerOutput.length)

      let composerData: any
      try {
        composerData = JSON.parse(composerOutput)
        this.logger.info(`📋 Composer outdated found ${composerData.installed?.length || 0} packages`)
      }
      catch (parseError) {
        this.logger.info('❌ Failed to parse composer outdated JSON:', parseError)
        this.logger.info('Raw output:', composerOutput.substring(0, 500))
        return []
      }

      // Parse composer outdated output and find multiple update paths per package
      if (composerData.installed) {
        this.logger.info('🔄 Processing outdated packages...')
        for (const pkg of composerData.installed) {
          this.logger.info(`\n📦 Processing package: ${pkg.name}`)
          this.logger.info(`   Current version: ${pkg.version}`)
          this.logger.info(`   Latest version: ${pkg.latest}`)

          if (pkg.name && pkg.version && pkg.latest) {
            // Get the version constraint from composer.json
            const requireConstraint = composerJsonData.require?.[pkg.name]
            const requireDevConstraint = composerJsonData['require-dev']?.[pkg.name]
            const constraint = requireConstraint || requireDevConstraint

            this.logger.info(`   Constraint: ${constraint || 'NOT FOUND'}`)

            if (!constraint) {
              this.logger.info(`   ⚠️  Skipping ${pkg.name} - not found in composer.json`)
              continue // Skip packages not found in composer.json
            }

            // Skip ignored packages
            const ignoredPackages = this.config?.packages?.ignore || []
            if (ignoredPackages.includes(pkg.name)) {
              this.logger.info(`   ⚠️  Skipping ${pkg.name} - in ignore list`)
              continue
            }

            // Determine dependency type by checking composer.json
            let dependencyType: 'require' | 'require-dev' = 'require'
            if (composerJsonData['require-dev'] && composerJsonData['require-dev'][pkg.name]) {
              dependencyType = 'require-dev'
            }
            this.logger.info(`   Dependency type: ${dependencyType}`)

            // Get additional metadata for the package
            const metadata = await this.getComposerPackageMetadata(pkg.name)

            // Find multiple update paths: patch, minor, and major
            // Extract the base version from the constraint (e.g., "^3.0" -> "3.0.0")
            const constraintBaseVersion = this.extractConstraintBaseVersion(constraint)
            this.logger.info(`   Constraint base version: ${constraintBaseVersion}`)

            // Always use constraint base version for consistent detection across environments
            // This ensures we detect updates based on composer.json constraints, not installed versions
            if (!constraintBaseVersion) {
              this.logger.warn(`❌ Could not extract base version from constraint "${constraint}" for ${pkg.name}`)
              continue
            }

            const currentVersion = constraintBaseVersion
            const latestVersion = pkg.latest
            this.logger.info(`   Using current version: ${currentVersion} (from constraint)`)
            this.logger.info(`   Target latest version: ${latestVersion}`)

            // Get all available versions by querying composer show
            let availableVersions: string[] = []
            try {
              assertSafePkgArg(pkg.name, 'composer package name')
              this.logger.info(`   🔍 Getting available versions for ${pkg.name}...`)
              const showOutput = await this.runCommand('composer', ['show', pkg.name, '--available', '--format=json'])
              const showData = JSON.parse(showOutput)
              if (showData.versions) {
                availableVersions = showData.versions // This is already an array of version strings
                this.logger.info(`   📋 Found ${availableVersions.length} available versions`)
              }
            }
            catch (error) {
              this.logger.warn(`❌ Failed to get available versions for ${pkg.name}, using latest only:`, error)
              availableVersions = [latestVersion]
            }

            // Find the best constraint updates (e.g., ^3.0 -> ^3.9.0)
            this.logger.info(`   🎯 Finding best constraint updates...`)
            const updateCandidates = await this.findBestConstraintUpdates(constraint, availableVersions, currentVersion)
            this.logger.info(`   📊 Found ${updateCandidates.length} update candidates`)

            for (const candidate of updateCandidates) {
              const updateType = getUpdateType(currentVersion, candidate.version)
              this.logger.info(`   📈 Update candidate: ${currentVersion} → ${candidate.version} (${updateType})`)

              this.logger.info(`   ✅ Adding update: ${pkg.name} ${currentVersion} → ${candidate.version}`)
              updates.push({
                name: pkg.name,
                currentVersion,
                newVersion: candidate.version,
                updateType,
                dependencyType,
                file: 'composer.json',
                metadata,
                releaseNotesUrl: this.getComposerReleaseNotesUrl(pkg.name, metadata),
                changelogUrl: this.getComposerChangelogUrl(pkg.name, metadata),
                homepage: metadata?.homepage,
              })
            }
          }
        }
      }

      this.logger.info(`✅ Final result: Found ${updates.length} Composer package updates`)
      this.logger.success(`Found ${updates.length} Composer package updates`)
      return updates
    }
    catch (error) {
      this.logger.warn('Failed to check for outdated Composer packages:', error)
      return []
    }
  }

  /**
   * Parse a version string into major.minor.patch
   */
  private parseVersion(version: string): { major: number, minor: number, patch: number } | null {
    // Remove 'v' prefix and any pre-release identifiers
    const cleanVersion = version.replace(/^v/, '').split('-')[0].split('+')[0]
    const parts = cleanVersion.split('.').map(p => Number.parseInt(p, 10))

    if (parts.length < 2 || parts.some(p => Number.isNaN(p))) {
      return null
    }

    return {
      major: parts[0] || 0,
      minor: parts[1] || 0,
      patch: parts[2] || 0,
    }
  }

  /**
   * Compare two version strings
   * Returns: -1 if a < b, 0 if a === b, 1 if a > b
   */
  private compareVersions(a: string, b: string): number {
    const parseA = this.parseVersion(a)
    const parseB = this.parseVersion(b)

    if (!parseA || !parseB)
      return 0

    if (parseA.major !== parseB.major)
      return parseA.major - parseB.major
    if (parseA.minor !== parseB.minor)
      return parseA.minor - parseB.minor
    return parseA.patch - parseB.patch
  }

  /**
   * Get Composer package metadata from Packagist
   */
  async getComposerPackageMetadata(packageName: string): Promise<PackageMetadata | undefined> {
    try {
      const data = await this.fetchComposerPackage(packageName)
      const packageData = data?.package

      if (!packageData?.versions) {
        return undefined
      }

      // Get the latest version info
      const versions = Object.keys(packageData.versions)
      const latestVersion = versions.find(v => !v.includes('dev') && !v.includes('alpha') && !v.includes('beta')) ?? versions[0]
      const versionData: PackagistVersionEntry = (latestVersion ? packageData.versions[latestVersion] : undefined) ?? {}

      return {
        name: packageData.name ?? packageName,
        description: versionData.description,
        repository: versionData.source?.url ?? versionData.homepage,
        homepage: versionData.homepage,
        license: Array.isArray(versionData.license) ? versionData.license.join(', ') : versionData.license,
        author: versionData.authors?.[0]?.name,
        keywords: versionData.keywords,
        latestVersion,
        versions,
        weeklyDownloads: packageData.downloads?.monthly, // Packagist provides monthly, not weekly
        dependencies: versionData.require,
        devDependencies: versionData['require-dev'],
      }
    }
    catch (error) {
      this.logger.warn(`Failed to get Composer metadata for ${packageName}:`, error)
      return undefined
    }
  }

  /**
   * Check if a Composer package exists in Packagist
   */
  async composerPackageExists(packageName: string): Promise<boolean> {
    try {
      return (await this.fetchComposerPackage(packageName)) !== null
    }
    catch {
      return false
    }
  }

  /**
   * Get latest version of a Composer package from Packagist
   */
  async getComposerLatestVersion(packageName: string): Promise<string | null> {
    try {
      const data = await this.fetchComposerPackage(packageName)
      const packageData = data?.package

      if (!packageData?.versions) {
        return null
      }

      // Get stable versions only (exclude dev, alpha, beta, rc — case-insensitively)
      const versions = Object.keys(packageData.versions)
      const stableVersions = versions.filter(v => !/(?:dev|alpha|beta|rc)/i.test(v))

      if (stableVersions.length === 0) {
        return versions[0] || null
      }

      // Sort versions and get the latest stable (stripping leading `v` for semver ordering)
      const sortedVersions = stableVersions.sort((a, b) => {
        try {
          if (typeof Bun !== 'undefined' && Bun.semver) {
            return Bun.semver.order(a.replace(/^v/i, ''), b.replace(/^v/i, ''))
          }
          return a.localeCompare(b, undefined, { numeric: true })
        }
        catch {
          return this.compareVersions(a, b) || a.localeCompare(b, undefined, { numeric: true })
        }
      })

      return sortedVersions[sortedVersions.length - 1] || null
    }
    catch (error) {
      this.logger.warn(`Failed to get latest Composer version for ${packageName}:`, error)
      return null
    }
  }

  /**
   * Generate release notes URL for Composer packages
   */
  private getComposerReleaseNotesUrl(packageName: string, metadata?: PackageMetadata): string | undefined {
    if (!metadata?.repository) {
      return undefined
    }

    // Extract GitHub repo URL
    const repoMatch = metadata.repository.match(/github\.com[/:]([^/]+\/[^/]+)/)
    if (repoMatch) {
      const repoPath = repoMatch[1].replace('.git', '')
      return `https://github.com/${repoPath}/releases`
    }

    return undefined
  }

  /**
   * Generate changelog URL for Composer packages
   */
  private getComposerChangelogUrl(packageName: string, metadata?: PackageMetadata): string | undefined {
    if (!metadata?.repository) {
      return undefined
    }

    // Extract GitHub repo URL
    const repoMatch = metadata.repository.match(/github\.com[/:]([^/]+\/[^/]+)/)
    if (repoMatch) {
      const repoPath = repoMatch[1].replace('.git', '')
      return `https://github.com/${repoPath}/blob/main/CHANGELOG.md`
    }

    return undefined
  }

  /**
   * Extract the base version from a version constraint (e.g., "^3.0" -> "3.0.0")
   */
  private extractConstraintBaseVersion(constraint: string): string | null {
    const match = constraint.match(/^[\^~>=<]*([\d.]+)/)
    if (match) {
      return match[1]
    }
    return null
  }

  /**
   * Find the best constraint updates (e.g., ^3.0 -> ^3.9.0)
   */
  private async findBestConstraintUpdates(constraint: string, availableVersions: string[], currentVersion: string): Promise<{ version: string, type: 'patch' | 'minor' | 'major' }[]> {
    const { getUpdateType } = await import('../utils/helpers')
    const candidates: { version: string, type: 'patch' | 'minor' | 'major' }[] = []

    // Parse current version
    const currentParts = this.parseVersion(currentVersion)
    if (!currentParts) {
      return []
    }

    let bestPatch: string | null = null
    let bestMinor: string | null = null
    let bestMajor: string | null = null

    for (const version of availableVersions) {
      // Skip dev/alpha/beta/rc versions (case-insensitive)
      if (/(?:dev|alpha|beta|rc)/i.test(version)) {
        continue
      }

      const versionParts = this.parseVersion(version)
      if (!versionParts) {
        continue
      }

      // Skip versions that are not newer
      const comparison = this.compareVersions(version, currentVersion)
      if (comparison <= 0) {
        continue
      }

      const updateType = getUpdateType(currentVersion, version)

      // Find best update for each type
      if (updateType === 'patch' && versionParts.major === currentParts.major && versionParts.minor === currentParts.minor) {
        if (!bestPatch || this.compareVersions(version, bestPatch) > 0) {
          bestPatch = version
        }
      }
      else if (updateType === 'minor' && versionParts.major === currentParts.major) {
        if (!bestMinor || this.compareVersions(version, bestMinor) > 0) {
          bestMinor = version
        }
      }
      else if (updateType === 'major') {
        if (!bestMajor || this.compareVersions(version, bestMajor) > 0) {
          bestMajor = version
        }
      }
    }

    // Add the best candidates
    if (bestPatch) {
      candidates.push({ version: bestPatch, type: 'patch' })
    }
    if (bestMinor) {
      candidates.push({ version: bestMinor, type: 'minor' })
    }
    if (bestMajor) {
      candidates.push({ version: bestMajor, type: 'major' })
    }

    return candidates
  }

  /**
   * Get outdated packages from all workspace packages
   */
  private async getWorkspaceOutdatedPackages(useBunOutdated = true): Promise<BunOutdatedResult[]> {
    try {
      // Get both workspace names and direct package.json file scanning
      const workspaceNames = useBunOutdated ? await this.getWorkspaceNames() : []
      const packageJsonFiles = await this.findPackageJsonFiles()
      const allResults: BunOutdatedResult[] = []

      this.logger.info(`Found ${workspaceNames.length} workspace packages to check`)

      // Check by workspace name (if bun supports it)
      for (const workspaceName of workspaceNames) {
        try {
          const results = await this.runBunOutdatedForWorkspace(workspaceName)
          allResults.push(...results)
        }
        catch (error) {
          this.logger.warn(`Failed to check workspace ${workspaceName}:`, error)
        }
      }

      // Also directly check packages in each package.json for better coverage
      this.logger.info(`Checking ${packageJsonFiles.length} package.json files directly`)

      const ignoredPackages = new Set(this.config?.packages?.ignore ?? [])
      const ignoredPaths = this.config?.packages?.ignorePaths?.map(pattern => new Glob(pattern)) ?? []
      const seenNames = new Set(allResults.map(r => r.name))
      // The oldest declaration decides whether a package needs attention. Taking
      // the first one found hid every older declaration behind a current one.
      const oldestByName = new Map<string, { packageName: string, cleanVersion: string, filePath: string }>()

      for (const filePath of packageJsonFiles) {
        if (filePath === 'package.json')
          continue // Skip root, already checked
        if (ignoredPaths.some(glob => glob.match(filePath)))
          continue

        try {
          const fullPath = path.join(this.projectPath, filePath)
          const content = fs.readFileSync(fullPath, 'utf-8')
          const packageData = JSON.parse(content)

          const allDeps = {
            ...packageData.optionalDependencies,
            ...packageData.peerDependencies,
            ...packageData.devDependencies,
            ...packageData.dependencies,
          }

          for (const [packageName, currentVersion] of Object.entries(allDeps)) {
            if (typeof currentVersion !== 'string' || ignoredPackages.has(packageName))
              continue
            if (isLocationRange(currentVersion) || this.shouldRespectVersion(currentVersion))
              continue
            if (seenNames.has(packageName))
              continue

            const cleanVersion = this.cleanVersionRange(currentVersion)
            if (!cleanVersion)
              continue

            const oldest = oldestByName.get(packageName)
            if (!oldest || Bun.semver.order(cleanVersion, oldest.cleanVersion) < 0)
              oldestByName.set(packageName, { packageName, cleanVersion, filePath })
          }
        }
        catch (error) {
          this.logger.warn(`Failed to check packages in ${filePath}:`, error)
        }
      }

      const directResults = await mapWithConcurrency(
        [...oldestByName.values()],
        async ({ packageName, cleanVersion, filePath }): Promise<BunOutdatedResult | null> => {
          try {
            const latestVersion = await this.getLatestVersion(packageName)
            if (latestVersion && Bun.semver.order(cleanVersion, latestVersion) < 0) {
              return {
                name: packageName,
                current: cleanVersion,
                update: latestVersion,
                latest: latestVersion,
                file: filePath,
              }
            }
          }
          catch {
            // Continue if version check fails for this package
          }
          return null
        },
        this.concurrency,
      )

      allResults.push(...directResults.filter((r): r is BunOutdatedResult => r !== null))

      this.logger.info(`Found ${allResults.length} outdated packages across workspaces`)
      return allResults
    }
    catch (error) {
      this.logger.warn('Failed to check workspace packages:', error)
      return []
    }
  }

  /**
   * Get workspace package names from package.json files
   */
  private async getWorkspaceNames(): Promise<string[]> {
    const workspaceNames: string[] = []

    // Find all package.json files
    const packageJsonFiles = await this.findPackageJsonFiles()

    for (const filePath of packageJsonFiles) {
      try {
        const fullPath = path.join(this.projectPath, filePath)
        const content = fs.readFileSync(fullPath, 'utf-8')
        const packageData = JSON.parse(content)

        // Extract package name if it exists and is not the root package
        if (packageData.name && filePath !== 'package.json') {
          workspaceNames.push(packageData.name)
        }
      }
      catch (error) {
        this.logger.warn(`Failed to parse package.json ${filePath}:`, error)
      }
    }

    return workspaceNames
  }

  /**
   * Find all package.json files in the project
   */
  private async findPackageJsonFiles(): Promise<string[]> {
    const files: string[] = []

    const findFiles = async (dir: string, currentPath = ''): Promise<void> => {
      try {
        const entries = await fs.promises.readdir(dir)

        for (const entry of entries) {
          const fullPath = path.join(dir, entry)
          const relativePath = (currentPath ? `${currentPath}/${entry}` : entry).replace(/\\/g, '/')
          let stats: fs.Stats
          try {
            stats = await fs.promises.lstat(fullPath)
          }
          catch {
            // Skip broken symlinks or unreadable entries without aborting the directory
            continue
          }

          if (stats.isDirectory()) {
            // Skip node_modules, generated output trees, and Stacks runtime caches
            if (!this.shouldSkipDirectory(entry) && !shouldSkipRelativePackagePath(relativePath)) {
              await findFiles(fullPath, relativePath)
            }
          }
          else if (stats.isFile() && entry === 'package.json') {
            files.push(relativePath)
          }
        }
      }
      catch {
        // Ignore permission errors and continue
      }
    }

    await findFiles(this.projectPath)
    return files
  }

  /**
   * Check if a directory is safe to descend into during package discovery.
   */
  private shouldSkipDirectory(dirName: string): boolean {
    return shouldSkipPackageDirectory(dirName)
  }

  /**
   * Index dependency declarations in the project manifests using the same
   * section precedence as the package.json writer, preserving each entry's section.
   */
  private async findPackageDeclarations(): Promise<Map<string, PackageDeclaration[]>> {
    const declarations = new Map<string, PackageDeclaration[]>()
    const sections = [
      'optionalDependencies',
      'peerDependencies',
      'devDependencies',
      'dependencies',
    ] as const

    for (const file of await this.findPackageJsonFiles()) {
      try {
        const content = fs.readFileSync(path.join(this.projectPath, file), 'utf-8')
        const packageData = JSON.parse(content)
        const byName = new Map<string, { version: string, dependencyType: PackageDeclaration['dependencyType'] }>()

        for (const section of sections) {
          const block = packageData[section]
          if (!block || typeof block !== 'object' || Array.isArray(block))
            continue
          for (const [name, version] of Object.entries(block)) {
            if (typeof version === 'string')
              byName.set(name, { version, dependencyType: section })
          }
        }

        for (const [name, { version, dependencyType }] of byName) {
          const location: PackageDeclaration = { file, version, dependencyType, workspace: packageData.name }
          const locations = declarations.get(name)
          if (locations)
            locations.push(location)
          else
            declarations.set(name, [location])
        }
      }
      catch {
        // Continue searching if this file is malformed
        continue
      }
    }

    return declarations
  }

  /**
   * Get the publish date of a specific package version.
   *
   * Read from the memoized packument's `time` map, so enabling
   * `minimumReleaseAge` costs no additional requests for packages the scan has
   * already looked at.
   *
   * @param packageName - Package to inspect
   * @param version - Exact version (or range whose leading operator is stripped)
   * @returns Publish date, or `null` when the registry does not report one
   */
  async getPackageVersionReleaseDate(packageName: string, version: string): Promise<Date | null> {
    try {
      const cleanVersion = version.trim().replace(/^[\^~>=<\s]+/, '').replace(/^v/i, '')
      const packument = await this.fetchPackument(packageName)
      const published = packument?.time?.[version] ?? packument?.time?.[cleanVersion]
      if (!published)
        return null

      const date = new Date(published)
      return Number.isNaN(date.getTime()) ? null : date
    }
    catch (error) {
      this.logger.debug(`Failed to get release date for ${packageName}@${version}:`, error)
      return null
    }
  }

  /**
   * Get the publish date of a GitHub Action release.
   *
   * @param actionName - Action in `owner/repo` form
   * @param version - Release tag
   * @returns Publish date, or `null` when the tag has no release
   */
  async getGitHubActionReleaseDate(actionName: string, version: string): Promise<Date | null> {
    try {
      const [owner, repo] = actionName.split('/')
      if (!owner || !repo)
        return null

      const apiUrl = `${getGitHubApiUrl(this.config)}/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(version)}`
      const releaseData = await fetchJsonOrNull<{ published_at?: string }>(apiUrl, {
        headers: githubHeaders(this.config),
      })

      if (!releaseData?.published_at)
        return null

      const date = new Date(releaseData.published_at)
      return Number.isNaN(date.getTime()) ? null : date
    }
    catch (error) {
      this.logger.debug(`Failed to get GitHub Action release date for ${actionName}@${version}:`, error)
      return null
    }
  }

  /**
   * Get the publish date of a Composer package version.
   *
   * @param packageName - Vendor-qualified package name
   * @param version - Exact version whose publish date is wanted
   * @returns Publish date, or `null` when Packagist does not report one
   */
  async getComposerPackageReleaseDate(packageName: string, version: string): Promise<Date | null> {
    try {
      const packageData = await this.fetchComposerPackage(packageName)
      const published = packageData?.package?.versions?.[version]?.time
      if (!published)
        return null

      const date = new Date(published)
      return Number.isNaN(date.getTime()) ? null : date
    }
    catch (error) {
      this.logger.debug(`Failed to get Composer package release date for ${packageName}@${version}:`, error)
      return null
    }
  }

  /**
   * Get the release date for Docker images
   */
  async getDockerImageReleaseDate(imageName: string, version: string): Promise<Date | null> {
    try {
      // For Docker Hub images, we can use the Docker Hub API
      // This is more complex as it requires authentication for some images
      // For now, we'll be conservative and allow Docker image updates
      this.logger.debug(`Docker image release date checking not fully implemented for ${imageName}:${version}`)
      return null
    }
    catch (error) {
      this.logger.debug(`Failed to get Docker image release date for ${imageName}:${version}:`, error)
      return null
    }
  }

  /**
   * Check if a package version meets the minimum release age requirement
   */
  async meetsMinimumReleaseAge(
    packageName: string,
    version: string,
    dependencyType?: string,
    requiredMinutes?: number,
    publishedAt?: Date,
  ): Promise<boolean> {
    // A package rule can set its own hold, so the caller may already know what
    // this package's age requirement is; the global value is the fallback.
    const minimumReleaseAge = requiredMinutes ?? this.config?.packages?.minimumReleaseAge ?? 0
    const excludeList = this.config?.packages?.minimumReleaseAgeExclude ?? []

    // If no minimum age is set, allow all packages
    if (minimumReleaseAge === 0) {
      return true
    }

    // If package is in exclude list, allow it immediately
    if (excludeList.includes(packageName)) {
      this.logger.debug(`Package ${packageName} is excluded from minimum release age requirement`)
      return true
    }

    // Get the release date based on dependency type
    let releaseDate: Date | null = publishedAt ?? null

    switch (releaseDate ? 'known' : dependencyType) {
      case 'known':
        break
      case 'github-actions':
        releaseDate = await this.getGitHubActionReleaseDate(packageName, version)
        break
      case 'require':
      case 'require-dev':
        releaseDate = await this.getComposerPackageReleaseDate(packageName, version)
        break
      case 'docker-image':
        releaseDate = await this.getDockerImageReleaseDate(packageName, version)
        break
      case undefined:
      case 'dependencies':
      case 'devDependencies':
      case 'peerDependencies':
      case 'optionalDependencies':
      case 'catalog':
        // Only query npm for actual npm/catalog dependency types (never for python/rust/go/ruby/zig/engines)
        releaseDate = await this.getPackageVersionReleaseDate(packageName, version)
        break
      default:
        releaseDate = null
        break
    }

    if (!releaseDate) {
      // If we can't get the release date, be conservative and allow the update
      // This prevents blocking updates when registry data is unavailable
      this.logger.warn(`Could not determine release date for ${packageName}@${version} (${dependencyType || 'unknown type'}), allowing update`)
      return true
    }

    // Calculate age in minutes
    const now = new Date()
    const ageInMinutes = (now.getTime() - releaseDate.getTime()) / (1000 * 60)

    const meetsRequirement = ageInMinutes >= minimumReleaseAge

    if (!meetsRequirement) {
      this.logger.info(`Package ${packageName}@${version} (${dependencyType || 'unknown type'}) is too new (${Math.round(ageInMinutes)} minutes old, minimum: ${minimumReleaseAge} minutes)`)
    }

    return meetsRequirement
  }

  /**
   * Run bun outdated for a specific workspace
   */
  private async runBunOutdatedForWorkspace(workspaceName: string): Promise<BunOutdatedResult[]> {
    try {
      assertSafePkgArg(workspaceName, 'workspace name')
      const output = await this.runCommand('bun', ['outdated', '--filter', workspaceName])
      const results = this.parseBunOutdatedOutput(output)

      // Add workspace information to results
      return results.map(result => ({
        ...result,
        workspace: workspaceName,
      }))
    }
    catch (error) {
      this.logger.warn(`Failed to run bun outdated for workspace ${workspaceName}:`, error)
      return []
    }
  }
}
