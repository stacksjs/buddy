/** One release as the span walker needs it. */
export interface SpanRelease {
  /** Tag name, with or without a leading `v` */
  version: string
  body: string
  htmlUrl?: string
  isPrerelease?: boolean
}

/** Release notes spanning an upgrade, with what was left out. */
export interface ReleaseSpan {
  /** Rendered notes, newest boundary first */
  notes: string
  /** Versions actually included */
  included: string[]
  /**
   * Versions inside the span that were dropped, and why.
   *
   * Reported rather than silently discarded: an analysis based on partial
   * notes is worth flagging, since the breaking change it missed may be in
   * exactly the release nobody read.
   */
  omitted: Array<{ version: string, reason: 'patch-release' | 'budget' }>
  /** Whether the walk stopped before reaching the current version */
  truncated: boolean
}

/** How much of a release span to spend on prose. */
export const DEFAULT_SPAN_BUDGET = 24_000

const SEMVER = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?/

interface ParsedVersion {
  major: number
  minor: number
  patch: number
  prerelease: string
}

/** Parse a tag (including monorepo `pkg@1.2.3`) or range floor into a comparable version. */
function parse(version: string): ParsedVersion | null {
  let cleaned = version.trim().replace(/^(?:>=|<=|[~^><=])+\s*/, '')
  // Monorepo release tags use `<pkg>@<version>` (e.g. `vitest@3.0.0`, `@scope/pkg@5.0.0`).
  const atIndex = cleaned.lastIndexOf('@')
  if (atIndex > 0)
    cleaned = cleaned.slice(atIndex + 1).trim()
  const match = SEMVER.exec(cleaned)
  if (!match)
    return null
  return {
    major: Number(match[1]),
    minor: match[2] !== undefined ? Number(match[2]) : 0,
    patch: match[3] !== undefined ? Number(match[3]) : 0,
    prerelease: match[4] ?? '',
  }
}

function isPrereleaseRelease(release: SpanRelease): boolean {
  if (release.isPrerelease)
    return true
  const parsed = parse(release.version)
  return Boolean(parsed?.prerelease)
}

function compare(a: ParsedVersion, b: ParsedVersion): number {
  const core = a.major - b.major || a.minor - b.minor || a.patch - b.patch
  if (core !== 0)
    return core
  if (!a.prerelease && !b.prerelease)
    return 0
  if (!a.prerelease)
    return 1
  if (!b.prerelease)
    return -1
  return a.prerelease.localeCompare(b.prerelease)
}

/**
 * Whether a version is inside `(from, to]`.
 *
 * Half-open at the bottom: the version already installed has nothing to say
 * about what changed, and closed at the top because the target release is the
 * one being adopted.
 */
function isInSpan(version: string, from: string, to: string): boolean {
  const [v, f, t] = [parse(version), parse(from), parse(to)]
  if (!v || !f || !t)
    return false
  return compare(v, f) > 0 && compare(v, t) <= 0
}

/** Whether a version is a major or minor boundary (`x.y.0`). */
function isBoundary(version: string): boolean {
  return parse(version)?.patch === 0
}

/**
 * Collect the release notes that describe a version span.
 *
 * A 5.x → 7.x upgrade is not described by the newest release: the breaking
 * changes live in the 6.0.0 and 7.0.0 notes, which a "latest releases" fetch
 * scrolls straight past. This walks the whole span and keeps the boundaries,
 * because `x.y.0` is where a project documents what it broke and patch
 * releases almost never are.
 *
 * The target release is always kept even if it is a patch, since it is the
 * version actually being adopted.
 *
 * @param releases - Releases newest-first, as the provider returned them
 * @param fromVersion - Version currently installed
 * @param toVersion - Version being upgraded to
 * @param budget - Character budget for the rendered notes
 * @returns The rendered span and an honest account of what it left out
 * @example
 * ```ts
 * const span = collectSpanNotes(releases, '5.2.1', '7.0.0')
 * const result = await attemptMajorUpgrade({ ...options, releaseNotes: span.notes })
 * ```
 */
export function collectSpanNotes(
  releases: SpanRelease[],
  fromVersion: string,
  toVersion: string,
  budget: number = DEFAULT_SPAN_BUDGET,
): ReleaseSpan {
  const parsedTo = parse(toVersion)
  const targetIsPrerelease = Boolean(parsedTo?.prerelease)

  const inSpan = releases.filter((release) => {
    const parsedRel = parse(release.version)
    const isExactTarget = Boolean(parsedRel && parsedTo && compare(parsedRel, parsedTo) === 0)
    if (isPrereleaseRelease(release) && !(targetIsPrerelease && isExactTarget))
      return false
    return isInSpan(release.version, fromVersion, toVersion)
  })

  const omitted: ReleaseSpan['omitted'] = []
  const kept: SpanRelease[] = []

  for (const release of inSpan) {
    const parsedRel = parse(release.version)
    const isTarget = Boolean(parsedRel && parsedTo && compare(parsedRel, parsedTo) === 0)

    if (isBoundary(release.version) || isTarget)
      kept.push(release)
    else
      omitted.push({ version: release.version, reason: 'patch-release' })
  }

  // Newest first: the target release and the majors nearest it are the ones
  // worth spending budget on if the span does not fit.
  const zero: ParsedVersion = { major: 0, minor: 0, patch: 0, prerelease: '' }
  kept.sort((a, b) => compare(parse(b.version) ?? zero, parse(a.version) ?? zero))

  const separator = '\n\n---\n\n'
  const sections: string[] = []
  const included: string[] = []
  let spent = 0

  for (const release of kept) {
    const section = renderRelease(release)
    const prefixLen = sections.length > 0 ? separator.length : 0
    const addition = prefixLen + section.length
    if (spent + addition > budget) {
      // If the very first (newest/target) release alone exceeds the budget,
      // include a truncated slice rather than discarding the target major entirely.
      if (sections.length === 0 && budget > 80) {
        const suffix = '\n\n… [truncated]'
        const clipped = `${section.slice(0, Math.max(0, budget - suffix.length))}${suffix}`
        sections.push(clipped)
        included.push(release.version)
        spent += clipped.length
        continue
      }
      omitted.push({ version: release.version, reason: 'budget' })
      continue
    }
    sections.push(section)
    included.push(release.version)
    spent += addition
  }

  const parsedFrom = parse(fromVersion)
  const isDifferentVersion = parsedFrom && parsedTo
    ? compare(parsedFrom, parsedTo) !== 0
    : fromVersion.trim() !== toVersion.trim()

  return {
    notes: sections.join(separator),
    included,
    omitted,
    // Nothing in the span at all, when the span is real, means the release
    // list did not reach back far enough.
    truncated: inSpan.length === 0 && isDifferentVersion,
  }
}

function renderRelease(release: SpanRelease): string {
  const heading = release.htmlUrl
    ? `## [${release.version}](${release.htmlUrl})`
    : `## ${release.version}`

  return `${heading}\n\n${release.body.trim()}`.trim()
}

/**
 * Describe what a span left out, for the pull request body.
 *
 * @param span - The collected span
 * @returns A one-line note, or empty when nothing was dropped
 */
export function describeSpanGaps(span: ReleaseSpan): string {
  if (span.truncated)
    return '⚠️ No release notes were found for this version span; the analysis below is based on usage sites alone.'

  const dropped = span.omitted.filter(entry => entry.reason === 'budget')
  if (dropped.length === 0)
    return ''

  return `⚠️ ${dropped.length} release(s) in this span were omitted for length: ${
    dropped.map(entry => entry.version).join(', ')
  }.`
}
