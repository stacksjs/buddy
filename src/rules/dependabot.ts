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
] as const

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

  for (const update of updates) {
    const name = String(update['package-ecosystem'] ?? '')
    const ecosystem = ECOSYSTEMS[name]
    if (name && !ecosystem) {
      // Its rules would otherwise apply to everything Buddy does support.
      incompatible.add(`package-ecosystem: ${name} is not supported`)
      continue
    }
    const scope = ecosystem ? { matchEcosystems: [ecosystem] } : {}

    for (const entry of entries(update.ignore)) {
      const dependency = entry['dependency-name']
      const types = updateTypes(entry['update-types'])
      if (entry.versions !== undefined)
        incompatible.add(`ignore: the versions of ${String(dependency ?? 'every package')} to skip`)
      else if (types.length > 0)
        rules.push({ ...scope, ...(typeof dependency === 'string' ? { matchPackages: [dependency] } : {}), matchUpdateTypes: types, enabled: false })
      else if (typeof dependency === 'string' && isExactName(dependency))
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

    if (update.allow !== undefined)
      incompatible.add('allow: Buddy updates every dependency that is not ignored')
    if (update['target-branch'] !== undefined)
      incompatible.add('target-branch: set repository.baseBranch instead')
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
