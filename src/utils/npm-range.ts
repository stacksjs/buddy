import type { VersionCandidate } from '../rules/version-policy'
import { getUpdateType } from './helpers'

/** One comparator of a range: its operator and the version it applies to. */
interface Comparator {
  operator: string
  version: string
}

const COMPARATOR = /^(\^|~>?|>=|<=|>|<|=)?\s*v?(\d+(?:\.(?:\d+|[x*]))*(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/i
const EXACT = /^\d+\.\d+\.\d+/

/** Options for rewriting a declared range. */
export interface RangeRewriteOptions {
  /**
   * Keep every version the range admits today and add the new one, instead of
   * moving the range. This is what a peer dependency needs: raising its floor
   * drops support for consumers who have not upgraded.
   */
  widen?: boolean
}

/** Major, minor and patch of a version, ignoring any prerelease. */
function releaseOf(version: string): [number, number, number] {
  const [major = 0, minor = 0, patch = 0] = version.split(/[-+]/)[0]!.split('.').map(part => Number.parseInt(part, 10) || 0)
  return [major, minor, patch]
}

function admits(range: string, version: string): boolean {
  try {
    return Bun.semver.satisfies(version, range)
  }
  catch {
    return false
  }
}

function parseComparators(range: string): Comparator[] | null {
  const tokens = range.trim().replace(/([<>=~^])\s+/g, '$1').split(/\s+/)
  const comparators: Comparator[] = []

  for (const token of tokens) {
    const match = COMPARATOR.exec(token)
    if (!match)
      return null
    comparators.push({ operator: match[1] ?? '', version: match[2]! })
  }

  return comparators
}

/** The caret range covering a version's whole compatible line. */
function compatibleLine(version: string): string {
  const [major, minor, patch] = releaseOf(version)
  if (version.includes('-') || (major === 0 && minor === 0))
    return `^${version.includes('-') ? version : `0.0.${patch}`}`
  return major === 0 ? `^0.${minor}.0` : `^${major}.0.0`
}

/** Rewrite `1.x`, `1.2.*` or a bare `18` at the precision it was written in. */
function rewritePartial(written: string, version: string): string {
  const parts = releaseOf(version)
  return written.split('.').map((part, index) => /^\d+$/.test(part) ? parts[index] : part).join('.')
}

/**
 * Move an exclusive ceiling past a version, at the boundary it was drawn on:
 * `<2.0.0` caps a major line and `<1.5.0` a minor one.
 */
function raiseCeiling(ceiling: string, version: string): string {
  const [major, minor] = releaseOf(version)
  const [, ceilingMinor, ceilingPatch] = releaseOf(ceiling)
  const next = ceilingPatch > 0
    ? [major, minor, releaseOf(version)[2] + 1]
    : ceilingMinor > 0
      ? [major, minor + 1, 0]
      : [major + 1, 0, 0]

  return next.slice(0, ceiling.split(/[-+]/)[0]!.split('.').length).join('.')
}

function rewriteWindow(comparators: Comparator[], version: string): string | null {
  // Only upper bounds: there is no floor to raise, and the cap is a decision.
  if (!comparators.some(({ operator }) => !operator.startsWith('<')))
    return null

  return comparators.map(({ operator, version: bound }) => {
    if (operator === '<')
      return admits(`<${bound}`, version) ? `<${bound}` : `<${raiseCeiling(bound, version)}`
    if (operator === '<=')
      return admits(`<=${bound}`, version) ? `<=${bound}` : `<=${version}`
    // `>2.0.0` would exclude the very version being proposed.
    return `${operator === '>' ? '>=' : operator}${version}`
  }).join(' ')
}

/**
 * Rewrite a declared npm range so it adopts a new version.
 *
 * The range keeps its shape. A union gains a branch, a window moves both of
 * its bounds, and `1.x` stays an x-range, because replacing any of those with
 * a single comparator changes what the package supports.
 *
 * @param range - Range exactly as declared
 * @param version - Exact version to adopt
 * @param options - Whether the range must keep admitting what it does today
 * @returns The new range, or `null` when there is nothing to change: the range
 * already covers the version by design, or has no form this can rewrite
 * @example
 * ```ts
 * rewriteNpmRange('^17.0.0 || ^18.0.0', '19.1.0') // '^17.0.0 || ^18.0.0 || ^19.0.0'
 * rewriteNpmRange('>=1.2.0 <2.0.0', '2.1.0') // '>=2.1.0 <3.0.0'
 * ```
 */
export function rewriteNpmRange(
  range: string,
  version: string,
  options: RangeRewriteOptions = {},
): string | null {
  const declared = range.trim()
  if (!declared || !EXACT.test(version))
    return null

  const branches = declared.split('||').map(branch => branch.trim())
  const hyphen = /^v?(\d[\w.+-]*)\s+-\s+v?(\d[\w.+-]*)$/.exec(declared)

  if (options.widen || branches.length > 1) {
    const isUnderstood = branches.every(branch => parseComparators(branch) || /\s-\s/.test(branch))
    if (!isUnderstood || admits(declared, version))
      return null
    return `${declared} || ${compatibleLine(version)}`
  }

  if (hyphen)
    return admits(declared, version) ? null : `${hyphen[1]} - ${version}`

  const comparators = parseComparators(declared)
  if (!comparators)
    return null

  const [only] = comparators
  let rewritten: string | null
  if (comparators.length > 1 || only!.operator.startsWith('<') || only!.operator === '>') {
    rewritten = rewriteWindow(comparators, version)
  }
  // `~1.2` allows as much as `1.2` does, and `~1.4.7` would allow less.
  else if (/[x*]/i.test(only!.version) || (/^(?:|=|~>?)$/.test(only!.operator) && !EXACT.test(only!.version))) {
    rewritten = `${only!.operator}${rewritePartial(only!.version, version)}`
  }
  else {
    const prefix = /^(?:\^|~>?|>=|=)?\s*v?/i.exec(declared)![0]
    rewritten = `${prefix}${version}`
  }

  return rewritten && rewritten !== declared && admits(rewritten, version) ? rewritten : null
}

/**
 * The versions a declared range could move to, newest first.
 *
 * Leaves out any version the range has no way to adopt, or already covers by
 * design. Those would be proposed again on every run and never change a file.
 *
 * @param range - Range exactly as declared
 * @param currentVersion - Version the package is on
 * @param versions - Published versions that may be proposed
 * @param options - Passed on to {@link rewriteNpmRange}
 */
export function npmUpgrades(
  range: string,
  currentVersion: string,
  versions: string[],
  options: RangeRewriteOptions = {},
): VersionCandidate[] {
  return versions
    .filter(version => EXACT.test(version)
      && Bun.semver.order(version, currentVersion) > 0
      && rewriteNpmRange(range, version, options) !== null)
    .sort((a, b) => Bun.semver.order(b, a))
    .map(version => ({ version, updateType: getUpdateType(currentVersion, version) }))
}
