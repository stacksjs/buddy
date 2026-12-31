import type { Dependency, PackageFile, PackageUpdate } from '../types'
import { resolveDependencyFile } from 'ts-pantry'
import { getDefaultLogger } from './logger'

/**
 * Check if a file path is a dependency file that we can handle
 */
export function isDependencyFile(filePath: string): boolean {
  const fileName = filePath.split('/').pop() || ''
  const dependencyFileNames = ['deps.yaml', 'dependencies.yaml', 'pkgx.yaml', '.deps.yaml']

  // Check for exact matches
  if (dependencyFileNames.includes(fileName)) {
    return true
  }

  // Check for .yaml / .yml variants (must carry an extension)
  if (!/\.(?:yaml|yml)$/i.test(fileName))
    return false
  const baseNameWithoutExt = fileName.replace(/\.(?:yaml|yml)$/i, '')
  return ['deps', 'dependencies', 'pkgx', '.deps'].includes(baseNameWithoutExt)
}

/**
 * Parse a dependency file using ts-pantry (supports pkgx registry format)
 */
export async function parseDependencyFile(
  filePath: string,
  content: string,
  resolvedPath: string = filePath,
): Promise<PackageFile | null> {
  try {
    if (!isDependencyFile(filePath)) {
      return null
    }

    let dependencies: Dependency[] = []

    try {
      // Use ts-pantry to resolve the dependency file
      const resolvedDeps = await resolveDependencyFile(resolvedPath)

      if (resolvedDeps && typeof resolvedDeps === 'object') {
        // Parse dependencies from the resolved structure
        // ts-pantry returns allDependencies array instead of separate sections
        if (resolvedDeps.allDependencies && Array.isArray(resolvedDeps.allDependencies)) {
          for (const dep of resolvedDeps.allDependencies) {
            if (dep.name && dep.constraint) {
              dependencies.push({
                name: dep.name,
                currentVersion: dep.constraint,
                type: 'dependencies', // ts-pantry doesn't distinguish between dep types for this registry
                file: filePath,
              })
            }
          }
        }
      }
    }
    catch (pkgxError) {
      getDefaultLogger().warn(`ts-pantry failed to parse ${filePath}, attempting fallback YAML parsing:`, pkgxError)
    }

    // Fallback: if ts-pantry returned no dependencies (either threw or returned empty),
    // try the simple YAML parser which works without the pantry registry
    if (dependencies.length === 0) {
      try {
        dependencies = await parseSimpleYamlDependencies(content, filePath)
      }
      catch (yamlError) {
        getDefaultLogger().warn(`Fallback YAML parsing failed for ${filePath}:`, yamlError)
        dependencies = []
      }
    }

    const fileName = filePath.split('/').pop() || ''
    return {
      path: filePath,
      type: fileName as PackageFile['type'],
      content,
      dependencies,
    }
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to parse dependency file ${filePath}:`, error)
    return null
  }
}

/**
 * Simple YAML parser for basic dependencies structure
 * Fallback when ts-pantry fails
 */
async function parseSimpleYamlDependencies(content: string, filePath: string): Promise<Dependency[]> {
  const dependencies: Dependency[] = []

  // Simple line-by-line parsing for basic YAML structure
  const lines = content.split('\n')
  let inDependenciesSection = false

  for (const line of lines) {
    const trimmed = line.trim()

    if (/^(?:dependencies|devDependencies|peerDependencies|optionalDependencies|global)\s*:(?:\s*#.*)?$/.test(trimmed)) {
      inDependenciesSection = true
      continue
    }

    if (inDependenciesSection) {
      // If we hit a non-indented line, we're out of dependencies section
      if (trimmed && !line.startsWith(' ') && !line.startsWith('\t')) {
        inDependenciesSection = false
        continue
      }

      if (!trimmed || trimmed.startsWith('#'))
        continue

      // Parse dependency line: "  gnu.org/readline: ^8.3.0 # comment"
      // Supports domain-qualified pkgx/Pantry names (dots, slashes, @, -, _),
      // optional quotes around key/value, and strips inline `# comments`.
      // eslint-disable-next-line regexp/no-super-linear-backtracking
      const depMatch = trimmed.match(/^(?:\u0022([^\u0022]+)\u0022|\u0027([^\u0027]+)\u0027|([\w.@/-]+))\s*:\s*(?:\u0022([^\u0022]+)\u0022|\u0027([^\u0027]+)\u0027|([^\s#]+))/)
      if (depMatch) {
        const name = (depMatch[1] ?? depMatch[2] ?? depMatch[3] ?? '').trim()
        const version = (depMatch[4] ?? depMatch[5] ?? depMatch[6] ?? '').trim()
        if (name && version) {
          dependencies.push({
            name,
            currentVersion: version,
            type: 'dependencies',
            file: filePath,
          })
        }
      }
    }
  }

  return dependencies
}

/**
 * Does this content parse as YAML?
 *
 * Used as a guard around rewrites rather than as a parser: the result is only
 * ever compared before and after, so a file that never parsed is not penalised.
 */
function parsesAsYaml(content: string): boolean {
  try {
    Bun.YAML.parse(content)
    return true
  }
  catch {
    return false
  }
}

/**
 * Update dependency file content with new package versions
 */
export async function updateDependencyFile(filePath: string, content: string, updates: PackageUpdate[]): Promise<string> {
  try {
    if (!isDependencyFile(filePath)) {
      getDefaultLogger().info(`⚠️ updateDependencyFile: ${filePath} is not a dependency file, returning original content`)
      return content
    }

    // Extra safety check: ensure we're not accidentally processing non-YAML content
    if (content.trim().startsWith('{') && content.includes('"require"')) {
      getDefaultLogger().info(`⚠️ updateDependencyFile: Content appears to be JSON (composer.json), but file is ${filePath}`)
      getDefaultLogger().info(`Content preview: ${content.substring(0, 200)}`)
      return content // Don't process JSON content in YAML function
    }

    let updatedContent = content

    // Scope replacements to dependency blocks when present so unrelated top-level
    // YAML sections (e.g. `env:`, `services:`, `scripts:`) are never mutated.
    const depSectionHeader = /^(?:dependencies|devDependencies|peerDependencies|optionalDependencies|global)\s*:(?:\s*#.*)?$/
    const hasScopedSection = /^(?:dependencies|devDependencies|peerDependencies|optionalDependencies|global)\s*:(?:\s*#.*)?\r?$/m.test(updatedContent)
    const lines = updatedContent.split('\n')

    // Apply updates using line-by-line string replacement to preserve formatting
    for (const update of updates) {
      // Clean package name (remove dependency type info like "(dev)")
      const cleanPackageName = update.name.replace(/\s*\(dev\)$/, '').replace(/\s*\(peer\)$/, '').replace(/\s*\(optional\)$/, '')
      const escapedName = cleanPackageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

      // Match a YAML key at start of line, handling single/double-quoted ranges with spaces
      // (e.g. `node: ">=18 <22"`) as well as unquoted versions, preserving CRLF and inline comments.
      // Groups: 1 indent, 2 key, 3 colon+spacing, 4 dquoted, 5 squoted, 6 unquoted, 7 comment, 8 trailing CR.
      const packageRegex = new RegExp(
        `^([ \\t]*)(\\u0022${escapedName}\\u0022|\\u0027${escapedName}\\u0027|${escapedName})([ \\t]*:[ \\t]*)(?:\\u0022([^\\u0022\\r\\n]+)\\u0022|\\u0027([^\\u0027\\r\\n]+)\\u0027|([^\\s#\\u0022\\u0027\\r\\n]+))([ \\t]*#[^\\r\\n]*)?(\\r?)$`,
      )

      let inDepBlock = !hasScopedSection
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        const trimmed = line.trim()

        if (hasScopedSection) {
          if (depSectionHeader.test(trimmed) && !line.startsWith(' ') && !line.startsWith('\t')) {
            inDepBlock = true
            continue
          }
          if (trimmed && !trimmed.startsWith('#') && !line.startsWith(' ') && !line.startsWith('\t')) {
            inDepBlock = false
            continue
          }
          if (!inDepBlock)
            continue
        }

        lines[i] = line.replace(
          packageRegex,
          (
            fullMatch: string,
            indent: string,
            key: string,
            separator: string,
            dquoted: string | undefined,
            squoted: string | undefined,
            unquoted: string | undefined,
            commentPart?: string,
            trailingCr?: string,
          ) => {
            const quote = dquoted !== undefined ? '"' : squoted !== undefined ? '\'' : ''
            const currentVersionInFile = dquoted ?? squoted ?? unquoted ?? ''

            // Check if current version should be respected (like "*", "latest", etc.)
            const dynamicIndicators = ['latest', '*', 'main', 'master', 'develop', 'dev']
            if (dynamicIndicators.includes(currentVersionInFile.toLowerCase().trim())) {
              getDefaultLogger().info(`⚠️ Skipping update for ${cleanPackageName} - version "${currentVersionInFile}" should be respected`)
              return fullMatch
            }

            // A workspace, file, link, catalog, npm, patch, jsr, or git range names a place,
            // not a registry version: writing a version after it breaks the install.
            if (isLocationRange(currentVersionInFile))
              return fullMatch

            // Extract the original version prefix (^, ~, >=, v, etc.) or lack thereof
            const originalPrefix = currentVersionInFile.match(/^((?:>=|<=|[~^><=])v?|v)/i)?.[1] ?? ''

            // Check if newVersion already has a prefix (including `v` prefix to avoid `vv1.2.3`)
            const newVersionHasPrefix = /^(?:[\^~>=<]|v\d)/i.test(update.newVersion)

            // Use newVersion as-is if it already has a prefix, otherwise preserve original prefix
            const finalVersion = update.resolved?.constraint ? update.resolved.constraint : newVersionHasPrefix ? update.newVersion : `${originalPrefix}${update.newVersion}`

            return `${indent}${key}${separator}${quote}${finalVersion}${quote}${commentPart ?? ''}${trailingCr ?? ''}`
          },
        )
      }
    }

    updatedContent = lines.join('\n')

    // A corrupted write is worse than a missed update. These files are committed
    // by a bot, and a deps.yaml that no longer parses fails `Setup Pantry` before
    // any job in the workflow runs - so nothing downstream is left to catch it.
    //
    // Only bail when this function is what broke it: a file that already did not
    // parse is left to whatever it was doing before. stacksjs/buddy#1453
    if (updatedContent !== content && parsesAsYaml(content) && !parsesAsYaml(updatedContent)) {
      getDefaultLogger().warn(`⚠️ Skipping updates for ${filePath}: the rewrite no longer parses as YAML, so the file is left unchanged`)
      return content
    }

    return updatedContent
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to update dependency file ${filePath}:`, error)
    return content
  }
}

/**
 * Generate file changes for dependency files
 */
export async function generateDependencyFileUpdates(
  updates: PackageUpdate[],
  projectPath?: string,
): Promise<Array<{ path: string, content: string, type: 'update' }>> {
  const fileUpdates: Array<{ path: string, content: string, type: 'update' }> = []

  // Group updates by file
  const updatesByFile = new Map<string, PackageUpdate[]>()

  for (const update of updates) {
    if (isDependencyFile(update.file)) {
      if (!updatesByFile.has(update.file)) {
        updatesByFile.set(update.file, [])
      }
      updatesByFile.get(update.file)!.push(update)
    }
  }

  // Process each file
  const fs = await import('node:fs')
  const nodePath = await import('node:path')
  for (const [filePath, packageUpdates] of updatesByFile) {
    try {
      // Read current file content (resolving relative paths against projectPath when provided)
      const fullPath = projectPath && !nodePath.isAbsolute(filePath)
        ? nodePath.resolve(projectPath, filePath)
        : filePath
      if (fs.existsSync(fullPath)) {
        const currentContent = fs.readFileSync(fullPath, 'utf-8')
        const updatedContent = await updateDependencyFile(filePath, currentContent, packageUpdates)

        // Only add file update if content actually changed
        if (updatedContent !== currentContent) {
          fileUpdates.push({
            path: filePath,
            content: updatedContent,
            type: 'update',
          })
          getDefaultLogger().info(`✅ Generated update for ${filePath} with ${packageUpdates.length} package changes`)
        }
        else {
          getDefaultLogger().info(`ℹ️ No changes needed for ${filePath} - versions already up to date`)
        }
      }
      else {
        getDefaultLogger().warn(`⚠️ Dependency file ${filePath} does not exist`)
      }
    }
    catch (error) {
      getDefaultLogger().warn(`Failed to generate updates for dependency file ${filePath}:`, error)
    }
  }

  return fileUpdates
}

/**
 * True when a dependency range points at a place rather than a registry
 * version: `workspace:*`, `file:../pkg`, `link:`, `portal:`, a git or http
 * URL, or a `github:` shorthand. Such a range is never rewritten to a version.
 */
export function isLocationRange(range: string): boolean {
  return /^(?:workspace|file|link|portal|catalog|npm|patch|jsr|git|github|gitlab|bitbucket|https?|git\+[a-z]+):/i.test(range.trim())
}
