import type { UpdateCandidate } from '../../rules/version-policy'
import type { RunContext } from '../../run-context'
import type { PackageFile } from '../../types'
import { getUpdateType } from '../../utils/helpers'
import { isNewerVersion, shouldRespectVersion } from './versions'

/**
 * Check dependency files for updates using ts-pantry
 */
export async function checkDependencyFilesForUpdates(context: RunContext, packageFiles: PackageFile[]): Promise<UpdateCandidate[]> {
  const { isDependencyFile } = await import('../../utils/dependency-file-parser')
  const { resolveDependencyFile } = await import('ts-pantry')

  const updates: UpdateCandidate[] = []

  // Filter to only dependency files (not package.json or lock files)
  const dependencyFiles = packageFiles.filter(file => isDependencyFile(file.path))

  context.logger.info(`⚡ Checking ${dependencyFiles.length} dependency files in parallel...`)

  // PARALLEL: Process all dependency files concurrently
  const filePromises = dependencyFiles.map(async (file) => {
    try {
      context.logger.info(`Checking dependency file: ${file.path}`)

      // Use ts-pantry to resolve latest versions
      const resolved = await resolveDependencyFile(file.path)

      const fileUpdates: UpdateCandidate[] = []

      for (const dep of resolved.allDependencies || []) {
        if (shouldRespectVersion(context, dep.constraint)) {
          context.logger.debug(`Skipping ${dep.name} - version "${dep.constraint}" should be respected`)
          continue
        }

        // Compare constraint version with resolved version
        if (dep.constraint !== dep.version && dep.version) {
          // Extract version prefix (^, ~, >=, etc.) from constraint
          // const prefixMatch = dep.constraint.match(/^(\D*)/)
          // const originalPrefix = prefixMatch ? prefixMatch[1] : ''
          const constraintVersion = dep.constraint.replace(/^[\^~>=<]+/, '')

          // Ensure we only propose upgrades, never downgrades
          if (!isNewerVersion(constraintVersion, dep.version)) {
            context.logger.debug(`Skipping ${dep.name} - latest (${dep.version}) is not newer than constraint (${constraintVersion})`)
            continue
          }

          // Determine update type
          const updateType = getUpdateType(constraintVersion, dep.version)

          // Don't add prefix here - let the file updater handle prefix preservation
          // This prevents double prefixes when the constraint already has one
          const newVersion = dep.version

          fileUpdates.push({
            name: dep.name,
            currentVersion: dep.constraint,
            newVersion,
            updateType,
            dependencyType: 'dependencies',
            file: file.path,
            alternatives: async () => {
              const { getAvailableVersions } = await import('ts-pantry')
              const versions = await getAvailableVersions(dep.name as Parameters<typeof getAvailableVersions>[0])
              return versions
                .filter(version => isNewerVersion(constraintVersion, version) && isNewerVersion(version, dep.version))
                .sort((a, b) => Bun.semver.order(b, a))
                .map(version => ({ version, updateType: getUpdateType(constraintVersion, version) }))
            },
            metadata: undefined, // Could enhance with package metadata later
            releaseNotesUrl: undefined,
            changelogUrl: undefined,
            homepage: undefined,
          })
        }
      }

      return fileUpdates
    }
    catch (error) {
      context.logger.error(`Failed to check dependency file ${file.path}:`, error)
      return []
    }
  })

  // Wait for all file checks to complete
  const fileResults = await Promise.all(filePromises)
  updates.push(...fileResults.flat())

  return updates
}
