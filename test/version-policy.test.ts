import type { UpdateCandidate, VersionCandidate } from '../src/rules/version-policy'
import type { BuddyConfig, PackageUpdate } from '../src/types'
import { describe, expect, it, mock } from 'bun:test'
import os from 'node:os'
import { Buddy } from '../src/buddy'
import { applyPins } from '../src/rules/pins'
import { settleVersion } from '../src/rules/version-policy'
import { Logger } from '../src/utils/logger'

const DAY = 24 * 60 * 60 * 1000
const daysAgo = (days: number): Date => new Date(Date.now() - days * DAY)

const older: VersionCandidate[] = [
  { version: '2.0.0', updateType: 'major', publishedAt: daysAgo(30) },
  { version: '1.5.0', updateType: 'minor', publishedAt: daysAgo(1) },
  { version: '1.4.0', updateType: 'minor', publishedAt: daysAgo(40) },
  { version: '1.0.9', updateType: 'patch', publishedAt: daysAgo(50) },
]

function candidate(overrides: Partial<UpdateCandidate> = {}): UpdateCandidate {
  return {
    name: 'lib',
    currentVersion: '1.0.0',
    newVersion: '3.0.0',
    updateType: 'major',
    dependencyType: 'dependencies',
    file: 'package.json',
    publishedAt: daysAgo(2),
    alternatives: () => older,
    ...overrides,
  }
}

async function settle(packages: NonNullable<BuddyConfig['packages']>, update = candidate()): Promise<string | undefined> {
  const buddy = new Buddy({ packages, security: { enabled: false } } as BuddyConfig, os.tmpdir()) as unknown as {
    applyVersionPolicy: (updates: UpdateCandidate[]) => Promise<PackageUpdate[]>
  }
  return (await buddy.applyVersionPolicy([update]))[0]?.newVersion
}

describe('version policy', () => {
  it('proposes the newest version when nothing rules it out', async () => {
    expect(await settle({ strategy: 'all' })).toBe('3.0.0')
  })

  it('falls back to the newest version each strategy allows', async () => {
    expect(await settle({ strategy: 'minor' })).toBe('1.5.0')
    expect(await settle({ strategy: 'patch' })).toBe('1.0.9')
    expect(await settle({ strategy: 'all', excludeMajor: true })).toBe('1.5.0')
  })

  it('falls back to the newest version that is old enough', async () => {
    const minimumReleaseAge = 7 * 24 * 60
    expect(await settle({ strategy: 'all', minimumReleaseAge })).toBe('2.0.0')
    expect(await settle({ strategy: 'minor', minimumReleaseAge })).toBe('1.4.0')
  })

  it('falls back when a rule disables majors, and lets a rule allow them', async () => {
    expect(await settle({ strategy: 'all', rules: [{ matchUpdateTypes: ['major'], enabled: false }] })).toBe('1.5.0')
    expect(await settle({ strategy: 'minor', excludeMajor: true, rules: [{ matchPackages: ['lib'], strategy: 'all' }] })).toBe('3.0.0')
  })

  it('holds a pin even where older versions would satisfy the policy', async () => {
    const buddy = new Buddy({ packages: { strategy: 'patch', pin: { lib: '1.4.0' } }, security: { enabled: false } } as BuddyConfig, os.tmpdir()) as any
    expect(await buddy.applyVersionPolicy(await applyPins([candidate()], { pins: { lib: '1.4.0' }, logger: Logger.silent() }))).toEqual([])
  })

  it('drops the package when no version qualifies', async () => {
    expect(await settle({ strategy: 'patch' }, candidate({ alternatives: () => older.slice(0, 1) }))).toBeUndefined()
    expect(await settle({ strategy: 'patch' }, candidate({ alternatives: undefined }))).toBeUndefined()
  })

  it('looks older versions up only when the newest is refused, and leaves no scan state behind', async () => {
    const alternatives = mock(() => older)
    const update = await settleVersion(candidate({ alternatives }), () => true)

    expect(alternatives).not.toHaveBeenCalled()
    expect(update).not.toHaveProperty('alternatives')
    expect(update).not.toHaveProperty('publishedAt')
  })

  it('resolves what belongs to the chosen version, and moves on when it cannot', async () => {
    const update = await settleVersion(candidate({
      resolved: { catalog: 'default', sha: 'newest' },
      alternatives: () => [
        { version: '1.5.0', updateType: 'minor', resolve: async () => null },
        { version: '1.4.0', updateType: 'minor', resolve: async () => ({ sha: 'older' }) },
      ],
    }), ({ updateType }) => updateType === 'minor')

    expect(update?.newVersion).toBe('1.4.0')
    expect(update?.resolved).toEqual({ catalog: 'default', sha: 'older' })
  })
})
