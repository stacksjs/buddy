import type { BuddyConfig } from '../types'
import process from 'node:process'

export interface RepositoryResolution {
  /** The owner/name buddy will operate on, if it could be determined. */
  owner?: string
  name?: string
  /** Where the value came from. */
  source: 'config' | 'environment' | 'unresolved'
  /** True when a CI-provided repository replaced a conflicting configured value. */
  overrodeConfig: boolean
  /** Human-readable explanation, present only when an override happened. */
  warning?: string
}

/**
 * Split an `owner/name` path, keeping any intermediate segments in the owner.
 *
 * GitLab's `CI_PROJECT_PATH` carries the full subgroup path, and those
 * segments are part of the project's address — truncating `group/sub/repo` to
 * `group/sub` would target a project that does not exist.
 */
function parseRepositoryPath(value: string | undefined): { owner: string, name: string } | null {
  if (!value)
    return null

  const segments = value.split('/').filter(Boolean)
  if (segments.length < 2)
    return null

  return { owner: segments.slice(0, -1).join('/'), name: segments[segments.length - 1] }
}

/**
 * The CI variable each platform exposes the repository through.
 *
 * Read in order, so a runner that sets more than one (a GitLab job mirroring
 * from GitHub, say) resolves deterministically rather than by whichever
 * happened to be checked first.
 */
export const REPOSITORY_ENV_VARS: string[] = [
  // GitHub Actions
  'GITHUB_REPOSITORY',
  // GitLab CI — full path including subgroups
  'CI_PROJECT_PATH',
  // Bitbucket Pipelines
  'BITBUCKET_REPO_FULL_NAME',
]

/** Resolve the repository and hosting provider from whichever CI exposes it. */
function detectRepository(env: Record<string, string | undefined>): { owner: string, name: string, provider: 'github' | 'gitlab' | 'bitbucket' } | null {
  const providerByVar: Record<string, 'github' | 'gitlab' | 'bitbucket'> = {
    GITHUB_REPOSITORY: 'github',
    CI_PROJECT_PATH: 'gitlab',
    BITBUCKET_REPO_FULL_NAME: 'bitbucket',
  }

  for (const name of REPOSITORY_ENV_VARS) {
    const parsed = parseRepositoryPath(env[name])
    if (parsed)
      return { ...parsed, provider: providerByVar[name] ?? 'github' }
  }

  return null
}

/**
 * Which git host this CI job runs for.
 *
 * @param env - Environment of the job
 * @returns The host, or null outside CI
 */
export function detectProvider(env: Record<string, string | undefined> = process.env): 'github' | 'gitlab' | 'bitbucket' | null {
  return detectRepository(env)?.provider ?? null
}

/**
 * Resolve the repository buddy should operate on, mutating the config in place.
 *
 * The CI-provided repository wins over a configured owner/name whenever the two
 * disagree — `GITHUB_REPOSITORY`, `CI_PROJECT_PATH` or `BITBUCKET_REPO_FULL_NAME`
 * depending on the platform.
 * buddy commits and pushes through the local checkout's `origin`, so the API
 * target must be the repository that is actually checked out — a config pointing
 * elsewhere (commonly a value copy-pasted from another project's config) can only
 * produce 403s and updates aimed at the wrong repo.
 *
 * A configured `dashboard.issueNumber` is dropped when the repository is overridden,
 * since an issue number is only meaningful within the repository it came from.
 *
 * @param config - Configuration to resolve and mutate
 * @param env - Environment to read the repository from (defaults to `process.env`)
 * @returns Details of what was resolved and whether the config was overridden
 * @example
 * ```ts
 * const result = resolveRepositoryConfig(config)
 * if (result.warning)
 *   logger.warn(result.warning)
 * ```
 */
export function resolveRepositoryConfig(
  config: BuddyConfig,
  env: Record<string, string | undefined> = process.env,
): RepositoryResolution {
  if (!config.repository)
    return { source: 'unresolved', overrodeConfig: false }

  const configured = config.repository
  const detected = detectRepository(env)
  const hasConfigured = Boolean(configured.owner && configured.name)

  if (!detected) {
    return hasConfigured
      ? { owner: configured.owner, name: configured.name, source: 'config', overrodeConfig: false }
      : { source: 'unresolved', overrodeConfig: false }
  }

  const isMismatch = hasConfigured
    && (
      configured.owner.toLowerCase() !== detected.owner.toLowerCase()
      || configured.name.toLowerCase() !== detected.name.toLowerCase()
    )

  if (isMismatch) {
    const stale = `${configured.owner}/${configured.name}`
    const warning
      = `Configured repository ${stale} does not match the checked-out repository `
        + `${detected.owner}/${detected.name}. Using ${detected.owner}/${detected.name} — buddy `
        + `operates on the checked-out repository. Update repository.owner/repository.name in your `
        + `buddy config to silence this warning.`

    configured.owner = detected.owner
    configured.name = detected.name
    configured.provider = detected.provider

    // An issue number from the stale repository does not exist here; drop it so the
    // dashboard is looked up (and created if absent) in the correct repository.
    if (config.dashboard?.issueNumber !== undefined)
      config.dashboard.issueNumber = undefined

    return { owner: detected.owner, name: detected.name, source: 'environment', overrodeConfig: true, warning }
  }

  if (!hasConfigured) {
    configured.owner = detected.owner
    configured.name = detected.name
    configured.provider = detected.provider
    return { owner: detected.owner, name: detected.name, source: 'environment', overrodeConfig: false }
  }

  if (!configured.provider)
    configured.provider = detected.provider

  return { owner: configured.owner, name: configured.name, source: 'config', overrodeConfig: false }
}
