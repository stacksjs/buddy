import type { GitProvider } from '../../src/git/provider'
import type { BuddyConfig } from '../../src/types'
import type { Logger } from '../../src/utils/logger'
import process from 'node:process'
import { getConfig } from '../../src/config'
import { createProvider } from '../../src/git/provider'
import { formatError } from '../../src/utils/errors'
import { levelFromEnv, setLogLevel } from '../../src/utils/logger'

/** Options several commands share. */
export interface CLIOptions {
  verbose?: boolean
  /** Explicit config file, bypassing discovery */
  config?: string
  packages?: string
  pattern?: string
  strategy?: 'major' | 'minor' | 'patch' | 'all'
  ignore?: string
  dryRun?: boolean
  respectLatest?: boolean
  /** Comma-separated reviewers `update` assigns, overriding `pullRequest.reviewers` */
  reviewers?: string
  /** Comma-separated assignees `update` assigns, overriding `pullRequest.assignees` */
  assignees?: string
  /** Comma-separated labels `update` adds, overriding `pullRequest.labels` */
  labels?: string
  /** Which settings pages `open-settings` should open: repo, org or both. */
  type?: string
  /** Set by the generated workflow: honour the `ai.review` filters. */
  auto?: boolean
}

let _resolvedConfig: BuddyConfig | null = null

/**
 * Load the configuration once per process, and log as loudly as it says.
 *
 * `--verbose` counts before `BUDDY_LOG_LEVEL`, and that before the file.
 *
 * @param options - What was typed
 * @param options.config - Explicit config file, bypassing discovery
 * @param options.verbose - Whether everything is to be said
 */
export async function resolveConfig(options: { config?: string, verbose?: boolean } = {}): Promise<BuddyConfig> {
  if (options.config || !_resolvedConfig) {
    const config = await getConfig(options.config)
    const logLevel = options.verbose ? 'debug' : levelFromEnv() ?? config.logLevel ?? (config.verbose ? 'debug' : 'info')
    setLogLevel(logLevel)
    _resolvedConfig = { ...config, logLevel, verbose: logLevel === 'debug' }
  }
  return _resolvedConfig
}

/**
 * Say that there is nothing to update, unless nobody knows.
 *
 * @param logger - Where to say it
 * @param message - What to say when every lookup got an answer
 * @param unchecked - Dependencies whose latest version could not be looked up
 */
export function reportNoUpdates(logger: Logger, message: string, unchecked: string[] = []): void {
  if (unchecked.length === 0)
    logger.success(message)
  else
    logger.warn(`⚠️ No updates found, but ${unchecked.length} dependencies could not be checked: ${unchecked.join(', ')}`)
}

/**
 * Build the git provider for a command, or exit with a usable message.
 *
 * Every provider-backed command needs the same three things — repository
 * coordinates, a token, and a supported provider — and every one of them
 * should fail the same way. Centralising it means adding a provider touches
 * one place rather than seven.
 *
 * @param config - Resolved configuration
 * @param purpose - What the provider is needed for, used in the error
 * @param logger - Where to report the failure
 * @returns A provider bound to the configured repository
 */
export async function providerFor(config: BuddyConfig, purpose: string, logger: Logger): Promise<GitProvider> {
  if (!config.repository?.owner || !config.repository.name) {
    logger.error(`❌ Repository owner and name are required for ${purpose}`)
    logger.info('Configure repository.owner and repository.name in buddy.config.ts')
    process.exit(1)
  }

  try {
    return await createProvider({
      provider: config.repository.provider,
      owner: config.repository.owner,
      name: config.repository.name,
      ...(config.repository.token ? { token: config.repository.token } : {}),
      ...(config.repository.apiUrl ? { apiUrl: config.repository.apiUrl } : {}),
    }, { logger })
  }
  catch (error) {
    logger.error(`❌ ${formatError(error)}`)
    process.exit(1)
  }
}

