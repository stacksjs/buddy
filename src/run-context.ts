import type { AiClient } from './ai'
import type { BuddyConfig } from './types'
import type { BaseSnapshot } from './utils/worktree'
import { EventBus } from './events/bus'
import { createSinks } from './events/sinks'
import { RegistryClient } from './registry/registry-client'
import { PackageScanner } from './scanner/package-scanner'
import { SecurityAdvisoryService } from './services/security-advisories'
import { baseBranchOf } from './utils/base-branch'
import { Logger, setDefaultLogger } from './utils/logger'
import { resolveRepositoryConfig } from './utils/repository'
import { withBaseSnapshot } from './utils/worktree'

/** What every step of a dependency run works with. */
export interface RunContext {
  readonly config: BuddyConfig
  /** Directory the manifests are read from. */
  readonly projectPath: string
  readonly logger: Logger
  readonly scanner: PackageScanner
  readonly registry: RegistryClient
  /** Kept for the run, so that an advisory is read once. */
  readonly advisories: SecurityAdvisoryService
  /** The notification bus of this run. */
  readonly events: EventBus
  /** Dependencies outside the package registries that could not be looked up. */
  readonly unchecked: Set<string>
  /** Whether Buddy closed a pull request before it marked the ones it closes. */
  readonly olderClosures: Map<number, Promise<boolean>>
  /** One client for all groups, so that a token budget covers the whole run. */
  upgradeAi?: AiClient | null
}

/**
 * Set up a run.
 *
 * @param config - Resolved configuration; a missing owner or name is filled in
 * from `GITHUB_REPOSITORY`, and one that disagrees with it is replaced
 * @param projectPath - Directory the manifests are read from
 */
export function createRunContext(config: BuddyConfig, projectPath: string): RunContext {
  const logger = new Logger(config.verbose ?? false, config.logLevel)

  // Module-level helpers (dependency-file parsers, lock-file regeneration,
  // the GitHub provider) are handed no logger, so they read the process-wide
  // default. Setting it here means one `logLevel` governs every line buddy
  // prints, including from library use.
  setDefaultLogger(logger)

  const repository = resolveRepositoryConfig(config)
  if (repository.warning)
    logger.warn(`⚠️ ${repository.warning}`)
  else if (repository.source === 'environment')
    logger.info(`Auto-detected repository: ${repository.owner}/${repository.name} from GITHUB_REPOSITORY`)

  let events: EventBus | undefined
  return {
    config,
    projectPath,
    logger,
    scanner: new PackageScanner(projectPath, logger, config.packages?.ignorePaths),
    registry: new RegistryClient(projectPath, logger, config),
    advisories: new SecurityAdvisoryService(logger),
    unchecked: new Set(),
    olderClosures: new Map(),
    // Built when first used, so that a configuration without destinations
    // never reads credentials it does not need.
    get events() {
      if (!events) {
        events = new EventBus(logger)
        for (const sink of createSinks(config.notifications as Parameters<typeof createSinks>[0]))
          events.register(sink)
      }
      return events
    },
  }
}

/**
 * Run `use` against a clean snapshot of the branch pull requests target.
 *
 * @param context - The run
 * @param use - Work to do; the snapshot is removed when it settles
 */
export async function onBaseBranch<T>(context: RunContext, use: (snapshot: BaseSnapshot) => Promise<T>): Promise<T> {
  return await withBaseSnapshot({
    projectPath: context.projectPath,
    baseBranch: await baseBranchOf(context.config, context.projectPath),
    logger: context.logger,
  }, use)
}
