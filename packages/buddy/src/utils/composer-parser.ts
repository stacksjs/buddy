import type { Dependency, PackageFile, PackageUpdate } from '../types'
import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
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
 * The part of a version a clause should name. `~8.0` allows any 8.x, which
 * `~8.3.1` would narrow to 8.3.x, so a tilde keeps its precision.
 */
function versionForClause(clause: string, version: string): string {
  const tilde = /^\s*~\s*v?(\d+(?:\.\d+)?)(?![\d.])/i.exec(clause)
  return tilde ? version.split('.').slice(0, tilde[1]!.split('.').length).join('.') : version
}

/**
 * Compute the updated Composer version constraint while preserving the author's
 * constraint style (`^`, `~`, exact, or compound range) and preventing
 * unsatisfiable bounds or corrupting branch/wildcard constraints.
 *
 * @param currentConstraint - Constraint exactly as declared
 * @param targetVersion - Version it should move to
 * @returns The new constraint, or null when it has no safe rewrite
 */
export function rewriteComposerConstraint(currentConstraint: string, targetVersion: string): string | null {
  const trimmed = currentConstraint.trim()
  if (!trimmed || trimmed === '*' || /^dev-|-dev$/i.test(trimmed))
    return null

  // Refuse to mangle multi-major OR ranges (`^10.0|^11.0`, `^10.0 || ^11.0`),
  // inline aliases (`1.0 as 2.0`), or standalone upper-bound caps (`<2.0`, `<=2.0`).
  if (trimmed.includes('|') || /\s+as\s+/i.test(trimmed) || /^<=?/.test(trimmed))
    return null

  // Separate optional stability suffix (`@beta`, `@RC`, `@alpha`, `@stable`).
  const stabilityMatch = /^(.+?)(@(?:dev|alpha|beta|rc|stable))$/i.exec(trimmed)
  const core = stabilityMatch ? stabilityMatch[1].trim() : trimmed
  const stabilitySuffix = stabilityMatch ? stabilityMatch[2] : ''

  const trimmedTarget = targetVersion.trim()
  const cleanTarget = trimmedTarget.replace(/^v/i, '')

  if (core.includes(',')) {
    const parts = core.split(',')
    const firstVersionMatch = parts[0].match(/\d+(?:\.\d+){0,2}/)
    if (!firstVersionMatch)
      return null

    const updatedLower = parts[0].replace(firstVersionMatch[0], versionForClause(parts[0], cleanTarget))
    const rest = parts.slice(1)

    // Guard against creating an unsatisfiable range like `>=7.1.0,<7` or `>=3.0.0,<=2.0`
    // when the new major version reaches or exceeds an upper bound.
    const targetMajor = Number(cleanTarget.split('.')[0])
    const updatedRest = rest.map((clause) => {
      const upperMatch = /^(\s*<=?\s*v?)(\d+)((?:\.\d+(?:\.\d+)?)?\s*)$/.exec(clause)
      if (upperMatch && Number.isFinite(targetMajor) && targetMajor >= Number(upperMatch[2])) {
        return `${upperMatch[1]}${targetMajor + 1}${upperMatch[3]}`
      }
      return clause
    })

    return `${[updatedLower, ...updatedRest].join(',')}${stabilitySuffix}`
  }

  // Space-separated AND ranges (`>=1.0 <2.0`) or wildcard pins (`1.2.*`): skip rewriting
  // rather than silently dropping the upper bound or converting wildcards to exact pins.
  if (/\s/.test(core) || /[*xX]/.test(core))
    return null

  const prefixMatch = /^([^\d]*)/.exec(core)
  const originalPrefix = prefixMatch ? prefixMatch[1] : ''
  // Avoid duplicating `v` when the existing prefix already ends with `v` (e.g. `^v` + `v7.3.1`).
  const isPartialTilde = versionForClause(core, cleanTarget) !== cleanTarget
  const suffix = /v$/i.test(originalPrefix) || isPartialTilde ? versionForClause(core, cleanTarget) : trimmedTarget
  return `${originalPrefix}${suffix}${stabilitySuffix}`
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

  // PHP's `json_encode` escapes `/` as `\/` by default, so match either `/` or `\/`.
  const escapedName = packageName
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\//g, '\\\\?/')
  const packageRegex = new RegExp(`("${escapedName}"\\s*:\\s*")([^"]+)(")`)
  const updatedBody = match[2].replace(packageRegex, (_m, p1, _old, p3) => `${p1}${newVersion}${p3}`)
  if (updatedBody === match[2])
    return content

  return `${content.slice(0, match.index)}${match[1]}${updatedBody}${match[3]}${content.slice(match.index + match[0].length)}`
}

/**
 * Generate updated composer.json content with new dependency versions
 */
export async function generateComposerUpdates(
  updates: Array<Pick<PackageUpdate, 'name' | 'newVersion' | 'file'> & Partial<Pick<PackageUpdate, 'resolved'>>>,
  projectPath?: string,
): Promise<Array<{ path: string, content: string, type: 'update' }>> {
  const fileUpdates: Array<{ path: string, content: string, type: 'update' }> = []
  const composerUpdates = updates.filter(update => update.file.endsWith('composer.json'))

  if (composerUpdates.length === 0) {
    return fileUpdates
  }

  // Group updates by file
  const updatesByFile = new Map<string, Array<{ name: string, newVersion: string, constraint?: string }>>()

  for (const update of composerUpdates) {
    if (!updatesByFile.has(update.file)) {
      updatesByFile.set(update.file, [])
    }
    updatesByFile.get(update.file)!.push({
      name: update.name,
      newVersion: update.newVersion,
      ...(update.resolved?.constraint ? { constraint: update.resolved.constraint } : {}),
    })
  }

  // Process each composer.json file
  for (const [filePath, fileUpdates_] of updatesByFile) {
    try {
      const resolvedPath = projectPath && !isAbsolute(filePath) ? join(projectPath, filePath) : filePath
      // Read current composer.json content
      const originalContent = readFileSync(resolvedPath, 'utf-8')
      let composerContent = originalContent

      // Parse to understand structure
      const composerData: ComposerPackage = JSON.parse(composerContent)

      // Apply updates using section-scoped string replacement to preserve formatting
      for (const update of fileUpdates_) {
        let packageFound = false

        for (const section of ['require', 'require-dev'] as const) {
          const sectionMap = composerData[section]
          if (!sectionMap || !sectionMap[update.name])
            continue

          const nextVersion = update.constraint ?? rewriteComposerConstraint(sectionMap[update.name], update.newVersion)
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
