import type { BuddyConfig } from '../types'
import process from 'node:process'
import { DEFAULT_GITHUB_API_URL, getGitHubApiUrl } from './endpoints'
import { getGitHubReadToken } from './github-auth'
import { fetchWithTimeout } from './http'

/** Options for {@link readGitHub}. */
export interface GitHubReadOptions {
  /** Loaded configuration, which can name the server and its token */
  config?: BuddyConfig | undefined
  /** Token for the configured GitHub (default: the one from the configuration or the environment) */
  token?: string | undefined
  /** Set when the repository is known to be on github.com */
  isPublic?: boolean
}

/**
 * Read from the GitHub API about a repository this project depends on.
 *
 * With GitHub Enterprise the project and its dependencies are on different
 * hosts. Anything on github.com is asked for there, without the Enterprise
 * token, which it would reject. `GITHUB_COM_TOKEN` authenticates those
 * requests when set.
 *
 * @param path - Path below the API root, such as `/repos/acme/app/releases`
 * @param options - Which token to use, and where the repository is
 * @returns The response, whatever its status
 */
export async function readGitHub(path: string, options: GitHubReadOptions = {}): Promise<Response> {
  const own = getGitHubApiUrl(options.config)
  const token = 'token' in options ? options.token : getGitHubReadToken(options.config)
  if (own === DEFAULT_GITHUB_API_URL)
    return request(own, path, token)

  if (!options.isPublic) {
    const response = await request(own, path, token)
    // An action can live on either: the server's own copy goes first.
    if (response.status !== 404)
      return response
  }
  return request(DEFAULT_GITHUB_API_URL, path, process.env.GITHUB_COM_TOKEN?.trim())
}

function request(base: string, path: string, token?: string): Promise<Response> {
  return fetchWithTimeout(`${base}${path}`, {
    headers: {
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'buddy',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  })
}
