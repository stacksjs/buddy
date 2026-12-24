import type {
  EcosystemAdapter,
  EcosystemDependency,
  EcosystemUpdate,
  LatestOptions,
  PublishedVersion,
  VersionInfo,
} from './types'
import { floorOf, rewriteConstraint } from './constraints'
import { compareNumeric, detectFiles, escapeRegex, fetchRegistryJson, numericUpdateType, regenerateWith } from './shared'

/** Cargo tables that hold dependencies, and what to call them. */
const DEPENDENCY_TABLES: Array<[RegExp, string]> = [
  [/^\[dependencies\]/m, 'dependencies'],
  [/^\[dev-dependencies\]/m, 'devDependencies'],
  [/^\[build-dependencies\]/m, 'buildDependencies'],
  [/^\[workspace\.dependencies\]/m, 'workspaceDependencies'],
]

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
    const dependencies: EcosystemDependency[] = []

    for (const [heading, section] of DEPENDENCY_TABLES) {
      const match = heading.exec(content)
      if (!match)
        continue

      const start = match.index + match[0].length
      const nextTable = content.slice(start).search(/\n\[/)
      const body = nextTable === -1 ? content.slice(start) : content.slice(start, start + nextTable)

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

        dependencies.push({
          name,
          currentVersion: version,
          section,
          file,
          ...(pkgMatch ? { metadata: { alias } } : {}),
        })
      }
    }

    return dependencies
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

  rewriteConstraint: (constraint, version) => rewriteConstraint(constraint, version, compareNumeric),

  applyUpdate(content: string, update: EcosystemUpdate): string {
    const key = escapeRegex(update.metadata?.alias ?? update.name)
    const current = escapeRegex(update.currentVersion)
    const replacement = rewriteConstraint(update.currentVersion, floorOf(update.newVersion) ?? update.newVersion, compareNumeric)
    if (!replacement)
      return content

    return content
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
  },

  async postWrite(dir: string): Promise<{ regenerated: string[], note?: string }> {
    return regenerateWith(dir, [{ lockfile: 'Cargo.lock', command: ['cargo', 'update', '--workspace'] }])
  },

  osvEcosystem: 'crates.io',
  compareVersions: compareNumeric,
  updateType: numericUpdateType,
}
