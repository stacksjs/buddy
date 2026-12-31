import type { BuddyConfig } from '../types'
import process from 'node:process'
import { DEFAULT_GITHUB_API_URL, DEFAULT_GITHUB_SERVER_URL, getGitHubApiUrl, getGitHubServerUrl } from './endpoints'
import { detectProvider } from './repository'

/**
 * The token for reading releases, tags and advisories from GitHub.
 *
 * `BUDDY_TOKEN` and `repository.token` belong to whichever host the repository
 * is on. For a GitLab or Bitbucket project that is not GitHub, so only a token
 * named after GitHub is sent there. `GITHUB_COM_TOKEN` is always one of
 * github.com, so an Enterprise server never gets it.
 *
 * @param config - Loaded configuration, which names the host
 * @param env - Environment to read tokens from
 * @returns A token, or undefined to read anonymously
 * @example
 * ```ts
 * const token = getGitHubReadToken(config)
 * const headers = token ? { Authorization: `Bearer ${token}` } : {}
 * ```
 */
export function getGitHubReadToken(
  config?: BuddyConfig,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const own = (config?.repository?.provider ?? detectProvider(env) ?? 'github') === 'github'
    ? [config?.repository?.token, env.BUDDY_TOKEN]
    : []

  const isEnterprise = getGitHubApiUrl(config) !== DEFAULT_GITHUB_API_URL
  const forPublic = isEnterprise ? undefined : env.GITHUB_COM_TOKEN
  return [...own, env.GITHUB_TOKEN, env.GH_TOKEN, forPublic].map(token => token?.trim()).find(Boolean)
}

/**
 * The token for pulling from GitHub's container registry.
 *
 * It only knows tokens github.com issued, so one from an Enterprise server or
 * another git host stays here.
 *
 * @param env - Environment to read tokens from
 */
export function getGitHubPackagesToken(env: Record<string, string | undefined> = process.env): string | undefined {
  if ((env.GITHUB_SERVER_URL?.trim().replace(/\/+$/, '') || getGitHubServerUrl()) !== DEFAULT_GITHUB_SERVER_URL)
    return undefined
  return env.GITHUB_TOKEN?.trim() || (env.GITHUB_REPOSITORY ? env.BUDDY_TOKEN?.trim() : undefined) || undefined
}
