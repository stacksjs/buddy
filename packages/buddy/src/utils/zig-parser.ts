import type { Dependency, PackageFile, PackageUpdate } from '../types'
import { isAbsolute, join } from 'node:path'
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

/** Replace `//` comments (outside double-quoted strings) with spaces, preserving byte indices. */
function maskZigComments(source: string): string {
  // By UTF-16 unit, which is what the indices count: an emoji is two.
  const chars = source.split('')
  let i = 0
  let inString = false

  while (i < chars.length) {
    const ch = chars[i]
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
    if (ch === '\u0022') {
      inString = true
      i++
      continue
    }
    if (ch === '/' && chars[i + 1] === '/') {
      while (i < chars.length && chars[i] !== '\n') {
        chars[i] = ' '
        i++
      }
      continue
    }
    i++
  }

  return chars.join('')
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
    const unmasked = content
    const masked = maskZigComments(content)

    // Parse dependencies from the .dependencies block
    // Format: .dependencies = .{ .package_name = .{ .url = "...", .hash = "..." }, }
    const dependenciesStartMatch = masked.match(/\.dependencies\s*=\s*\.?\{/)

    if (dependenciesStartMatch) {
      const startIndex = dependenciesStartMatch.index! + dependenciesStartMatch[0].length
      const endIndex = findMatchingBraceEnd(unmasked, startIndex)
      const dependenciesBlockMasked = masked.slice(startIndex, endIndex - 1)
      const dependenciesBlockRaw = unmasked.slice(startIndex, endIndex - 1)

      // Match each dependency entry: `.package_name = .{ ... }` or `.@"pkg-name" = .{ ... }`
      const depPattern = /\.(?:@(?:\u0022([^\u0022]+)\u0022)|([A-Za-z_]\w*))\s*=\s*\.?\{/g
      let match = depPattern.exec(dependenciesBlockMasked)

      while (match !== null) {
        const packageName = match[1] ?? match[2]
        const depStartIndex = match.index + match[0].length
        const depEndIndex = findMatchingBraceEnd(dependenciesBlockRaw, depStartIndex)
        const depContentMasked = dependenciesBlockMasked.slice(depStartIndex, depEndIndex - 1)
        // Advance past this nested block so inner fields are not re-matched.
        depPattern.lastIndex = depEndIndex

        // Extract URL to get version information
        const urlMatch = depContentMasked.match(/\.url\s*=\s*"([^"]+)"/)
        const hashMatch = depContentMasked.match(/\.hash\s*=\s*"([^"]+)"/)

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

        match = depPattern.exec(dependenciesBlockMasked)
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

    // Apply updates strictly inside `.dependencies = .{ ... }` using brace-aware
    // scanning so `}` inside `//` comments can never truncate a block or bypass
    // the `.hash` safety check.
    for (const update of updates) {
      const cleanPackageName = update.name.trim()
      const escapedName = cleanPackageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

      const masked = maskZigComments(updatedContent)
      const depsStartMatch = masked.match(/\.dependencies\s*=\s*\.?\{/)
      if (!depsStartMatch) {
        getDefaultLogger().warn(`⚠️ Could not find .dependencies block in ${filePath}`)
        break
      }

      const depsStart = depsStartMatch.index! + depsStartMatch[0].length
      const depsEnd = findMatchingBraceEnd(updatedContent, depsStart)
      const depsBlockMasked = masked.slice(depsStart, depsEnd - 1)

      const depOpenRegex = new RegExp(
        `\\.(?:@\u0022${escapedName}\u0022|${escapedName})\\s*=\\s*\\.?\\{`,
      )
      const openMatch = depOpenRegex.exec(depsBlockMasked)
      if (openMatch) {
        const blockBodyStart = depsStart + openMatch.index + openMatch[0].length
        const blockEnd = findMatchingBraceEnd(updatedContent, blockBodyStart)
        const body = updatedContent.slice(blockBodyStart, blockEnd - 1)
        const maskedBody = masked.slice(blockBodyStart, blockEnd - 1)

        const urlMatch = maskedBody.match(/(\.url\s*=\s*")([^"]+)(")/)
        if (!urlMatch || urlMatch.index === undefined) {
          getDefaultLogger().warn(`⚠️ No .url field in dependency block for ${cleanPackageName} in ${filePath}`)
          continue
        }

        const oldUrl = urlMatch[2]
        const newUrl = zigUrlForVersion(oldUrl, update.newVersion)

        // Zig verifies the tarball against .hash, so a URL bump with a stale
        // hash fails the build. The hash is computed during update detection
        // (via `zig fetch`) and carried here in metadata.
        const newHash = update.resolved?.hash
        const hashMatch = maskedBody.match(/(\.hash\s*=\s*")([^"]+)(")/)
        const hasHashField = Boolean(hashMatch) || /\.hash\s*=/.test(maskedBody)
        if (!newHash && hasHashField) {
          getDefaultLogger().warn(
            `⚠️ No hash available for ${cleanPackageName}; leaving ${filePath} unchanged to avoid a hash mismatch`,
          )
          continue
        }

        let newBody = `${body.slice(0, urlMatch.index)}${urlMatch[1]}${newUrl}${urlMatch[3]}${body.slice(urlMatch.index + urlMatch[0].length)}`
        if (newHash && hashMatch && hashMatch.index !== undefined) {
          const maskedNewBody = maskZigComments(newBody)
          const freshHashMatch = maskedNewBody.match(/(\.hash\s*=\s*")([^"]+)(")/)
          if (freshHashMatch && freshHashMatch.index !== undefined) {
            newBody = `${newBody.slice(0, freshHashMatch.index)}${freshHashMatch[1]}${newHash}${freshHashMatch[3]}${newBody.slice(freshHashMatch.index + freshHashMatch[0].length)}`
          }
        }

        updatedContent = `${updatedContent.slice(0, blockBodyStart)}${newBody}${updatedContent.slice(blockEnd - 1)}`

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
export async function generateZigManifestUpdates(
  updates: PackageUpdate[],
  projectPath?: string,
): Promise<Array<{ path: string, content: string, type: 'update' }>> {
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
      const resolvedPath = projectPath && !isAbsolute(filePath) ? join(projectPath, filePath) : filePath
      if (fs.existsSync(resolvedPath)) {
        const currentContent = fs.readFileSync(resolvedPath, 'utf-8')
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
