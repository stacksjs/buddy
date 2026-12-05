import type { Dependency, PackageFile, PackageUpdate } from '../types'
import { getDefaultLogger } from './logger'
import { zigUrlForVersion } from './zig-registry'

/**
 * Check if a file path is a Zig build manifest file
 */
export function isZigManifest(filePath: string): boolean {
  // Handle both Unix and Windows path separators
  const fileName = filePath.split(/[/\\]/).pop() || ''
  return fileName === 'build.zig.zon'
}

const ARCHIVE_SUFFIX_RE = /\.(?:tar\.(?:gz|xz|zst|bz2)|tgz|zip)$/i

function extractVersionFromZigUrl(url: string): string | null {
  const withoutArchive = url.replace(ARCHIVE_SUFFIX_RE, '')
  const match = withoutArchive.match(/\/v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\/|$)/i)
    ?? withoutArchive.match(/\/v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/i)
  return match ? match[1] : null
}

/**
 * Find the index just past the matching closing brace, skipping `//` comments
 * and double-quoted string literals so braces inside comments or strings do
 * not corrupt brace depth.
 */
function findMatchingBraceEnd(source: string, startIndex: number): number {
  let depth = 1
  let i = startIndex
  let inString = false

  while (i < source.length && depth > 0) {
    const ch = source[i]
    if (inString) {
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '\u0022')
        inString = false
      i++
      continue
    }

    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i + 2)
      i = nl === -1 ? source.length : nl + 1
      continue
    }
    if (ch === '\u0022') {
      inString = true
      i++
      continue
    }
    if (ch === '{')
      depth++
    else if (ch === '}')
      depth--
    i++
  }

  return i
}

/**
 * Parse a build.zig.zon file
 * The format uses Zig Object Notation (ZON), which is similar to Zig struct literals
 */
export async function parseZigManifest(filePath: string, content: string): Promise<PackageFile | null> {
  try {
    if (!isZigManifest(filePath)) {
      return null
    }

    const dependencies: Dependency[] = []

    // Parse dependencies from the .dependencies block
    // Format: .dependencies = .{ .package_name = .{ .url = "...", .hash = "..." }, }
    const dependenciesStartMatch = content.match(/\.dependencies\s*=\s*\.?\{/)

    if (dependenciesStartMatch) {
      const startIndex = dependenciesStartMatch.index! + dependenciesStartMatch[0].length
      const endIndex = findMatchingBraceEnd(content, startIndex)
      const dependenciesBlock = content.slice(startIndex, endIndex - 1)

      // Match each dependency entry: `.package_name = .{ ... }` or `.@"pkg-name" = .{ ... }`
      const depPattern = /\.(?:@(?:\u0022([^\u0022]+)\u0022)|([A-Za-z_]\w*))\s*=\s*\.?\{/g
      let match = depPattern.exec(dependenciesBlock)

      while (match !== null) {
        const packageName = match[1] ?? match[2]
        const depStartIndex = match.index + match[0].length
        const depEndIndex = findMatchingBraceEnd(dependenciesBlock, depStartIndex)
        const depContent = dependenciesBlock.slice(depStartIndex, depEndIndex - 1)
        // Advance past this nested block so inner fields are not re-matched.
        depPattern.lastIndex = depEndIndex

        // Extract URL to get version information
        const urlMatch = depContent.match(/\.url\s*=\s*"([^"]+)"/)
        const hashMatch = depContent.match(/\.hash\s*=\s*"([^"]+)"/)

        if (urlMatch) {
          const url = urlMatch[1]
          const version = extractVersionFromZigUrl(url) ?? 'unknown'

          const metadata: Record<string, string> = { url }
          if (hashMatch) {
            metadata.hash = hashMatch[1]
          }

          dependencies.push({
            name: packageName,
            currentVersion: version,
            type: 'zig-dependencies',
            file: filePath,
            metadata,
          })
        }

        match = depPattern.exec(dependenciesBlock)
      }
    }

    return {
      path: filePath,
      type: 'build.zig.zon' as PackageFile['type'],
      content,
      dependencies,
    }
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to parse Zig manifest ${filePath}:`, error)
    return null
  }
}

/**
 * Update Zig manifest file content with new package versions
 */
export async function updateZigManifest(filePath: string, content: string, updates: PackageUpdate[]): Promise<string> {
  try {
    if (!isZigManifest(filePath)) {
      getDefaultLogger().info(`⚠️ updateZigManifest: ${filePath} is not a Zig manifest file, returning original content`)
      return content
    }

    let updatedContent = content

    // Apply updates to each package
    for (const update of updates) {
      const cleanPackageName = update.name.trim()
      const escapedName = cleanPackageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

      // Match the entire dependency block regardless of whether `.hash` appears
      // before or after `.url`, supporting both `.pkg` and `.@"pkg-name"`.
      const depBlockRegex = new RegExp(
        `(\\.(?:@\u0022${escapedName}\u0022|${escapedName})\\s*=\\s*\\.?\\{)([^}]*)(\\})`,
        's',
      )

      const match = updatedContent.match(depBlockRegex)
      if (match) {
        const [fullMatch, open, body, close] = match
        const urlMatch = body.match(/(\.url\s*=\s*")([^"]+)(")/)
        if (!urlMatch) {
          getDefaultLogger().warn(`⚠️ No .url field in dependency block for ${cleanPackageName} in ${filePath}`)
          continue
        }

        const oldUrl = urlMatch[2]
        const newUrl = zigUrlForVersion(oldUrl, update.newVersion)

        // Zig verifies the tarball against .hash, so a URL bump with a stale
        // hash fails the build. The hash is computed during update detection
        // (via `zig fetch`) and carried here in metadata.
        const newHash = update.resolved?.hash
        const hasHashField = /\.hash\s*=/.test(body)
        if (!newHash && hasHashField) {
          getDefaultLogger().warn(
            `⚠️ No hash available for ${cleanPackageName}; leaving ${filePath} unchanged to avoid a hash mismatch`,
          )
          continue
        }

        let newBody = body.replace(/(\.url\s*=\s*")([^"]+)(")/, () => `${urlMatch[1]}${newUrl}${urlMatch[3]}`)
        if (newHash && hasHashField) {
          newBody = newBody.replace(/(\.hash\s*=\s*")([^"]+)(")/, (_, p1, _old, p3) => `${p1}${newHash}${p3}`)
        }

        const replacement = `${open}${newBody}${close}`
        updatedContent = updatedContent.replace(fullMatch, () => replacement)

        getDefaultLogger().info(`✅ Updated ${cleanPackageName} from ${oldUrl} to ${newUrl}`)
      }
      else {
        getDefaultLogger().warn(`⚠️ Could not find dependency block for ${cleanPackageName} in ${filePath}`)
      }
    }

    return updatedContent
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to update Zig manifest ${filePath}:`, error)
    return content
  }
}

/**
 * Generate file changes for Zig manifest files
 */
export async function generateZigManifestUpdates(updates: PackageUpdate[]): Promise<Array<{ path: string, content: string, type: 'update' }>> {
  const fileUpdates: Array<{ path: string, content: string, type: 'update' }> = []

  // Group updates by file
  const updatesByFile = new Map<string, PackageUpdate[]>()

  for (const update of updates) {
    if (isZigManifest(update.file)) {
      if (!updatesByFile.has(update.file)) {
        updatesByFile.set(update.file, [])
      }
      updatesByFile.get(update.file)!.push(update)
    }
  }

  // Process each file
  for (const [filePath, packageUpdates] of updatesByFile) {
    try {
      // Read current file content
      const fs = await import('node:fs')
      if (fs.existsSync(filePath)) {
        const currentContent = fs.readFileSync(filePath, 'utf-8')
        const updatedContent = await updateZigManifest(filePath, currentContent, packageUpdates)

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
        getDefaultLogger().warn(`⚠️ Zig manifest file ${filePath} does not exist`)
      }
    }
    catch (error) {
      getDefaultLogger().warn(`Failed to generate updates for Zig manifest ${filePath}:`, error)
    }
  }

  return fileUpdates
}
