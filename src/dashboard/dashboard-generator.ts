import type { Drift } from '../scanner/resolution-drift'
import type { DashboardData, DeprecatedDependency, PackageFile, PullRequest, UnmanagedVersion, VulnerableDependency } from '../types'
import { parseManifest } from '../pr/pr-manifest'
import { DASHBOARD_MARKER } from './find-dashboard'
import { truncateMarkdown } from '../utils/markdown'
import { buildSuggestedOverrides, formatVulnerableDependenciesTable } from '../utils/security-format'

/** GitHub refuses an issue over 65,536 characters. This leaves room for the waiting updates. */
const MAX_BODY_LENGTH = 58_000

export class DashboardGenerator {
  /**
   * Generate the dependency dashboard content
   */
  generateDashboard(data: DashboardData, options: {
    showOpenPRs?: boolean
    showDetectedDependencies?: boolean
    showDeprecatedDependencies?: boolean
    showVulnerableDependencies?: boolean
    /** Per-ecosystem toggles within the detected-dependencies section */
    includePackageJson?: boolean
    includeDependencyFiles?: boolean
    includeGitHubActions?: boolean
    bodyTemplate?: string
  } = {}): { title: string, body: string } {
    const {
      showOpenPRs = true,
      showDetectedDependencies = true,
      showDeprecatedDependencies = true,
      showVulnerableDependencies = true,
      includePackageJson = true,
      includeDependencyFiles = true,
      includeGitHubActions = true,
      bodyTemplate,
    } = options

    const title = 'Dependency Dashboard'

    if (bodyTemplate) {
      // The checkboxes are how the dashboard is used, and the marker how Buddy
      // finds it again, so neither depends on the template.
      const body = [
        this.applyTemplate(bodyTemplate, data).trimEnd(),
        showOpenPRs && data.openPRs.length > 0 ? this.generateOpenPRsSection(data.openPRs).trimEnd() : '',
        this.generateFooter(),
      ]
      return { title, body: body.filter(Boolean).join('\n\n') }
    }

    let body = this.generateDefaultHeader(data)

    // Vulnerabilities outrank everything else on the dashboard — they are the
    // one item a maintainer may need to act on today.
    if (showVulnerableDependencies && data.securityCheckIncomplete)
      body += `> [!WARNING]\n> The security check could not finish, so vulnerabilities may be missing here: ${this.quote(data.securityCheckIncomplete)}\n\n`

    if (showVulnerableDependencies && data.vulnerableDependencies && data.vulnerableDependencies.length > 0) {
      body += this.generateVulnerableDependenciesSection(data.vulnerableDependencies)
    }

    // Show deprecated dependencies warning next (like Renovate)
    if (showDeprecatedDependencies && data.deprecatedDependencies && data.deprecatedDependencies.length > 0) {
      body += this.generateDeprecatedDependenciesSection(data.deprecatedDependencies)
    }

    if (showOpenPRs && data.openPRs.length > 0) {
      body += this.generateOpenPRsSection(data.openPRs)
    }

    // Capped packages come after the open PRs: unlike everything above them,
    // no pull request here can fix one.
    if (data.cappedDependencies && data.cappedDependencies.length > 0) {
      body += this.generateCappedDependenciesSection(data.cappedDependencies)
    }

    if (data.unmanagedVersions && data.unmanagedVersions.length > 0)
      body += this.generateUnmanagedSection(data.unmanagedVersions)

    if (showDetectedDependencies) {
      // The three `include*` toggles were declared, documented in the defaults
      // table, and read by nothing — every ecosystem was always listed.
      const detected = this.generateDetectedDependenciesSection({
        packageJson: includePackageJson ? data.detectedDependencies.packageJson : [],
        dependencyFiles: includeDependencyFiles ? data.detectedDependencies.dependencyFiles : [],
        githubActions: includeGitHubActions ? data.detectedDependencies.githubActions : [],
      })
      // The long, least urgent part gives way first. A section cut to nothing says nothing.
      const room = Math.max(2000, MAX_BODY_LENGTH - body.length)
      body += truncateMarkdown(detected, room, '*Shortened: an issue has no room for the whole list.*\n\n')
    }

    // The boxes and the marker at the end are how the dashboard works.
    body = truncateMarkdown(body, MAX_BODY_LENGTH, '*Shortened to fit an issue. `buddy audit` and `buddy scan` list everything.*\n\n')
    return { title, body: `${body}${this.generateFooter()}` }
  }

  /**
   * Generate the default header section
   */
  private generateDefaultHeader(_data: DashboardData): string {
    // const portalUrl = `https://developer.mend.io/github/${data.repository.owner}/${data.repository.name}`

    return `This issue lists Buddy updates and detected dependencies. Read the [Dependency Dashboard](https://buddy.sh/features/dependency-dashboard) docs to learn more.

`
  }

  /**
   * Sanitize text to prevent GitHub from creating issue/PR reference links
   * that could trigger notifications
   */
  private sanitizeReferences(text: string): string {
    // Wrap standalone #123 references in backticks to prevent GitHub linking
    return text.replace(/(?<![`\w])#(\d+)(?!\d)/g, '`#$1`')
  }

  /**
   * Convert `pr.url` to a relative pull link ONLY if it really is a github.com
   * PR URL whose path looks like `/owner/repo/pull/<number>`. Returns null for
   * anything else so the caller can fall back to the raw URL safely.
   */
  private toRelativePrUrl(url: string, prNumber: number): string | null {
    try {
      const parsed = new URL(url)
      if (parsed.hostname !== 'github.com')
        return null
      // Path must end with /pull/<prNumber> for some owner/repo pair
      const match = parsed.pathname.match(/^\/[^/]+\/[^/]+\/pull\/(\d+)$/)
      if (!match || Number(match[1]) !== prNumber)
        return null
      return `../pull/${prNumber}`
    }
    catch {
      return null
    }
  }

  /**
   * Generate the capped dependencies section.
   *
   * These packages are already at the newest version every declared range
   * allows, so they are listed with the declaration responsible rather than
   * offered as an update.
   */
  private generateCappedDependenciesSection(capped: Drift[]): string {
    let section = `## Capped dependencies

The following packages are held below their latest version by a range declared elsewhere in the dependency tree. Updating this repository cannot move them — the constraint has to be widened where it is declared.

| Package | Installed | Reachable | Latest | Capped by |
|---|---|---|---|---|
`

    for (const drift of capped) {
      const cappedBy = drift.capping
        .map(declaration => `\`${this.escapeTableCell(this.sanitizeReferences(declaration.by))}\` (\`${this.escapeTableCell(declaration.range)}\`)`)
        .join(', ')

      section += `| \`${this.escapeTableCell(this.sanitizeReferences(drift.name))}\` | \`${this.escapeTableCell(drift.installed)}\` | \`${this.escapeTableCell(drift.reachable)}\` | \`${this.escapeTableCell(drift.latest)}\` | ${cappedBy} |\n`
    }

    return `${section}\n`
  }

  /** Versions somebody has to keep up by hand. */
  private generateUnmanagedSection(versions: UnmanagedVersion[]): string {
    const shown = versions.slice(0, 50)
    const items = shown.map(({ file, name, version }) => ` - ${this.quote(name)} ${this.quote(version)} in ${this.quote(file)}`)
    if (versions.length > shown.length)
      items.push(` - and ${versions.length - shown.length} more`)
    return `## Not updated by Buddy

Buddy does not write to these places yet, so their versions are yours to keep up.

${items.join('\n')}

`
  }

  /**
   * Generate the Open PRs section
   */
  private generateOpenPRsSection(openPRs: PullRequest[]): string {
    let section = `## Open

The following updates have all been created. To force a retry/rebase of any, click on a checkbox below.

`

    for (const pr of openPRs) {
      // Extract package names from PR title or body if possible
      const packageInfo = this.extractPackageInfo(pr)

      // Sanitize branch name before embedding in an HTML comment. git allows a
      // lot of characters in refs; `-->` would close the comment and let the
      // rest of the branch name render as markdown/HTML. Valid ref characters
      // never include `<`, `>`, or whitespace, so stripping these is safe.
      const rebaseBranch = pr.head.replace(/[<>\s]|-->/g, '')

      // Build the relative URL only when pr.url is a real github.com PR link
      // for THIS repo. A simple `.includes()` check accepts attacker-controlled
      // URLs that happen to contain the substring (e.g. `?x=github.com/pull/1`).
      const relativeUrl = this.toRelativePrUrl(pr.url, pr.number) ?? pr.url

      // Sanitize PR title to prevent #123 references or markdown brackets from breaking links
      const sanitizedTitle = this.sanitizeReferences(pr.title)
        .replace(/[\r\n]+/g, ' ')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]')
      const safeUrl = relativeUrl.replace(/\)/g, '%29').replace(/\s+/g, '%20')

      section += ` - [ ] <!-- rebase-branch=${rebaseBranch} -->[${sanitizedTitle}](${safeUrl})`

      // Show clean package names like Renovate does (without version info)
      if (packageInfo.length > 0) {
        section += ` (\`${packageInfo.join('`, `')}\`)`
      }

      section += '\n'
    }

    // Add the "rebase all open PRs" checkbox like Renovate
    section += ` - [ ] <!-- rebase-all-open-prs -->**Click on this checkbox to rebase all open PRs at once**\n`

    section += '\n'
    return section
  }

  /**
   * Generate the Detected Dependencies section
   */
  private generateDetectedDependenciesSection(dependencies: {
    packageJson: PackageFile[]
    dependencyFiles: PackageFile[]
    githubActions: PackageFile[]
  }): string {
    let section = `## Detected dependencies

`

    // Package.json dependencies
    if (dependencies.packageJson.length > 0) {
      section += this.generatePackageJsonSection(dependencies.packageJson)
    }

    // Composer dependencies (separate from other dependency files)
    const composerFiles = dependencies.dependencyFiles.filter(file =>
      file.path === 'composer.json' || file.path.endsWith('/composer.json'),
    )

    // Split project composer.json files from vendor/ composer.json files
    const isVendorComposer = (filePath: string): boolean => /(?:^|\/)vendor\//.test(filePath)
    const rootComposerFiles = composerFiles.filter(file => !isVendorComposer(file.path))
    const vendorComposerFiles = composerFiles.filter(file => isVendorComposer(file.path))

    if (rootComposerFiles.length > 0) {
      section += this.generateComposerSection(rootComposerFiles)
    }

    // GitHub Actions
    if (dependencies.githubActions.length > 0) {
      section += this.generateGitHubActionsSection(dependencies.githubActions)
    }

    // Other dependency files (excluding composer.json files which are handled above)
    const otherDependencyFiles = dependencies.dependencyFiles.filter(file =>
      !file.path.endsWith('/composer.json') && file.path !== 'composer.json',
    )

    if (otherDependencyFiles.length > 0 || vendorComposerFiles.length > 0) {
      section += this.generateDependencyFilesSection([...otherDependencyFiles, ...vendorComposerFiles])
    }

    return section
  }

  /**
   * Generate the package.json section
   */
  private generatePackageJsonSection(packageFiles: PackageFile[]): string {
    let section = `<details><summary>npm</summary>
<blockquote>

`

    for (const file of packageFiles) {
      const fileName = packageFiles.length > 1 ? file.path : (file.path.split('/').pop() || file.path)
      section += `<details><summary>${fileName}</summary>

`

      // Group dependencies by type (including engines and workspace catalogs)
      const depsByType = {
        dependencies: file.dependencies.filter(d => d.type === 'dependencies'),
        devDependencies: file.dependencies.filter(d => d.type === 'devDependencies'),
        peerDependencies: file.dependencies.filter(d => d.type === 'peerDependencies'),
        optionalDependencies: file.dependencies.filter(d => d.type === 'optionalDependencies'),
        engines: file.dependencies.filter(d => d.type === 'engines'),
        catalog: file.dependencies.filter(d => d.type === 'catalog'),
      }

      for (const [_type, deps] of Object.entries(depsByType)) {
        if (deps.length > 0) {
          for (const dep of deps) {
            section += ` - \`${dep.name} ${dep.currentVersion}\`\n`
          }
        }
      }

      section += `
</details>

`
    }

    section += `</blockquote>
</details>

`

    return section
  }

  /**
   * Generate the GitHub Actions section
   */
  private generateGitHubActionsSection(actionFiles: PackageFile[]): string {
    let section = `<details><summary>github-actions</summary>
<blockquote>

`

    for (const file of actionFiles) {
      section += `<details><summary>${file.path}</summary>

`

      // Deduplicate actions within this file
      const uniqueActions = new Map<string, { name: string, currentVersion: string }>()

      for (const action of file.dependencies) {
        const key = `${action.name}@${action.currentVersion}`
        if (!uniqueActions.has(key)) {
          uniqueActions.set(key, {
            name: action.name,
            currentVersion: action.currentVersion,
          })
        }
      }

      // Output unique actions
      for (const action of uniqueActions.values()) {
        section += ` - \`${action.name} ${action.currentVersion}\`\n`
      }

      section += `
</details>

`
    }

    section += `</blockquote>
</details>

`

    return section
  }

  /**
   * Generate dependency files section
   */
  private generateDependencyFilesSection(dependencyFiles: PackageFile[]): string {
    let section = `<details><summary>dependency-files</summary>
<blockquote>

`

    for (const file of dependencyFiles) {
      section += `<details><summary>${file.path}</summary>

`

      for (const dep of file.dependencies) {
        section += ` - \`${dep.name} ${dep.currentVersion}\`\n`
      }

      section += `
</details>

`
    }

    section += `</blockquote>
</details>

`

    return section
  }

  /**
   * Generate the Composer section
   */
  private generateComposerSection(composerFiles: PackageFile[]): string {
    let section = `<details><summary>composer</summary>
<blockquote>

`

    for (const file of composerFiles) {
      const fileName = file.path.split('/').pop() || file.path
      section += `<details><summary>${fileName}</summary>

`

      // Group dependencies by type (require, require-dev)
      const depsByType = {
        'require': file.dependencies.filter(d => d.type === 'require'),
        'require-dev': file.dependencies.filter(d => d.type === 'require-dev'),
      }

      for (const [_type, deps] of Object.entries(depsByType)) {
        if (deps.length > 0) {
          for (const dep of deps) {
            section += ` - \`${dep.name} ${dep.currentVersion}\`\n`
          }
        }
      }

      section += `
</details>

`
    }

    section += `</blockquote>
</details>

`

    return section
  }

  /**
   * Generate the vulnerable dependencies section.
   *
   * Rendered above everything else so a maintainer opening the dashboard sees
   * outstanding advisories before any routine version bump.
   */
  private generateVulnerableDependenciesSection(vulnerable: VulnerableDependency[]): string {
    let critical = 0
    let high = 0
    let moderate = 0
    let low = 0
    let direct = 0
    let transitive = 0

    for (const entry of vulnerable) {
      if (entry.isTransitive)
        transitive++
      else
        direct++
      for (const adv of entry.advisories) {
        if (adv.severity === 'critical')
          critical++
        else if (adv.severity === 'high')
          high++
        else if (adv.severity === 'moderate')
          moderate++
        else
          low++
      }
    }

    const total = critical + high + moderate + low
    const breakdown = [
      critical > 0 ? `🔴 ${critical} critical` : null,
      high > 0 ? `🟠 ${high} high` : null,
      moderate > 0 ? `🟡 ${moderate} moderate` : null,
      low > 0 ? `⚪ ${low} low` : null,
    ].filter(Boolean).join(' · ')

    let section = `> [!CAUTION]\n`
    section += `> ${total} known ${total === 1 ? 'vulnerability affects' : 'vulnerabilities affect'} ${vulnerable.length} ${vulnerable.length === 1 ? 'dependency' : 'dependencies'} (${breakdown}; ${direct} direct, ${transitive} transitive).\n\n`
    section += formatVulnerableDependenciesTable(vulnerable)

    const snippet = buildSuggestedOverrides(vulnerable)
    if (Object.keys(snippet).length > 0) {
      section += `<details>\n<summary>Suggested transitive remediation (<code>package.json</code> overrides)</summary>\n\n`
      section += `\`\`\`json\n${JSON.stringify({ overrides: snippet }, null, 2)}\n\`\`\`\n\n`
      section += `Or run \`buddy audit --fix\` to apply these overrides automatically.\n`
      section += `</details>\n\n`
    }

    return section
  }

  /**
   * Generate the deprecated dependencies section
   */
  private generateDeprecatedDependenciesSection(deprecatedDependencies: DeprecatedDependency[]): string {
    let section = `> [!WARNING]
> These dependencies are deprecated and should be updated to avoid potential security risks and compatibility issues.

| Datasource | Name | What to do |
|------------|------|------------|
`

    for (const dep of deprecatedDependencies) {
      const nameDisplay = `\`${this.escapeTableCell(dep.name)}\``
      const advice = dep.deprecationMessage ?? (dep.suggestedReplacement ? `Use ${dep.suggestedReplacement} instead` : 'Look for a maintained alternative')

      section += `| ${this.escapeTableCell(dep.datasource)} | ${nameDisplay} | ${this.quote(advice)} |\n`
    }

    section += '\n'
    return section
  }

  /**
   * Generate the footer section
   */
  private generateFooter(): string {
    return `---

- [ ] <!-- manual job -->Check this box to trigger a request for Buddy to run again on this repository

${DASHBOARD_MARKER}
`
  }

  /** Text from a registry or an error, on one line and without effect as Markdown. */
  private quote(text: string): string {
    const line = text.replace(/\s+/g, ' ').replace(/`/g, '\'').trim()
    return `\`${this.escapeTableCell(line.length > 300 ? `${line.slice(0, 299)}…` : line)}\``
  }

  private escapeTableCell(value: string): string {
    return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
  }

  /**
   * Extract package names from PR title or body (like Renovate does)
   */
  private extractPackageInfo(pr: PullRequest): string[] {
    const body = pr.body ?? ''
    const manifest = parseManifest(body)
    if (manifest && manifest.updates.length > 0) {
      return [...new Set(manifest.updates.map(update => update.name))]
    }

    const packages: string[] = []

    // Pattern 1: Extract from common dependency update titles
    // Examples: "chore(deps): update dependency react to v18"
    //           "chore(deps): update all non-major dependencies"
    //           "update @types/node to v20"
    //           "update require-dev phpunit/phpunit to v12" (Renovate)
    //           "update require symfony/console to v7" (Renovate)
    const titlePatterns = [
      /update.*?dependency\s+(\S+)/i,
      /update\s+require(?:-dev)?\s+(\S+)\s+to\s+v?\d+/i, // Renovate format: "update require-dev package to v12"
      /update\s+(\S+)\s+to\s+v?\d+/i,
      /bump\s+(\S+)\s+from/i,
      /chore\(deps\):\s*update\s+dependency\s+(\S+)/i, // More specific chore(deps) pattern
    ]

    for (const pattern of titlePatterns) {
      const match = pr.title.match(pattern)
      if (match && match[1] && !packages.includes(match[1])) {
        packages.push(match[1])
      }
    }

    // Pattern 2: Extract from table format in PR body - handle all table sections
    // Look for different table types: npm Dependencies, Launchpad/pkgx Dependencies, GitHub Actions

    // Split the body into sections and process each table
    const tableSections = [
      // npm Dependencies table
      { name: 'npm', pattern: /### npm Dependencies[\s\S]*?(?=###|\n\n---|$)/i },
      // Launchpad/pkgx Dependencies table
      { name: 'pkgx', pattern: /### Launchpad\/pkgx Dependencies[\s\S]*?(?=###|\n\n---|$)/i },
      // GitHub Actions table
      { name: 'actions', pattern: /### GitHub Actions[\s\S]*?(?=###|\n\n---|$)/i },
    ]

    for (const section of tableSections) {
      const sectionMatch = body.match(section.pattern)
      if (sectionMatch) {
        const sectionContent = sectionMatch[0]

        // Extract package names from this section's table
        const tableRowMatches = sectionContent.match(/\|\s*\[([^\]]+)\]\([^)]+\)\s*\|/g)
        if (tableRowMatches) {
          for (const match of tableRowMatches) {
            const packageMatch = match.match(/\|\s*\[([^\]]+)\]/)
            if (packageMatch && packageMatch[1]) {
              const packageName = packageMatch[1].trim()

              // Check if this looks like a version string - if so, try to extract package name from URL
              if (packageName.includes('`') && packageName.includes('->')) {
                // This is a version string like "`1.2.17` -> `1.2.19`"
                // Try to extract the package name from the URL
                const urlMatch = match.match(/\]\(([^)]+)\)/)
                if (urlMatch && urlMatch[1]) {
                  const url = urlMatch[1]

                  // Extract package name from Renovate diff URLs like:
                  // https://renovatebot.com/diffs/npm/%40types%2Fbun/1.2.17/1.2.19
                  // https://renovatebot.com/diffs/npm/cac/6.7.13/6.7.14
                  const diffUrlMatch = url.match(/\/diffs\/npm\/([^/]+)\//)
                  if (diffUrlMatch && diffUrlMatch[1]) {
                    // Decode URL encoding like %40types%2Fbun -> @types/bun
                    let extractedPackage = diffUrlMatch[1]
                    try {
                      extractedPackage = decodeURIComponent(diffUrlMatch[1])
                    }
                    catch {
                      // Malformed percent-encoding — keep raw segment safely.
                    }

                    if (extractedPackage && extractedPackage.length > 1 && !packages.includes(extractedPackage)) {
                      packages.push(extractedPackage)
                    }
                  }
                }
                continue // Skip the normal processing for version strings
              }

              // Normal processing for direct package names
              // Skip if it's a URL, badge, or contains special characters
              // CRITICAL: Skip version strings like "`1.2.17` -> `1.2.19`"
              if (!packageName.includes('://')
                && !packageName.includes('Compare Source')
                && !packageName.includes('badge')
                && !packageName.includes('!')
                && !packageName.startsWith('[![')
                && !packageName.includes('`') // Skip anything with backticks (version strings)
                && !packageName.includes('->') // Skip version arrows
                && !packageName.includes(' -> ') // Skip spaced version arrows
                && !packageName.match(/^\d+\.\d+/) // Skip version numbers
                && !packageName.includes(' ') // Package names shouldn't have spaces
                && packageName.length > 0
                && !packages.includes(packageName)) {
                packages.push(packageName)
              }
            }
          }
        }
      }
    }

    // Pattern 3: Extract from PR body - look for package names in backticks (avoid table content)
    // This handles cases where the title doesn't contain specific package names
    // but the body lists them like: `@types/bun`, `cac`, `ts-pantry`
    if (packages.length < 3) { // Allow backtick extraction to supplement table extraction
      const bodyMatches = body.match(/`([^`]+)`/g)
      if (bodyMatches) {
        for (const match of bodyMatches) {
          let packageName = match.replace(/`/g, '').trim()

          // Skip anything that looks like version information
          if (packageName.includes('->')
            || packageName.includes(' -> ')
            || packageName.includes('` -> `')
            || packageName.match(/^\d+\.\d+/) // Starts with version number
            || packageName.match(/^v\d+/) // Version tags
            || packageName.match(/[\d.]+\s*->\s*[\d.]+/) // Version arrows
            || packageName.match(/^[\d.]+$/) // Pure version numbers like "1.2.17"
            || packageName.match(/^\d+\.\d+\.\d+/) // Semver patterns
            || packageName.match(/^\d+\.\d+\.\d+\./) // Longer version patterns
            || packageName.match(/^\^?\d+\.\d+/) // Version ranges like "^1.2.3"
            || packageName.match(/^~\d+\.\d+/) // Tilde version ranges
            || packageName.includes('://') // URLs with protocol
            || packageName.includes('Compare Source')
            || packageName.includes('badge')
            || packageName.includes(' ')) { // Package names shouldn't have spaces
            continue
          }

          // Clean up the package name - take first part only
          packageName = packageName.split(',')[0].trim()

          // Only include if it looks like a valid package/dependency name
          if (packageName
            && packageName.length > 1
            && !packages.includes(packageName)
            && (
          // Must match one of these patterns for valid package names:
              packageName.startsWith('@') // Scoped packages like @types/node
              || packageName.includes('/') // GitHub actions like actions/checkout
              || packageName.match(/^[a-z][a-z0-9.-]*$/i) // Simple package names like lodash, ts-pantry, bun.com
            )) {
            packages.push(packageName)
          }
        }
      }
    }

    // NO LIMIT - return all packages like Renovate does
    return packages
  }

  /**
   * Apply custom template
   */
  private applyTemplate(template: string, data: DashboardData): string {
    return template
      .replace(/\{\{repository\.owner\}\}/g, data.repository.owner)
      .replace(/\{\{repository\.name\}\}/g, data.repository.name)
      .replace(/\{\{openPRs\.count\}\}/g, data.openPRs.length.toString())
      .replace(/\{\{lastUpdated\}\}/g, data.lastUpdated.toISOString())
      .replace(/\{\{detectedDependencies\.packageJson\.count\}\}/g, data.detectedDependencies.packageJson.length.toString())
      .replace(/\{\{detectedDependencies\.githubActions\.count\}\}/g, data.detectedDependencies.githubActions.length.toString())
      .replace(/\{\{detectedDependencies\.dependencyFiles\.count\}\}/g, data.detectedDependencies.dependencyFiles.length.toString())
  }
}
