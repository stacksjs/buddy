import type { PackageRule, RuleEcosystem } from './engine'
import { isExactName } from './engine'
import { expandCron, isCron } from '../scheduler/cron'

/** What converting a Renovate `packageRules` array produced. */
export interface RenovateConversion {
  rules: PackageRule[]
  /** Renovate features with no equivalent, named so they are not lost silently */
  incompatible: string[]
  /** Settings that converted with a caveat worth reading */
  warnings: string[]
}

/** Renovate manager names mapped onto buddy ecosystems. */
const MANAGER_ECOSYSTEMS: Record<string, RuleEcosystem> = {
  'npm': 'npm',
  'bun': 'npm',
  'pnpm': 'npm',
  'yarn': 'npm',
  'composer': 'composer',
  'github-actions': 'github-actions',
  'dockerfile': 'docker',
  'docker-compose': 'docker',
  'docker': 'docker',
  'pip_requirements': 'python',
  'poetry': 'python',
  'pep621': 'python',
  'cargo': 'rust',
  'gomod': 'go',
  'bundler': 'ruby',
  'zig': 'zig',
}

/** Update types Renovate has that buddy does not model. */
const UNSUPPORTED_UPDATE_TYPES = new Set([
  'pin',
  'digest',
  'lockFileMaintenance',
  'rollback',
  'bump',
  'replacement',
  'pinDigest',
])

/**
 * Convert a Renovate regex or prefix matcher into a glob.
 *
 * Renovate's `matchPackagePatterns` are regular expressions; buddy's
 * `matchPackages` are globs. The anchored-prefix form (`^@types/`) is by far
 * the most common and converts exactly. Anything using real regex features is
 * reported rather than mistranslated — a rule that silently matches the wrong
 * packages is worse than one the user has to rewrite.
 */
function patternToGlob(pattern: string): { glob: string, exact: boolean } {
  const trimmed = pattern.trim()
  const hasStart = trimmed.startsWith('^')
  const hasEnd = trimmed.endsWith('$') && !trimmed.endsWith('\\$')
  const core = trimmed.slice(hasStart ? 1 : 0, hasEnd ? -1 : undefined)

  // Only pure literals (plus escaped literal dots `\.` and slashes `\/`)
  // convert losslessly; an unescaped `.` in a regex matches any character.
  if (core.length > 0 && /^(?:[\w@\-/]|\\[./])+$/.test(core)) {
    const literal = core.replace(/\\([./])/g, '$1')
    if (hasStart && hasEnd)
      return { glob: literal, exact: true }
    if (hasStart)
      return { glob: `${literal}*`, exact: true }
    if (hasEnd)
      return { glob: `*${literal}`, exact: true }
    return { glob: `*${literal}*`, exact: true }
  }

  return { glob: trimmed, exact: false }
}

function parseRenovateNameOrRegex(entry: string): { glob: string, exact: boolean, rawPattern?: string } {
  const negated = entry.startsWith('!')
  const body = negated ? entry.slice(1) : entry
  const regexLiteral = /^\/(.+)\/([a-z]*)$/.exec(body)
  if (!regexLiteral)
    return { glob: entry, exact: true }

  const [, inner, flags] = regexLiteral
  if (flags)
    return { glob: entry, exact: false, rawPattern: entry }

  const converted = patternToGlob(inner)
  return {
    ...converted,
    glob: negated ? `!${converted.glob}` : converted.glob,
    rawPattern: entry,
  }
}

const KNOWN_RENOVATE_MATCHER_KEYS = new Set([
  'matchPackageNames',
  'matchPackagePrefixes',
  'matchPackagePatterns',
  'excludePackageNames',
  'excludePackagePrefixes',
  'excludePackagePatterns',
  'matchDepTypes',
  'matchFileNames',
  'matchPaths',
  'matchUpdateTypes',
  'updateTypes',
  'matchManagers',
  'matchCurrentVersion',
  'excludeDepTypes',
  'excludeManagers',
  'excludePaths',
  'excludeFileNames',
])

/** Rule settings that are converted, or only mean something to people. */
const HANDLED_RULE_KEYS = new Set([
  'addLabels',
  'assignees',
  'automerge',
  'description',
  'enabled',
  'groupName',
  'labels',
  'minimumReleaseAge',
  'prPriority',
  'reviewers',
  'schedule',
])

/** Whether a schedule restricts nothing. */
function isAlways(schedule: unknown): boolean {
  return asStringArray(schedule).every(entry => /^(?:at any time|\* \* \* \* \*)$/i.test(entry))
}

/** A schedule that is one cron expression, which is also how Buddy writes one. */
function cronSchedule(schedule: unknown): string | null {
  const [entry, ...others] = asStringArray(schedule)
  return entry && others.length === 0 && !isAlways(entry) && isCron(entry) ? expandCron(entry) : null
}

/** The workflow preset that runs about as often as a schedule allows. */
function closestPreset(schedule: unknown): string {
  const cron = cronSchedule(schedule)
  if (cron)
    return cron.split(/\s+/).slice(2).some(field => field !== '*') ? 'minimal' : 'standard'

  const text = asStringArray(schedule).join(' ').toLowerCase()
  if (text === 'before 6am')
    return 'high-frequency'
  if (/every weekday/.test(text))
    return 'standard'
  return /week|month|quarter|year|(?:mon|tues|wednes|thurs|fri|satur|sun)day/.test(text) ? 'minimal' : 'standard'
}

/**
 * Parse a Renovate duration into minutes.
 *
 * Renovate writes `minimumReleaseAge` as prose (`"3 days"`); buddy counts
 * minutes.
 */
function durationToMinutes(value: unknown): number | null {
  if (typeof value === 'number')
    return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value !== 'string')
    return null

  const match = /^(\d+)\s*(minute|hour|day|week|month|year)s?$/i.exec(value.trim())
  if (!match)
    return null

  const amount = Number(match[1])
  switch (match[2].toLowerCase()) {
    case 'minute': return amount
    case 'hour': return amount * 60
    case 'day': return amount * 60 * 24
    case 'week': return amount * 60 * 24 * 7
    case 'month': return amount * 60 * 24 * 30
    case 'year': return amount * 60 * 24 * 365
    default: return null
  }
}

/**
 * Convert Renovate `packageRules` into buddy `packages.rules`.
 *
 * The mapping is deliberately conservative: a Renovate feature with no
 * equivalent is listed in `incompatible` rather than approximated, and a
 * matcher that converts only loosely produces a warning. A migration that
 * quietly changes which packages a rule governs is worse than one that says
 * what it could not carry over.
 *
 * @param packageRules - The `packageRules` array from a Renovate config
 * @returns Converted rules alongside what did not survive the conversion
 * @example
 * ```ts
 * const { rules, incompatible } = convertRenovateRules(renovate.packageRules)
 * config.packages.rules = rules
 * ```
 */
export function convertRenovateRules(packageRules: unknown): RenovateConversion {
  const rules: PackageRule[] = []
  const incompatible: string[] = []
  const warnings: string[] = []

  if (!Array.isArray(packageRules))
    return { rules, incompatible, warnings }

  packageRules.forEach((raw, index) => {
    if (typeof raw !== 'object' || raw === null)
      return

    const source = raw as Record<string, unknown>
    const rule: PackageRule = {}
    const label = `packageRules[${index}]`

    // -- Matchers ----------------------------------------------------------

    const packages = new Set<string>()

    for (const name of asStringArray(source.matchPackageNames)) {
      const { glob, exact, rawPattern } = parseRenovateNameOrRegex(name)
      packages.add(glob)
      if (!exact)
        warnings.push(`${label}: pattern ${JSON.stringify(rawPattern ?? name)} is a regular expression and was copied verbatim as a glob — check it matches what you expect`)
    }

    for (const prefix of asStringArray(source.matchPackagePrefixes))
      packages.add(`${prefix}*`)

    for (const pattern of asStringArray(source.matchPackagePatterns)) {
      const { glob, exact } = patternToGlob(pattern)
      packages.add(glob)
      if (!exact)
        warnings.push(`${label}: pattern ${JSON.stringify(pattern)} is a regular expression and was copied verbatim as a glob — check it matches what you expect`)
    }

    for (const name of asStringArray(source.excludePackageNames)) {
      const { glob, exact, rawPattern } = parseRenovateNameOrRegex(name)
      packages.add(`!${glob}`)
      if (!exact)
        warnings.push(`${label}: exclusion pattern ${JSON.stringify(rawPattern ?? name)} is a regular expression and was copied verbatim as a glob — check it matches what you expect`)
    }

    for (const prefix of asStringArray(source.excludePackagePrefixes))
      packages.add(`!${prefix}*`)

    for (const pattern of asStringArray(source.excludePackagePatterns)) {
      const { glob, exact } = patternToGlob(pattern)
      packages.add(`!${glob}`)
      if (!exact)
        warnings.push(`${label}: exclusion pattern ${JSON.stringify(pattern)} is a regular expression and was copied verbatim as a glob — check it matches what you expect`)
    }

    if (packages.size > 0)
      rule.matchPackages = [...packages]

    const depTypes = asStringArray(source.matchDepTypes)
    if (depTypes.length > 0)
      rule.matchDepTypes = depTypes

    const files = [...asStringArray(source.matchFileNames), ...asStringArray(source.matchPaths)]
    if (files.length > 0)
      rule.matchFiles = files

    let mustDropToAvoidWidening = false

    const updateTypes = asStringArray(source.matchUpdateTypes ?? source.updateTypes)
    const supported = updateTypes.filter(type => type === 'major' || type === 'minor' || type === 'patch')
    const dropped = updateTypes.filter(type => UNSUPPORTED_UPDATE_TYPES.has(type) || (type !== 'major' && type !== 'minor' && type !== 'patch'))
    if (supported.length > 0)
      rule.matchUpdateTypes = supported as Array<'major' | 'minor' | 'patch'>
    if (dropped.length > 0)
      incompatible.push(`${label}: update types ${dropped.join(', ')} have no equivalent`)
    if (updateTypes.length > 0 && supported.length === 0) {
      mustDropToAvoidWidening = true
      incompatible.push(`${label}: all matchUpdateTypes were unsupported, so the rule was dropped rather than widened to all update types`)
    }

    const managers = asStringArray(source.matchManagers)
    const ecosystems = managers
      .map(manager => MANAGER_ECOSYSTEMS[manager])
      .filter((ecosystem): ecosystem is RuleEcosystem => Boolean(ecosystem))
    if (ecosystems.length > 0)
      rule.matchEcosystems = [...new Set(ecosystems)]

    const unmappedManagers = managers.filter(manager => !MANAGER_ECOSYSTEMS[manager])
    if (unmappedManagers.length > 0)
      incompatible.push(`${label}: managers ${unmappedManagers.join(', ')} are not supported`)
    if (managers.length > 0 && ecosystems.length === 0) {
      mustDropToAvoidWidening = true
      incompatible.push(`${label}: all matchManagers were unsupported, so the rule was dropped rather than widened to all ecosystems`)
    }

    const unsupportedExclusions = ['excludeDepTypes', 'excludeManagers', 'excludePaths', 'excludeFileNames']
      .filter(key => asStringArray(source[key]).length > 0)
    if (unsupportedExclusions.length > 0) {
      mustDropToAvoidWidening = true
      incompatible.push(`${label}: ${unsupportedExclusions.join(', ')} cannot be represented, so the rule was dropped rather than widened`)
    }

    // Drop rules carrying any other unsupported restricting matchers (`excludeUpdateTypes`,
    // `matchDatasources`, `isVulnerabilityAlert`, etc.) rather than widening the rule.
    const unknownRestrictors = Object.keys(source).filter((key) => {
      if (KNOWN_RENOVATE_MATCHER_KEYS.has(key))
        return false
      const val = source[key]
      if (val === undefined || val === null || val === false || (Array.isArray(val) && val.length === 0))
        return false
      return /^(?:match|exclude|is)[A-Z]/.test(key)
    })
    if (unknownRestrictors.length > 0) {
      mustDropToAvoidWidening = true
      incompatible.push(`${label}: unsupported matcher(s) ${unknownRestrictors.join(', ')} cannot be represented, so the rule was dropped rather than widened`)
    }

    if (typeof source.matchCurrentVersion === 'string') {
      const range = source.matchCurrentVersion.trim()
      // The usual ways to write "anything on 0.x", and its opposite.
      const zero = /^(!?)\/\^0(?:\\?\.)?\/i?$/.exec(range)
      if (zero) {
        rule.matchCurrentVersion = zero[1] ? '>=1.0.0' : '<1.0.0'
      }
      else if (/^!?\/.+\/[a-z]*$/.test(range)) {
        mustDropToAvoidWidening = true
        incompatible.push(`${label}: regex matchCurrentVersion ${JSON.stringify(range)} cannot be represented, so the rule was dropped rather than widened`)
      }
      else if (range) {
        rule.matchCurrentVersion = range
      }
    }

    // -- Effects -----------------------------------------------------------

    if (typeof source.enabled === 'boolean')
      rule.enabled = source.enabled

    if (typeof source.groupName === 'string')
      rule.groupName = source.groupName

    if (typeof source.automerge === 'boolean')
      rule.autoMerge = source.automerge

    if (typeof source.prPriority === 'number' && Number.isFinite(source.prPriority))
      rule.prPriority = source.prPriority

    const labels = [...asStringArray(source.labels), ...asStringArray(source.addLabels)]
    if (labels.length > 0)
      rule.labels = [...new Set(labels)]

    const reviewers = asStringArray(source.reviewers)
    if (reviewers.length > 0)
      rule.reviewers = reviewers

    const assignees = asStringArray(source.assignees)
    if (assignees.length > 0)
      rule.assignees = assignees

    const age = durationToMinutes(source.minimumReleaseAge)
    if (age !== null)
      rule.minimumReleaseAge = age
    else if (source.minimumReleaseAge !== undefined)
      warnings.push(`${label}: could not parse minimumReleaseAge ${JSON.stringify(source.minimumReleaseAge)}`)

    // Renovate schedules are cron, which means the same here, or natural
    // language ("after 10pm every weekday"). Translating prose would be
    // guessing.
    const cron = cronSchedule(source.schedule)
    if (cron) {
      const [, hour, ...days] = cron.split(/\s+/)
      // Buddy's workflow has its own hours; a window that never contains a run
      // would hold these updates back for good.
      if (days.some(field => field !== '*'))
        rule.schedule = `* * ${days.join(' ')}`
      warnings.push(`${label}: schedule ${JSON.stringify(source.schedule)} ${rule.schedule ? `became ${JSON.stringify(rule.schedule)}` : 'was dropped'}${hour === '*' ? '' : ', without its hours'} — check that your workflow runs then`)
    }
    else if (source.schedule !== undefined && !isAlways(source.schedule)) {
      incompatible.push(`${label}: schedule ${JSON.stringify(source.schedule)} must be rewritten as a cron expression`)
    }

    const unknownEffects = Object.keys(source).filter(key => !HANDLED_RULE_KEYS.has(key) && !KNOWN_RENOVATE_MATCHER_KEYS.has(key) && !/^(?:match|exclude|is)[A-Z]/.test(key))
    if (unknownEffects.length > 0)
      incompatible.push(`${label}: ${unknownEffects.join(', ')} ${unknownEffects.length === 1 ? 'has' : 'have'} no equivalent`)

    // A rule with no matchers applies to everything, which is almost never
    // what a Renovate rule meant — it usually used a matcher we could not map.
    const hasMatcher = Boolean(
      rule.matchPackages || rule.matchDepTypes || rule.matchFiles
      || rule.matchUpdateTypes || rule.matchEcosystems || rule.matchCurrentVersion,
    )

    if (mustDropToAvoidWidening)
      return

    if (!hasMatcher) {
      if (Object.keys(rule).length > 0)
        incompatible.push(`${label}: no matcher could be converted, so the rule was dropped rather than applied to every package`)
      return
    }

    rules.push(rule)
  })

  return { rules, incompatible, warnings }
}

/** What a whole Renovate config amounts to in Buddy's terms. */
export interface RenovateConfigConversion {
  /** Workflow preset closest to the schedule */
  preset?: string
  /** Rules from `packageRules` and from blocks such as `major` or `npm`, and what they turn off for good */
  packages?: { rules: PackageRule[], ignore: string[] }
  /** Packages in `ignoreDeps` */
  ignore?: string[]
  ignorePaths?: string[]
  minimumReleaseAge?: number
  maxPRsPerRun?: number
  baseBranch?: string
  autoMerge?: { enabled: boolean, strategy: string }
  labels?: string[]
  assignees?: string[]
  reviewers?: string[]
  incompatible: string[]
  warnings: string[]
}

/** Settings that are converted, describe the file, or ask for what Buddy does anyway. */
const HANDLED_KEYS = new Set([
  '$schema',
  'addLabels',
  'assignees',
  'automerge',
  'automergeStrategy',
  'baseBranchPatterns',
  'baseBranches',
  'dependencyDashboard',
  'description',
  'enabled',
  'extends',
  'ignoreDeps',
  'ignorePaths',
  'labels',
  'minimumReleaseAge',
  'packageRules',
  'platformAutomerge',
  'prHourlyLimit',
  'regexManagers',
  'reviewers',
  'schedule',
])

/**
 * Convert a Renovate config.
 *
 * Whatever has no equivalent is listed in `incompatible`, unknown settings
 * included, so that nothing goes missing without a word.
 *
 * @param config - The parsed file
 * @returns The equivalent settings, and what has none
 * @example
 * ```ts
 * const { rules, incompatible } = convertRenovateConfig(Bun.JSON5.parse(source))
 * ```
 */
export function convertRenovateConfig(config: Record<string, unknown>): RenovateConfigConversion {
  const { rules: converted, incompatible, warnings } = convertRenovateRules(config.packageRules)

  // `"major": { "enabled": false }` is a rule about majors, spelled as a block,
  // and `"npm": { … }` one about a manager. `packageRules` outrank both.
  const blocks: PackageRule[] = []
  const handled = new Set(HANDLED_KEYS)
  for (const [key, value] of Object.entries(config)) {
    const matcher = key === 'major' || key === 'minor' || key === 'patch'
      ? { matchUpdateTypes: [key] }
      : Object.hasOwn(MANAGER_ECOSYSTEMS, key) ? { matchManagers: [key] } : null
    if (!matcher || typeof value !== 'object' || value === null)
      continue
    handled.add(key)
    const block = convertRenovateRules([{ ...value, ...matcher }])
    const rename = (note: string): string => note.replace('packageRules[0]', key)
    incompatible.push(...block.incompatible.map(rename))
    warnings.push(...block.warnings.map(rename))
    blocks.push(...block.rules)
  }
  const rules = [...blocks, ...converted]

  if (config.enabled === false)
    incompatible.push('enabled: Renovate is turned off here, while Buddy runs once its workflows are committed')
  if (config.extends)
    incompatible.push('extends: Renovate preset extensions not directly supported')
  if (config.regexManagers)
    incompatible.push('regexManagers: Custom regex managers not supported')

  const result: RenovateConfigConversion = { incompatible, warnings }

  if (config.ignoreDeps)
    result.ignore = asStringArray(config.ignoreDeps)

  if (config.schedule !== undefined) {
    result.preset = closestPreset(config.schedule)
    if (!isAlways(config.schedule))
      warnings.push(`schedule: ${JSON.stringify(config.schedule)} became the closest preset, ${result.preset}. Edit the cron lines in the generated workflow for exact times`)
  }

  const age = durationToMinutes(config.minimumReleaseAge)
  if (age !== null)
    result.minimumReleaseAge = age
  else if (config.minimumReleaseAge)
    warnings.push(`could not parse minimumReleaseAge ${JSON.stringify(config.minimumReleaseAge)}`)

  const ignorePaths = asStringArray(config.ignorePaths)
  if (ignorePaths.length > 0)
    result.ignorePaths = ignorePaths

  if (typeof config.prHourlyLimit === 'number' && config.prHourlyLimit > 0) {
    result.maxPRsPerRun = config.prHourlyLimit
    warnings.push(`prHourlyLimit: became maxPRsPerRun, which counts per run`)
  }

  const branches = asStringArray(config.baseBranchPatterns ?? config.baseBranches)
  if (branches.length === 1 && /^[\w./-]+$/.test(branches[0]!) && !branches[0]!.startsWith('/'))
    result.baseBranch = branches[0]!
  else if (branches.length > 0)
    incompatible.push(`baseBranches: ${branches.join(', ')} — Buddy updates one branch, set in repository.baseBranch`)

  if (typeof config.automerge === 'boolean')
    result.autoMerge = { enabled: config.automerge, strategy: typeof config.automergeStrategy === 'string' ? config.automergeStrategy : 'squash' }

  const labels = [...asStringArray(config.labels), ...asStringArray(config.addLabels)]
  if (labels.length > 0)
    result.labels = labels
  for (const key of ['assignees', 'reviewers'] as const) {
    if (asStringArray(config[key]).length > 0)
      result[key] = asStringArray(config[key])
  }

  const limits: Record<string, string> = {
    prConcurrentLimit: 'maxPRsPerRun limits how many are opened per run instead',
    branchConcurrentLimit: 'maxPRsPerRun limits how many are opened per run instead',
    timezone: 'set scheduleTimezone on a package rule; workflow cron lines are in UTC',
  }
  for (const [key, value] of Object.entries(config)) {
    if (!handled.has(key) && value !== null && value !== false && value !== 0)
      incompatible.push(limits[key] ? `${key}: ${limits[key]}` : `${key}: has no equivalent`)
  }

  // `enabled: false` on a name-only rule is how Renovate spells "ignore", and
  // `packages.ignore` is the more legible home for it. That list holds exact
  // names, and it wins over every rule. So a pattern stays a rule, as does a
  // name that a later rule might enable again.
  const packages: NonNullable<RenovateConfigConversion['packages']> = { rules: [], ignore: [] }
  for (const [index, rule] of rules.entries()) {
    const isPlainIgnore = rule.enabled === false
      && rule.matchPackages?.length
      && rule.matchPackages.every(isExactName)
      && !rules.slice(index + 1).some(later => later.enabled === true)
      && Object.keys(rule).every(key => key === 'enabled' || key === 'matchPackages')

    if (isPlainIgnore)
      packages.ignore.push(...rule.matchPackages!)
    else
      packages.rules.push(rule)
  }
  if (rules.length > 0)
    result.packages = packages

  return result
}

function asStringArray(value: unknown): string[] {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? [trimmed] : []
  }
  if (!Array.isArray(value))
    return []
  return value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map(entry => entry.trim())
}
