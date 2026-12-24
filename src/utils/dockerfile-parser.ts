import type { DockerRegistryConfig } from '../registry/oci-client'
import type { ImageReference } from './image-references'
import type { Dependency, PackageFile, PackageUpdate } from '../types'
import { selectUpgradeTags } from '../registry/docker-tags'
import { OciClient, parseImageRef } from '../registry/oci-client'
import { keepLongTermSupport } from '../registry/eol'
import { isGitHubActionsFile } from './github-actions-parser'
import { dockerfileImages, editsFor, isComposeFile, yamlImages } from './image-references'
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
 * Whether a file can name container images Buddy updates: a Dockerfile, a
 * Compose file, a workflow or an action.
 *
 * @param filePath - Path to test
 */
export function canNameImages(filePath: string): boolean {
  return isDockerfile(filePath) || isComposeFile(filePath) || isGitHubActionsFile(filePath)
}

function imagesIn(filePath: string, content: string): ImageReference[] {
  return isDockerfile(filePath) ? dockerfileImages(content) : yamlImages(filePath, content)
}

/**
 * The images a file names, as dependencies.
 *
 * @param filePath - Path of the file
 * @param content - Its contents
 */
export function imageDependencies(filePath: string, content: string): Dependency[] {
  return imagesIn(filePath, content).map(({ name, version }) => ({
    name,
    currentVersion: version,
    type: 'docker-image',
    file: filePath,
  }))
}

/**
 * Parse a Dockerfile or a Compose file to extract image dependencies with versions
 */
export async function parseDockerfile(filePath: string, content: string): Promise<PackageFile | null> {
  if (!isDockerfile(filePath) && !isComposeFile(filePath))
    return null
  return {
    path: filePath,
    type: isComposeFile(filePath) ? 'compose' : 'Dockerfile',
    content,
    dependencies: imageDependencies(filePath, content),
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
  return (await fetchDockerImageUpgrades(imageName, currentTag, options))?.[0] ?? null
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
 * @returns Newer tags, empty when there are none; null when that could not be found out
 */
export async function fetchDockerImageUpgrades(
  imageName: string,
  currentTag?: string,
  options: DockerLookupOptions = {},
): Promise<string[] | null> {
  try {
    const cleanName = imageName.replace(/\s*\(.*\)$/, '')
    const ref = parseImageRef(currentTag ? `${cleanName}:${currentTag}` : cleanName)
    const client = new OciClient({
      ...(options.registries ? { registries: options.registries } : {}),
      logger: getDefaultLogger(),
    })

    const tags = await client.listTags(ref)
    if (!tags)
      return null
    const upgrades = selectUpgradeTags(ref.tag, tags, {
      includePrerelease: options.includePrerelease ?? false,
    })
    return await keepLongTermSupport(cleanName, ref.tag, upgrades)
  }
  catch (error) {
    getDefaultLogger().warn(`Failed to fetch versions of Docker image ${imageName}:`, error)
    return null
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

/** Tags that move on their own, which nobody wants replaced by a version. */
const FLOATING_TAGS = ['latest', 'main', 'master', 'develop', 'dev', 'stable']

/**
 * Update the image versions in a Dockerfile, Compose file, workflow or action
 */
export async function updateDockerfile(
  filePath: string,
  content: string,
  updates: PackageUpdate[],
  registries?: DockerRegistryConfig,
): Promise<string> {
  if (!canNameImages(filePath)) {
    getDefaultLogger().info(`⚠️ updateDockerfile: ${filePath} names no images, returning original content`)
    return content
  }

  const edits = new Map<number, { start: number, end: number, text: string }>()
  for (const reference of imagesIn(filePath, content)) {
    const { name, version } = reference
    const update = updates.find(({ dependencyType, ...update }) => dependencyType === 'docker-image'
      && update.name.replace(/\s*\(.*\)$/, '').toLowerCase() === name.toLowerCase()
      && (!update.currentVersion || update.currentVersion === version))
    if (!update || reference.tagChunks.length === 0 || FLOATING_TAGS.includes(version.toLowerCase()))
      continue

    // A pinned reference has to move both halves together. Writing the new
    // tag beside the old digest would leave the old image running while the
    // file claims otherwise, and dropping the digest silently unpins an image
    // somebody pinned on purpose — both worse than not updating.
    const digest = reference.digest
      ? await resolveDockerDigest(name, update.newVersion, registries).catch(() => null)
      : null
    if (reference.digest && !digest) {
      getDefaultLogger().warn(`⚠️ Leaving ${name} pinned at ${version}: could not resolve the digest for ${update.newVersion}`)
      continue
    }

    const needed = editsFor(reference, update.newVersion, digest ?? undefined)
    if (!needed) {
      getDefaultLogger().warn(`⚠️ Leaving ${name} at ${version} in ${filePath}: ${update.newVersion} does not fit the way its tag is put together`)
      continue
    }
    // Stages can share an argument; it moves once.
    for (const edit of needed) {
      if (!edits.has(edit.start))
        edits.set(edit.start, edit)
    }
    getDefaultLogger().info(`📝 Updated ${name}: ${version} → ${update.newVersion}${digest ? ' (digest re-resolved)' : ''}`)
  }

  // By position, last first: the same text can be part of another line, such as
  // `node:20` in `node:20-alpine`, or sit in a comment.
  return [...edits.values()]
    .sort((a, b) => b.start - a.start)
    .reduce((text, { start, end, text: replacement }) => `${text.slice(0, start)}${replacement}${text.slice(end)}`, content)
}

/**
 * Generate file changes for the files that name images.
 *
 * @param updates - Image updates
 * @param registries - Registry credentials, for digests
 * @param projectPath - Directory the files are in
 * @param written - Changes already made to the same files, which these build on
 */
export async function generateDockerfileUpdates(
  updates: PackageUpdate[],
  registries?: DockerRegistryConfig,
  projectPath?: string,
  written: ReadonlyArray<{ path: string, content: string }> = [],
): Promise<Array<{ path: string, content: string, type: 'update' }>> {
  const fileUpdates: Array<{ path: string, content: string, type: 'update' }> = []

  // Group updates by file
  const updatesByFile = new Map<string, PackageUpdate[]>()

  for (const update of updates) {
    if (update.dependencyType === 'docker-image' && canNameImages(update.file)) {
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
        const currentContent = written.find(({ path }) => path === filePath)?.content ?? fs.readFileSync(fullPath, 'utf-8')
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
