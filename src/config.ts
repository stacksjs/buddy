import type { NotificationConfig } from './events/sinks'
import type { BuddyConfig } from './types'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import process from 'node:process'
import { applyEnvVarsToConfig, deepMerge, getConfigPaths, getLocalConfigPaths } from 'bunfig'
import { assertValidConfig } from './config-validation'
import { notificationEnvNames } from './events/sinks'
import { keepEnvPrivate } from './utils/endpoints'
import { formatError } from './utils/errors'
import { getDefaultLogger } from './utils/logger'
import { resolveRepositoryConfig } from './utils/repository'

/** Known top-level keys that belong to Buddy's own configuration schema. */
const BUDDY_CONFIG_KEYS = new Set([
  'verbose',
  'logLevel',
  'maxPRsPerRun',
  'repository',
  'pullRequest',
  'security',
  'dashboard',
  'workflows',
  'packages',
  'releaseNotes',
  'analysis',
  'ai',
  'review',
  'gates',
  'issues',
  'reports',
  'registries',
  'hooks',
  'plugins',
  'schedule',
  'notifications',
])

/**
 * Detect whether a directory is a Stacks framework project.
 *
 * Used by setup, doctor, and config discovery so Buddy complements Stacks
 * checkouts (e.g. writing `config/buddy-bot.ts` instead of colliding with
 * Stacks' own `buddy.config.ts` / `config/buddy.json`) while remaining
 * zero-assumption for non-Stacks repositories.
 */
export function isStacksProject(cwd: string = process.cwd()): boolean {
  if (existsSync(join(cwd, 'config', 'app.ts')) || existsSync(join(cwd, 'storage', 'framework')))
    return true

  const pkgPath = join(cwd, 'package.json')
  if (!existsSync(pkgPath))
    return false

  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as Record<string, any>
    if (pkg?.stacks && typeof pkg.stacks === 'object')
      return true
    const allDeps = {
      ...(pkg?.dependencies ?? {}),
      ...(pkg?.devDependencies ?? {}),
    }
    return Object.keys(allDeps).some(dep => dep === 'stacks' || dep === '@stacksjs/buddy' || dep === '@stacksjs/actions')
  }
  catch {
    return false
  }
}

/** `buddy.ts`, `.buddy.config.json` and so on, as opposed to a bare `config.ts`. */
const IS_BUDDY_FILE = /^\.?buddy(?:-bot)?\./

/**
 * Every place a config is looked for, most important first, the pre-0.11 name
 * `buddy-bot` last.
 *
 * bunfig also considers a bare `config.ts`, and a `buddy.ts` next to the
 * `package.json`. Those are the project's own code: running it to see whether
 * it is a config is not Buddy's to do.
 */
function configPaths(cwd: string): string[] {
  return ['buddy', 'buddy-bot'].flatMap(name => getLocalConfigPaths({ name, cwd }))
    .map(path => relative(resolve(cwd), path))
    .filter((path) => {
      return IS_BUDDY_FILE.test(basename(path)) && (dirname(path) !== '.' || path.includes('.config.') || path.endsWith('.json'))
    })
}

/**
 * Find the config file a repository already has.
 *
 * @param cwd - Repository root
 * @returns Its path relative to `cwd`, or `null` when there is none
 */
export function findConfigFile(cwd: string = process.cwd()): string | null {
  const isBuddyConfig = (file: string): boolean =>
    existsSync(join(cwd, file)) && !(file === 'config/buddy.json' && hasOnlyStacksDaemonBuddyJson(cwd))
  return configPaths(cwd).find(isBuddyConfig) ?? null
}

/**
 * True when `config/buddy.json` is a Stacks background-generation config
 * (e.g. `{ "generation": { "enabled": true } }`) rather than a Buddy config.
 *
 * Without this guard, `config/buddy.json` comes before `config/buddy-bot.ts`
 * and silently shadows a Stacks project's entire Buddy configuration.
 */
function hasOnlyStacksDaemonBuddyJson(cwd: string): boolean {
  const stacksBuddyJson = join(cwd, 'config', 'buddy.json')
  if (!existsSync(stacksBuddyJson))
    return false

  try {
    const parsed = JSON.parse(readFileSync(stacksBuddyJson, 'utf-8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return false
    const keys = Object.keys(parsed as Record<string, unknown>)
    return keys.length > 0 && keys.every(key => !BUDDY_CONFIG_KEYS.has(key))
  }
  catch {
    return false
  }
}

export const defaultConfig: BuddyConfig = {
  verbose: true,
  repository: {
    owner: '',
    name: '',
    provider: 'github',
  },
  security: {
    enabled: true,
    prioritize: true,
    label: 'security',
    minimumSeverity: 'low',
  },
  // Neither has `enabled` or `templates` here: only an explicit `false` turns
  // them off, which a default would be indistinguishable from.
  dashboard: {
    title: 'Dependency Dashboard',
  },
  workflows: {
    outputDir: '.github/workflows',
    custom: [],
  },
  packages: {
    strategy: 'all',
    ignore: [],
    ignorePaths: [],
    pin: {},
    groups: [],
    includePrerelease: false,
    excludeMajor: false,
    respectLatest: true,
    minimumReleaseAge: 0,
    minimumReleaseAgeExclude: [],
  },
}

// Lazy-loaded config to avoid top-level await (enables bun --compile)
let _config: BuddyConfig | null = null

/** Parse JSON, or import a module for its default (or named `config`) export. */
async function readConfigObject(path: string): Promise<unknown> {
  if (path.endsWith('.json'))
    return await Bun.file(path).json()

  const module = await import(path) as { default?: unknown, config?: unknown }
  return module.default ?? module.config
}

/**
 * Load one specific config file, merged over the defaults.
 *
 * Not left to bunfig, which falls back to the defaults when a file throws or
 * exports nothing: a run that ignores the project's rules and says all is well.
 *
 * @param configPath - Path to the config file, relative or absolute
 * @returns The merged configuration
 * @throws {Error} When the file is missing or exports no object
 */
async function loadConfigFile(configPath: string): Promise<BuddyConfig> {
  const absolute = resolve(configPath)

  const file = Bun.file(absolute)
  if (!(await file.exists()))
    throw new Error(`Config file not found: ${absolute}`)

  const loaded = await readConfigObject(absolute).catch((error) => {
    throw new Error(`Could not load ${configPath}: ${formatError(error)}`, { cause: error })
  })
  if (typeof loaded !== 'object' || loaded === null || Array.isArray(loaded))
    throw new Error(`Could not load ${configPath}: it does not export a configuration object`)

  return withDefaults(loaded as Partial<BuddyConfig>)
}

/** Fill in what is not set from `BUDDY_…` variables, then from the defaults. */
function withDefaults(settings: Partial<BuddyConfig>): BuddyConfig {
  return deepMerge(applyEnvVarsToConfig('buddy', defaultConfig), settings) as BuddyConfig
}

/** The config a person keeps for every project of theirs without one. */
function findHomeConfigFile(): string | null {
  const home = homedir()
  const paths = [join(home, '.config', 'buddy'), join(home, '.config')]
    .flatMap(directory => ['buddy', 'buddy-bot'].flatMap(name => getConfigPaths({ name, directory })))
  return paths.find(path => IS_BUDDY_FILE.test(basename(path)) && existsSync(path)) ?? null
}

/** The defaults, under what a `buddy` key in `package.json` sets. */
async function loadPackageConfig(cwd: string): Promise<BuddyConfig> {
  const manifest = Bun.file(join(cwd, 'package.json'))
  const { buddy, 'buddy-bot': legacy } = await manifest.exists()
    // Reporting a broken package.json is up to whoever scans it.
    ? await manifest.json().catch(() => ({})) as Record<string, unknown>
    : {}
  const settings = buddy ?? legacy
  return withDefaults(typeof settings === 'object' && settings !== null ? settings as Partial<BuddyConfig> : {})
}

/**
 * Load and validate the buddy configuration.
 *
 * The result is memoized so repeated calls within a run see one config. An
 * explicit `configPath` bypasses the cache, since a caller naming a file is
 * asking for that file rather than whatever was loaded earlier.
 *
 * @param configPath - Path to a specific config file, overriding discovery
 * @returns The validated configuration
 * @throws {Error} When the configuration fails validation
 */
export async function getConfig(configPath?: string): Promise<BuddyConfig> {
  if (configPath) {
    const loaded = await loadConfigFile(configPath)

    const resolution = resolveRepositoryConfig(loaded)
    if (resolution.warning)
      getDefaultLogger().warn(`⚠️ ${resolution.warning}`)

    assertValidConfig(loaded)
    keepEnvPrivate(notificationEnvNames(loaded.notifications as NotificationConfig | undefined))
    return loaded
  }

  if (!_config) {
    const file = findConfigFile() ?? findHomeConfigFile()
    const loaded = file ? await loadConfigFile(file) : await loadPackageConfig(process.cwd())

    // Reconcile the configured repository with GITHUB_REPOSITORY before any
    // consumer reads it, so the CLI and Buddy always agree on the target repo.
    const resolution = resolveRepositoryConfig(loaded)
    if (resolution.warning)
      getDefaultLogger().warn(`⚠️ ${resolution.warning}`)

    // Fail before any network or git work happens. A malformed strategy or a
    // group with no patterns otherwise produces a run that silently does the
    // wrong thing and reports success.
    assertValidConfig(loaded)
    keepEnvPrivate(notificationEnvNames(loaded.notifications as NotificationConfig | undefined))

    _config = loaded
  }
  return _config
}

/**
 * Reset the memoized configuration.
 *
 * Only useful in tests, which load different fixtures from the same process.
 */
export function resetConfigCache(): void {
  _config = null
}

// For backwards compatibility - synchronous access with default fallback
export const config: BuddyConfig = defaultConfig
