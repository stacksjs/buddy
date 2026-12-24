import type {
  EcosystemAdapter,
  EcosystemDependency,
  EcosystemUpdate,
  LatestOptions,
  PublishedVersion,
  VersionInfo,
} from './types'
import type { TomlTable } from './toml'
import { atPrecision, floorOf, rewriteConstraint } from './constraints'
import { compareNumeric, detectFiles, escapeRegex, fetchRegistryJson, numericUpdateType, regenerateWith } from './shared'
import { replaceTableVersion, tomlString, tomlTables } from './toml'

/** Cargo keys that hold dependencies, and what to call them. */
const DEPENDENCY_KEYS: Record<string, string> = {
  'dependencies': 'dependencies',
  'dev-dependencies': 'devDependencies',
  'build-dependencies': 'buildDependencies',
}

/**
 * What a table holds: dependencies, or the settings of a single one.
 *
 * `[target.'cfg(unix)'.dependencies]` and `[dependencies.serde]` both count,
 * and `[workspace.dependencies]` has a name of its own.
 */
function dependencyTable({ path }: TomlTable): { section: string, crate?: string } | null {
  const isWorkspace = path[0] === 'workspace'
  const [key, crate, ...rest] = path.slice(isWorkspace ? 1 : path[0] === 'target' ? 2 : 0)
  if (!key || rest.length > 0 || !Object.hasOwn(DEPENDENCY_KEYS, key) || (isWorkspace && key !== 'dependencies'))
    return null
  return { section: isWorkspace ? 'workspaceDependencies' : DEPENDENCY_KEYS[key]!, ...(crate ? { crate } : {}) }
}

/** Rewrite a requirement. A bare `1` or `~1.2` already names a range, so it keeps its precision. */
function rewriteRequirement(requirement: string, version: string): string | null {
  if (!/^\d+(?:\.\d+)?$/.test(requirement.trim()))
    return rewriteConstraint(requirement, version, compareNumeric)
  const rewritten = atPrecision(requirement.trim(), version)
  return rewritten === requirement.trim() ? null : rewritten
}

function parseManifest(file: string, content: string): EcosystemDependency[] {
  const dependencies: EcosystemDependency[] = []

  for (const table of tomlTables(content)) {
    const held = dependencyTable(table)
    if (!held)
      continue
    const { section, crate } = held
    const body = content.slice(table.start, table.end)

    if (crate) {
      const version = tomlString(body, 'version')
      if (!version || /^\s*(?:path|git)\s*=/m.test(body))
        continue
      const name = tomlString(body, 'package')
      const registry = tomlString(body, 'registry') ?? tomlString(body, 'registry-index')
      dependencies.push({ name: name ?? crate, currentVersion: version, section, file, ...(registry ? { registry: `registry ${registry}` } : {}), ...(name ? { metadata: { alias: crate } } : {}) })
      continue
    }

    for (const entry of body.matchAll(/^\s*([\w-]+)\s*=\s*(.+)$/gm)) {
      const alias = entry[1]
      const value = entry[2].trim()

      // `{ version = "1.0", features = [...] }` or a bare `"1.0"`.
      const inline = /version\s*=\s*[\u0022\u0027]([^\u0022\u0027]+)[\u0022\u0027]/.exec(value)
      const plain = /^[\u0022\u0027]([^\u0022\u0027]+)[\u0022\u0027]/.exec(value)
      const version = inline?.[1] ?? plain?.[1]

      // A path or git dependency has no registry version to update; leaving
      // it alone is the only correct behaviour.
      if (!version || /\b(?:path|git)\s*=/.test(value))
        continue

      // Renamed crates: `my_serde = { package = "serde", version = "1.0" }`.
      // Query crates.io under `serde` while keeping `my_serde` for edits.
      const pkgMatch = /\bpackage\s*=\s*[\u0022\u0027]([^\u0022\u0027]+)[\u0022\u0027]/.exec(value)
      const name = pkgMatch?.[1] ?? alias
      // Cargo names its registries, and they have no API of crates.io's kind.
      const registry = /\bregistry(?:-index)?\s*=\s*["']([^"']+)["']/.exec(value)?.[1]

      dependencies.push({
        name,
        currentVersion: version,
        section,
        file,
        ...(registry ? { registry: `registry ${registry}` } : {}),
        ...(pkgMatch ? { metadata: { alias } } : {}),
      })
    }
  }

  return dependencies
}

/** Replace the requirement of one entry, wherever the manifest repeats it. */
function writeRequirement(content: string, crate: string, declared: string, replacement: string): string {
  const key = escapeRegex(crate)
  const current = escapeRegex(declared)
  // [dependencies.name]
  return replaceTableVersion(content, table => dependencyTable(table)?.crate === crate, declared, replacement)
    // name = "1.0"
    .replace(
      new RegExp(`^(\\s*${key}\\s*=\\s*[\\u0022\\u0027])${current}([\\u0022\\u0027])`, 'gm'),
      `$1${replacement}$2`,
    )
    // name = { version = "1.0", … }
    .replace(
      new RegExp(`^(\\s*${key}\\s*=\\s*\\{[^}]*?version\\s*=\\s*[\\u0022\\u0027])${current}([\\u0022\\u0027])`, 'gm'),
      `$1${replacement}$2`,
    )
}

interface CratesResponse {
  crate?: {
    max_stable_version?: string
    max_version?: string
    newest_version?: string
    homepage?: string
    repository?: string
  }
  versions?: Array<{ num: string, created_at?: string, yanked?: boolean }>
}

/**
 * Rust crates, from `Cargo.toml`.
 *
 * Cargo's default caret semantics match semver closely enough that the shared
 * numeric comparator is correct here, unlike Python.
 */
export const rustAdapter: EcosystemAdapter = {
  name: 'rust',
  manifestPatterns: ['Cargo.toml'],

  async detect(dir: string): Promise<string[]> {
    return detectFiles(dir, this.manifestPatterns)
  },

  async parse(file: string, content: string): Promise<EcosystemDependency[]> {
    return parseManifest(file, content)
  },

  async latest(dependency: EcosystemDependency, options: LatestOptions = {}): Promise<VersionInfo | null> {
    const base = options.registryUrl ?? 'https://crates.io'
    const body = await fetchRegistryJson<CratesResponse>(`${base}/api/v1/crates/${encodeURIComponent(dependency.name)}`)
    if (!body?.crate)
      return null

    // `max_stable_version` excludes pre-releases; `max_version` includes them.
    // Never fall back to a prerelease when `includePrerelease` is false.
    const latest = options.includePrerelease
      ? (body.crate.max_version ?? body.crate.newest_version ?? body.crate.max_stable_version)
      : body.crate.max_stable_version

    if (!latest)
      return null

    const version = body.versions?.find(entry => entry.num === latest)

    // A yanked crate is one the author withdrew; proposing it would move a
    // repository onto a version its author asked people not to use.
    if (version?.yanked)
      return null

    const versions = (body.versions ?? [])
      .filter(entry => !entry.yanked && (options.includePrerelease || !entry.num.includes('-')))
      .map((entry): PublishedVersion => ({
        version: entry.num,
        ...(entry.created_at ? { publishedAt: new Date(entry.created_at) } : {}),
      }))

    return {
      latest,
      versions,
      ...(version?.created_at ? { publishedAt: new Date(version.created_at) } : {}),
      ...(body.crate.repository ? { releaseNotesUrl: `${body.crate.repository}/releases` } : {}),
      ...(body.crate.homepage ? { homepage: body.crate.homepage } : {}),
    }
  },

  rewriteConstraint: rewriteRequirement,

  applyUpdate(content: string, update: EcosystemUpdate): string {
    const replacement = update.constraint ?? rewriteRequirement(update.currentVersion, floorOf(update.newVersion) ?? update.newVersion)
    if (!replacement)
      return content

    // A renamed crate is written under the name the manifest gives it.
    const keys = new Set(parseManifest('', content)
      .filter(({ name, currentVersion }) => name === update.name && currentVersion === update.currentVersion)
      .map(({ name, metadata }) => metadata?.alias ?? name))
    return [...keys].reduce((text, key) => writeRequirement(text, key, update.currentVersion, replacement), content)
  },

  async postWrite(dir: string): Promise<{ regenerated: string[], note?: string }> {
    return regenerateWith(dir, [{ lockfile: 'Cargo.lock', command: ['cargo', 'update', '--workspace'] }])
  },

  osvEcosystem: 'crates.io',
  compareVersions: compareNumeric,
  updateType: numericUpdateType,
}
