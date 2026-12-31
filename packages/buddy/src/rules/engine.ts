import type { PackageUpdate } from '../types'
import { createPathMatcher } from '../utils/globs'
import { satisfiesRange } from '../utils/helpers'
import { matchesSchedule } from './schedule'

/** Ecosystems a rule can match on. */
export type RuleEcosystem = 'npm' | 'composer' | 'github-actions' | 'docker' | 'pkgx' | 'zig' | 'python' | 'rust' | 'go' | 'ruby'

/** A conditional override applied to matching updates. */
export interface PackageRule {
  // Matchers — all present matchers must match (AND within a rule)
  /** Package names or globs */
  matchPackages?: string[]
  matchEcosystems?: RuleEcosystem[]
  matchDepTypes?: string[]
  matchUpdateTypes?: Array<'major' | 'minor' | 'patch'>
  /** Globs on the manifest path, for monorepo directories */
  matchFiles?: string[]
  /**
   * Semver range the *currently installed* version must satisfy.
   *
   * Lets a rule target a version series rather than a package — holding back
   * everything still on `<2.0.0` while letting the rest through.
   */
  matchCurrentVersion?: string

  // Effects
  /** `false` drops matching updates entirely */
  enabled?: boolean
  strategy?: 'major' | 'minor' | 'patch' | 'all'
  groupName?: string
  labels?: string[]
  reviewers?: string[]
  assignees?: string[]
  autoMerge?: boolean
  /** Minutes a version must have been published, overriding the global */
  minimumReleaseAge?: number
  /** Ordering within the per-run PR cap; higher goes first */
  prPriority?: number
  /** Attempt the migration for matching majors, overriding the global */
  autoMigrate?: boolean
  /**
   * Cron expression describing when these updates may be proposed.
   *
   * Every field but the minute restricts the window: `* * * * 6,0` holds
   * updates back on a weekday run and releases them on a weekend one, and
   * `* 0-5 * * *` releases them before six in the morning.
   *
   * With `enabled: false` it is the opposite, a freeze: matching updates are
   * dropped inside the window and proposed outside it.
   */
  schedule?: string
  /** IANA time zone `schedule` is written in (default: the runner's) */
  scheduleTimezone?: string
}

/** The effects that survived rule evaluation for one update. */
export interface ResolvedEffects {
  enabled: boolean
  /** Outside its `schedule`: not to be proposed or merged now, but still wanted */
  isHeld?: boolean
  strategy?: PackageRule['strategy']
  groupName?: string
  labels: string[]
  reviewers: string[]
  assignees: string[]
  autoMerge?: boolean
  minimumReleaseAge?: number
  prPriority: number
  autoMigrate?: boolean
}

/**
 * Match a package name against glob patterns where `*` crosses `/`.
 *
 * Package names are identifiers (`@types/node`, `actions/checkout`), not file
 * paths, so `matchPackages: ['*']` must match scoped and slashed names too.
 * Leading `!` negates a pattern.
 */
/**
 * Linear-time glob matcher where `*` matches any sequence (including `/`)
 * and `?` matches any single character. Avoids regex backtracking (ReDoS).
 */
function matchPackageGlob(pattern: string, value: string): boolean {
  let p = 0
  let v = 0
  let starIdx = -1
  let matchIdx = 0

  while (v < value.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === value[v])) {
      p++
      v++
    }
    else if (p < pattern.length && pattern[p] === '*') {
      while (p < pattern.length && pattern[p] === '*')
        p++
      starIdx = p - 1
      matchIdx = v
    }
    else if (starIdx !== -1) {
      p = starIdx + 1
      matchIdx++
      v = matchIdx
    }
    else {
      return false
    }
  }

  while (p < pattern.length && pattern[p] === '*')
    p++

  return p === pattern.length
}

function matchesPackagePatterns(patterns: string[], name: string): boolean {
  const positives: string[] = []
  const negatives: string[] = []

  for (const raw of patterns) {
    const pattern = raw.trim()
    if (!pattern)
      continue
    if (pattern.startsWith('!')) {
      const negated = pattern.slice(1).trim()
      if (negated)
        negatives.push(negated)
    }
    else {
      positives.push(pattern)
    }
  }

  if (positives.length > 0 && !positives.some(pattern => matchPackageGlob(pattern, name)))
    return false
  if (negatives.some(pattern => matchPackageGlob(pattern, name)))
    return false
  return positives.length > 0 || negatives.length > 0
}

/**
 * Whether a package pattern can only ever match one name.
 *
 * @param pattern - Entry of a rule's `matchPackages`
 */
export function isExactName(pattern: string): boolean {
  return !/[*?!{}[\]]/.test(pattern)
}

/** Which ecosystem an update belongs to, inferred from its file and type. */
export function ecosystemOf(update: Pick<PackageUpdate, 'dependencyType' | 'file'>): RuleEcosystem {
  if (update.dependencyType === 'github-actions')
    return 'github-actions'
  if (update.dependencyType === 'docker-image')
    return 'docker'
  if (update.dependencyType === 'zig-dependencies')
    return 'zig'
  if (update.dependencyType === 'catalog')
    return 'npm'
  if (update.dependencyType === 'python' || update.dependencyType === 'rust'
    || update.dependencyType === 'go' || update.dependencyType === 'ruby') {
    return update.dependencyType
  }
  const normalizedFile = update.file.replaceAll('\\', '/')
  const baseName = normalizedFile.split('/').pop() ?? ''
  if (baseName === 'composer.json' || baseName === 'composer.lock')
    return 'composer'
  if (baseName === 'package.json'
    || baseName === 'pnpm-workspace.yaml'
    || baseName === 'pnpm-workspace.yml') {
    return 'npm'
  }

  return 'pkgx'
}

/**
 * Whether a rule is about an update, whatever its `schedule` says.
 *
 * Matchers combine with AND, so a rule with several matchers is a
 * conjunction. An absent matcher is not a wildcard match on its own — a rule
 * with no matchers at all matches everything, which is why config validation
 * asks for an explicit `matchPackages: ['*']` rather than accepting silence.
 *
 * @param rule - Rule to test
 * @param update - Update to test against
 */
export function ruleMatches(rule: PackageRule, update: PackageUpdate): boolean {
  if (rule.matchPackages?.length) {
    if (!matchesPackagePatterns(rule.matchPackages, update.name))
      return false
  }

  if (rule.matchEcosystems?.length && !rule.matchEcosystems.includes(ecosystemOf(update)))
    return false

  if (rule.matchDepTypes?.length && !rule.matchDepTypes.includes(update.dependencyType))
    return false

  if (rule.matchUpdateTypes?.length && !rule.matchUpdateTypes.includes(update.updateType))
    return false

  if (rule.matchFiles?.length) {
    const matcher = createPathMatcher(rule.matchFiles)
    if (!matcher.matches(update.file))
      return false
  }

  if (rule.matchCurrentVersion && !currentVersionMatches(update.currentVersion, rule.matchCurrentVersion))
    return false

  return true
}

/**
 * Whether an installed version satisfies a rule's range.
 *
 * Declared versions carry range operators (`^1.2.3`, `~2.0`), which are not
 * versions and cannot be tested against a range. Stripping to the concrete
 * floor is what the user means by "packages still on 1.x".
 */
const SEMVER_COMPARATOR_TOKEN = /^(?:(?:>=|<=|>|<|=|\^|~)?v?(?:\d+|x|X|\*)(?:\.(?:\d+|x|X|\*)(?:\.(?:\d+|x|X|\*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?)?|\*)$/

/** Validate semver range syntax before calling Bun.semver.satisfies (which returns true for garbage strings). */
function isValidSemverRange(range: string): boolean {
  const trimmed = range.trim()
  if (!trimmed)
    return false
  const orBranches = trimmed.split('||')
  return orBranches.every((branch) => {
    const tokens = branch.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0)
      return false
    return tokens.every(token => token === '-' || SEMVER_COMPARATOR_TOKEN.test(token))
  })
}

function extractFloorSemver(currentVersion: string): string | null {
  const trimmed = currentVersion.trim()
  if (!trimmed)
    return null
  const firstBranch = trimmed.split('||')[0]?.trim() ?? ''
  const match = firstBranch.match(/(?:^|[\s^~>=<])v?(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(-[0-9A-Za-z.-]+)?/)
  if (!match)
    return null
  const major = match[1]
  const minor = match[2] && /^\d+$/.test(match[2]) ? match[2] : '0'
  const patch = match[3] && /^\d+$/.test(match[3]) ? match[3] : '0'
  const prerelease = match[4] ?? ''
  return `${major}.${minor}.${patch}${prerelease}`
}

function currentVersionMatches(currentVersion: string, range: string): boolean {
  if (!isValidSemverRange(range))
    return false
  const concrete = extractFloorSemver(currentVersion)
  return concrete ? satisfiesRange(concrete, range) : false
}

/**
 * Resolve the effects that apply to an update.
 *
 * Rules are evaluated in order and later matches override earlier ones on a
 * per-field basis, which is what lets a broad rule set a default and a narrow
 * one refine it. List effects accumulate rather than replace, because a
 * package matching both a "security" and a "frontend" rule should carry both
 * labels rather than whichever happened to be last.
 *
 * @param update - Update to resolve
 * @param rules - Rules in configuration order
 * @param now - Instant to evaluate a rule's `schedule` against (default: now)
 * @returns The merged effects
 * @example
 * ```ts
 * const effects = resolveRuleEffects(update, config.packages.rules)
 * if (!effects.enabled)
 *   return // rule disabled this update
 * ```
 */
export function resolveRuleEffects(
  update: PackageUpdate,
  rules: PackageRule[] = [],
  now: Date = new Date(),
): ResolvedEffects {
  const effects: ResolvedEffects = {
    enabled: true,
    labels: [],
    reviewers: [],
    assignees: [],
    prPriority: 0,
  }

  for (const rule of rules) {
    if (!ruleMatches(rule, update))
      continue

    if (rule.schedule) {
      const isInWindow = matchesSchedule(rule.schedule, now, rule.scheduleTimezone)
      if (rule.enabled !== false)
        effects.isHeld = !isInWindow
      else if (!isInWindow)
        continue
    }

    if (rule.enabled !== undefined)
      effects.enabled = rule.enabled
    if (rule.strategy !== undefined)
      effects.strategy = rule.strategy
    if (rule.groupName !== undefined)
      effects.groupName = rule.groupName
    if (rule.autoMerge !== undefined)
      effects.autoMerge = rule.autoMerge
    if (rule.minimumReleaseAge !== undefined)
      effects.minimumReleaseAge = rule.minimumReleaseAge
    if (rule.prPriority !== undefined)
      effects.prPriority = rule.prPriority
    if (rule.autoMigrate !== undefined)
      effects.autoMigrate = rule.autoMigrate

    // Accumulated, not replaced: matching two rules should mean both sets of
    // labels and reviewers, not the later one silently winning.
    for (const label of rule.labels ?? []) {
      if (!effects.labels.includes(label))
        effects.labels.push(label)
    }
    for (const reviewer of rule.reviewers ?? []) {
      if (!effects.reviewers.includes(reviewer))
        effects.reviewers.push(reviewer)
    }
    for (const assignee of rule.assignees ?? []) {
      if (!effects.assignees.includes(assignee))
        effects.assignees.push(assignee)
    }
  }

  // Whether a held update may be proposed also depends on what is open already
  // and whether it fixes a vulnerability. That it must not merge does not.
  if (effects.isHeld)
    effects.autoMerge = false

  return effects
}

/**
 * Drop updates a rule disabled, and retarget those a rule constrains.
 *
 * Updates held until their window are returned with `effects.isHeld` set.
 *
 * @param updates - Candidate updates
 * @param rules - Rules in configuration order
 * @returns Updates that survived, each paired with its effects
 */
export function applyRules(
  updates: PackageUpdate[],
  rules: PackageRule[] = [],
  now: Date = new Date(),
): Array<{ update: PackageUpdate, effects: ResolvedEffects }> {
  const result: Array<{ update: PackageUpdate, effects: ResolvedEffects }> = []

  for (const update of updates) {
    const effects = resolveRuleEffects(update, rules, now)
    if (!effects.enabled)
      continue

    // A per-rule strategy narrows what may be proposed for this package,
    // independently of the global strategy.
    if (effects.strategy && !strategyAllows(effects.strategy, update.updateType))
      continue

    result.push({ update, effects })
  }

  return result
}

/**
 * Merge the effects of every update in a group into the group's PR metadata.
 *
 * Conflicting effects resolve conservatively: labels and reviewers union, and
 * auto-merge requires every update in the group to allow it. One package that
 * must not merge unattended has to be able to hold back the whole PR that
 * contains it.
 *
 * @param effects - Effects of each update in the group
 */
export function mergeGroupEffects(effects: ResolvedEffects[]): {
  labels: string[]
  reviewers: string[]
  assignees: string[]
  autoMerge: boolean
  prPriority: number
  autoMigrate: boolean
} {
  const labels = new Set<string>()
  const reviewers = new Set<string>()
  const assignees = new Set<string>()
  let prPriority = effects.length > 0 ? Number.NEGATIVE_INFINITY : 0

  for (const entry of effects) {
    entry.labels.forEach(label => labels.add(label))
    entry.reviewers.forEach(reviewer => reviewers.add(reviewer))
    entry.assignees.forEach(assignee => assignees.add(assignee))
    prPriority = Math.max(prPriority, entry.prPriority)
  }

  return {
    labels: [...labels],
    reviewers: [...reviewers],
    assignees: [...assignees],
    autoMerge: effects.length > 0 && effects.every(entry => entry.autoMerge === true),
    prPriority,
    // Unlike auto-merge, one package opting in is enough: migrating what can
    // be migrated leaves the rest exactly as it would have been.
    autoMigrate: effects.some(entry => entry.autoMigrate === true),
  }
}

/**
 * Whether a strategy permits an update of this type.
 *
 * A strategy names the greatest semver impact a run may propose, so each one
 * admits its own update type and everything gentler beneath it. Exported so the
 * global filter in `src/buddy.ts` resolves the same question through the same
 * function — the two carried separate switches once, and disagreed, which made
 * `packages.strategy` and a rule-level `strategy` mean different things.
 *
 * @param strategy - Ceiling on semver impact
 * @param updateType - The impact of the update being considered
 * @returns Whether the update is within the ceiling
 * @example
 * ```ts
 * strategyAllows('minor', 'patch') // true
 * strategyAllows('patch', 'major') // false
 * ```
 */
export function strategyAllows(strategy: NonNullable<PackageRule['strategy']>, updateType: 'major' | 'minor' | 'patch'): boolean {
  switch (strategy) {
    case 'all':
      return true
    case 'major':
      return updateType === 'major'
    case 'minor':
      return updateType === 'minor' || updateType === 'patch'
    case 'patch':
      return updateType === 'patch'
  }
}

/**
 * Compile legacy `packages.groups` into equivalent rules.
 *
 * Keeps existing configurations working unchanged while giving the engine one
 * code path to reason about, rather than two grouping mechanisms that can
 * disagree.
 *
 * @param groups - Legacy group definitions
 */
export function groupsToRules(
  groups: Array<{ name: string, patterns: string[], strategy?: PackageRule['strategy'] }> = [],
): PackageRule[] {
  return groups.map(group => ({
    matchPackages: group.patterns,
    groupName: group.name,
    ...(group.strategy ? { strategy: group.strategy } : {}),
  }))
}
