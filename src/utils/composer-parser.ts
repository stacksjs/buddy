import type { Dependency, PackageFile } from '../types'
import { readFileSync } from 'node:fs'
import { getDefaultLogger } from './logger'

/**
 * Interface for Composer package data structure
 */
export interface ComposerPackage {
  'name'?: string
  'description'?: string
  'require'?: Record<string, string>
  'require-dev'?: Record<string, string>
  'suggest'?: Record<string, string>
  'conflict'?: Record<string, string>
  'replace'?: Record<string, string>
  'provide'?: Record<string, string>
  'autoload'?: any
  'autoload-dev'?: any
  'scripts'?: Record<string, string | string[]>
  'config'?: any
  'extra'?: any
  'repositories'?: any[]
  'minimum_stability'?: string
  'prefer-stable'?: boolean
  'version'?: string
}

/**
 * Interface for Composer lock file structure
 */
export interface ComposerLock {
  'packages'?: Array<{
    'name': string
    'version': string
    'type'?: string
    'require'?: Record<string, string>
    'require-dev'?: Record<string, string>
  }>
  'packages-dev'?: Array<{
    'name': string
    'version': string
    'type'?: string
    'require'?: Record<string, string>
    'require-dev'?: Record<string, string>
  }>
}

/**
 * Check if a file is a Composer file
 */
export function isComposerFile(filePath: string): boolean {
  const fileName = filePath.split(/[/\\]/).pop() || ''
  return fileName === 'composer.json' || fileName === 'composer.lock'
}

/**
 * Parse a composer.json file and extract dependencies
 */
export async function parseComposerJson(filePath: string, content: string): Promise<PackageFile | null> {
  try {
    const composerData: ComposerPackage = JSON.parse(content)
    const dependencies: Dependency[] = []

    // Extract require dependencies (production)
    if (composerData.require) {
      extractComposerDependencies(composerData.require, 'require', filePath, dependencies)
    }

    // Extract require-dev dependencies (development)
    if (composerData['require-dev']) {
      extractComposerDependencies(composerData['require-dev'], 'require-dev', filePath, dependencies)
    }

    return {
      path: filePath,
      type: 'composer.json',
      content,
      dependencies,
    }
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to parse composer.json file ${filePath}:`, error)
    return null
  }
}

/**
 * Parse a composer.lock file and extract dependencies
 */
export async function parseComposerLock(filePath: string, content: string): Promise<PackageFile | null> {
  try {
    const lockData: ComposerLock = JSON.parse(content)
    const dependencies: Dependency[] = []

    // Extract production packages
    if (lockData.packages) {
      for (const pkg of lockData.packages) {
        if (pkg.name && pkg.version) {
          dependencies.push({
            name: pkg.name,
            currentVersion: pkg.version,
            type: 'require',
            file: filePath,
          })
        }
      }
    }

    // Extract development packages
    if (lockData['packages-dev']) {
      for (const pkg of lockData['packages-dev']) {
        if (pkg.name && pkg.version) {
          dependencies.push({
            name: pkg.name,
            currentVersion: pkg.version,
            type: 'require-dev',
            file: filePath,
          })
        }
      }
    }

    return {
      path: filePath,
      type: 'composer.lock',
      content,
      dependencies,
    }
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to parse composer.lock file ${filePath}:`, error)
    return null
  }
}

/**
 * Parse a Composer file (composer.json or composer.lock)
 */
export async function parseComposerFile(filePath: string, content: string): Promise<PackageFile | null> {
  const fileName = filePath.split(/[/\\]/).pop() || ''

  if (fileName === 'composer.json') {
    return parseComposerJson(filePath, content)
  }

  if (fileName === 'composer.lock') {
    return parseComposerLock(filePath, content)
  }

  return null
}

/**
 * Extract dependencies from a Composer dependency object
 */
function extractComposerDependencies(
  deps: Record<string, string>,
  type: 'require' | 'require-dev',
  filePath: string,
  dependencies: Dependency[],
): void {
  for (const [name, version] of Object.entries(deps)) {
    // Skip PHP platform requirements and non-package dependencies
    if (name === 'php' || name.startsWith('ext-')) {
      // Skip PHP and extensions
      continue
    }

    // Include packages that have vendor/package format
    if (name.includes('/')) {
      dependencies.push({
        name,
        currentVersion: version,
        type,
        file: filePath,
      })
    }
  }
}

/**
 * Compute the updated Composer version constraint while preserving the author's
 * constraint style (`^`, `~`, exact, or compound range) and preventing
 * unsatisfiable bounds or corrupting branch/wildcard constraints.
 */
function buildComposerVersion(currentConstraint: string, targetVersion: string): string | null {
  const trimmed = currentConstraint.trim()
  if (!trimmed || trimmed === '*' || /^dev-|-dev$/i.test(trimmed))
    return null

  const trimmedTarget = targetVersion.trim()
  const cleanTarget = trimmedTarget.replace(/^v/i, '')

  if (trimmed.includes(',')) {
    const parts = trimmed.split(',')
    const firstVersionMatch = parts[0].match(/\d+\.\d+(?:\.\d+)?/)
    if (!firstVersionMatch)
      return null

    const updatedLower = parts[0].replace(firstVersionMatch[0], cleanTarget)
    const rest = parts.slice(1)

    // Guard against creating an unsatisfiable range like `>=7.1.0,<7.0` when
    // the new major version reaches or exceeds a `<N.0` upper bound.
    const targetMajor = Number(cleanTarget.split('.')[0])
    const updatedRest = rest.map((clause) => {
      const upperMatch = /^(\s*<\s*v?)(\d+)(\.\d+(?:\.\d+)?\s*)$/.exec(clause)
      if (upperMatch && Number.isFinite(targetMajor) && targetMajor >= Number(upperMatch[2])) {
        return `${upperMatch[1]}${targetMajor + 1}${upperMatch[3]}`
      }
      return clause
    })

    return [updatedLower, ...updatedRest].join(',')
  }

  const prefixMatch = /^([^\d]*)/.exec(trimmed)
  const originalPrefix = prefixMatch ? prefixMatch[1] : ''
  // Avoid duplicating `v` when the existing prefix already ends with `v` (e.g. `^v` + `v7.3.1`).
  const suffix = /v$/i.test(originalPrefix) ? cleanTarget : trimmedTarget
  return `${originalPrefix}${suffix}`
}

/**
 * Replace a package version strictly inside a named top-level JSON object
 * section (`"require"` or `"require-dev"`) so mentions in `"suggest"`,
 * `"conflict"`, `"replace"`, or `"provide"` are never rewritten.
 */
function replaceInComposerSection(
  content: string,
  section: 'require' | 'require-dev',
  packageName: string,
  newVersion: string,
): string {
  const sectionRegex = new RegExp(`("${section}"\\s*:\\s*\\{)([\\s\\S]*?)(\\})`)
  const match = sectionRegex.exec(content)
  if (!match)
    return content

  const escapedName = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const packageRegex = new RegExp(`("${escapedName}"\\s*:\\s*")([^"]+)(")`)
  const updatedBody = match[2].replace(packageRegex, (_m, p1, _old, p3) => `${p1}${newVersion}${p3}`)
  if (updatedBody === match[2])
    return content

  return `${content.slice(0, match.index)}${match[1]}${updatedBody}${match[3]}${content.slice(match.index + match[0].length)}`
}

/**
 * Generate updated composer.json content with new dependency versions
 */
export async function generateComposerUpdates(updates: Array<{ name: string, newVersion: string, file: string }>): Promise<Array<{ path: string, content: string, type: 'update' }>> {
  const fileUpdates: Array<{ path: string, content: string, type: 'update' }> = []
  const composerUpdates = updates.filter(update => update.file.endsWith('composer.json'))

  if (composerUpdates.length === 0) {
    return fileUpdates
  }

  // Group updates by file
  const updatesByFile = new Map<string, Array<{ name: string, newVersion: string }>>()

  for (const update of composerUpdates) {
    if (!updatesByFile.has(update.file)) {
      updatesByFile.set(update.file, [])
    }
    updatesByFile.get(update.file)!.push({
      name: update.name,
      newVersion: update.newVersion,
    })
  }

  // Process each composer.json file
  for (const [filePath, fileUpdates_] of updatesByFile) {
    try {
      // Read current composer.json content
      let composerContent = readFileSync(filePath, 'utf-8')

      // Parse to understand structure
      const composerData: ComposerPackage = JSON.parse(composerContent)

      // Apply updates using section-scoped string replacement to preserve formatting
      for (const update of fileUpdates_) {
        let packageFound = false

        for (const section of ['require', 'require-dev'] as const) {
          const sectionMap = composerData[section]
          if (!sectionMap || !sectionMap[update.name])
            continue

          const nextVersion = buildComposerVersion(sectionMap[update.name], update.newVersion)
          if (nextVersion !== null) {
            composerContent = replaceInComposerSection(composerContent, section, update.name, nextVersion)
          }
          packageFound = true
        }

        if (!packageFound) {
          getDefaultLogger().warn(`Package ${update.name} not found in ${filePath}`)
        }
      }

      fileUpdates.push({
        path: filePath,
        content: composerContent,
        type: 'update' as const,
      })
    }
    catch (error) {
      getDefaultLogger().error(`Failed to update ${filePath}:`, error)
    }
  }

  return fileUpdates
}
