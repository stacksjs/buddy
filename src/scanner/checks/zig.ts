import type { UpdateCandidate } from '../../rules/version-policy'
import type { RunContext } from '../../run-context'
import type { PackageFile } from '../../types'
import { getGitHubReadToken } from '../../utils/github-auth'
import { getUpdateType } from '../../utils/helpers'
import { compareVersionsSafe, shouldRespectVersion } from './versions'

/**
 * Check `build.zig.zon` dependencies for newer upstream releases.
 *
 * Zig package hashes are content-addressed, so an update has to rewrite both
 * the URL and its hash — and only `zig fetch` can compute the replacement.
 * When the toolchain is unavailable the whole pass is skipped rather than
 * proposing a manifest that would fail `zig build` with a hash mismatch.
 *
 * @param packageFiles - Scanned files, filtered to Zig manifests here
 * @returns Updates with the resolved hash carried in metadata
 */
export async function checkZigForUpdates(context: RunContext, packageFiles: PackageFile[]): Promise<UpdateCandidate[]> {
  const { isZigManifest } = await import('../../utils/zig-parser')
  const { fetchLatestZigVersion, fetchZigHash, isZigAvailable, parseZigSource, zigUrlForVersion }
    = await import('../../utils/zig-registry')
  const { fetchGitHubReleases } = await import('../../utils/github-releases')

  const zigFiles = packageFiles.filter(file => isZigManifest(file.path))
  if (zigFiles.length === 0)
    return []

  if (!(await isZigAvailable())) {
    context.logger.warn(
      '⚠️ Found Zig manifests but the zig toolchain is not available. '
      + 'Skipping Zig updates: their content-addressed hashes cannot be recomputed without `zig fetch`.',
    )
    return []
  }

  const token = getGitHubReadToken(context.config)
  const candidates = zigFiles.flatMap(file =>
    file.dependencies
      .filter(dep => dep.type === 'zig-dependencies')
      .map(dep => ({ file, dep })),
  )

  context.logger.info(`⚡ Checking ${candidates.length} Zig dependencies...`)

  const results = await Promise.all(candidates.map(async ({ file, dep }): Promise<UpdateCandidate | null> => {
    const url = dep.metadata?.url
    if (!url) {
      context.logger.debug(`Skipping ${dep.name}: no URL recorded`)
      return null
    }

    const source = parseZigSource(url)
    if (!source) {
      context.logger.debug(`Skipping ${dep.name}: only GitHub-hosted Zig dependencies can be checked`)
      return null
    }

    if (!dep.currentVersion || dep.currentVersion === 'unknown' || shouldRespectVersion(context, dep.currentVersion)) {
      context.logger.debug(`Skipping ${dep.name}: version "${dep.currentVersion}" should be respected or is unknown`)
      return null
    }

    const latest = await fetchLatestZigVersion(source, token)
    if (!latest || latest === dep.currentVersion)
      return null

    if (compareVersionsSafe(dep.currentVersion, latest) === 'at-or-beyond') {
      context.logger.debug(`Skipping ${dep.name}: ${latest} is not newer than ${dep.currentVersion}`)
      return null
    }

    const newUrl = zigUrlForVersion(url, latest)
    const hash = await fetchZigHash(newUrl)
    if (!hash) {
      context.logger.warn(`⚠️ Skipping ${dep.name} ${dep.currentVersion} → ${latest}: could not compute its package hash`)
      return null
    }

    let listed: Promise<Array<{ version: string, publishedAt?: Date }>> | undefined
    const releases = () => listed ??= fetchGitHubReleases(source.owner, source.repo, token, true).then(entries =>
      entries.map(({ tag, publishedAt }) => ({
        version: tag.trim().replace(/^v/i, ''),
        ...(publishedAt ? { publishedAt } : {}),
      })))

    context.logger.info(`📦 ${dep.name}: ${dep.currentVersion} → ${latest}`)
    return {
      name: dep.name,
      currentVersion: dep.currentVersion,
      newVersion: latest,
      updateType: getUpdateType(dep.currentVersion, latest),
      dependencyType: 'zig-dependencies' as const,
      file: file.path,
      resolved: { url: newUrl, hash },
      publishedAt: async () =>
        (await releases()).find(({ version }) => version === latest)?.publishedAt ?? null,
      alternatives: async () => (await releases())
        .filter(({ version }) => compareVersionsSafe(dep.currentVersion, version) === 'behind'
          && compareVersionsSafe(version, latest) === 'behind')
        .sort((a, b) => Bun.semver.order(b.version, a.version))
        .map(({ version, publishedAt }) => ({
          version,
          updateType: getUpdateType(dep.currentVersion, version),
          ...(publishedAt ? { publishedAt } : {}),
          resolve: async () => {
            const releaseUrl = zigUrlForVersion(url, version)
            const releaseHash = await fetchZigHash(releaseUrl)
            return releaseHash ? { url: releaseUrl, hash: releaseHash } : null
          },
        })),
    }
  }))

  return results.filter(update => update !== null)
}
