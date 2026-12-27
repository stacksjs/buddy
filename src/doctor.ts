import type { BuddyConfig } from './types'
import type { StacksDaemonState } from './stacks-cli'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { BUILTIN_ANALYZERS } from './analysis/engine'
import { commandExists } from './analysis/analyzers/external'
import { PROVIDER_KEY_ENV, PROVIDER_PRIORITY } from './ai/aliases'
import { resolveAiProvider } from './ai/client'
import { findConfigFile, isStacksProject } from './config'
import { validateConfig } from './config-validation'
import { PROVIDER_TOKEN_ENV, resolveProviderToken } from './git/provider'
import { readStacksDaemonState, readStacksGenerationConfig } from './stacks-cli'

/** One thing that was checked. */
export interface DoctorCheck {
  name: string
  status: 'ok' | 'warn' | 'fail'
  detail: string
  /** What to do about it — omitted when there is nothing to do */
  remediation?: string
}

/** Everything that was checked, grouped. */
export interface DoctorReport {
  checks: DoctorCheck[]
  /** Whether anything is broken rather than merely absent */
  healthy: boolean
}

/** Environment the diagnosis reads; injectable so it can be tested. */
export interface DoctorEnvironment {
  env: Record<string, string | undefined>
  cwd: string
  /** Optional analyzer availability, injectable without installing those tools. */
  hasCommand: (command: string) => Promise<boolean>
  /** Optional error captured while loading the config file before `diagnose()` ran. */
  configLoadError?: string
  /** The config file `--config` named, when it is not the one Buddy finds */
  configFile?: string
  /** Optional Stacks daemon state override for deterministic diagnostics tests. */
  daemonState?: StacksDaemonState | null
}

/** Analyzers backed by a binary, and the binary each needs. */
const EXTERNAL_TOOLS: Array<[string, string]> = [
  ['actionlint', 'actionlint'],
  ['shellcheck', 'shellcheck'],
  ['hadolint', 'hadolint'],
  ['markdownlint', 'markdownlint'],
]

/**
 * Diagnose this environment.
 *
 * Written to answer the question a support thread actually opens with — "why
 * did nothing happen?" — so every failing check carries the command or the
 * setting that fixes it. A check that reports a problem without saying what to
 * do about it has moved the question rather than answered it.
 *
 * @param config - Loaded configuration
 * @param environment - Environment overrides, defaulting to the real one
 * @returns Every check, and whether anything is actually broken
 * @example
 * ```ts
 * const report = await diagnose(config)
 * console.log(renderDoctorReport(report))
 * ```
 */
export async function diagnose(
  config: BuddyConfig,
  environment: Partial<DoctorEnvironment> = {},
): Promise<DoctorReport> {
  const env = environment.env ?? process.env
  const cwd = environment.cwd ?? process.cwd()
  const hasCommand = environment.hasCommand ?? commandExists

  const checks: DoctorCheck[] = []

  // -- Runtime -------------------------------------------------------------

  checks.push({
    name: 'bun',
    status: 'ok',
    detail: `Bun ${Bun.version}`,
  })

  // -- Repository ----------------------------------------------------------

  // Let Git resolve linked worktrees and parent repositories. A .git/HEAD
  // pathname exists only at the root of a conventional checkout.
  let isRepo = false
  let repositoryError: string | undefined
  try {
    const git = Bun.spawn(['git', 'rev-parse', '--is-inside-work-tree'], { cwd, stdout: 'pipe', stderr: 'ignore', timeout: 5000 })
    const [code, output] = await Promise.all([git.exited, new Response(git.stdout).text()])
    isRepo = code === 0 && output.trim() === 'true'
  }
  catch (error) {
    repositoryError = error instanceof Error ? error.message : String(error)
  }
  checks.push(isRepo
    ? { name: 'git repository', status: 'ok', detail: cwd }
    : {
        name: 'git repository',
        status: 'fail',
        detail: repositoryError ? `Git could not inspect ${cwd}: ${repositoryError}` : `${cwd} is not a git repository`,
        remediation: repositoryError
          ? 'Check that Git is installed and the working directory exists.'
          : 'Run buddy from inside a repository, or run `git init`.',
      })

  // -- Configuration -------------------------------------------------------

  const stacksRepo = isStacksProject(cwd)
  const configFile = environment.configFile ?? findConfigFile(cwd)
  if (environment.configLoadError) {
    checks.push({
      name: 'configuration',
      status: 'fail',
      detail: `failed to load: ${environment.configLoadError}`,
      remediation: `Fix the syntax or schema error in ${configFile ?? 'your configuration'}.`,
    })
  }
  else {
    const issues = validateConfig(config)
    checks.push(issues.length === 0
      ? {
          name: 'configuration',
          status: 'ok',
          detail: `${configFile ? `${configFile} is valid` : 'no config file in this project, so the defaults apply'}${stacksRepo ? ' (Stacks project)' : ''}`,
        }
      : {
          name: 'configuration',
          status: 'fail',
          detail: `${issues.length} problem(s): ${issues.slice(0, 3).map(issue => `${issue.path} ${issue.message}`).join('; ')}`,
          remediation: `Fix the paths reported above in ${configFile ?? 'your configuration'}.`,
        })
  }

  if (stacksRepo) {
    const genConfig = readStacksGenerationConfig(cwd)
    if (!genConfig) {
      checks.push({
        name: 'stacks watcher',
        status: 'warn',
        detail: 'background generation is not enabled in config/buddy.json',
        remediation: 'Run `buddy stacks daemon:watch` to enable automatic background generation for this project.',
      })
    }
    else {
      const daemon = environment.daemonState !== undefined ? environment.daemonState : readStacksDaemonState(env)
      checks.push(daemon
        ? {
            name: 'stacks watcher',
            status: 'ok',
            detail: `watching (${genConfig.tasks.join(', ')}); daemon active (pid ${daemon.pid})`,
          }
        : {
            name: 'stacks watcher',
            status: 'warn',
            detail: `config/buddy.json enables background generation (${genConfig.tasks.join(', ')}), but the Stacks daemon is not running`,
            remediation: 'Run `buddy stacks daemon:start` to start the background watcher.',
          })
    }
  }

  const usesPantry = ['deps.yaml', 'deps.yml', 'pantry.lock'].some(file => existsSync(join(cwd, file)))
  if (usesPantry) {
    const hasPantry = await hasCommand('pantry')
    checks.push(hasPantry
      ? { name: 'pantry', status: 'ok', detail: 'pantry found (lockfile and system dependency sync ready)' }
      : {
          name: 'pantry',
          status: 'warn',
          detail: 'pantry not installed (deps.yaml/pantry.lock detected)',
          remediation: 'Install Pantry to keep pantry.lock synchronized with deps.yaml/deps.yml updates.',
        })
  }

  const hasRepository = Boolean(config.repository?.owner && config.repository.name)
  checks.push(hasRepository
    ? { name: 'repository config', status: 'ok', detail: `${config.repository!.owner}/${config.repository!.name}` }
    : {
        name: 'repository config',
        status: 'warn',
        detail: 'owner and name are not set',
        remediation: 'Set repository.owner and repository.name, or run in Actions where GITHUB_REPOSITORY is available. Local review works without them.',
      })

  // -- Credentials ---------------------------------------------------------

  const providerName = config.repository?.provider ?? 'github'
  const trimmedConfigToken = config.repository?.token?.trim()
  const token = trimmedConfigToken
    ? { token: trimmedConfigToken, source: 'repository.token' }
    : resolveProviderToken(providerName as 'github', env)

  checks.push(token
    ? { name: 'git token', status: 'ok', detail: `found in ${token.source}` }
    : {
        name: 'git token',
        status: 'warn',
        detail: 'no token found',
        remediation: `Set one of ${(PROVIDER_TOKEN_ENV[providerName as 'github'] ?? []).join(', ')}. Local review does not need one.`,
      })

  if (config.ai?.enabled === false) {
    checks.push({
      name: 'ai provider',
      status: 'ok',
      detail: 'disabled by configuration (ai.enabled = false)',
    })
  }
  else {
    const ai = resolveAiProvider(config, env)
    if (ai) {
      checks.push({ name: 'ai provider', status: 'ok', detail: `${ai.provider} via ${ai.apiKeyEnv}` })
    }
    else {
      // Check if an API key is set for a non-Anthropic provider that requires an explicit model name.
      const configuredProvider = config.ai?.provider
      const isAmbiguous = !configuredProvider && Boolean(config.ai?.baseUrl)
        && PROVIDER_PRIORITY.filter(name => PROVIDER_KEY_ENV[name].some(key => env[key]?.trim())).length > 1
      const providersToCheck = configuredProvider ? [configuredProvider] : PROVIDER_PRIORITY
      const keyWithoutModel = providersToCheck
        .flatMap(p => (config.ai?.apiKeyEnv ? [config.ai.apiKeyEnv, ...PROVIDER_KEY_ENV[p]] : PROVIDER_KEY_ENV[p]).map(k => ({ provider: p, envVar: k })))
        .find(({ envVar }) => Boolean(env[envVar]?.trim()))

      checks.push(isAmbiguous
        ? {
            name: 'ai provider',
            status: 'warn',
            detail: 'ai.baseUrl is set, and there are keys for several providers',
            remediation: 'Set ai.provider, so that only its key is sent to that endpoint.',
          }
        : keyWithoutModel
        ? {
            name: 'ai provider',
            status: 'warn',
            detail: `${keyWithoutModel.envVar} is set for ${keyWithoutModel.provider}, but no model is configured`,
            remediation: `Set ai.model in ${configFile ?? (stacksRepo ? 'config/buddy-bot.ts' : 'buddy.config.ts')} or export BUDDY_MODEL (non-Anthropic providers require an explicit model name).`,
          }
        : {
            name: 'ai provider',
            status: 'warn',
            detail: 'no API key found',
            remediation: 'Set ANTHROPIC_API_KEY (or OPENAI_API_KEY / GOOGLE_API_KEY). Dependency updates and static analysis work without one.',
          })
    }
  }

  // -- Analyzer tooling ----------------------------------------------------

  for (const [analyzer, command] of EXTERNAL_TOOLS) {
    const present = await hasCommand(command)
    checks.push(present
      ? { name: `analyzer: ${analyzer}`, status: 'ok', detail: `${command} found` }
      : {
          name: `analyzer: ${analyzer}`,
          status: 'warn',
          detail: `${command} not installed`,
          remediation: `Install ${command} to enable the ${analyzer} analyzer. Reviews run without it and report it as skipped.`,
        })
  }

  const native = BUILTIN_ANALYZERS
    .filter(analyzer => !EXTERNAL_TOOLS.some(([name]) => name === analyzer.name))
    .map(analyzer => analyzer.name)

  checks.push({
    name: 'native analyzers',
    status: 'ok',
    detail: `${native.join(', ')} — always available`,
  })

  return {
    checks,
    // Warnings are absent optional capabilities, which is a normal state; only
    // a failure means buddy cannot do what it was asked to.
    healthy: !checks.some(check => check.status === 'fail'),
  }
}

const ICONS: Record<DoctorCheck['status'], string> = { ok: '✅', warn: '⚠️ ', fail: '❌' }

/**
 * Render a diagnosis for a terminal.
 *
 * @param report - The diagnosis
 * @returns Human-readable output
 */
export function renderDoctorReport(report: DoctorReport): string {
  const lines: string[] = ['', 'Buddy environment', '']

  for (const check of report.checks) {
    lines.push(`${ICONS[check.status]} ${check.name}: ${check.detail}`)
    if (check.remediation)
      lines.push(`   → ${check.remediation}`)
  }

  const failures = report.checks.filter(check => check.status === 'fail').length
  const warnings = report.checks.filter(check => check.status === 'warn').length

  lines.push('')
  lines.push(report.healthy
    ? `Ready. ${warnings} optional capability/capabilities unavailable.`
    : `${failures} problem(s) must be fixed before buddy can run.`)

  return `${lines.join('\n')}\n`
}
