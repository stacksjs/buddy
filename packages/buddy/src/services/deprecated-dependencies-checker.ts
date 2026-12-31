import type { BuddyConfig, Dependency, PackageFile } from '../types'
import type { Logger } from '../utils/logger'
import process from 'node:process'
import { mapWithConcurrency } from '../utils/concurrency'
import { isLocationRange } from '../utils/dependency-file-parser'
import { getComposerRegistryUrl, getNpmAuthHeaders, getNpmRegistryUrl } from '../utils/endpoints'
import { fetchWithTimeout } from '../utils/http'
import { getDefaultLogger } from '../utils/logger'

export interface DeprecatedDependency {
  /** Package name */
  name: string
  /** Current version being used */
  currentVersion: string
  /** Datasource (npm, bun, composer, etc.) */
  datasource: string
  /** File where dependency is defined */
  file: string
  /** Dependency type */
  type: string
  /** Whether a replacement PR is available */
  replacementAvailable: boolean
  /** Suggested replacement package (if available) */
  suggestedReplacement?: string
  /** Deprecation message from registry */
  deprecationMessage?: string
}

const NPM_FILE_TYPES = new Set([
  'package.json',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
])

export class DeprecatedDependenciesChecker {
  private readonly logger: Logger
  private readonly npmPackumentCache = new Map<string, Promise<any | null>>()
  private readonly composerCache = new Map<string, Promise<any | null>>()

  /**
   * @param logger - Logger to use; defaults to the process-wide default
   * @param config - Loaded configuration, for the registries it names
   * @param projectPath - Project whose `.npmrc` applies
   */
  constructor(
    logger?: Logger,
    private readonly config?: BuddyConfig,
    private readonly projectPath: string = process.cwd(),
  ) {
    this.logger = logger ?? getDefaultLogger()
  }

  /**
   * Check for deprecated dependencies across all package files
   */
  async checkDeprecatedDependencies(packageFiles: PackageFile[]): Promise<DeprecatedDependency[]> {
    const deprecated: DeprecatedDependency[] = []

    for (const file of packageFiles) {
      const fileDeprecated = await this.checkFileForDeprecatedDependencies(file)
      deprecated.push(...fileDeprecated)
    }

    return deprecated
  }

  /**
   * Check a single package file for deprecated dependencies
   */
  private async checkFileForDeprecatedDependencies(file: PackageFile): Promise<DeprecatedDependency[]> {
    const results = await mapWithConcurrency(
      file.dependencies,
      async (dependency): Promise<DeprecatedDependency | null> => {
        if (dependency.type === 'engines' || isLocationRange(dependency.currentVersion))
          return null

        const isDeprecated = await this.checkDependencyDeprecation(dependency, file.type)
        if (!isDeprecated.deprecated)
          return null

        return {
          name: dependency.name,
          currentVersion: dependency.currentVersion,
          datasource: this.getDatasourceFromFileType(file.type),
          file: file.path,
          type: dependency.type,
          replacementAvailable: false,
          deprecationMessage: isDeprecated.message,
          suggestedReplacement: isDeprecated.suggestedReplacement,
        }
      },
      8,
    )

    return results.filter((entry): entry is DeprecatedDependency => entry !== null)
  }

  /**
   * Check if a specific dependency is deprecated
   */
  private async checkDependencyDeprecation(dependency: Dependency, fileType: string): Promise<{ deprecated: boolean, message?: string, suggestedReplacement?: string }> {
    try {
      // Handle different package managers using exact lockfile matching so
      // non-npm lockfiles (`composer.lock`, `pantry.lock`, `Cargo.lock`) and
      // pkgx system manifests (`deps.yaml`) are never misrouted to npmjs.
      if (NPM_FILE_TYPES.has(fileType)) {
        return await this.checkNpmDeprecation(dependency)
      }
      else if (fileType === 'composer.json' || fileType === 'composer.lock') {
        return await this.checkComposerDeprecation(dependency)
      }
      else if (fileType === 'deps.yaml' || fileType === 'deps.yml' || fileType.includes('deps')) {
        // Skip pkgx-style domain tools (e.g. `python.org`, `gnu.org/gcc`) that
        // are not npm packages, while still checking Bun/npm packages in deps files.
        if (!dependency.name.startsWith('@') && /\.(?:org|com|net|dev|sh|io)(?:\/|$)/i.test(dependency.name))
          return { deprecated: false }
        return await this.checkNpmDeprecation(dependency)
      }

      return { deprecated: false }
    }
    catch (error) {
      this.logger.warn(`Failed to check deprecation for ${dependency.name}:`, error)
      return { deprecated: false }
    }
  }

  private fetchNpmPackument(name: string): Promise<any | null> {
    const registry = getNpmRegistryUrl(name, this.config, this.projectPath)
    const cacheKey = `${registry}/${name}`
    const cached = this.npmPackumentCache.get(cacheKey)
    if (cached)
      return cached

    const request = (async () => {
      try {
        const response = await fetchWithTimeout(
          `${registry}/${encodeURIComponent(name).replace('%40', '@')}`,
          {
            headers: {
              ...getNpmAuthHeaders(registry, this.projectPath),
              'User-Agent': 'buddy',
              'Accept': 'application/vnd.npm.install-v1+json, application/json',
            },
          },
        )
        if (!response.ok)
          return null
        return await response.json()
      }
      catch (error) {
        this.logger.warn(`Failed to check npm deprecation for ${name}:`, error)
        return null
      }
    })()

    this.npmPackumentCache.set(cacheKey, request)
    return request
  }

  /**
   * Check npm package deprecation
   */
  private async checkNpmDeprecation(dependency: Dependency): Promise<{ deprecated: boolean, message?: string, suggestedReplacement?: string }> {
    try {
      const data = await this.fetchNpmPackument(dependency.name)
      if (!data)
        return { deprecated: false }

      // Check if the package is deprecated
      if (data.deprecated) {
        const msg = typeof data.deprecated === 'string' ? data.deprecated : 'Package is deprecated'
        return {
          deprecated: true,
          message: msg,
          suggestedReplacement: this.extractSuggestedReplacement(msg),
        }
      }

      // Check if the specific version (or highest version satisfying the
      // declared range) is deprecated.
      const versionData = this.resolveNpmVersionData(data, dependency.currentVersion)
      if (versionData?.deprecated) {
        const msg = typeof versionData.deprecated === 'string' ? versionData.deprecated : 'Package version is deprecated'
        return {
          deprecated: true,
          message: msg,
          suggestedReplacement: this.extractSuggestedReplacement(msg),
        }
      }

      return { deprecated: false }
    }
    catch (error) {
      this.logger.warn(`Failed to check npm deprecation for ${dependency.name}:`, error)
      return { deprecated: false }
    }
  }

  private fetchComposerPackage(name: string): Promise<any | null> {
    const parts = name.split('/')
    if (parts.length !== 2 || !parts[0] || !parts[1])
      return Promise.resolve(null)

    const cacheKey = name.toLowerCase()
    const cached = this.composerCache.get(cacheKey)
    if (cached)
      return cached

    const request = (async () => {
      try {
        const response = await fetchWithTimeout(
          `${getComposerRegistryUrl(this.config)}/packages/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}.json`,
          { headers: { 'User-Agent': 'buddy' } },
        )
        if (!response.ok)
          return null
        return await response.json()
      }
      catch (error) {
        this.logger.warn(`Failed to check Composer deprecation for ${name}:`, error)
        return null
      }
    })()

    this.composerCache.set(cacheKey, request)
    return request
  }

  /**
   * Check Composer package deprecation
   */
  private async checkComposerDeprecation(dependency: Dependency): Promise<{ deprecated: boolean, message?: string, suggestedReplacement?: string }> {
    try {
      const data = await this.fetchComposerPackage(dependency.name)
      if (!data)
        return { deprecated: false }

      // Check if the package is abandoned (Composer's equivalent of deprecated)
      if (data.package?.abandoned) {
        const replacement = typeof data.package.abandoned === 'string' ? data.package.abandoned : null
        return {
          deprecated: true,
          message: `Package is abandoned${replacement ? `, use ${replacement} instead` : ''}`,
          suggestedReplacement: replacement || undefined,
        }
      }

      return { deprecated: false }
    }
    catch (error) {
      this.logger.warn(`Failed to check Composer deprecation for ${dependency.name}:`, error)
      return { deprecated: false }
    }
  }

  /**
   * Resolve version metadata from an npm registry document for an exact
   * version, dist-tag (`latest`, `next`), or valid semver range (`^1.2.3`, `~2.0.0`).
   */
  private resolveNpmVersionData(data: any, currentVersion: string): any {
    const versions = data?.versions
    if (!versions || typeof versions !== 'object')
      return undefined

    const trimmed = currentVersion.trim()
    if (Object.hasOwn(versions, trimmed))
      return versions[trimmed]

    const withoutV = trimmed.replace(/^v/i, '')
    if (Object.hasOwn(versions, withoutV))
      return versions[withoutV]

    // Handle dist-tags like `latest` or `next` before semver range matching
    // (Bun.semver.satisfies returns true for non-semver tags like `'latest'`).
    const distTags = data?.['dist-tags']
    if (distTags && typeof distTags === 'object' && Object.hasOwn(distTags, trimmed)) {
      const tagged = distTags[trimmed]
      if (typeof tagged === 'string' && Object.hasOwn(versions, tagged))
        return versions[tagged]
    }

    const comparatorToken = /^(?:(?:>=|<=|>|<|=|\^|~)?v?(?:\d+|x|X|\*)(?:\.(?:\d+|x|X|\*)(?:\.(?:\d+|x|X|\*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?)?|\*)$/
    const isValidRange = trimmed.length > 0 && trimmed.split('||').every((branch) => {
      const tokens = branch.trim().split(/\s+/).filter(Boolean)
      return tokens.length > 0 && tokens.every(token => token === '-' || comparatorToken.test(token))
    })

    if (isValidRange) {
      const strictSemver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
      const validVersions = Object.keys(versions).filter(v => strictSemver.test(v))
      const matching = validVersions.filter((v) => {
        try {
          return Bun.semver.satisfies(v, trimmed)
        }
        catch {
          return false
        }
      })
      if (matching.length > 0) {
        matching.sort((a, b) => {
          try {
            return Bun.semver.order(b, a)
          }
          catch {
            return b.localeCompare(a)
          }
        })
        return versions[matching[0]]
      }
    }

    const latestTag = distTags?.latest
    return typeof latestTag === 'string' && Object.hasOwn(versions, latestTag) ? versions[latestTag] : undefined
  }

  /**
   * Extract suggested replacement from deprecation message
   */
  private extractSuggestedReplacement(message: string): string | undefined {
    // Common patterns for replacement suggestions (allowing dots, underscores,
    // and optional quotes/backticks around package names).
    const pkg = '[\u0027\u0022`]?([a-z0-9@/_.-]+)[\u0027\u0022`]?'
    const patterns = [
      new RegExp(`use\\s+${pkg}\\s+instead`, 'i'),
      new RegExp(`replaced\\s+by\\s+${pkg}`, 'i'),
      new RegExp(`migrate\\s+to\\s+${pkg}`, 'i'),
      new RegExp(`switch\\s+to\\s+${pkg}`, 'i'),
    ]

    for (const pattern of patterns) {
      const match = message.match(pattern)
      if (match) {
        return match[1].replace(/[.,;:!?]+$/, '')
      }
    }

    return undefined
  }

  /**
   * Get datasource name from file type
   */
  private getDatasourceFromFileType(fileType: string): string {
    if (NPM_FILE_TYPES.has(fileType)) {
      return 'npm'
    }
    else if (fileType === 'composer.json' || fileType === 'composer.lock') {
      return 'composer'
    }
    else if (fileType === 'deps.yaml' || fileType === 'deps.yml' || fileType.includes('deps')) {
      return 'bun'
    }
    else if (fileType === 'github-actions') {
      return 'github-actions'
    }

    return 'unknown'
  }
}
