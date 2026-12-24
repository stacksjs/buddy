import type { PackageUpdate, PullRequest } from '../types'
import { carriedUpdates } from './lifecycle'
import { manifestFiles, manifestUpdates, parseManifest } from './pr-manifest'

/* eslint-disable no-cond-assign */
/**
 * A regex capture from a PR body counts as a repository path only when it
 * looks like one — markdown links, badges and URLs (renovate-era bodies are
 * full of them) must not reach the removed-file check as phantom paths.
 */
export function isPlausibleRepoPath(candidate: string): boolean {
  if (!candidate || /[\s()[\]!`]|:\/\//.test(candidate))
    return false
  return /^[\w@.-]+(?:\/[\w@.-]+)*$/.test(candidate)
}

export function extractFilePathsFromPRBody(prBody: string): string[] {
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
    if (isPlausibleRepoPath(filePath) && !filePaths.includes(filePath)) {
      filePaths.push(filePath)
    }
  }

  // Also look for bold file paths without full table structure
  const boldFileRegex = /\*\*([^*]+\.(?:json|yaml|yml|lock))\*\*/g
  while ((match = boldFileRegex.exec(prBody)) !== null) {
    const filePath = match[1].trim()
    if (isPlausibleRepoPath(filePath) && !filePaths.includes(filePath)) {
      filePaths.push(filePath)
    }
  }

  // Also look for file paths in a simpler format
  // Format: | package | version | file | status |
  const simpleTableRowRegex = /\|[^|]+\|[^|]+\|([^|]+)\|[^|]*\|/g
  while ((match = simpleTableRowRegex.exec(prBody)) !== null) {
    const filePath = match[1].trim()
    // Only consider paths that look like file paths (contain / or end with common extensions)
    if (isPlausibleRepoPath(filePath) && (filePath.includes('/') || /\.(?:json|yaml|yml|lock)$/.test(filePath)) && !filePaths.includes(filePath)) {
      filePaths.push(filePath)
    }
  }

  // Look for file mentions in release notes or other sections
  const filePathRegex = /(?:^|\s)([\w-]+(?:\/[\w.-]+)*\/[\w.-]+\.(?:json|yaml|yml|lock))(?:\s|$)/gm
  while ((match = filePathRegex.exec(prBody)) !== null) {
    const filePath = match[1].trim()
    if (isPlausibleRepoPath(filePath) && !filePaths.includes(filePath)) {
      filePaths.push(filePath)
    }
  }

  return filePaths
}

/**
 * Extract package updates with versions from PR body
 *
 * Reads the embedded manifest when present, falling back to scraping the
 * rendered tables for PRs opened before manifests existed.
 */
export function extractPackageUpdatesFromPRBody(body: string): Array<{ name: string, currentVersion: string, newVersion: string }> {
  const manifest = parseManifest(body)
  if (manifest)
    return manifestUpdates(manifest)

  const updates: Array<{ name: string, currentVersion: string, newVersion: string }> = []
  const seen = new Set<string>()

  // Match table rows with package updates - handles npm, Composer, system deps, and GH Actions
  // npm format:    | [package](link) | [`^version` -> `^version`](diff) | ... |
  // system format: | [package](link) | `^version` → `^version` | ... |
  // GH Actions:    | [action](link) | `v1.2.3` → `v2.0.0` | ... |
  // Composer:      | [package](link) | `version` -> `version` | file | status |
  // Also handles versions without backticks: | [pkg](url) | * → 3.13.5 | ... |
  // Handles both ASCII arrow (->) and Unicode arrow (→)
  const tableRowRegex = /\|\s*\[([^\]]+)\][^|]*\|\s*\[?`?[v^~>=]*([^`|\s]+)`?\s*(?:->|→)\s*`?[v^~>=]*([^`|\s]+)`?\]?/g

  let match

  while ((match = tableRowRegex.exec(body)) !== null) {
    const [, packageName, currentVersion, newVersion] = match
    // Deduplicate by package name (same package can appear in multiple sections)
    if (!seen.has(packageName)) {
      seen.add(packageName)
      updates.push({
        name: packageName,
        currentVersion,
        newVersion,
      })
    }
  }

  return updates
}

export function carriedBy(pr: PullRequest): ReturnType<typeof carriedUpdates> {
  return carriedUpdates(pr.body, body => extractPackageUpdatesFromPRBody(body))
}

/**
 * Check if two PR titles are similar (for dependency updates)
 * This is used to find existing PRs that should be updated instead of creating new ones
 */
export function isSimilarPRTitle(existingTitle: string, newTitle: string): boolean {
  // Exact match is always similar
  if (existingTitle.toLowerCase() === newTitle.toLowerCase()) {
    return true
  }

  const existingLower = existingTitle.toLowerCase()
  const newLower = newTitle.toLowerCase()

  // Match ecosystem-specific groups: GitHub Actions and Docker have their own PRs
  const existingIsGHActions = existingLower.includes('github actions')
  const newIsGHActions = newLower.includes('github actions')
  if (existingIsGHActions && newIsGHActions)
    return true
  if (existingIsGHActions !== newIsGHActions)
    return false

  const existingIsDocker = existingLower.includes('docker image')
  const newIsDocker = newLower.includes('docker image')
  if (existingIsDocker && newIsDocker)
    return true
  if (existingIsDocker !== newIsDocker)
    return false

  // Match grouped updates: both are for "all non-major" or similar grouped patterns
  const groupedPatterns = [
    /update all non-major/i,
    /update \d+ dependenc(y|ies)/i,
    /update.*\(minor\)/i,
    /update.*\(patch\)/i,
    /update.*\(major\)/i,
  ]

  const existingIsGrouped = groupedPatterns.some(p => p.test(existingTitle))
  const newIsGrouped = groupedPatterns.some(p => p.test(newTitle))

  // If both are grouped updates, they're similar (same PR should be updated)
  if (existingIsGrouped && newIsGrouped) {
    // But differentiate between major and non-major
    const existingIsMajor = existingLower.includes('(major)') || existingLower.includes('major update')
    const newIsMajor = newLower.includes('(major)') || newLower.includes('major update')

    // Only match if both are major or both are non-major
    return existingIsMajor === newIsMajor
  }

  // For single dependency updates, match by package name
  if (newLower.includes('update dependency ')) {
    const newPackageMatch = newTitle.match(/update dependency (\S+)/i)
    const existingPackageMatch = existingTitle.match(/update dependency (\S+)/i)

    if (newPackageMatch && existingPackageMatch) {
      // Only similar if same package name (ignoring version)
      return newPackageMatch[1] === existingPackageMatch[1]
    }
  }

  // If one is grouped and one is individual, they're different
  if (existingIsGrouped !== newIsGrouped) {
    return false
  }

  // Different specific dependencies are different PRs
  if (existingLower.includes('dependency ') && newLower.includes('dependency ')) {
    return false
  }

  // Otherwise, not similar
  return false
}

/**
 * Check if existing PR body contains the same package updates
 */
export function checkIfUpdatesMatch(existingPRBody: string, newUpdates: PackageUpdate[]): boolean {
  if (!existingPRBody)
    return false

  // Use the unified extraction method that handles all table formats
  // (both ASCII -> and Unicode → arrows, all package types)
  const existingPRUpdates = extractPackageUpdatesFromPRBody(existingPRBody)
  const existingUpdates = new Map<string, { from: string, to: string }>()

  for (const update of existingPRUpdates) {
    existingUpdates.set(update.name, { from: update.currentVersion, to: update.newVersion })
  }

  // Check if all new updates are already covered
  for (const update of newUpdates) {
    const existing = existingUpdates.get(update.name)
    if (!existing) {
      return false // Missing update
    }

    // Normalize versions for comparison (strip prefixes like ^, ~, v, >=)
    const existingTo = existing.to.replace(/^[v^~>=<]+/, '')
    const newVersion = update.newVersion.replace(/^[v^~>=<]+/, '')
    if (existingTo !== newVersion) {
      return false // Different target version
    }
  }

  // Compare against the set of unique package names in `newUpdates` so monorepos
  // declaring the same package in multiple `package.json` files do not fail the
  // count check and loop forever force-pushing unchanged PRs.
  const uniqueNewNames = new Set(newUpdates.map(u => u.name))
  return existingUpdates.size === uniqueNewNames.size
}
