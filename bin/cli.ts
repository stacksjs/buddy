#!/usr/bin/env bun

import type { RepositoryInfo } from '../src/setup'
import type { MigrationResult } from '../src/setup'
import type { FailureKind } from '../src/ci/classify'
import type { GitProvider } from '../src/git/provider'
import type { DiffFile } from '../src/review/diff'
import type { ReviewFinding } from '../src/review/findings'
import type { ReviewFormat } from '../src/review/local'
import type { BuddyConfig, PullRequest, UpdateScanResult } from '../src/types'
import fs from 'node:fs'
import process from 'node:process'
import { CLI, confirm, select } from '@stacksjs/clapp'
import { version } from '../package.json'
import { Buddy } from '../src/buddy'
import { findConfigFile, getConfig } from '../src/config'
import { assertSupports, createProvider, supports } from '../src/git/provider'
import {
  hasDashboardActions,
  parseDashboardActions,
  uncheckDashboardActions,
} from '../src/dashboard/dashboard-actions'
import { emitEvent } from '../src/events'
import {
  analyzeProject,
  ConfigurationMigrator,
  confirmTokenSetup,
  createProgressTracker,
  customSchedulesOf,
  detectRepository,
  displayProgress,
  displayValidationResults,
  generateConfigFile,
  generateCoreWorkflows,
  PROVIDERS,
  getWorkflowPreset,
  guideRepositorySettings,
  guideTokenCreation,
  installedPreset,
  PluginManager,
  runPreflightChecks,
  setupCustomWorkflow,
  showFinalInstructions,
  updateProgress,
  toMigratedConfig,
  validateRepositoryAccess,
  validateWorkflowGeneration,
  WORKFLOW_PRESETS,
} from '../src/setup'
import { headLineText } from '../src/review/diff'
import { applySuggestion, REVIEW_FORMATS } from '../src/review/local'
import { getGitHubServerUrl } from '../src/utils/endpoints'
import { redact } from '../src/ai/redact'
import { findDashboard } from '../src/dashboard/find-dashboard'
import { formatError } from '../src/utils/errors'
import { Logger } from '../src/utils/logger'
import { isBuddyBranch } from '../src/utils/branches'
import { isRefusedToFork } from '../src/utils/job-summary'
import { runStacks, stacksArgs } from '../src/stacks-cli'
import { baseBranchOf, detectDefaultBranch } from '../src/utils/base-branch'

let _resolvedConfig: BuddyConfig | null = null

/**
 * Load the configuration once per process.
 *
 * @param configPath - Explicit config file from `--config`, bypassing discovery
 */
async function resolveConfig(configPath?: string): Promise<BuddyConfig> {
  if (configPath)
    return await getConfig(configPath)

  if (!_resolvedConfig)
    _resolvedConfig = await getConfig()
  return _resolvedConfig
}

/**
 * Say that there is nothing to update, unless nobody knows.
 *
 * @param logger - Where to say it
 * @param message - What to say when every lookup got an answer
 * @param unchecked - Dependencies whose latest version could not be looked up
 */
function reportNoUpdates(logger: Logger, message: string, unchecked: string[] = []): void {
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
async function providerFor(config: BuddyConfig, purpose: string, logger: Logger): Promise<GitProvider> {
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


/**
 * Apply committable suggestions to the working tree.
 *
 * Confirmation is per finding unless `--yes`, because a suggestion is a
 * proposal: a reviewer reads each one before accepting it, and applying a
 * batch unseen is how a review turns into an unreviewed commit.
 *
 * Findings are applied bottom-up within each file so that replacing a line
 * cannot shift the line numbers of the ones still to be applied.
 *
 * @param findings - Findings from the review
 * @param reviewed - The diff they are about
 * @param assumeYes - Apply without asking
 * @param logger - Where to report progress
 * @returns How many suggestions were applied
 */
async function applyFixes(
  findings: ReviewFinding[],
  reviewed: DiffFile[],
  assumeYes: boolean,
  logger: Logger,
): Promise<number> {
  const fixable = findings.filter(finding => finding.suggestion)
  if (fixable.length === 0) {
    logger.info('No committable suggestions in this review')
    return 0
  }

  const byFile = new Map<string, ReviewFinding[]>()
  for (const finding of fixable) {
    const existing = byFile.get(finding.path)
    if (existing)
      existing.push(finding)
    else
      byFile.set(finding.path, [finding])
  }

  let applied = 0

  for (const [path, fileFindings] of byFile) {
    const file = Bun.file(path)
    if (!(await file.exists())) {
      logger.warn(`⚠️ Skipping ${path}: not in the working tree`)
      continue
    }

    const original = await file.text()
    const originalLines = original.split(/\r?\n/)
    const diffFile = reviewed.find(candidate => candidate.path === path)
    let content = original

    for (const finding of [...fileFindings].sort((a, b) => b.line - a.line)) {
      // The review may have been of what is staged or committed.
      const reviewedLine = diffFile && headLineText(diffFile, finding.line)
      if (reviewedLine !== undefined && originalLines[finding.line - 1] !== reviewedLine) {
        logger.warn(`⚠️ Skipping ${path}:${finding.line}: that line is different in the working tree`)
        continue
      }

      if (!assumeYes) {
        const apply = await confirm({
          message: `${path}:${finding.line} — ${finding.message}\n  ${finding.suggestion}\nApply?`,
          initialValue: false,
        })

        // A cancelled prompt must leave the suggestion unapplied.
        if (apply !== true)
          continue
      }

      const updated = applySuggestion(content, finding.line, finding.suggestion!)
      if (updated === null) {
        logger.warn(`⚠️ Skipping ${path}:${finding.line}: the file changed since the review`)
        continue
      }

      content = updated
      applied++
    }

    if (content !== original)
      await Bun.write(path, content)
  }

  return applied
}

/**
 * Collect what buddy knows about this repository's dependencies.
 *
 * Used to enrich an issue that names a package. Failures are swallowed: the
 * context is an extra, and losing it must not stop the quick-links comment
 * that carries the actions.
 *
 * @param config - Resolved configuration
 * @param logger - Where to report a failure
 * @returns One entry per declared dependency
 */
async function collectPackageContext(
  config: BuddyConfig,
  logger: Logger,
): Promise<Array<{ name: string, declaredVersion?: string }>> {
  try {
    const { PackageScanner } = await import('../src/scanner/package-scanner')
    const files = await new PackageScanner(process.cwd(), logger, config.packages?.ignorePaths).scanProject()

    const seen = new Map<string, string>()
    for (const file of files) {
      for (const dependency of file.dependencies) {
        if (!seen.has(dependency.name))
          seen.set(dependency.name, dependency.currentVersion)
      }
    }

    return [...seen].map(([name, declaredVersion]) => ({ name, declaredVersion }))
  }
  catch (error) {
    logger.debug(`Could not collect dependency context: ${formatError(error)}`)
    return []
  }
}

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

// Define CLI options interface to match our core types
interface CLIOptions {
  verbose?: boolean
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

/** What `--token-setup` stands for. */
const TOKEN_SETUPS = {
  'existing-secret': { hasCustomToken: true, needsGuide: false },
  'new-pat': { hasCustomToken: true, needsGuide: true },
  'default-token': { hasCustomToken: false, needsGuide: false },
}

cli
  .command('setup', '🚀 Interactive setup for automated dependency updates (recommended)')
  // `init` is what people type first, by convention from npm, git and cargo.
  // Setup is the command that writes the config, so the alias is honest.
  .alias('init')
  .option('--verbose, -v', 'Enable verbose logging')
  .option('--non-interactive', 'Run setup without prompts (use defaults)')
  .option('--preset <type>', 'Workflow preset: standard|high-frequency|security|minimal|docker|monorepo|testing|custom (default: the one in use, what the migrated schedule is closest to, or standard)')
  .option('--token-setup <type>', 'Token setup: existing-secret|new-pat|default-token', { default: 'default-token' })
  .option('--provider <type>', 'Platform of a server whose name does not say: github|gitlab|bitbucket')
  .option('--force', 'Replace an existing Buddy config')
  .option('--replace-workflows', 'Replace workflow files somebody edited, too')
  .example('buddy setup')
  .example('buddy setup --verbose')
  .example('buddy setup --non-interactive')
  .example('buddy setup --non-interactive --preset testing --verbose')
  .action(async (options: CLIOptions & { nonInteractive?: boolean, preset?: string, tokenSetup?: string, provider?: RepositoryInfo['provider'], force?: boolean, replaceWorkflows?: boolean }) => {
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()

    // A mistyped preset would set up a schedule nobody asked for.
    const mistakes = [
      ['--preset', options.preset, WORKFLOW_PRESETS],
      ['--token-setup', options.tokenSetup, Object.keys(TOKEN_SETUPS)],
      ['--provider', options.provider, [...PROVIDERS]],
    ].filter((option): option is [string, string, string[]] => option[1] !== undefined && !option[2]!.includes(option[1] as string))
    if (mistakes.length > 0) {
      for (const [flag, value, allowed] of mistakes)
        console.error(`❌ ${flag} "${value}" is not one of: ${allowed.join(', ')}`)
      process.exit(1)
    }

    try {
      console.log('🤖 Welcome to Buddy Setup!')
      console.log('Let\'s configure automated dependency updates for your project.\n')

      // Initialize progress tracking
      const progress = createProgressTracker(10) // Updated total steps including new features
      displayProgress(progress)

      // Configuration Migration Detection
      updateProgress(progress, 'Detecting existing configurations')
      displayProgress(progress)

      const migrator = new ConfigurationMigrator()
      const existingTools = await migrator.detectExistingTools()
      const migrationResults: MigrationResult[] = []

      if (existingTools.length > 0) {
        console.log(`\n🔍 Configuration Migration Detection:`)
        console.log(`Found ${existingTools.length} existing dependency management tool(s):`)
        existingTools.forEach(tool => console.log(`   • ${tool.name} (${tool.configFile})`))

        const migrate = options.nonInteractive || await confirm({
          message: 'Would you like to migrate existing configurations to Buddy?',
          initialValue: true,
        })

        if (migrate === true) {
          console.log('\n📋 Migrating configurations...')
          for (const tool of existingTools) {
            try {
              let result
              if (tool.name === 'renovate') {
                result = await migrator.migrateFromRenovate(tool.configFile)
              }
              else if (tool.name === 'dependabot') {
                result = await migrator.migrateFromDependabot(tool.configFile)
              }
              else {
                continue
              }
              migrationResults.push(result)
              console.log(`✅ Migrated ${tool.name} configuration`)
            }
            catch (error) {
              console.log(`⚠️  Failed to migrate ${tool.name}: ${error instanceof Error ? error.message : 'Unknown error'}`)
            }
          }

          if (migrationResults.length > 0) {
            const report = await migrator.generateMigrationReport(migrationResults)
            console.log(`\n${report}`)
          }
        }
      }
      const migrated = toMigratedConfig(migrationResults)

      // Plugin Discovery
      updateProgress(progress, 'Discovering integrations', true)
      displayProgress(progress)

      const pluginManager = new PluginManager()
      const availablePlugins = await pluginManager.discoverPlugins()

      if (availablePlugins.length > 0 && !options.nonInteractive) {
        console.log(`\n🔌 Integration Discovery:`)
        console.log(`Found ${availablePlugins.length} available integration(s):`)
        availablePlugins.forEach(plugin => console.log(`   • ${plugin.name} v${plugin.version}`))

        const enablePlugins = await confirm({
          message: 'Would you like to enable these integrations?',
          initialValue: true,
        })

        if (enablePlugins === true) {
          for (const plugin of availablePlugins) {
            await pluginManager.loadPlugin(plugin)
          }
        }
      }
      else if (availablePlugins.length > 0 && options.nonInteractive) {
        // The docs promise setup-completion notifications; silently skipping
        // them made that a lie in exactly the mode CI uses.
        console.log(`\n🔌 Found ${availablePlugins.length} integration(s) — enabled for setup notifications`)
        for (const plugin of availablePlugins) {
          await pluginManager.loadPlugin(plugin)
        }
      }

      // Pre-flight checks
      updateProgress(progress, 'Running pre-flight checks', true)
      displayProgress(progress)

      const preflightResults = await runPreflightChecks()
      displayValidationResults(preflightResults, '🔍 Pre-flight Validation')

      if (!preflightResults.success) {
        console.log('\n❌ Pre-flight checks failed. Please fix the errors above and try again.')
        process.exit(1)
      }

      // Project analysis
      updateProgress(progress, 'Analyzing project', true)
      displayProgress(progress)

      const projectAnalysis = await analyzeProject()
      console.log(`\n🔍 Project Analysis:`)
      console.log(`📦 Project Type: ${projectAnalysis.type}`)
      console.log(`⚙️  Package Manager: ${projectAnalysis.packageManager}`)
      console.log(`🔒 Lock File: ${projectAnalysis.hasLockFile ? 'Found' : 'Not found'}`)
      console.log(`📄 Dependency Files: ${projectAnalysis.hasDependencyFiles ? 'Found' : 'None'}`)
      console.log(`🔄 GitHub Actions: ${projectAnalysis.hasGitHubActions ? 'Found' : 'None'}`)
      console.log(`💡 Recommended Preset: ${projectAnalysis.recommendedPreset}`)

      if (projectAnalysis.recommendations.length > 0) {
        console.log('\n📋 Recommendations:')
        projectAnalysis.recommendations.forEach((rec: string) => console.log(`   • ${rec}`))
      }

      // Step 1: Repository Detection
      updateProgress(progress, 'Repository Detection', true)
      displayProgress(progress)

      console.log('\n📍 Repository Detection')
      const repoInfo = await detectRepository(options.provider)
      if (!repoInfo) {
        console.log('❌ Could not detect the repository from the `origin` remote.')
        console.log('   On a server of your own, name its platform: buddy setup --provider github|gitlab')
        process.exit(1)
      }

      console.log(`✅ Detected repository: ${repoInfo.owner}/${repoInfo.name}`)
      const isGitHub = (repoInfo.provider ?? 'github') === 'github'
      if (isGitHub)
        console.log(`🔗 GitHub URL: ${getGitHubServerUrl({ repository: { ...repoInfo, provider: 'github' } })}/${repoInfo.owner}/${repoInfo.name}`)

      // Validate repository access
      const repoValidation = await validateRepositoryAccess(repoInfo)
      if (repoValidation.warnings.length > 0 || repoValidation.suggestions.length > 0) {
        displayValidationResults(repoValidation, '🔍 Repository Validation')
      }

      // Step 2: Token Setup Guide. Other platforms take one kind of token and
      // have no settings to change; the closing instructions cover both.
      updateProgress(progress, 'Token Setup', true)
      displayProgress(progress)

      let tokenSetup = { hasCustomToken: false, needsGuide: false }
      if (isGitHub) {
        console.log('\n🔑 GitHub Token Setup')
        console.log('For full functionality, Buddy needs appropriate GitHub permissions.')
        console.log('This enables workflow file updates and advanced GitHub Actions features.\n')

        if (options.nonInteractive) {
          tokenSetup = TOKEN_SETUPS[options.tokenSetup as keyof typeof TOKEN_SETUPS]
          console.log(tokenSetup.needsGuide
            ? '⚠️  Non-interactive mode: Will use custom token but skip setup guide'
            : tokenSetup.hasCustomToken
              ? '✅ Using existing organization/repository secrets'
              : '✅ Using default GITHUB_TOKEN (limited functionality)')
        }
        else {
          tokenSetup = await confirmTokenSetup()
          if (tokenSetup.needsGuide)
            await guideTokenCreation(repoInfo)
        }
      }

      // Step 3: Repository Settings
      updateProgress(progress, 'Repository Settings', true)
      displayProgress(progress)

      if (isGitHub) {
        console.log('\n🔧 Repository Settings')
        await guideRepositorySettings(repoInfo)
      }

      // Step 4: Workflow Configuration
      updateProgress(progress, 'Workflow Configuration', true)
      displayProgress(progress)

      console.log('\n⚙️  Workflow Configuration')
      let useCase = options.preset ?? installedPreset() ?? migrated?.preset ?? 'standard'
      if (options.nonInteractive) {
        console.log(`✅ Using ${useCase} preset for workflow configuration`)
      }
      else {
        const selected = await select({
          message: 'What type of update schedule would you like?',
          initialValue: useCase,
          options: [
            {
              label: 'Standard Setup (Recommended)',
              hint: 'Dashboard updates 3x/week, dependency updates on schedule',
              value: 'standard',
            },
            {
              label: 'High Frequency',
              hint: 'Check for updates multiple times per day',
              value: 'high-frequency',
            },
            {
              label: 'Security Focused',
              hint: 'Frequent patch updates with security-first approach',
              value: 'security',
            },
            {
              label: 'Minimal Updates',
              hint: 'Weekly checks, lower frequency',
              value: 'minimal',
            },
            {
              label: 'Development/Testing',
              hint: 'Manual triggers + frequent checks for testing',
              value: 'testing',
            },
            {
              label: 'Custom Configuration',
              hint: 'Create your own schedule',
              value: 'custom',
            },
          ],
        })

        if (typeof selected !== 'string') {
          console.log('Setup cancelled.')
          return
        }
        useCase = selected
      }

      // The preset supplies the update strategy and auto-merge policy for the generated config.
      const preset = getWorkflowPreset(useCase)

      if (useCase === 'custom') {
        // The schedules of an earlier setup live in the config.
        if (options.nonInteractive)
          preset.custom = customSchedulesOf(await resolveConfig(undefined))
        else
          await setupCustomWorkflow(preset, logger)
      }

      // Step 5: Generate Configuration File
      updateProgress(progress, 'Configuration File', true)
      displayProgress(progress)

      console.log('\n📝 Configuration File')
      const existingConfig = findConfigFile()
      const overwrite = Boolean(existingConfig) && (options.force || (!options.nonInteractive && await confirm({
        message: `${existingConfig} already exists. Replace it?`,
        initialValue: false,
      }) === true))
      const isWritten = await generateConfigFile(repoInfo, tokenSetup.hasCustomToken, preset, {
        overwrite,
        ...(migrated ? { migrated } : {}),
      })
      if (!isWritten && migrated) {
        console.log(`\n⚠️  The migrated settings are not in ${existingConfig}. Add what you want to keep, or run setup again with --force:`)
        const { preset: _preset, baseBranch, ...settings } = migrated
        console.log(JSON.stringify({ ...(baseBranch ? { repository: { baseBranch } } : {}), ...settings }, null, 2))
      }

      // Step 6: Generate Workflows
      updateProgress(progress, 'Workflow Generation', true)
      displayProgress(progress)

      console.log('\n🔄 Workflow Generation')

      if (useCase !== 'custom' || options.nonInteractive) {
        console.log(`✨ Setting up ${preset.name}...`)
        console.log(`📋 ${preset.description}`)
      }

      // Generate the core workflows based on the provided templates
      const workflows = await generateCoreWorkflows(preset, repoInfo, tokenSetup.hasCustomToken, logger, {
        notifications: (await resolveConfig(undefined)).notifications,
        shouldReplace: async file => options.replaceWorkflows === true || (!options.nonInteractive && await confirm({
          message: `${file} was edited, or comes from an older Buddy. Replace it?`,
          initialValue: false,
        }) === true),
      })

      // Step 7: Workflow Validation
      updateProgress(progress, 'Workflow Validation', true)
      displayProgress(progress)

      console.log('\n🔍 Validating Generated Workflows')

      // Validate each generated workflow
      const workflowFiles = [
        { name: 'buddy.yml', content: '' },
        { name: 'buddy-security.yml', content: '' },
        { name: 'buddy-cleanup.yml', content: '' },
        { name: 'buddy-review.yml', content: '' },
      ]

      let validationPassed = true
      for (const workflowFile of workflowFiles) {
        try {
          const workflowPath = `.github/workflows/${workflowFile.name}`
          if (fs.existsSync(workflowPath)) {
            const content = fs.readFileSync(workflowPath, 'utf8')
            const validation = await validateWorkflowGeneration(content)

            if (!validation.success) {
              console.log(`❌ ${workflowFile.name} validation failed`)
              displayValidationResults(validation, `${workflowFile.name} Issues`)
              validationPassed = false
            }
            else {
              console.log(`✅ ${workflowFile.name} validated successfully`)
            }
          }
        }
        catch {
          console.log(`⚠️  Could not validate ${workflowFile.name}`)
        }
      }

      if (!validationPassed) {
        console.log('\n⚠️  Some workflows have validation issues. Please review the warnings above.')
        process.exitCode = 1
      }

      // Step 8: Final Setup Instructions & Plugin Execution
      updateProgress(progress, 'Setup Complete', true)
      displayProgress(progress)

      console.log('\n🎉 Setup Complete!')
      await showFinalInstructions(repoInfo, tokenSetup.hasCustomToken, workflows)

      // Execute plugin hooks for setup completion
      if (availablePlugins.length > 0) {
        console.log('\n🔌 Executing integration hooks...')
        const setupContext = {
          step: 'setup_complete',
          progress,
          config: migrationResults.length > 0 ? migrationResults[0].migratedSettings : {},
          repository: repoInfo,
          analysis: projectAnalysis,
          plugins: availablePlugins,
        }

        pluginManager.setContext(setupContext)
        await pluginManager.executePluginHooks({ event: 'setup_complete' })
      }
    }
    catch (error) {
      logger.error('Setup failed:', error)
      process.exit(1)
    }
  })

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
  .command('rebase <pr-number>', 'Rebase/retry a pull request by recreating it with latest updates')
  .option('--verbose, -v', 'Enable verbose logging')
  .option('--force', 'Force rebase even if PR appears to be up to date')
  .example('buddy rebase 17')
  .example('buddy rebase 17 --verbose')
  .example('buddy rebase 17 --force')
  .action(async (prNumber: string, options: CLIOptions & { force?: boolean }) => {
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()
    const config = await resolveConfig(options.config)

    try {
      logger.info(`🔄 Rebasing/retrying PR #${prNumber}...`)

      // Check if repository is configured
      if (!config.repository) {
        logger.error('❌ Repository configuration required for PR operations')
        logger.info('Configure repository.provider, repository.owner, repository.name in buddy.config.ts')
        process.exit(1)
      }

      const gitProvider = await providerFor(config, 'PR operations', logger)

      const prNum = Number.parseInt(prNumber, 10)
      if (Number.isNaN(prNum)) {
        logger.error('❌ Invalid PR number provided')
        process.exit(1)
      }

      // Get the PR to rebase
      const prs = await gitProvider.getPullRequests('open')
      const pr = prs.find(p => p.number === prNum)

      if (!pr) {
        logger.error(`❌ Could not find open PR #${prNum}`)
        process.exit(1)
      }

      if (!isBuddyBranch(pr.head)) {
        logger.error(`❌ PR #${prNum} is not a buddy PR (branch: ${pr.head})`)
        process.exit(1)
      }

      logger.info(`📋 Found PR: ${pr.title}`)
      logger.info(`🌿 Branch: ${pr.head}`)

      const buddy = new Buddy({ ...config, verbose: options.verbose ?? config.verbose })
      const outcome = await buddy.refreshPullRequest(gitProvider, pr, { force: options.force })

      if (outcome === 'refreshed') {
        logger.success('🔄 PR rebase completed! Updated existing PR in place.')
      }
      else if (outcome === 'current') {
        logger.success('✅ PR is already up to date, no rebase needed')
        logger.info('💡 Use --force to rebase anyway')
      }
      else {
        logger.info(`ℹ️ No file changes generated for PR #${prNum}; left its branch alone.`)
      }
    }
    catch (error) {
      logger.error('Rebase failed:', error)
      process.exit(1)
    }
  })

cli
  .command('update-check', 'Check all open buddy PRs for rebase checkbox and auto-rebase if checked')
  .option('--verbose, -v', 'Enable verbose logging')
  .option('--dry-run', 'Check but don\'t actually rebase')
  .example('buddy update-check')
  .example('buddy update-check --verbose')
  .example('buddy update-check --dry-run')
  .action(async (options: CLIOptions) => {
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()
    const config = await resolveConfig(options.config)

    try {
      // Check if repository is configured
      if (!config.repository) {
        logger.error('❌ Repository configuration required for PR operations')
        logger.info('Configure repository.provider, repository.owner, repository.name in buddy.config.ts')
        process.exit(1)
      }

      const gitProvider = await providerFor(config, 'PR operations', logger)

      // Step 0: Read the dashboard issue's checkboxes. A maintainer ticking a
      // box there is the same request as ticking one in the PR itself, so the
      // two are resolved into a single set of branches before any rebasing.
      const dashboard = gitProvider.capabilities().issues
        ? await findDashboard(gitProvider, config, logger).catch((error) => {
            logger.warn(`⚠️ Could not load the dependency dashboard: ${formatError(error)}`)
            return null
          })
        : null
      const dashboardActions = parseDashboardActions(dashboard?.body)

      if (hasDashboardActions(dashboardActions)) {
        logger.info(`📋 Dashboard requests: ${dashboardActions.rebaseBranches.length} branch(es)`
          + `${dashboardActions.rebaseAll ? ', rebase all' : ''}`
          + `${dashboardActions.manualRun ? ', manual run' : ''}`)
      }

      const requestedBranches = new Set(dashboardActions.rebaseBranches)

      // Step 1: Check for rebase checkboxes using GitHub API (proper body access)
      logger.info('🔍 Checking for PRs with rebase checkbox enabled...')

      const buddy = new Buddy({ ...config, verbose: options.verbose ?? config.verbose })
      let scan: UpdateScanResult | undefined
      let rebasedCount = 0
      let checkedPRs = 0
      // One step failing must not stop the others, and must not pass for
      // success either: the run fails once they have all had their turn.
      const failures: string[] = []
      const recordFailure = (step: string, error: unknown): void => {
        logger.error(`❌ Could not ${step}:`, error)
        failures.push(`${step}: ${formatError(error)}`)
      }

      try {
        // Get all open PRs via GitHub API to access the raw body
        const openPRs = await gitProvider.getPullRequests('open')

        // Filter to buddy PRs (branches starting with buddy/)
        const buddyPRs = openPRs.filter(pr => isBuddyBranch(pr.head))

        logger.info(`📋 Found ${buddyPRs.length} buddy PRs to check for rebase requests`)

        for (const pr of buddyPRs) {
          checkedPRs++
          const requestedFromDashboard = dashboardActions.rebaseAll || requestedBranches.has(pr.head)
          const hasRebaseChecked = checkRebaseCheckbox(pr.body || '') || requestedFromDashboard

          if (hasRebaseChecked) {
            logger.info(`🔄 PR #${pr.number} has rebase ${requestedFromDashboard ? 'requested from the dashboard' : 'checkbox checked'}`)

            if (options.dryRun) {
              logger.info(`🔍 [DRY RUN] Would rebase PR #${pr.number}`)
              rebasedCount++
            }
            else {
              logger.info(`🔄 Rebasing PR #${pr.number} via rebase command...`)

              try {
                // Forced because a person ticked "rebase/retry": the up-to-date
                // check would otherwise decline a branch whose updates still
                // match. Every request shares one scan of the base branch.
                scan ??= await buddy.scanBaseBranch()
                await buddy.refreshPullRequest(gitProvider, pr, { scan, force: true })
                rebasedCount++

                logger.success(`✅ Successfully rebased PR #${pr.number}`)
              }
              catch (rebaseError) {
                recordFailure(`rebase PR #${pr.number}`, rebaseError)
              }
            }
          }
        }

        if (rebasedCount > 0) {
          logger.success(`✅ ${options.dryRun ? 'Would rebase' : 'Successfully rebased'} ${rebasedCount} PR(s)`)
        }
        else if (checkedPRs > 0) {
          logger.info('📋 No PRs have rebase checkbox enabled')
        }
      }
      catch (error) {
        recordFailure('check for rebase requests', error)
      }

      // Step 1b: Clear the dashboard checkboxes and honour a manual run
      // request. Unticking happens whether or not the rebases succeeded —
      // leaving a box ticked would replay the same request every run.
      if (hasDashboardActions(dashboardActions) && dashboard) {
        if (options.dryRun) {
          logger.info('🔍 [DRY RUN] Would clear dashboard checkboxes')
        }
        else {
          try {
            await gitProvider.updateIssue(dashboard.number, {
              body: uncheckDashboardActions(dashboard.body || ''),
            })
            logger.success('✅ Cleared dashboard checkboxes')
          }
          catch (error) {
            recordFailure('clear the dashboard checkboxes', error)
          }
        }

        if (dashboardActions.manualRun) {
          logger.info('🔄 Dashboard requested a full update run...')
          if (options.dryRun) {
            logger.info('🔍 [DRY RUN] Would run a full scan and create PRs')
          }
          else {
            try {
              const scanResult = scan ??= await buddy.scanBaseBranch()
              if (scanResult.updates.length > 0)
                await buddy.createPullRequests(scanResult)
              else
                logger.info('✅ No updates found during the requested run')
            }
            catch (error) {
              recordFailure('run the requested update', error)
            }
          }
        }
      }

      // Step 2: Check for satisfied PRs (dependencies already at target version)
      logger.info('\n✅ Checking for PRs with satisfied dependencies...')
      try {
        await buddy.checkAndCloseSatisfiedPRs(gitProvider, !!options.dryRun)
      }
      catch (error) {
        recordFailure('check for satisfied PRs', error)
      }

      // Step 3: Check for obsolete PRs (composer files removed, etc.)
      logger.info('\n🔍 Checking for obsolete PRs due to removed dependency files...')
      try {
        await buddy.checkAndCloseObsoletePRs(gitProvider, !!options.dryRun)
      }
      catch (error) {
        recordFailure('check for obsolete PRs', error)
      }

      // Step 4: Merge PRs that qualify for auto-merge and have green checks.
      // Repositories without required checks can't use GitHub's own queue, so
      // the decision is re-made here now that check results exist.
      let mergedCount = 0
      try {
        const merged = await buddy.mergeEligiblePullRequests(!!options.dryRun)
        mergedCount = merged.length

        if (mergedCount > 0)
          logger.success(`🔀 ${options.dryRun ? 'Would merge' : 'Merged'} ${mergedCount} PR(s)`)
      }
      catch (error) {
        recordFailure('process auto-merge', error)
      }

      // Step 5: Run branch cleanup (uses local git commands, no API calls)
      logger.info('\n🧹 Running branch cleanup...')
      assertSupports(gitProvider, 'branchHousekeeping', 'cleanupStaleBranches', 'branch cleanup')
      const result = await gitProvider.cleanupStaleBranches(2, !!options.dryRun)

      if (options.dryRun) {
        logger.info(`🔍 [DRY RUN] Would delete ${result.deleted.length} stale branches`)
      }
      else {
        logger.success(`🎉 Cleanup complete: ${result.deleted.length} branches deleted, ${result.failed.length} failed`)
      }

      // Summary
      if (rebasedCount > 0 || mergedCount > 0 || result.deleted.length > 0) {
        logger.success(`\n🎉 Update-check complete: ${rebasedCount} PR(s) rebased, ${mergedCount} merged, ${result.deleted.length} branches cleaned`)
      }

      if (result.failed.length > 0)
        failures.push(`delete ${result.failed.length} stale branch(es): ${result.failed.join(', ')}`)
      if (failures.length > 0)
        throw new Error(`${failures.length} step(s) failed:\n  ${failures.join('\n  ')}`)
    }
    catch (error) {
      logger.error('update-check failed:', error)
      await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'run.failed', { command: 'update-check', error: error instanceof Error ? error.message : String(error) })
      process.exit(1)
    }
  })

// Helper function to check if rebase checkbox is checked
function checkRebaseCheckbox(body: string): boolean {
  // Look for the checked rebase checkbox pattern - handle both "rebase/retry" and "update/retry"
  // Note: The generated checkbox has a leading space (` - [x]`) so we use \s* to match optional whitespace
  const checkedPattern = /\s*-\s*\[x\]\s*<!--\s*rebase-check\s*-->.*(?:rebase|update)\/retry/i
  return checkedPattern.test(body)
}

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
      const { runFixCi } = await import('../src/ci')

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
  .command('handle-comment', 'Handle an @buddy command from a GitHub event payload')
  .option('--verbose, -v', 'Enable verbose logging')
  .option('--payload <path>', 'Path to the event payload (default: GITHUB_EVENT_PATH)')
  .option('--dry-run', 'Report what would run without acting')
  .example('buddy handle-comment')
  .action(async (options: CLIOptions & { payload?: string, dryRun?: boolean }) => {
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()
    const config = await resolveConfig(options.config)

    try {
      const payloadPath = options.payload || process.env.GITHUB_EVENT_PATH
      if (!payloadPath) {
        logger.error('❌ No event payload. Pass --payload or run inside GitHub Actions.')
        process.exit(1)
      }

      const event = await Bun.file(payloadPath).json()
      const comment = event.comment
      const target = event.issue ?? event.pull_request

      if (!comment?.body || !target?.number) {
        logger.info('ℹ️ Event carries no comment; nothing to do')
        return
      }

      const { mentionsBot, parseCommand } = await import('../src/commands')
      if (!mentionsBot(comment.body)) {
        logger.info('ℹ️ Comment does not mention buddy; nothing to do')
        return
      }

      const command = parseCommand(comment.body)
      if (!command) {
        // The workflow guard is deliberately looser than the parser, so a
        // mention inside a code fence lands here and stops.
        logger.info('ℹ️ Mention is not a command (quoted or inside code); nothing to do')
        return
      }

      const provider = await providerFor(config, 'this command', logger)

      const login = comment.user?.login ?? ''
      const isBot = comment.user?.type === 'Bot' || login.endsWith('[bot]')

      const actor = {
        login,
        isBot,
        // Resolved rather than assumed: public repositories accept comments
        // from anyone, and this is what separates a maintainer from a stranger.
        // A provider that cannot resolve permissions is treated as granting
        // none: assuming write access from a stranger's comment is the one
        // failure mode worth being paranoid about.
        canWrite: !isBot && supports(provider, 'permissionLookup', 'hasWriteAccess')
          ? await provider.hasWriteAccess(login)
          : false,
      }

      const isPullRequest = Boolean(event.pull_request ?? event.issue?.pull_request)

      logger.info(`🤖 Handling \`${command.name}\` from @${login} on #${target.number}`)

      if (options.dryRun) {
        logger.info(`🔍 [DRY RUN] Would run ${command.name} (canWrite: ${actor.canWrite})`)
        return
      }

      // Only a comment on a line of the diff has a path.
      const isInDiff = Boolean(event.pull_request && comment.path)
      const threadId: number = comment.in_reply_to_id ?? comment.id
      const react = async (reaction: 'eyes' | 'rocket' | 'confused'): Promise<void> => {
        if (supports(provider, 'commentReactions', 'reactToComment'))
          await provider.reactToComment(comment.id, reaction, isInDiff)
      }
      const reply = async (text: string): Promise<void> => {
        // Reviews read their state from the main conversation, so a command
        // that changes it is answered there.
        const changesState = ['pause', 'resume', 'ignore'].includes(command.name)
        if (isInDiff && !changesState && provider.replyToThread)
          await provider.replyToThread(target.number, threadId, text)
        else if (!isPullRequest && provider.createIssueComment)
          await provider.createIssueComment(target.number, text)
        else
          await provider.createComment(target.number, text)
      }

      await react('eyes')

      const { createHandlers, dispatchCommand } = await import('../src/commands')
      const { runReviewForPR } = await import('../src/review/run')

      const outcome = await dispatchCommand(
        {
          command,
          actor,
          number: target.number,
          isPullRequest,
          commentId: comment.id,
          subject: { title: target.title ?? '', body: target.body ?? '' },
          ...(isInDiff
            ? { thread: { rootId: threadId, path: comment.path, line: comment.line ?? undefined, diffHunk: comment.diff_hunk } }
            : {}),
          logger,
        },
        createHandlers({
          config,
          provider,
          review: async (prNumber, reviewOptions) =>
            await runReviewForPR({ config, provider, prNumber, logger, ...reviewOptions }),
          rebase: async (prNumber) => {
            const { spawn } = await import('node:child_process')
            const rebaseArgs = ['@buddysh/buddy', 'rebase', String(prNumber)]
            if (options.config)
              rebaseArgs.push('--config', options.config)
            if (options.verbose)
              rebaseArgs.push('--verbose')
            await new Promise<void>((resolve, reject) => {
              const child = spawn('bunx', rebaseArgs, { stdio: 'inherit' })
              child.on('error', reject)
              child.on('close', code => (code === 0 ? resolve() : reject(new Error(`rebase exited ${code}`))))
            })
            return 'Rebased.'
          },
          merge: async (prNumber) => await new Buddy(config).mergeEligiblePullRequests(false, prNumber),
          // `analysisOnly` because this job checks out the default branch, not
          // the pull request's. A lock-file rewrite or an agent edit here would
          // change the wrong tree; re-running a flake is an API call and still
          // works. The fix-ci job, which does check out the branch, repairs.
          fixCi: async (prNumber) => {
            const { runFixCi } = await import('../src/ci')
            return await runFixCi({ config, provider, prNumber, analysisOnly: true, logger })
          },
          plan: async (number, isPullRequest, request) => {
            const { runPlan } = await import('../src/agent')
            return await runPlan({ config, provider, number, isPullRequest, request, logger })
          },
          resolve: async (prNumber) => {
            const { resolveBuddyThreads } = await import('../src/review')
            return await resolveBuddyThreads({ provider, prNumber, logger })
          },
          remember: async (text, context) => {
            const { addLearning, createLearning, loadLearnings, serializeLearnings, DEFAULT_LEARNINGS_FILE }
              = await import('../src/ai')

            const baseBranch = await baseBranchOf(config)
            const existingRaw = await provider.getFileContent(DEFAULT_LEARNINGS_FILE, baseBranch)
            const existing = await loadLearnings(
              async () => existingRaw,
              baseBranch,
              DEFAULT_LEARNINGS_FILE,
              logger,
            )

            const learning = createLearning(text, {
              source: context.isPullRequest ? { pr: context.number } : { issue: context.number },
            })

            // Committed on a branch and opened as a PR rather than pushed to
            // the base: a learning changes how future reviews behave, so it
            // gets the same review a code change would.
            const branch = `buddy/learning-${learning.id}`
            await provider.commitChanges(
              branch,
              `chore(buddy): record a learning`,
              [{
                path: DEFAULT_LEARNINGS_FILE,
                content: serializeLearnings(addLearning(existing, learning)),
                type: existingRaw === null ? 'create' : 'update',
              }],
              baseBranch,
            )
            await provider.createPullRequest({
              title: 'chore(buddy): record a learning',
              body: `Recorded from #${context.number}:\n\n> ${text}`,
              head: branch,
              base: baseBranch,
              draft: false,
            })

            return `Noted. I opened a pull request adding it to \`${DEFAULT_LEARNINGS_FILE}\` so it gets reviewed like any other change.`
          },
        }),
      ).catch(async (error) => {
        // Without this, all the person sees is a 👀 that nothing came of.
        await react('confused')
        await reply(`I could not do that: ${redact(formatError(error)).split('\n')[0]}`)
        throw error
      })

      if (outcome.reply)
        await reply(outcome.reply)
      await react(outcome.handled ? 'rocket' : 'confused')

      logger.success(outcome.handled ? `✅ Handled \`${command.name}\`` : `ℹ️ Did not run: ${outcome.refusal}`)
    }
    catch (error) {
      logger.error('handle-comment failed:', error)
      process.exit(1)
    }
  })

cli
  .command('review [pr-number]', 'Review a pull request, or local changes when no PR is given')
  .option('--verbose, -v', 'Enable verbose logging')
  .option('--base <branch>', 'Base branch to diff against for a local review')
  .option('--staged', 'Review staged changes only')
  .option('--branch', 'Review this branch against its base, rather than the working tree')
  .option('--light', 'Analyzers only — no AI call, fast enough for a pre-commit hook')
  .option('--format <name>', 'Output format: pretty|json|github|agent', { default: 'pretty' })
  .option('--fix', 'Apply committable suggestions to the working tree')
  .option('--yes', 'Apply fixes without confirming each one')
  .option('--fail-on <severity>', 'Exit non-zero when a finding at or above this severity is found')
  .option('--profile <name>', 'Review profile: chill|assertive')
  .option('--summary-only', 'Post only the summary, without inline findings')
  .option('--auto', 'Treat this as an automatic trigger, honouring the ai.review filters')
  .option('--dry-run', 'Print the review instead of posting it')
  .option('--preview-fixes', 'Print the PR review and proposed patches without applying or posting them')
  .example('buddy review 42')
  .example('buddy review --staged --light')
  .example('buddy review --format agent | claude')
  .action(async (prNumber: string | undefined, options: CLIOptions & {
    base?: string
    staged?: boolean
    branch?: boolean
    light?: boolean
    format?: string
    fix?: boolean
    yes?: boolean
    failOn?: string
    profile?: 'chill' | 'assertive'
    summaryOnly?: boolean
    dryRun?: boolean
    previewFixes?: boolean
  }) => {
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()
    const config = await resolveConfig(options.config)

    const format = (options.format ?? 'pretty') as ReviewFormat
    if (!REVIEW_FORMATS.includes(format)) {
      logger.error(`❌ Unknown format '${format}'. Expected one of ${REVIEW_FORMATS.join(', ')}.`)
      process.exit(1)
    }

    // Machine-readable formats own stdout: a log line in the middle of a JSON
    // document or an agent prompt breaks whatever is consuming it.
    const quiet = format !== 'pretty'
    const log = quiet ? Logger.silent() : logger
    const dryRun = Boolean(options.dryRun || options.previewFixes)

    if (options.previewFixes && (!prNumber || options.light || options.fix || format !== 'pretty')) {
      logger.error('--preview-fixes requires a PR number and the default review format. It cannot be combined with --light or --fix.')
      process.exit(1)
    }

    try {
      const { createAiClient } = await import('../src/ai')
      let ai = options.light ? null : createAiClient(config, log)
      const desktopFallback = !!prNumber && process.env.BUDDY_DESKTOP_CODEX === '1' && config.ai?.enabled !== false && !config.ai?.provider
      if (!ai && !options.light && desktopFallback) {
        const { createCodexCliClient } = await import('../src/ai/providers/codex-cli')
        ai = createCodexCliClient()
        if (ai) log.info('Using the signed-in Codex CLI for this review.')
      }

      // Without a model the analyzers still find secrets, broken workflows and
      // syntax errors, so a missing key narrows the review rather than ending
      // it. Only a request that cannot be met without one is an error.
      if (!ai && !options.light) {
        if (options.previewFixes) {
          logger.error('❌ --preview-fixes needs an AI provider. See https://buddy.sh/ai/providers')
          process.exit(1)
        }
        if (config.ai?.provider && config.ai.enabled !== false && !options.auto) {
          logger.error(`❌ No API key for the configured provider, ${config.ai.provider}. Set one, or use --light for analyzers only. See https://buddy.sh/ai/providers`)
          process.exit(1)
        }
        log.warn('⚠️ No AI provider is available, so only the analyzers run. See https://buddy.sh/ai/providers')
      }

      const { composeInstructions, findingsAboutChange, reviewDiff } = await import('../src/review')
      const { collectLocalDiff, emptyReview, formatReview, isValidSeverity, repositoryRoot, shouldFail } = await import('../src/review/local')
      const { analyzeRevision, runAnalyzers } = await import('../src/analysis')

      if (options.failOn && !isValidSeverity(options.failOn)) {
        logger.error(`❌ Unknown --fail-on severity: "${options.failOn}". Use one of: critical, major, minor, nit.`)
        process.exit(2)
      }

      // A pull request review goes through the shared path, which is also what
      // `@buddy review` uses. It used to be reimplemented here and had drifted:
      // this command skipped analyzers outright for a pull request and never
      // read learnings at all, so the automatic review the generated workflow
      // runs was the one path missing both.
      if (prNumber) {
        const gitProvider = await providerFor(config, 'reviewing a pull request', log)
        const { reviewPullRequest } = await import('../src/review/run')

        const { status, result, fixPreview, openFindings } = await reviewPullRequest({
          config,
          provider: gitProvider,
          prNumber: Number.parseInt(prNumber, 10),
          // `--auto` is what the generated workflow passes. Without it this is
          // someone at a terminal, who has already decided they want a review.
          trigger: options.auto ? 'automatic' : 'requested',
          // The workflow fires on every edited event, so without this the
          // same head commit would be reviewed again each time the PR body
          // changes. A person re-running the command still gets their review.
          ...(options.auto ? { skipIfReviewed: true } : {}),
          logger: log,
          dryRun: dryRun || Boolean(options.light),
          previewFixes: options.previewFixes,
          ai,
          ...(options.summaryOnly ? { summaryOnly: true } : {}),
          ...(options.profile ? { profile: options.profile as 'chill' | 'assertive' } : {}),
        })

        const previewFile = process.env.BUDDY_DESKTOP_REVIEW_PREVIEW_FILE
        if (fixPreview && previewFile && process.env.BUDDY_DESKTOP_CODEX === '1')
          fs.writeFileSync(previewFile, JSON.stringify(fixPreview), { mode: 0o600 })

        log.success(`✅ ${status}`)
        if (!dryRun && !options.light) {
          await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'review.completed', {
            number: Number.parseInt(prNumber, 10),
            findings: (result?.findings.length ?? 0) + (result?.unplaced?.length ?? 0),
          })
        }

        // `--format` and `--fail-on` were accepted on this path and applied
        // only on the local one, so a pull request review could not be
        // rendered as JSON or made to fail a pipeline. The review is posted
        // regardless; these govern what the terminal sees and the exit code.
        // The exit code reflects every finding still open, not only this run's:
        // otherwise running again on the same commit would turn the check green.
        if (quiet)
          process.stdout.write(formatReview(result ?? emptyReview(status), format))

        if (options.failOn && shouldFail(openFindings, options.failOn as 'critical'))
          process.exit(1)

        return
      }

      // Paths in a diff are relative to the repository's root, so everything
      // that opens them has to run there too.
      process.chdir(await repositoryRoot())

      const base = options.base || await baseBranchOf(config)
      const mode = options.staged ? 'staged' : options.branch ? 'branch' : 'working'
      log.info(`🔍 Reviewing ${mode} changes${mode === 'branch' ? ` against ${base}` : ''}...`)
      const diff = await collectLocalDiff(mode, base)

      if (!diff.trim()) {
        if (quiet)
          process.stdout.write(formatReview(emptyReview('No changes to review.'), format))
        else
          logger.success('✅ No changes to review')
        return
      }

      // Analyzers run locally against the working tree, so a local review gets
      // the same secret scanning and linting a pull request review does — with
      // no token. The `|| prNumber` that used to sit in this condition is why
      // a pull request review got none of it.
      const { parseUnifiedDiff } = await import('../src/review/diff')
      const changedFiles = parseUnifiedDiff(diff).files
      if (changedFiles.length === 0)
        throw new Error('git reported changes in a format this version cannot read')
      const analysisOptions = {
        files: changedFiles.filter(file => file.status !== 'deleted').map(file => file.path),
        root: process.cwd(),
        ...(config.analysis?.tools ? { enabled: config.analysis.tools } : {}),
        logger: log,
      }
      const analysis = config.analysis?.enabled === false
        ? { findings: [], ran: [], skipped: [] }
        : mode === 'working'
          ? await runAnalyzers(analysisOptions)
          : await analyzeRevision({ ...analysisOptions, revision: mode === 'staged' ? 'index' : 'HEAD' })
      const analyzed = findingsAboutChange(analysis.findings, changedFiles, config.ai?.review?.pathFilters)

      const isSummaryOnly = options.summaryOnly ?? config.ai?.review?.summaryOnly

      // A local review has no provider to read the base branch through, so it
      // runs without repository guidelines. Reading them from the working tree
      // would be a different thing: guidelines are trusted context, and the
      // working tree is whatever the person running this has edited.
      const reviewed = ai && await reviewDiff(ai, {
        diff,
        profile: options.profile ?? config.ai?.review?.profile,
        summaryOnly: isSummaryOnly,
        instructions: composeInstructions({ global: config.ai?.review?.instructions }),
        pathFilters: config.ai?.review?.pathFilters,
        pathInstructions: config.ai?.review?.pathInstructions,
        maxPasses: config.ai?.review?.maxPasses,
        logger: log,
      }).catch((error) => {
        if (isSummaryOnly)
          throw error
        // Still worth having what the analyzers found.
        console.error(`❌ The AI review failed; reporting static analysis only: ${formatError(error)}`)
        return null
      })

      if (!reviewed) {
        const result = {
          summary: `${ai ? 'The AI review could not run. ' : ''}Static analysis of ${changedFiles.length} changed file(s).`,
          walkthrough: [],
          findings: analyzed.anchored,
          unplaced: analyzed.unplaced,
          effort: 1,
          omittedFiles: analysis.skipped.map(entry => `${entry.name} (${entry.reason})`),
        }

        process.stdout.write(formatReview(result, format))

        // `--fix` was accepted here and silently ignored: the light branch
        // returned before the block that applies suggestions, so the flag
        // worked everywhere except the one mode fast enough for a hook.
        if (options.fix) {
          const applied = await applyFixes(result.findings, changedFiles, Boolean(options.yes), logger)
          logger.success(`\u{1f527} Applied ${applied} suggestion(s)`)
        }

        if (options.failOn && shouldFail([...result.findings, ...result.unplaced], options.failOn as 'critical'))
          process.exit(1)
        return
      }

      // Analyzer findings join the model's, so one review reports everything
      // rather than the user having to run two commands and merge them.
      const result = {
        ...reviewed,
        findings: [...analyzed.anchored, ...reviewed.findings],
        unplaced: [...analyzed.unplaced, ...reviewed.unplaced],
        omittedFiles: [...reviewed.omittedFiles, ...analysis.skipped.map(entry => `${entry.name} (${entry.reason})`)],
      }

      process.stdout.write(formatReview(result, format))

      if (options.fix) {
        const applied = await applyFixes(result.findings, changedFiles, Boolean(options.yes), logger)
        logger.success(`🔧 Applied ${applied} suggestion(s)`)
      }

      if (options.failOn && shouldFail([...result.findings, ...result.unplaced], options.failOn as 'critical'))
        process.exit(1)
    }
    catch (error) {
      logger.error('Review failed:', error)
      if (!dryRun && !options.light)
        await emitEvent(config.notifications as Parameters<typeof emitEvent>[0], 'run.failed', { command: 'review', error: error instanceof Error ? error.message : String(error) })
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
    const { Scheduler } = await import('../src/scheduler/scheduler')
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

cli
  .command('generate-workflows', 'Generate GitHub Actions workflow templates (deprecated - use "setup" instead)')
  .option('--verbose, -v', 'Enable verbose logging')
  .example('buddy generate-workflows')
  .example('buddy generate-workflows --verbose')
  .action(async (options: CLIOptions) => {
    const { GitHubActionsTemplate } = await import('../src/templates/github-actions')
    const { writeFileSync, mkdirSync } = await import('node:fs')
    const { resolve } = await import('node:path')
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()
    const config = await resolveConfig(options.config)

    // Explicit `false` only, the same reading the dashboard uses: a
    // repository that never wrote a `workflows` block keeps the command.
    if (config.workflows?.enabled === false) {
      logger.info('\u2139\ufe0f Workflow generation is disabled by config (workflows.enabled: false)')
      return
    }

    console.log('⚠️  The "generate-workflows" command is deprecated.')
    console.log('💡 Use "buddy setup" for a better interactive experience.\n')

    try {
      const finalConfig: BuddyConfig = {
        ...config,
        verbose: options.verbose ?? config.verbose,
      }

      const outputDir = finalConfig.workflows?.outputDir
        ? resolve(process.cwd(), finalConfig.workflows.outputDir)
        : resolve(process.cwd(), '.github', 'workflows')

      logger.info('🚀 Generating GitHub Actions workflow templates...')

      // Create output directory
      try {
        mkdirSync(outputDir, { recursive: true })
      }
      catch {
        // Directory already exists
      }

      // Generate workflows based on configuration
      const templates = finalConfig.workflows?.templates || {
        comprehensive: true,
        daily: true,
        weekly: true,
        monthly: true,
        docker: true,
        monorepo: true,
      }

      let generatedCount = 0

      // Generate standard scheduled workflows
      if (templates.daily || templates.weekly || templates.monthly) {
        const workflows = GitHubActionsTemplate.generateScheduledWorkflows(finalConfig)

        for (const [filename, content] of Object.entries(workflows)) {
          const shouldGenerate = (
            (filename.includes('daily') && templates.daily)
            || (filename.includes('weekly') && templates.weekly)
            || (filename.includes('monthly') && templates.monthly)
          )

          if (shouldGenerate) {
            const filepath = resolve(outputDir, filename)
            writeFileSync(filepath, content)
            logger.success(`Generated: ${filename}`)
            generatedCount++
          }
        }
      }

      // Generate comprehensive workflow
      if (templates.comprehensive) {
        const comprehensiveWorkflow = GitHubActionsTemplate.generateComprehensiveWorkflow(finalConfig)
        writeFileSync(resolve(outputDir, 'buddy-comprehensive.yml'), comprehensiveWorkflow)
        logger.success('Generated: buddy-comprehensive.yml')
        generatedCount++
      }

      // Generate specialized workflows
      if (templates.docker) {
        const dockerWorkflow = GitHubActionsTemplate.generateDockerWorkflow(finalConfig)
        writeFileSync(resolve(outputDir, 'buddy-docker.yml'), dockerWorkflow)
        logger.success('Generated: buddy-docker.yml')
        generatedCount++
      }

      if (templates.monorepo) {
        const monorepoWorkflow = GitHubActionsTemplate.generateMonorepoWorkflow(finalConfig)
        writeFileSync(resolve(outputDir, 'buddy-monorepo.yml'), monorepoWorkflow)
        logger.success('Generated: buddy-monorepo.yml')
        generatedCount++
      }

      // Generate custom workflows
      if (finalConfig.workflows?.custom?.length) {
        for (const customWorkflow of finalConfig.workflows.custom) {
          const workflowContent = GitHubActionsTemplate.generateCustomWorkflow(customWorkflow, finalConfig)
          const filename = `buddy-${customWorkflow.name.toLowerCase().replace(/\s+/g, '-')}.yml`
          writeFileSync(resolve(outputDir, filename), workflowContent)
          logger.success(`Generated: ${filename}`)
          generatedCount++
        }
      }

      if (generatedCount === 0) {
        logger.warn('No workflows were generated. Check your configuration in buddy.config.ts')
        logger.info('Set workflows.templates to enable specific templates or add custom workflows.')
        return
      }

      logger.success(`\n🎉 ${generatedCount} GitHub Actions workflow(s) generated!`)
      logger.info(`📁 Location: ${outputDir}`)
      logger.info('\n💡 Next steps:')
      logger.info('  1. Review and customize the workflows for your project')
      logger.info('  2. Ensure GITHUB_TOKEN is available as a secret')
      logger.info('  3. Configure buddy.config.ts with your repository settings')
      logger.info('  4. Enable GitHub Actions in your repository settings')
      logger.info('\n🔗 Learn more: https://docs.github.com/en/actions')
    }
    catch (error) {
      logger.error('Failed to generate workflows:', error)
      process.exit(1)
    }
  })

cli
  .command('info <package>', 'Show detailed package information')
  .option('--verbose, -v', 'Enable verbose logging')
  .option('--json', 'Output in JSON format')
  .example('buddy info react')
  .example('buddy info react --json')
  .example('buddy info typescript@latest')
  .action(async (packageName: string, options: CLIOptions & { json?: boolean }) => {
    const { RegistryClient } = await import('../src/registry/registry-client')
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()

    try {
      const registryClient = new RegistryClient(process.cwd(), logger, undefined)

      const { lookUpPackage, parsePackageSpec } = await import('../src/registry/package-lookup')

      // Output raw JSON from bun info, which only knows npm
      if (options.json && !parsePackageSpec(packageName).isComposer) {
        const { spawn } = await import('node:child_process')
        const child = spawn('bun', ['info', packageName, '--json'], {
          stdio: 'inherit',
        })

        child.on('close', (code) => {
          process.exit(code || 0)
        })
        return
      }

      // Get package metadata and display in a nice format
      const found = await lookUpPackage(registryClient, packageName)

      if (!found) {
        logger.error(`Package "${packageName}" not found or failed to fetch metadata`)
        process.exit(1)
      }

      const { metadata, version, versions } = found
      if (options.json) {
        console.log(JSON.stringify({ ...metadata, version, versions }, null, 2))
        return
      }

      console.log(`📦 ${metadata.name}@${version}`)
      if (version !== metadata.latestVersion)
        console.log(`⭐ Latest: ${metadata.latestVersion}`)

      if (metadata.description) {
        console.log(`📝 ${metadata.description}`)
      }

      if (metadata.homepage) {
        console.log(`🌐 ${metadata.homepage}`)
      }

      if (metadata.repository) {
        console.log(`📁 ${metadata.repository}`)
      }

      if (metadata.license) {
        console.log(`⚖️  License: ${metadata.license}`)
      }

      if (metadata.author) {
        console.log(`👤 Author: ${metadata.author}`)
      }

      if (metadata.keywords && metadata.keywords.length > 0) {
        console.log(`🏷️  Keywords: ${metadata.keywords.join(', ')}`)
      }

      const depCounts = {
        deps: Object.keys(metadata.dependencies || {}).length,
        devDeps: Object.keys(metadata.devDependencies || {}).length,
        peerDeps: Object.keys(metadata.peerDependencies || {}).length,
      }

      console.log(`📊 Dependencies: ${depCounts.deps} | Dev: ${depCounts.devDeps} | Peer: ${depCounts.peerDeps}`)

      if (versions.length > 1) {
        console.log(`📈 ${versions.length} versions available`)

        if (options.verbose)
          console.log(`   Latest versions: ${versions.slice(-5).join(', ')}`)
      }
    }
    catch (error) {
      logger.error('Failed to get package info:', error)
      process.exit(1)
    }
  })

cli
  .command('versions <package>', 'Show all available versions of a package')
  .option('--verbose, -v', 'Enable verbose logging')
  .option('--latest <count>', 'Show only the latest N versions', { default: '10' })
  .option('--prerelease', 'Include prereleases such as betas and canaries')
  .example('buddy versions react')
  .example('buddy versions react --latest 5')
  .action(async (packageName: string, options: CLIOptions & { latest?: string, prerelease?: boolean }) => {
    const { RegistryClient } = await import('../src/registry/registry-client')
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()

    try {
      const registryClient = new RegistryClient(process.cwd(), logger, undefined)
      const { isPrereleaseVersion, lookUpPackage, parsePackageSpec } = await import('../src/registry/package-lookup')
      const found = await lookUpPackage(registryClient, parsePackageSpec(packageName).name)

      if (!found) {
        logger.error(`Package "${packageName}" not found`)
        process.exit(1)
      }

      const { metadata, versions } = found
      const latestCount = Number.parseInt(options.latest || '10', 10)
      if (!Number.isSafeInteger(latestCount) || latestCount < 1) {
        logger.error('❌ Invalid --latest value. Must be a positive integer.')
        process.exit(1)
      }

      console.log(`📦 ${metadata.name} - Available Versions`)
      console.log(`📈 Total: ${versions.length} versions`)
      console.log(`⭐ Latest: ${metadata.latestVersion}`)

      const stable = versions.filter(version => !isPrereleaseVersion(version))
      const listed = options.prerelease || stable.length === 0 ? versions : stable
      if (listed.length > 0) {
        console.log('\n📋 Highest versions:')
        for (const version of listed.slice(-latestCount).reverse())
          console.log(`${version === metadata.latestVersion ? '⭐' : '  '} ${version}`)

        if (listed.length > latestCount)
          console.log(`   ... and ${listed.length - latestCount} lower versions`)
        if (listed.length < versions.length)
          console.log(`   ${versions.length - listed.length} prereleases not shown (--prerelease lists them)`)
      }
    }
    catch (error) {
      logger.error('Failed to get package versions:', error)
      process.exit(1)
    }
  })

cli
  .command('exists <package>', 'Check if a package exists in the registry')
  .option('--verbose, -v', 'Enable verbose logging')
  .example('buddy exists react')
  .example('buddy exists nonexistent-package-xyz')
  .action(async (packageName: string, options: CLIOptions) => {
    const { RegistryClient } = await import('../src/registry/registry-client')
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()

    try {
      const registryClient = new RegistryClient(process.cwd(), logger, undefined)
      const { lookUpPackage, parsePackageSpec } = await import('../src/registry/package-lookup')
      const spec = parsePackageSpec(packageName)
      // Asked first, because it tells a missing package from a silent registry.
      const isKnown = spec.isComposer
        ? await registryClient.composerPackageExists(spec.name)
        : await registryClient.packageExists(spec.name)
      const exists = isKnown && (spec.wanted === undefined || await lookUpPackage(registryClient, packageName) !== null)

      if (exists) {
        console.log(`✅ Package "${packageName}" exists in the registry`)
        process.exit(0)
      }
      else {
        console.log(`❌ Package "${packageName}" does not exist in the registry`)
        process.exit(1)
      }
    }
    catch (error) {
      logger.error('Failed to check package existence:', error)
      process.exit(1)
    }
  })

cli
  .command('latest <package>', 'Get the latest version of a package')
  .option('--verbose, -v', 'Enable verbose logging')
  .example('buddy latest react')
  .example('buddy latest @types/node')
  .example('buddy latest next@canary')
  .example('buddy latest laravel/framework')
  .action(async (packageName: string, options: CLIOptions) => {
    const { RegistryClient } = await import('../src/registry/registry-client')
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()

    try {
      const registryClient = new RegistryClient(process.cwd(), logger, undefined)
      const { lookUpPackage } = await import('../src/registry/package-lookup')
      const found = await lookUpPackage(registryClient, packageName)

      if (found) {
        console.log(`📦 ${found.spec.name}@${found.version}`)
      }
      else {
        logger.error(`Package "${packageName}" not found`)
        process.exit(1)
      }
    }
    catch (error) {
      logger.error('Failed to get latest version:', error)
      process.exit(1)
    }
  })

cli
  .command('deps <package>', 'Show dependencies of a package')
  .option('--verbose, -v', 'Enable verbose logging')
  .option('--dev', 'Show dev dependencies')
  .option('--peer', 'Show peer dependencies')
  .option('--all', 'Show all dependency types')
  .example('buddy deps react')
  .example('buddy deps react --dev')
  .example('buddy deps react --all')
  .action(async (packageName: string, options: CLIOptions & { dev?: boolean, peer?: boolean, all?: boolean }) => {
    const { RegistryClient } = await import('../src/registry/registry-client')
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()

    try {
      const registryClient = new RegistryClient(process.cwd(), logger, undefined)
      const { lookUpPackage } = await import('../src/registry/package-lookup')
      const found = await lookUpPackage(registryClient, packageName)

      if (!found) {
        logger.error(`Package "${packageName}" not found`)
        process.exit(1)
      }

      const { metadata, version } = found
      console.log(`📦 ${metadata.name}@${version} - Dependencies`)

      const showProd = !options.dev && !options.peer
      const showDev = options.dev || options.all
      const showPeer = options.peer || options.all

      if (showProd || options.all) {
        const deps = metadata.dependencies || {}
        const depCount = Object.keys(deps).length

        console.log(`\n📋 Production Dependencies (${depCount}):`)
        if (depCount > 0) {
          Object.entries(deps).forEach(([name, version]) => {
            console.log(`  ${name}: ${version}`)
          })
        }
        else {
          console.log('  No production dependencies')
        }
      }

      if (showDev) {
        const devDeps = metadata.devDependencies || {}
        const devDepCount = Object.keys(devDeps).length

        console.log(`\n🛠️  Dev Dependencies (${devDepCount}):`)
        if (devDepCount > 0) {
          Object.entries(devDeps).forEach(([name, version]) => {
            console.log(`  ${name}: ${version}`)
          })
        }
        else {
          console.log('  No dev dependencies')
        }
      }

      if (showPeer) {
        const peerDeps = metadata.peerDependencies || {}
        const peerDepCount = Object.keys(peerDeps).length

        console.log(`\n🤝 Peer Dependencies (${peerDepCount}):`)
        if (peerDepCount > 0) {
          Object.entries(peerDeps).forEach(([name, version]) => {
            console.log(`  ${name}: ${version}`)
          })
        }
        else {
          console.log('  No peer dependencies')
        }
      }
    }
    catch (error) {
      logger.error('Failed to get package dependencies:', error)
      process.exit(1)
    }
  })

cli
  .command('compare <package> <version1> <version2>', 'Compare two versions of a package')
  .option('--verbose, -v', 'Enable verbose logging')
  .example('buddy compare react 17.0.0 18.0.0')
  .example('buddy compare typescript 4.9.0 5.0.0')
  .action(async (packageName: string, version1: string, version2: string, options: CLIOptions) => {
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()

    try {
      console.log(`📊 Comparing ${packageName}: ${version1} vs ${version2}`)

      // Get package metadata to validate versions exist
      const { RegistryClient } = await import('../src/registry/registry-client')
      const { compareVersions, lookUpPackage, parsePackageSpec, resolveVersion } = await import('../src/registry/package-lookup')
      const registryClient = new RegistryClient(process.cwd(), logger, undefined)
      const found = await lookUpPackage(registryClient, parsePackageSpec(packageName).name)

      if (!found) {
        logger.error(`Package "${packageName}" not found`)
        process.exit(1)
      }

      const [from, to] = [version1, version2].map((wanted) => {
        const version = resolveVersion(found.metadata, wanted)
        if (version === null)
          console.log(`⚠️  Version ${wanted} not found in available versions`)
        return version ?? wanted
      }) as [string, string]
      const { direction, updateType, between } = compareVersions(from, to, found.versions)

      console.log(`\n🔍 Version Analysis:`)
      console.log(`   From: ${from}`)
      console.log(`   To:   ${to}`)
      if (direction === 'same') {
        console.log('   Both are the same version')
      }
      else {
        console.log(`   Type: ${updateType} ${direction === 'newer' ? 'update' : 'downgrade'}`)
        console.log(`   Gap:  ${between} stable versions between them`)
        console.log(`   ${direction === 'newer' ? '📈' : '📉'} ${to} is ${direction} than ${from}`)
      }

      console.log(`\n💡 Use 'buddy versions ${packageName}' to see all available versions`)
      console.log(`💡 Use 'buddy info ${packageName}' for detailed package information`)
    }
    catch (error) {
      logger.error('Failed to compare versions:', error)
      process.exit(1)
    }
  })

cli
  .command('search <query>', 'Search for packages in the registry')
  .option('--verbose, -v', 'Enable verbose logging')
  .option('--limit <count>', 'Limit number of results', { default: '10' })
  .example('buddy search react')
  .example('buddy search "test framework" --limit 5')
  .action(async (query: string, options: CLIOptions & { limit?: string }) => {
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()

    try {
      const limit = Number.parseInt(options.limit || '10', 10)
      if (!Number.isSafeInteger(limit) || limit < 1) {
        logger.error('❌ Invalid --limit value. Must be a positive integer.')
        process.exit(1)
      }

      console.log(`🔍 Searching for: "${query}"`)
      console.log(`📊 Showing top ${limit} results\n`)

      const npmPath = Bun.which('npm')
      if (!npmPath) {
        // npm not available, use registry API search
        console.log('📡 Using npm registry API search...')
        const { RegistryClient } = await import('../src/registry/registry-client')
        const registryClient = new RegistryClient(process.cwd(), logger, undefined)
        const results = await registryClient.searchPackages(query, limit)

        if (results.length === 0) {
          console.log(`❌ No packages found for "${query}"`)
          console.log('💡 Try different search terms or browse https://www.npmjs.com')
          return
        }

        results.forEach((pkg, index) => {
          console.log(`${index + 1}. 📦 ${pkg.name}@${pkg.version}`)
          if (pkg.description)
            console.log(`   📝 ${pkg.description}`)
          if (pkg.keywords && pkg.keywords.length > 0)
            console.log(`   🏷️  ${pkg.keywords.slice(0, 3).join(', ')}${pkg.keywords.length > 3 ? '...' : ''}`)
          console.log()
        })

        console.log(`✨ Use 'buddy info <package>' for detailed information`)
        return
      }

      // npm is available; pass `--` so queries starting with `-` cannot inject flags.
      const proc = Bun.spawn([npmPath, 'search', '--json', `--searchlimit=${limit}`, '--', query], {
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [output, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])

      if (stderr && options.verbose)
        logger.warn('npm search stderr:', stderr)

      if (code !== 0) {
        console.log('❌ Search failed')
        console.log(`💡 Try searching at https://www.npmjs.com/search?q=${encodeURIComponent(query)}`)
        process.exit(1)
      }

      const results = JSON.parse(output)
      const limitedResults = Array.isArray(results) ? results.slice(0, limit) : []

      if (limitedResults.length === 0) {
        console.log(`❌ No packages found for "${query}"`)
        console.log('💡 Try different search terms or browse https://www.npmjs.com')
        return
      }

      limitedResults.forEach((pkg: any, index: number) => {
        console.log(`${index + 1}. 📦 ${pkg.name}@${pkg.version}`)
        if (pkg.description)
          console.log(`   📝 ${pkg.description}`)
        if (pkg.keywords && pkg.keywords.length > 0)
          console.log(`   🏷️  ${pkg.keywords.slice(0, 3).join(', ')}${pkg.keywords.length > 3 ? '...' : ''}`)
        console.log()
      })

      console.log(`✨ Use 'buddy info <package>' for detailed information`)
    }
    catch (error) {
      logger.error('Failed to search packages:', error)
      console.log(`💡 Try searching at https://www.npmjs.com/search?q=${encodeURIComponent(query)}`)
      process.exit(1)
    }
  })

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

cli
  .command('open-settings', 'Open GitHub repository and organization settings pages')
  .option('--type <scope>', 'Which settings to open: repo, org or both', { default: 'both' })
  .option('--verbose, -v', 'Enable verbose logging')
  .example('buddy open-settings')
  .action(async (options: CLIOptions) => {
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()

    // Validated before any work or output, so a typo fails immediately
    // rather than after the repository lookup has already printed.
    const scope = String(options?.type ?? 'both').toLowerCase()
    if (!['repo', 'org', 'both'].includes(scope)) {
      logger.error(`Unknown --type ${scope}. Expected repo, org or both.`)
      process.exit(1)
    }
    const config = await resolveConfig(options.config)

    try {
      // Try to get repository info from config
      let owner = config.repository?.owner
      let name = config.repository?.name

      // If not in config, try to detect from git remote without invoking a shell
      if (!owner || !name) {
        try {
          const gitProc = Bun.spawn(['git', 'remote', 'get-url', 'origin'], { stdout: 'pipe', stderr: 'ignore' })
          const [stdout, exitCode] = await Promise.all([new Response(gitProc.stdout).text(), gitProc.exited])
          if (exitCode === 0) {
            const remoteUrl = stdout.trim()
            // Parse GitHub URL (supports HTTPS, SSH, and dotted repo names)
            const match = remoteUrl.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i)
            if (match) {
              owner = match[1]
              name = match[2]
              logger.info(`📡 Detected repository: ${owner}/${name}`)
            }
          }
        }
        catch {
          // Ignore git errors
        }
      }

      const validSegment = /^[\w.-]+$/
      if (
        !owner
        || !name
        || !validSegment.test(owner)
        || !validSegment.test(name)
        || owner === '.'
        || owner === '..'
        || name === '.'
        || name === '..'
      ) {
        logger.warn('⚠️  Could not determine repository information.')
        logger.info('💡 Please configure repository settings in buddy.config.ts or run from a Git repository.')
        logger.info('\nFor manual setup, visit:')
        logger.info('🔗 Repository settings: https://github.com/YOUR_ORG/YOUR_REPO/settings/actions')
        logger.info('🔗 Organization settings: https://github.com/organizations/YOUR_ORG/settings/actions')
        return
      }

      // Open repository settings page (using configured GHES server URL when applicable)
      const serverUrl = getGitHubServerUrl(config)
      const repoUrl = `${serverUrl}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/settings/actions`
      const orgUrl = `${serverUrl}/organizations/${encodeURIComponent(owner)}/settings/actions`

      logger.info('🔧 Opening GitHub Actions settings pages...')
      logger.info(`📦 Repository: ${owner}/${name}`)

      // Open URL safely via argument array (no shell interpolation)
      const openUrl = async (url: string, description: string) => {
        try {
          const args = process.platform === 'darwin'
            ? ['open', url]
            : process.platform === 'win32'
              ? ['cmd', '/c', 'start', '', url]
              : ['xdg-open', url]
          const proc = Bun.spawn(args, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
          const exitCode = await proc.exited
          if (exitCode !== 0)
            throw new Error(`opener exited with ${exitCode}`)
          logger.success(`✅ Opened ${description}: ${url}`)
        }
        catch {
          logger.warn(`⚠️  Could not auto-open ${description}. Please visit manually:`)
          logger.info(`🔗 ${url}`)
        }
      }

      if (scope !== 'org')
        await openUrl(repoUrl, 'repository settings')

      // Organisation settings 404 on a personal account, so they are opened
      // only when asked for, or as the tail of the default `both`.
      if (scope !== 'repo') {
        if (scope === 'both')
          await new Promise(resolve => setTimeout(resolve, 1000))
        logger.info('\n🏢 Attempting to open organization settings...')
        await openUrl(orgUrl, 'organization settings')
      }

      logger.info('\n📋 Required Settings:')
      logger.info('  1. Under "Workflow permissions":')
      logger.info('     ✅ Select "Read and write permissions"')
      logger.info('     ✅ Check "Allow GitHub Actions to create and approve pull requests"')
      logger.info('  2. Click "Save"')
      logger.info('\n💡 Note: Organization settings may override repository settings.')
    }
    catch (error) {
      logger.error('Failed to open settings:', error)
      logger.info('\n📋 Manual Setup:')
      logger.info('🔗 Repository: https://github.com/YOUR_ORG/YOUR_REPO/settings/actions')
      logger.info('🔗 Organization: https://github.com/organizations/YOUR_ORG/settings/actions')
      process.exit(1)
    }
  })

cli
  .command('audit [path]', '🔒 Audit direct and transitive dependencies for known security vulnerabilities (Dependabot parity+)')
  .alias('advisories')
  .option('-f, --format <format>', 'Output format (pretty | markdown | json | sarif | github). Default: pretty')
  .option('--severity <level>', 'Minimum severity to report (low | moderate | high | critical). Default: low')
  .option('--fail-on <level>', 'Exit with code 1 when advisories at or above this severity exist (low | moderate | high | critical | none). Default: moderate')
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
  }) => {
    const { resolve } = await import('node:path')
    const { appendFileSync, writeFileSync } = await import('node:fs')
    const {
      applyTransitiveSecurityOverrides,
      auditRepositoryVulnerabilities,
      exceedsSeverityThreshold,
    } = await import('../src/services/vulnerability-audit')
    const {
      formatAuditGitHubAnnotations,
      formatAuditJson,
      formatAuditMarkdown,
      formatAuditPretty,
      formatAuditSarif,
    } = await import('../src/utils/security-format')

    const validSeverities = ['low', 'moderate', 'high', 'critical'] as const
    type AuditSeverityArg = typeof validSeverities[number]
    const isSeverity = (val: string): val is AuditSeverityArg => (validSeverities as readonly string[]).includes(val)

    const rawSeverity = (options.severity ?? 'low').toLowerCase()
    if (!isSeverity(rawSeverity)) {
      process.stderr.write(`Unknown --severity ${options.severity}. Use low | moderate | high | critical.\n`)
      process.exit(2)
      return
    }

    const rawFailOn = (options.failOn ?? 'moderate').toLowerCase()
    if (rawFailOn !== 'none' && !isSeverity(rawFailOn)) {
      process.stderr.write(`Unknown --fail-on ${options.failOn}. Use low | moderate | high | critical | none.\n`)
      process.exit(2)
      return
    }
    const failOn: AuditSeverityArg | 'none' = rawFailOn

    const rootDir = resolve(path ?? process.cwd())
    const logger = new Logger(options.verbose ?? false)

    // Manifests cover what no lockfile does: workflow actions, and projects
    // that do not commit one.
    const { PackageScanner } = await import('../src/scanner/package-scanner')
    const config = await resolveConfig()
    // The report owns stdout, so scan progress would corrupt json and sarif.
    const scanLogger = options.verbose ? logger : Logger.silent()
    const packageFiles = await new PackageScanner(rootDir, scanLogger, config.packages?.ignorePaths).scanProject()

    const report = await auditRepositoryVulnerabilities({
      rootDir,
      packageFiles,
      minimumSeverity: rawSeverity,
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
        process.stderr.write(`Applied ${applied.length} transitive security override(s) in package.json:\n`)
        for (const item of applied)
          process.stderr.write(`  - ${item.packageName}: ${item.previousVersion} -> ${item.overrideRange}\n`)
        process.stderr.write('Run your package manager install (e.g. bun install) to update the lockfile.\n\n')
      }
      else {
        process.stderr.write('No transitive npm override to apply.\n\n')
      }
    }

    const format = (options.format ?? 'pretty').toLowerCase()
    let formatted: string
    switch (format) {
      case 'pretty':
        formatted = formatAuditPretty(report)
        break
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
        process.stderr.write(`Unknown --format ${options.format}. Use pretty | markdown | json | sarif | github.\n`)
        process.exit(2)
        return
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
  .option('-f, --format <format>', 'Reporter (pretty | json | github). Defaults to github on a runner, pretty otherwise.')
  .option('--ignore <ids>', 'Comma-separated rule ids to skip (e.g. missing-timeout,unpinned-action)')
  .option('--no-color', 'Disable ANSI colours in pretty output')
  .action(async (path: string | undefined, options: { format?: string, ignore?: string, color?: boolean }) => {
    const { audit } = await import('../src/security/engine')
    const { formatPretty } = await import('../src/security/reporters/pretty')
    const { formatJson } = await import('../src/security/reporters/json')
    const { formatGitHub } = await import('../src/security/reporters/github')

    const ignore = options.ignore?.split(',').filter(Boolean) ?? []
    const result = await audit(path ?? '.', { ignore })

    const format = options.format ?? (process.env.GITHUB_ACTIONS === 'true' ? 'github' : 'pretty')
    let output: string
    switch (format) {
      case 'json':
        output = formatJson(result)
        break
      case 'github':
        output = formatGitHub(result)
        break
      case 'pretty':
        output = formatPretty(result, { color: options.color !== false })
        break
      default:
        process.stderr.write(`Unknown --format ${format}. Use pretty | json | github.\n`)
        process.exit(2)
        return
    }
    if (output)
      process.stdout.write(`${output}\n`)
    process.exit(result.failed ? 1 : 0)
  })

cli
  .command('touch <pr-number>', 'Run a finishing touch ticked on a pull request, as a stacked PR')
  .option('--name <touch>', 'Run a specific touch rather than reading the checkboxes')
  .option('--offer', 'Post the checkboxes on the pull request rather than running one')
  .option('--test-command <command>', 'Command that verifies the change')
  .option('--dry-run', 'Report what would run without acting')
  .option('--verbose, -v', 'Enable verbose logging')
  .example('buddy touch 42')
  .example('buddy touch 42 --offer')
  .example('buddy touch 42 --name unit-tests')
  .action(async (prNumber: string, options: CLIOptions & {
    name?: string
    offer?: boolean
    testCommand?: string
    dryRun?: boolean
  }) => {
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()
    const config = await resolveConfig(options.config)

    try {
      const number = Number.parseInt(prNumber, 10)
      if (!Number.isSafeInteger(number) || number < 1) {
        logger.error('❌ Invalid PR number')
        process.exit(1)
      }
      const provider = await providerFor(config, 'finishing touches', logger)

      const prs = await provider.getPullRequests('open')
      const pullRequest = prs.find(candidate => candidate.number === number)
      if (!pullRequest) {
        logger.error(`❌ Pull request #${number} is not open`)
        process.exit(1)
      }

      const { clearTouchSelections, FINISHING_TOUCHES, getFinishingTouch, hasTouchOffer, parseTouchSelections, withTouchOffer }
        = await import('../src/agent/tasks')

      // Posting the offer is what makes the checkboxes exist. `renderTouchOffer`
      // had no production caller, so `buddy touch` read ticks from a body that
      // nothing ever wrote them into — the documented "tick a box" flow could
      // not start.
      if (options.offer) {
        if (hasTouchOffer(pullRequest.body)) {
          logger.info(`ℹ️ PR #${pullRequest.number} already carries the finishing-touch offer`)
          return
        }

        const body = withTouchOffer(pullRequest.body)

        if (options.dryRun) {
          logger.info(`🔍 [DRY RUN] Would offer finishing touches on PR #${pullRequest.number}`)
          return
        }

        try {
          await provider.updatePullRequest(pullRequest.number, { body })
        }
        catch (error) {
          if (!await isRefusedToFork(error))
            throw error
          logger.warn('⚠️ GitHub does not let a run for a fork edit the pull request, so no finishing touches are offered')
          return
        }
        logger.success(`✅ Offered finishing touches on PR #${pullRequest.number}`)
        return
      }

      // The checkboxes are the request. A touch named on the command line is
      // the manual path, for a maintainer who did not want to tick a box.
      const { newlyTicked } = await import('../src/commands')
      const payloadPath = process.env.GITHUB_EVENT_PATH
      const event = payloadPath
        ? await Bun.file(payloadPath).json().catch(() => undefined) as Record<string, any> | undefined
        : undefined
      const isAboutThis = event?.pull_request?.number === number
      const selected = options.name
        ? [options.name]
        : (isAboutThis ? newlyTicked(event, 'pull_request', parseTouchSelections) : null) ?? parseTouchSelections(pullRequest.body)

      if (selected.length === 0) {
        logger.info('ℹ️ No finishing touches are ticked on this pull request')
        return
      }

      const { createAiClient } = await import('../src/ai')
      const ai = createAiClient(config, logger)
      if (!ai) {
        logger.error('❌ Finishing touches need an API key. See https://buddy.sh/ai/providers')
        process.exit(1)
      }

      if (options.dryRun) {
        logger.info(`🔍 [DRY RUN] Would run: ${selected.join(', ')}`)
        return
      }

      const clearBoxes = async (): Promise<void> => {
        // Read again, so that an edit made in the meantime is not lost.
        const freshPr = (await provider.getPullRequests('open').catch(() => []))
          .find(candidate => candidate.number === number) ?? pullRequest
        const cleared = clearTouchSelections(freshPr.body)
        if (cleared !== freshPr.body)
          await provider.updatePullRequest(number, { body: cleared })
      }

      // In CI, verify the triggering actor has write access before running write/shell agents.
      if (process.env.CI || process.env.GITHUB_ACTIONS) {
        const actorLogin = String(process.env.GITHUB_ACTOR ?? '')
        const actorIsBot = actorLogin.endsWith('[bot]')
        const canWrite = !actorIsBot
          && Boolean(actorLogin)
          && supports(provider, 'permissionLookup', 'hasWriteAccess')
          && await provider.hasWriteAccess(actorLogin)
        if (!canWrite) {
          logger.warn(`🚫 Refusing finishing touch from @${actorLogin || 'unknown'} without repository write access`)
          await clearBoxes()
          return
        }
      }

      const { runStackedTouch } = await import('../src/agent/stacked')
      const testCommandArgs = options.testCommand?.trim().split(/\s+/).filter(Boolean)

      for (const [index, name] of selected.entries()) {
        if (!FINISHING_TOUCHES[name]) {
          logger.warn(`⚠️ Unknown finishing touch '${name}', skipping`)
          continue
        }

        const result = await runStackedTouch({
          provider,
          pullRequest,
          touch: getFinishingTouch(name),
          ai,
          workspace: process.cwd(),
          hasNext: index < selected.length - 1,
          ...(testCommandArgs?.length ? { testCommand: testCommandArgs } : {}),
          ...(config.ai?.allowUnisolatedCommands ? { allowUnisolatedCommands: true } : {}),
          logger,
        })

        const { neutralizeMarkers } = await import('../src/review/marker')
        await provider.createComment(number, neutralizeMarkers(result.comment))
        logger.success(`✅ ${name}: ${result.mode}`)
      }

      await clearBoxes()
    }
    catch (error) {
      logger.error('Finishing touch failed:', error)
      process.exit(1)
    }
  })

cli
  .command('handle-issue', 'Post Buddy quick-links on a new issue, or run a ticked action')
  .option('--payload <path>', 'Path to the event payload (default: GITHUB_EVENT_PATH)')
  .option('--issue <number>', 'Act on an issue directly rather than reading an event')
  .option('--dry-run', 'Report what would happen without acting')
  .option('--verbose, -v', 'Enable verbose logging')
  .example('buddy handle-issue')
  .action(async (options: CLIOptions & {
    payload?: string
    issue?: string
    dryRun?: boolean
  }) => {
    const logger = options.verbose ? Logger.verbose() : Logger.quiet()
    const config = await resolveConfig(options.config)

    if (config.issues?.quickLinks !== true) {
      logger.info('ℹ️ Issue quick-links are off (set issues.quickLinks to enable)')
      return
    }

    try {
      let issueNumber = options.issue ? Number.parseInt(options.issue, 10) : Number.NaN
      let event: Record<string, any> | undefined

      const payloadPath = options.payload || process.env.GITHUB_EVENT_PATH
      if (payloadPath) {
        try {
          event = await Bun.file(payloadPath).json() as Record<string, any>
        }
        catch {
          if (Number.isNaN(issueNumber))
            throw new Error(`Could not read event payload: ${payloadPath}`)
        }
      }

      if (Number.isNaN(issueNumber)) {
        if (!event) {
          logger.error('❌ No event payload. Pass --issue or --payload, or run inside CI.')
          process.exit(1)
        }

        issueNumber = Number(event?.issue?.number)

        if (Number.isNaN(issueNumber)) {
          logger.info('ℹ️ Event carries no issue; nothing to do')
          return
        }
      }

      const provider = await providerFor(config, 'issue quick-links', logger)
      const commentOnIssue = (num: number, body: string): Promise<void> =>
        provider.createIssueComment
          ? provider.createIssueComment(num, body)
          : provider.createComment(num, body)
      const issues = await provider.getIssues('open')
      const issue = issues.find(candidate => candidate.number === issueNumber)

      if (!issue) {
        logger.info(`ℹ️ Issue #${issueNumber} is not open`)
        return
      }

      const {
        clearQuickSelection,
        parseQuickSelection,
        QUICK_LINKS_MARKER,
        renderQuickLinks,
      } = await import('../src/issues')

      const { newlyTicked } = await import('../src/commands')
      const isAboutThis = event?.issue?.number === issueNumber
      const actions = (isAboutThis ? newlyTicked(event, 'issue', body => parseQuickSelection(body).actions) : null)
        ?? parseQuickSelection(issue.body).actions
      // What was asked for is the issue as it read then.
      const requested = isAboutThis
        ? { ...issue, title: event?.issue?.title ?? issue.title, body: event?.issue?.body ?? issue.body }
        : issue

      // A ticked box is a request; an issue without quick-links yet gets the offer.
      if (actions.length > 0) {
        logger.info(`🤖 Requested: ${actions.join(', ')}`)

        if (options.dryRun)
          return

        // Guard against untrusted contributors ticking quick-link boxes in a
        // public repository to invoke write/shell agent modes. Whenever an
        // event payload or CI actor is present, require verified write access.
        const actorLogin = String(event?.sender?.login ?? process.env.GITHUB_ACTOR ?? '')
        const actorIsBot = event?.sender?.type === 'Bot' || actorLogin.endsWith('[bot]')
        if (event || process.env.CI || process.env.GITHUB_ACTIONS) {
          const canWrite = !actorIsBot
            && Boolean(actorLogin)
            && supports(provider, 'permissionLookup', 'hasWriteAccess')
            && await provider.hasWriteAccess(actorLogin)

          if (!canWrite) {
            logger.warn(`🚫 Refusing quick-link action(s) from @${actorLogin || 'unknown'} without repository write access`)
            await provider.updateIssue(issueNumber, { body: clearQuickSelection(issue.body) })
            return
          }
        }

        const { createAiClient } = await import('../src/ai')
        const ai = createAiClient(config, logger)

        if (!ai) {
          await commentOnIssue(issueNumber, 'Buddy needs an AI provider configured to act on this. See https://buddy.sh/ai/providers')
          return
        }

        // Cleared first, so a long-running action cannot be triggered twice by
        // a second poll arriving before the first finishes.
        await provider.updateIssue(issueNumber, { body: clearQuickSelection(issue.body) })

        for (const action of actions) {
          if (action === 'plan') {
            const { runPlan } = await import('../src/agent')
            const plan = await runPlan({ config, provider, number: issueNumber, isPullRequest: false, logger })

            await commentOnIssue(issueNumber, plan)
            logger.success('✅ Ran plan')
            continue
          }

          const { runBuild } = await import('../src/agent')
          const { comment } = await runBuild({
            provider,
            issue: requested,
            ai,
            workspace: process.cwd(),
            baseBranch: await baseBranchOf(config),
            ...(config.ai?.allowUnisolatedCommands ? { allowUnisolatedCommands: true } : {}),
            logger,
          })
          await commentOnIssue(issueNumber, comment)
          logger.success(`✅ Ran ${action}`)
        }

        return
      }

      if (issue.body.includes(QUICK_LINKS_MARKER)) {
        logger.debug('Quick-links already posted on this issue')
        return
      }

      // Dependency context is added only when the issue names a package this
      // repository actually depends on.
      const packages = config.issues?.dependencyContext
        ? await collectPackageContext(config, logger)
        : []

      const block = renderQuickLinks({ title: issue.title, body: issue.body, packages })

      if (options.dryRun) {
        logger.info(block)
        return
      }

      // Append quick-links onto the issue body so `QUICK_LINKS_MARKER` dedup,
      // `parseQuickSelection(issue.body)`, and `clearQuickSelection(issue.body)`
      // all operate on the same canonical store.
      const updatedBody = issue.body.trimEnd()
        ? `${issue.body.trimEnd()}\n\n${block}`
        : block
      await provider.updateIssue(issueNumber, { body: updatedBody })
      logger.success(`✅ Added quick-links on #${issueNumber}`)
    }
    catch (error) {
      logger.error('handle-issue failed:', error)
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
      const { evaluateGates, findLinkedIssues, runAiGates, gateIcon, summarizeGates } = await import('../src/gates')
      const { parseManifest } = await import('../src/pr/pr-manifest')

      const prs = await provider.getPullRequests('open')
      const pr = prs.find(candidate => candidate.number === number)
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
      const linkedNumbers = findLinkedIssues(pr.body ?? '')
      const allIssues = linkedNumbers.length > 0 ? await provider.getIssues('all') : []
      const linkedIssues = linkedNumbers
        .map(issueNumber => allIssues.find(issue => issue.number === issueNumber))
        .filter((issue): issue is NonNullable<typeof issue> => Boolean(issue))
        .map(issue => ({ number: issue.number, title: issue.title, body: issue.body }))

      const { createAiClient } = await import('../src/ai')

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

      const { runPostMerge } = await import('../src/gates')
      const outcome = await runPostMerge(provider, pr, config.gates?.postMerge ?? {}, {
        baseBranch: config.repository?.baseBranch ?? pr.base,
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
      process.exit(1)
    }
  })

cli
  .command('report', 'Generate a dependency-health and activity report')
  .option('--period <window>', 'Reporting window: 7d|30d|90d')
  .option('--format <name>', 'Output format: markdown|json', { default: 'markdown' })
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
    const quiet = options.format === 'json'
    const logger = options.verbose ? Logger.verbose() : quiet ? Logger.silent() : Logger.quiet()
    const config = await resolveConfig(options.config)

    try {
      const {
        computeDeltas,
        computeMetrics,
        findPrevious,
        loadHistory,
        recordHistory,
        REPORT_MARKER,
        REPORT_PERIODS,
        renderReport,
        withNarrative,
      } = await import('../src/reports')

      // The flag wins, then config, then the default. `reports.period` was
      // documented, defaulted and never consulted — only the flag was.
      const period = (options.period ?? config.reports?.period ?? '30d') as '7d' | '30d' | '90d'
      if (!REPORT_PERIODS.includes(period)) {
        logger.error(`❌ Unknown period '${period}'. Expected one of ${REPORT_PERIODS.join(', ')}.`)
        process.exit(1)
      }

      const provider = await providerFor(config, 'reporting', logger)
      const buddy = new Buddy(config, process.cwd())

      const { PackageScanner } = await import('../src/scanner/package-scanner')
      const scanner = new PackageScanner(process.cwd(), logger, config.packages?.ignorePaths)

      const [scan, pullRequests, packageFiles] = await Promise.all([
        buddy.scanForUpdates(),
        provider.getPullRequests('all'),
        scanner.scanProject(),
      ])

      // Every declared dependency, not only the outdated ones — a health
      // percentage against the outdated set alone would always be 100%.
      const { ecosystemOf } = await import('../src/rules/engine')
      const byEcosystem: Record<string, number> = {}
      for (const file of packageFiles) {
        for (const dependency of file.dependencies) {
          const ecosystem = ecosystemOf({
            name: dependency.name,
            currentVersion: dependency.currentVersion,
            newVersion: dependency.currentVersion,
            updateType: 'patch',
            dependencyType: dependency.type,
            file: file.path,
          })
          byEcosystem[ecosystem] = (byEcosystem[ecosystem] ?? 0) + 1
        }
      }

      const { DeprecatedDependenciesChecker } = await import('../src/services/deprecated-dependencies-checker')
      const deprecated = await new DeprecatedDependenciesChecker(logger, config)
        .checkDeprecatedDependencies(packageFiles)
        .catch(() => [])

      const metrics = computeMetrics({
        period,
        now: new Date(),
        pullRequests,
        updates: scan.updates,
        dependenciesByEcosystem: byEcosystem,
        deprecated: deprecated.length,
      })

      const baseRef = await baseBranchOf(config)
      const history = await loadHistory(provider, baseRef, logger)
      const deltas = computeDeltas(metrics, findPrevious(history, period))

      if (options.format === 'json') {
        process.stdout.write(`${JSON.stringify({ metrics, deltas }, null, 2)}\n`)
        return
      }

      const { createAiClient } = await import('../src/ai')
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
      const { shouldPublishReport } = await import('../src/reports')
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
    const config = await resolveConfig(options.config).catch((error) => {
      configLoadError = formatError(error)
      logger.warn(`⚠️ Could not load configuration: ${configLoadError}`)
      return {} as BuddyConfig
    })

    const { diagnose, renderDoctorReport } = await import('../src/doctor')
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
      const { readDiscordAlerts } = await import('../src/alerts/discord')
      const { parseHqSources } = await import('../src/alerts/hq')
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

cli
  .command('run', 'Run a prompt headlessly, with optional schema-validated output')
  .option('--prompt <text>', 'The prompt to run')
  .option('--prompt-file <path>', 'Read the prompt from a file')
  .option('--output-schema <json>', 'JSON Schema the output must satisfy')
  .option('--output-schema-file <path>', 'Read the schema from a file')
  .option('--model <name>', 'Model override')
  .option('--retries <n>', 'Schema retries before failing', { default: '2' })
  .option('--verbose, -v', 'Enable verbose logging')
  .example('buddy run --prompt "Summarize this week\'s dependency updates"')
  .example('buddy run --prompt-file p.txt --output-schema \'{"type":"object"}\'')
  .action(async (options: CLIOptions & {
    prompt?: string
    promptFile?: string
    outputSchema?: string
    outputSchemaFile?: string
    model?: string
    retries?: string
  }) => {
    // stdout carries the result, which a pipeline step parses; diagnostics go
    // to stderr via the logger so they cannot corrupt it.
    const logger = options.verbose ? Logger.verbose(true) : Logger.silent()
    const config = await resolveConfig(options.config)

    try {
      const prompt = options.promptFile
        ? await Bun.file(options.promptFile).text()
        : options.prompt

      if (!prompt?.trim()) {
        process.stderr.write('❌ Provide --prompt or --prompt-file\n')
        process.exit(1)
      }

      const schemaText = options.outputSchemaFile
        ? await Bun.file(options.outputSchemaFile).text()
        : options.outputSchema

      let schema: Record<string, unknown> | undefined
      if (schemaText) {
        try {
          const parsedSchema = JSON.parse(schemaText)
          if (typeof parsedSchema !== 'object' || parsedSchema === null || Array.isArray(parsedSchema)) {
            process.stderr.write('❌ --output-schema must be a JSON object\n')
            process.exit(1)
          }
          schema = parsedSchema as Record<string, unknown>
        }
        catch (error) {
          process.stderr.write(`❌ --output-schema is not valid JSON: ${formatError(error)}\n`)
          process.exit(1)
        }
      }

      const { createAiClient } = await import('../src/ai')
      const ai = createAiClient(
        options.model ? { ...config, ai: { ...config.ai, model: options.model } } : config,
        logger,
      )

      if (!ai) {
        process.stderr.write('❌ No AI provider configured. See https://buddy.sh/ai/providers\n')
        process.exit(1)
      }

      const { publishOutput, runHeadless } = await import('../src/headless/run')

      const outcome = await runHeadless({
        prompt,
        ai,
        ...(schema ? { schema } : {}),
        maxRetries: Number.parseInt(options.retries ?? '2', 10),
        logger,
      })

      if (!outcome.valid) {
        // The contract a pipeline depends on: a nonconforming output fails the
        // step rather than emitting something shaped differently than promised.
        process.stderr.write(`❌ Output did not satisfy the schema after ${outcome.attempts} attempt(s):\n${outcome.error}\n`)
        process.exit(1)
      }

      const wrote = await publishOutput(outcome.result, process.env.GITHUB_OUTPUT)

      const serialized = typeof outcome.result === 'string'
        ? outcome.result
        : JSON.stringify(outcome.result, null, 2)

      process.stdout.write(`${serialized}\n`)

      if (wrote)
        logger.info('📤 Wrote `result` to $GITHUB_OUTPUT')
    }
    catch (error) {
      process.stderr.write(`❌ ${formatError(error)}\n`)
      process.exit(1)
    }
  })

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

// Exported for the in-process wiring tests: importing this module must not
// parse argv or run a command — only direct execution does.
export { cli }

if (import.meta.main) {
  const args = stacksArgs(process.argv.slice(2))
  if (args)
    runStacks(args)
  cli.parse()
}
