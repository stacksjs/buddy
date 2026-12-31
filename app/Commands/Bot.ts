import type { CLI } from '@stacksjs/types'
import { bundledBuddy } from '@buddy/server'
import { ExitCode } from '@stacksjs/types'
import process from 'node:process'

/**
 * Run the workspace `@buddysh/buddy` CLI subcommand cleanly from `./buddy`.
 */
async function runBotSubcommand(subcommand: string, extraArgs: string[] = []): Promise<void> {
  const entry = bundledBuddy()
  if (!entry) {
    console.error('Could not locate the @buddysh/buddy CLI entrypoint in this workspace.')
    process.exit(ExitCode.FatalError)
  }

  const child = Bun.spawn([...entry, subcommand, ...extraArgs], {
    cwd: process.cwd(),
    env: process.env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  const exitCode = await child.exited
  if (exitCode !== 0) process.exit(exitCode)
}

/**
 * Bridge commands that expose `@buddysh/buddy`'s code review, dependency
 * scanning, OSV vulnerability auditing, workflow security analysis, and
 * diagnostics directly through the project `./buddy` CLI.
 */
export default function (cli: CLI) {
  cli
    .command('bot:review [pr]', 'Run Buddy AI or light static code review on a PR or local changes')
    .option('--light', 'Run static analyzers only without an AI API key', { default: false })
    .option('--staged', 'Review staged git changes only', { default: false })
    .option('--dry-run', 'Print review without posting to the forge', { default: false })
    .action(async (pr: string | undefined, options: { light?: boolean, staged?: boolean, dryRun?: boolean }) => {
      const args: string[] = []
      if (pr) args.push(pr)
      if (options.light) args.push('--light')
      if (options.staged) args.push('--staged')
      if (options.dryRun) args.push('--dry-run')
      await runBotSubcommand('review', args)
    })

  cli
    .command('bot:scan', 'Scan repository dependencies across ecosystems for updates')
    .option('--strategy [strategy]', 'Update strategy: all, major, minor, patch')
    .option('--verbose', 'Print detailed scanner output', { default: false })
    .action(async (options: { strategy?: string, verbose?: boolean }) => {
      const args: string[] = []
      if (options.strategy) args.push('--strategy', options.strategy)
      if (options.verbose) args.push('--verbose')
      await runBotSubcommand('scan', args)
    })

  cli
    .command('bot:audit', 'Audit direct and transitive lockfile dependencies against OSV advisories')
    .option('--format [format]', 'Output format (pretty, json, sarif)')
    .action(async (options: { format?: string }) => {
      const args: string[] = []
      if (options.format) args.push('--format', options.format)
      await runBotSubcommand('audit', args)
    })

  cli
    .command('bot:security', 'Run static security analysis against GitHub Actions workflows')
    .option('--format [format]', 'Output format (pretty, json, github, sarif)')
    .action(async (options: { format?: string }) => {
      const args: string[] = []
      if (options.format) args.push('--format', options.format)
      await runBotSubcommand('security', args)
    })

  cli
    .command('bot:doctor', 'Run @buddysh/buddy environment diagnostics')
    .action(async () => {
      await runBotSubcommand('doctor')
    })
}
