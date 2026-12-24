import type { Dependency, PackageFile, PackageUpdate } from '../types'
import process from 'node:process'
import { getGitHubApiUrl } from './endpoints'
import { fetchWithTimeout } from './http'
import { getDefaultLogger } from './logger'

/**
 * Check if a file path is a GitHub Actions workflow file
 */
export function isGitHubActionsFile(filePath: string): boolean {
  const normalizedPath = filePath.replace(/\\/g, '/')
  return normalizedPath.includes('.github/workflows/') && (normalizedPath.endsWith('.yml') || normalizedPath.endsWith('.yaml'))
}

/**
 * Parse a GitHub Actions workflow file to extract action dependencies
 */
export async function parseGitHubActionsFile(filePath: string, content: string): Promise<PackageFile | null> {
  try {
    if (!isGitHubActionsFile(filePath)) {
      return null
    }

    const dependencies: Dependency[] = []

    // Parse YAML-like structure to find action uses
    const lines = content.split('\n')

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      const trimmed = line.trim()

      // Look for "uses:" declarations (both direct and in array items)
      // Matches: "uses:" or "- uses:"
      const usesMatch = trimmed.match(/^-?\s*uses:\s*(.+)/)
      if (usesMatch) {
        // Split inline comment BEFORE splitting `@` so `@` inside a comment
        // (e.g. `# contact @team`) never breaks action@version parsing.
        const [rawRefPart, ...commentParts] = usesMatch[1].split('#')
        const actionRef = rawRefPart.trim().replace(/[\u0027\u0022`]/g, '')

        // Skip local actions (starting with ./) and docker actions
        if (actionRef.startsWith('./') || actionRef.startsWith('docker://')) {
          continue
        }

        // Parse action@version format
        const atIndex = actionRef.indexOf('@')
        if (atIndex > 0) {
          const actionName = actionRef.slice(0, atIndex).trim()
          const version = actionRef.slice(atIndex + 1).trim()

          // Skip if action name or version is empty
          if (!actionName || !version) {
            continue
          }

          const actionDep: Dependency = {
            name: actionName,
            currentVersion: version,
            type: 'github-actions' as const,
            file: filePath,
          }

          // A SHA pin's version lives in its comment (`@<sha> # v1.2.3`). Kept
          // so the update check compares versions rather than a SHA against a
          // tag, which never match and would rewrite the pin to a mutable tag.
          if (isCommitSha(version)) {
            const pinnedVersion = commentParts.join('#').trim().split(/\s+/)[0]
            actionDep.metadata = pinnedVersion ? { pinnedSha: version, pinnedVersion } : { pinnedSha: version }
          }

          // Only add if we don't already have this action@version combination for this file
          const existing = dependencies.find(dep =>
            dep.name === actionDep.name
            && dep.currentVersion === actionDep.currentVersion,
          )

          if (!existing) {
            dependencies.push(actionDep)
          }
        }
      }
    }

    // const fileName = filePath.split('/').pop() || ''

    return {
      path: filePath,
      type: 'github-actions',
      content,
      dependencies,
    }
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to parse GitHub Actions file ${filePath}:`, error)
    return null
  }
}

/** A full 40-character commit SHA, the only immutable way to pin an action. */
export function isCommitSha(ref: string): boolean {
  return /^[0-9a-f]{40}$/i.test(ref)
}

/**
 * Whether a ref names a version (`v4`, `1.2.3`) rather than a branch.
 *
 * `rust-toolchain@stable` and `@main` follow whatever they point at. Moving
 * one to a version tag would change what the workflow asks for.
 */
export function isVersionRef(ref: string): boolean {
  return /^v?\d+(?:\.\d+){0,2}(?:[-+][\w.-]+)?$/i.test(ref)
}

/** `v1.2.3` and `1.2.3` name the same release. */
export function sameActionVersion(a: string, b: string): boolean {
  return a.replace(/^v/i, '') === b.replace(/^v/i, '')
}

/**
 * Update action versions in a GitHub Actions workflow file
 */
export async function updateGitHubActionsFile(
  filePath: string,
  content: string,
  updates: PackageUpdate[],
): Promise<string> {
  try {
    if (!isGitHubActionsFile(filePath)) {
      return content
    }

    let updatedContent = content

    for (const update of updates) {
      // Clean action name (remove any extra info)
      const cleanActionName = update.name.replace(/\s*\(.*\)$/, '')

      const escapedName = cleanActionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const escapedVersion = update.currentVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

      // A SHA pin moves to the commit the new tag names, and its comment to
      // the tag, so the reference stays immutable. Anchored to line start so
      // commented-out `# uses:` lines are never touched, preserving CRLF.
      if (update.resolved?.sha) {
        const pinPattern = new RegExp(
          `^([ \\t]*(?:-\\s*)?uses:\\s*[\\u0022\\u0027]?)(${escapedName})@(${escapedVersion})([\\u0022\\u0027]?)(?=$|[\\s#\\r\\n])([ \\t]*#[^\\r\\n]*)?`,
          'gm',
        )
        updatedContent = updatedContent.replace(pinPattern, `$1$2@${update.resolved.sha}$4 # ${update.newVersion}`)
        continue
      }

      // Create regex to match the action usage
      // Anchored to line start so `# uses:` comments are never rewritten,
      // and bounded so bumping `@v4` never corrupts `@v4.2.0` into `@v5.2.0`.
      const actionPattern = new RegExp(
        `^([ \\t]*(?:-\\s*)?uses:\\s*[\\u0022\\u0027]?)(${escapedName})@(${escapedVersion})([\\u0022\\u0027]?)(?=$|[\\s#\\r\\n])`,
        'gm',
      )

      updatedContent = updatedContent.replace(
        actionPattern,
        `$1$2@${update.newVersion}$4`,
      )
    }

    return updatedContent
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to update GitHub Actions file ${filePath}:`, error)
    return content
  }
}

/**
 * Generate file changes for GitHub Actions workflow files
 */
export async function generateGitHubActionsUpdates(
  updates: PackageUpdate[],
  projectPath?: string,
): Promise<Array<{ path: string, content: string, type: 'update' }>> {
  const fileUpdates: Array<{ path: string, content: string, type: 'update' }> = []

  // Group updates by file
  const updatesByFile = new Map<string, PackageUpdate[]>()

  for (const update of updates) {
    if (isGitHubActionsFile(update.file)) {
      if (!updatesByFile.has(update.file)) {
        updatesByFile.set(update.file, [])
      }
      updatesByFile.get(update.file)!.push(update)
    }
  }

  // Process each file
  const fs = await import('node:fs')
  const nodePath = await import('node:path')
  for (const [filePath, actionUpdates] of updatesByFile) {
    try {
      const fullPath = projectPath && !nodePath.isAbsolute(filePath)
        ? nodePath.resolve(projectPath, filePath)
        : filePath
      if (fs.existsSync(fullPath)) {
        const currentContent = fs.readFileSync(fullPath, 'utf-8')
        const updatedContent = await updateGitHubActionsFile(filePath, currentContent, actionUpdates)

        if (updatedContent !== currentContent) {
          fileUpdates.push({
            path: filePath,
            content: updatedContent,
            type: 'update',
          })
        }
      }
    }
    catch (error) {
      getDefaultLogger().warn(`Failed to generate updates for GitHub Actions file ${filePath}:`, error)
    }
  }

  return fileUpdates
}

/**
 * The commit a tag of an action's repository points at, so a SHA pin can move
 * to a newer release without becoming a mutable tag reference. Annotated tags
 * are peeled by the commits endpoint. Null when the tag cannot be resolved.
 */
export async function fetchActionTagCommit(actionName: string, tag: string): Promise<string | null> {
  const [owner, repo] = actionName.split('/')
  if (!owner || !repo)
    return null

  const headers: Record<string, string> = {
    'Accept': 'application/vnd.github.v3+json',
    'User-Agent': 'buddy',
  }
  const token = process.env.BUDDY_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (token)
    headers.Authorization = `Bearer ${token}`

  try {
    const response = await fetchWithTimeout(`${getGitHubApiUrl()}/repos/${owner}/${repo}/commits/${encodeURIComponent(tag)}`, { headers })
    if (!response.ok)
      return null
    const commit = await response.json() as { sha?: string }
    return commit.sha && isCommitSha(commit.sha) ? commit.sha : null
  }
  catch {
    return null
  }
}

/**
 * Fetch latest version for a GitHub Action from GitHub API
 */
export async function fetchLatestActionVersion(actionName: string): Promise<string | null> {
  try {
    // GitHub Actions are typically in the format owner/repo
    if (!actionName.includes('/')) {
      getDefaultLogger().info(`⚠️ Invalid action name format: ${actionName}`)
      return null
    }

    const [owner, repo] = actionName.split('/')
    getDefaultLogger().info(`🔍 Fetching latest version for ${owner}/${repo}`)

    // Prepare headers with authentication if available
    const headers: Record<string, string> = {
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'buddy',
    }

    // Authenticate when possible: anonymous GitHub API access is capped at 60
    // requests/hour, which a workflow scanning many actions exhausts quickly.
    const token = process.env.BUDDY_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN
    if (token) {
      headers.Authorization = `Bearer ${token}`
    }

    const apiUrl = getGitHubApiUrl()

    // First try to get the latest release
    getDefaultLogger().info(`📡 Trying latest release for ${owner}/${repo}`)
    const latestResponse = await fetchWithTimeout(`${apiUrl}/repos/${owner}/${repo}/releases/latest`, {
      headers,
    })

    if (latestResponse.ok) {
      const release = await latestResponse.json() as { tag_name?: string }
      if (release.tag_name) {
        getDefaultLogger().info(`✅ Found latest release: ${release.tag_name}`)
        return release.tag_name
      }
    }
    else {
      getDefaultLogger().info(`⚠️ Latest release not found: ${latestResponse.status} ${latestResponse.statusText}`)
    }

    // If latest release fails or doesn't exist, try to get all releases
    // This helps with actions that don't use the latest tag or have different versioning
    getDefaultLogger().info(`📡 Trying all releases for ${owner}/${repo}`)
    const releasesResponse = await fetchWithTimeout(`${apiUrl}/repos/${owner}/${repo}/releases?per_page=10`, {
      headers,
    })

    if (releasesResponse.ok) {
      const releases = await releasesResponse.json()

      // Ensure we have an array
      if (!Array.isArray(releases)) {
        getDefaultLogger().info(`⚠️ Unexpected releases response format (expected array)`)
      }
      else {
        getDefaultLogger().info(`📋 Found ${releases.length} releases`)

        // Filter out drafts, pre-releases, and hyphenated tags, then sort by published date
        const stableReleases = releases
          .filter((release: any) =>
            release.tag_name
            && !release.draft
            && !release.prerelease
            && !release.tag_name.includes('-'),
          )
          .sort((a: any, b: any) => {
            const dateA = a.published_at ? new Date(a.published_at).getTime() : 0
            const dateB = b.published_at ? new Date(b.published_at).getTime() : 0
            return dateB - dateA // Sort descending (newest first)
          })

        if (stableReleases.length > 0) {
          getDefaultLogger().info(`✅ Found latest stable release: ${stableReleases[0].tag_name}`)
          return stableReleases[0].tag_name || null
        }
      }
    }
    else {
      getDefaultLogger().info(`⚠️ Releases not found: ${releasesResponse.status} ${releasesResponse.statusText}`)
    }

    // If we still can't find a release, try to get tags
    getDefaultLogger().info(`📡 Trying tags for ${owner}/${repo}`)
    const tagsResponse = await fetchWithTimeout(`${apiUrl}/repos/${owner}/${repo}/tags?per_page=10`, {
      headers,
    })

    if (tagsResponse.ok) {
      const tags = await tagsResponse.json()

      // Ensure we have an array
      if (!Array.isArray(tags)) {
        getDefaultLogger().info(`⚠️ Unexpected tags response format (expected array)`)
      }
      else {
        getDefaultLogger().info(`📋 Found ${tags.length} tags`)

        // Filter to numeric release tags (skipping non-version tags like `latest`/`nightly` and prereleases)
        const stableTags = tags
          .filter((tag: any) => typeof tag.name === 'string' && /^v?\d+(?:\.\d+)*$/i.test(tag.name))
          .map((tag: any) => tag.name as string)
          .sort((a: string, b: string) => {
            // Simple version comparison for tags
            // Remove 'v' prefix if present for proper number parsing
            const aClean = a.replace(/^v/i, '')
            const bClean = b.replace(/^v/i, '')

            const aParts = aClean.split('.').map(Number)
            const bParts = bClean.split('.').map(Number)

            for (let i = 0; i < Math.max(aParts.length, bParts.length); i++) {
              const aPart = aParts[i] || 0
              const bPart = bParts[i] || 0
              if (aPart !== bPart) {
                return bPart - aPart // Sort descending
              }
            }
            return 0
          })

        if (stableTags.length > 0) {
          getDefaultLogger().info(`✅ Found latest stable tag: ${stableTags[0]}`)
          return stableTags[0]
        }
      }
    }
    else {
      getDefaultLogger().info(`⚠️ Tags not found: ${tagsResponse.status} ${tagsResponse.statusText}`)
    }

    getDefaultLogger().info(`❌ No version found for ${actionName}`)
    return null
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to fetch latest version for ${actionName}:`, error)
    return null
  }
}
