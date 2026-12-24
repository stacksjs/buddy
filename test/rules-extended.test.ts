import type { PackageUpdate } from '../src/types'
import { describe, expect, it } from 'bun:test'
import { validateConfig } from '../src/config-validation'
import { applyRules, mergeGroupEffects, resolveRuleEffects, ruleMatches } from '../src/rules/engine'
import { convertRenovateRules } from '../src/rules/renovate'
import { matchesSchedule, parseCronWindow } from '../src/rules/schedule'

function makeUpdate(overrides: Partial<PackageUpdate> = {}): PackageUpdate {
  return {
    name: 'react',
    currentVersion: '^17.0.2',
    newVersion: '18.2.0',
    updateType: 'major',
    dependencyType: 'dependencies',
    file: 'package.json',
    ...overrides,
  }
}

/** A Saturday at 02:00 UTC. */
const SATURDAY = new Date('2026-08-15T02:00:00Z')
/** A Tuesday at 14:00 UTC. */
const TUESDAY = new Date('2026-08-11T14:00:00Z')

describe('cron window parsing', () => {
  it('success case - expands wildcards, lists, ranges and steps', () => {
    expect(parseCronWindow('0 0 * * *')?.hours).toEqual(new Set([0]))
    expect(parseCronWindow('0 1,3 * * *')?.hours).toEqual(new Set([1, 3]))
    expect(parseCronWindow('0 1-3 * * *')?.hours).toEqual(new Set([1, 2, 3]))
    expect(parseCronWindow('0 0-6/2 * * *')?.hours).toEqual(new Set([0, 2, 4, 6]))
  })

  it('failure case - rejects the wrong field count', () => {
    expect(parseCronWindow('0 0 * *')).toBeNull()
    expect(parseCronWindow('0 0 * * * *')).toBeNull()
  })

  it('failure case - rejects out-of-range values', () => {
    expect(parseCronWindow('0 25 * * *')).toBeNull()
    expect(parseCronWindow('0 0 32 * *')).toBeNull()
    expect(parseCronWindow('0 0 * 13 *')).toBeNull()
  })

  it('failure case - rejects nonsense', () => {
    expect(parseCronWindow('0 abc * * *')).toBeNull()
    expect(parseCronWindow('0 3-1 * * *')).toBeNull()
    expect(parseCronWindow('0 */0 * * *')).toBeNull()
  })
})

describe('schedule windows', () => {
  it('success case - a weekend window admits Saturday', () => {
    expect(matchesSchedule('0 2 * * 6,0', SATURDAY)).toBe(true)
  })

  it('failure case - a weekend window excludes Tuesday', () => {
    expect(matchesSchedule('0 2 * * 6,0', TUESDAY)).toBe(false)
  })

  it('success case - an always-on expression admits any time', () => {
    expect(matchesSchedule('0 * * * *', TUESDAY)).toBe(true)
    expect(matchesSchedule('0 * * * *', SATURDAY)).toBe(true)
  })

  it('failure case - the hour field is honoured', () => {
    expect(matchesSchedule('0 3 * * *', SATURDAY)).toBe(false)
  })

  it('success case - restricting both day fields is an OR, as cron defines', () => {
    // 15th of the month OR a Sunday — SATURDAY is the 15th.
    expect(matchesSchedule('0 2 15 * 0', SATURDAY)).toBe(true)
  })

  it('success case - honours a time zone', () => {
    // 02:00 UTC on Saturday is 22:00 Friday in New York.
    expect(matchesSchedule('0 22 * * 5', SATURDAY, 'America/New_York')).toBe(true)
    expect(matchesSchedule('0 22 * * 6', SATURDAY, 'America/New_York')).toBe(false)
  })

  it('failure case - a malformed expression matches nothing', () => {
    // Treating a typo as "always" would mean a schedule the user believed was
    // holding updates back was doing nothing at all.
    expect(matchesSchedule('not a cron', SATURDAY)).toBe(false)
  })

  it('success case - normalizes POSIX cron Sunday (7) to 0 and tolerates invalid timezones', () => {
    const sunday = new Date('2026-08-16T02:00:00Z')
    expect(parseCronWindow('0 2 * * 6,7')?.daysOfWeek).toEqual(new Set([6, 0]))
    expect(matchesSchedule('0 2 * * 7', sunday, 'UTC')).toBe(true)
    expect(() => matchesSchedule('0 * * * *', sunday, 'Invalid/Zone')).not.toThrow()
    expect(matchesSchedule('0 * * * *', sunday, 'Invalid/Zone')).toBe(true)
  })
})

describe('matchCurrentVersion', () => {
  it('success case - matches a version series', () => {
    expect(ruleMatches({ matchCurrentVersion: '<18.0.0' }, makeUpdate())).toBe(true)
  })

  it('failure case - excludes versions outside the range', () => {
    expect(ruleMatches({ matchCurrentVersion: '>=18.0.0' }, makeUpdate())).toBe(false)
  })

  it('success case - strips range operators from the declared version', () => {
    // `^17.0.2` is a range, not a version, and cannot be tested against one.
    expect(ruleMatches({ matchCurrentVersion: '17.x' }, makeUpdate({ currentVersion: '~17.0.2' }))).toBe(true)
    expect(ruleMatches({ matchCurrentVersion: '17.x' }, makeUpdate({ currentVersion: '>=17.0.2' }))).toBe(true)
  })

  it('failure case - an unparseable version matches nothing', () => {
    expect(ruleMatches({ matchCurrentVersion: '*' }, makeUpdate({ currentVersion: 'workspace:*' }))).toBe(false)
  })
})

describe('rule schedules', () => {
  it('success case - a scheduled rule applies inside its window', () => {
    const rule = { matchUpdateTypes: ['major' as const], schedule: '0 2 * * 6,0', enabled: false }

    expect(resolveRuleEffects(makeUpdate(), [rule], SATURDAY).enabled).toBe(false)
  })

  it('failure case - a scheduled rule is inert outside its window', () => {
    // With `enabled: false` the window is a freeze, so outside it the updates
    // are proposed.
    const rule = { matchUpdateTypes: ['major' as const], schedule: '0 2 * * 6,0', enabled: false }

    expect(resolveRuleEffects(makeUpdate(), [rule], TUESDAY).enabled).toBe(true)
  })
})

describe('holding updates until a window', () => {
  const majorsOnWeekends = {
    matchUpdateTypes: ['major' as const],
    schedule: '* * * * 6,0',
    scheduleTimezone: 'UTC',
    autoMerge: true,
    labels: ['major'],
  }

  it('success case - proposes them inside the window', () => {
    expect(resolveRuleEffects(makeUpdate(), [majorsOnWeekends], SATURDAY)).toMatchObject({ enabled: true, autoMerge: true })
  })

  it('failure case - holds them outside it, and does not merge them', () => {
    expect(applyRules([makeUpdate()], [majorsOnWeekends], TUESDAY).map(({ effects }) => effects.isHeld)).toEqual([true])
    // What the pull request looks like does not depend on the day.
    expect(resolveRuleEffects(makeUpdate(), [majorsOnWeekends], TUESDAY)).toMatchObject({ isHeld: true, autoMerge: false, labels: ['major'] })
  })

  it('success case - leaves updates it does not match alone', () => {
    expect(resolveRuleEffects(makeUpdate({ updateType: 'minor' }), [majorsOnWeekends], TUESDAY).isHeld).toBeUndefined()
  })

  it('success case - a later window replaces an earlier one', () => {
    const anyDay = { matchPackages: ['react'], schedule: '* * * * *' }

    expect(resolveRuleEffects(makeUpdate({ name: 'react' }), [majorsOnWeekends, anyDay], TUESDAY).isHeld).toBe(false)
  })

  it('failure case - a window cannot bring back what another rule drops', () => {
    const dropped = { matchPackages: ['react'], enabled: false }

    expect(resolveRuleEffects(makeUpdate({ name: 'react' }), [dropped, majorsOnWeekends], SATURDAY).enabled).toBe(false)
  })
})

describe('autoMigrate effect', () => {
  it('success case - a rule can opt a package into migration', () => {
    const effects = resolveRuleEffects(makeUpdate(), [{ matchPackages: ['react'], autoMigrate: true }])

    expect(effects.autoMigrate).toBe(true)
  })

  it('success case - one package opting in is enough for the group', () => {
    // Unlike auto-merge: migrating what can be migrated leaves the rest
    // exactly as it would have been.
    const merged = mergeGroupEffects([
      resolveRuleEffects(makeUpdate(), [{ matchPackages: ['react'], autoMigrate: true }]),
      resolveRuleEffects(makeUpdate({ name: 'vue' }), []),
    ])

    expect(merged.autoMigrate).toBe(true)
  })

  it('failure case - nothing opting in leaves it off', () => {
    expect(mergeGroupEffects([resolveRuleEffects(makeUpdate(), [])]).autoMigrate).toBe(false)
  })
})

describe('rules validation', () => {
  it('success case - accepts a well-formed rule', () => {
    expect(validateConfig({
      packages: {
        strategy: 'all',
        rules: [{ matchPackages: ['@types/*'], labels: ['types'], autoMerge: true }],
      },
    })).toEqual([])
  })

  it('failure case - a matcherless rule must say so explicitly', () => {
    // A rule with no matchers applies to everything, which is almost always a
    // typo'd matcher rather than an intention.
    const issues = validateConfig({ packages: { strategy: 'all', rules: [{ labels: ['x'] }] } })

    expect(issues[0].message).toContain('matchPackages: ["*"]')
  })

  it('failure case - an unknown key is an error, not ignored', () => {
    // A typo'd matcher does not disable the rule — it widens it.
    const issues = validateConfig({
      packages: { strategy: 'all', rules: [{ matchPackages: ['x'], matchPackageNames: ['y'] } as never] },
    })

    expect(issues.some(issue => issue.path.endsWith('matchPackageNames'))).toBe(true)
  })

  it('failure case - rejects an invalid ecosystem or update type', () => {
    const issues = validateConfig({
      packages: {
        strategy: 'all',
        rules: [{ matchEcosystems: ['maven' as never], matchUpdateTypes: ['huge' as never] }],
      },
    })

    expect(issues).toHaveLength(2)
  })

  it('failure case - rejects a malformed rule schedule', () => {
    const issues = validateConfig({
      packages: { strategy: 'all', rules: [{ matchPackages: ['x'], schedule: '0 0 *' }] },
    })

    expect(issues[0].path).toBe('packages.rules[0].schedule')
  })

  it('failure case - rejects wrong types on effects', () => {
    const issues = validateConfig({
      packages: {
        strategy: 'all',
        rules: [{ matchPackages: ['x'], autoMerge: 'yes' as never, prPriority: 'high' as never }],
      },
    })

    expect(issues).toHaveLength(2)
  })
})

describe('renovate rule conversion', () => {
  it('success case - maps names, prefixes and effects', () => {
    const { rules } = convertRenovateRules([{
      matchPackageNames: ['react'],
      matchPackagePrefixes: ['@types/'],
      automerge: true,
      addLabels: ['deps'],
      reviewers: ['alice'],
      prPriority: 5,
    }])

    expect(rules[0]).toEqual({
      matchPackages: ['react', '@types/*'],
      autoMerge: true,
      labels: ['deps'],
      reviewers: ['alice'],
      prPriority: 5,
    })
  })

  it('success case - converts an anchored prefix pattern exactly', () => {
    const { rules, warnings } = convertRenovateRules([{ matchPackagePatterns: ['^@types/'] }])

    expect(rules[0].matchPackages).toEqual(['@types/*'])
    expect(warnings).toEqual([])
  })

  it('success case - warns rather than mistranslating a real regex', () => {
    // A rule that silently matches the wrong packages is worse than one the
    // user has to rewrite.
    const { warnings } = convertRenovateRules([{ matchPackagePatterns: ['^(foo|bar)$'] }])

    expect(warnings[0]).toContain('regular expression')
  })

  it('success case - maps managers onto ecosystems', () => {
    const { rules } = convertRenovateRules([{ matchManagers: ['npm', 'bun', 'dockerfile'] }])

    expect(rules[0].matchEcosystems).toEqual(['npm', 'docker'])
  })

  it('success case - reports managers with no equivalent', () => {
    const { incompatible } = convertRenovateRules([{ matchManagers: ['npm', 'maven'] }])

    expect(incompatible[0]).toContain('maven')
  })

  it('success case - reports update types with no equivalent', () => {
    const { rules, incompatible } = convertRenovateRules([{
      matchPackageNames: ['x'],
      matchUpdateTypes: ['major', 'digest', 'lockFileMaintenance'],
    }])

    expect(rules[0].matchUpdateTypes).toEqual(['major'])
    expect(incompatible[0]).toContain('digest')
  })

  it('success case - parses a prose release age into minutes', () => {
    expect(convertRenovateRules([{ matchPackageNames: ['x'], minimumReleaseAge: '3 days' }]).rules[0].minimumReleaseAge)
      .toBe(4320)
    expect(convertRenovateRules([{ matchPackageNames: ['x'], minimumReleaseAge: '2 hours' }]).rules[0].minimumReleaseAge)
      .toBe(120)
  })

  it('failure case - reports an unparseable release age', () => {
    const { warnings } = convertRenovateRules([{ matchPackageNames: ['x'], minimumReleaseAge: 'a while' }])

    expect(warnings[0]).toContain('minimumReleaseAge')
  })

  it('failure case - a Renovate schedule needs rewriting as cron', () => {
    const { incompatible } = convertRenovateRules([{
      matchPackageNames: ['x'],
      schedule: ['after 10pm every weekday'],
    }])

    expect(incompatible[0]).toContain('cron')
  })

  it('success case - a cron schedule keeps its days', () => {
    const { rules, warnings } = convertRenovateRules([
      { matchPackageNames: ['x'], schedule: ['* 0-4 * * 1'] },
      { matchPackageNames: ['y'], schedule: ['at any time'], enabled: true },
    ])

    expect(rules[0]!.schedule).toBe('* * * * 1')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('without its hours')
  })

  it('failure case - drops a rule whose matchers could not be converted', () => {
    // Keeping it would silently apply its effects to every package.
    const { rules, incompatible } = convertRenovateRules([{ matchDatasources: ['npm'], automerge: true }])

    expect(rules).toEqual([])
    expect(incompatible[0]).toContain('dropped')
  })

  it('edge case - tolerates junk in the array', () => {
    expect(convertRenovateRules([null, 'x', 42]).rules).toEqual([])
    expect(convertRenovateRules(undefined).rules).toEqual([])
  })

  it('failure case - drops a rule rather than widening when all matchUpdateTypes or matchManagers are unsupported', () => {
    const digestOnly = convertRenovateRules([{
      matchPackageNames: ['react'],
      matchUpdateTypes: ['digest'],
      automerge: true,
    }])
    expect(digestOnly.rules).toEqual([])
    expect(digestOnly.incompatible.some(m => m.includes('dropped'))).toBe(true)

    const mavenOnly = convertRenovateRules([{
      matchPackageNames: ['react'],
      matchManagers: ['maven'],
      automerge: true,
    }])
    expect(mavenOnly.rules).toEqual([])
    expect(mavenOnly.incompatible.some(m => m.includes('dropped'))).toBe(true)

    const exclDepType = convertRenovateRules([{
      matchPackageNames: ['react'],
      excludeDepTypes: ['dependencies'],
      automerge: true,
    }])
    expect(exclDepType.rules).toEqual([])
    expect(exclDepType.incompatible.some(m => m.includes('excludeDepTypes'))).toBe(true)
  })

  it('success case - maps regex names, escaped dots, exclusions, and multi-ecosystem managers', () => {
    const { rules, warnings } = convertRenovateRules([{
      matchPackageNames: ['/^@types\\//'],
      excludePackageNames: ['@types/node'],
      matchPackagePatterns: ['^lodash\\.merge$'],
      matchManagers: ['cargo', 'gomod', 'poetry', 'bundler', 'zig'],
    }])
    expect(warnings).toEqual([])
    expect(rules[0].matchPackages).toEqual(['@types/*', 'lodash.merge', '!@types/node'])
    expect(rules[0].matchEcosystems).toEqual(['rust', 'go', 'python', 'ruby', 'zig'])

    const unescapedDot = convertRenovateRules([{ matchPackagePatterns: ['^lodash.merge$'] }])
    expect(unescapedDot.warnings).toHaveLength(1)
  })
})
