import type { RunContext } from '../run-context'
import type { GitProvider } from './provider'
import { formatError } from '../utils/errors'
import { createProvider } from './provider'

/**
 * Build the provider of the configured repository, or `null` when that or its
 * token is missing.
 *
 * `GITHUB_TOKEN` is preferred so commits are attributed to
 * `github-actions[bot]` rather than a maintainer's contribution graph;
 * `BUDDY_TOKEN` is the fallback and the source of workflow-file
 * permissions.
 */
export async function createGitProvider(context: RunContext): Promise<GitProvider | null> {
  const repository = context.config.repository
  if (!repository?.owner || !repository.name) {
    context.logger.warn('⚠️ Repository owner and name are required for pull request operations')
    return null
  }

  try {
    return await createProvider({
      provider: repository.provider,
      owner: repository.owner,
      name: repository.name,
      ...(repository.apiUrl ? { apiUrl: repository.apiUrl } : {}),
    }, { logger: context.logger, projectPath: context.projectPath })
  }
  catch (error) {
    // Missing credentials and unsupported providers are both configuration
    // problems, not run failures: the caller degrades rather than aborting.
    context.logger.warn(`⚠️ ${formatError(error)}`)
    return null
  }
}
