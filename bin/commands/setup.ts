import type { CLI } from '@stacksjs/clapp'
import type { CLIOptions } from './shared'
import type { MigrationResult, RepositoryInfo } from '../../src/setup'
import type { BuddyConfig } from '../../src/types'
import process from 'node:process'
import { confirm, select } from '@stacksjs/clapp'
import { findConfigFile } from '../../src/config'
import { supports } from '../../src/git/provider'
import { detectDefaultBranch } from '../../src/utils/base-branch'
import { getGitHubServerUrl } from '../../src/utils/endpoints'
import { Logger } from '../../src/utils/logger'
import { resolveConfig } from './shared'

/** What `--token-setup` stands for. */
const TOKEN_SETUPS = {
  'existing-secret': { hasCustomToken: true, needsGuide: false },
  'new-pat': { hasCustomToken: true, needsGuide: true },
  'default-token': { hasCustomToken: false, needsGuide: false },
}

/** Commands that set Buddy up in a repository. */
export function registerSetupCommands(cli: CLI): void {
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
      const { Buddy } = await import('../../src/buddy')
      const {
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
        getWorkflowPreset,
        guideRepositorySettings,
        guideTokenCreation,
        installedPreset,
        PluginManager,
        PROVIDERS,
        runPreflightChecks,
        setupCustomWorkflow,
        showFinalInstructions,
        toMigratedConfig,
        updateProgress,
        validatePipelineFile,
        validateRepositoryAccess,
        WORKFLOW_PRESETS,
      } = await import('../../src/setup')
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
        const { notifications, issues } = await resolveConfig(undefined)
        const workflows = await generateCoreWorkflows(preset, repoInfo, tokenSetup.hasCustomToken, logger, {
          notifications,
          issueLinks: issues?.quickLinks === true,
          defaultBranch: await detectDefaultBranch(),
          shouldReplace: async file => options.replaceWorkflows === true || (!options.nonInteractive && await confirm({
            message: `${file} was edited, or comes from an older Buddy. Replace it?`,
            initialValue: false,
          }) === true),
        })

        // Step 7: Workflow Validation
        updateProgress(progress, 'Workflow Validation', true)
        displayProgress(progress)

        console.log('\n🔍 Validating Generated Workflows')

        let validationPassed = true
        for (const file of workflows.written) {
          const validation = await validatePipelineFile(file, await Bun.file(file).text())
          console.log(validation.success ? `✅ ${file} validated successfully` : `❌ ${file} validation failed`)
          if (!validation.success) {
            displayValidationResults(validation, `${file} Issues`)
            validationPassed = false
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
    .command('generate-workflows', 'Generate GitHub Actions workflow templates (deprecated - use "setup" instead)')
    .option('--verbose, -v', 'Enable verbose logging')
    .example('buddy generate-workflows')
    .example('buddy generate-workflows --verbose')
    .action(async (options: CLIOptions) => {
      const { GitHubActionsTemplate } = await import('../../src/templates/github-actions')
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
            const filename = `buddy-${customWorkflow.name.toLowerCase().replace(/[^\w.-]+/g, '-').replace(/^[-.]+|-+$/g, '')}.yml`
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
}
