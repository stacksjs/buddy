import type { UpdateCandidate, VersionCandidate } from '../../rules/version-policy'
import type { RunContext } from '../../run-context'
import type { PackageFile } from '../../types'
import { AsyncMemo, mapWithConcurrency } from '../../utils/concurrency'
import { getGitHubServerUrl } from '../../utils/endpoints'
import { getGitHubReadToken } from '../../utils/github-auth'
import { getUpdateType } from '../../utils/helpers'
import { isAtOrAheadActionVersion, shouldRespectVersion } from './versions'

/**
 * Check workflow actions for newer releases.
 *
 * @param packageFiles - Scanned files, filtered to workflows here
 * @returns Updates, with a commit SHA for actions pinned to one
 */
export async function checkGitHubActionsForUpdates(context: RunContext, packageFiles: PackageFile[]): Promise<UpdateCandidate[]> {
  const { fetchActionTagCommit, fetchLatestActionVersion, isGitHubActionsFile, isVersionRef, sameActionVersion } = await import('../../utils/github-actions-parser')
  const { fetchGitHubReleases } = await import('../../utils/github-releases')
  const githubToken = getGitHubReadToken(context.config)

  const updates: UpdateCandidate[] = []

  // Filter to only GitHub Actions files
  const githubActionsFiles = packageFiles.filter(file => isGitHubActionsFile(file.path))

  context.logger.info(`🔍 Found ${githubActionsFiles.length} GitHub Actions workflow files`)

  // PARALLEL: Collect all action dependencies from all files
  const allActionChecks: Array<{ file: PackageFile, dep: any }> = []
  for (const file of githubActionsFiles) {
    const actionDeps = file.dependencies.filter(dep => dep.type === 'github-actions')
    context.logger.info(`Found ${actionDeps.length} GitHub Actions in ${file.path}`)
    actionDeps.forEach(dep => allActionChecks.push({ file, dep }))
  }

  // PARALLEL: Fetch all action versions concurrently
  context.logger.info(`⚡ Checking ${allActionChecks.length} GitHub Actions in parallel...`)
  // Ten workflows use `actions/checkout`; one request answers for all.
  const latestVersions = new AsyncMemo<string | null>()
  const releasesOf = new AsyncMemo<Awaited<ReturnType<typeof fetchGitHubReleases>>>()
  const actionResults = await mapWithConcurrency(allActionChecks, async ({ file, dep }) => {
    try {
      context.logger.info(`Checking action: ${dep.name}@${dep.currentVersion}`)

      if (!dep.currentVersion || dep.currentVersion === 'unknown' || (!dep.metadata?.pinnedSha && shouldRespectVersion(context, dep.currentVersion))) {
        context.logger.debug(`Skipping action ${dep.name}@${dep.currentVersion} - version should be respected`)
        return null
      }

      if (!dep.metadata?.pinnedSha && !isVersionRef(dep.currentVersion)) {
        context.logger.debug(`Skipping ${dep.name}@${dep.currentVersion}: it follows a branch, not a version`)
        return null
      }

      // Fetch latest version for this action
      const latestVersion = await latestVersions.get(dep.name, () => fetchLatestActionVersion(dep.name, githubToken))
      if (latestVersion && !isVersionRef(latestVersion)) {
        context.logger.debug(`Skipping ${dep.name}: its latest release, ${latestVersion}, is not a version`)
        return null
      }

      // Releases between the current version and the newest, for when a
      // policy rules the newest one out.
      const olderReleases = async (current: string): Promise<VersionCandidate[]> => {
        const [owner, repo] = dep.name.split('/')
        const releases = await releasesOf.get(`${owner}/${repo}`, () => fetchGitHubReleases(owner!, repo!, githubToken))
        return releases
          .filter(({ tag }) => isVersionRef(tag)
            && tag !== latestVersion
            && !isAtOrAheadActionVersion(current, tag)
            && isAtOrAheadActionVersion(latestVersion!, tag))
          .sort((a, b) => isAtOrAheadActionVersion(a.tag, b.tag) ? -1 : 1)
          .map(({ tag, publishedAt }) => ({
            version: tag,
            updateType: getUpdateType(current, tag),
            ...(publishedAt ? { publishedAt } : {}),
            ...(dep.metadata?.pinnedSha
              ? {
                  resolve: async () => {
                    const sha = await fetchActionTagCommit(dep.name, tag, githubToken)
                    return sha ? { sha } : null
                  },
                }
              : {}),
          }))
      }

      if (latestVersion && dep.metadata?.pinnedSha) {
        // A SHA pin is compared through its `# vX.Y.Z` comment: a SHA never
        // equals a tag, so comparing them directly proposed an "update" on
        // every run and would have replaced the immutable pin with a tag.
        const pinnedVersion = dep.metadata.pinnedVersion
        if (!pinnedVersion) {
          context.logger.info(`Skipping ${dep.name}@${dep.currentVersion}: a SHA pin without a version comment cannot be compared`)
          return null
        }
        if (sameActionVersion(pinnedVersion, latestVersion) || isAtOrAheadActionVersion(pinnedVersion, latestVersion)) {
          context.logger.info(`No update needed for ${dep.name}: already pinned to ${pinnedVersion} (latest: ${latestVersion})`)
          return null
        }
        const sha = await fetchActionTagCommit(dep.name, latestVersion, githubToken)
        if (!sha) {
          context.logger.warn(`Could not resolve ${dep.name}@${latestVersion} to a commit; leaving the SHA pin alone`)
          return null
        }
        const updateType = getUpdateType(pinnedVersion, latestVersion)
        context.logger.info(`Update available: ${dep.name} ${pinnedVersion} → ${latestVersion} (${updateType}, pinned)`)
        return {
          name: dep.name,
          currentVersion: dep.currentVersion,
          newVersion: latestVersion,
          updateType,
          dependencyType: 'github-actions' as const,
          file: file.path,
          metadata: undefined,
          resolved: { sha },
          alternatives: () => olderReleases(pinnedVersion),
          releaseNotesUrl: `${getGitHubServerUrl(context.config)}/${dep.name}/releases`,
          changelogUrl: undefined,
          homepage: `${getGitHubServerUrl(context.config)}/${dep.name}`,
        }
      }

      if (latestVersion) {
        context.logger.info(`Latest version for ${dep.name}: ${latestVersion}`)

        if (latestVersion !== dep.currentVersion && !isAtOrAheadActionVersion(dep.currentVersion, latestVersion)) {
          // Determine update type
          const updateType = getUpdateType(dep.currentVersion, latestVersion)

          context.logger.info(`Update available: ${dep.name} ${dep.currentVersion} → ${latestVersion} (${updateType})`)

          return {
            name: dep.name,
            currentVersion: dep.currentVersion,
            newVersion: latestVersion,
            updateType,
            dependencyType: 'github-actions' as const,
            file: file.path,
            metadata: undefined,
            alternatives: () => olderReleases(dep.currentVersion),
            releaseNotesUrl: `${getGitHubServerUrl(context.config)}/${dep.name}/releases`,
            changelogUrl: undefined,
            homepage: `${getGitHubServerUrl(context.config)}/${dep.name}`,
          }
        }
        else {
          context.logger.info(`No update needed for ${dep.name}: already at ${latestVersion}`)
        }
      }
      else {
        context.logger.warn(`Could not fetch latest version for ${dep.name}`)
        context.unchecked.add(dep.name)
      }
      return null
    }
    catch (error) {
      context.logger.warn(`Failed to check version for action ${dep.name}:`, error)
      context.unchecked.add(dep.name)
      return null
    }
  })

  const validUpdates = actionResults.filter((update): update is NonNullable<typeof update> => update !== null)
  updates.push(...validUpdates)

  context.logger.info(`Generated ${updates.length} GitHub Actions updates`)

  // Additional safety: deduplicate updates by name, version, and file
  // This ensures no duplicate PackageUpdate objects make it to PR generation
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

  context.logger.info(`After deduplication: ${deduplicatedUpdates.length} unique GitHub Actions updates`)

  return deduplicatedUpdates
}
