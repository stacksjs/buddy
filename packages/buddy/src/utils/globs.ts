import { Glob } from 'bun'

/** A compiled include/exclude pattern set. */
export interface PathMatcher {
  /** Whether a path passes the filter */
  matches: (path: string) => boolean
}

/**
 * Compile gitignore-style patterns into a matcher.
 *
 * Patterns are evaluated in order and the last one to match decides, so a
 * broad exclude can be re-opened by a later include — the same rule gitignore
 * uses, which is what people expect when they write these by hand.
 *
 * A set containing only exclusions implies "include everything else"; a set
 * with any inclusion implies "exclude everything else".
 *
 * @param patterns - Globs, `!`-prefixed to exclude
 * @returns A matcher, or one that accepts everything when no patterns are given
 * @example
 * ```ts
 * const matcher = createPathMatcher(['src/**', '!src/generated/**'])
 * matcher.matches('src/app.ts') // true
 * matcher.matches('src/generated/api.ts') // false
 * ```
 */
/** Normalize path separators, leading `./`, and leading `/` consistently. */
function normalizePath(input: string): string {
  return input.replaceAll('\\', '/').replace(/^(?:\/+|\.\/)+/, '')
}

/** Normalize a glob pattern while preserving escaped glob metacharacters (`\[`, `\]`, `\*`). */
function normalizePattern(raw: string): string {
  const trimmed = raw.trim()
  // Only convert Windows directory backslashes — never backslashes escaping glob metacharacters.
  const withSlashes = trimmed.replace(/\\(?![*?[\]{}!\\])/g, '/').replace(/^(?:\/+|\.\/)+/, '')
  if (!withSlashes)
    return ''
  return withSlashes.endsWith('/') ? `${withSlashes}**` : withSlashes
}

/** A pattern that matches one path and no other, whatever characters it has. */
export function escapeGlob(path: string): string {
  return path.replace(/[*?[\]{}!\\]/g, '\\$&')
}

function compileGlob(pattern: string): Glob | null {
  try {
    return new Glob(pattern)
  }
  catch {
    return null
  }
}

export function createPathMatcher(patterns?: string[]): PathMatcher {
  if (!patterns || patterns.length === 0)
    return { matches: () => true }

  const rawEntries = patterns.map(raw => raw.trim()).filter(Boolean)
  if (rawEntries.length === 0)
    return { matches: () => true }

  const compiled = rawEntries
    .map((trimmed) => {
      const negated = trimmed.startsWith('!')
      const pattern = normalizePattern(negated ? trimmed.slice(1) : trimmed)
      if (!pattern)
        return null
      const glob = compileGlob(pattern)
      return glob ? { negated, glob, pattern } : null
    })
    .filter((entry): entry is { negated: boolean, glob: Glob, pattern: string } => entry !== null)

  if (compiled.length === 0)
    return { matches: () => true }

  const hasInclude = compiled.some(entry => !entry.negated)

  return {
    matches(path: string): boolean {
      const normalized = normalizePath(path)
      // Absent any positive pattern, everything is included until excluded.
      let included = !hasInclude

      for (const entry of compiled) {
        if (!safeMatch(entry.glob, normalized))
          continue
        included = !entry.negated
      }

      return included
    },
  }
}

/**
 * Find the instructions that apply to a path.
 *
 * All matching entries apply, ordered from least to most specific, so a
 * repository-wide rule and a directory-specific one compose rather than one
 * silently replacing the other.
 *
 * @param path - Repository-relative path
 * @param instructions - Glob-keyed guidance
 * @returns Matching instructions, most specific last
 */
export function instructionsForPath(
  path: string,
  instructions?: Array<{ path: string, instructions: string }>,
): string[] {
  if (!instructions?.length)
    return []

  const normalized = normalizePath(path)

  return instructions
    .filter((entry) => {
      const pattern = normalizePattern(entry.path)
      if (!pattern)
        return false
      const glob = compileGlob(pattern)
      return glob ? safeMatch(glob, normalized) : false
    })
    // Specificity is approximated by pattern length, which orders
    // `src/**` before `src/security/**` without needing a glob parser.
    .sort((a, b) => a.path.length - b.path.length)
    .map(entry => entry.instructions)
}

/**
 * Match a glob without letting a malformed pattern abort the run.
 *
 * A bad pattern in config should exclude nothing rather than crash a review.
 */
function safeMatch(glob: Glob, path: string): boolean {
  try {
    return glob.match(path)
  }
  catch {
    return false
  }
}
