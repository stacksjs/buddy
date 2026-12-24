import type { CLI } from '@stacksjs/clapp'
import type { CLIOptions } from './shared'
import type { BuddyConfig } from '../../src/types'
import process from 'node:process'
import { emitEvent } from '../../src/events'
import { Logger } from '../../src/utils/logger'
import { resolveConfig, reportNoUpdates } from './shared'

/** Commands that find and propose dependency updates. */
export function registerUpdatesCommands(cli: CLI): void {
  cli
    .command('scan', 'Scan for dependency updates')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--packages <names>', 'Comma-separated list of packages to check')
    .option('--pattern <pattern>', 'Glob pattern to match packages')
    .option('--strategy <type>', 'Update strategy: major|minor|patch|all (default: packages.strategy from config, else all)')
    .option('--ignore <names>', 'Comma-separated list of packages to ignore')
    .option('--respect-latest', 'Respect "latest", "*", and other dynamic version indicators (default: true)')
    .option('--no-respect-latest', 'Allow updating "latest", "*", and other dynamic version indicators')
    .example('buddy scan')
    .example('buddy scan --verbose')
    .example('buddy scan --packages "react,typescript,laravel/framework"')
    .example('buddy scan --pattern "@types/*"')
    .example('buddy scan --strategy minor')
    .example('buddy scan --no-respect-latest')
    .action(async (options: CLIOptions) => {
      const { Buddy } = await import('../../src/buddy')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      try {
        logger.info('Loading configuration...')

        // Parse packages from string if provided
        let packages: string[] | undefined
        if (options.packages) {
          packages = options.packages.split(',').map(p => p.trim())
        }

        // Parse ignore list from string if provided
        let ignore: string[] | undefined
        if (options.ignore) {
          ignore = options.ignore.split(',').map(p => p.trim())
        }

        // Override config with CLI options
        const finalConfig: BuddyConfig = {
          ...config,
          verbose: options.verbose ?? config.verbose,
          packages: {
            ...config.packages,
            strategy: options.strategy ?? config.packages?.strategy ?? 'all',
            ignore: ignore ?? config.packages?.ignore,
            respectLatest: options.respectLatest ?? config.packages?.respectLatest ?? true,
          },
        }

        const buddy = new Buddy(finalConfig)

        if (packages?.length) {
          logger.info(`Checking specific packages: ${packages.join(', ')}`)
          const updates = await buddy.checkPackages(packages)

          if (updates.length === 0) {
            reportNoUpdates(logger, 'All specified packages are up to date!', buddy.uncheckedDependencies)
          }
          else {
            logger.info(`Found ${updates.length} updates:`)
            for (const update of updates) {
              logger.info(`  ${update.name}: ${update.currentVersion} → ${update.newVersion} (${update.updateType})`)
            }
          }
          return
        }

        if (options.pattern) {
          logger.info(`Checking packages with pattern: ${options.pattern}`)
          const updates = await buddy.checkPackagesWithPattern(options.pattern)

          if (updates.length === 0) {
            reportNoUpdates(logger, 'All matching packages are up to date!', buddy.uncheckedDependencies)
          }
          else {
            logger.info(`Found ${updates.length} updates:`)
            for (const update of updates) {
              logger.info(`  ${update.name}: ${update.currentVersion} → ${update.newVersion} (${update.updateType})`)
            }
          }
          return
        }

        // Full project scan
        const scanResult = await buddy.scanForUpdates()

        if (scanResult.updates.length === 0) {
          reportNoUpdates(logger, 'All dependencies are up to date!', scanResult.unchecked)
          return
        }

        logger.info(`\nScan Results:`)
        logger.info(`📦 Total packages: ${scanResult.totalPackages}`)
        logger.info(`🔄 Available updates: ${scanResult.updates.length}`)
        logger.info(`⏱️  Scan duration: ${scanResult.duration}ms`)

        // Group updates by type
        const majorUpdates = scanResult.updates.filter(u => u.updateType === 'major')
        const minorUpdates = scanResult.updates.filter(u => u.updateType === 'minor')
        const patchUpdates = scanResult.updates.filter(u => u.updateType === 'patch')

        if (majorUpdates.length > 0) {
          logger.warn(`\n🚨 Major updates (${majorUpdates.length}):`)
          for (const update of majorUpdates) {
            logger.info(`  ${update.name}: ${update.currentVersion} → ${update.newVersion}`)
          }
        }

        if (minorUpdates.length > 0) {
          logger.info(`\n✨ Minor updates (${minorUpdates.length}):`)
          for (const update of minorUpdates) {
            logger.info(`  ${update.name}: ${update.currentVersion} → ${update.newVersion}`)
          }
        }

        if (patchUpdates.length > 0) {
          logger.info(`\n🔧 Patch updates (${patchUpdates.length}):`)
          for (const update of patchUpdates) {
            logger.info(`  ${update.name}: ${update.currentVersion} → ${update.newVersion}`)
          }
        }

        if (scanResult.groups.length > 0) {
          logger.info(`\n📋 Update groups (${scanResult.groups.length}):`)
          for (const group of scanResult.groups) {
            logger.info(`  ${group.name}: ${group.updates.length} updates`)
          }
        }
      }
      catch (error) {
        logger.error('Scan failed:', error)
        await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'run.failed', { command: 'scan', error: error instanceof Error ? error.message : String(error) })
        process.exit(1)
      }
    })

  cli
    .command('dashboard', 'Create or update dependency dashboard issue')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--title <title>', 'Custom dashboard title')
    .option('--issue-number <number>', 'Update specific issue number')
    .option('--pin', 'Pin the dashboard issue to the top of the issue list')
    .option('--no-pin', 'Unpin the dashboard issue')
    .example('buddy dashboard')
    .example('buddy dashboard --title "My Dependencies"')
    .example('buddy dashboard --issue-number 42')
    .example('buddy dashboard --pin')
    .action(async (options: CLIOptions & { pin?: boolean, title?: string, issueNumber?: string }) => {
      const { Buddy } = await import('../../src/buddy')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      // Explicit `false` only. Unset stays on: the setting was documented as
      // defaulting to false and was read by nothing, and enforcing that
      // literally would switch off the dashboard for every repository that
      // never wrote a `dashboard` block — the same trap `ai.review.enabled`
      // set, and the same reading that avoids it.
      if (config.dashboard?.enabled === false) {
        logger.info('ℹ️ Dashboard is disabled by config (dashboard.enabled: false)')
        return
      }

      try {
        logger.info('Creating or updating dependency dashboard...')

        // Check if repository is configured
        if (!config.repository?.owner || !config.repository.name) {
          logger.error('❌ Repository configuration required for dashboard')
          logger.info('Configure repository.provider, repository.owner, repository.name in buddy.config.ts')
          process.exit(1)
        }

        // Override config with CLI options
        const finalConfig: BuddyConfig = {
          ...config,
          verbose: options.verbose ?? config.verbose,
          dashboard: {
            ...config.dashboard,
            enabled: true,
            title: options.title ?? config.dashboard?.title,
            issueNumber: options.issueNumber ? Number.parseInt(options.issueNumber, 10) : config.dashboard?.issueNumber,
            pin: options.pin ?? config.dashboard?.pin,
          },
        }

        const buddy = new Buddy(finalConfig)
        const issue = await buddy.createOrUpdateDashboard()

        logger.success(`✅ Dashboard updated: ${issue.url}`)
        logger.info(`📊 Issue #${issue.number}: ${issue.title}`)
      }
      catch (error) {
        logger.error('Dashboard creation failed:', error)
        await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'run.failed', { command: 'dashboard', error: error instanceof Error ? error.message : String(error) })
        process.exit(1)
      }
    })

  cli
    .command('update', 'Update dependencies and create PRs')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--strategy <type>', 'Update strategy: major|minor|patch|all (default: packages.strategy from config, else all)')
    .option('--packages <names>', 'Comma-separated list of packages to update')
    .option('--ignore <names>', 'Comma-separated list of packages to ignore')
    .option('--dry-run', 'Preview changes without making them')
    .option('--reviewers <names>', 'Comma-separated reviewers to assign (overrides pullRequest.reviewers)')
    .option('--assignees <names>', 'Comma-separated assignees to assign (overrides pullRequest.assignees)')
    .option('--labels <names>', 'Comma-separated labels to add (overrides pullRequest.labels)')
    .option('--respect-latest', 'Respect "latest", "*", and other dynamic version indicators (default: true)')
    .option('--no-respect-latest', 'Allow updating "latest", "*", and other dynamic version indicators')
    .example('buddy update')
    .example('buddy update --dry-run')
    .example('buddy update --strategy patch')
    .example('buddy update --packages react,typescript')
    .example('buddy update --verbose')
    .example('buddy update --no-respect-latest')
    .action(async (options: CLIOptions & { packages?: string }) => {
      const { Buddy } = await import('../../src/buddy')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      try {
        logger.info('Starting dependency update process...')

        // Parse ignore list from string if provided
        let ignore: string[] | undefined
        if (options.ignore) {
          ignore = options.ignore.split(',').map(p => p.trim())
        }

        // Per-run PR overrides, from the flags a generated workflow passes.
        // Folded in only when given: `pullRequest` staying unset is itself a
        // setting, and materialising an empty block would change what runs.
        const splitList = (value?: string): string[] | undefined =>
          value ? value.split(',').map(part => part.trim()).filter(Boolean) : undefined
        const selectedPackages = splitList(options.packages)
        const reviewers = splitList(options.reviewers)
        const assignees = splitList(options.assignees)
        const labels = splitList(options.labels)
        const prOverrides = {
          ...(reviewers ? { reviewers } : {}),
          ...(assignees ? { assignees } : {}),
          ...(labels ? { labels } : {}),
        }

        const finalConfig: BuddyConfig = {
          ...config,
          verbose: options.verbose ?? config.verbose,
          ...(Object.keys(prOverrides).length
            ? { pullRequest: { ...config.pullRequest, ...prOverrides } }
            : {}),
          packages: {
            ...config.packages,
            strategy: config.packages?.strategy ?? 'all',
            ignore: ignore ?? config.packages?.ignore,
            respectLatest: options.respectLatest ?? config.packages?.respectLatest ?? true,
          },
        }

        const buddy = new Buddy(finalConfig)
        // Passed as a selection rather than written into the configuration, so
        // a pull request keeps the updates this run was told not to look at.
        const scanResult = await buddy.scanBaseBranch({
          ...(options.strategy ? { strategy: options.strategy } : {}),
          ...(selectedPackages ? { packages: selectedPackages } : {}),
        })

        if (scanResult.updates.length === 0) {
          reportNoUpdates(logger, 'All dependencies are up to date!', scanResult.unchecked)
          return
        }

        if (options.dryRun) {
          logger.info('🔍 Dry run mode - no changes will be made')
          logger.info(`Would create ${scanResult.groups.length} pull request(s):`)
          for (const group of scanResult.groups) {
            logger.info(`  📝 ${group.title} (${group.updates.length} updates)`)
          }
          return
        }

        // Create pull requests
        await buddy.createPullRequests(scanResult)
        logger.success('Update process completed!')
      }
      catch (error) {
        logger.error('Update failed:', error)
        await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'run.failed', { command: 'update', error: error instanceof Error ? error.message : String(error) })
        process.exit(1)
      }
    })

  cli
    .command('check <packages...>', 'Check specific packages for updates')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--strategy <type>', 'Update strategy: major|minor|patch|all (default: packages.strategy from config, else all)')
    .example('buddy check react typescript')
    .example('buddy check react --verbose')
    .action(async (...args: any[]) => {
      const { Buddy } = await import('../../src/buddy')
      // CAC passes individual arguments, then options as the last parameter
      const options: CLIOptions = args[args.length - 1]
      const packages: string[] = args.slice(0, -1)

      const checkLogger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      if (!packages.length) {
        checkLogger.error('No packages specified to check')
        process.exit(1)
      }

      try {
        checkLogger.info(`Checking specific packages: ${packages.join(', ')}`)

        const finalConfig: BuddyConfig = {
          ...config,
          verbose: options.verbose ?? config.verbose,
          packages: {
            ...config.packages,
            strategy: options.strategy ?? config.packages?.strategy ?? 'all',
          },
        }

        const buddy = new Buddy(finalConfig)
        const updates = await buddy.checkPackages(packages)

        if (updates.length === 0) {
          reportNoUpdates(checkLogger, 'All specified packages are up to date!', buddy.uncheckedDependencies)
        }
        else {
          checkLogger.info(`Found ${updates.length} updates:`)
          for (const update of updates) {
            checkLogger.info(`  ${update.name}: ${update.currentVersion} → ${update.newVersion} (${update.updateType})`)
          }
        }
      }
      catch (error) {
        checkLogger.error('Check failed:', error)
        process.exit(1)
      }
    })

  cli
    .command('schedule', 'Run automated dependency updates on schedule')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--strategy <type>', 'Update strategy: major|minor|patch|all (default: packages.strategy from config, else all)')
    .example('buddy schedule')
    .example('buddy schedule --verbose')
    .example('buddy schedule --strategy patch')
    .action(async (options: CLIOptions) => {
      const { Scheduler } = await import('../../src/scheduler/scheduler')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      try {
        logger.info('🕒 Starting Buddy Scheduler...')

        // Parse ignore list from string if provided
        let ignore: string[] | undefined
        if (options.ignore) {
          ignore = options.ignore.split(',').map(p => p.trim())
        }

        const finalConfig: BuddyConfig = {
          ...config,
          verbose: options.verbose ?? config.verbose,
          packages: {
            ...config.packages,
            strategy: options.strategy ?? config.packages?.strategy ?? 'all',
            ignore: ignore ?? config.packages?.ignore,
          },
        }

        // Validate that repository is configured for scheduling
        if (!finalConfig.repository?.provider || !finalConfig.repository?.owner || !finalConfig.repository?.name) {
          logger.error('❌ Repository configuration required for scheduling. Please configure:')
          logger.info('  - repository.provider (github)')
          logger.info('  - repository.owner')
          logger.info('  - repository.name')
          logger.info('  - repository.token (via environment variable)')
          process.exit(1)
        }

        const scheduler = new Scheduler(options.verbose)
        const job = Scheduler.createJobFromConfig(finalConfig, 'cli-schedule')

        // Override cron if provided
        if (options.strategy) {
          switch (options.strategy) {
            case 'major':
              job.schedule.cron = Scheduler.PRESETS.WEEKLY
              break
            case 'minor':
              job.schedule.cron = Scheduler.PRESETS.TWICE_WEEKLY
              break
            case 'patch':
              job.schedule.cron = Scheduler.PRESETS.DAILY
              break
            default:
              job.schedule.cron = Scheduler.PRESETS.WEEKLY
          }
        }

        scheduler.addJob(job)
        if (!job.nextRun)
          throw new Error(`The schedule '${job.schedule.cron}' never runs. Expected a five-field cron expression`)
        scheduler.start()

        logger.success(`✅ Scheduler started with cron: ${job.schedule.cron}`)
        logger.info('📅 Next run:', job.nextRun?.toISOString() || 'Unknown')
        logger.info('🛑 Press Ctrl+C to stop the scheduler')

        // Keep process alive
        process.stdin.resume()
      }
      catch (error) {
        logger.error('Scheduler failed:', error)
        process.exit(1)
      }
    })
}
