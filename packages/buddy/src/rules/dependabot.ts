import type { PackageRule, RuleEcosystem } from './engine'
import { isExactName } from './engine'

/** Dependabot's ecosystem names that map onto one of Buddy's. */
const ECOSYSTEMS: Record<string, RuleEcosystem> = {
  'bun': 'npm',
  'bundler': 'ruby',
  'cargo': 'rust',
  'composer': 'composer',
  'docker': 'docker',
  'github-actions': 'github-actions',
  'gomod': 'go',
  'npm': 'npm',
  'pip': 'python',
  'uv': 'python',
}

/** Dependabot's intervals, most frequent first, and the preset closest to each. */
const PRESET_BY_INTERVAL = [
  ['daily', 'high-frequency'],
  ['weekly', 'standard'],
  ['monthly', 'minimal'],
  ['quarterly', 'minimal'],
  ['semiannually', 'minimal'],
  ['yearly', 'minimal'],
] as const

/** Intervals longer than Buddy's least frequent preset. */
const RARE_INTERVALS = new Set(['quarterly', 'semiannually', 'yearly'])

const MINUTES_PER_DAY = 24 * 60

/** Settings that are converted, or ask for what Buddy does anyway. */
const HANDLED_KEYS = new Set([
  'assignees',
  'cooldown',
  'directories',
  'directory',
  'groups',
  'ignore',
  'labels',
  'open-pull-requests-limit',
  'package-ecosystem',
  'reviewers',
  'schedule',
])

/** What to do about settings that have no equivalent. */
const ADVICE: Record<string, string> = {
  'allow': 'Buddy updates every dependency that is not ignored',
  'commit-message': 'set pullRequest.titleFormat and pullRequest.commitMessageFormat instead',
  'open-pull-requests-limit': 'maxPRsPerRun limits how many are opened per run instead',
  'registries': 'put credentials in .npmrc or the registries setting instead',
  'target-branch': 'set repository.baseBranch instead',
}

/** What a `dependabot.yml` amounts to in Buddy's terms. */
export interface DependabotConversion {
  /** Packages that are never updated */
  ignore: string[]
  rules: PackageRule[]
  labels: string[]
  reviewers: string[]
  assignees: string[]
  /** Workflow preset closest to the most frequent schedule */
  preset?: string
  /** Settings that have no equivalent, described for a person */
  incompatible: string[]
}

type Entry = Record<string, unknown>

function isEntry(value: unknown): value is Entry {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function entries(value: unknown): Entry[] {
  return Array.isArray(value) ? value.filter(isEntry) : []
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string') : []
}

/** `version-update:semver-major` and `major` alike. */
function updateTypes(value: unknown): NonNullable<PackageRule['matchUpdateTypes']> {
  return (['major', 'minor', 'patch'] as const)
    .filter(type => strings(value).some(item => item === type || item === `version-update:semver-${type}`))
}

/**
 * Convert a parsed `dependabot.yml`.
 *
 * Dependabot configures each directory and ecosystem apart, while Buddy applies
 * labels and reviewers to every pull request, so those are combined.
 *
 * @param config - The parsed file
 * @returns The equivalent settings, and what has none
 * @example
 * ```ts
 * const { ignore, rules } = convertDependabotConfig(Bun.YAML.parse(source))
 * ```
 */
export function convertDependabotConfig(config: unknown): DependabotConversion {
  const updates = isEntry(config) ? entries(config.updates) : []
  const ignore = new Set<string>()
  const rules: PackageRule[] = []
  const incompatible = new Set<string>()
  const report = (key: string): void => {
    incompatible.add(ADVICE[key] ? `${key}: ${ADVICE[key]}` : `${key}: has no equivalent`)
  }

  for (const key of Object.keys(isEntry(config) ? config : {})) {
    if (key !== 'version' && key !== 'updates')
      report(key)
  }

  for (const update of updates) {
    const name = String(update['package-ecosystem'] ?? '')
    const ecosystem = ECOSYSTEMS[name]
    if (name && !ecosystem) {
      // Its rules would otherwise apply to everything Buddy does support.
      incompatible.add(`package-ecosystem: ${name} is not supported`)
      continue
    }
    const files = directoryScope(update, updates)
    const scope: PackageRule = { ...(ecosystem ? { matchEcosystems: [ecosystem] } : {}), ...(files ? { matchFiles: files } : {}) }
    if (!files && directoriesOf(update).some(directory => directory !== '/'))
      incompatible.add(`directory: Buddy looks for ${name} in the whole repository; leave parts out with packages.ignorePaths`)

    for (const entry of entries(update.ignore)) {
      const dependency = entry['dependency-name']
      const types = updateTypes(entry['update-types'])
      if (entry.versions !== undefined)
        incompatible.add(`ignore: the versions of ${String(dependency ?? 'every package')} to skip`)
      else if (types.length > 0)
        rules.push({ ...scope, ...(typeof dependency === 'string' ? { matchPackages: [dependency] } : {}), matchUpdateTypes: types, enabled: false })
      else if (typeof dependency === 'string' && isExactName(dependency) && !files)
        ignore.add(dependency)
      else if (typeof dependency === 'string')
        rules.push({ ...scope, matchPackages: [dependency], enabled: false })
    }

    // Dependabot puts a dependency in the first group that matches, while the
    // last matching rule wins here.
    const groups = Object.entries(isEntry(update.groups) ? update.groups : {}).filter((item): item is [string, Entry] => isEntry(item[1]))
    for (const [groupName, group] of groups.reverse()) {
      const patterns = strings(group.patterns)
      const excluded = strings(group['exclude-patterns']).map(pattern => `!${pattern}`)
      const types = updateTypes(group['update-types'])
      const depTypes = { production: 'dependencies', development: 'devDependencies' }[String(group['dependency-type'])]
      rules.push({
        ...scope,
        ...(patterns.length > 0 || excluded.length > 0 ? { matchPackages: [...(patterns.length > 0 ? patterns : ['*']), ...excluded] } : {}),
        ...(types.length > 0 ? { matchUpdateTypes: types } : {}),
        ...(depTypes ? { matchDepTypes: [depTypes] } : {}),
        groupName,
      })
    }

    rules.push(...cooldownRules(update.cooldown, scope))

    // Zero is how Dependabot is told to open security updates only.
    if (update['open-pull-requests-limit'] === 0 && ecosystem) {
      rules.push({ ...scope, enabled: false })
      incompatible.add(`open-pull-requests-limit: 0 turned ${name} updates off, security fixes included; \`buddy audit\` still reports those`)
    }
    else if (update['open-pull-requests-limit'] !== undefined) {
      report('open-pull-requests-limit')
    }

    for (const key of Object.keys(update)) {
      if (!HANDLED_KEYS.has(key))
        report(key)
    }
    const interval = isEntry(update.schedule) ? String(update.schedule.interval) : ''
    if (RARE_INTERVALS.has(interval))
      incompatible.add(`schedule: ${interval} is less often than any preset; edit the cron lines in the generated workflow`)
    else if (interval === 'cron')
      incompatible.add('schedule: put your cronjob in the generated workflow')
  }

  const combined = (key: string): string[] => [...new Set(updates.flatMap(update => strings(update[key])))]
  const intervals = new Set(updates.map(update => isEntry(update.schedule) ? update.schedule.interval : undefined))
  const preset = PRESET_BY_INTERVAL.find(([interval]) => intervals.has(interval))?.[1]
    ?? (intervals.size > 0 && !intervals.has(undefined) ? 'standard' : undefined)

  return {
    ignore: [...ignore],
    rules,
    labels: combined('labels'),
    reviewers: combined('reviewers'),
    assignees: combined('assignees'),
    ...(preset ? { preset } : {}),
    incompatible: [...incompatible],
  }
}

/** The directories an update block covers. */
function directoriesOf(update: Entry): string[] {
  return [update.directory, ...strings(update.directories)]
    .filter(directory => typeof directory === 'string')
    .map(directory => `/${directory.replace(/^\/+|\/+$/g, '')}`)
}

/**
 * Files a block's rules are limited to, when another block for the same
 * ecosystem says something else about other directories.
 */
function directoryScope(update: Entry, updates: Entry[]): string[] | undefined {
  const siblings = updates.filter(other => other !== update && other['package-ecosystem'] === update['package-ecosystem'])
  // GitHub keeps workflows in one place, whatever the directory says.
  if (siblings.length === 0 || update['package-ecosystem'] === 'github-actions')
    return undefined

  const own = directoriesOf(update)
  if (own.length === 0)
    return undefined
  // The root block covers workspaces too, but not what has a block of its own.
  const elsewhere = siblings.flatMap(directoriesOf).filter(directory => directory !== '/' && !own.includes(directory))
  return own.flatMap(directory => directory === '/'
    ? ['**', ...elsewhere.map(other => `!${other.slice(1)}/**`)]
    : [`${directory.slice(1)}/**`])
}

/** `cooldown`, which waits a number of days after a release, as rules. */
function cooldownRules(cooldown: unknown, scope: PackageRule): PackageRule[] {
  if (!isEntry(cooldown))
    return []

  const included = strings(cooldown.include)
  const excluded = strings(cooldown.exclude).map(pattern => `!${pattern}`)
  const base: PackageRule = {
    ...scope,
    ...(included.length > 0 || excluded.length > 0 ? { matchPackages: [...(included.length > 0 ? included : ['*']), ...excluded] } : {}),
  }
  const waits = (key: string, extra: PackageRule = {}): PackageRule[] => {
    const days = Number(cooldown[key])
    return days > 0 ? [{ ...base, ...extra, minimumReleaseAge: days * MINUTES_PER_DAY }] : []
  }
  // The more specific waits come last, where they win.
  return [
    ...waits('default-days'),
    ...(['major', 'minor', 'patch'] as const).flatMap(type => waits(`semver-${type}-days`, { matchUpdateTypes: [type] })),
  ]
}
