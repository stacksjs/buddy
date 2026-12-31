import type { CLI } from '@stacksjs/clapp'
import type { VulnerabilitySeverity } from '../../src/types'
import process from 'node:process'
import { version } from '../../package.json'
import { formatError } from '../../src/utils/errors'
import { Logger } from '../../src/utils/logger'
import { resolveConfig } from './shared'

/** Commands that look for vulnerabilities. */
export function registerSecurityCommands(cli: CLI): void {
  cli
    .command('audit [path]', '🔒 Audit direct and transitive dependencies for known security vulnerabilities (Dependabot parity+)')
    .alias('advisories')
    .option('-f, --format <pretty|markdown|md|json|sarif|github>', 'Output format. Default: pretty')
    .option('--severity <low|moderate|high|critical>', 'Minimum severity to report. Default: low')
    .option('--fail-on <low|moderate|high|critical|none>', 'Exit with code 1 when advisories at or above this severity exist. Default: moderate')
    .option('--direct-only', 'Only audit direct dependencies declared in manifests (skip transitive lockfile deps)')
    .option('--fix', 'Automatically add minimal package.json overrides for fixable transitive npm vulnerabilities')
    .option('-o, --output <file>', 'Write formatted report to a file (e.g. buddy-audit.sarif)')
    .option('--github-summary', 'Also append the Markdown audit report to $GITHUB_STEP_SUMMARY')
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy audit')
    .example('buddy audit --format markdown --github-summary')
    .example('buddy audit --format sarif --output buddy-audit.sarif --fail-on high')
    .example('buddy audit --fix')
    .action(async (path: string | undefined, options: {
      format?: string
      severity?: string
      failOn?: string
      directOnly?: boolean
      fix?: boolean
      output?: string
      githubSummary?: boolean
      verbose?: boolean
      config?: string
    }) => {
      const { resolve } = await import('node:path')
      const { appendFileSync, writeFileSync } = await import('node:fs')
      const { applyTransitiveSecurityOverrides } = await import('../../src/services/security-overrides')
      const {
        auditRepositoryVulnerabilities,
        exceedsSeverityThreshold,
      } = await import('../../src/services/vulnerability-audit')
      const {
        formatAuditGitHubAnnotations,
        formatAuditJson,
        formatAuditMarkdown,
        formatAuditPretty,
        formatAuditSarif,
      } = await import('../../src/utils/security-format')

      const minimumSeverity = (options.severity ?? 'low') as VulnerabilitySeverity
      const failOn = (options.failOn ?? 'moderate') as VulnerabilitySeverity | 'none'

      const rootDir = resolve(path ?? process.cwd())
      const logger = options.verbose ? Logger.verbose() : Logger.quiet()

      // Manifests cover what no lockfile does: workflow actions, and projects
      // that do not commit one.
      const { PackageScanner } = await import('../../src/scanner/package-scanner')
      const config = await resolveConfig(options)
      // The report owns stdout, so scan progress would corrupt json and sarif.
      const scanLogger = options.verbose ? logger : Logger.silent()
      const packageFiles = await new PackageScanner(rootDir, scanLogger, config.packages?.ignorePaths).scanProject()

      const report = await auditRepositoryVulnerabilities({
        rootDir,
        packageFiles,
        minimumSeverity,
        directOnly: options.directOnly ?? false,
        includeLockfiles: true,
        ignorePaths: config.packages?.ignorePaths ?? [],
        logger,
      }).catch((error: unknown) => {
        process.stderr.write(`Audit incomplete: ${formatError(error)}\n`)
        process.exit(2)
      })

      // Usually a wrong path. Exiting 0 here told CI the project was clean.
      if (packageFiles.length === 0 && report.summary.scannedLockfiles.length === 0) {
        process.stderr.write(`Nothing to audit: no dependency manifests or lockfiles under ${rootDir}\n`)
        process.exit(2)
      }

      if (options.fix) {
        const applied = applyTransitiveSecurityOverrides(rootDir, report, ({ packageName, version, reason }) => {
          process.stderr.write(`Not overriding ${packageName}@${version}: ${reason}.\n`)
        })
        if (applied.length > 0) {
          process.stderr.write(`Applied ${applied.length} transitive security override(s) in ${applied[0]!.file}:\n`)
          for (const item of applied)
            process.stderr.write(`  - ${item.packageName}: ${item.previousVersion} -> ${item.overrideRange}\n`)
          process.stderr.write('Run your package manager install (e.g. bun install) to update the lockfile.\n\n')
        }
        else {
          process.stderr.write('No transitive npm override to apply.\n\n')
        }
      }

      const format = options.format ?? 'pretty'
      let formatted: string
      switch (format) {
        case 'markdown':
        case 'md':
          formatted = formatAuditMarkdown(report)
          break
        case 'json':
          formatted = formatAuditJson(report)
          break
        case 'sarif':
          formatted = formatAuditSarif(report)
          break
        case 'github':
          formatted = formatAuditGitHubAnnotations(report)
          break
        default:
          formatted = formatAuditPretty(report)
      }

      if (options.output)
        writeFileSync(resolve(options.output), formatted, 'utf-8')
      else
        process.stdout.write(formatted)

      if (options.githubSummary && process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${formatAuditMarkdown(report)}\n`, 'utf-8')
      }

      process.exit(exceedsSeverityThreshold(report, failOn) ? 1 : 0)
    })

  cli
    .command('security [path]', '🛡  Static-analyse GitHub Actions workflows for supply-chain footguns')
    .option('-f, --format <pretty|json|github>', 'Reporter. Defaults to github on a runner, pretty otherwise.')
    .option('--ignore <ids>', 'Comma-separated rule ids to skip (e.g. missing-timeout,unpinned-action)')
    .option('--no-color', 'Disable ANSI colours in pretty output')
    .action(async (path: string | undefined, options: { format?: string, ignore?: string, color?: boolean, config?: string }) => {
      const { statSync } = await import('node:fs')
      const { audit, UNREADABLE_WORKFLOW } = await import('../../src/security/engine')
      const { rules } = await import('../../src/security/rules')
      const { formatPretty } = await import('../../src/security/reporters/pretty')
      const { formatJson } = await import('../../src/security/reporters/json')
      const { formatGitHub } = await import('../../src/security/reporters/github')

      const ignore = options.ignore?.split(',').map(id => id.trim()).filter(Boolean) ?? []
      const known = [...rules.map(rule => rule.id), UNREADABLE_WORKFLOW]
      const unknown = ignore.filter(id => !known.includes(id))
      const root = path ?? '.'
      const mistake = unknown.length > 0
        ? `Unknown rule${unknown.length > 1 ? 's' : ''} in --ignore: ${unknown.join(', ')}. Use ${known.join(', ')}.`
        // Without it, a mistyped path is a repository without problems.
        : statSync(root, { throwIfNoEntry: false })?.isDirectory() ? undefined : `${root} is not a directory.`
      if (mistake) {
        process.stderr.write(`${mistake}\n`)
        process.exit(2)
      }

      const config = await resolveConfig(options)
      const result = await audit(root, { ignore, ignorePaths: config.packages?.ignorePaths })

      const format = options.format ?? (process.env.GITHUB_ACTIONS === 'true' ? 'github' : 'pretty')
      let output: string
      switch (format) {
        case 'json':
          output = formatJson(result)
          break
        case 'github':
          output = formatGitHub(result)
          break
        default:
          output = formatPretty(result, { color: options.color !== false })
      }
      if (output)
        process.stdout.write(`${output}\n`)
      process.exit(result.failed ? 1 : 0)
    })
}
