import type { Dependency, PackageFile } from '../types'
import type { Logger } from '../utils/logger'
import { getComposerRegistryUrl, getNpmRegistryUrl } from '../utils/endpoints'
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

  /**
   * @param logger - Logger to use; defaults to the process-wide default
   */
  constructor(logger?: Logger) {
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
    const deprecated: DeprecatedDependency[] = []

    for (const dependency of file.dependencies) {
      const isDeprecated = await this.checkDependencyDeprecation(dependency, file.type)

      if (isDeprecated.deprecated) {
        deprecated.push({
          name: dependency.name,
          currentVersion: dependency.currentVersion,
          datasource: this.getDatasourceFromFileType(file.type),
          file: file.path,
          type: dependency.type,
          replacementAvailable: false, // We'll enhance this later
          deprecationMessage: isDeprecated.message,
          suggestedReplacement: isDeprecated.suggestedReplacement,
        })
      }
    }

    return deprecated
  }

  /**
   * Check if a specific dependency is deprecated
   */
  private async checkDependencyDeprecation(dependency: Dependency, fileType: string): Promise<{ deprecated: boolean, message?: string, suggestedReplacement?: string }> {
    try {
      // Handle different package managers using exact lockfile matching so
      // non-npm lockfiles (`composer.lock`, `pantry.lock`, `Cargo.lock`) are
      // never misrouted to npmjs.
      if (NPM_FILE_TYPES.has(fileType)) {
        return await this.checkNpmDeprecation(dependency)
      }
      else if (fileType === 'composer.json' || fileType === 'composer.lock') {
        return await this.checkComposerDeprecation(dependency)
      }
      else if (fileType === 'deps.yaml' || fileType === 'deps.yml' || fileType.includes('deps')) {
        return await this.checkBunDeprecation(dependency)
      }

      return { deprecated: false }
    }
    catch (error) {
      this.logger.warn(`Failed to check deprecation for ${dependency.name}:`, error)
      return { deprecated: false }
    }
  }

  /**
   * Check npm package deprecation
   */
  private async checkNpmDeprecation(dependency: Dependency): Promise<{ deprecated: boolean, message?: string, suggestedReplacement?: string }> {
    try {
      const registry = getNpmRegistryUrl(dependency.name)
      const response = await fetchWithTimeout(
        `${registry}/${encodeURIComponent(dependency.name).replace('%40', '@')}`,
        { headers: { 'User-Agent': 'buddy' } },
      )

      if (!response.ok) {
        return { deprecated: false }
      }

      const data = await response.json() as any

      // Check if the package is deprecated
      if (data.deprecated) {
        return {
          deprecated: true,
          message: data.deprecated,
          suggestedReplacement: this.extractSuggestedReplacement(data.deprecated),
        }
      }

      // Check if the specific version (or highest version satisfying the
      // declared range) is deprecated.
      const versionData = this.resolveNpmVersionData(data, dependency.currentVersion)
      if (versionData?.deprecated) {
        return {
          deprecated: true,
          message: versionData.deprecated,
          suggestedReplacement: this.extractSuggestedReplacement(versionData.deprecated),
        }
      }

      return { deprecated: false }
    }
    catch (error) {
      this.logger.warn(`Failed to check npm deprecation for ${dependency.name}:`, error)
      return { deprecated: false }
    }
  }

  /**
   * Check Composer package deprecation
   */
  private async checkComposerDeprecation(dependency: Dependency): Promise<{ deprecated: boolean, message?: string, suggestedReplacement?: string }> {
    try {
      const response = await fetchWithTimeout(
        `${getComposerRegistryUrl()}/packages/${dependency.name}.json`,
        { headers: { 'User-Agent': 'buddy' } },
      )

      if (!response.ok) {
        return { deprecated: false }
      }

      const data = await response.json() as any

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
   * Check Bun package deprecation (using npm registry for now)
   */
  private async checkBunDeprecation(dependency: Dependency): Promise<{ deprecated: boolean, message?: string, suggestedReplacement?: string }> {
    // Bun uses npm registry, so we can reuse the npm check
    return await this.checkNpmDeprecation(dependency)
  }

  /**
   * Resolve version metadata from an npm registry document for an exact
   * version or a semver range (`^1.2.3`, `~2.0.0`, etc.).
   */
  private resolveNpmVersionData(data: any, currentVersion: string): any {
    const versions = data?.versions
    if (!versions || typeof versions !== 'object')
      return undefined

    const trimmed = currentVersion.trim()
    if (versions[trimmed])
      return versions[trimmed]

    const withoutV = trimmed.replace(/^v/i, '')
    if (versions[withoutV])
      return versions[withoutV]

    const validVersions = Object.keys(versions).filter(v => /^\d+\.\d+\.\d+/.test(v))
    const matching = validVersions.filter((v) => {
      try {
        return Bun.semver.satisfies(v, trimmed)
      }
      catch {
        return false
      }
    })
    if (matching.length > 0) {
      matching.sort((a, b) => Bun.semver.order(b, a))
      return versions[matching[0]]
    }

    const latestTag = data?.['dist-tags']?.latest
    return typeof latestTag === 'string' ? versions[latestTag] : undefined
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
