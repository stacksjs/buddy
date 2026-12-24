import type { CLI } from '@stacksjs/clapp'
import type { CLIOptions } from './shared'
import process from 'node:process'
import { confirm } from '@stacksjs/clapp'
import { assertSupports } from '../../src/git/provider'
import { Logger } from '../../src/utils/logger'
import { resolveConfig, providerFor } from './shared'

/** Commands about the branches Buddy made. */
export function registerBranchesCommands(cli: CLI): void {
  cli
    .command('cleanup', 'Clean up stale buddy branches that don\'t have associated open PRs')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--dry-run', 'Show what would be deleted without actually deleting')
    .option('--days <number>', 'Delete branches older than N days (default: 7)', { default: '7' })
    .option('--force', 'Force cleanup without confirmation prompt')
    .example('buddy cleanup')
    .example('buddy cleanup --dry-run')
    .example('buddy cleanup --days 14')
    .example('buddy cleanup --force')
    .action(async (options: CLIOptions & { dryRun?: boolean, days?: string, force?: boolean }) => {
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      try {
        logger.info('🧹 Starting buddy branch cleanup...')

        // Check if repository is configured
        if (!config.repository) {
          logger.error('❌ Repository configuration required for branch cleanup')
          logger.info('Configure repository.provider, repository.owner, repository.name in buddy.config.ts')
          process.exit(1)
        }

        const gitProvider = await providerFor(config, 'branch operations', logger)

        const days = Number.parseInt(options.days || '7', 10)
        if (Number.isNaN(days) || days < 1) {
          logger.error('❌ Invalid days value. Must be a positive number.')
          process.exit(1)
        }

        logger.info(`🔍 Looking for buddy branches older than ${days} days...`)

        // Get all orphaned branches
        assertSupports(gitProvider, 'branchHousekeeping', 'getOrphanedBuddyBranches', 'branch cleanup')
        const orphanedBranches = await gitProvider.getOrphanedBuddyBranches()
        const cutoffDate = new Date()
        cutoffDate.setDate(cutoffDate.getDate() - days)
        const staleBranches = orphanedBranches.filter(branch => branch.lastCommitDate < cutoffDate)

        if (staleBranches.length === 0) {
          logger.success('✅ No stale branches found!')
          logger.info(`📊 Total buddy branches: ${orphanedBranches.length}`)
          logger.info(`📊 Stale branches (>${days} days): 0`)
          return
        }

        logger.info(`📊 Found ${staleBranches.length} stale branches to clean up:`)
        staleBranches.forEach((branch) => {
          const daysOld = Math.floor((Date.now() - branch.lastCommitDate.getTime()) / (1000 * 60 * 60 * 24))
          logger.info(`  - ${branch.name} (${daysOld} days old)`)
        })

        if (options.dryRun) {
          logger.info('\n🔍 [DRY RUN] These branches would be deleted')
          logger.info('💡 Run without --dry-run to actually delete them')
          return
        }

        // Confirmation prompt (unless --force is used)
        if (!options.force) {
          const confirmed = await confirm({
            message: `Are you sure you want to delete ${staleBranches.length} stale branches?`,
            initialValue: false,
          })

          if (confirmed !== true) {
            logger.info('❌ Cleanup cancelled')
            return
          }
        }

        // Perform cleanup
        assertSupports(gitProvider, 'branchHousekeeping', 'cleanupStaleBranches', 'branch cleanup')
        const result = await gitProvider.cleanupStaleBranches(days, false)

        if (result.deleted.length > 0) {
          logger.success(`✅ Successfully deleted ${result.deleted.length} stale branches`)
        }

        if (result.failed.length > 0) {
          logger.warn(`⚠️ Failed to delete ${result.failed.length} branches`)
          result.failed.forEach(branch => logger.warn(`  - ${branch}`))
        }

        logger.info(`\n📊 Cleanup Summary:`)
        logger.info(`  ✅ Deleted: ${result.deleted.length}`)
        logger.info(`  ❌ Failed: ${result.failed.length}`)
        logger.info(`  📊 Total processed: ${staleBranches.length}`)

        if (result.failed.length > 0)
          process.exit(1)
      }
      catch (error) {
        logger.error('Branch cleanup failed:', error)
        process.exit(1)
      }
    })

  cli
    .command('list-branches', 'List all buddy branches and their status')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--orphaned-only', 'Show only branches without associated open PRs')
    .option('--stale-only', 'Show only stale branches (older than 7 days)')
    .option('--days <number>', 'Define stale threshold in days (default: 7)', { default: '7' })
    .example('buddy list-branches')
    .example('buddy list-branches --orphaned-only')
    .example('buddy list-branches --stale-only --days 14')
    .action(async (options: CLIOptions & { orphanedOnly?: boolean, staleOnly?: boolean, days?: string }) => {
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      try {
        logger.info('📋 Listing buddy branches...')

        // Check if repository is configured
        if (!config.repository) {
          logger.error('❌ Repository configuration required for branch listing')
          logger.info('Configure repository.provider, repository.owner, repository.name in buddy.config.ts')
          process.exit(1)
        }

        const gitProvider = await providerFor(config, 'branch operations', logger)

        const days = Number.parseInt(options.days || '7', 10)
        if (!Number.isSafeInteger(days) || days < 1) {
          logger.error('❌ Invalid --days value. Must be a positive integer.')
          process.exit(1)
        }
        const cutoffDate = new Date()
        cutoffDate.setDate(cutoffDate.getDate() - days)

        // Get all branches and PRs
        assertSupports(gitProvider, 'branchHousekeeping', 'getBuddyBranches', 'branch listing')
        const [allBuddyBranches, openPRs] = await Promise.all([
          gitProvider.getBuddyBranches(),
          gitProvider.getPullRequests('open'),
        ])

        const prBranches = new Set(openPRs.map(pr => pr.head))

        // Filter branches based on options
        let branches = allBuddyBranches
        if (options.orphanedOnly) {
          branches = branches.filter(branch => !prBranches.has(branch.name))
        }
        if (options.staleOnly) {
          branches = branches.filter(branch => branch.lastCommitDate < cutoffDate && !prBranches.has(branch.name))
        }

        if (branches.length === 0) {
          if (options.orphanedOnly && options.staleOnly) {
            logger.success('✅ No stale orphaned branches found!')
          }
          else if (options.orphanedOnly) {
            logger.success('✅ No orphaned branches found!')
          }
          else if (options.staleOnly) {
            logger.success('✅ No stale branches found!')
          }
          else {
            logger.info('📋 No buddy branches found')
          }
          return
        }

        console.log(`\n📊 Found ${branches.length} buddy branch${branches.length !== 1 ? 'es' : ''}:\n`)

        // Sort by last commit date (newest first)
        branches.sort((a, b) => b.lastCommitDate.getTime() - a.lastCommitDate.getTime())

        branches.forEach((branch) => {
          const hasOpenPR = prBranches.has(branch.name)
          const daysOld = Math.floor((Date.now() - branch.lastCommitDate.getTime()) / (1000 * 60 * 60 * 24))
          const isStale = branch.lastCommitDate < cutoffDate

          const status = hasOpenPR ? '🔴 Open PR' : (isStale ? '🟡 Stale' : '🟢 Recent')
          const shortSha = branch.sha.substring(0, 7)

          console.log(`${status} ${branch.name}`)
          console.log(`    📅 ${daysOld} days old | 📝 ${shortSha} | 🗓️  ${branch.lastCommitDate.toISOString().split('T')[0]}`)
          console.log()
        })

        // Summary computed from `allBuddyBranches` so `--orphaned-only` / `--stale-only`
        // filters do not skew the overall totals.
        const orphanedCount = allBuddyBranches.filter(branch => !prBranches.has(branch.name)).length
        const staleCount = allBuddyBranches.filter(branch => branch.lastCommitDate < cutoffDate && !prBranches.has(branch.name)).length

        console.log('📊 Summary:')
        console.log(`  📋 Total buddy branches: ${allBuddyBranches.length}`)
        console.log(`  🔴 With open PRs: ${allBuddyBranches.length - orphanedCount}`)
        console.log(`  🟡 Orphaned: ${orphanedCount}`)
        console.log(`  🗑️  Stale (>${days} days): ${staleCount}`)

        if (staleCount > 0) {
          console.log(`\n💡 Run 'buddy cleanup' to clean up stale branches`)
        }
      }
      catch (error) {
        logger.error('Branch listing failed:', error)
        process.exit(1)
      }
    })
}
