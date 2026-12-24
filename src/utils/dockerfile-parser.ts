import type { DockerRegistryConfig } from '../registry/oci-client'
import type { Dependency, PackageFile, PackageUpdate } from '../types'
import { selectUpgradeTags } from '../registry/docker-tags'
import { OciClient, parseImageRef } from '../registry/oci-client'
import { getDefaultLogger } from './logger'

/**
 * Extensions that appear on files *about* Dockerfiles rather than build files,
 * which the prefix match would otherwise pick up (`Dockerfile.md`).
 */
const NON_DOCKERFILE_EXTENSIONS = ['.md', '.txt', '.log', '.bak', '.orig', '.example', '.sample', '.tmpl', '.template']

/**
 * Check whether a file path names a container build file.
 *
 * Recognises the three conventions in real use:
 *
 * - `Dockerfile` and any `Dockerfile.<suffix>` variant (`Dockerfile.prod`)
 * - the reversed `<prefix>.dockerfile` form (`api.dockerfile`), which is what
 *   monorepos use when several build files share a directory
 * - `Containerfile`, the OCI/Podman spelling
 *
 * Matching is case-insensitive because both `Dockerfile` and `dockerfile`
 * occur in the wild and case-sensitive filesystems keep them distinct.
 *
 * @param filePath - Path to test; only the basename is considered
 * @returns Whether the file should be parsed for base images
 * @example
 * ```ts
 * isDockerfile('Dockerfile') // true
 * isDockerfile('docker/api.dockerfile') // true
 * isDockerfile('deploy/Containerfile') // true
 * isDockerfile('dockerfile.md') // false — documentation, not a build file
 * ```
 */
export function isDockerfile(filePath: string): boolean {
  const fileName = (filePath.split('/').pop() || '').toLowerCase()
  if (!fileName)
    return false

  // Documentation about Dockerfiles is not a Dockerfile.
  if (NON_DOCKERFILE_EXTENSIONS.some(extension => fileName.endsWith(extension)))
    return false

  if (fileName === 'containerfile' || fileName.startsWith('containerfile.'))
    return true

  // `Dockerfile` and `Dockerfile.<suffix>`
  if (fileName === 'dockerfile' || fileName.startsWith('dockerfile.'))
    return true

  // `<prefix>.dockerfile` / `<prefix>.containerfile`
  return fileName.endsWith('.dockerfile') || fileName.endsWith('.containerfile')
}

/**
 * Parse a Dockerfile to extract image dependencies with versions
 */
export async function parseDockerfile(filePath: string, content: string): Promise<PackageFile | null> {
  try {
    if (!isDockerfile(filePath)) {
      return null
    }

    const dependencies: Dependency[] = []
    const stageAliases = new Set<string>()
    const lines = content.split('\n')

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim()

      // Skip comments and empty lines
      if (!line || line.startsWith('#')) {
        continue
      }

      // Parse FROM instructions, including optional `--platform=...` and hyphenated stage aliases
      const fromMatch = line.match(/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+as\s+([\w.-]+))?$/i)
      if (fromMatch) {
        const imageRef = fromMatch[1]
        const alias = fromMatch[2]
        const isStageRef = stageAliases.has(imageRef.toLowerCase())
        if (alias)
          stageAliases.add(alias.toLowerCase())

        // Skip scratch, build-arg references, and references to earlier build stages
        if (imageRef === 'scratch' || imageRef.startsWith('$') || isStageRef) {
          continue
        }

        const parsedImage = parseImageReference(imageRef)
        if (parsedImage) {
          dependencies.push({
            name: parsedImage.name,
            currentVersion: parsedImage.version,
            type: 'docker-image',
            file: filePath,
          })
        }
      }

    }

    return {
      path: filePath,
      type: 'Dockerfile',
      content,
      dependencies,
    }
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to parse Dockerfile ${filePath}:`, error)
    return null
  }
}

/**
 * Parse a Docker image reference into name and version components
 */
function parseImageReference(imageRef: string): { name: string, version: string, digest?: string } | null {
  try {
    // Handle different image reference formats:
    // - image:tag
    // - registry/image:tag
    // - registry:port/image:tag
    // - registry/namespace/image:tag
    // - image:tag@sha256:digest

    let name: string
    let version: string

    // Split the digest off first. Everything below reasons about the *last*
    // colon, and a digest contributes two of them — so `node:20@sha256:abc`
    // parsed as the image `node:20@sha256` at version `abc`, which is not an
    // image, is never found in any registry, and appears on the dependency
    // dashboard as though it were real.
    const digestIndex = imageRef.indexOf('@')
    const digest = digestIndex === -1 ? undefined : imageRef.slice(digestIndex + 1)
    if (digestIndex !== -1)
      imageRef = imageRef.slice(0, digestIndex)

    // Check if what's after the colon looks like a port number (registry:port/image case)
    if (imageRef.includes(':')) {
      const lastColonIndex = imageRef.lastIndexOf(':')
      const beforeColon = imageRef.substring(0, lastColonIndex)
      const afterColon = imageRef.substring(lastColonIndex + 1)

      if (/^\d+\//.test(afterColon)) {
        // Pinned by digest alone on a port-qualified registry (`localhost:5000/app@sha256:...`).
        if (digest)
          return null
        // This is a registry:port/image format, no version specified
        name = imageRef
        version = 'latest'
      }
      else {
        // This is image:version format
        name = beforeColon
        version = afterColon
      }
    }
    else {
      // Pinned by digest alone, with no tag. There is no version to move, and
      // reporting it as `latest` would put a tag on the dashboard that the file
      // does not contain.
      if (digest)
        return null
      // No version specified, defaults to latest
      name = imageRef
      version = 'latest'
    }

    // Skip if version contains variables or is a bare digest
    if (version.includes('$') || version.startsWith('sha256:')) {
      return null
    }

    return { name, version, ...(digest ? { digest } : {}) }
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to parse image reference ${imageRef}:`, error)
    return null
  }
}

/**
 * Fetch the newest tag for a Docker image.
 *
 * Goes through the OCI distribution API rather than Docker Hub's own, so the
 * same code path serves GHCR, Quay, GCR, Artifact Registry and self-hosted
 * registries. Registries that answer anonymously keep working; those that
 * challenge get the standard bearer exchange.
 *
 * @param imageName - Image reference, with or without a registry host
 * @param currentTag - Tag currently in the file, used to preserve its variant
 * and precision
 * @param options - Registry credentials and behaviour
 * @returns The newer tag, or null when there is nothing better
 * @example
 * ```ts
 * await fetchLatestDockerImageVersion('ghcr.io/org/app', '1.2.0')
 * ```
 */
export async function fetchLatestDockerImageVersion(
  imageName: string,
  currentTag?: string,
  options: DockerLookupOptions = {},
): Promise<string | null> {
  return (await fetchDockerImageUpgrades(imageName, currentTag, options))[0] ?? null
}

/** How to look an image up. */
export interface DockerLookupOptions {
  registries?: DockerRegistryConfig
  includePrerelease?: boolean
}

/**
 * Every tag an image could move to, newest first.
 *
 * @param imageName - Image reference
 * @param currentTag - Tag in the Dockerfile, whose variant and precision survive
 * @param options - Registry credentials and pre-release behaviour
 * @returns Newer tags, empty when there are none or the registry is unreachable
 */
export async function fetchDockerImageUpgrades(
  imageName: string,
  currentTag?: string,
  options: DockerLookupOptions = {},
): Promise<string[]> {
  try {
    const cleanName = imageName.replace(/\s*\(.*\)$/, '')
    const ref = parseImageRef(currentTag ? `${cleanName}:${currentTag}` : cleanName)
    const client = new OciClient({
      ...(options.registries ? { registries: options.registries } : {}),
      logger: getDefaultLogger(),
    })

    return selectUpgradeTags(ref.tag, await client.listTags(ref), {
      includePrerelease: options.includePrerelease ?? false,
    })
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to fetch versions of Docker image ${imageName}:`, error)
    return []
  }
}

/**
 * Resolve a tag to its digest, for references pinned with `@sha256:…`.
 *
 * Moving the tag without moving the digest would leave the old image running
 * while the file claims otherwise, which is worse than not updating at all.
 *
 * @param imageName - Image reference
 * @param tag - Tag to resolve
 * @param registries - Registry credentials
 * @returns The digest, or null when it cannot be resolved
 */
export async function resolveDockerDigest(
  imageName: string,
  tag: string,
  registries?: DockerRegistryConfig,
): Promise<string | null> {
  const ref = parseImageRef(`${imageName.replace(/\s*\(.*\)$/, '')}:${tag}`)
  const client = new OciClient({ ...(registries ? { registries } : {}), logger: getDefaultLogger() })

  return client.resolveDigest(ref)
}

/**
 * Update Dockerfile content with new image versions
 */
export async function updateDockerfile(
  filePath: string,
  content: string,
  updates: PackageUpdate[],
  registries?: DockerRegistryConfig,
): Promise<string> {
  try {
    if (!isDockerfile(filePath)) {
      getDefaultLogger().info(`⚠️ updateDockerfile: ${filePath} is not a Dockerfile, returning original content`)
      return content
    }

    let updatedContent = content

    // Apply updates using string replacement to preserve formatting
    for (const update of updates) {
      if (update.dependencyType !== 'docker-image') {
        continue
      }

      // Clean image name (remove dependency type info)
      const cleanImageName = update.name.replace(/\s*\(.*\)$/, '')

      // Create regex to find FROM instructions with this image
      // Handle various formats: FROM image:tag, FROM image:tag as alias
      const escapedImageName = cleanImageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      // Anchor at line start so commented lines (`# FROM ...`) are never rewritten,
      // support optional `--platform=...`, preserve trailing `\r` on CRLF files, and
      // only rewrite lines matching `update.currentVersion` so multi-stage Dockerfiles
      // using different variants of the same image (`node:20-alpine` + `node:20-slim`)
      // do not clobber one another.
      const fromRegex = new RegExp(
        `^([ \\t]*FROM\\s+(?:--platform=\\S+\\s+)?${escapedImageName})(:)([^\\s@]+)(@sha256:[a-f0-9]+)?([ \\t][^\\r\\n]*)?(\\r?)$`,
        'gim',
      )

      // Check if current version should be respected (like "latest", etc.)
      const shouldRespectVersion = (version: string): boolean => {
        const dynamicIndicators = ['latest', 'main', 'master', 'develop', 'dev', 'stable']
        const cleanVersion = version.toLowerCase().trim()
        return dynamicIndicators.includes(cleanVersion)
      }

      // Find and update matching FROM instructions
      let rebuilt = ''
      let position = 0
      for (const match of Array.from(updatedContent.matchAll(fromRegex))) {
        const fullMatch = match[0]
        const beforeColon = match[1] // "FROM [--platform=...] image"
        const colon = match[2] // ":"
        const currentVersion = match[3] // "tag", without any digest
        const currentDigest = match[4] || '' // "@sha256:…" or empty
        const afterVersion = match[5] || '' // " as alias" or empty
        const trailingCr = match[6] || '' // "\r" on CRLF files

        if (update.currentVersion && currentVersion !== update.currentVersion)
          continue

        if (shouldRespectVersion(currentVersion)) {
          getDefaultLogger().info(`⚠️ Skipping update for ${cleanImageName} - version "${currentVersion}" should be respected`)
          continue
        }

        // A pinned reference has to move both halves together. Writing the new
        // tag beside the old digest would leave the old image running while
        // the file claims otherwise, and dropping the digest silently unpins
        // an image somebody pinned on purpose — both worse than not updating.
        let digest = currentDigest
        if (currentDigest) {
          const resolved = await resolveDockerDigest(cleanImageName, update.newVersion, registries)

          if (!resolved) {
            getDefaultLogger().warn(
              `⚠️ Leaving ${cleanImageName} pinned at ${currentVersion}: could not resolve the digest for ${update.newVersion}`,
            )
            continue
          }

          digest = `@${resolved}`
        }

        // Replace with new version
        const replacement = `${beforeColon}${colon}${update.newVersion}${digest}${afterVersion}${trailingCr}`
        // By position: the same text can be part of another line, such as
        // `node:20` in `node:20-alpine`, or sit in a comment.
        rebuilt += updatedContent.slice(position, match.index) + replacement
        position = match.index + fullMatch.length

        getDefaultLogger().info(
          `📝 Updated ${cleanImageName}: ${currentVersion} → ${update.newVersion}${digest ? ' (digest re-resolved)' : ''}`,
        )
      }
      updatedContent = rebuilt + updatedContent.slice(position)
    }

    return updatedContent
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to update Dockerfile ${filePath}:`, error)
    return content
  }
}

/**
 * Generate file changes for Dockerfiles
 */
export async function generateDockerfileUpdates(
  updates: PackageUpdate[],
  registries?: DockerRegistryConfig,
  projectPath?: string,
): Promise<Array<{ path: string, content: string, type: 'update' }>> {
  const fileUpdates: Array<{ path: string, content: string, type: 'update' }> = []

  // Group updates by file
  const updatesByFile = new Map<string, PackageUpdate[]>()

  for (const update of updates) {
    if (update.dependencyType === 'docker-image' && isDockerfile(update.file)) {
      if (!updatesByFile.has(update.file)) {
        updatesByFile.set(update.file, [])
      }
      updatesByFile.get(update.file)!.push(update)
    }
  }

  // Process each file
  const fs = await import('node:fs')
  const nodePath = await import('node:path')
  for (const [filePath, dockerUpdates] of updatesByFile) {
    try {
      // Read current file content (resolving relative paths against projectPath when provided)
      const fullPath = projectPath && !nodePath.isAbsolute(filePath)
        ? nodePath.resolve(projectPath, filePath)
        : filePath
      if (fs.existsSync(fullPath)) {
        const currentContent = fs.readFileSync(fullPath, 'utf-8')
        const updatedContent = await updateDockerfile(filePath, currentContent, dockerUpdates, registries)

        // Only add file update if content actually changed
        if (updatedContent !== currentContent) {
          fileUpdates.push({
            path: filePath,
            content: updatedContent,
            type: 'update',
          })
          getDefaultLogger().info(`✅ Generated update for ${filePath} with ${dockerUpdates.length} image changes`)
        }
        else {
          getDefaultLogger().info(`ℹ️ No changes needed for ${filePath} - versions already up to date`)
        }
      }
      else {
        getDefaultLogger().warn(`⚠️ Dockerfile ${filePath} does not exist`)
      }
    }
    catch (error) {
      getDefaultLogger().warn(`Failed to generate updates for Dockerfile ${filePath}:`, error)
    }
  }

  return fileUpdates
}
