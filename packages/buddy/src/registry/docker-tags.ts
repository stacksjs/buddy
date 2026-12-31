/** A tag parsed into the parts that decide whether it is an upgrade. */
export interface ParsedTag {
  raw: string
  /** Numeric components, most significant first */
  version: number[]
  /**
   * Variant suffix such as `alpine` or `slim`, normalized to lower case, with
   * any pre-release marker removed.
   *
   * The two are separated because they mean different things: a variant says
   * which image this is, a pre-release marker says how finished it is. Leaving
   * `rc1` in the variant would make `2.0-rc1` a different image from `2.0`
   * rather than an earlier build of it.
   */
  suffix: string
  /** Whether the tag names a pre-release */
  prerelease: boolean
}

// A trailing number (with optional dot/dash separator) is part of the marker,
// not a boundary: `rc1`, `rc.1`, `beta2`, and `alpha3` are the forms projects
// actually publish, and `\b` between `c` and `1` does not exist.
const PRERELEASE = /(?:^|[-_.])(?:rc|alpha|beta|pre|dev|nightly|canary|snapshot|edge|next)(?:[._-]?\d+(?:\.\d+)*)?(?=$|[-_.])/gi

/**
 * Parse a Docker tag.
 *
 * Docker tags are not semver and cannot be treated as such: `1.2`, `18`,
 * `20.11.1-alpine3.19` and `bookworm` are all ordinary. What matters is the
 * leading numeric run (bounded by a delimiter or end-of-string so hex SHAs
 * like `20a3f9c` are rejected) and whatever variant follows it.
 *
 * @param tag - The raw tag
 * @returns The parsed tag, or null when it carries no version at all
 */
export function parseTag(tag: string): ParsedTag | null {
  const match = /^v?(\d+(?:\.\d+)*)(?=$|[-_.])(.*)$/.exec(tag.trim())
  if (!match)
    return null

  const [, numbers, rest] = match
  PRERELEASE.lastIndex = 0
  const prerelease = PRERELEASE.test(rest)

  PRERELEASE.lastIndex = 0
  const suffix = rest
    .replace(PRERELEASE, '')
    .replace(/^[-_.]+/, '')
    .toLowerCase()

  return {
    raw: tag,
    version: numbers.split('.').map(Number),
    suffix,
    prerelease,
  }
}

/** Compare two version component arrays, longest-common-prefix style. */
export function compareVersions(a: number[], b: number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0)
      return diff
  }

  // `1.2.3` is more specific than `1.2`; prefer it when both name the same
  // version, since it is what a maintainer would have pinned.
  return a.length - b.length
}

/**
 * Whether two suffixes name the same image variant.
 *
 * Compares every dash/underscore-separated variant token while stripping
 * trailing distro version numbers (so `alpine3.18` and `alpine3.19` match,
 * while `fpm-alpine` vs `fpm-bookworm` and `bookworm-slim` vs `bookworm` do not).
 */
/** The distribution release in a variant: `alpine3.19` → `[3, 19]`, `alpine` → `[]`. */
function distroRelease(suffix: string): number[] {
  const release = suffix.split(/[-_]+/).map(token => ROLLING_DISTRO_PREFIXES.exec(token)?.[2]).find(Boolean)
  return release ? release.split('.').map(Number) : []
}

const ROLLING_DISTRO_PREFIXES = /^(alpine|debian|ubuntu|centos|fedora|ubi|rockylinux|almalinux|amazonlinux)(\d+(?:\.\d+)*)$/

export function sameVariant(a: string, b: string): boolean {
  const normalize = (value: string): string =>
    value
      .trim()
      .toLowerCase()
      .split(/[-_]+/)
      .filter(Boolean)
      .map((token) => {
        const distro = ROLLING_DISTRO_PREFIXES.exec(token)
        return distro ? distro[1] : token
      })
      .join('-')

  return normalize(a) === normalize(b)
}

/**
 * Find the newest tag that is an upgrade of the current one.
 *
 * @see {@link selectUpgradeTags} for what counts as an upgrade
 * @example
 * ```ts
 * selectLatestTag('20.10-alpine', ['20.11-alpine', '21.0', '20.11-slim'])
 * // '20.11-alpine'
 * ```
 */
export function selectLatestTag(
  currentTag: string,
  available: string[],
  options: { includePrerelease?: boolean } = {},
): string | null {
  return selectUpgradeTags(currentTag, available, options)[0] ?? null
}

/**
 * Find every tag that is an upgrade of the current one, newest first.
 *
 * Variant is preserved absolutely: an `-alpine` image must not be "updated"
 * to a Debian one. That would swap the base distribution underneath a
 * Dockerfile whose later `RUN apk add …` lines would then fail — a change
 * nobody asked for, arriving as a dependency bump.
 *
 * @param currentTag - The tag in the file
 * @param available - Tags the registry reported
 * @param options - Whether to consider pre-releases
 * @returns The newer tags, empty when there is nothing better
 */
export function selectUpgradeTags(
  currentTag: string,
  available: string[],
  options: { includePrerelease?: boolean } = {},
): string[] {
  const current = parseTag(currentTag)
  // A non-version tag (`latest`, `bookworm`, `stable`) is a moving target the
  // registry already updates; proposing a version for it would pin something
  // the author deliberately left floating.
  if (!current)
    return []

  const currentDistro = distroRelease(current.suffix)
  // `20-alpine3.19` pins its distribution and `20-alpine` follows it. An update
  // moves the pin forward, and never adds or removes one.
  const keepsDistroPin = (tag: ParsedTag): boolean => {
    const distro = distroRelease(tag.suffix)
    return distro.length === currentDistro.length && compareVersions(distro, currentDistro) >= 0
  }

  const compareTags = (a: ParsedTag, b: ParsedTag): number => {
    const versionDiff = compareVersions(a.version, b.version)
    if (versionDiff !== 0)
      return versionDiff
    // Stable beats prerelease at the same numeric version (`2.0.0` > `2.0.0-rc1`).
    if (a.prerelease !== b.prerelease)
      return a.prerelease ? -1 : 1
    // Tie-break two prereleases lexicographically/numerically (`rc.1` > `alpha.1`).
    if (a.prerelease && b.prerelease) {
      const preDiff = a.raw.localeCompare(b.raw, undefined, { numeric: true, sensitivity: 'base' })
      if (preDiff !== 0)
        return preDiff
    }
    // Tie-break rolling distro versions (`alpine3.19` > `alpine3.18`).
    const aDistro = distroRelease(a.suffix)
    const bDistro = distroRelease(b.suffix)
    if (aDistro.length > 0 && bDistro.length > 0) {
      const distroDiff = compareVersions(aDistro, bDistro)
      if (distroDiff !== 0)
        return distroDiff
    }
    return 0
  }

  // Reject calendar (YYYYMMDD) or >4-digit build tags when current is a small major version
  // (e.g. `node:20` must not jump to `node:20240501`).
  const isCalendarOrBuildScale = (v: number[]): boolean =>
    v.length === 1 && v[0] >= 10000
  const currentIsCalendar = isCalendarOrBuildScale(current.version)

  const candidates = available
    .map(parseTag)
    .filter((tag): tag is ParsedTag => tag !== null)
    .filter(tag => currentIsCalendar || !isCalendarOrBuildScale(tag.version))
    .filter(tag => options.includePrerelease ? true : !tag.prerelease)
    .filter(tag => sameVariant(tag.suffix, current.suffix) && keepsDistroPin(tag))
    // Matching the current tag's precision keeps `18` on `18`/`19` rather than
    // rewriting it to `18.20.4` — the author chose that precision.
    .filter(tag => tag.version.length === current.version.length)
    .filter(tag => compareTags(tag, current) > 0)

  // Of builds of one version, the one on the distribution already used comes
  // first. The next release of that arrives as an update of its own.
  const isOnCurrentDistro = (tag: ParsedTag): number => Number(compareVersions(distroRelease(tag.suffix), currentDistro) === 0)
  return candidates
    .sort((a, b) => (compareVersions(b.version, a.version) || isOnCurrentDistro(b) - isOnCurrentDistro(a) || compareTags(b, a)))
    .map(tag => tag.raw)
}

/**
 * Classify a tag change, for grouping and strategy filtering.
 *
 * @param from - Current tag
 * @param to - Proposed tag
 * @returns The update type, defaulting to `patch` when unclear
 */
export function tagUpdateType(from: string, to: string): 'major' | 'minor' | 'patch' {
  const a = parseTag(from)
  const b = parseTag(to)
  if (!a || !b)
    return 'patch'

  // Moving `alpine3.19` or `debian11` changes every package the image installs.
  const changes = [sizeOfChange(a.version, b.version), sizeOfChange(distroRelease(a.suffix), distroRelease(b.suffix))]
  return changes.includes('major') ? 'major' : changes.includes('minor') ? 'minor' : 'patch'
}

function sizeOfChange(from: number[], to: number[]): 'major' | 'minor' | 'patch' {
  if ((from[0] ?? 0) !== (to[0] ?? 0))
    return 'major'
  return (from[1] ?? 0) !== (to[1] ?? 0) ? 'minor' : 'patch'
}
