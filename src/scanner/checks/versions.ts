import type { RunContext } from '../../run-context'

/**
 * Check if a version should be respected (like "*", "latest", etc.)
 */
export function shouldRespectVersion(context: RunContext, version: string): boolean {
  const respectLatest = context.config.packages?.respectLatest ?? true
  if (!respectLatest)
    return false

  const dynamicIndicators = ['latest', '*', 'main', 'master', 'develop', 'dev']
  const cleanVersion = version.toLowerCase().trim()
  return dynamicIndicators.includes(cleanVersion)
}

/**
 * Check if latest version is strictly newer than current
 */
export function isNewerVersion(current: string, latest: string): boolean {
  try {
    return Bun.semver.order(latest.replace(/^[v^~>=<@]+/, ''), current.replace(/^[v^~>=<@]+/, '')) > 0
  }
  catch {
    return false
  }
}

/**
 * True when both action tags are numeric (`v4`, `v4.2.1`) and `current` is already
 * at or ahead of `candidate`, preventing downgrades from LTS/backport releases.
 */
export function isAtOrAheadActionVersion(current: string, candidate: string): boolean {
  const normalize = (v: string): string | null => {
    const clean = v.trim().replace(/^v/i, '')
    if (!/^\d+(?:\.\d+){0,2}$/.test(clean))
      return null
    const parts = clean.split('.')
    while (parts.length < 3) parts.push('0')
    return parts.join('.')
  }
  const a = normalize(current)
  const b = normalize(candidate)
  if (!a || !b)
    return false
  try {
    return Bun.semver.order(b, a) <= 0
  }
  catch {
    return false
  }
}

export function compareVersionsSafe(current: string, target: string): 'at-or-beyond' | 'behind' | 'failed' {
  try {
    const cleanTarget = target.replace(/^[v^~>=<@]+/, '')
    const cleanCurrent = current.replace(/^[v^~>=<@]+/, '')

    // Ensure both versions look like semver (at least x.y.z)
    // Short versions like "4" or "v4" are not comparable via semver
    if (!/^\d+\.\d+/.test(cleanTarget) || !/^\d+\.\d+/.test(cleanCurrent)) {
      return 'failed'
    }

    const order = Bun.semver.order(cleanTarget, cleanCurrent)
    return order > 0 ? 'behind' : 'at-or-beyond'
  }
  catch {
    return 'failed'
  }
}
