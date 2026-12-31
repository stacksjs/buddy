import type { CLI } from '@stacksjs/clapp'
import type { CLIOptions } from './shared'
import type { BuddyConfig } from '../../src/types'
import process from 'node:process'
import { baseBranchOf } from '../../src/utils/base-branch'
import { formatError } from '../../src/utils/errors'
import { Logger } from '../../src/utils/logger'
import { resolveConfig, providerFor } from './shared'

/** Commands that describe a repository or this machine. */
export function registerReportsCommands(cli: CLI): void {
  cli
    .command('report', 'Generate a dependency-health and activity report')
    .option('--period <7d|30d|90d>', 'Reporting window')
    .option('--format <markdown|json>', 'Output format', { default: 'markdown' })
    .option('--prompt <focus>', 'Focus for the AI narrative, when a provider is configured')
    .option('--publish', 'Publish to the repository\'s report issue')
    .option('--scheduled', 'This is the workflow\'s scheduled run; honour reports.enabled')
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy report --period 7d')
    .example('buddy report --prompt "focus on security posture" --publish')
    .action(async (options: CLIOptions & {
        period?: string
      format?: string
      prompt?: string
      publish?: boolean
      scheduled?: boolean
    }) => {
      const { Buddy } = await import('../../src/buddy')
      const quiet = options.format === 'json'
      const logger = options.verbose ? Logger.verbose() : quiet ? Logger.silent() : Logger.quiet()
      const config = await resolveConfig(options)

      try {
        const {
          computeDeltas,
          computeMetrics,
          countDependencies,
          findPrevious,
          loadHistory,
          periodStart,
          recordHistory,
          REPORT_MARKER,
          renderReport,
          withNarrative,
        } = await import('../../src/reports')

        // The flag wins, then config, then the default. `reports.period` was
        // documented, defaulted and never consulted — only the flag was.
        const period = (options.period ?? config.reports?.period ?? '30d') as '7d' | '30d' | '90d'

        const provider = await providerFor(config, 'reporting', logger)
        const buddy = new Buddy(config, process.cwd())

        const { PackageScanner } = await import('../../src/scanner/package-scanner')
        const scanner = new PackageScanner(process.cwd(), logger, config.packages?.ignorePaths)

        // Everything counted was open now or changed in the period, and a
        // repository's whole history can be thousands of pull requests.
        const now = new Date()
        const [scan, open, closed, packageFiles] = await Promise.all([
          buddy.scanForUpdates(),
          provider.getPullRequests('open'),
          provider.getPullRequests('closed', periodStart(period, now)),
          scanner.scanProject(),
        ])

        const { DeprecatedDependenciesChecker } = await import('../../src/services/deprecated-dependencies-checker')
        const deprecated = await new DeprecatedDependenciesChecker(logger, config)
          .checkDeprecatedDependencies(packageFiles)
          .catch(() => [])

        const metrics = computeMetrics({
          period,
          now,
          // One merged between the two reads is in both.
          pullRequests: [...new Map([...open, ...closed].map(pr => [pr.number, pr])).values()],
          updates: scan.updates,
          // Every declared dependency, not only the outdated ones — a health
          // percentage against the outdated set alone would always be 100%.
          dependenciesByEcosystem: countDependencies(packageFiles),
          deprecated: deprecated.length,
        })

        const baseRef = await baseBranchOf(config)
        const history = await loadHistory(provider, baseRef, logger)
        const deltas = computeDeltas(metrics, findPrevious(history, period))

        if (options.format === 'json') {
          process.stdout.write(`${JSON.stringify({ metrics, deltas }, null, 2)}\n`)
          return
        }

        const { createAiClient } = await import('../../src/ai')
        const report = await withNarrative(
          renderReport(metrics, deltas),
          metrics,
          createAiClient(config, logger),
          options.prompt ?? config.reports?.prompt,
          logger,
        )

        // The generated workflow passes --scheduled, so this is where the
        // documented "default: false" is actually enforced. It cannot be
        // enforced in the workflow: a cron trigger cannot read the config.
        const { shouldPublishReport } = await import('../../src/reports')
        const gate = shouldPublishReport({ scheduled: Boolean(options.scheduled), enabled: config.reports?.enabled })
        if (options.publish && !gate.publish) {
          logger.info(`ℹ️ Not publishing: ${gate.reason}`)
          return
        }

        if (!options.publish) {
          process.stdout.write(`${report}\n`)
          return
        }

        // Updated in place rather than opened fresh each period, so the issue is
        // one readable trend rather than a stream of near-identical issues.
        const issues = await provider.getIssues('open')
        const existing = issues.find(issue => issue.body.includes(REPORT_MARKER))

        const title = config.reports?.title ?? 'Dependency Report'
        const labels = config.reports?.labels ?? ['dependencies', 'report']

        const issue = existing
          ? await provider.updateIssue(existing.number, { title, body: report, labels })
          : await provider.createIssue({ title, body: report, labels })

        logger.success(`✅ Report published: ${issue.url}`)

        // History is committed so the next run has something to compare against.
        await recordHistory(provider, baseRef, metrics, logger)
      }
      catch (error) {
        logger.error('Report failed:', error)
        process.exit(1)
      }
    })

  cli
    .command('doctor', 'Diagnose this environment: credentials, git state and analyzer tooling')
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy doctor')
    .action(async (options: CLIOptions) => {
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()

      // A broken config is exactly what `doctor` exists to report, so capture the
      // load error and pass it to `diagnose` rather than silently reporting `valid`.
      let configLoadError: string | undefined
      const config = await resolveConfig(options).catch((error) => {
        configLoadError = formatError(error)
        logger.warn(`⚠️ Could not load configuration: ${configLoadError}`)
        return {} as BuddyConfig
      })

      const { diagnose, renderDoctorReport } = await import('../../src/doctor')
      const report = await diagnose(config, {
        ...(configLoadError ? { configLoadError } : {}),
        ...(options.config ? { configFile: options.config } : {}),
      })

      process.stdout.write(renderDoctorReport(report))

      if (!report.healthy)
        process.exit(1)
    })

  cli
    .command('discord-alerts <channel-id>', 'Read new messages from selected Discord alert senders as JSON')
    .option('--source-ids <ids>', 'Comma-separated Discord webhook or bot IDs')
    .option('--hq-sources <sources>', 'Classify alerts from mapped HQ senders, such as bughq=ID,loghq=ID,statushq=ID')
    .option('--after <message-id>', 'Read messages newer than the last processed message ID')
    .example('buddy discord-alerts 123456789012345678 --source-ids 234567890123456789')
    .action(async (channelId: string, options: { sourceIds?: string, hqSources?: string, after?: string }) => {
      try {
        const { readDiscordAlerts } = await import('../../src/alerts/discord')
        const { parseHqSources } = await import('../../src/alerts/hq')
        const batch = await readDiscordAlerts({
          channelId,
          sourceIds: options.sourceIds?.split(',').map(id => id.trim()).filter(Boolean) ?? [],
          hqSources: parseHqSources(options.hqSources),
          after: options.after,
          botToken: process.env.DISCORD_BOT_TOKEN ?? '',
        })
        process.stdout.write(`${JSON.stringify(batch)}\n`)
      }
      catch (error) {
        process.stderr.write(`${formatError(error)}\n`)
        process.exitCode = 1
      }
    })
}
