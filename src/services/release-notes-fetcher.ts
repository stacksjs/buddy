import type { BuddyConfig } from '../types'
import type { Logger } from '../utils/logger'
import { semver } from 'bun'
import process from 'node:process'
import { getComposerRegistryUrl, getGitHubApiUrl, getNpmAuthHeaders, getNpmRegistryUrl } from '../utils/endpoints'
import { getGitHubReadToken } from '../utils/github-auth'
import { fetchWithTimeout } from '../utils/http'
import { getDefaultLogger } from '../utils/logger'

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

interface GitHubContentsResponse {
  content?: string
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

export interface ChangelogEntry {
  version: string
  date: string
  changes: {
    added?: string[]
    changed?: string[]
    deprecated?: string[]
    removed?: string[]
    fixed?: string[]
    security?: string[]
  }
  notes?: string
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

export class ReleaseNotesFetcher {
  private readonly userAgent = 'Buddy/1.0.0 (https://github.com/stacksjs/buddy)'
  private readonly logger: Logger

  /**
   * @param logger - Logger to use; defaults to the process-wide default
   */
  constructor(
    logger?: Logger,
    private readonly config?: BuddyConfig,
    private readonly projectPath: string = process.cwd(),
  ) {
    this.logger = logger ?? getDefaultLogger()
  }

  /**
   * Headers for GitHub API reads, authenticated when a token is available.
   *
   * Release notes are fetched for every package in a PR, so running anonymous
   * exhausts the 60 requests/hour limit on the first sizeable update batch and
   * silently produces PRs with no changelogs.
   */
  private githubHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'User-Agent': this.userAgent,
      'Accept': 'application/vnd.github.v3+json',
    }

    const token = getGitHubReadToken(this.config)
    if (token)
      headers.Authorization = `Bearer ${token}`

    return headers
  }

  /**
   * Fetch comprehensive package information including release notes
   */
  async fetchPackageInfo(packageName: string, currentVersion: string, newVersion: string): Promise<{
    packageInfo: PackageInfo
    releaseNotes: ReleaseNote[]
    changelog: ChangelogEntry[]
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
        changelog: [],
        compareUrl: this.generateCompareUrl(repoInfo.owner, repoInfo.repo, currentVersion, newVersion),
      }
    }

    try {
      // Fetch basic package info from npm registry
      const packageInfo = await this.fetchNpmPackageInfo(packageName)

      // Try to get release notes from GitHub if repository is available
      let releaseNotes: ReleaseNote[] = []
      let changelog: ChangelogEntry[] = []
      let compareUrl: string | undefined

      if (packageInfo.repository?.url) {
        const githubInfo = this.parseGitHubUrl(packageInfo.repository.url)
        if (githubInfo) {
          releaseNotes = await this.fetchGitHubReleases(githubInfo.owner, githubInfo.repo, currentVersion, newVersion)
          compareUrl = this.generateCompareUrl(githubInfo.owner, githubInfo.repo, currentVersion, newVersion)

          // Try to fetch changelog from repository
          changelog = await this.fetchChangelog(githubInfo.owner, githubInfo.repo)
        }
      }

      return {
        packageInfo,
        releaseNotes,
        changelog,
        compareUrl,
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
        changelog: [],
      }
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

    const collected: ReleaseNote[] = []

    for (let page = 1; page <= maxPages; page++) {
      const response = await fetchWithTimeout(
        `${getGitHubApiUrl()}/repos/${repoInfo.owner}/${repoInfo.repo}/releases?per_page=100&page=${page}`,
        { headers: this.githubHeaders() },
      ).catch(() => null)

      if (!response?.ok)
        break

      const releases = await response.json().catch(() => null) as GitHubReleaseResponse[] | null
      if (!Array.isArray(releases) || releases.length === 0)
        break

      for (const release of releases) {
        collected.push({
          version: release.tag_name,
          date: release.published_at,
          title: release.name ?? release.tag_name,
          body: release.body ?? '',
          htmlUrl: release.html_url,
          isPrerelease: release.prerelease,
        })
      }

      // Releases come back newest-first, though an LTS backport can appear on
      // an earlier page. Only stop early when every parseable release on the
      // page is at or below the installed version.
      const parsedVersions = releases
        .map(release => this.getComparableVersion(release.tag_name.replace(/^v/, '')))
        .filter((version): version is string => version !== null)
      const cleanCurrent = this.getComparableVersion(currentVersion)
      const allAtOrBelowFloor = parsedVersions.length > 0 && cleanCurrent !== null && parsedVersions.every((version) => {
        try {
          return semver.order(version, cleanCurrent) <= 0
        }
        catch {
          return version <= cleanCurrent
        }
      })
      if (allAtOrBelowFloor || releases.length < 100)
        break
    }

    return collected.filter(release =>
      this.isVersionBetween(release.version.replace(/^v/, ''), currentVersion, newVersion),
    )
  }

  /**
   * Parse GitHub repository URL
   */
  private parseGitHubUrl(repositoryUrl: string): { owner: string, repo: string } | null {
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
   * Fetch GitHub releases between versions
   */
  private async fetchGitHubReleases(
    owner: string,
    repo: string,
    currentVersion: string,
    newVersion: string,
  ): Promise<ReleaseNote[]> {
    try {
      const response = await fetchWithTimeout(
        `${getGitHubApiUrl()}/repos/${owner}/${repo}/releases?per_page=50`,
        { headers: this.githubHeaders() },
      )

      if (!response.ok) {
        return []
      }

      const releases = await response.json() as GitHubReleaseResponse[]

      // Filter releases between current and new version
      return releases
        .filter((release) => {
          const releaseVersion = release.tag_name.replace(/^v/, '')
          return this.isVersionBetween(releaseVersion, currentVersion, newVersion)
        })
        .map(release => ({
          version: release.tag_name,
          date: release.published_at,
          title: release.name ?? release.tag_name,
          body: release.body ?? '',
          htmlUrl: release.html_url,
          compareUrl: this.generateCompareUrl(owner, repo, currentVersion, release.tag_name),
          author: release.author?.login,
          isPrerelease: release.prerelease,
          assets: release.assets?.map(asset => ({
            name: asset.name,
            downloadUrl: asset.browser_download_url,
            size: asset.size,
            contentType: asset.content_type,
          })) ?? [],
        }))
    }
    catch (error) {
      this.logger.warn(`Failed to fetch GitHub releases for ${owner}/${repo}:`, error)
      return []
    }
  }

  /**
   * Fetch changelog from repository
   */
  private async fetchChangelog(owner: string, repo: string): Promise<ChangelogEntry[]> {
    // Try common changelog file names
    const changelogFiles = ['CHANGELOG.md', 'CHANGELOG.rst', 'HISTORY.md', 'RELEASES.md']

    for (const filename of changelogFiles) {
      try {
        const response = await fetchWithTimeout(
          `${getGitHubApiUrl()}/repos/${owner}/${repo}/contents/${filename}`,
          { headers: this.githubHeaders() },
        )

        if (response.ok) {
          const data = await response.json() as GitHubContentsResponse
          if (data.content) {
            const content = Buffer.from(data.content, 'base64').toString('utf-8')
            return this.parseChangelog(content)
          }
        }
      }
      catch {
        // Continue to next file
      }
    }

    return []
  }

  /**
   * Parse changelog content (basic markdown parsing)
   */
  private parseChangelog(content: string): ChangelogEntry[] {
    const entries: ChangelogEntry[] = []
    const lines = content.split('\n')

    const VALID_SECTIONS: Record<string, keyof ChangelogEntry['changes']> = {
      added: 'added',
      changed: 'changed',
      deprecated: 'deprecated',
      removed: 'removed',
      fixed: 'fixed',
      security: 'security',
    }

    let currentEntry: Partial<ChangelogEntry> | null = null
    let currentSection: keyof ChangelogEntry['changes'] | null = null

    for (const line of lines) {
      // Check H3 section headers (### Added, ### Fixed, etc.) BEFORE H2 so
      // `### Added` is not misparsed as a `##` version header.
      const sectionMatch = line.match(/^###\s+(.+)/)
      if (sectionMatch && currentEntry) {
        const normalized = sectionMatch[1].trim().toLowerCase()
        currentSection = Object.hasOwn(VALID_SECTIONS, normalized)
          ? VALID_SECTIONS[normalized]
          : null
        continue
      }

      // Version headers (`## [1.0.0] - 2023-01-01` or `## 1.0.0 - 2023-01-01`)
      const versionMatch = line.match(/^##\s+(?:\[([^\]]+)\]|([^\s-]+))(?:\s*[-–—]\s*|\s+)?(.*)/)
      if (versionMatch) {
        if (currentEntry) {
          entries.push(currentEntry as ChangelogEntry)
        }
        currentEntry = {
          version: (versionMatch[1] ?? versionMatch[2]).trim(),
          date: (versionMatch[3] ?? '').trim(),
          changes: {},
        }
        currentSection = null
        continue
      }

      // List items
      const itemMatch = line.match(/^[-*]\s+(.+)/)
      if (itemMatch && currentEntry && currentSection) {
        if (!currentEntry.changes)
          currentEntry.changes = {}
        if (!Object.hasOwn(currentEntry.changes, currentSection)) {
          currentEntry.changes[currentSection] = []
        }
        currentEntry.changes[currentSection]!.push(itemMatch[1])
      }
    }

    if (currentEntry) {
      entries.push(currentEntry as ChangelogEntry)
    }

    return entries.slice(0, 10) // Limit to recent entries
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

    try {
      return semver.order(cleanVersion, cleanCurrent) > 0
        && semver.order(cleanVersion, cleanTarget) <= 0
    }
    catch {
      return cleanVersion > cleanCurrent && cleanVersion <= cleanTarget
    }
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

      const match = trimmed.match(/^(?:[~^]|>=?|=)?\s*v?(\d+(?:\.\d+){0,2}(?:-[0-9A-Z.-]+)?)/i)
      if (!match)
        return []

      const dashIndex = match[1].indexOf('-')
      const core = dashIndex === -1 ? match[1] : match[1].slice(0, dashIndex)
      const prerelease = dashIndex === -1 ? '' : match[1].slice(dashIndex + 1)
      const parts = core.split('.')
      while (parts.length < 3)
        parts.push('0')

      return [`${parts.join('.')}${prerelease ? `-${prerelease}` : ''}`]
    })

    if (candidates.length === 0)
      return null

    return candidates.reduce((highest, candidate) => {
      try {
        return semver.order(candidate, highest) > 0 ? candidate : highest
      }
      catch {
        return candidate > highest ? candidate : highest
      }
    })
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
      const response = await fetchWithTimeout(`${getComposerRegistryUrl()}/packages/${encodedPackage}.json`, {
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
