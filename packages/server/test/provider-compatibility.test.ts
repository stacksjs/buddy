import { describe, expect, it } from 'bun:test'
import { brokenRuntimeRefusal, providerCompatibility, providerCompatibilityPolicies } from '../src/provider-compatibility'

const codex = providerCompatibilityPolicies.find(policy => policy.driver === 'codex')!

describe('rating an installed provider CLI', () => {
  it('rates the version that refused its own catalog, and the line that replaced it', () => {
    // The recorded case: 0.141.0 listed a model and then refused to send it.
    // That is a measured failure, so it is broken rather than merely old.
    const old = providerCompatibility('codex', '0.141.0')
    expect(old?.status).toBe('broken')
    expect(old?.message).toContain('does not work with Buddy')
    expect(old?.message).toContain('Use 0.172.0.')
    expect(old?.recommendedVersion).toBe('0.172.0')

    // Its neighbours in the same old line were never run, so they are
    // outside the supported range rather than condemned.
    expect(providerCompatibility('codex', '0.170.0')?.status).toBe('unsupported')
    expect(providerCompatibility('codex', '0.140.0')?.status).toBe('unsupported')
    expect(providerCompatibility('codex', '0.142.0')?.status).toBe('unsupported')
    expect(providerCompatibility('codex', '0.171.0')).toBeUndefined()
    expect(providerCompatibility('codex', '0.172.0')).toBeUndefined()
  })

  it('reads the version out of whatever the CLI printed', () => {
    expect(providerCompatibility('codex', 'codex-cli 0.141.0')?.status).toBe('broken')
    expect(providerCompatibility('codex', 'v0.141.0')?.status).toBe('broken')
    expect(providerCompatibility('codex', '  0.141.0  ')?.status).toBe('broken')
  })

  it('says nothing about a version it cannot place', () => {
    // The build Buddy drives today is a prerelease of the supported line.
    // Sorting it below 0.171.0 would condemn the one version known to work.
    expect(providerCompatibility('codex', '0.171.0-alpha.13.2')).toBeUndefined()
    expect(providerCompatibility('codex', '0.141.0-alpha.1')).toBeUndefined()
    expect(providerCompatibility('codex', '0.141.0+build.7')).toBeUndefined()
    expect(providerCompatibility('codex', 'codex 2025.11.30-nightly')).toBeUndefined()
    expect(providerCompatibility('codex', undefined)).toBeUndefined()
    expect(providerCompatibility('codex', '')).toBeUndefined()
  })

  it('rates only the drivers the table covers', () => {
    for (const kind of ['claude', 'opencode', 'cursor', 'grok', 'kiro', 'pi'] as const)
      expect(providerCompatibility(kind, '0.0.1')).toBeUndefined()
  })

  it('keeps the recommendation inside a supported range', () => {
    // The reference holds policies to this; a recommendation the table itself
    // rates unsupported would send someone to a version that cannot work.
    for (const policy of providerCompatibilityPolicies) {
      const recommended = policy.recommendedVersion
      if (recommended === undefined) continue
      expect(providerCompatibility(policy.driver, recommended, [policy])).toBeUndefined()
      if (policy.recommendedRange) expect(Bun.semver.satisfies(recommended, policy.recommendedRange)).toBe(true)
    }
  })

  it('ignores a range it cannot parse rather than rating everything', () => {
    // Bun.semver.satisfies answers true for an unparseable range, the empty
    // string included, so an unchecked typo would mark every version broken.
    for (const range of ['not a range', '', '>=x', '<<1.0.0', '>= 0.171.0 || garbage'])
      expect(providerCompatibility('codex', '0.141.0', [{ driver: 'codex', ranges: [{ range, status: 'broken' }] }])).toBeUndefined()
    expect(providerCompatibility('codex', '0.141.0', [])).toBeUndefined()

    // A later usable entry still decides once the bad one is skipped.
    expect(providerCompatibility('codex', '0.141.0', [{
      driver: 'codex',
      ranges: [{ range: 'not a range', status: 'broken' }, { range: '<0.171.0', status: 'unsupported' }],
    }])?.status).toBe('unsupported')
  })

  it('accepts the range shapes the table uses', () => {
    const rate = (range: string) => providerCompatibility('codex', '0.141.0', [{ driver: 'codex', ranges: [{ range, status: 'broken' }] }])
    expect(rate('<0.171.0')?.status).toBe('broken')
    expect(rate('<=0.141.0')?.status).toBe('broken')
    expect(rate('=0.141.0')?.status).toBe('broken')
    expect(rate('^0.141.0')?.status).toBe('broken')
    expect(rate('>=0.140 <0.142')?.status).toBe('broken')
    expect(rate('<0.100.0 || <0.171.0')?.status).toBe('broken')
  })

  it('carries each rating its own sentence', () => {
    const rate = (status: 'broken' | 'graceful') =>
      providerCompatibility('codex', '0.141.0', [{ ...codex, ranges: [{ range: '<0.171.0', status }] }])
    expect(rate('broken')?.message).toContain('does not work with Buddy')
    expect(rate('graceful')?.message).toContain('some features unavailable')
    expect(rate('broken')?.status).toBe('broken')
  })
})

describe('refusing to launch a CLI that cannot run a turn', () => {
  const advisory = (status: 'broken' | 'unsupported' | 'graceful') =>
    providerCompatibility('codex', '0.141.0', [{ ...codex, ranges: [{ range: '<0.171.0', status }] }])

  it('names the installed version and the version to install', () => {
    expect(brokenRuntimeRefusal({ name: 'Codex', version: '0.141.0', advisory: advisory('broken') }))
      .toBe('Codex 0.141.0 does not work with Buddy. Update Codex to 0.172.0, then send again.')
  })

  it('refuses only a broken rating', () => {
    // Being older than Buddy supports is a warning. The user may still have
    // reasons to run it, and sends on it have not been observed to fail.
    expect(brokenRuntimeRefusal({ name: 'Codex', version: '0.141.0', advisory: advisory('unsupported') })).toBeUndefined()
    expect(brokenRuntimeRefusal({ name: 'Codex', version: '0.141.0', advisory: advisory('graceful') })).toBeUndefined()
    expect(brokenRuntimeRefusal({ name: 'Codex', version: '0.172.0', advisory: undefined })).toBeUndefined()
  })

  it('names the version the way the rating read it', () => {
    // `Codex codex-cli 0.141.0` names the CLI twice. The refusal reads the
    // number out of whatever the CLI printed, exactly as the rating does.
    for (const printed of ['codex-cli 0.141.0', 'v0.141.0', '  0.141.0  '])
      expect(brokenRuntimeRefusal({ name: 'Codex', version: printed, advisory: advisory('broken') }))
        .toBe('Codex 0.141.0 does not work with Buddy. Update Codex to 0.172.0, then send again.')
  })

  it('says nothing when the CLI did not report a version', () => {
    // A rating cannot be reached without a version, so this is belt and
    // braces: it keeps a caller from refusing on a stale advisory.
    expect(brokenRuntimeRefusal({ name: 'Codex', version: undefined, advisory: advisory('broken') })).toBeUndefined()
    expect(brokenRuntimeRefusal({ name: 'Codex', version: '', advisory: advisory('broken') })).toBeUndefined()
    expect(brokenRuntimeRefusal({ name: 'Codex', version: 'codex-cli', advisory: advisory('broken') })).toBeUndefined()
  })

  it('falls back to the range, then to a plain newer version', () => {
    const ranges = [{ range: '<0.171.0', status: 'broken' as const }]
    const onlyRange = providerCompatibility('codex', '0.141.0',
      [{ driver: 'codex', ranges, recommendedRange: '>=0.171.0' }])
    expect(brokenRuntimeRefusal({ name: 'Codex', version: '0.141.0', advisory: onlyRange }))
      .toContain('Update Codex to >=0.171.0')
    const neither = providerCompatibility('codex', '0.141.0', [{ driver: 'codex', ranges }])
    expect(brokenRuntimeRefusal({ name: 'Codex', version: '0.141.0', advisory: neither }))
      .toContain('Update Codex to a newer version')
  })
})
