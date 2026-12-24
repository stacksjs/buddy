import type { RunContext } from '../../run-context'
import type { PackageFile, PackageUpdate } from '../../types'
import { latestLongTermSupport } from '../../registry/eol'
import { AsyncMemo } from '../../utils/concurrency'
import { getGitHubReadToken } from '../../utils/github-auth'

/**
 * Propose bumps to the runtimes declared under `engines`.
 *
 * Node follows its long-term support releases, Deno publishes on GitHub, and
 * the package managers publish to npm. `resolveEngineVersion` knows which is which, and the lookups are the
 * clients this instance already has, so the npm side shares the registry
 * cache with everything else in the scan.
 *
 * @param packageFiles - Every scanned manifest
 * @returns One update per engine whose constraint no longer admits the newest release
 */
export async function checkEnginesForUpdates(context: RunContext, packageFiles: PackageFile[]): Promise<PackageUpdate[]> {
  const { bumpEngineConstraint, engineUpdateType, resolveEngineVersion } = await import('../package-json-extras')
  const { fetchLatestActionVersion } = await import('../../utils/github-actions-parser')

  const engines = packageFiles.flatMap(file =>
    file.dependencies
      .filter(dep => dep.type === 'engines')
      .map(dep => ({ file, dep })),
  )

  if (engines.length === 0)
    return []

  context.logger.info(`⚡ Checking ${engines.length} engine constraint(s)...`)

  const lookups = {
    npm: (name: string) => context.registry.getLatestVersion(name),
    // The action fetcher takes `owner/repo` and returns the latest release
    // tag, which is exactly the shape a runtime's GitHub releases have.
    github: (repo: string) => fetchLatestActionVersion(repo, getGitHubReadToken(context.config)),
    lts: (product: string) => latestLongTermSupport(product),
  }
  const versions = new AsyncMemo<string | null>()

  const checks = engines.map(async ({ file, dep }): Promise<PackageUpdate | null> => {
    try {
      const latest = await versions.get(dep.name, () => resolveEngineVersion(dep.name, lookups))
      if (!latest) {
        context.logger.warn(`Could not find the latest version of ${dep.name}`)
        context.unchecked.add(dep.name)
        return null
      }

      const proposed = bumpEngineConstraint(dep.currentVersion, latest)
      if (!proposed) {
        context.logger.debug(`${dep.name} ${dep.currentVersion} already admits ${latest}`)
        return null
      }

      context.logger.info(`Update available: ${dep.name} ${dep.currentVersion} → ${proposed}`)

      return {
        name: dep.name,
        currentVersion: dep.currentVersion,
        newVersion: proposed,
        updateType: engineUpdateType(dep.currentVersion, proposed),
        dependencyType: 'engines',
        file: file.path,
      }
    }
    catch (error) {
      context.logger.warn(`Could not check engine ${dep.name}:`, error)
      context.unchecked.add(dep.name)
      return null
    }
  })

  return (await Promise.all(checks)).filter((update): update is PackageUpdate => update !== null)
}
