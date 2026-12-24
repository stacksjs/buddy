import type { PackageInfo, ReleaseNote } from '../services/release-notes-fetcher'
import type { BuddyConfig, PackageUpdate, PullRequest, UpdateGroup } from '../types'
import type { Logger } from '../utils/logger'
import process from 'node:process'
import { ReleaseNotesFetcher } from '../services/release-notes-fetcher'
import { getGitHubServerUrl } from '../utils/endpoints'
import { getUpdateType } from '../utils/helpers'
import { getDefaultLogger } from '../utils/logger'
import { formatSecurityAdvisorySection } from '../utils/security-format'
import { serializeGroupManifest } from './pr-manifest'
import { applyTemplate, templateTokensForGroup } from './templates'

/** Every label {@link PullRequestGenerator.generateLabels} picks from, package names aside. */
export const AUTOMATIC_LABELS: readonly string[] = [
  'dependencies',
  'major',
  'minor',
  'patch',
  'npm',
  'composer',
  'zig',
  'system',
  'github-actions',
  'docker',
  'python',
  'rust',
  'go',
  'ruby',
  'bulk-update',
]

export class PullRequestGenerator {
  private readonly releaseNotesFetcher: ReleaseNotesFetcher
  private verbose = false
  private readonly logger: Logger

  constructor(
    private readonly config?: BuddyConfig | undefined,
    /** Logger to use; defaults to the process-wide default. */
    logger?: Logger,
    /** Project whose registry settings apply. */
    projectPath?: string,
  ) {
    // Enable verbose logging via config or environment variable
    this.verbose = config?.verbose || process.env.BUDDY_VERBOSE === 'true'
    this.logger = logger ?? getDefaultLogger()
    this.releaseNotesFetcher = new ReleaseNotesFetcher(this.logger, config, projectPath)
  }

  /**
   * Resolved release-notes settings, with documented defaults applied.
   */
  private get releaseNotesSettings(): {
    enabled: boolean
    maxReleases: number
    maxBodyLength: number
    includeCompareLinks: boolean
  } {
    const releaseNotes = this.config?.releaseNotes
    return {
      enabled: releaseNotes?.enabled ?? true,
      maxReleases: releaseNotes?.maxReleases ?? 3,
      maxBodyLength: releaseNotes?.maxBodyLength ?? 1000,
      includeCompareLinks: releaseNotes?.includeCompareLinks ?? true,
    }
  }

  /**
   * Build a web link to a file in the repository under review.
   *
   * Uses the configured server rather than a hardcoded github.com so file
   * links in a GitHub Enterprise Server PR resolve against that instance.
   *
   * @param filePath - Repository-relative path
   * @returns Absolute blob URL on the configured base branch
   */
  private repositoryFileUrl(filePath: string): string {
    const server = getGitHubServerUrl(this.config)
    const { owner, name, baseBranch } = this.config?.repository ?? {}
    return `${server}/${owner}/${name}/blob/${baseBranch || 'main'}/${filePath}`
  }

  private log(message: string, data?: any) {
    if (this.verbose) {
      const timestamp = new Date().toISOString()
      this.logger.info(`[${timestamp}] PR-GEN: ${message}`)
      if (data) {
        this.logger.info(JSON.stringify(data, null, 2))
      }
    }
  }

  /**
   * Generate pull requests for update groups
   */
  async generatePullRequests(groups: UpdateGroup[]): Promise<PullRequest[]> {
    const prs: PullRequest[] = []

    for (const group of groups) {
      const title = this.generateTitle(group)
      const body = await this.generateBody(group)

      // Create PR object (placeholder for now)
      const pr: PullRequest = {
        number: 0, // Will be set by Git provider
        title,
        body,
        head: `buddy/update-${group.name.toLowerCase().replace(/\s+/g, '-')}`,
        base: this.config?.repository?.baseBranch || 'main',
        state: 'open',
        url: '',
        createdAt: new Date(),
        updatedAt: new Date(),
        author: 'github-actions[bot]',
        reviewers: [],
        assignees: [],
        labels: this.generateLabels(group),
        draft: false,
      }

      prs.push(pr)
    }

    return prs
  }

  /**
   * Generate labels for a pull request
   */
  generateLabels(group: UpdateGroup): string[] {
    const labels = ['dependencies']

    // Add update type labels
    if (group.updateType === 'major') {
      labels.push('major')
    }
    else if (group.updateType === 'minor') {
      labels.push('minor')
    }
    else if (group.updateType === 'patch') {
      labels.push('patch')
    }

    const isNpmUpdate = (u: PackageUpdate): boolean =>
      u.file === 'package.json'
      || u.file.endsWith('/package.json')
      || u.file.endsWith('\\package.json')
      || u.dependencyType === 'catalog'
      || u.file.endsWith('pnpm-workspace.yaml')
      || u.file.endsWith('pnpm-workspace.yml')

    const isDockerUpdate = (u: PackageUpdate): boolean =>
      u.dependencyType === 'docker-image' || /(?:^|[/\\])Dockerfile(?:\.[^/\\]+)?$/i.test(u.file)

    const isPythonUpdate = (u: PackageUpdate): boolean =>
      u.dependencyType === 'python'

    const isRustUpdate = (u: PackageUpdate): boolean =>
      u.dependencyType === 'rust'

    const isGoUpdate = (u: PackageUpdate): boolean =>
      u.dependencyType === 'go'

    const isRubyUpdate = (u: PackageUpdate): boolean =>
      u.dependencyType === 'ruby'

    // Add package type labels based on what types of packages are being updated
    const npmCount = group.updates.filter(isNpmUpdate).length

    const composerCount = group.updates.filter(u =>
      u.file.endsWith('composer.json') || u.file.endsWith('composer.lock'),
    ).length

    const zigCount = group.updates.filter(u =>
      u.file.endsWith('build.zig.zon'),
    ).length

    const systemCount = group.updates.filter(u =>
      !isNpmUpdate(u) && (u.file.includes('.yaml') || u.file.includes('.yml')) && !u.file.includes('.github/workflows/'),
    ).length

    const actionsCount = group.updates.filter(u =>
      u.file.includes('.github/workflows/'),
    ).length

    const dockerCount = group.updates.filter(isDockerUpdate).length
    const pythonCount = group.updates.filter(isPythonUpdate).length
    const rustCount = group.updates.filter(isRustUpdate).length
    const goCount = group.updates.filter(isGoUpdate).length
    const rubyCount = group.updates.filter(isRubyUpdate).length

    // Add package type labels
    if (npmCount > 0)
      labels.push('npm')
    if (composerCount > 0)
      labels.push('composer')
    if (zigCount > 0)
      labels.push('zig')
    if (systemCount > 0)
      labels.push('system')
    if (actionsCount > 0)
      labels.push('github-actions')
    if (dockerCount > 0)
      labels.push('docker')
    if (pythonCount > 0)
      labels.push('python')
    if (rustCount > 0)
      labels.push('rust')
    if (goCount > 0)
      labels.push('go')
    if (rubyCount > 0)
      labels.push('ruby')

    // For single package updates, add the specific package name as a label
    // (capped at 50 chars to satisfy GitHub's label-length limit).
    if (group.updates.length === 1) {
      const update = group.updates[0]
      labels.push(update.name.length > 50 ? update.name.slice(0, 50) : update.name)
    }

    // The docs have promised `bulk-update` on PRs carrying five or more
    // updates since before anything applied it; a filter watching for the
    // label saw grouped PRs slip past unlabelled.
    if (group.updates.length >= 5)
      labels.push('bulk-update')

    return labels
  }

  /**
   * Generate PR title for an update group
   */
  generateTitle(group: UpdateGroup): string {
    const template = this.config?.pullRequest?.titleFormat
    if (template) {
      return applyTemplate(
        template,
        templateTokensForGroup(group, { title: this.defaultTitle(group) }, this.config?.packages?.strategy),
      )
    }

    return this.defaultTitle(group)
  }

  /** The built-in title, also exposed to templates as `{title}`. */
  private defaultTitle(group: UpdateGroup): string {
    if (group.updates.length === 1) {
      const update = group.updates[0]
      return `chore(deps): update dependency ${update.name} to v${update.newVersion}`
    }

    const majorCount = group.updates.filter(u => u.updateType === 'major').length
    const minorCount = group.updates.filter(u => u.updateType === 'minor').length
    // const _patchCount = group.updates.filter(u => u.updateType === 'patch').length

    if (majorCount > 0) {
      return `chore(deps): update ${group.updates.length} dependencies (major)`
    }
    else if (minorCount > 0) {
      return `chore(deps): update ${group.updates.length} dependencies (minor)`
    }
    else {
      return `chore(deps): update ${group.updates.length} dependencies (patch)`
    }
  }

  /**
   * Generate enhanced PR body with rich formatting, badges, and release notes
   */
  async generateBody(group: UpdateGroup): Promise<string> {
    this.log('🚀 Starting PR body generation', {
      groupName: group.name,
      totalUpdates: group.updates.length,
      updates: group.updates.map(u => ({
        name: u.name,
        file: u.file,
        dependencyType: u.dependencyType,
        currentVersion: u.currentVersion,
        newVersion: u.newVersion,
        updateType: u.updateType,
      })),
    })

    // Early validation - warn about empty updates
    if (group.updates.length === 0) {
      this.log('⚠️ WARNING: No updates in group - this will result in sparse PR body', {
        groupName: group.name,
        groupTitle: group.title,
      })
    }

    // Separate updates by ecosystem
    const isNpmManifest = (u: PackageUpdate): boolean =>
      u.file === 'package.json'
      || u.file.endsWith('/package.json')
      || u.file.endsWith('\\package.json')
      || u.dependencyType === 'catalog'
      || u.file.endsWith('pnpm-workspace.yaml')
      || u.file.endsWith('pnpm-workspace.yml')

    const packageJsonUpdates = group.updates.filter(isNpmManifest)
    const composerUpdates = group.updates.filter(u =>
      u.file.endsWith('composer.json') || u.file.endsWith('composer.lock'),
    )
    const zigUpdates = group.updates.filter(u => u.file.endsWith('build.zig.zon'))
    const githubActionsUpdates = group.updates.filter(u => u.file.includes('.github/workflows/'))
    const dockerUpdates = group.updates.filter(u =>
      u.dependencyType === 'docker-image' || /(?:^|[/\\])Dockerfile(?:\.[^/\\]+)?$/i.test(u.file),
    )
    const pythonUpdates = group.updates.filter(u => u.dependencyType === 'python')
    const rustUpdates = group.updates.filter(u => u.dependencyType === 'rust')
    const goUpdates = group.updates.filter(u => u.dependencyType === 'go')
    const rubyUpdates = group.updates.filter(u => u.dependencyType === 'ruby')
    const dependencyFileUpdates = group.updates.filter(u =>
      !isNpmManifest(u)
      && (u.file.includes('.yaml') || u.file.includes('.yml'))
      && !u.file.includes('.github/workflows/'),
    )

    const packageJsonCount = packageJsonUpdates.length
    const dependencyFileCount = dependencyFileUpdates.length
    const githubActionsCount = githubActionsUpdates.length
    const composerCount = composerUpdates.length
    const zigCount = zigUpdates.length

    this.log('📊 Package type counts', {
      packageJsonCount,
      dependencyFileCount,
      githubActionsCount,
      composerCount,
      dockerCount: dockerUpdates.length,
      pythonCount: pythonUpdates.length,
      rustCount: rustUpdates.length,
      goCount: goUpdates.length,
      rubyCount: rubyUpdates.length,
      total: group.updates.length,
    })

    // Debug file path matching for package.json
    if (group.updates.length > 0) {
      this.log('🔍 File path analysis', {
        files: group.updates.map(u => ({
          name: u.name,
          file: u.file,
          isExactMatch: u.file === 'package.json',
          endsWithSlash: u.file.endsWith('/package.json'),
          endsWithBackslash: u.file.endsWith('\\package.json'),
          matchesAny: isNpmManifest(u),
        })),
      })
    }

    let body = `This PR contains the following updates:\n\n`

    // Vulnerability details lead the body — a reviewer deciding how urgently to
    // merge should not have to scroll past version tables to learn the PR
    // closes an advisory.
    body += formatSecurityAdvisorySection(group.updates)

    // Only show summary table for multi-package updates
    const isMultiPackageUpdate = group.updates.length > 1
    if (isMultiPackageUpdate) {
      body += `## Package Updates Summary\n\n`
      body += `| Type | Count |\n`
      body += `|------|-------|\n`
      if (packageJsonCount > 0)
        body += `| 📦 NPM Packages | ${packageJsonCount} |\n`
      if (dependencyFileCount > 0)
        body += `| 🔧 System Dependencies | ${dependencyFileCount} |\n`
      if (githubActionsCount > 0)
        body += `| 🚀 GitHub Actions | ${githubActionsCount} |\n`
      if (composerCount > 0)
        body += `| 🐘 Composer Packages | ${composerCount} |\n`
      if (zigCount > 0)
        body += `| ⚡ Zig Packages | ${zigCount} |\n`
      if (dockerUpdates.length > 0)
        body += `| 🐳 Docker Images | ${dockerUpdates.length} |\n`
      if (pythonUpdates.length > 0)
        body += `| 🐍 Python Packages | ${pythonUpdates.length} |\n`
      if (rustUpdates.length > 0)
        body += `| 🦀 Rust Crates | ${rustUpdates.length} |\n`
      if (goUpdates.length > 0)
        body += `| 🐹 Go Modules | ${goUpdates.length} |\n`
      if (rubyUpdates.length > 0)
        body += `| 💎 Ruby Gems | ${rubyUpdates.length} |\n`
      body += `| **Total** | **${group.updates.length}** |\n\n`
    }

    this.log('📝 Filtered updates by type', {
      packageJsonUpdates: {
        count: packageJsonUpdates.length,
        items: packageJsonUpdates.map(u => ({ name: u.name, file: u.file })),
      },
      composerUpdates: {
        count: composerUpdates.length,
        items: composerUpdates.map(u => ({ name: u.name, file: u.file })),
      },
      dependencyFileUpdates: {
        count: dependencyFileUpdates.length,
        items: dependencyFileUpdates.map(u => ({ name: u.name, file: u.file })),
      },
      githubActionsUpdates: {
        count: githubActionsUpdates.length,
        items: githubActionsUpdates.map(u => ({ name: u.name, file: u.file })),
      },
    })

    // Deduplicate GitHub Actions updates by (name, currentVersion, newVersion).
    // Multiple workflow files may reference the same action — group them so the
    // PR table shows one row with all affected files joined.
    // Single pass O(n): group by key, then materialize.
    const actionGroups = new Map<string, { update: typeof githubActionsUpdates[number], files: Set<string> }>()
    for (const update of githubActionsUpdates) {
      const key = `${update.name}@${update.currentVersion}=>${update.newVersion}`
      const group = actionGroups.get(key)
      if (group) {
        group.files.add(update.file)
      }
      else {
        actionGroups.set(key, { update, files: new Set([update.file]) })
      }
    }
    const uniqueGithubActionsUpdates = Array.from(actionGroups.values()).map(({ update, files }) => ({
      ...update,
      file: Array.from(files).join(', '),
    }))

    // Deduplicate Composer updates by (name, currentVersion, newVersion). O(n).
    const composerSeen = new Set<string>()
    const uniqueComposerUpdates: typeof composerUpdates = []
    for (const update of composerUpdates) {
      const key = `${update.name}@${update.currentVersion}=>${update.newVersion}`
      if (!composerSeen.has(key)) {
        composerSeen.add(key)
        uniqueComposerUpdates.push(update)
      }
    }

    // Fetch package information for package.json updates only
    const packageInfos = new Map<string, { packageInfo: PackageInfo, releaseNotes: ReleaseNote[], compareUrl?: string }>()

    // Fetch Composer package information
    const composerPackageInfos = new Map<string, PackageInfo>()

    // Package.json updates table (with full badges)
    if (packageJsonUpdates.length > 0) {
      this.log('✅ Generating npm Dependencies section', {
        packageCount: packageJsonUpdates.length,
        packages: packageJsonUpdates.map(u => u.name),
      })

      // Only show section header for multi-package updates or when there are multiple package types
      if (isMultiPackageUpdate || packageJsonCount < group.updates.length) {
        body += `## 📦 npm Dependencies\n\n`
      }

      body += `![npm](https://img.shields.io/badge/npm-CB3837?style=flat&logo=npm&logoColor=white)\n\n`

      // Only show count text for multi-package updates
      if (packageJsonUpdates.length > 1) {
        body += `*${packageJsonUpdates.length} packages will be updated*\n\n`
      }
      body += `| Package | Change | Age | Adoption | Passing | Confidence |\n`
      body += `|---|---|---|---|---|---|\n`

      const fetchStartTime = Date.now()
      this.log(`⏱️  Starting to fetch info for ${packageJsonUpdates.length} npm packages in parallel...`)

      // PARALLEL FETCHING - deduplicate by (cleanPackageName, currentVersion, newVersion)
      // so monorepo updates to the same package do not issue redundant network calls.
      // Skipped entirely when release notes are disabled.
      const uniqueNpmFetches = new Map<string, { cleanName: string, currentVersion: string, newVersion: string, names: string[] }>()
      if (this.releaseNotesSettings.enabled) {
        for (const update of packageJsonUpdates) {
          const cleanName = update.name.replace(/\s*\(dev\)$/, '').replace(/\s*\(peer\)$/, '').replace(/\s*\(optional\)$/, '')
          const fetchKey = `${cleanName}@${update.currentVersion}=>${update.newVersion}`
          const existing = uniqueNpmFetches.get(fetchKey)
          if (existing) {
            existing.names.push(update.name)
          }
          else {
            uniqueNpmFetches.set(fetchKey, {
              cleanName,
              currentVersion: update.currentVersion,
              newVersion: update.newVersion,
              names: [update.name],
            })
          }
        }
      }

      const fetchPromises = Array.from(uniqueNpmFetches.values()).map(async (entry) => {
        const singleFetchStart = Date.now()
        try {
          const result = await this.releaseNotesFetcher.fetchPackageInfo(
            entry.cleanName,
            entry.currentVersion,
            entry.newVersion,
          )
          this.log(`⏱️  Fetched ${entry.cleanName} in ${Date.now() - singleFetchStart}ms`)
          return { names: entry.names, result }
        }
        catch (error) {
          this.logger.warn(`Failed to fetch info for ${entry.cleanName}:`, error)
          return null
        }
      })

      // Wait for all fetches to complete
      const results = await Promise.all(fetchPromises)

      // Store results in map
      results.forEach((item) => {
        if (item) {
          for (const name of item.names) {
            packageInfos.set(name, item.result)
          }
        }
      })

      const fetchDuration = Date.now() - fetchStartTime
      this.log(`⏱️  Total npm package info fetch took ${fetchDuration}ms for ${packageJsonUpdates.length} packages (avg: ${Math.round(fetchDuration / packageJsonUpdates.length)}ms per package)`)
      this.logger.info(`⏱️  [PR-GEN] npm package info fetch: ${fetchDuration}ms for ${packageJsonUpdates.length} packages (PARALLEL)`)

      for (const update of packageJsonUpdates) {
        const packageInfo = packageInfos.get(update.name)
        const info = packageInfo?.packageInfo || { name: update.name }

        // Clean package name (remove dependency type info)
        const cleanPackageName = update.name.replace(/\s*\(dev\)$/, '').replace(/\s*\(peer\)$/, '').replace(/\s*\(optional\)$/, '')

        // Generate package URL with source link (Renovate style)
        let packageCell: string
        if (info.repository?.url) {
          const repoUrl = this.getRepositorySourceUrl(info.repository.url, cleanPackageName)
          const sourceUrl = this.getRepositorySourceUrl(info.repository.url, cleanPackageName, 'HEAD')
          packageCell = `[${cleanPackageName}](${repoUrl}) ([source](${sourceUrl}))`
        }
        else if (cleanPackageName.startsWith('@types/')) {
          // Special handling for @types/* packages even without repository metadata
          const typeName = cleanPackageName.replace('@types/', '')
          const repoUrl = `https://redirect.github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/${typeName}`
          const sourceUrl = `https://redirect.github.com/DefinitelyTyped/DefinitelyTyped/tree/HEAD/types/${typeName}`
          packageCell = `[${cleanPackageName}](${repoUrl}) ([source](${sourceUrl}))`
        }
        else {
          // Fallback to npm page if no repository
          packageCell = `[${cleanPackageName}](https://www.npmjs.com/package/${encodeURIComponent(cleanPackageName)})`
        }

        // Generate version change with diff link (Renovate style)
        const diffUrl = `https://renovatebot.com/diffs/npm/${encodeURIComponent(cleanPackageName)}/${encodeURIComponent(update.currentVersion)}/${encodeURIComponent(update.newVersion)}`
        const currentVersion = this.escapeMarkdownTableValue(update.currentVersion)
        const newVersion = this.escapeMarkdownTableValue(update.newVersion)
        const change = `[\`${currentVersion}\` -> \`${newVersion}\`](${diffUrl})`

        // Generate confidence badges with clean package name
        const badges = this.releaseNotesFetcher.generatePackageBadges(
          { ...info, name: cleanPackageName },
          update.currentVersion,
          update.newVersion,
        )

        body += `| ${packageCell} | ${change} | ${badges.age} | ${badges.adoption} | ${badges.passing} | ${badges.confidence} |\n`
      }

      body += `\n`
    }

    // Composer dependencies table (with full badges like npm)
    if (uniqueComposerUpdates.length > 0) {
      // Fetch Composer package information in parallel (gated on releaseNotes.enabled)
      if (this.releaseNotesSettings.enabled) {
        const composerResults = await Promise.all(uniqueComposerUpdates.map(async (update) => {
          try {
            const packageInfo = await this.releaseNotesFetcher.fetchComposerPackageInfo(update.name)
            return { name: update.name, packageInfo }
          }
          catch (error) {
            this.logger.warn(`Failed to fetch Composer info for ${update.name}:`, error)
            return null
          }
        }))
        for (const item of composerResults) {
          if (item)
            composerPackageInfos.set(item.name, item.packageInfo)
        }
      }

      // Only show section header for multi-package updates or when there are multiple package types
      if (isMultiPackageUpdate || composerCount < group.updates.length) {
        body += `## 🐘 PHP/Composer Dependencies\n\n`
      }

      body += `![composer](https://img.shields.io/badge/composer-885630?style=flat&logo=composer&logoColor=white)\n\n`

      // Only show count text for multi-package updates
      if (uniqueComposerUpdates.length > 1) {
        body += `*${uniqueComposerUpdates.length} packages will be updated*\n\n`
      }
      body += `| Package | Change | Age | Adoption | Passing | Confidence | Type | Update |\n`
      body += `|---|---|---|---|---|---|---|---|\n`

      for (const update of uniqueComposerUpdates) {
        const packageInfo = composerPackageInfos.get(update.name) || { name: update.name }

        // Generate package link: homepage first, then source
        let packageCell: string
        if (packageInfo.homepage && packageInfo.repository?.url) {
          const sourceUrl = this.getComposerRedirectSourceUrl(packageInfo.repository.url, update.name)
          packageCell = `[${update.name}](${packageInfo.homepage}) ([source](${sourceUrl}))`
        }
        else if (packageInfo.repository?.url) {
          const sourceUrl = this.getComposerRedirectSourceUrl(packageInfo.repository.url, update.name)
          packageCell = `[${update.name}](${sourceUrl})`
        }
        else {
          // Fallback to Packagist page
          packageCell = `[${update.name}](https://packagist.org/packages/${encodeURIComponent(update.name)})`
        }

        // Generate constraint-style version change (e.g., ^3.0 -> ^3.10.0)
        const constraintChange = this.escapeMarkdownTableValue(
          this.getConstraintStyleChange(update.currentVersion, update.newVersion),
        )
        const diffUrl = `https://renovatebot.com/diffs/packagist/${encodeURIComponent(update.name)}/${encodeURIComponent(update.currentVersion)}/${encodeURIComponent(update.newVersion)}`
        const change = `[\`${constraintChange}\`](${diffUrl})`

        // Generate Composer confidence badges
        const badges = this.releaseNotesFetcher.generateComposerBadges(
          packageInfo,
          update.currentVersion,
          update.newVersion,
        )

        // Dependency type and update type
        const dependencyType = update.dependencyType || 'require'
        const updateType = update.updateType || 'minor'

        body += `| ${packageCell} | ${change} | ${badges.age} | ${badges.adoption} | ${badges.passing} | ${badges.confidence} | ${dependencyType} | ${updateType} |\n`
      }

      body += `\n`
    }

    // Zig dependencies table
    if (zigUpdates.length > 0) {
      // Only show section header for multi-package updates or when there are multiple package types
      if (isMultiPackageUpdate || zigCount < group.updates.length) {
        body += `## ⚡ Zig Dependencies\n\n`
      }

      body += `![zig](https://img.shields.io/badge/Zig-F7A41D?style=flat&logo=zig&logoColor=white)\n\n`

      // Only show count text for multi-package updates
      if (zigUpdates.length > 1) {
        body += `*${zigUpdates.length} packages will be updated*\n\n`
      }

      body += `| Package | Change | Type | File |\n`
      body += `|---|---|---|---|\n`

      for (const update of zigUpdates) {
        // Generate package link from metadata if available
        let packageCell: string
        const metadata = (update as any).metadata
        if (metadata?.url) {
          // Extract repository URL from tarball URL
          const repoMatch = metadata.url.match(/https?:\/\/github\.com\/([^/]+\/[^/]+)/)
          if (repoMatch) {
            const repoUrl = `https://github.com/${repoMatch[1]}`
            packageCell = `[${update.name}](${repoUrl})`
          }
          else {
            packageCell = update.name
          }
        }
        else {
          packageCell = update.name
        }

        // Enhanced version change display
        const updateType = getUpdateType(update.currentVersion, update.newVersion)
        const typeEmoji = updateType === 'major' ? '🔴' : updateType === 'minor' ? '🟡' : '🟢'
        const change = this.formatVersionChange(update.currentVersion, update.newVersion)

        // File reference
        const fileName = update.file.split('/').pop() || update.file
        const fileCell = this.config?.repository?.owner && this.config?.repository?.name
          ? `[\`${fileName}\`](${this.repositoryFileUrl(update.file)})`
          : `\`${fileName}\``

        body += `| ${packageCell} | ${change} | ${typeEmoji} ${updateType} | ${fileCell} |\n`
      }

      body += `\n`
    }

    // Dependency files table (enhanced with more information)
    if (dependencyFileUpdates.length > 0) {
      // Only show section header for multi-package updates or when there are multiple package types
      if (isMultiPackageUpdate || dependencyFileCount < group.updates.length) {
        body += `## 🔧 System Dependencies\n\n`
      }

      body += `![system](https://img.shields.io/badge/system-4CAF50?style=flat&logo=linux&logoColor=white)\n\n`

      // Only show count text for multi-package updates
      const uniqueFiles = [...new Set(dependencyFileUpdates.map(u => u.file))]
      if (dependencyFileUpdates.length > 1) {
        body += `*${dependencyFileUpdates.length} packages will be updated across ${uniqueFiles.length} file(s): ${uniqueFiles.map(f => `\`${f.split('/').pop()}\``).join(', ')}*\n\n`
      }

      body += `| Package | Change | Type | File |\n`
      body += `|---|---|---|---|\n`

      for (const update of dependencyFileUpdates) {
        // Handle special case: bun.sh -> bun.com
        const displayName = update.name === 'bun.sh' ? 'bun.com' : update.name

        // Generate package link
        const packageUrl = update.name === 'bun.sh'
          ? 'https://bun.sh'
          : `https://pkgx.com/pkg/${encodeURIComponent(update.name)}`
        const packageCell = `[${displayName}](${packageUrl})`

        // Enhanced version change display with update type and proper constraint format
        const updateType = getUpdateType(update.currentVersion, update.newVersion)
        const typeEmoji = updateType === 'major' ? '🔴' : updateType === 'minor' ? '🟡' : '🟢'
        const change = this.formatVersionChange(update.currentVersion, update.newVersion)

        // File reference with link to actual file
        const fileName = update.file.split('/').pop() || update.file
        const fileCell = this.config?.repository?.owner && this.config?.repository?.name
          ? `[\`${fileName}\`](${this.repositoryFileUrl(update.file)})`
          : `\`${fileName}\``

        body += `| ${packageCell} | ${change} | ${typeEmoji} ${updateType} | ${fileCell} |\n`
      }

      body += `\n`
    }

    // GitHub Actions table (enhanced with more information)
    if (uniqueGithubActionsUpdates.length > 0) {
      // Only show section header for multi-package updates or when there are multiple package types
      if (isMultiPackageUpdate || githubActionsCount < group.updates.length) {
        body += `## 🚀 GitHub Actions\n\n`
      }

      body += `![github-actions](https://img.shields.io/badge/GitHub%20Actions-2088FF?style=flat&logo=github-actions&logoColor=white)\n\n`

      // Only show count text for multi-action updates
      if (uniqueGithubActionsUpdates.length > 1) {
        body += `*${uniqueGithubActionsUpdates.length} actions will be updated*\n\n`
      }

      body += `| Action | Change | Type | Files |\n`
      body += `|---|---|---|---|\n`

      for (const update of uniqueGithubActionsUpdates) {
        // Generate action link
        const actionUrl = `${getGitHubServerUrl(this.config)}/${update.name}`
        const actionCell = `[${update.name}](${actionUrl})`

        // Enhanced version change display with update type and proper constraint format
        const updateType = getUpdateType(update.currentVersion, update.newVersion)
        const typeEmoji = updateType === 'major' ? '🔴' : updateType === 'minor' ? '🟡' : '🟢'
        const change = this.formatVersionChange(update.currentVersion, update.newVersion)

        // Enhanced file reference with proper GitHub links
        const fileLinks = update.file.includes(', ')
          ? update.file.split(', ').map((f) => {
              const fileName = f.split('/').pop() || f
              return this.config?.repository?.owner && this.config?.repository?.name
                ? `[\`${fileName}\`](${this.repositoryFileUrl(f)})`
                : `\`${fileName}\``
            }).join(', ')
          : (() => {
              const fileName = update.file.split('/').pop() || update.file
              return this.config?.repository?.owner && this.config?.repository?.name
                ? `[\`${fileName}\`](${this.repositoryFileUrl(update.file)})`
                : `\`${fileName}\``
            })()

        body += `| ${actionCell} | ${change} | ${typeEmoji} ${updateType} | ${fileLinks} |\n`
      }

      body += `\n`
    }

    // Polyglot ecosystems (Docker, Python, Rust, Go, Ruby)
    const polyglotSections: Array<{
      heading: string
      updates: PackageUpdate[]
      linkFor: (name: string) => string | null
    }> = [
      {
        heading: '## 🐳 Docker Images',
        updates: dockerUpdates,
        linkFor: (name) => {
          const firstSegment = name.split('/')[0] ?? ''
          // Custom registry hosts (ghcr.io/..., gcr.io/..., localhost:5000/...) are not on Docker Hub.
          if (name.includes('/') && (firstSegment.includes('.') || firstSegment.includes(':') || firstSegment === 'localhost'))
            return null
          return name.includes('/') ? `https://hub.docker.com/r/${name}` : `https://hub.docker.com/_/${encodeURIComponent(name)}`
        },
      },
      {
        heading: '## 🐍 Python Packages',
        updates: pythonUpdates,
        linkFor: name => `https://pypi.org/project/${encodeURIComponent(name)}/`,
      },
      {
        heading: '## 🦀 Rust Crates',
        updates: rustUpdates,
        linkFor: name => `https://crates.io/crates/${encodeURIComponent(name)}`,
      },
      {
        heading: '## 🐹 Go Modules',
        updates: goUpdates,
        linkFor: name => `https://pkg.go.dev/${name}`,
      },
      {
        heading: '## 💎 Ruby Gems',
        updates: rubyUpdates,
        linkFor: name => `https://rubygems.org/gems/${encodeURIComponent(name)}`,
      },
    ]

    for (const section of polyglotSections) {
      if (section.updates.length === 0)
        continue
      if (isMultiPackageUpdate || section.updates.length < group.updates.length)
        body += `${section.heading}\n\n`

      body += `| Package | Change | Type | File |\n`
      body += `|---|---|---|---|\n`
      for (const update of section.updates) {
        const updateType = getUpdateType(update.currentVersion, update.newVersion)
        const typeEmoji = updateType === 'major' ? '🔴' : updateType === 'minor' ? '🟡' : '🟢'
        const change = this.formatVersionChange(update.currentVersion, update.newVersion)
        const fileName = update.file.split('/').pop() || update.file
        const fileCell = this.config?.repository?.owner && this.config?.repository?.name
          ? `[\`${fileName}\`](${this.repositoryFileUrl(update.file)})`
          : `\`${fileName}\``
        const pkgUrl = section.linkFor(update.name)
        const pkgCell = pkgUrl ? `[${update.name}](${pkgUrl})` : `\`${update.name}\``
        body += `| ${pkgCell} | ${change} | ${typeEmoji} ${updateType} | ${fileCell} |\n`
      }
      body += `\n`
    }

    body += `\n---\n\n`

    // Enhanced release notes section
    const notesSettings = this.releaseNotesSettings
    if (!notesSettings.enabled)
      return this.finalizeBody(body, group)

    const releaseNotesStart = body.length
    body += `### Release Notes\n\n`

    // Deduplicate npm release-notes sections for monorepo updates to the same package.
    const seenNpmNotes = new Set<string>()
    for (const update of packageJsonUpdates) {
      const cleanPackageName = update.name.replace(/\s*\(dev\)$/, '').replace(/\s*\(peer\)$/, '').replace(/\s*\(optional\)$/, '')
      const noteKey = `${cleanPackageName}@${update.currentVersion}=>${update.newVersion}`
      if (seenNpmNotes.has(noteKey))
        continue
      seenNpmNotes.add(noteKey)

      const packageInfo = packageInfos.get(update.name)
      const info = packageInfo?.packageInfo || { name: update.name }
      const releaseNotes = packageInfo?.releaseNotes || []
      const compareUrl = packageInfo?.compareUrl

      body += `<details>\n`

      // Generate summary title following Renovate's format
      let summaryTitle: string

      if (info.repository?.url) {
        const repoName = this.getRepositoryName(info.repository.url)
        // Always show in format "owner/repo (package)" to match Renovate
        summaryTitle = `${repoName} (${cleanPackageName})`
      }
      else {
        // No repository info, just use the clean package name
        summaryTitle = cleanPackageName
      }

      body += `<summary>${summaryTitle}</summary>\n\n`

      // Always show version change information
      body += `**${update.currentVersion} -> ${update.newVersion}**\n\n`

      if (releaseNotes.length > 0) {
        for (const release of releaseNotes.slice(0, notesSettings.maxReleases)) {
          body += `### [\`${release.version.replace(/[`<>\r\n]/g, '')}\`](${release.htmlUrl})\n\n`

          if (compareUrl && notesSettings.includeCompareLinks) {
            body += `[Compare Source](${compareUrl})\n\n`
          }

          if (release.body) {
            // Limit release body length and clean up markdown
            const cleanBody = this.cleanReleaseBody(release.body)
            body += `${cleanBody}\n\n`
          }

          if (release.author) {
            // Strip '@' in rendered text to avoid accidental pings
            body += `*Released by [${release.author}](https://github.com/${release.author}) on ${new Date(release.date).toLocaleDateString()}*\n\n`
          }
        }
      }
      else {
        // Fallback content when release notes aren't available
        if (compareUrl && notesSettings.includeCompareLinks) {
          body += `[Compare Source](${compareUrl})\n\n`
        }

        if (info.description) {
          body += `${this.cleanReleaseBody(info.description.replace(/\s+/g, ' '))}\n\n`
        }

        // Generate release notes links based on repository
        if (info.repository?.url) {
          const repoName = this.getRepositoryName(info.repository.url)
          if (repoName) {
            body += `📖 [View Release Notes](https://github.com/${repoName}/releases)\n\n`
            body += `🔗 [View Changelog](https://github.com/${repoName}/blob/main/CHANGELOG.md)\n\n`
          }
        }
        else {
          // Fallback to npm page
          body += `📦 [View on npm](https://www.npmjs.com/package/${encodeURIComponent(cleanPackageName)})\n\n`
        }

        if (update.releaseNotesUrl) {
          body += `[Release Notes](${update.releaseNotesUrl})\n\n`
        }

        if (update.changelogUrl) {
          body += `[Changelog](${update.changelogUrl})\n\n`
        }
      }

      body += `</details>\n\n`
    }

    // Process dependency file updates with enhanced release notes and file links
    const dependencyOnlyUpdates = dependencyFileUpdates.filter(depUpdate =>
      !packageJsonUpdates.some(pkgUpdate =>
        pkgUpdate.name.replace(/\s*\(dev\)$/, '').replace(/\s*\(peer\)$/, '').replace(/\s*\(optional\)$/, '') === depUpdate.name,
      ),
    )

    for (const update of dependencyOnlyUpdates) {
      // Handle special case: bun.sh -> bun.com
      const displayName = update.name === 'bun.sh' ? 'bun.com' : update.name

      body += `<details>\n`
      body += `<summary>${displayName}</summary>\n\n`

      // Use consistent version formatting with constraints
      const versionChange = this.formatVersionChange(update.currentVersion, update.newVersion)
        .replace(/`/g, '') // Remove backticks for clean display in details
      body += `**${versionChange}**\n\n`

      // Add file reference with link to the dependency file
      if (update.file) {
        const fileName = update.file.split('/').pop() || update.file
        const fileCell = this.config?.repository?.owner && this.config?.repository?.name
          ? `📁 **File**: [\`${fileName}\`](${this.repositoryFileUrl(update.file)})\n\n`
          : `📁 **File**: \`${fileName}\`\n\n`
        body += fileCell
      }

      // Add appropriate links based on package type
      if (update.name === 'bun.sh') {
        body += `🔗 **Release Notes**: [bun.sh](https://bun.sh)\n\n`
      }
      else if (update.name.includes('.org') || update.name.includes('.net') || update.name.includes('.com')) {
        // For domain-style packages, link to pkgx and try to provide the official site
        const domain = update.name.split('/')[0] || update.name
        body += `🔗 **Package Info**: [pkgx.com](https://pkgx.com/pkg/${encodeURIComponent(update.name)})\n\n`
        body += `🌐 **Official Site**: [${domain}](https://${domain})\n\n`
      }
      else {
        body += `🔗 **Package Info**: [pkgx.com](https://pkgx.com/pkg/${encodeURIComponent(update.name)})\n\n`
      }

      body += `</details>\n\n`
    }

    // Process Composer updates with simple release notes
    for (const update of uniqueComposerUpdates) {
      body += `<details>\n`
      body += `<summary>${update.name}</summary>\n\n`

      // Use consistent version formatting with constraints
      const versionChange = this.formatVersionChange(update.currentVersion, update.newVersion)
        .replace(/`/g, '') // Remove backticks for clean display in details
      body += `**${versionChange}**\n\n`

      body += `Visit [${update.name}](https://packagist.org/packages/${encodeURIComponent(update.name)}) on Packagist for more information.\n\n`
      body += `</details>\n\n`
    }

    // Process GitHub Actions updates with simple release notes (no duplicates)
    for (const update of uniqueGithubActionsUpdates) {
      body += `<details>\n`
      body += `<summary>${update.name}</summary>\n\n`

      // Use consistent version formatting with constraints
      const versionChange = this.formatVersionChange(update.currentVersion, update.newVersion)
        .replace(/`/g, '') // Remove backticks for clean display in details
      body += `**${versionChange}**\n\n`

      body += `Visit [${update.name}](${getGitHubServerUrl(this.config)}/${update.name}/releases) for release notes.\n\n`
      body += `</details>\n\n`
    }

    const releaseNotesSection = body.slice(releaseNotesStart).trim()
    body += `---\n\n`

    // Package statistics section (deduplicated)
    if (packageInfos.size > 0 || uniqueComposerUpdates.length > 0 || dependencyOnlyUpdates.length > 0 || uniqueGithubActionsUpdates.length > 0) {
      body += `### 📊 Package Statistics\n\n`

      // Stats for package.json updates
      for (const update of packageJsonUpdates) {
        const packageInfo = packageInfos.get(update.name)
        const info = packageInfo?.packageInfo
        if (info?.weeklyDownloads) {
          body += `- **${update.name}**: ${info.weeklyDownloads.toLocaleString()} weekly downloads\n`
        }
        else {
          // Fallback when download stats aren't available
          body += `- **${update.name}**: npm package with weekly downloads tracked on npmjs.com\n`
        }
      }

      // Stats for Composer updates (simplified)
      for (const update of uniqueComposerUpdates) {
        body += `- **${update.name}**: PHP package available on Packagist\n`
      }

      // Stats for dependency file updates (simplified, only for those not in package.json)
      for (const update of dependencyOnlyUpdates) {
        const displayName = update.name === 'bun.sh' ? 'bun.com' : update.name
        if (update.name === 'bun.sh') {
          body += `- **${displayName}**: Popular JavaScript runtime and package manager\n`
        }
        else {
          body += `- **${displayName}**: Available via pkgx package manager\n`
        }
      }

      // Stats for GitHub Actions updates (simplified, deduplicated)
      for (const update of uniqueGithubActionsUpdates) {
        body += `- **${update.name}**: GitHub Action for workflow automation\n`
      }

      body += `\n---\n\n`
    }

    return this.finalizeBody(body, group, releaseNotesSection)
  }

  /**
   * Append the configuration footer, enforce GitHub's body limit and attach
   * the metadata manifest.
   *
   * Shared by the normal path and the release-notes-disabled early return, so
   * both produce a body with a rebase checkbox and a readable manifest.
   *
   * @param body - Body accumulated so far
   * @param group - Update group the body describes
   * @param releaseNotes - Rendered release notes section, when enabled
   * @returns The finished pull request body
   */
  private finalizeBody(body: string, group: UpdateGroup, releaseNotes = ''): string {
    // A custom body template replaces the generated prose, but never the
    // manifest — rebase and auto-close read that back, so it is appended
    // below regardless of what the template produced.
    const template = this.config?.pullRequest?.bodyTemplate
    const rebaseCheckbox = ' - [ ] <!-- rebase-check -->If you want to rebase/retry this PR, check this box'

    if (template) {
      body = applyTemplate(template, {
        ...templateTokensForGroup(group, { title: this.generateTitle(group) }, this.config?.packages?.strategy),
        updatesTable: body,
        releaseNotes,
        footer: rebaseCheckbox,
      })

      // The rebase checkbox is how a maintainer asks for an update, so it is
      // restored even when a template leaves out the {footer} token.
      if (!body.includes('<!-- rebase-check -->'))
        body += `\n\n${rebaseCheckbox}\n`
    }
    else {
      // Configuration section
      body += `### Configuration\n\n`
      body += `📅 **Schedule**: Branch creation - At any time (no schedule defined), Automerge - At any time (no schedule defined).\n\n`
      body += `🚦 **Automerge**: Disabled by config. Please merge this manually once you are satisfied.\n\n`
      body += `♻ **Rebasing**: Whenever PR is behind base branch, or you tick the rebase/retry checkbox.\n\n`
      const ignoreText = group.updates.length === 1 ? 'this version again' : 'these versions again'
      body += `🔕 **Ignore**: Close this PR and you won't be reminded about ${ignoreText}. Reopen it to change your mind.\n\n`
      body += `---\n\n`
      body += `${rebaseCheckbox}\n\n`
      body += `---\n\n`
      body += `This PR was generated by [Buddy](https://github.com/stacksjs/buddy) 🤖`
    }

    // The manifest is what rebase and auto-close read back, so it is never a
    // truncation candidate: reserve its length first and truncate the prose
    // around it.
    const manifest = serializeGroupManifest(group)

    // Ensure PR body doesn't exceed GitHub's 65,536 character limit. The
    // rebase checkbox is reserved like the manifest: it sits near the end,
    // so truncating the prose used to cut it off, and a large group's PR
    // could then never be rebased by a person.
    const checkboxBlock = `---\n\n${rebaseCheckbox}\n\n`
    const MAX_BODY_LENGTH = 60000 - manifest.length - checkboxBlock.length // Leave some buffer
    if (body.length > MAX_BODY_LENGTH) {
      const truncatedBody = body.substring(0, MAX_BODY_LENGTH)
      const lastDetailsEnd = truncatedBody.lastIndexOf('</details>')
      if (lastDetailsEnd > 0) {
        // Truncate at the last complete details section
        body = `${truncatedBody.substring(0, lastDetailsEnd + 10)}\n\n---\n\n**Note**: This PR body was truncated due to GitHub's character limit. View the full details in the individual commits.\n\n`
      }
      else {
        body = `${truncatedBody}\n\n---\n\n**Note**: This PR body was truncated due to GitHub's character limit.\n\n`
      }
      body += checkboxBlock
      body += `This PR was generated by [Buddy](https://github.com/stacksjs/buddy) 🤖`
    }

    body += manifest

    this.log('✅ PR body generation complete', {
      bodyLength: body.length,
      hasNpmSection: body.includes('## 📦 npm Dependencies'),
      hasComposerSection: body.includes('## 🐘 PHP/Composer Dependencies'),
      hasSystemSection: body.includes('## 🔧 System Dependencies'),
      hasGitHubActionsSection: body.includes('## 🚀 GitHub Actions'),
      hasPackageTable: body.includes('| Package | Change | Age | Adoption | Passing | Confidence |'),
      hasReleaseNotes: body.includes('### Release Notes'),
      isSparse: body.length < 1000,
      sections: {
        hasNpmPackagesInSummary: body.includes('📦 NPM Packages'),
        hasComposerInSummary: body.includes('🐘 Composer Packages'),
        hasSystemInSummary: body.includes('🔧 System Dependencies'),
        hasGitHubActionsInSummary: body.includes('🚀 GitHub Actions'),
      },
    })

    if (body.length < 1000) {
      this.log('🚨 WARNING: Generated PR body appears sparse (under 1000 chars)!')
    }

    return body
  }

  /**
   * Extract repository name from GitHub URL
   */
  private getRepositoryName(repositoryUrl: string): string {
    try {
      const cleanUrl = repositoryUrl
        .replace(/^git\+/, '')
        .replace(/\.git$/, '')
        .replace(/^git:\/\//, 'https://')
        .replace(/^ssh:\/\/git@/, 'https://')
        .replace(/^git@github\.com:/, 'https://github.com/')

      const url = new URL(cleanUrl)
      const pathParts = url.pathname.split('/').filter(Boolean)

      if (pathParts.length >= 2) {
        return `${pathParts[0]}/${pathParts[1]}`
      }

      return repositoryUrl
    }
    catch {
      return repositoryUrl
    }
  }

  /**
   * Generate repository source URL for packages (Renovate style)
   */
  private getRepositorySourceUrl(repositoryUrl: string, packageName: string, ref: string = 'master'): string {
    try {
      const cleanUrl = repositoryUrl
        .replace(/^git\+/, '')
        .replace(/\.git$/, '')
        .replace(/^git:\/\//, 'https://')
        .replace(/^ssh:\/\/git@/, 'https://')
        .replace(/^git@github\.com:/, 'https://github.com/')

      const url = new URL(cleanUrl)

      // For DefinitelyTyped packages, use the types subdirectory
      if (packageName.startsWith('@types/') && url.pathname.includes('DefinitelyTyped')) {
        const typeName = packageName.replace('@types/', '')
        return `https://redirect.github.com/DefinitelyTyped/DefinitelyTyped/tree/${ref}/types/${typeName}`
      }

      // For regular GitHub repositories
      if (url.hostname === 'github.com') {
        return `${cleanUrl}/tree/${ref}`
      }

      // Fallback to repository URL
      return cleanUrl
    }
    catch {
      return repositoryUrl
    }
  }

  /**
   * Generate Composer source URL for packages (like npm)
   */
  private getComposerSourceUrl(repositoryUrl: string, packageName: string): string {
    try {
      const cleanUrl = repositoryUrl
        .replace(/^git\+/, '')
        .replace(/\.git$/, '')
        .replace(/^git:\/\//, 'https://')
        .replace(/^ssh:\/\/git@/, 'https://')
        .replace(/^git@github\.com:/, 'https://github.com/')

      const url = new URL(cleanUrl)

      // For DefinitelyTyped packages, use the types subdirectory
      if (packageName.startsWith('@types/') && url.pathname.includes('DefinitelyTyped')) {
        const typeName = packageName.replace('@types/', '')
        return `https://redirect.github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/${typeName}`
      }

      // For regular GitHub repositories
      if (url.hostname === 'github.com') {
        return `${cleanUrl}/tree/master` // Assuming master branch for source link
      }

      // Fallback to repository URL
      return cleanUrl
    }
    catch {
      return repositoryUrl
    }
  }

  /**
   * Generate a constraint-style version change (e.g., ^3.0 -> ^3.10.0)
   */
  private getConstraintStyleChange(currentVersion: string, newVersion: string): string {
    const cleanCurrent = currentVersion.trim().replace(/^v/i, '')
    const cleanNew = newVersion.trim().replace(/^v/i, '')

    // Preserve an existing constraint prefix without doubling `^`.
    const hasConstraint = /^(?:[~^><=]|!=)/.test(cleanCurrent)
    const currentConstraint = hasConstraint ? cleanCurrent : `^${cleanCurrent}`
    const newHasConstraint = /^(?:[~^><=]|!=)/.test(cleanNew)
    const newConstraint = newHasConstraint ? cleanNew : `^${cleanNew}`

    return `${currentConstraint} -> ${newConstraint}`
  }

  /**
   * Escape delimiters that would otherwise split a GitHub Markdown table row.
   */
  private escapeMarkdownTableValue(value: string): string {
    return value.replaceAll('|', '\\|').replaceAll(/\r?\n/g, ' ')
  }

  /**
   * Generate a redirect source URL for Composer packages (like npm)
   */
  private getComposerRedirectSourceUrl(repositoryUrl: string, packageName: string): string {
    try {
      const cleanUrl = repositoryUrl
        .replace(/^git\+/, '')
        .replace(/\.git$/, '')
        .replace(/^git:\/\//, 'https://')
        .replace(/^ssh:\/\/git@/, 'https://')
        .replace(/^git@github\.com:/, 'https://github.com/')

      const url = new URL(cleanUrl)

      // For DefinitelyTyped packages, use the types subdirectory
      if (packageName.startsWith('@types/') && url.pathname.includes('DefinitelyTyped')) {
        const typeName = packageName.replace('@types/', '')
        return `https://redirect.github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/${typeName}`
      }

      // For regular GitHub repositories, use redirect.github.com
      if (url.hostname === 'github.com') {
        const pathParts = url.pathname.split('/').filter(p => p)
        if (pathParts.length >= 2) {
          const owner = pathParts[0]
          const repo = pathParts[1]
          return `https://redirect.github.com/${owner}/${repo}`
        }
      }

      // Fallback to repository URL
      return cleanUrl
    }
    catch {
      return repositoryUrl
    }
  }

  /**
   * Clean and truncate release body content
   */
  private cleanReleaseBody(body: string): string {
    // Remove excessive whitespace and neutralize HTML comments / closing details tags
    // so third-party release notes cannot inject Buddy control markers (`<!-- rebase-check -->`)
    // or prematurely close the enclosing `<details>` block.
    let cleaned = body
      .replace(/\r\n/g, '\n')
      .replace(/<!--[\s\S]*?-->/g, '')
      // Escaped rather than removed: removing one opener can join the text
      // around it into another.
      .replace(/<!/g, '&lt;!')
      .replace(/<\/details\s*>/gi, '&lt;/details&gt;')
      .replace(/\n{3,}/g, '\n\n')
      .trim()

    // Sanitize @mentions to avoid pinging real users in PRs
    cleaned = this.sanitizeMentions(cleaned)

    // Sanitize GitHub issue/PR references to prevent spam notifications
    cleaned = this.sanitizeGitHubReferences(cleaned)

    // Limit to reasonable length for PR body (configurable, default: 1000)
    const maxLength = this.config?.releaseNotes?.maxBodyLength ?? 1000
    if (cleaned.length > maxLength) {
      let truncated = cleaned.substring(0, maxLength)
      // Close any unclosed triple-backtick code fence caused by mid-block truncation
      const fenceCount = (truncated.match(/```/g) ?? []).length
      if (fenceCount % 2 === 1)
        truncated += '\n```'
      cleaned = `${truncated}...\n\n*[View full release notes]*`
    }

    return cleaned
  }

  /**
   * Convert plain @mentions into non-pinging links.
   * Examples:
   *   @user -> [@user](https://github.com/user)
   * Avoids matching emails and things inside code fences.
   */
  private sanitizeMentions(text: string): string {
    // Protect fenced code blocks and inline code by temporarily replacing them
    const fences: string[] = []
    const placeholders: string[] = []

    // Replace fenced code blocks ```...``` with placeholders
    let protectedText = text.replace(/```[\s\S]*?```/g, (match) => {
      fences.push(match)
      return `__FENCE_PLACEHOLDER_${fences.length - 1}__`
    })

    // Replace inline code `...` with placeholders (do this after fences)
    protectedText = protectedText.replace(/`[^`\n]+`/g, (match) => {
      placeholders.push(match)
      return `__INLINE_CODE_PLACEHOLDER_${placeholders.length - 1}__`
    })

    // Replace plain @mentions not part of emails, scoped npm packages (`@types/node`),
    // or already-linked markdown labels (`[@alice](...)`).
    protectedText = protectedText.replace(/(?<![\w./[])@([A-Z0-9-]+)(?![A-Z0-9-/\]])/gi, (_m, user: string) => {
      // Strip '@' in rendered text to prevent any possibility of pings
      return `[${user}](https://github.com/${user})`
    })

    // Restore inline code placeholders
    protectedText = protectedText.replace(/__INLINE_CODE_PLACEHOLDER_(\d+)__/g, (_m, i: string) => placeholders[Number(i)])

    // Restore fenced code placeholders
    protectedText = protectedText.replace(/__FENCE_PLACEHOLDER_(\d+)__/g, (_m, i: string) => fences[Number(i)])

    return protectedText
  }

  /**
   * Sanitize GitHub issue/PR references to prevent spam notifications.
   * Converts references like #123 and GitHub URLs into non-linking text.
   * Examples:
   *   #123 -> `#123`
   *   fixes #456 -> fixes `#456`
   *   https://github.com/org/repo/pull/123 -> `org/repo#123`
   *   https://github.com/org/repo/issues/456 -> `org/repo#456`
   */
  private sanitizeGitHubReferences(text: string): string {
    // Check if sanitization is enabled (default: true)
    if (this.config?.releaseNotes?.sanitizeReferences === false) {
      return text
    }

    // Protect fenced code blocks and inline code by temporarily replacing them
    const fences: string[] = []
    const inlineCode: string[] = []

    // Replace fenced code blocks ```...``` with placeholders
    let protectedText = text.replace(/```[\s\S]*?```/g, (match) => {
      fences.push(match)
      return `__FENCE_PLACEHOLDER_${fences.length - 1}__`
    })

    // Replace inline code `...` with placeholders
    protectedText = protectedText.replace(/`[^`\n]+`/g, (match) => {
      inlineCode.push(match)
      return `__INLINE_CODE_PLACEHOLDER_${inlineCode.length - 1}__`
    })

    // Replace full GitHub issue/PR URLs with non-linking format
    // https://github.com/org/repo/pull/123 -> `org/repo#123`
    // https://github.com/org/repo/issues/456 -> `org/repo#456`
    protectedText = protectedText.replace(
      /https?:\/\/github\.com\/([^\s/)]+)\/([^\s/)]+)\/(?:pull|issues)\/(\d+)/g,
      (_match, owner: string, repo: string, num: string) => `\`${owner}/${repo}#${num}\``,
    )

    // Replace standalone issue/PR references #123 with backtick-wrapped version
    // This prevents GitHub from creating links/notifications
    // Negative lookbehind: don't match if preceded by `, [, or alphanumeric (URL, markdown link, or already wrapped)
    // Negative lookahead: don't match if followed by alphanumeric
    protectedText = protectedText.replace(/(?<![`\w[])#(\d+)(?!\d)/g, '`#$1`')

    // Restore inline code placeholders
    protectedText = protectedText.replace(/__INLINE_CODE_PLACEHOLDER_(\d+)__/g, (_m, i: string) => inlineCode[Number(i)])

    // Restore fenced code placeholders
    protectedText = protectedText.replace(/__FENCE_PLACEHOLDER_(\d+)__/g, (_m, i: string) => fences[Number(i)])

    return protectedText
  }

  /**
   * Generate custom PR templates
   */
  generateCustomTemplate(
    group: UpdateGroup,
    template: string,
    variables: Record<string, string> = {},
  ): string {
    let result = template

    // Default variables
    const defaultVars = {
      '{title}': this.generateTitle(group),
      '{package_count}': group.updates.length.toString(),
      '{update_type}': group.updateType,
      '{packages}': group.updates.map(u => u.name).join(', '),
      '{date}': new Date().toISOString().split('T')[0],
    }

    // Replace variables literally (avoiding RegExp metacharacter & `$` replacement pitfalls)
    const allVars = { ...defaultVars, ...variables }
    for (const [key, value] of Object.entries(allVars)) {
      if (key)
        result = result.replaceAll(key, () => value)
    }

    return result
  }

  /**
   * Format version change preserving constraint prefixes
   */
  private formatVersionChange(currentVersion: string, newVersion: string): string {
    // Only preserve actual version constraint/v prefixes when both versions look numeric,
    // so GitHub Action commit SHAs (`a1b2c3d -> def4567`) and named Docker tags are never mangled.
    const constraintMatch = currentVersion.match(/^((?:>=|<=|[~^><=])v?|v)(\d.*)$/i)
    if (constraintMatch && /^(?:>=|<=|[~^><=])?v?\d/i.test(newVersion)) {
      const constraintPrefix = constraintMatch[1]
      const cleanCurrent = constraintMatch[2]
      const cleanNew = newVersion.replace(/^(?:>=|<=|[~^><=])?v?/i, '')
      return `\`${constraintPrefix}${cleanCurrent}\` → \`${constraintPrefix}${cleanNew}\``
    }

    // No numeric constraint prefix, display as-is
    return `\`${currentVersion}\` → \`${newVersion}\``
  }

  /**
   * Generate a description of the version change
   */
  private getVersionChangeDescription(currentVersion: string, newVersion: string, updateType: 'major' | 'minor' | 'patch'): string {
    const descriptions = {
      major: '🔴 Breaking changes possible',
      minor: '🟡 New features added',
      patch: '🟢 Bug fixes & patches',
    }
    return descriptions[updateType]
  }
}
