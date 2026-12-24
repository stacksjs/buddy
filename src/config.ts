import type { NotificationConfig } from './events/sinks'
import type { BuddyConfig } from './types'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { deepMerge, loadConfig } from 'bunfig'
import { assertValidConfig } from './config-validation'
import { notificationEnvNames } from './events/sinks'
import { keepEnvPrivate } from './utils/endpoints'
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

/** Where a config is looked for, the pre-0.11 name `buddy-bot` last. */
const CONFIG_FILES = ['buddy', 'buddy-bot'].flatMap(name => [
  ...['ts', 'js', 'mjs', 'json'].map(extension => `${name}.config.${extension}`),
  ...['.config', 'config'].flatMap(directory => ['ts', 'js', 'json'].map(extension => `${directory}/${name}.${extension}`)),
])

/**
 * Find the config file a repository already has.
 *
 * @param cwd - Repository root
 * @returns Its path relative to `cwd`, or `null` when there is none
 */
export function findConfigFile(cwd: string = process.cwd()): string | null {
  const isBuddyConfig = (file: string): boolean =>
    existsSync(join(cwd, file)) && !(file === 'config/buddy.json' && hasOnlyStacksDaemonBuddyJson(cwd))
  return CONFIG_FILES.find(isBuddyConfig) ?? null
}

/**
 * True when `config/buddy.json` is a Stacks background-generation config
 * (e.g. `{ "generation": { "enabled": true } }`) rather than a Buddy config.
 *
 * Without this guard, `bunfig` loads `config/buddy.json` before `config/buddy-bot.ts`
 * and silently shadows a Stacks project's entire Buddy configuration.
 */
function hasOnlyStacksDaemonBuddyJson(cwd: string): boolean {
  const higherPriorityBuddyFiles = CONFIG_FILES.slice(0, CONFIG_FILES.indexOf('config/buddy.json'))
  if (higherPriorityBuddyFiles.some(file => existsSync(join(cwd, file))))
    return false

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

/**
 * Load one specific config file, merged over the defaults.
 *
 * bunfig discovers config by name; a `--config` path names an exact file
 * instead, so it is imported directly. JSON is parsed, and TypeScript and
 * JavaScript modules are imported for their default (or named `config`) export.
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

  let loaded: unknown
  if (absolute.endsWith('.json')) {
    loaded = await file.json()
  }
  else {
    const module = await import(absolute)
    loaded = module.default ?? module.config
  }

  if (typeof loaded !== 'object' || loaded === null || Array.isArray(loaded))
    throw new Error(`Config file ${absolute} does not export a configuration object`)

  return deepMerge(defaultConfig, loaded as Partial<BuddyConfig>) as BuddyConfig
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
    const cwd = process.cwd()
    const skipStacksBuddyJson = hasOnlyStacksDaemonBuddyJson(cwd)
    const loaded = await loadConfig(skipStacksBuddyJson
      ? {
          name: 'buddy-bot',
          cwd,
          defaultConfig,
        }
      : {
          name: 'buddy',
          // The pre-rename name. Every repository set up before 0.11 has a
          // `buddy-bot.config.ts` or `config/buddy-bot.ts`, and without this the
          // rename silently ignores it: the run falls back to empty defaults and
          // reports success. A `buddy` config still wins when both exist.
          alias: 'buddy-bot',
          cwd,
          defaultConfig,
        })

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
