import type { BuddyConfig, PackageUpdate } from '../types'
import type { Logger } from '../utils/logger'
import process from 'node:process'
import { compareNumeric } from '../ecosystems/shared'
import { OciClient, parseImageRef } from '../registry/oci-client'
import { PackageFactsService } from '../registry/package-facts'
import { DEFAULT_GITHUB_SERVER_URL, getComposerRegistryUrl, getNpmAuthHeaders, getNpmRegistryUrl } from '../utils/endpoints'
import { readGitHub } from '../utils/github-read'
import { fetchWithTimeout } from '../utils/http'
import { getDefaultLogger } from '../utils/logger'
import { toOsvEcosystem } from './security-advisories'

// Shapes for third-party API responses this service consumes. Narrow and
// defensive — fields we don't touch aren't declared.
interface NpmPackument {
  'dist-tags'?: { latest?: string }
  'description'?: string
  'homepage'?: string
  'repository'?: { type?: string, url?: string } | string
  'license'?: string
  'author'?: unknown
  'keywords'?: string[]
  'time'?: Record<string, string>
  'maintainers'?: unknown[]
}

interface NpmDownloadsResponse {
  downloads?: number
}

interface GitHubReleaseAsset {
  name: string
  browser_download_url: string
  size: number
  content_type: string
}

interface GitHubReleaseResponse {
  tag_name: string
  name?: string
  body?: string
  html_url: string
  published_at: string
  prerelease: boolean
  author?: { login?: string }
  assets?: GitHubReleaseAsset[]
}

interface PackagistServiceVersion {
  description?: string
  homepage?: string
  license?: string[] | string
  keywords?: string[]
  authors?: unknown[]
  source?: { url?: string }
  time?: string
}

interface PackagistServiceResponse {
  package?: {
    name?: string
    versions?: Record<string, PackagistServiceVersion>
  }
}

export interface ReleaseNote {
  version: string
  date: string
  title: string
  body: string
  htmlUrl: string
  compareUrl?: string
  author?: string
  isPrerelease: boolean
  assets?: ReleaseAsset[]
}

export interface ReleaseAsset {
  name: string
  downloadUrl: string
  size: number
  contentType: string
}

export interface PackageInfo {
  name: string
  description?: string
  homepage?: string
  repository?: {
    type: string
    url: string
    directory?: string
  }
  license?: string
  author?: string | { name: string, email?: string, url?: string }
  keywords?: string[]
  weeklyDownloads?: number
  lastPublish?: string
  maintainers?: Array<{ name: string, email?: string }>
}

interface GitHubRepository {
  owner: string
  repo: string
}

const RELEASES_PER_PAGE = 100

/**
 * `v1.2.3`, `name@1.2.3`, `name-v1.2.3` or `name/v1.2.3`: what is released, and
 * its version. A version is read as one first, so `v1.0.0-2` is not release 2 of
 * something called `v1.0.0`. Python and Ruby write `1.0.0rc1` and `1.0.0.rc1`.
 */
const RELEASE_TAG = /^(?:(.+?)[@/_-])??(v?\d+(?:\.\d+)*(?:\.?(?:a|b|rc|alpha|beta|pre|preview|dev|post)\.?\d*)*(?:-[0-9A-Z.-]+)?(?:\+[0-9A-Z.-]+)?)$/i

/** Prefixes that say a tag is a release and not of what. */
const GENERIC_TAG_PREFIXES = new Set(['release', 'releases', 'rel', 'version', 'ver', 'v'])

/**
 * The releases that belong to one package.
 *
 * A monorepo publishes all of its packages from one list. Where any tag names
 * the package, the others are about something else.
 */
function releasesOf<T>(
  releases: T[],
  packageName: string,
  repo: string,
  tagOf: (release: T) => string,
): Array<{ version: string, release: T }> {
  const names = new Set([packageName, packageName.split('/').at(-1)!].map(name => name.toLowerCase()))
  const parsed = releases.flatMap((release) => {
    const match = RELEASE_TAG.exec(tagOf(release))
    return match ? [{ name: match[1]?.toLowerCase(), version: match[2]!, release }] : []
  })
  const named = parsed.filter(({ name }) => name !== undefined && names.has(name))
  const own = named.length > 0
    ? named
    : parsed.filter(({ name }) => name === undefined || GENERIC_TAG_PREFIXES.has(name) || name === repo.toLowerCase())
  return own.map(({ version, release }) => ({ version, release }))
}

function toReleaseNote({ version, release }: { version: string, release: GitHubReleaseResponse }): ReleaseNote {
  return {
    version,
    date: release.published_at,
    title: release.name ?? release.tag_name,
    body: release.body ?? '',
    htmlUrl: release.html_url,
    ...(release.author?.login ? { author: release.author.login } : {}),
    isPrerelease: release.prerelease,
    assets: release.assets?.map(asset => ({
      name: asset.name,
      downloadUrl: asset.browser_download_url,
      size: asset.size,
      contentType: asset.content_type,
    })) ?? [],
  }
}

export class ReleaseNotesFetcher {
  private readonly userAgent = 'Buddy/1.0.0 (https://github.com/stacksjs/buddy)'
  private readonly logger: Logger
  private readonly images: OciClient
  private readonly facts: PackageFactsService

  /**
   * @param logger - Logger to use; defaults to the process-wide default
   */
  constructor(
    logger?: Logger,
    private readonly config?: BuddyConfig,
    private readonly projectPath: string = process.cwd(),
  ) {
    this.logger = logger ?? getDefaultLogger()
    this.images = new OciClient({ registries: config?.registries?.docker, logger: this.logger })
    this.facts = new PackageFactsService(config, projectPath)
  }

  /**
   * Fetch comprehensive package information including release notes
   */
  async fetchPackageInfo(packageName: string, currentVersion: string, newVersion: string): Promise<{
    packageInfo: PackageInfo
    releaseNotes: ReleaseNote[]
    compareUrl?: string
  }> {
    // Return mock data in test mode to avoid network calls
    if (process.env.APP_ENV === 'test') {
      // Special handling for known packages in tests
      const knownPackages: Record<string, { owner: string, repo: string }> = {
        stripe: { owner: 'stripe', repo: 'stripe-node' },
        typescript: { owner: 'microsoft', repo: 'TypeScript' },
        react: { owner: 'facebook', repo: 'react' },
      }

      const repoInfo = knownPackages[packageName] || { owner: 'example', repo: packageName }

      return {
        packageInfo: {
          name: packageName,
          description: `Package ${packageName} description`,
          repository: { type: 'git', url: `https://github.com/${repoInfo.owner}/${repoInfo.repo}` },
        },
        releaseNotes: [],
        compareUrl: this.generateCompareUrl(repoInfo.owner, repoInfo.repo, currentVersion, newVersion),
      }
    }

    try {
      // Fetch basic package info from npm registry
      const packageInfo = await this.fetchNpmPackageInfo(packageName)

      return {
        packageInfo,
        ...await this.fetchReleases(packageInfo.repository?.url, packageName, currentVersion, newVersion),
      }
    }
    catch (error) {
      this.logger.error(`❌ Failed to fetch package info for ${packageName}:`, error)
      // Return minimal info that will still generate useful content
      return {
        packageInfo: {
          name: packageName,
          description: `Package ${packageName} - see npm for details`,
          repository: { type: 'git', url: `https://github.com/search?q=${encodeURIComponent(packageName)}&type=repositories` },
        },
        releaseNotes: [],
      }
    }
  }

  /**
   * Fetch what a repository says about the versions between two others.
   *
   * @param repositoryUrl - Where the package is developed; only github.com is read
   * @param packageName - Picks its releases out of a repository with several packages
   * @param currentVersion - Version in use
   * @param newVersion - Version to move to
   */
  async fetchReleases(
    repositoryUrl: string | undefined,
    packageName: string,
    currentVersion: string,
    newVersion: string,
  ): Promise<{ releaseNotes: ReleaseNote[], compareUrl?: string }> {
    const repository = repositoryUrl && process.env.APP_ENV !== 'test' ? this.parseGitHubUrl(repositoryUrl) : null
    if (!repository)
      return { releaseNotes: [] }

    const published = await this.fetchReleasePage(repository, 1)
    const releaseNotes = releasesOf(published, packageName, repository.repo, release => release.tag_name)
      .filter(({ version }) => this.isVersionBetween(version, currentVersion, newVersion))
      .map(toReleaseNote)
    const compareUrl = await this.findCompareUrl(repository, packageName, currentVersion, newVersion, published.map(release => release.tag_name))
    return { releaseNotes, ...(compareUrl ? { compareUrl } : {}) }
  }

  /**
   * Find the repository of a package outside npm and Composer.
   *
   * @param update - The update, whose version is looked up
   * @returns Its address, or undefined when nobody lists one
   */
  async findRepository(update: PackageUpdate): Promise<string | undefined> {
    if (process.env.APP_ENV === 'test')
      return undefined

    try {
      if (update.dependencyType === 'docker-image')
        return await this.images.sourceOf({ ...parseImageRef(update.name.replace(/\s*\(.*\)$/, '')), tag: update.newVersion }) ?? undefined
      const ecosystem = toOsvEcosystem(update.dependencyType)
      if (!ecosystem)
        return undefined
      const version = update.newVersion.replace(/^[^\dv]+/, '')
      return (await this.facts.lookup({ name: update.name, version, ecosystem }))?.sourceRepository
    }
    catch (error) {
      this.logger.debug(`Could not find the repository of ${update.name}: ${error}`)
      return undefined
    }
  }

  /**
   * Fetch package information from npm registry
   */
  private async fetchNpmPackageInfo(packageName: string): Promise<PackageInfo> {
    try {
      const registry = getNpmRegistryUrl(packageName, this.config, this.projectPath)
      const response = await fetchWithTimeout(`${registry}/${encodeURIComponent(packageName).replace('%40', '@')}`, {
        headers: { ...getNpmAuthHeaders(registry, this.projectPath), 'User-Agent': this.userAgent },
      })

      if (!response.ok) {
        throw new Error(`NPM registry responded with ${response.status}`)
      }

      const data = await response.json() as NpmPackument
      const latest = data['dist-tags']?.latest

      // Fetch weekly downloads
      let weeklyDownloads: number | undefined
      try {
        const downloadsResponse = await fetchWithTimeout(
          `https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(packageName)}`,
          { headers: { 'User-Agent': this.userAgent } },
        )
        if (downloadsResponse.ok) {
          const downloadsData = await downloadsResponse.json() as NpmDownloadsResponse
          weeklyDownloads = downloadsData.downloads
        }
      }
      catch {
        // Ignore download fetch errors
      }

      // Normalize the polymorphic npm fields into the PackageInfo shape.
      // npm registry returns `repository` as either a string or an object;
      // `author` as either a string or an object; `maintainers` as objects
      // with at least { name, email? }.
      const repository: PackageInfo['repository'] = typeof data.repository === 'string'
        ? { type: 'git', url: data.repository }
        : data.repository?.url
          ? { type: data.repository.type ?? 'git', url: data.repository.url }
          : undefined

      const rawAuthor = data.author
      const author: PackageInfo['author']
        = typeof rawAuthor === 'string'
          ? rawAuthor
          : rawAuthor && typeof rawAuthor === 'object' && 'name' in rawAuthor && typeof (rawAuthor as any).name === 'string'
            ? rawAuthor as { name: string, email?: string, url?: string }
            : undefined

      const maintainers: PackageInfo['maintainers'] = Array.isArray(data.maintainers)
        ? data.maintainers
          .filter((m): m is { name: string, email?: string } =>
            !!m && typeof m === 'object' && 'name' in m && typeof (m as any).name === 'string',
          )
        : undefined

      return {
        name: packageName,
        description: data.description,
        homepage: data.homepage,
        repository,
        license: data.license,
        author,
        keywords: data.keywords,
        weeklyDownloads,
        lastPublish: latest ? data.time?.[latest] : undefined,
        maintainers,
      }
    }
    catch (error) {
      this.logger.warn(`⚠️ Failed to fetch npm info for ${packageName}:`, error)
      return {
        name: packageName,
        description: `NPM package ${packageName}`,
        homepage: `https://www.npmjs.com/package/${encodeURIComponent(packageName)}`,
      }
    }
  }

  /**
   * Fetch every release describing a version span.
   *
   * `fetchPackageInfo` reads one page of the newest releases, which is right
   * for a patch bump and wrong for a major one: a 5.x → 7.x upgrade needs the
   * 6.0.0 and 7.0.0 notes, and an active project can easily push those past
   * the first fifty tags. This pages back until it passes the current version
   * or hits the page cap, so the analysis sees the releases that actually
   * describe the breaking changes.
   *
   * @param packageName - npm package name
   * @param currentVersion - Version currently installed
   * @param newVersion - Version being upgraded to
   * @param maxPages - Pages of 100 to walk before giving up (default: 5)
   * @returns Releases in the span, newest first; empty when none are reachable
   * @example
   * ```ts
   * const releases = await fetcher.fetchSpanReleases('react', '17.0.2', '19.0.0')
   * const span = collectSpanNotes(releases, '17.0.2', '19.0.0')
   * ```
   */
  async fetchSpanReleases(
    packageName: string,
    currentVersion: string,
    newVersion: string,
    maxPages = 5,
  ): Promise<ReleaseNote[]> {
    const packageInfo = await this.fetchNpmPackageInfo(packageName).catch(() => null)
    const repoInfo = packageInfo?.repository?.url ? this.parseGitHubUrl(packageInfo.repository.url) : null
    if (!repoInfo) {
      this.logger.debug(`No GitHub repository for ${packageName}; no span notes available`)
      return []
    }

    const collected: GitHubReleaseResponse[] = []

    for (let page = 1; page <= maxPages; page++) {
      const releases = await this.fetchReleasePage(repoInfo, page)
      collected.push(...releases)

      // Releases come back newest-first, though an LTS backport can appear on
      // an earlier page. Only stop early when every release of this package on
      // the page is at or below the installed version.
      const versions = releasesOf(releases, packageName, repoInfo.repo, release => release.tag_name)
        .map(({ version }) => this.getComparableVersion(version))
        .filter(version => version !== null)
      const floor = this.getComparableVersion(currentVersion)
      if (releases.length < RELEASES_PER_PAGE || (floor !== null && versions.length > 0 && versions.every(version => compareNumeric(version, floor) <= 0)))
        break
    }

    return releasesOf(collected, packageName, repoInfo.repo, release => release.tag_name)
      .filter(({ version }) => this.isVersionBetween(version, currentVersion, newVersion))
      .map(toReleaseNote)
  }

  /** One page of a repository's releases, newest first; empty when it cannot be read. */
  private async fetchReleasePage({ owner, repo }: GitHubRepository, page: number): Promise<GitHubReleaseResponse[]> {
    const releases = await this.readPublicGitHub<GitHubReleaseResponse[]>(`/repos/${owner}/${repo}/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`)
    return Array.isArray(releases) ? releases : []
  }

  private async readPublicGitHub<T>(path: string): Promise<T | null> {
    try {
      const response = await readGitHub(path, { config: this.config, isPublic: true })
      return response.ok ? await response.json() as T : null
    }
    catch (error) {
      this.logger.debug(`Could not read ${path} from GitHub: ${error}`)
      return null
    }
  }

  /**
   * Parse GitHub repository URL
   */
  private parseGitHubUrl(repositoryUrl: string): GitHubRepository | null {
    try {
      // Handle different URL formats, including npm `github:owner/repo` shorthand.
      const cleanUrl = repositoryUrl
        .trim()
        .replace(/^git\+/, '')
        .replace(/^github:/, 'https://github.com/')
        .replace(/^git:\/\//, 'https://')
        .replace(/^ssh:\/\/git@/, 'https://')
        .replace(/^git@github\.com:/, 'https://github.com/')

      const url = new URL(cleanUrl)

      if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') {
        return null
      }

      const pathParts = url.pathname.split('/').filter(Boolean)
      if (pathParts.length >= 2) {
        const owner = pathParts[0]
        const repo = pathParts[1].replace(/\.git$/, '')
        const validSegment = /^[A-Z0-9._-]+$/i
        if (!validSegment.test(owner) || !validSegment.test(repo))
          return null
        if (owner === '.' || owner === '..' || repo === '.' || repo === '..')
          return null
        return { owner, repo }
      }

      return null
    }
    catch {
      return null
    }
  }

  /**
   * Link to the changes between two versions, using tags that exist.
   *
   * @returns The link, or undefined when either version has no tag
   */
  private async findCompareUrl(
    { owner, repo }: GitHubRepository,
    packageName: string,
    fromVersion: string,
    toVersion: string,
    releaseTags: string[],
  ): Promise<string | undefined> {
    const from = this.getComparableVersion(fromVersion)
    const to = this.getComparableVersion(toVersion)
    if (!from || !to)
      return undefined

    const tagFor = (tags: string[], version: string): string | undefined =>
      releasesOf(tags, packageName, repo, tag => tag).find(entry => this.getComparableVersion(entry.version) === version)?.release
    let fromTag = tagFor(releaseTags, from)
    let toTag = tagFor(releaseTags, to)

    if (!toTag || !fromTag) {
      // Many projects tag without publishing a release. The tags around a
      // version are found by the form of the one that is known.
      const listed = await this.readPublicGitHub<Array<{ name: string }>>(`/repos/${owner}/${repo}/tags?per_page=${RELEASES_PER_PAGE}`)
      const tags = Array.isArray(listed) ? listed.map(tag => tag.name) : []
      toTag ??= tagFor(tags, to)
      fromTag ??= tagFor(tags, from)
    }
    if (!fromTag && toTag?.endsWith(to)) {
      const expected = `${toTag.slice(0, -to.length)}${from}`
      const ref = await this.readPublicGitHub<{ ref?: string }>(`/repos/${owner}/${repo}/git/ref/tags/${expected.split('/').map(encodeURIComponent).join('/')}`)
      fromTag = ref?.ref ? expected : undefined
    }

    return fromTag && toTag
      ? `${DEFAULT_GITHUB_SERVER_URL}/${owner}/${repo}/compare/${encodeURIComponent(fromTag)}...${encodeURIComponent(toTag)}`
      : undefined
  }

  /**
   * Generate compare URL between versions
   */
  private generateCompareUrl(owner: string, repo: string, fromVersion: string, toVersion: string): string | undefined {
    const cleanFrom = this.getComparableVersion(fromVersion)
    const cleanTo = this.getComparableVersion(toVersion)
    if (!cleanFrom || !cleanTo)
      return undefined

    return `https://github.com/${owner}/${repo}/compare/${encodeURIComponent(`v${cleanFrom}`)}...${encodeURIComponent(`v${cleanTo}`)}`
  }

  /**
   * Check if version is between current and new version
   */
  private isVersionBetween(version: string, current: string, target: string): boolean {
    const cleanVersion = this.getComparableVersion(version)
    const cleanCurrent = this.getComparableVersion(current)
    const cleanTarget = this.getComparableVersion(target)
    if (!cleanVersion || !cleanCurrent || !cleanTarget)
      return false

    return compareNumeric(cleanVersion, cleanCurrent) > 0 && compareNumeric(cleanVersion, cleanTarget) <= 0
  }

  /**
   * Derive a concrete lower-bound version for compare links and ordering.
   * For OR ranges, use the highest alternative's lower bound.
   */
  private getComparableVersion(version: string): string | null {
    const candidates = version.split('||').flatMap((alternative) => {
      const trimmed = alternative.trim()
      if (trimmed.startsWith('<'))
        return []

      const match = trimmed.match(/^(?:~>|[~=]=|[~^]|>=?|=)?\s*v?(\d+(?:\.\d+)*)(?:-([0-9A-Z.-]+)|\.?((?:a|b|rc|alpha|beta|pre|preview|dev)\.?\d*))?/i)
      if (!match)
        return []

      const prerelease = match[2] ?? match[3]?.replace(/(?<=[a-z])\.?(?=\d)/i, '.')
      const parts = match[1]!.split('.')
      while (parts.length < 3)
        parts.push('0')

      return [`${parts.join('.')}${prerelease ? `-${prerelease}` : ''}`]
    })

    if (candidates.length === 0)
      return null

    return candidates.reduce((highest, candidate) => compareNumeric(candidate, highest) > 0 ? candidate : highest)
  }

  /**
   * Generate confidence badges and metrics
   */
  generatePackageBadges(packageInfo: PackageInfo, currentVersion: string, newVersion: string): {
    age: string
    adoption: string
    passing: string
    confidence: string
  } {
    const packageName = encodeURIComponent(packageInfo.name)

    // Normalize versions: remove v prefix and ensure proper semver format
    const normalizedCurrent = this.normalizeVersionForBadges(currentVersion)
    const normalizedNew = this.normalizeVersionForBadges(newVersion)

    const encodedCurrent = encodeURIComponent(normalizedCurrent)
    const encodedNew = encodeURIComponent(normalizedNew)

    return {
      age: `[![age](https://developer.mend.io/api/mc/badges/age/npm/${packageName}/${encodedNew}?slim=true)](https://docs.renovatebot.com/merge-confidence/)`,
      adoption: `[![adoption](https://developer.mend.io/api/mc/badges/adoption/npm/${packageName}/${encodedNew}?slim=true)](https://docs.renovatebot.com/merge-confidence/)`,
      passing: `[![passing](https://developer.mend.io/api/mc/badges/compatibility/npm/${packageName}/${encodedCurrent}/${encodedNew}?slim=true)](https://docs.renovatebot.com/merge-confidence/)`,
      confidence: `[![confidence](https://developer.mend.io/api/mc/badges/confidence/npm/${packageName}/${encodedCurrent}/${encodedNew}?slim=true)](https://docs.renovatebot.com/merge-confidence/)`,
    }
  }

  /**
   * Fetch Composer package information from Packagist
   */
  async fetchComposerPackageInfo(packageName: string): Promise<PackageInfo> {
    // Return mock data in test mode to avoid network calls
    if (process.env.APP_ENV === 'test') {
      return {
        name: packageName,
        description: `PHP package ${packageName} description`,
        homepage: `https://packagist.org/packages/${packageName}`,
        repository: { type: 'git', url: `https://github.com/example/${packageName}` },
        license: 'MIT',
      }
    }

    try {
      const encodedPackage = packageName.split('/').map(encodeURIComponent).join('/')
      const response = await fetchWithTimeout(`${getComposerRegistryUrl(this.config)}/packages/${encodedPackage}.json`, {
        headers: { 'User-Agent': this.userAgent },
      })

      if (!response.ok) {
        throw new Error(`Packagist responded with ${response.status}`)
      }

      const data = await response.json() as PackagistServiceResponse
      const packageData = data.package

      if (!packageData?.versions) {
        return { name: packageName }
      }

      // Get the latest stable version info
      const versions = Object.keys(packageData.versions)
      const latestVersion = versions.find(v => !v.includes('dev') && !v.includes('alpha') && !v.includes('beta')) ?? versions[0]
      const versionData: PackagistServiceVersion = (latestVersion ? packageData.versions[latestVersion] : undefined) ?? {}
      const license = Array.isArray(versionData.license) ? versionData.license[0] : versionData.license

      const firstAuthor = versionData.authors?.[0]
      const author: PackageInfo['author']
        = firstAuthor && typeof firstAuthor === 'object' && 'name' in firstAuthor && typeof (firstAuthor as any).name === 'string'
          ? firstAuthor as { name: string, email?: string, url?: string }
          : undefined

      return {
        name: packageData.name ?? packageName,
        description: versionData.description,
        homepage: versionData.homepage,
        repository: versionData.source?.url ? { type: 'git', url: versionData.source.url } : undefined,
        license,
        author,
        keywords: versionData.keywords,
        // Packagist doesn't provide download stats like npm, so we'll skip weeklyDownloads
        lastPublish: versionData.time,
      }
    }
    catch (error) {
      this.logger.warn(`Failed to fetch Packagist info for ${packageName}:`, error)
      return { name: packageName }
    }
  }

  /**
   * Generate Composer-specific confidence badges and metrics
   */
  generateComposerBadges(packageInfo: PackageInfo, currentVersion: string, newVersion: string): {
    age: string
    adoption: string
    passing: string
    confidence: string
  } {
    const packageName = encodeURIComponent(packageInfo.name)

    // Normalize versions: remove v prefix and ensure proper semver format
    const normalizedCurrent = this.normalizeVersionForBadges(currentVersion)
    const normalizedNew = this.normalizeVersionForBadges(newVersion)

    const encodedCurrent = encodeURIComponent(normalizedCurrent)
    const encodedNew = encodeURIComponent(normalizedNew)

    return {
      age: `[![age](https://developer.mend.io/api/mc/badges/age/packagist/${packageName}/${encodedNew}?slim=true)](https://docs.renovatebot.com/merge-confidence/)`,
      adoption: `[![adoption](https://developer.mend.io/api/mc/badges/adoption/packagist/${packageName}/${encodedNew}?slim=true)](https://docs.renovatebot.com/merge-confidence/)`,
      passing: `[![passing](https://developer.mend.io/api/mc/badges/compatibility/packagist/${packageName}/${encodedCurrent}/${encodedNew}?slim=true)](https://docs.renovatebot.com/merge-confidence/)`,
      confidence: `[![confidence](https://developer.mend.io/api/mc/badges/confidence/packagist/${packageName}/${encodedCurrent}/${encodedNew}?slim=true)](https://docs.renovatebot.com/merge-confidence/)`,
    }
  }

  /**
   * Normalize version for badge URLs (strip range operators & v prefix, ensure proper semver format)
   */
  private normalizeVersionForBadges(version: string): string {
    const cleaned = version.trim().replace(/^(?:>=|<=|[~^><=])+\s*/, '').replace(/^v/i, '')
    const dashIndex = cleaned.indexOf('-')
    const core = dashIndex === -1 ? cleaned : cleaned.slice(0, dashIndex)
    const prerelease = dashIndex === -1 ? '' : cleaned.slice(dashIndex)

    // Pad major.minor (e.g. "3.0" or "3.0-alpha") to "3.0.0" / "3.0.0-alpha"
    const parts = core.split('.')
    if (parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
      return `${core}.0${prerelease}`
    }

    return cleaned
  }
}
