import type {
  EcosystemAdapter,
  EcosystemDependency,
  EcosystemUpdate,
  LatestOptions,
  VersionInfo,
} from './types'
import { compareNumeric, detectFiles, escapeRegex, fetchRegistryJson, fetchRegistryText, numericUpdateType, regenerateWith } from './shared'

/** `example.com/mod/v2 v2.1.0` inside a require block or on a require line. */
const REQUIRE_LINE = /^\s*(?:require\s+)?([\w.~-]+(?:\.[\w.~-]+)*\/[^\s]+)\s+(v[\w.+-]+)\s*(\/\/.*)?$/

/**
 * A Go pseudo-version: `v0.0.0-20230101120000-abcdef123456`.
 *
 * These name an untagged commit. Proposing an update from one is a judgement
 * about which commit to move to, not a version bump, so they are left alone.
 */
const PSEUDO_VERSION = /^v\d+\.\d+\.\d+-(?:[\w.-]+\.)?\d{14}-[a-f0-9]{12}(?:\+incompatible)?$/

/** `example.com/old v1.2.3 => example.com/new v1.2.4`, or `=> ../local`. */
const REPLACE_LINE = /^(\S+)(?:\s+(v\S+))?\s*=>\s*(\S+)(?:\s+(v\S+))?/

/** A module `go.mod` requires. */
export interface GoRequirement {
  name: string
  version: string
  isIndirect: boolean
  /** What is built in its place; without a version it is a local directory */
  replacedBy?: { name: string, version?: string }
}

/**
 * Read the modules a `go.mod` requires, and what it replaces them with.
 *
 * @param content - The `go.mod`
 * @returns Every requirement, in the order they are listed
 */
export function parseGoMod(content: string): GoRequirement[] {
  const requirements: GoRequirement[] = []
  const replacements: Array<{ name: string, version?: string, by: { name: string, version?: string } }> = []
  let block = ''

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim()
    const opened = /^(\w+)\s*\(\s*(?:\/\/.*)?$/.exec(line)
    if (opened) {
      block = opened[1]!
      continue
    }
    if (block && line.startsWith(')')) {
      block = ''
      continue
    }

    const [, directive = block, rest = line] = block ? [] : /^(\w+)\s+(.*)$/.exec(line) ?? []
    if (directive === 'require') {
      const [, name, version, comment] = REQUIRE_LINE.exec(rest) ?? []
      if (name && version)
        requirements.push({ name, version, isIndirect: comment?.includes('indirect') ?? false })
    }
    else if (directive === 'replace') {
      const [, name, version, by, byVersion] = REPLACE_LINE.exec(rest) ?? []
      if (name && by)
        replacements.push({ name, version, by: { name: by, version: byVersion } })
    }
  }

  return requirements.map((requirement) => {
    // One for a specific version goes before one for all of them.
    const matching = replacements.filter(({ name, version }) => name === requirement.name && (!version || version === requirement.version))
    const replacement = matching.find(({ version }) => version) ?? matching[0]
    return { ...requirement, ...(replacement ? { replacedBy: replacement.by } : {}) }
  })
}

/** What the module proxy says about one version. */
interface GoVersionInfo {
  Version?: string
  Time?: string
}

/**
 * Go modules, from `go.mod`.
 *
 * The major-version suffix (`/v2`) is part of the module path, so a v1→v2
 * upgrade means editing the path as well as the version — which is a source
 * change, not a dependency bump. This adapter proposes updates within a major
 * version and leaves the path alone.
 */
export const goAdapter: EcosystemAdapter = {
  name: 'go',
  manifestPatterns: ['go.mod'],

  async detect(dir: string): Promise<string[]> {
    return detectFiles(dir, this.manifestPatterns)
  },

  async parse(file: string, content: string): Promise<EcosystemDependency[]> {
    // An indirect dependency is one the module graph pulled in; updating it
    // directly is `go mod tidy`'s job, not a manifest edit's. The version of a
    // replaced one is not the version that gets built.
    return parseGoMod(content)
      .filter(({ isIndirect, version, replacedBy }) => !isIndirect && !replacedBy && !PSEUDO_VERSION.test(version))
      .map(({ name, version }) => ({ name, currentVersion: version, section: 'require', file }))
  },

  async latest(dependency: EcosystemDependency, options: LatestOptions = {}): Promise<VersionInfo | null> {
    const base = options.registryUrl ?? 'https://proxy.golang.org'
    // The proxy lower-cases module paths, encoding upper-case letters as `!x`.
    const encoded = dependency.name.replace(/[A-Z]/g, letter => `!${letter.toLowerCase()}`)

    const body = await fetchRegistryJson<GoVersionInfo>(`${base}/${encoded}/@latest`)
    if (!body?.Version)
      return null

    // The proxy's `@latest` can be a pseudo-version for a module with no tags.
    // Proposing one would replace a tagged version with a commit hash.
    if (PSEUDO_VERSION.test(body.Version))
      return null

    return {
      latest: body.Version,
      ...(body.Time ? { publishedAt: new Date(body.Time) } : {}),
      versions: async () => (await fetchRegistryText(`${base}/${encoded}/@v/list`) ?? '')
        .split('\n')
        .map(line => line.trim())
        .filter(version => version && (options.includePrerelease || !version.includes('-')))
        .map(version => ({
          version,
          publishedAt: async () => {
            const info = await fetchRegistryJson<GoVersionInfo>(`${base}/${encoded}/@v/${version}.info`)
            return info?.Time ? new Date(info.Time) : null
          },
        })),
      releaseNotesUrl: `https://pkg.go.dev/${dependency.name}@${body.Version}`,
      homepage: `https://pkg.go.dev/${dependency.name}`,
    }
  },

  // `go.mod` names minimum versions, never ranges.
  rewriteConstraint: (constraint, version) => constraint === version ? null : version,

  applyUpdate(content: string, update: EcosystemUpdate): string {
    const name = escapeRegex(update.name)
    const current = escapeRegex(update.currentVersion)
    const lineRegex = new RegExp(`^(\\s*(?:require\\s+)?${name}\\s+)${current}(\\s|$)`)

    // Scope edits to `require` blocks and single-line `require` directives so
    // `replace (...)` and `exclude (...)` blocks are never mutated.
    let inRequireBlock = false
    return content.split('\n').map((line) => {
      const trimmed = line.trim()
      if (/^require\s*\(\s*(?:\/\/.*)?$/.test(trimmed)) {
        inRequireBlock = true
        return line
      }
      if (inRequireBlock && /^\)\s*(?:\/\/.*)?$/.test(trimmed)) {
        inRequireBlock = false
        return line
      }
      if (!inRequireBlock && !/^require\s+/.test(trimmed))
        return line

      return line.replace(lineRegex, `$1${update.newVersion}$2`)
    }).join('\n')
  },

  async postWrite(dir: string): Promise<{ regenerated: string[], note?: string }> {
    return regenerateWith(dir, [{ lockfile: 'go.sum', command: ['go', 'mod', 'tidy'] }])
  },

  osvEcosystem: 'Go',
  compareVersions: compareNumeric,
  updateType: numericUpdateType,
}
