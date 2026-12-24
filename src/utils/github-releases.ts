import process from 'node:process'
import { getGitHubApiUrl } from './endpoints'
import { fetchWithTimeout } from './http'
import { getDefaultLogger } from './logger'

/** A stable release of a GitHub repository. */
export interface GitHubRelease {
  tag: string
  publishedAt?: Date
}

/**
 * List a repository's stable releases, most recent first.
 *
 * @param owner - Repository owner
 * @param repo - Repository name
 * @param token - Token to authenticate with (default: the ambient one)
 * @returns Up to 100 releases, or an empty list when they cannot be read
 */
export async function fetchGitHubReleases(
  owner: string,
  repo: string,
  token: string | undefined = process.env.BUDDY_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
): Promise<GitHubRelease[]> {
  try {
    const response = await fetchWithTimeout(
      `${getGitHubApiUrl()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=100`,
      {
        headers: {
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'buddy',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      },
    )
    const releases = response.ok
      ? await response.json() as Array<{ tag_name?: string, draft?: boolean, prerelease?: boolean, published_at?: string }>
      : []

    return Array.isArray(releases)
      ? releases
          .filter(release => release.tag_name && !release.draft && !release.prerelease)
          .map(release => ({
            tag: release.tag_name!,
            ...(release.published_at ? { publishedAt: new Date(release.published_at) } : {}),
          }))
      : []
  }
  catch (error) {
    getDefaultLogger().debug(`Could not list releases of ${owner}/${repo}: ${error}`)
    return []
  }
}
