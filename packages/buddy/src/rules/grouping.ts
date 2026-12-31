import type { RunContext } from '../run-context'
import type { PackageUpdate, UpdateGroup } from '../types'
import { groupUpdates } from '../utils/helpers'
import { resolveRuleEffects, strategyAllows } from './engine'

/**
 * Group updates based on configuration
 */
export function groupUpdatesByConfig(context: RunContext, updates: PackageUpdate[]): UpdateGroup[] {
  const groups: UpdateGroup[] = []

  // Rule-supplied `groupName` is claimed first, so `packages.rules` and the
  // legacy `packages.groups` produce one set of groups rather than two
  // mechanisms competing for the same updates.
  const { grouped, remaining } = groupByRuleNames(context, updates)
  groups.push(...grouped)

  const ungroupedUpdates = [...remaining]

  // Process configured groups
  if (context.config.packages?.groups) {
    for (const groupConfig of context.config.packages.groups) {
      const groupUpdates: PackageUpdate[] = []

      // Find updates matching group patterns. Use Bun's Glob (already used
      // elsewhere in this file for ignorePaths) instead of the naive
      // `pattern.replace('*', '.*')` → new RegExp, which
      //   (a) didn't escape other regex metacharacters (ReDoS + parse errors), and
      //   (b) only replaced the FIRST `*`, so `@types/*-foo` never matched.
      // Track claimed updates by index for O(n) removal instead of indexOf+splice.
      // eslint-disable-next-line ts/no-require-imports
      const { Glob } = require('bun')
      const claimedIndices = new Set<number>()
      for (const pattern of groupConfig.patterns) {
        let glob: InstanceType<typeof Glob>
        try {
          glob = new Glob(pattern)
        }
        catch (error) {
          context.logger.warn(`Invalid group pattern '${pattern}':`, error)
          continue
        }
        ungroupedUpdates.forEach((update, index) => {
          if (!claimedIndices.has(index) && glob.match(update.name)) {
            groupUpdates.push(update)
            claimedIndices.add(index)
          }
        })
      }
      if (claimedIndices.size > 0) {
        for (let i = ungroupedUpdates.length - 1; i >= 0; i--) {
          if (claimedIndices.has(i))
            ungroupedUpdates.splice(i, 1)
        }
      }

      // Apply group-specific strategy if defined
      let filteredUpdates = groupUpdates
      if (groupConfig.strategy) {
        filteredUpdates = groupUpdates.filter(update => strategyAllows(groupConfig.strategy!, update.updateType))
      }

      // Note: minimum release age filtering is already applied globally before
      // grouping. Push only when something survives the group's strategy filter —
      // an empty group would otherwise reach the PR loop as a no-op entry.
      if (filteredUpdates.length > 0) {

        groups.push({
          name: groupConfig.name,
          updates: filteredUpdates,
          updateType: getHighestUpdateType(filteredUpdates),
          title: `chore(deps): update ${groupConfig.name}`,
          body: `Update ${filteredUpdates.length} packages in ${groupConfig.name} group`,
        })
      }
    }
  }

  // Add remaining ungrouped updates as default groups
  if (ungroupedUpdates.length > 0) {
    const prioritizeSecurity = context.config.security?.prioritize ?? true
    const defaultGroups = groupUpdates(ungroupedUpdates, { prioritizeSecurity })
    groups.push(...defaultGroups)
  }

  return groups
}

/**
 * Claim updates into the groups their rules named.
 *
 * Only `packages.rules` participates: legacy `packages.groups` keeps its own
 * path below, including its per-group strategy filtering, so existing
 * configurations behave exactly as before.
 *
 * @param updates - Candidate updates
 * @returns The rule-named groups and everything left over
 */
export function groupByRuleNames(context: RunContext, updates: PackageUpdate[]): { grouped: UpdateGroup[], remaining: PackageUpdate[] } {
  const rules = context.config.packages?.rules ?? []
  if (rules.length === 0)
    return { grouped: [], remaining: updates }

  const byName = new Map<string, PackageUpdate[]>()
  const remaining: PackageUpdate[] = []

  for (const update of updates) {
    const groupName = resolveRuleEffects(update, rules).groupName
    if (!groupName) {
      remaining.push(update)
      continue
    }

    const existing = byName.get(groupName)
    if (existing)
      existing.push(update)
    else
      byName.set(groupName, [update])
  }

  const grouped = [...byName.entries()].map(([name, groupUpdates]) => ({
    name,
    updates: groupUpdates,
    updateType: getHighestUpdateType(groupUpdates),
    title: `chore(deps): update ${name}`,
    body: `Update ${groupUpdates.length} packages in ${name} group`,
  }))

  return { grouped, remaining }
}

/**
 * Get the highest update type from a list of updates
 */
export function getHighestUpdateType(updates: PackageUpdate[]): 'major' | 'minor' | 'patch' {
  if (updates.some(u => u.updateType === 'major'))
    return 'major'
  if (updates.some(u => u.updateType === 'minor'))
    return 'minor'
  return 'patch'
}
