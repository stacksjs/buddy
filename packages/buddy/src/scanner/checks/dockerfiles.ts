import type { UpdateCandidate } from '../../rules/version-policy'
import type { RunContext } from '../../run-context'
import type { PackageFile } from '../../types'
import { tagUpdateType } from '../../registry/docker-tags'
import { imageHomepage } from '../../registry/oci-client'
import { AsyncMemo, mapWithConcurrency } from '../../utils/concurrency'
import { shouldRespectVersion } from './versions'

/**
 * Check Dockerfiles for updates
 */
export async function checkDockerfilesForUpdates(context: RunContext, packageFiles: PackageFile[]): Promise<UpdateCandidate[]> {
  const { fetchDockerImageUpgrades } = await import('../../utils/dockerfile-parser')

  const updates: UpdateCandidate[] = []

  // Dockerfiles, Compose files, and workflows that run in a container
  const dockerfiles = packageFiles.filter(file => file.dependencies.some(dep => dep.type === 'docker-image'))

  context.logger.info(`🔍 Found ${dockerfiles.length} file(s) that name images`)

  // PARALLEL: Collect all Docker image dependencies from all files
  const allImageChecks: Array<{ file: PackageFile, dep: any }> = []
  for (const file of dockerfiles) {
    const imageDeps = file.dependencies.filter(dep => dep.type === 'docker-image')
    context.logger.info(`Found ${imageDeps.length} Docker images in ${file.path}`)
    imageDeps.forEach(dep => allImageChecks.push({ file, dep }))
  }

  // PARALLEL: Fetch all Docker image versions concurrently
  context.logger.info(`⚡ Checking ${allImageChecks.length} Docker images in parallel...`)
  const upgrades = new AsyncMemo<string[] | null>()
  const imageResults = await mapWithConcurrency(allImageChecks, async ({ file, dep }) => {
    try {
      context.logger.info(`Checking Docker image: ${dep.name}:${dep.currentVersion}`)

      if (shouldRespectVersion(context, dep.currentVersion)) {
        context.logger.debug(`Skipping ${dep.name} - version "${dep.currentVersion}" should be respected`)
        return null
      }

      // The current tag is passed so its variant and precision survive: an
      // `-alpine` image must not be "updated" to a Debian one.
      const newer = await upgrades.get(`${dep.name}:${dep.currentVersion}`, () => fetchDockerImageUpgrades(dep.name, dep.currentVersion, {
        ...(context.config.registries?.docker ? { registries: context.config.registries.docker } : {}),
        ...(context.config.packages?.includePrerelease !== undefined
          ? { includePrerelease: context.config.packages.includePrerelease }
          : {}),
      }))
      if (!newer) {
        context.logger.warn(`Could not fetch latest version for Docker image ${dep.name}`)
        context.unchecked.add(dep.name)
        return null
      }
      const [latestVersion, ...olderVersions] = newer

      if (!latestVersion) {
        context.logger.info(`No update needed for ${dep.name}: nothing newer than ${dep.currentVersion}`)
        return null
      }

      const updateType = tagUpdateType(dep.currentVersion, latestVersion)
      context.logger.info(`Update available: ${dep.name} ${dep.currentVersion} → ${latestVersion} (${updateType})`)
      const homepage = imageHomepage(dep.name)

      return {
        name: dep.name,
        currentVersion: dep.currentVersion,
        newVersion: latestVersion,
        updateType,
        dependencyType: 'docker-image' as const,
        file: file.path,
        alternatives: () => olderVersions.map(version => ({
          version,
          updateType: tagUpdateType(dep.currentVersion, version),
        })),
        metadata: undefined,
        changelogUrl: undefined,
        ...(homepage ? { releaseNotesUrl: `${homepage}/tags`, homepage } : {}),
      }
    }
    catch (error) {
      context.logger.warn(`Failed to check version for Docker image ${dep.name}:`, error)
      context.unchecked.add(dep.name)
      return null
    }
  })

  const validUpdates = imageResults.filter((update): update is NonNullable<typeof update> => update !== null)
  updates.push(...validUpdates)

  context.logger.info(`Generated ${updates.length} Docker image updates`)

  // Deduplicate updates by name, version, and file
  const deduplicatedUpdates = updates.reduce((acc, update) => {
    const existing = acc.find(u =>
      u.name === update.name
      && u.currentVersion === update.currentVersion
      && u.newVersion === update.newVersion
      && u.file === update.file,
    )
    if (!existing) {
      acc.push(update)
    }
    return acc
  }, [] as UpdateCandidate[])

  context.logger.info(`After deduplication: ${deduplicatedUpdates.length} unique Docker image updates`)

  return deduplicatedUpdates
}
