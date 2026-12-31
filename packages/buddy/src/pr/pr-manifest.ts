import type { PackageUpdate, PRManifest, PRManifestUpdate, UpdateGroup } from '../types'

/**
 * Marker that opens the manifest comment. Kept stable across schema versions —
 * the version lives inside the payload so a parser can decide what to do with
 * a newer manifest instead of failing to find it at all.
 */
const MANIFEST_OPEN = '<!-- buddy:manifest'
const MANIFEST_CLOSE = '-->'

/** Schema version emitted by this build. */
export const MANIFEST_SCHEMA_VERSION = 1

/**
 * Hard ceiling on the serialized manifest.
 *
 * The manifest is reserved out of the PR body budget before the prose is
 * truncated, so it cannot be allowed to grow without bound — a monorepo group
 * with hundreds of packages would otherwise push the body past GitHub's
 * 65,536 character limit on its own. Manifests above this size shed optional
 * fields first, then rows.
 */
export const MANIFEST_MAX_LENGTH = 30000

/**
 * Matches a manifest block and captures its JSON payload.
 *
 * Forbids nested HTML comment delimiters (`<!--` / `-->`) so an unclosed
 * forged comment inside untrusted release notes cannot swallow Buddy's real
 * trailing manifest.
 */
const MANIFEST_REGEX_GLOBAL = /<!--\s*buddy:manifest\s+v(\d+)\s*((?:(?!<!--|-->)[\s\S])*?)-->/g

function toManifestUpdate(update: PackageUpdate): PRManifestUpdate {
  return {
    name: update.name,
    current: update.currentVersion,
    target: update.newVersion,
    type: update.updateType,
    file: update.file,
    dependencyType: update.dependencyType,
  }
}

/**
 * Serializes package updates into the HTML comment embedded in every PR body.
 *
 * The payload is what `rebase`, auto-close and the dashboard read back, so it
 * has to survive body truncation — callers append it *after* any truncation
 * pass rather than treating it as ordinary body content.
 *
 * @param updates - Updates contained in the pull request
 * @param meta - Group name, strategy and branch recorded for diagnostics
 * @returns The manifest comment, including a leading newline
 * @example
 * ```ts
 * body += serializeManifest(group.updates, { group: group.name })
 * ```
 */
export function serializeManifest(
  updates: PackageUpdate[],
  meta: { group?: string, strategy?: string, branch?: string, generatedAt?: string } = {},
): string {
  const base: PRManifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    updates: [],
    ...(meta.group ? { group: meta.group } : {}),
    ...(meta.strategy ? { strategy: meta.strategy } : {}),
    ...(meta.branch ? { branch: meta.branch } : {}),
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
  }

  const full = updates.map(toManifestUpdate)
  let rendered = render({ ...base, updates: full })
  if (rendered.length <= MANIFEST_MAX_LENGTH)
    return rendered

  // First shed the fields no consumer needs to reconstruct a rebase: the
  // semver bucket and declaration site are both derivable from the versions
  // and the file.
  const minimal: PRManifestUpdate[] = full.map(({ name, current, target, file }) => ({ name, current, target, file }))
  rendered = render({ ...base, updates: minimal })
  if (rendered.length <= MANIFEST_MAX_LENGTH)
    return rendered

  // Still too large: drop rows and say so, so consumers that need the complete
  // set (rebase group matching) can refuse rather than act on a partial view.
  let kept = minimal.length
  while (kept > 0) {
    kept = Math.floor(kept * 0.9)
    rendered = render({ ...base, updates: minimal.slice(0, kept), truncated: true })
    if (rendered.length <= MANIFEST_MAX_LENGTH)
      return rendered
  }

  return render({ ...base, updates: [], truncated: true })
}

function render(manifest: PRManifest): string {
  // Compact JSON: the manifest competes with release notes for the 65,536
  // character body budget, and nothing reads it by eye. Escape HTML comment
  // delimiters using valid JSON unicode escapes so arbitrary values (like a
  // group name containing `-->`) cannot break out of the comment block.
  const json = JSON.stringify(manifest)
    .replaceAll('-->', '--\\u003e')
    .replaceAll('<!--', '\\u003c!--')
  return `\n\n${MANIFEST_OPEN} v${MANIFEST_SCHEMA_VERSION}\n${json}\n${MANIFEST_CLOSE}`
}

/**
 * Serializes the manifest for an update group.
 *
 * @param group - Group whose updates back the pull request
 * @param meta - Additional metadata merged into the payload
 */
export function serializeGroupManifest(
  group: UpdateGroup,
  meta: { strategy?: string, branch?: string, generatedAt?: string } = {},
): string {
  return serializeManifest(group.updates, { group: group.name, ...meta })
}

/**
 * Reads the manifest back out of a PR body.
 *
 * Tolerant by design: a missing, malformed or partially-truncated manifest
 * returns `null` so callers can fall back to legacy parsing instead of
 * crashing a workflow run.
 *
 * @param body - Pull request body, possibly `null` for empty PRs
 * @returns The parsed manifest, or `null` when absent or unreadable
 */
export function parseManifest(body: string | null | undefined): PRManifest | null {
  if (!body)
    return null

  // Buddy always appends the authoritative manifest at the end of the PR body.
  // Only inspect the last `<!-- buddy:manifest` occurrence so a malformed or
  // corrupted trailing block fails closed instead of falling back to a forged
  // manifest embedded inside upstream release notes.
  const matches = [...body.matchAll(MANIFEST_REGEX_GLOBAL)]
  if (matches.length === 0)
    return null

  const lastOpenIndex = body.lastIndexOf(MANIFEST_OPEN)
  const match = matches[matches.length - 1]
  if (lastOpenIndex !== -1 && (match.index ?? -1) < lastOpenIndex)
    return null

  try {
    const parsed = JSON.parse(match[2].trim()) as unknown
    if (!isManifestShape(parsed))
      return null

    const validUpdates = parsed.updates.filter(isManifestUpdate)
    const droppedInvalid = validUpdates.length < parsed.updates.length

    // Unknown future fields are preserved by the spread — only `updates` is
    // normalized, so a v2 manifest stays readable by a v1 consumer.
    return {
      ...parsed,
      schemaVersion: Number(parsed.schemaVersion) || Number(match[1]) || MANIFEST_SCHEMA_VERSION,
      updates: validUpdates,
      ...(droppedInvalid ? { truncated: true } : {}),
    }
  }
  catch {
    // Malformed JSON, usually a manifest clipped by an external body edit.
    return null
  }
}

/**
 * Reports whether a body carries a readable manifest.
 *
 * @param body - Pull request body
 */
export function hasManifest(body: string | null | undefined): boolean {
  return parseManifest(body) !== null
}

/**
 * Removes the manifest comment from a body.
 *
 * Used when regenerating a body so repeated rebases don't stack manifests.
 *
 * @param body - Pull request body
 */
export function stripManifest(body: string): string {
  return body.replace(MANIFEST_REGEX_GLOBAL, '').trimEnd()
}

/**
 * Extracts the raw trailing manifest comment block from a body, or `''` if none.
 */
export function extractManifestComment(body: string): string {
  const matches = [...body.matchAll(MANIFEST_REGEX_GLOBAL)]
  return matches.length > 0 ? matches[matches.length - 1][0] : ''
}

/**
 * Replaces any existing manifest with a freshly serialized one.
 *
 * @param body - Pull request body
 * @param updates - Updates the pull request now contains
 * @param meta - Additional metadata merged into the payload
 */
export function withManifest(
  body: string,
  updates: PackageUpdate[],
  meta: { group?: string, strategy?: string, branch?: string } = {},
): string {
  return stripManifest(body) + serializeManifest(updates, meta)
}

/**
 * Projects manifest entries onto the `{ name, currentVersion, newVersion }`
 * shape the rebase and auto-close paths already work with.
 *
 * @param manifest - Parsed manifest
 */
export function manifestUpdates(
  manifest: PRManifest,
): Array<{ name: string, currentVersion: string, newVersion: string }> {
  return manifest.updates.map(update => ({
    name: update.name,
    currentVersion: update.current,
    newVersion: update.target,
  }))
}

/**
 * Distinct file paths recorded in a manifest, for `ignorePaths` auto-close.
 *
 * @param manifest - Parsed manifest
 */
export function manifestFiles(manifest: PRManifest): string[] {
  return [...new Set(manifest.updates.map(update => update.file).filter(Boolean))]
}

function isManifestShape(value: unknown): value is PRManifest & Record<string, unknown> {
  if (typeof value !== 'object' || value === null)
    return false
  const candidate = value as Record<string, unknown>
  return Array.isArray(candidate.updates)
}

function isManifestUpdate(value: unknown): value is PRManifestUpdate {
  if (typeof value !== 'object' || value === null)
    return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.name === 'string'
    && typeof candidate.current === 'string'
    && typeof candidate.target === 'string'
}

/**
 * The update group a pull request should be refreshed from.
 *
 * The group named in the PR's manifest wins: its package set legitimately
 * changes between runs (a new version appears, another lands on main), and
 * matching on the exact set refused every non-major PR whose set had moved,
 * so a rebase request did nothing. Without a manifest, a group with the same
 * package names (counted once, however many manifests declare them) is used.
 */
export function findGroupForPullRequest<G extends { name: string, updates: Array<{ name: string }> }>(
  groups: readonly G[],
  body: string | null | undefined,
  packageNames: readonly string[],
): G | undefined {
  const named = parseManifest(body)?.group
  if (named) {
    const byName = groups.find(group => group.name === named)
    if (byName)
      return byName
  }

  const wanted = new Set(packageNames)
  return groups.find((group) => {
    const names = new Set(group.updates.map(update => update.name))
    return names.size === wanted.size && [...wanted].every(name => names.has(name))
  })
}
