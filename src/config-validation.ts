import type { BuddyConfig } from './types'
import type { GitProviderName } from './git/provider'
import { BUILTIN_ANALYZERS } from './analysis/engine'
import { findWrongTypes } from './config-keys'
import { EVENT_NAMES } from './events'
import { IMPLEMENTED_PROVIDERS, PROVIDER_TRACKING_ISSUES } from './git/provider'
import { MODEL_ALIASES, providerOfModel } from './ai/aliases'
import { parseCron } from './scheduler/cron'
import { ConfigurationError } from './types'
import { formatError } from './utils/errors'
import { isPlainObject } from './utils/guards'

const UPDATE_STRATEGIES = ['major', 'minor', 'patch', 'all'] as const
const MERGE_STRATEGIES = ['merge', 'squash', 'rebase'] as const
const AUTO_MERGE_CONDITIONS = ['patch-only', 'minor-only', 'security-only', 'all'] as const
const AI_PROVIDERS = ['anthropic', 'openai', 'google', 'openrouter', 'openai-compatible'] as const
const AI_EFFORTS = ['low', 'medium', 'high'] as const
const REVIEW_PROFILES = ['chill', 'assertive'] as const
const REQUEST_CHANGES_MODES = ['never', 'critical'] as const
const SEVERITIES = ['low', 'moderate', 'high', 'critical'] as const
const LOG_LEVELS = ['silent', 'error', 'warn', 'info', 'debug'] as const
const RULE_ECOSYSTEMS = ['npm', 'composer', 'github-actions', 'docker', 'pkgx', 'zig', 'python', 'rust', 'go', 'ruby'] as const
const RULE_UPDATE_TYPES = ['major', 'minor', 'patch'] as const
const ANALYZER_NAMES: string[] = BUILTIN_ANALYZERS.map(analyzer => analyzer.name)

/** A single problem found in a loaded configuration. */
export interface ConfigIssue {
  /** Dotted path to the offending key, e.g. `packages.groups[0].patterns` */
  path: string
  /** What is wrong and what was expected */
  message: string
}

function quote(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value)
  }
  catch {
    return String(value)
  }
}

/** Collect issues for a value that must be one of a fixed set of strings. */
function checkEnum<T extends string>(
  issues: ConfigIssue[],
  path: string,
  value: unknown,
  allowed: readonly T[],
): void {
  if (value === undefined)
    return
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    issues.push({
      path,
      message: `expected one of ${allowed.map(quote).join(', ')}, got ${quote(value)}`,
    })
  }
}

/** Collect issues for a value that must be a non-negative finite number. */
function checkNumber(
  issues: ConfigIssue[],
  path: string,
  value: unknown,
  options: { min?: number, integer?: boolean } = {},
): void {
  const min = options.min ?? 0
  const integer = options.integer ?? false

  if (value === undefined)
    return
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    issues.push({ path, message: `expected a number >= ${min}, got ${quote(value)}` })
    return
  }
  if (integer && !Number.isInteger(value))
    issues.push({ path, message: `expected a whole number, got ${quote(value)}` })
}

/** Collect issues for a value that must be an array drawn from a fixed set. */
function checkArrayEnum<T extends string>(
  issues: ConfigIssue[],
  path: string,
  value: unknown,
  allowed: readonly T[],
): void {
  if (value === undefined)
    return
  if (!Array.isArray(value)) {
    issues.push({ path, message: `expected an array, got ${quote(value)}` })
    return
  }
  value.forEach((entry, index) => checkEnum(issues, `${path}[${index}]`, entry, allowed))
}

/** Collect issues for a value that must be an array of non-empty strings. */
function checkStringArray(issues: ConfigIssue[], path: string, value: unknown): void {
  if (value === undefined)
    return
  if (!Array.isArray(value)) {
    issues.push({ path, message: `expected an array of strings, got ${quote(value)}` })
    return
  }
  value.forEach((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim())
      issues.push({ path: `${path}[${index}]`, message: `expected a non-empty string, got ${quote(entry)}` })
  })
}

/** Collect issues for a value that must be an absolute http(s) URL. */
function checkUrl(issues: ConfigIssue[], path: string, value: unknown): void {
  if (value === undefined)
    return
  if (typeof value !== 'string') {
    issues.push({ path, message: `expected a URL string, got ${quote(value)}` })
    return
  }
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      issues.push({ path, message: `expected an http(s) URL, got ${quote(value)}` })
  }
  catch {
    issues.push({ path, message: `expected a valid absolute URL, got ${quote(value)}` })
  }
}

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
const SECRET_LIKE_RE = /^(?:sk-|AIza|ghp_|gho_|ghu_|ghs_|glpat-)/

/** Collect issues for a value that must be a valid environment variable name (not an inline secret or URL). */
function checkEnvName(issues: ConfigIssue[], path: string, value: unknown): void {
  if (value === undefined)
    return
  if (typeof value !== 'string' || !value.trim()) {
    issues.push({ path, message: `expected an environment variable name, got ${quote(value)}` })
    return
  }
  if (SECRET_LIKE_RE.test(value) || value.includes('://')) {
    issues.push({
      path,
      message: 'expected the NAME of an environment variable, not an inline secret or URL',
    })
    return
  }
  if (!ENV_VAR_NAME_RE.test(value)) {
    issues.push({
      path,
      message: `expected a valid environment variable name (letters, digits, underscores), got ${quote(value)}`,
    })
  }
}

/** Collect issues for an IANA timezone identifier. */
function checkTimezone(issues: ConfigIssue[], path: string, value: unknown): void {
  if (value === undefined)
    return
  if (typeof value !== 'string' || !value.trim()) {
    issues.push({ path, message: `expected a non-empty IANA timezone string, got ${quote(value)}` })
    return
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: value })
  }
  catch {
    issues.push({ path, message: `unknown IANA timezone ${quote(value)}` })
  }
}

/** Check a cron expression with the parser everything that uses one shares. */
function checkCron(issues: ConfigIssue[], path: string, value: unknown): void {
  if (value === undefined)
    return
  if (typeof value !== 'string' || !value.trim()) {
    issues.push({ path, message: `expected a cron expression string, got ${quote(value)}` })
    return
  }
  if (/[\r\n'"]/.test(value)) {
    issues.push({
      path,
      message: `cron expression must not contain newlines or quotes (${quote(value)})`,
    })
    return
  }
  try {
    parseCron(value)
  }
  catch (error) {
    issues.push({ path, message: `${formatError(error)} (${quote(value)})` })
  }
}

/**
 * Check a loaded configuration for values that would otherwise fail silently.
 *
 * The loader merges user config over defaults without any schema, so a typo
 * like `strategy: 'minr'` or `groups: { … }` instead of an array produces a
 * run that quietly does the wrong thing. This surfaces those as errors before
 * any network or git work happens.
 *
 * @param config - Configuration to check
 * @returns Every problem found, empty when the config is valid
 * @example
 * ```ts
 * const issues = validateConfig(config)
 * if (issues.length > 0)
 *   console.error(formatConfigIssues(issues))
 * ```
 */
export function validateConfig(config: BuddyConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = []

  if (!isPlainObject(config)) {
    issues.push({ path: '', message: `expected a configuration object, got ${quote(config)}` })
    return issues
  }

  if (config.verbose !== undefined && typeof config.verbose !== 'boolean')
    issues.push({ path: 'verbose', message: `expected a boolean, got ${quote(config.verbose)}` })

  checkEnum(issues, 'logLevel', config.logLevel, LOG_LEVELS)

  checkNumber(issues, 'maxPRsPerRun', config.maxPRsPerRun, { min: 1, integer: true })

  validateRepository(issues, config)
  validatePackages(issues, config)
  validatePullRequest(issues, config)
  validateRegistries(issues, config)
  validateSecurity(issues, config)
  validateSchedules(issues, config)
  validateReleaseNotes(issues, config)
  validateDashboard(issues, config)
  validateNotifications(issues, config)
  validateAi(issues, config)
  validateAnalysis(issues, config)
  validateGates(issues, config)
  validateReports(issues, config)
  validateIssues(issues, config)

  // The checks above know more about a value than its type and say so better.
  const reported = issues.map(issue => issue.path)
  issues.push(...findWrongTypes(config).filter(issue => !reported.some(path => path === issue.path || path.startsWith(`${issue.path}.`) || path.startsWith(`${issue.path}[`))))

  return issues
}

function validateDockerRegistries(issues: ConfigIssue[], docker: unknown): void {
  if (docker === undefined)
    return
  if (!isPlainObject(docker)) {
    issues.push({ path: 'registries.docker', message: `expected an object keyed by registry host, got ${quote(docker)}` })
    return
  }

  for (const [host, auth] of Object.entries(docker)) {
    if (!host.trim()) {
      issues.push({ path: 'registries.docker', message: 'registry host key must be a non-empty string' })
      continue
    }
    const base = `registries.docker.${host}`
    if (!isPlainObject(auth)) {
      issues.push({ path: base, message: `expected an object, got ${quote(auth)}` })
      continue
    }

    if (auth.username !== undefined && (typeof auth.username !== 'string' || !auth.username.trim()))
      issues.push({ path: `${base}.username`, message: `expected a non-empty string, got ${quote(auth.username)}` })

    checkEnvName(issues, `${base}.passwordEnv`, auth.passwordEnv)
    checkEnvName(issues, `${base}.tokenEnv`, auth.tokenEnv)

    const hasUsername = typeof auth.username === 'string' && auth.username.trim().length > 0
    const hasPasswordEnv = typeof auth.passwordEnv === 'string' && auth.passwordEnv.trim().length > 0
    const hasTokenEnv = typeof auth.tokenEnv === 'string' && auth.tokenEnv.trim().length > 0

    // A username with no password names half a credential, which fails at the
    // registry rather than here unless it is caught.
    if (hasUsername && !hasPasswordEnv && !hasTokenEnv)
      issues.push({ path: `${base}.passwordEnv`, message: 'is required when a username is given' })

    if (hasPasswordEnv && !hasUsername)
      issues.push({ path: `${base}.username`, message: 'is required when passwordEnv is given' })
  }
}

function validateAnalysis(issues: ConfigIssue[], config: BuddyConfig): void {
  const analysis = config.analysis
  if (analysis === undefined)
    return
  if (!isPlainObject(analysis)) {
    issues.push({ path: 'analysis', message: `expected an object, got ${quote(analysis)}` })
    return
  }

  if (analysis.enabled !== undefined && typeof analysis.enabled !== 'boolean')
    issues.push({ path: 'analysis.enabled', message: `expected a boolean, got ${quote(analysis.enabled)}` })

  if (analysis.tools === undefined)
    return
  if (!isPlainObject(analysis.tools)) {
    issues.push({ path: 'analysis.tools', message: `expected an object mapping analyzer names to booleans, got ${quote(analysis.tools)}` })
    return
  }

  for (const [name, value] of Object.entries(analysis.tools)) {
    if (typeof value !== 'boolean')
      issues.push({ path: `analysis.tools.${name}`, message: `expected a boolean, got ${quote(value)}` })
    else if (!ANALYZER_NAMES.includes(name))
      // A misspelled analyzer name silently leaves that analyzer enabled,
      // which reads as "I turned it off" until it comments on something.
      issues.push({ path: `analysis.tools.${name}`, message: `unknown analyzer; expected one of ${ANALYZER_NAMES.map(quote).join(', ')}` })
  }
}

function validateRepository(issues: ConfigIssue[], config: BuddyConfig): void {
  const repository = config.repository
  if (repository === undefined)
    return
  if (!isPlainObject(repository)) {
    issues.push({ path: 'repository', message: `expected an object, got ${quote(repository)}` })
    return
  }

  if (repository.provider !== undefined && !IMPLEMENTED_PROVIDERS.includes(repository.provider as GitProviderName)) {
    // A provider that is planned but unbuilt gets its tracking issue rather
    // than a bare "unsupported", so the user finds the thread instead of
    // filing a duplicate.
    const providerKey = String(repository.provider)
    const tracking = Object.hasOwn(PROVIDER_TRACKING_ISSUES, providerKey)
      ? PROVIDER_TRACKING_ISSUES[providerKey]
      : undefined
    issues.push({
      path: 'repository.provider',
      message: tracking
        ? `${quote(repository.provider)} support is not implemented yet — follow ${tracking}`
        : `only ${IMPLEMENTED_PROVIDERS.map(quote).join(', ')} are supported, got ${quote(repository.provider)}`,
    })
  }

  for (const key of ['owner', 'name', 'baseBranch', 'token'] as const) {
    const value = repository[key]
    if (value !== undefined && typeof value !== 'string')
      issues.push({ path: `repository.${key}`, message: `expected a string, got ${quote(value)}` })
  }

  checkUrl(issues, 'repository.apiUrl', repository.apiUrl)
  checkUrl(issues, 'repository.serverUrl', repository.serverUrl)
}

function validatePackages(issues: ConfigIssue[], config: BuddyConfig): void {
  const packages = config.packages
  if (packages === undefined)
    return
  if (!isPlainObject(packages)) {
    issues.push({ path: 'packages', message: `expected an object, got ${quote(packages)}` })
    return
  }

  checkEnum(issues, 'packages.strategy', packages.strategy, UPDATE_STRATEGIES)
  checkStringArray(issues, 'packages.ignore', packages.ignore)
  checkStringArray(issues, 'packages.ignorePaths', packages.ignorePaths)
  checkStringArray(issues, 'packages.minimumReleaseAgeExclude', packages.minimumReleaseAgeExclude)
  checkNumber(issues, 'packages.minimumReleaseAge', packages.minimumReleaseAge, { min: 0 })

  for (const key of ['includePrerelease', 'excludeMajor', 'respectLatest', 'engines'] as const) {
    const value = packages[key]
    if (value !== undefined && typeof value !== 'boolean')
      issues.push({ path: `packages.${key}`, message: `expected a boolean, got ${quote(value)}` })
  }

  if (packages.pin !== undefined) {
    if (!isPlainObject(packages.pin)) {
      issues.push({ path: 'packages.pin', message: `expected an object mapping package names to versions, got ${quote(packages.pin)}` })
    }
    else {
      for (const [name, version] of Object.entries(packages.pin)) {
        if (typeof version !== 'string' || !version.trim())
          issues.push({ path: `packages.pin.${name}`, message: `expected a version string, got ${quote(version)}` })
      }
    }
  }

  if (packages.groups !== undefined) {
    if (!Array.isArray(packages.groups)) {
      issues.push({ path: 'packages.groups', message: `expected an array of groups, got ${quote(packages.groups)}` })
    }
    else {
      packages.groups.forEach((group, index) => {
        const base = `packages.groups[${index}]`
        if (!isPlainObject(group)) {
          issues.push({ path: base, message: `expected an object, got ${quote(group)}` })
          return
        }
        if (typeof group.name !== 'string' || !group.name.trim())
          issues.push({ path: `${base}.name`, message: `expected a non-empty string, got ${quote(group.name)}` })

        if (!Array.isArray(group.patterns) || group.patterns.length === 0) {
          issues.push({
            path: `${base}.patterns`,
            message: `expected a non-empty array of patterns, got ${quote(group.patterns)}`,
          })
        }
        else {
          checkStringArray(issues, `${base}.patterns`, group.patterns)
        }

        checkEnum(issues, `${base}.strategy`, group.strategy, UPDATE_STRATEGIES)
      })
    }
  }

  validateRules(issues, packages.rules)
}

const RULE_MATCHERS = [
  'matchPackages',
  'matchEcosystems',
  'matchDepTypes',
  'matchUpdateTypes',
  'matchFiles',
  'matchCurrentVersion',
  'schedule',
] as const

const RULE_EFFECTS = [
  'enabled',
  'strategy',
  'groupName',
  'labels',
  'reviewers',
  'assignees',
  'autoMerge',
  'autoMigrate',
  'minimumReleaseAge',
  'prPriority',
  'scheduleTimezone',
] as const

/**
 * Validate `packages.rules`.
 *
 * A rule that matches nothing is inert and a rule that matches everything is
 * a footgun, so both get caught here rather than at the point some package
 * silently fails to update.
 */
function validateRules(issues: ConfigIssue[], rules: unknown): void {
  if (rules === undefined)
    return
  if (!Array.isArray(rules)) {
    issues.push({ path: 'packages.rules', message: `expected an array of rules, got ${quote(rules)}` })
    return
  }

  const known = new Set<string>([...RULE_MATCHERS, ...RULE_EFFECTS])

  rules.forEach((rule, index) => {
    const base = `packages.rules[${index}]`
    if (!isPlainObject(rule)) {
      issues.push({ path: base, message: `expected an object, got ${quote(rule)}` })
      return
    }

    for (const key of Object.keys(rule)) {
      if (!known.has(key)) {
        // A typo'd matcher is worse than an error: the rule still applies, it
        // just applies to everything.
        issues.push({ path: `${base}.${key}`, message: `unknown key; expected one of ${[...known].map(quote).join(', ')}` })
      }
    }

    const hasMatcher = RULE_MATCHERS.some((matcher) => {
      const value = rule[matcher]
      if (value === undefined)
        return false
      return Array.isArray(value) ? value.length > 0 : true
    })
    if (!hasMatcher) {
      issues.push({
        path: base,
        message: 'has no non-empty matchers, so it applies to every update — add `matchPackages: ["*"]` if that is intended',
      })
    }

    for (const matcherKey of ['matchPackages', 'matchEcosystems', 'matchDepTypes', 'matchUpdateTypes', 'matchFiles'] as const) {
      if (Array.isArray(rule[matcherKey]) && rule[matcherKey].length === 0)
        issues.push({ path: `${base}.${matcherKey}`, message: 'must not be an empty array' })
    }

    checkStringArray(issues, `${base}.matchPackages`, rule.matchPackages)
    checkStringArray(issues, `${base}.matchDepTypes`, rule.matchDepTypes)
    checkStringArray(issues, `${base}.matchFiles`, rule.matchFiles)
    checkStringArray(issues, `${base}.labels`, rule.labels)
    checkStringArray(issues, `${base}.reviewers`, rule.reviewers)
    checkStringArray(issues, `${base}.assignees`, rule.assignees)

    checkArrayEnum(issues, `${base}.matchEcosystems`, rule.matchEcosystems, RULE_ECOSYSTEMS)
    checkArrayEnum(issues, `${base}.matchUpdateTypes`, rule.matchUpdateTypes, RULE_UPDATE_TYPES)
    checkEnum(issues, `${base}.strategy`, rule.strategy, UPDATE_STRATEGIES)
    checkNumber(issues, `${base}.minimumReleaseAge`, rule.minimumReleaseAge, { min: 0 })

    if (rule.prPriority !== undefined && (typeof rule.prPriority !== 'number' || !Number.isFinite(rule.prPriority)))
      issues.push({ path: `${base}.prPriority`, message: `expected a finite number, got ${quote(rule.prPriority)}` })

    for (const key of ['enabled', 'autoMerge', 'autoMigrate'] as const) {
      if (rule[key] !== undefined && typeof rule[key] !== 'boolean')
        issues.push({ path: `${base}.${key}`, message: `expected a boolean, got ${quote(rule[key])}` })
    }

    for (const key of ['groupName', 'matchCurrentVersion'] as const) {
      if (rule[key] !== undefined && (typeof rule[key] !== 'string' || !String(rule[key]).trim()))
        issues.push({ path: `${base}.${key}`, message: `expected a non-empty string, got ${quote(rule[key])}` })
    }

    checkTimezone(issues, `${base}.scheduleTimezone`, rule.scheduleTimezone)
    checkCron(issues, `${base}.schedule`, rule.schedule)
  })
}

function validatePullRequest(issues: ConfigIssue[], config: BuddyConfig): void {
  const pullRequest = config.pullRequest
  if (pullRequest === undefined)
    return
  if (!isPlainObject(pullRequest)) {
    issues.push({ path: 'pullRequest', message: `expected an object, got ${quote(pullRequest)}` })
    return
  }

  checkStringArray(issues, 'pullRequest.reviewers', pullRequest.reviewers)
  checkStringArray(issues, 'pullRequest.teamReviewers', pullRequest.teamReviewers)
  checkStringArray(issues, 'pullRequest.assignees', pullRequest.assignees)
  checkStringArray(issues, 'pullRequest.labels', pullRequest.labels)

  const autoMerge = pullRequest.autoMerge
  if (autoMerge !== undefined) {
    if (!isPlainObject(autoMerge)) {
      issues.push({ path: 'pullRequest.autoMerge', message: `expected an object, got ${quote(autoMerge)}` })
      return
    }
    if (autoMerge.enabled !== undefined && typeof autoMerge.enabled !== 'boolean') {
      issues.push({
        path: 'pullRequest.autoMerge.enabled',
        message: `expected a boolean, got ${quote(autoMerge.enabled)}`,
      })
    }
    checkEnum(issues, 'pullRequest.autoMerge.strategy', autoMerge.strategy, MERGE_STRATEGIES)
    checkArrayEnum(issues, 'pullRequest.autoMerge.conditions', autoMerge.conditions, AUTO_MERGE_CONDITIONS)

    if (autoMerge.requireGreenCI !== undefined && typeof autoMerge.requireGreenCI !== 'boolean') {
      issues.push({
        path: 'pullRequest.autoMerge.requireGreenCI',
        message: `expected a boolean, got ${quote(autoMerge.requireGreenCI)}`,
      })
    }

    if (autoMerge.optOutLabel !== undefined && typeof autoMerge.optOutLabel !== 'string') {
      issues.push({
        path: 'pullRequest.autoMerge.optOutLabel',
        message: `expected a string, got ${quote(autoMerge.optOutLabel)}`,
      })
    }
  }
}

function validateAi(issues: ConfigIssue[], config: BuddyConfig): void {
  const ai = config.ai
  if (ai === undefined)
    return

  if (!isPlainObject(ai)) {
    issues.push({ path: 'ai', message: `expected an object, got ${quote(ai)}` })
    return
  }

  if (ai.enabled !== undefined && typeof ai.enabled !== 'boolean')
    issues.push({ path: 'ai.enabled', message: `expected a boolean, got ${quote(ai.enabled)}` })

  checkEnum(issues, 'ai.provider', ai.provider, AI_PROVIDERS)
  checkEnum(issues, 'ai.effort', ai.effort, AI_EFFORTS)

  if (ai.model !== undefined && (typeof ai.model !== 'string' || !ai.model.trim()))
    issues.push({ path: 'ai.model', message: `expected a non-empty string, got ${quote(ai.model)}` })

  checkEnvName(issues, 'ai.apiKeyEnv', ai.apiKeyEnv)
  checkUrl(issues, 'ai.baseUrl', ai.baseUrl)

  const majorUpgrades = ai.majorUpgrades as Record<string, unknown> | undefined
  if (majorUpgrades !== undefined) {
    if (!isPlainObject(majorUpgrades)) {
      issues.push({ path: 'ai.majorUpgrades', message: `expected an object, got ${quote(majorUpgrades)}` })
    }
    else {
      for (const key of ['enabled', 'autoMigrate'] as const) {
        if (majorUpgrades[key] !== undefined && typeof majorUpgrades[key] !== 'boolean')
          issues.push({ path: `ai.majorUpgrades.${key}`, message: `expected a boolean, got ${quote(majorUpgrades[key])}` })
      }
      checkEnum(issues, 'ai.majorUpgrades.draftBelowConfidence', majorUpgrades.draftBelowConfidence, ['high', 'medium'] as const)
      checkNumber(issues, 'ai.majorUpgrades.maxAttempts', majorUpgrades.maxAttempts, { min: 1, integer: true })
      checkStringArray(issues, 'ai.majorUpgrades.packages', majorUpgrades.packages)
    }
  }

  const review = ai.review as Record<string, unknown> | undefined
  if (review !== undefined) {
    if (!isPlainObject(review)) {
      issues.push({ path: 'ai.review', message: `expected an object, got ${quote(review)}` })
    }
    else {
      for (const key of ['enabled', 'drafts', 'autoReview', 'summaryOnly'] as const) {
        if (review[key] !== undefined && typeof review[key] !== 'boolean')
          issues.push({ path: `ai.review.${key}`, message: `expected a boolean, got ${quote(review[key])}` })
      }

      checkEnum(issues, 'ai.review.profile', review.profile, REVIEW_PROFILES)
      checkEnum(issues, 'ai.review.requestChangesOn', review.requestChangesOn, REQUEST_CHANGES_MODES)
      for (const key of ['ignoreTitleKeywords', 'ignoreUsernames', 'baseBranches', 'labels', 'paths', 'pathFilters'] as const)
        checkStringArray(issues, `ai.review.${key}`, review[key])

      if (review.instructions !== undefined && typeof review.instructions !== 'string')
        issues.push({ path: 'ai.review.instructions', message: `expected a string, got ${quote(review.instructions)}` })

      // `false` disables guideline loading; anything else must be a path list.
      if (review.guidelineFiles !== undefined && review.guidelineFiles !== false)
        checkStringArray(issues, 'ai.review.guidelineFiles', review.guidelineFiles)

      if (review.pathInstructions !== undefined) {
        if (!Array.isArray(review.pathInstructions)) {
          issues.push({
            path: 'ai.review.pathInstructions',
            message: `expected an array, got ${quote(review.pathInstructions)}`,
          })
        }
        else {
          review.pathInstructions.forEach((entry: unknown, index: number) => {
            const base = `ai.review.pathInstructions[${index}]`
            if (!isPlainObject(entry)) {
              issues.push({ path: base, message: `expected an object, got ${quote(entry)}` })
              return
            }
            for (const key of ['path', 'instructions'] as const) {
              if (typeof entry[key] !== 'string' || !entry[key].trim())
                issues.push({ path: `${base}.${key}`, message: `expected a non-empty string, got ${quote(entry[key])}` })
            }
          })
        }
      }
    }
  }

  checkNumber(issues, 'ai.review.maxPasses', ai.review?.maxPasses, { min: 1, integer: true })
  checkNumber(issues, 'ai.review.maxLookups', ai.review?.maxLookups, { min: 0, integer: true })
  checkNumber(issues, 'ai.maxTokensPerRun', ai.maxTokensPerRun, { min: 1, integer: true })
  if (ai.testCommand !== undefined && (typeof ai.testCommand !== 'string' || !ai.testCommand.trim()))
    issues.push({ path: 'ai.testCommand', message: `expected a non-empty string, got ${quote(ai.testCommand)}` })
  checkNumber(issues, 'ai.maxInputTokensPerRun', ai.maxInputTokensPerRun, { min: 1, integer: true })

  const provider = ai.provider ?? (typeof ai.model === 'string' ? providerOfModel(ai.model) : undefined)
  if (ai.apiKeyEnv !== undefined && !provider)
    issues.push({ path: 'ai.apiKeyEnv', message: 'needs `ai.provider`, so that the key is not sent to another vendor' })
  if (typeof ai.model === 'string' && provider !== 'anthropic' && Object.hasOwn(MODEL_ALIASES, ai.model.toLowerCase().trim()))
    issues.push({ path: 'ai.model', message: `${quote(ai.model)} is an alias for an Anthropic model; ${provider} needs a concrete model ID` })
}

function validateRegistries(issues: ConfigIssue[], config: BuddyConfig): void {
  const registries = config.registries
  if (registries === undefined)
    return
  if (!isPlainObject(registries)) {
    issues.push({ path: 'registries', message: `expected an object, got ${quote(registries)}` })
    return
  }

  validateDockerRegistries(issues, registries.docker)
  checkUrl(issues, 'registries.npm', registries.npm)
  checkUrl(issues, 'registries.composer', registries.composer)

  if (registries.npmScopes !== undefined) {
    if (!isPlainObject(registries.npmScopes)) {
      issues.push({ path: 'registries.npmScopes', message: `expected an object keyed by scope, got ${quote(registries.npmScopes)}` })
      return
    }
    for (const [scope, url] of Object.entries(registries.npmScopes)) {
      if (!scope.startsWith('@'))
        issues.push({ path: `registries.npmScopes.${scope}`, message: `scope keys must start with "@", got ${quote(scope)}` })
      checkUrl(issues, `registries.npmScopes.${scope}`, url)
    }
  }
}

function validateSecurity(issues: ConfigIssue[], config: BuddyConfig): void {
  const security = config.security
  if (security === undefined)
    return
  if (!isPlainObject(security)) {
    issues.push({ path: 'security', message: `expected an object, got ${quote(security)}` })
    return
  }

  for (const key of ['enabled', 'prioritize'] as const) {
    const value = security[key]
    if (value !== undefined && typeof value !== 'boolean')
      issues.push({ path: `security.${key}`, message: `expected a boolean, got ${quote(value)}` })
  }
  if (security.label !== undefined && (typeof security.label !== 'string' || !security.label.trim()))
    issues.push({ path: 'security.label', message: `expected a non-empty string, got ${quote(security.label)}` })

  checkEnum(issues, 'security.minimumSeverity', security.minimumSeverity, SEVERITIES)
}

function validateSchedules(issues: ConfigIssue[], config: BuddyConfig): void {
  if (config.schedule !== undefined) {
    if (!isPlainObject(config.schedule)) {
      issues.push({ path: 'schedule', message: `expected an object, got ${quote(config.schedule)}` })
    }
    else {
      checkCron(issues, 'schedule.cron', config.schedule.cron)
      checkTimezone(issues, 'schedule.timezone', config.schedule.timezone)
    }
  }

  const workflows = config.workflows
  if (workflows === undefined)
    return
  if (!isPlainObject(workflows)) {
    issues.push({ path: 'workflows', message: `expected an object, got ${quote(workflows)}` })
    return
  }

  if (workflows.enabled !== undefined && typeof workflows.enabled !== 'boolean')
    issues.push({ path: 'workflows.enabled', message: `expected a boolean, got ${quote(workflows.enabled)}` })

  if (workflows.outputDir !== undefined && (typeof workflows.outputDir !== 'string' || !workflows.outputDir.trim()))
    issues.push({ path: 'workflows.outputDir', message: `expected a non-empty string, got ${quote(workflows.outputDir)}` })

  const custom = workflows.custom
  if (custom === undefined)
    return
  if (!Array.isArray(custom)) {
    issues.push({ path: 'workflows.custom', message: `expected an array, got ${quote(custom)}` })
    return
  }
  custom.forEach((workflow, index) => {
    const base = `workflows.custom[${index}]`
    if (!isPlainObject(workflow)) {
      issues.push({ path: base, message: `expected an object, got ${quote(workflow)}` })
      return
    }
    if (typeof workflow.name !== 'string' || !workflow.name.trim())
      issues.push({ path: `${base}.name`, message: `expected a non-empty string, got ${quote(workflow.name)}` })
    if (workflow.schedule === undefined)
      issues.push({ path: `${base}.schedule`, message: 'a custom workflow needs a cron schedule' })
    else
      checkCron(issues, `${base}.schedule`, workflow.schedule)
    checkEnum(issues, `${base}.strategy`, workflow.strategy, UPDATE_STRATEGIES)
    if (workflow.autoMerge !== undefined && typeof workflow.autoMerge !== 'boolean')
      issues.push({ path: `${base}.autoMerge`, message: `expected a boolean, got ${quote(workflow.autoMerge)}` })
    checkStringArray(issues, `${base}.reviewers`, workflow.reviewers)
    checkStringArray(issues, `${base}.assignees`, workflow.assignees)
    checkStringArray(issues, `${base}.labels`, workflow.labels)
  })
}

function validateReleaseNotes(issues: ConfigIssue[], config: BuddyConfig): void {
  const releaseNotes = config.releaseNotes
  if (releaseNotes === undefined)
    return
  if (!isPlainObject(releaseNotes)) {
    issues.push({ path: 'releaseNotes', message: `expected an object, got ${quote(releaseNotes)}` })
    return
  }

  for (const key of ['enabled', 'sanitizeReferences', 'includeCompareLinks'] as const) {
    const value = releaseNotes[key]
    if (value !== undefined && typeof value !== 'boolean')
      issues.push({ path: `releaseNotes.${key}`, message: `expected a boolean, got ${quote(value)}` })
  }
  checkNumber(issues, 'releaseNotes.maxReleases', releaseNotes.maxReleases, { min: 1, integer: true })
  checkNumber(issues, 'releaseNotes.maxBodyLength', releaseNotes.maxBodyLength, { min: 1, integer: true })
}

function validateDashboard(issues: ConfigIssue[], config: BuddyConfig): void {
  const dashboard = config.dashboard
  if (dashboard === undefined)
    return
  if (!isPlainObject(dashboard)) {
    issues.push({ path: 'dashboard', message: `expected an object, got ${quote(dashboard)}` })
    return
  }

  for (const key of [
    'enabled',
    'pin',
    'includePackageJson',
    'includeDependencyFiles',
    'includeGitHubActions',
    'showOpenPRs',
    'showDetectedDependencies',
    'showDeprecatedDependencies',
  ] as const) {
    const value = dashboard[key]
    if (value !== undefined && typeof value !== 'boolean')
      issues.push({ path: `dashboard.${key}`, message: `expected a boolean, got ${quote(value)}` })
  }

  checkStringArray(issues, 'dashboard.labels', dashboard.labels)
  checkStringArray(issues, 'dashboard.assignees', dashboard.assignees)
  checkNumber(issues, 'dashboard.issueNumber', dashboard.issueNumber, { min: 1, integer: true })

  if (dashboard.title !== undefined && (typeof dashboard.title !== 'string' || !dashboard.title.trim()))
    issues.push({ path: 'dashboard.title', message: `expected a non-empty string, got ${quote(dashboard.title)}` })

  if (dashboard.bodyTemplate !== undefined && typeof dashboard.bodyTemplate !== 'string')
    issues.push({ path: 'dashboard.bodyTemplate', message: `expected a string, got ${quote(dashboard.bodyTemplate)}` })
}

function validateNotifications(issues: ConfigIssue[], config: BuddyConfig): void {
  const notifications = config.notifications
  if (notifications === undefined)
    return
  if (!isPlainObject(notifications)) {
    issues.push({ path: 'notifications', message: `expected an object, got ${quote(notifications)}` })
    return
  }

  // An `events` filter naming an event that does not exist subscribes to
  // nothing: the sink is built, the credential is read, and every
  // notification is silently dropped. `EVENT_NAMES` exists for exactly this
  // check.
  const checkEvents = (path: string, events: unknown): void => {
    if (events === undefined)
      return
    if (!Array.isArray(events)) {
      issues.push({ path, message: `expected an array of event names, got ${quote(events)}` })
      return
    }
    events.forEach((event, index) => {
      checkEnum(issues, `${path}[${index}]`, event, EVENT_NAMES)
    })
  }

  for (const channel of ['slack', 'discord'] as const) {
    const target = notifications[channel]
    if (target === undefined)
      continue
    if (!isPlainObject(target)) {
      issues.push({ path: `notifications.${channel}`, message: `expected an object, got ${quote(target)}` })
      continue
    }
    checkEnvName(issues, `notifications.${channel}.webhookEnv`, target.webhookEnv)
    checkEvents(`notifications.${channel}.events`, target.events)
  }

  const webhooks = notifications.webhooks
  if (webhooks === undefined)
    return
  if (!Array.isArray(webhooks)) {
    issues.push({ path: 'notifications.webhooks', message: `expected an array, got ${quote(webhooks)}` })
    return
  }
  webhooks.forEach((webhook, index) => {
    const base = `notifications.webhooks[${index}]`
    if (!isPlainObject(webhook)) {
      issues.push({ path: base, message: `expected an object, got ${quote(webhook)}` })
      return
    }
    if (webhook.url === undefined)
      issues.push({ path: `${base}.url`, message: 'a webhook needs a url' })
    else
      checkUrl(issues, `${base}.url`, webhook.url)
    checkEnvName(issues, `${base}.secretEnv`, webhook.secretEnv)
    checkEvents(`${base}.events`, webhook.events)
  })
}

const GATE_MODES = ['off', 'warning', 'error'] as const
const REPORT_PERIODS = ['7d', '30d', '90d'] as const

function validateGates(issues: ConfigIssue[], config: BuddyConfig): void {
  const gates = config.gates
  if (gates === undefined)
    return
  if (!isPlainObject(gates)) {
    issues.push({ path: 'gates', message: `expected an object, got ${quote(gates)}` })
    return
  }

  checkEnum(issues, 'gates.titleFormat', gates.titleFormat, GATE_MODES)
  checkEnum(issues, 'gates.linkedIssue', gates.linkedIssue, GATE_MODES)

  if (gates.description !== undefined) {
    if (!isPlainObject(gates.description)) {
      issues.push({ path: 'gates.description', message: `expected an object, got ${quote(gates.description)}` })
    }
    else {
      checkEnum(issues, 'gates.description.mode', gates.description.mode, GATE_MODES)
      checkStringArray(issues, 'gates.description.requireSections', gates.description.requireSections)
    }
  }

  if (gates.dependencyGate !== undefined) {
    if (!isPlainObject(gates.dependencyGate)) {
      issues.push({ path: 'gates.dependencyGate', message: `expected an object, got ${quote(gates.dependencyGate)}` })
    }
    else {
      checkEnum(issues, 'gates.dependencyGate.mode', gates.dependencyGate.mode, GATE_MODES)
      checkStringArray(issues, 'gates.dependencyGate.licenseAllowlist', gates.dependencyGate.licenseAllowlist)
      for (const key of ['blockVulnerable', 'blockDeprecated', 'blockEol'] as const) {
        const value = gates.dependencyGate[key]
        if (value !== undefined && typeof value !== 'boolean')
          issues.push({ path: `gates.dependencyGate.${key}`, message: `expected a boolean, got ${quote(value)}` })
      }
    }
  }

  if (gates.custom !== undefined) {
    if (!Array.isArray(gates.custom)) {
      issues.push({ path: 'gates.custom', message: `expected an array of assertions, got ${quote(gates.custom)}` })
    }
    else {
      gates.custom.forEach((entry, index) => {
        const base = `gates.custom[${index}]`
        if (!isPlainObject(entry)) {
          issues.push({ path: base, message: `expected an object, got ${quote(entry)}` })
          return
        }
        if (typeof entry.name !== 'string' || !entry.name.trim())
          issues.push({ path: `${base}.name`, message: `expected a non-empty string, got ${quote(entry.name)}` })
        if (typeof entry.assertion !== 'string' || !entry.assertion.trim())
          issues.push({ path: `${base}.assertion`, message: `expected a non-empty string, got ${quote(entry.assertion)}` })
        checkEnum(issues, `${base}.mode`, entry.mode, GATE_MODES)
      })
    }
  }
}

function validateReports(issues: ConfigIssue[], config: BuddyConfig): void {
  const reports = config.reports
  if (reports === undefined)
    return
  if (!isPlainObject(reports)) {
    issues.push({ path: 'reports', message: `expected an object, got ${quote(reports)}` })
    return
  }

  if (reports.enabled !== undefined && typeof reports.enabled !== 'boolean')
    issues.push({ path: 'reports.enabled', message: `expected a boolean, got ${quote(reports.enabled)}` })
  checkEnum(issues, 'reports.period', reports.period, REPORT_PERIODS)
  if (reports.prompt !== undefined && typeof reports.prompt !== 'string')
    issues.push({ path: 'reports.prompt', message: `expected a string, got ${quote(reports.prompt)}` })
  if (reports.title !== undefined && typeof reports.title !== 'string')
    issues.push({ path: 'reports.title', message: `expected a string, got ${quote(reports.title)}` })
  checkStringArray(issues, 'reports.labels', reports.labels)
}

function validateIssues(issues: ConfigIssue[], config: BuddyConfig): void {
  const issueConfig = config.issues
  if (issueConfig === undefined)
    return
  if (!isPlainObject(issueConfig)) {
    issues.push({ path: 'issues', message: `expected an object, got ${quote(issueConfig)}` })
    return
  }

  for (const key of ['quickLinks', 'dependencyContext'] as const) {
    const value = issueConfig[key]
    if (value !== undefined && typeof value !== 'boolean')
      issues.push({ path: `issues.${key}`, message: `expected a boolean, got ${quote(value)}` })
  }
}

/**
 * Render validation issues as a single multi-line, human-readable block.
 *
 * @param issues - Issues from {@link validateConfig}
 * @returns Formatted message, one issue per line
 */
export function formatConfigIssues(issues: readonly ConfigIssue[]): string {
  return issues.map(issue => `  • ${issue.path}: ${issue.message}`).join('\n')
}

/**
 * Validate a configuration and throw when anything is wrong.
 *
 * @param config - Configuration to check
 * @throws {ConfigurationError} Listing every issue found
 */
export function assertValidConfig(config: BuddyConfig): void {
  const issues = validateConfig(config)
  if (issues.length === 0)
    return

  throw new ConfigurationError(
    `Invalid buddy configuration (${issues.length} issue${issues.length === 1 ? '' : 's'}):\n${formatConfigIssues(issues)}`,
    issues[0].path,
  )
}
