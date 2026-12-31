import type { RunContext } from '../run-context'
import type { PackageUpdate, UpdateGroup, UpdateStrategy } from '../types'
import type { PackageRule } from './engine'
import type { ReleaseDate, UpdateCandidate } from './version-policy'
import { createAdvisoryCheck } from '../services/security-advisories'
import { mapWithConcurrency } from '../utils/concurrency'
import { applyRules, ecosystemOf, groupsToRules, mergeGroupEffects, resolveRuleEffects, strategyAllows } from './engine'
import { settleVersion } from './version-policy'

/**
 * Apply `packages.rules` to the candidate updates.
 *
 * Legacy `packages.groups` are compiled into rules first, so grouping has a
 * single code path rather than two mechanisms that can disagree.
 *
 * @param updates - Candidate updates
 * @returns Updates that survived every matching rule
 */
export function applyPackageRules(context: RunContext, updates: PackageUpdate[]): PackageUpdate[] {
  const configured = context.config.packages?.rules ?? []
  const compiled = groupsToRules(context.config.packages?.groups)
  const rules = [...compiled, ...configured]

  if (rules.length === 0)
    return updates

  const applied = applyRules(updates, rules)

  if (applied.length < updates.length)
    context.logger.info(`📋 Package rules dropped ${updates.length - applied.length} update(s)`)

  // Effects are recomputed where they are needed (labels, reviewers,
  // grouping) rather than threaded through every downstream signature.
  return applied.map(entry => entry.update)
}

/** Every rule governing this run, legacy groups compiled in first. */
export function activeRules(context: RunContext): PackageRule[] {
  return [...groupsToRules(context.config.packages?.groups), ...(context.config.packages?.rules ?? [])]
}

/** Whether an update has to wait for its rule's window. A security fix never does. */
export function isHeld(context: RunContext, update: PackageUpdate): boolean {
  return !update.securityAdvisories?.length && Boolean(resolveRuleEffects(update, activeRules(context)).isHeld)
}

/**
 * Merge the rule effects of every update in a group.
 *
 * Effects are recomputed here rather than threaded through the scan result,
 * because the scan and the pull request can be separated by a rebase run
 * that never saw the original resolution.
 *
 * @param updates - Updates the pull request will contain
 */
export function groupEffectsFor(context: RunContext, updates: PackageUpdate[]): ReturnType<typeof mergeGroupEffects> {
  const rules = activeRules(context)
  if (rules.length === 0)
    return mergeGroupEffects([])

  return mergeGroupEffects(updates.map(update => resolveRuleEffects(update, rules)))
}

/**
 * Order groups so the highest-priority ones are created first.
 *
 * Applied before the per-run cap, since a priority that only reordered the
 * pull requests already fitting under the cap would be decorative. Ties keep
 * their original order, so an unprioritised configuration is unaffected.
 *
 * @param groups - Groups in scan order
 */
export function orderGroupsByPriority(context: RunContext, groups: UpdateGroup[]): UpdateGroup[] {
  const rules = activeRules(context)
  if (rules.length === 0)
    return groups

  return groups
    .map((group, index) => ({ group, index, priority: groupEffectsFor(context, group.updates).prPriority }))
    .sort((a, b) => b.priority - a.priority || a.index - b.index)
    .map(entry => entry.group)
}

/**
 * Settle every candidate on the newest version this configuration allows.
 *
 * @param candidates - Updates as the scan found them
 * @param strategy - Strategy to use instead of the configured one
 * @returns The updates that may be proposed, at the version they may move to
 */
export async function applyVersionPolicy(context: RunContext, candidates: UpdateCandidate[], strategy: UpdateStrategy = context.config.packages?.strategy ?? 'all'): Promise<PackageUpdate[]> {
  const rules = activeRules(context)
  const isSafe = context.config.security?.enabled === false
    ? () => true
    : createAdvisoryCheck(context.advisories, candidates, context.config.security?.minimumSeverity)
  const settled = await mapWithConcurrency(
    candidates,
    candidate => settleVersion(candidate, async (update, publishedAt) => {
      if (!isUpdateTypeAllowed(context, update, rules, strategy) || !await isOldEnough(context, update, rules, publishedAt))
        return false
      const isAllowed = await isSafe(update)
      if (!isAllowed)
        context.logger.warn(`🔒 Not proposing ${update.name} ${update.newVersion}: it has a known vulnerability that ${update.currentVersion} does not`)
      return isAllowed
    }),
    10,
  )

  const allowed = settled.filter((update): update is PackageUpdate => update !== null)
  if (allowed.length < candidates.length)
    context.logger.info(`📋 Version policy held back ${candidates.length - allowed.length} package(s) with no eligible version`)

  return allowed
}

/**
 * Whether the strategy, `excludeMajor` and the package rules permit an
 * update of this size. A rule's own strategy overrides both global settings.
 */
export function isUpdateTypeAllowed(context: RunContext, update: PackageUpdate, rules: PackageRule[], strategy: UpdateStrategy): boolean {
  const effects = resolveRuleEffects(update, rules)
  if (!effects.enabled)
    return false

  if (context.config.packages?.excludeMajor && update.updateType === 'major'
    && effects.strategy !== 'all' && effects.strategy !== 'major') {
    return false
  }

  return strategyAllows(effects.strategy ?? strategy, update.updateType)
}

/** Whether a version has been public for as long as the configuration asks. */
export async function isOldEnough(context: RunContext, update: PackageUpdate, rules: PackageRule[], publishedAt?: ReleaseDate): Promise<boolean> {
  // A rule can hold a package longer, or shorter, than the repository does.
  const required = resolveRuleEffects(update, rules).minimumReleaseAge
    ?? context.config.packages?.minimumReleaseAge
    ?? 0

  if (required === 0)
    return true

  const published = typeof publishedAt === 'function' ? await publishedAt() : publishedAt
  return context.registry.meetsMinimumReleaseAge(
    update.name,
    update.newVersion,
    // Pantry packages share npm's dependency types but not its registry.
    ecosystemOf(update) === 'pkgx' ? 'pkgx' : update.dependencyType,
    required,
    published ?? undefined,
  )
}
