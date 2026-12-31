#!/usr/bin/env bun

import process from 'node:process'
import { CLI } from '@stacksjs/clapp'
import { version } from '../package.json'
import { describeAiUsage } from '../src/ai/usage'
import { runStacks, stacksArgs } from '../src/stacks-cli'
import { run } from './arguments'
import { registerBranchesCommands } from './commands/branches'
import { registerCiCommands } from './commands/ci'
import { registerCommentsCommands } from './commands/comments'
import { registerPackagesCommands } from './commands/packages'
import { registerRebaseCommands } from './commands/rebase'
import { registerReportsCommands } from './commands/reports'
import { registerReviewCommands } from './commands/review'
import { registerSecurityCommands } from './commands/security'
import { registerSetupCommands } from './commands/setup'
import { registerUpdatesCommands } from './commands/updates'

const cli: CLI = new CLI('buddy')

cli.usage(`[command] [options]

🐶 Buddy - AI code review and dependency updates, in one teammate

Reviews pull requests and local changes, answers @buddy comments, gates merges,
repairs failing CI, and keeps dependencies current across npm, Bun, yarn, pnpm,
Composer, pkgx, Launchpad, GitHub Actions, Docker, Go, Rust, Python and Ruby.

CODE REVIEW & AI:
  review        🔍 Review a pull request, or local changes when no number is given
  gate          🚦 Run pre-merge gates and publish the result as a check run
  fix-ci        🛠️  Diagnose a failing workflow run and repair it when the fix is clear
  handle-comment 💬 Handle an @buddy command from a GitHub event payload
  handle-issue  🎫 Post quick-links on a new issue, or run a ticked action
  touch         ✨ Run a finishing touch (tests, docs, autofix) in a stacked PR
  post-merge    ✅ Run post-merge actions for a merged pull request
  run           ⚡ Run a prompt headlessly, with optional schema-validated output

SECURITY & AUDITING:
  audit         🔒 Audit direct and transitive lockfile dependencies via OSV
  security      🛡️  Static-analyse GitHub Actions workflows for security risks

STACKS INTEGRATION:
  stacks        🥞 Run Stacks CLI commands using each project's installed runtime

DEPENDENCY MANAGEMENT:
  setup         🚀 Interactive setup for automated updates (recommended)
  scan          🔍 Scan for dependency updates
  dashboard     📊 Create or update dependency dashboard issue
  update        ⬆️  Update dependencies and create PRs
  rebase        🔄 Rebase/retry a pull request with latest updates
  update-check  🔍 Auto-detect and rebase PRs with checked rebase box
  check         📋 Check specific packages for updates
  schedule      ⏰ Run automated updates on schedule

PACKAGE INFORMATION:
  info          📦 Show detailed package information
  versions      📈 Show all available versions of a package
  latest        ⭐ Get the latest version of a package
  exists        ✅ Check if a package exists in the registry
  deps          🔗 Show package dependencies
  compare       ⚖️  Compare two versions of a package
  search        🔍 Search for packages in the registry

BRANCH MANAGEMENT:
  cleanup       🧹 Clean up stale buddy branches
  list-branches 📋 List all buddy branches and their status

REPORTING & DIAGNOSTICS:
  report        📈 Generate a dependency-health and activity report
  doctor        🩺 Diagnose credentials, git state and analyzer tooling

CONFIGURATION & SETUP:
  open-settings 🔧 Open GitHub repository and organization settings pages

Examples:
  buddy review                     # Review your working tree before pushing
  buddy review --staged --light    # Analyzers only, no API key, for a git hook
  buddy review 128 --format github # Review PR #128 as Actions annotations
  buddy gate 128                   # Run pre-merge gates on PR #128
  buddy fix-ci --run-id 42         # Explain and repair a failing run
  buddy setup                      # Interactive setup with migration
  buddy setup --non-interactive    # Automated setup for CI/CD
  buddy scan --verbose             # Scan for updates (npm + Composer + Dockerfiles)
  buddy rebase 17                  # Rebase PR #17
  buddy update-check               # Auto-rebase checked PRs
  buddy cleanup                    # Clean up stale branches
  buddy info laravel/framework     # Get Composer package info
  buddy versions react --latest 5  # Show recent versions
  buddy doctor                     # Check this environment

In a pull request, talk to Buddy directly:
  @buddy review | full-review | summary | resolve | pause | resume
  @buddy fix-ci | plan | rebase | merge | remember <text> | help
  Anything else after the mention is treated as a question.

Migration:
  - Automatically detects Renovate and Dependabot configurations
  - Converts settings to Buddy format with compatibility report
  - Generates optimized GitHub Actions workflows
  - Provides migration guidance and best practices`)

registerSetupCommands(cli)
registerUpdatesCommands(cli)
registerRebaseCommands(cli)
registerReviewCommands(cli)
registerCiCommands(cli)
registerCommentsCommands(cli)
registerPackagesCommands(cli)
registerBranchesCommands(cli)
registerSecurityCommands(cli)
registerReportsCommands(cli)

cli.command('version', 'Show the version of Buddy').action(() => {
  console.log(version)
})

cli
  .command('stacks', 'Run the Stacks framework CLI')
  .option('--runtime <version>', 'Select the machine Stacks runtime version before the command')
  .option('--project <project>', 'Forward a project name or path to the Stacks command')
  .action(() => {
    process.stdout.write('Usage: buddy stacks [--runtime <version>] <command> [args...]\nRun buddy stacks --help for the Stacks command list.\n')
  })

// `--help` is a flag, but `buddy help` is what a newcomer types. Registering
// it means the guess works rather than printing 'Command "help" not found'.
cli.command('help', 'Show this help text').action(() => {
  // Without this, outputHelp() renders the matched command — `buddy help`
  // itself — rather than the list of commands the reader is asking for.
  cli.unsetMatchedCommand()
  cli.outputHelp()
})

// Available on every command: each action reads `options.config` and passes it
// to resolveConfig, which bypasses discovery when a path is given.
cli.option('--config <path>', 'Path to a buddy config file')
cli.version(version)
cli.help()

// The parser takes `--no-pin` as saying that `--pin` is the default, which made
// what the configuration says about it count for nothing.
for (const option of cli.commands.flatMap(command => command.options)) {
  if (option.negated)
    option.config.default = undefined
}

/**
 * Run what was typed after `buddy`.
 *
 * @param args - The arguments
 */
export async function main(args: string[]): Promise<void> {
  const code = await run(cli, args)
  // Not `process.exit`: a scheduler that was started has to go on.
  if (code !== 0)
    process.exitCode = code
}

// Exported for the in-process wiring tests: importing this module must not
// parse argv or run a command — only direct execution does.
export { cli }

// Whatever a command does, and however it ends. On stderr, because stdout may
// be somebody's JSON.
process.on('exit', () => {
  const usage = describeAiUsage()
  if (usage)
    process.stderr.write(`${usage}\n`)
})

if (import.meta.main) {
  const args = stacksArgs(process.argv.slice(2))
  if (args)
    runStacks(args)
  else
    await main(process.argv.slice(2))
}
