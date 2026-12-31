import type { VersionRange } from '../types'
import { semver } from 'bun'
import { getUpdateType } from '../utils/helpers'

const EXACT_SEMVER = /^=?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i
const SEMVER_COMPARATOR_TOKEN = /^(?:(?:>=|<=|>|<|=|\^|~)?v?(?:\d+|x|X|\*)(?:\.(?:\d+|x|X|\*)(?:\.(?:\d+|x|X|\*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?)?|\*)$/

function isValidSemverRange(range: string): boolean {
  const trimmed = range.trim()
  if (!trimmed)
    return false
  return trimmed.split('||').every((branch) => {
    const tokens = branch.trim().split(/\s+/).filter(Boolean)
    return tokens.length > 0 && tokens.every(token => token === '-' || SEMVER_COMPARATOR_TOKEN.test(token))
  })
}

function coerceSemver(version: string): string | null {
  const cleaned = version.trim().replace(/^v/i, '')
  if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(cleaned))
    return cleaned
  const short = /^(\d+)(?:\.(\d+))?$/.exec(cleaned)
  if (short)
    return `${short[1]}.${short[2] ?? '0'}.0`
  return null
}

export class VersionResolver {
  /**
   * Compare two version strings using Bun's fast semver implementation
   */
  static compareVersions(version1: string, version2: string): -1 | 0 | 1 {
    const a = coerceSemver(version1)
    const b = coerceSemver(version2)
    if (a && b) {
      try {
        return semver.order(a, b)
      }
      catch {
        // Fall through to lexical compare on u64 overflow or malformed identifiers.
      }
    }
    if (version1 === version2)
      return 0
    return version1 < version2 ? -1 : 1
  }

  /**
   * Check if a version satisfies a range using Bun's fast semver implementation
   */
  static satisfiesRange(version: string, range: string): boolean {
    const v = coerceSemver(version)
    if (!v || !isValidSemverRange(range))
      return false
    try {
      return semver.satisfies(v, range.trim())
    }
    catch {
      return false
    }
  }

  /**
   * Get the latest version that satisfies a range
   */
  static getLatestInRange(versions: string[], range: string): string | null {
    const satisfyingVersions = versions.filter(v => this.satisfiesRange(v, range))

    if (satisfyingVersions.length === 0)
      return null

    // Sort using Bun's semver.order (descending)
    return satisfyingVersions.sort((a, b) => this.compareVersions(b, a))[0]
  }

  /**
   * Create a VersionRange object
   */
  static createRange(rangeString: string): VersionRange {
    const trimmed = rangeString.trim()
    return {
      raw: rangeString,
      range: trimmed.replace(/^(?:>=|<=|[~^><=])+\s*/, ''),
      isExact: EXACT_SEMVER.test(trimmed),
      satisfies: (version: string) => this.satisfiesRange(version, trimmed),
      getLatest: (versions: string[]) => this.getLatestInRange(versions, trimmed),
    }
  }

  /**
   * Determine update type between two versions.
   *
   * Delegates to the canonical classifier in `utils/helpers`. This class
   * used to carry its own variant, which disagreed with the live scan path
   * on exactly the awkward inputs: 'v2.0.0' read as no change (the v was
   * never stripped) and 'latest' read as a fabricated major.
   */
  static getUpdateType(fromVersion: string, toVersion: string): 'major' | 'minor' | 'patch' {
    return getUpdateType(fromVersion, toVersion)
  }

  /**
   * Check if an update is safe based on version range
   */
  static isSafeUpdate(currentRange: string, newVersion: string): boolean {
    return this.satisfiesRange(newVersion, currentRange)
  }
}
