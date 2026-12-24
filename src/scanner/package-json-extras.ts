import type { Dependency, PackageUpdate } from '../types'

/** Runtimes buddy knows how to resolve a version for. */
export const KNOWN_ENGINES: Record<string, { registry: 'npm' | 'github' | 'lts', source: string }> = {
  // Only the releases that are kept up: an odd one is dropped after half a year.
  node: { registry: 'lts', source: 'nodejs' },
  bun: { registry: 'npm', source: 'bun' },
  npm: { registry: 'npm', source: 'npm' },
  pnpm: { registry: 'npm', source: 'pnpm' },
  yarn: { registry: 'npm', source: 'yarn' },
  deno: { registry: 'github', source: 'denoland/deno' },
}

/**
 * Extract `engines` as dependencies.
 *
 * An engine constraint is a dependency in every way that matters — it pins
 * what the project runs on, it goes stale, and a security release in Node is
 * exactly as worth knowing about as one in a library. It is separated from
 * ordinary dependencies only because bumping it is a deployment decision, so
 * it is reported with its own dependency type and left off by default.
 *
 * @param engines - The `engines` object from a package.json
 * @param file - Manifest path, for attribution
 * @returns Dependencies, one per known engine
 * @example
 * ```ts
 * extractEngines({ node: '>=20' }, 'package.json')
 * // [{ name: 'node', currentVersion: '>=20', type: 'engines', … }]
 * ```
 */
export function extractEngines(engines: unknown, file: string): Dependency[] {
  if (typeof engines !== 'object' || engines === null || Array.isArray(engines))
    return []

  const dependencies: Dependency[] = []

  for (const [name, constraint] of Object.entries(engines as Record<string, unknown>)) {
    if (typeof constraint !== 'string' || !constraint.trim())
      continue

    // An unknown engine has no registry to ask, and guessing at one would
    // resolve versions for an unrelated package with the same name.
    if (!KNOWN_ENGINES[name])
      continue

    dependencies.push({
      name,
      currentVersion: constraint.trim(),
      type: 'engines',
      file,
      metadata: { engine: 'true', source: KNOWN_ENGINES[name].source },
    })
  }

  return dependencies
}

/** A version another field pins, and where the pin came from. */
export interface ResolutionPin {
  name: string
  version: string
  /** `overrides`, `resolutions`, or `pnpm.overrides` */
  field: string
  /** Set when it only applies under a parent, or to some versions */
  isScoped?: true
}

/**
 * Collect the versions `overrides` and `resolutions` pin.
 *
 * A package pinned by an override cannot be updated by editing the dependency
 * that declares it: the override wins at install time regardless. Proposing
 * one anyway produces a pull request that changes `package.json`, passes CI,
 * merges, and installs exactly the same tree as before — which is worse than
 * no pull request, because it looks like progress.
 *
 * Nested override objects are walked, since npm allows an override to apply
 * only under a particular parent.
 *
 * @param packageData - Parsed package.json
 * @returns Every pin found, with the field it came from
 */
function normalizeOverrideTarget(selector: string): string {
  // Handle Yarn/pnpm selector chains (`a>b`, `**/foo`, `a/b`, `@a/b/@c/d`)
  // and versioned keys (`foo@^1.0.0`, `@scope/pkg@2.0.0`).
  const lastGt = selector.split('>').pop()?.trim() ?? selector.trim()
  const withoutWildcardPrefix = lastGt.replace(/^\*\*\/+/, '')

  // Walk Yarn v1 slash-separated chains while keeping `@scope/name` intact.
  const segments = withoutWildcardPrefix.split('/').filter(Boolean)
  let target = withoutWildcardPrefix
  if (segments.length >= 2) {
    const prev = segments[segments.length - 2]
    const last = segments[segments.length - 1]
    target = prev.startsWith('@') ? `${prev}/${last}` : last
  }

  const atIndex = target.startsWith('@')
    ? target.indexOf('@', 1)
    : target.indexOf('@')
  return atIndex > 0 ? target.slice(0, atIndex) : target
}

export function collectResolutionPins(packageData: unknown): ResolutionPin[] {
  if (typeof packageData !== 'object' || packageData === null)
    return []

  const data = packageData as Record<string, unknown>
  const pins: ResolutionPin[] = []

  const walk = (table: unknown, field: string, isNested = false): void => {
    if (typeof table !== 'object' || table === null || Array.isArray(table))
      return

    for (const [rawName, value] of Object.entries(table as Record<string, unknown>)) {
      if (rawName === '.')
        continue

      const name = normalizeOverrideTarget(rawName)
      if (!name)
        continue

      // `a>b`, `a/b` and `b@^1` each name something narrower than `b`.
      const scope = isNested || rawName.replace(/^\*\*\/+/, '').trim() !== name ? { isScoped: true as const } : {}

      if (typeof value === 'string' && value.trim()) {
        pins.push({ name, version: value.trim(), field, ...scope })
        continue
      }

      // npm's nested form: { "foo": { ".": "1.0", "bar": "2.0" } }
      if (typeof value === 'object' && value !== null) {
        const nested = value as Record<string, unknown>
        if (typeof nested['.'] === 'string' && nested['.'].trim())
          pins.push({ name, version: nested['.'].trim(), field, ...scope })
        walk(value, field, true)
      }
    }
  }

  walk(data.overrides, 'overrides')
  walk(data.resolutions, 'resolutions')
  walk((data.pnpm as Record<string, unknown> | undefined)?.overrides, 'pnpm.overrides')

  return pins
}

/**
 * Whether a pin holds a package at a version an update would not reach.
 *
 * An override naming a range that already admits the new version is not
 * holding anything back — only an exact pin, or one that excludes it, is.
 *
 * @param pin - The pin to test
 * @param newVersion - Version an update would propose
 * @returns Whether the pin would defeat the update
 */
export function pinBlocksUpdate(pin: ResolutionPin, newVersion: string): boolean {
  const constraint = pin.version.trim()
  const target = newVersion.trim().replace(/^(?:>=|<=|[~^><=])+\s*/, '').replace(/^v/, '')

  // npm `$pkg` self-reference overrides follow the root manifest's own
  // dependency version, so updating the root manifest updates the override too.
  if (constraint.startsWith('$'))
    return false

  // Non-semver specifiers (`npm:other@1`, `file:../pkg`, `git+https://...`)
  // cannot be satisfied by updating a version range; report them as blocking.
  if (/^(?:npm|file|link|workspace|catalog|git(?:\+[a-z]+)?|github|gitlab|bitbucket|https?):/i.test(constraint))
    return true

  // A semver range (`^`, `~`, `>=`, `*`, `1.x`, `1.2`, `1.0.0 - 3.0.0`, `||`)
  // that already covers the proposed version does not block it.
  const isRange = /^[\^~><=*]/.test(constraint)
    || /\b[xX*]\b|\.[xX*]/.test(constraint)
    || /\s-\s|\|\|/.test(constraint)
    || /^v?\d+(?:\.\d+)?$/.test(constraint)
  if (isRange) {
    const validTokens = /^(?:(?:>=|<=|>|<|=|\^|~)?v?(?:\d+|x|X|\*)(?:\.(?:\d+|x|X|\*)(?:\.(?:\d+|x|X|\*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?)?|\*)$/
    const isValidRange = constraint.split('||').every((branch) => {
      const tokens = branch.trim().split(/\s+/).filter(Boolean)
      return tokens.length > 0 && tokens.every(token => token === '-' || validTokens.test(token))
    })
    if (!isValidRange)
      return true
    try {
      return !Bun.semver.satisfies(target, constraint)
    }
    catch {
      return true
    }
  }

  // An exact pin blocks anything that is not exactly it.
  return constraint.replace(/^v/, '') !== target
}

/**
 * Resolve the newest version of a known engine.
 *
 * npm-published runtimes are looked up on the registry, Deno on GitHub, and Node
 * among its long-term support releases. All are behind injected lookups so the
 * caller reuses whatever clients and caching it already has.
 *
 * @param engine - Engine name, as it appears under `engines`
 * @param lookups - Registry and release lookups
 * @returns The newest version, or null when it cannot be resolved
 */
export async function resolveEngineVersion(
  engine: string,
  lookups: {
    npm: (name: string) => Promise<string | null>
    github: (repo: string) => Promise<string | null>
    lts: (product: string) => Promise<string | null>
  },
): Promise<string | null> {
  const known = KNOWN_ENGINES[engine]
  if (!known)
    return null

  const version = await lookups[known.registry](known.source)

  return version ? version.replace(/^v/, '') : null
}

/**
 * Propose a new engine constraint, preserving its shape.
 *
 * An engine constraint is usually a floor (`>=20`), and rewriting it to an
 * exact version would turn "runs on 20 or newer" into "runs only on 20.11.1" —
 * which breaks every contributor on a different patch release. The operator
 * and the precision are both carried across.
 *
 * @param constraint - The declared constraint
 * @param latest - Newest available version
 * @returns The new constraint, or null when it already admits `latest`
 * @example
 * ```ts
 * bumpEngineConstraint('>=20', '22.3.0')  // '>=22'
 * bumpEngineConstraint('>=20', '20.11.1') // null — already satisfied
 * ```
 */
export function bumpEngineConstraint(constraint: string, latest: string): string | null {
  const match = /^\s*(>=|\^|~|>|=)?\s*v?(\d+(?:\.\d+)*)\s*$/.exec(constraint)
  if (!match)
    return null

  const [, operator = '', declared] = match
  // `>20` admits whatever comes, and `>22` would shut 22 itself out.
  if (operator === '>')
    return null
  const latestMatch = /^\s*v?(\d+(?:\.\d+)*)/.exec(latest)
  if (!latestMatch)
    return null

  const declaredParts = declared.split('.').map(Number)
  const latestParts = latestMatch[1].split('.').map(Number)

  // Matched to the precision the author wrote: someone who pinned `>=20` gets
  // `>=22`, not `>=22.3.0`.
  const truncated = latestParts.slice(0, declaredParts.length)

  // Lexicographic, not "any greater and none lesser": `22.3` follows `20.5`
  // because the first differing component is larger, even though the second
  // is smaller. Comparing component-wise without stopping at the first
  // difference would call that a downgrade.
  let isNewer = false
  for (let index = 0; index < truncated.length; index++) {
    const difference = truncated[index] - (declaredParts[index] ?? 0)
    if (difference !== 0) {
      isNewer = difference > 0
      break
    }
  }

  if (!isNewer)
    return null

  return `${operator}${truncated.join('.')}`
}

/**
 * Classify an engine bump by the first component that changed.
 *
 * Constraints carry operators and are often imprecise (`>=20`), so semver
 * ordering cannot be applied to them directly. Comparing the numeric parts
 * positionally is what the constraint means anyway.
 *
 * @param current - The declared constraint
 * @param next - The proposed constraint
 * @returns The semver impact of the change
 * @example
 * ```ts
 * engineUpdateType('>=20', '>=22')     // 'major'
 * engineUpdateType('>=20.5', '>=20.9') // 'minor'
 * ```
 */
export function engineUpdateType(current: string, next: string): PackageUpdate['updateType'] {
  const parts = (value: string): number[] => (/(\d+(?:\.\d+)*)/.exec(value)?.[1] ?? '0').split('.').map(Number)
  const before = parts(current)
  const after = parts(next)

  if ((after[0] ?? 0) !== (before[0] ?? 0))
    return 'major'
  if ((after[1] ?? 0) !== (before[1] ?? 0))
    return 'minor'
  return 'patch'
}

/**
 * Rewrite engine constraints in a package.json's text.
 *
 * String replacement rather than parse-and-serialise, for the same reason the
 * dependency writer does it: the file's indentation, key order and trailing
 * newline are somebody's choices, and re-serialising would silently discard
 * them in a pull request that claims to touch one line.
 *
 * Scoped to the `engines` object, so an engine whose name is also a dependency
 * — `npm`, `yarn` — is not rewritten in `devDependencies` by mistake.
 *
 * @param content - Current package.json text
 * @param updates - Engine updates to apply
 * @returns The rewritten text, unchanged when nothing matched
 */
export function applyEngineUpdates(content: string, updates: PackageUpdate[]): string {
  const block = /("engines"\s*:\s*\{)([\s\S]*?)(\})/.exec(content)
  if (!block)
    return content

  const [whole, open, body, close] = block
  let next = body

  for (const update of updates) {
    if (update.dependencyType !== 'engines')
      continue

    const name = update.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const current = update.currentVersion.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    next = next.replace(
      new RegExp(`("${name}"\\s*:\\s*")\\s*${current}\\s*(")`),
      (_m, openQuote: string, closeQuote: string) => `${openQuote}${update.newVersion}${closeQuote}`,
    )
  }

  return next === body ? content : content.replace(whole, () => `${open}${next}${close}`)
}
