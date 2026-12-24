import type { CLI } from '@stacksjs/clapp'
import type { CLIOptions } from './shared'
import process from 'node:process'
import { emitEvent } from '../../src/events'
import { findIssue, findPullRequest } from '../../src/git/lookup'
import { supports } from '../../src/git/provider'
import { Logger } from '../../src/utils/logger'
import { resolveConfig, providerFor } from './shared'

/** Commands that run around a pull request in CI. */
export function registerCiCommands(cli: CLI): void {
  cli
    .command('fix-ci', 'Diagnose a failing workflow run and repair it when the fix is clear')
    .option('--verbose, -v', 'Enable verbose logging')
    .option('--run-id <id>', 'Workflow run to diagnose')
    .option('--pr <number>', 'Pull request to comment on')
    .option('--dry-run', 'Report the diagnosis without acting')
    .example('buddy fix-ci --run-id 12345')
    .action(async (options: CLIOptions & { runId?: string, pr?: string, dryRun?: boolean }) => {
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      try {
        const provider = await providerFor(config, 'this command', logger)
        const { runFixCi } = await import('../../src/ci')

        const status = await runFixCi({
          config,
          provider,
          logger,
          dryRun: Boolean(options.dryRun),
          ...(options.runId ? { runId: Number.parseInt(options.runId, 10) } : {}),
          ...(options.pr ? { prNumber: Number.parseInt(options.pr, 10) } : {}),
        })

        logger.success(`✅ ${status}`)
      }
      catch (error) {
        logger.error('fix-ci failed:', error)
        await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'run.failed', { command: 'fix-ci', error: error instanceof Error ? error.message : String(error) })
        process.exit(1)
      }
    })

  cli
    .command('gate <pr-number>', 'Run pre-merge gates on a pull request and publish the result')
    .option('--dry-run', 'Print the result instead of publishing a check run')
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy gate 42')
    .action(async (prNumber: string, options: CLIOptions & { dryRun?: boolean }) => {
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      try {
        const number = Number.parseInt(prNumber, 10)
        if (Number.isNaN(number)) {
          logger.error('❌ Invalid PR number')
          process.exit(1)
        }

        const provider = await providerFor(config, 'running gates', logger)
        const { evaluateGates, findLinkedIssues, runAiGates, gateIcon, summarizeGates } = await import('../../src/gates')
        const { parseManifest } = await import('../../src/pr/pr-manifest')

        const pr = await findPullRequest(provider, number)
        if (!pr) {
          logger.error(`❌ Pull request #${number} is not open`)
          process.exit(1)
        }

        const gates = config.gates ?? {}
        const manifest = parseManifest(pr.body)
        const [diff, headSha] = await Promise.all([
          provider.getPullRequestDiff(number),
          provider.getPullRequestHeadSha(number),
        ])

        const deterministic = await evaluateGates(
          provider,
          { title: pr.title, body: pr.body, manifest },
          { head: headSha, base: pr.base, diff },
          config,
          logger,
        )

        // The linked issues are fetched so the assessment reads what the issue
        // actually says rather than only its number.
        const linkedIssues = (await Promise.all(findLinkedIssues(pr.body, config.repository).map(linked => findIssue(provider, linked, 'all'))))
          .flatMap(issue => issue ? [{ number: issue.number, title: issue.title, body: issue.body }] : [])

        const { createAiClient } = await import('../../src/ai')

        const aiResults = await runAiGates(
          createAiClient(config, logger),
          {
            title: pr.title,
            body: pr.body,
            diff,
            linkedIssues,
          },
          {
            ...(gates.linkedIssue ? { linkedIssue: gates.linkedIssue } : {}),
            ...(gates.custom ? { custom: gates.custom } : {}),
          },
          logger,
        )

        const results = [...deterministic, ...aiResults]
        const summary = summarizeGates(results)

        for (const result of results)
          logger.info(`${gateIcon(result)} ${result.name}: ${result.summary}`)

        const blocking = summary.conclusion === 'failure'
        if (blocking) {
          await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'gate.failed', {
            number,
            checks: results.filter(result => !result.passed).map(result => result.name),
          })
        }

        if (options.dryRun || !supports(provider, 'checkRuns', 'createCheckRun')) {
          logger.info(summary.summary)
          // Exit code carries the verdict when there is no check run to carry it.
          if (blocking)
            process.exit(1)
          return
        }

        await provider.createCheckRun('buddy/gates', headSha, summary)

        if (blocking)
          process.exit(1)
      }
      catch (error) {
        logger.error('Gate run failed:', error)
        process.exit(1)
      }
    })

  cli
    .command('post-merge <pr-number>', 'Run post-merge actions for a merged pull request')
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy post-merge 42')
    .action(async (prNumber: string, options: CLIOptions) => {
      const { Buddy } = await import('../../src/buddy')
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()
      const config = await resolveConfig(options.config)

      try {
        const number = Number.parseInt(prNumber, 10)
        const provider = await providerFor(config, 'post-merge actions', logger)

        const prs = await provider.getPullRequests('all')
        const pr = prs.find(candidate => candidate.number === number)
        if (!pr) {
          logger.error(`❌ Pull request #${number} not found`)
          process.exit(1)
        }

        // Guarded rather than assumed: `pull_request: [closed]` fires for
        // abandoned pull requests too, and these actions must not run for one.
        if (pr.state !== 'merged') {
          logger.info(`ℹ️ PR #${number} was closed without merging; nothing to do`)
          return
        }

        const { runPostMerge } = await import('../../src/gates')
        const outcome = await runPostMerge(provider, pr, config.gates?.postMerge ?? {}, {
          baseBranch: config.repository?.baseBranch ?? pr.base,
          repository: config.repository,
          logger,
          // Supplied here because refreshing means a full scan, which is
          // `Buddy`'s job rather than the gate module's.
          ...(config.dashboard?.enabled === false
            ? {}
            : {
                refreshDashboard: async () => {
                  await new Buddy(config).createOrUpdateDashboard()
                },
              }),
        })

        for (const action of outcome.performed)
          logger.success(`✅ ${action}`)
        for (const entry of outcome.skipped)
          logger.info(`⏭️  ${entry.action}: ${entry.reason}`)
        if (outcome.failed.length > 0)
          throw new Error(`${outcome.failed.length} action(s) failed: ${outcome.failed.join(', ')}`)
      }
      catch (error) {
        logger.error('Post-merge actions failed:', error)
        await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'run.failed', { command: 'post-merge', error: error instanceof Error ? error.message : String(error) })
        process.exit(1)
      }
    })
}
