import type {
  EcosystemAdapter,
  EcosystemDependency,
  EcosystemUpdate,
  LatestOptions,
  VersionInfo,
} from './types'
import { fetchWithTimeout } from '../utils/http'
import { comparePep440, isPep440Prerelease, pep440UpdateType, splitConstraint } from './pep440'
import { detectFiles, escapeRegex, regenerateWith } from './shared'

/** `name >= 1.2` / `name[extra]~=1.4` / `name==1.0 ; python_version<"3.9"`. */
const REQUIREMENT = /^\s*([A-Z0-9][\w.-]*)\s*(\[[^\]]*\])?\s*([<>=!~^].*?)?\s*(?:;.*)?$/i

/** Lines in a requirements file that are directives rather than requirements. */
const DIRECTIVE = /^\s*(?:-|#|$)/

/**
 * Parse a `requirements.txt`-style file.
 *
 * Directive lines (`-r`, `-e`, `--index-url`) are skipped rather than parsed:
 * they name files and flags, not packages, and a `-e .` treated as a package
 * would produce an update proposal against the project itself.
 */
function parseRequirements(file: string, content: string): EcosystemDependency[] {
  const dependencies: EcosystemDependency[] = []

  content.split('\n').forEach((line) => {
    const withoutComment = line.split('#')[0]
    if (DIRECTIVE.test(withoutComment))
      return

    const match = REQUIREMENT.exec(withoutComment)
    if (!match?.[1] || !match[3])
      return

    dependencies.push({
      name: match[1],
      currentVersion: match[3].trim(),
      section: 'dependencies',
      file,
      ...(match[2] ? { metadata: { extras: match[2] } } : {}),
    })
  })

  return dependencies
}

/** Sections of a `pyproject.toml` that hold dependency lists. */
const PYPROJECT_ARRAYS: Array<[RegExp, string]> = [
  [/^\s*dependencies\s*=\s*\[/gm, 'dependencies'],
  [/^\s*(?:dev-dependencies|dev)\s*=\s*\[/gm, 'devDependencies'],
]

/**
 * Find the matching closing `]` of a TOML array starting after `[`,
 * ignoring `]` characters inside quoted strings (such as `"requests[security]>=2.28"`)
 * and `# comments`.
 */
function findClosingBracket(content: string, start: number): number {
  let quote: string | null = null
  let escaped = false
  let depth = 1

  for (let i = start; i < content.length; i++) {
    const ch = content[i]
    if (quote) {
      if (escaped) {
        escaped = false
      }
      else if (ch === '\\' && quote === '"') {
        escaped = true
      }
      else if (ch === quote) {
        quote = null
      }
      continue
    }

    if (ch === '#') {
      while (i < content.length && content[i] !== '\n')
        i++
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === '[') {
      depth++
    }
    else if (ch === ']') {
      depth--
      if (depth === 0)
        return i
    }
  }
  return -1
}

/**
 * Parse a `pyproject.toml`.
 *
 * Handles the two shapes in practice: PEP 621 / uv string arrays, and Poetry's
 * `[tool.poetry.dependencies]` table. Deliberately regex-based rather than a
 * full TOML parse, because the write path has to preserve the file's exact
 * formatting and a parse/serialize round-trip would not.
 */
function parsePyproject(file: string, content: string): EcosystemDependency[] {
  const dependencies: EcosystemDependency[] = []
  const seen = new Set<string>()

  const add = (name: string, version: string, section: string): void => {
    const key = `${section}:${name}`
    if (!version.trim() || version.trim() === '*' || seen.has(key))
      return
    seen.add(key)
    dependencies.push({ name, currentVersion: version.trim(), section, file })
  }

  // PEP 621 and uv: string arrays of requirement specifiers.
  for (const [heading, section] of PYPROJECT_ARRAYS) {
    heading.lastIndex = 0
    for (const match of content.matchAll(heading)) {
      const start = match.index + match[0].length
      const end = findClosingBracket(content, start)
      if (end === -1)
        continue

      const slice = content.slice(start, end)
      // Match paired double- or single-quoted strings while skipping `#` comments outside quotes,
      // so PEP 508 markers with nested quotes (`"tomli>=2.0.1; python_version < '3.11'"`) parse intact.
      const entryRegex = /#[^\n]*|\u0022([^\u0022\\]*(?:\\.[^\u0022\\]*)*)\u0022|\u0027([^\u0027]*)\u0027/g
      for (const entry of slice.matchAll(entryRegex)) {
        const raw = entry[1] ?? entry[2]
        if (!raw)
          continue
        const requirement = REQUIREMENT.exec(raw)
        if (requirement?.[1] && requirement[3])
          add(requirement[1], requirement[3], section)
      }
    }
  }

  // Poetry: a table of name = "constraint" or name = { version = "..." }.
  const poetryTables = content.matchAll(
    /\[tool\.poetry\.(?:group\.[\w-]+\.)?(dependencies|dev-dependencies)\]([\s\S]*?)(?=\n\[|$)/g,
  )

  for (const table of poetryTables) {
    const section = table[1] === 'dependencies' ? 'dependencies' : 'devDependencies'

    for (const entry of table[2].matchAll(/^\s*([A-Z0-9][\w.-]*)\s*=\s*(.+)$/gim)) {
      const name = entry[1]
      // Poetry's own marker for the interpreter, not a package.
      if (name.toLowerCase() === 'python')
        continue

      const value = entry[2].trim()
      const inline = /version\s*=\s*["']([^"']+)["']/.exec(value)
      const plain = /^["']([^"']+)["']/.exec(value)

      const version = inline?.[1] ?? plain?.[1]
      if (version)
        add(name, version, section)
    }
  }

  return dependencies
}

interface PypiResponse {
  info?: {
    version?: string
    yanked?: boolean
    home_page?: string
    project_urls?: Record<string, string>
  }
  releases?: Record<string, Array<{ upload_time_iso_8601?: string, yanked?: boolean }>>
}

/**
 * Python packages, from `pyproject.toml` and `requirements*.txt`.
 *
 * Versions are compared with PEP 440 rather than semver: `1.0.post1` is newer
 * than `1.0`, and treating Python versions as semver would keep proposing a
 * downgrade for every post-release on PyPI.
 */
export const pythonAdapter: EcosystemAdapter = {
  name: 'python',
  manifestPatterns: ['pyproject.toml', 'requirements.txt', 'requirements-*.txt', 'requirements/*.txt'],

  async detect(dir: string): Promise<string[]> {
    return detectFiles(dir, this.manifestPatterns)
  },

  async parse(file: string, content: string): Promise<EcosystemDependency[]> {
    return file.endsWith('.toml')
      ? parsePyproject(file, content)
      : parseRequirements(file, content)
  },

  async latest(dependency: EcosystemDependency, options: LatestOptions = {}): Promise<VersionInfo | null> {
    const base = options.registryUrl ?? 'https://pypi.org'
    const response = await fetchWithTimeout(
      `${base}/pypi/${encodeURIComponent(dependency.name)}/json`,
      { headers: { 'User-Agent': 'buddy', 'Accept': 'application/json' } },
    ).catch(() => null)

    if (!response?.ok)
      return null

    const body = await response.json().catch(() => null) as PypiResponse | null
    if (!body?.info?.version)
      return null

    // PyPI's `info.version` skips pre-releases, so it is already what a caller
    // wants unless pre-releases were explicitly asked for — or `info.version`
    // itself was yanked, in which case we fall back to the highest non-yanked release.
    let latest: string | undefined = body.info.version
    const isLatestYanked = Boolean(
      body.info.yanked
      || (latest && body.releases?.[latest] && body.releases[latest].length > 0 && body.releases[latest].every(file => file.yanked)),
    )

    if (body.releases && (options.includePrerelease || isLatestYanked)) {
      const candidates = Object.keys(body.releases)
        // A yanked release is one the maintainer withdrew; proposing it would
        // move a repository onto a version its author asked people not to use.
        .filter((version) => {
          const releaseFiles = body.releases![version]
          if (!releaseFiles || releaseFiles.length === 0)
            return false
          if (releaseFiles.every(file => file.yanked))
            return false
          if (!options.includePrerelease && isPep440Prerelease(version))
            return false
          return true
        })
        .sort(comparePep440)

      latest = candidates[candidates.length - 1]
    }
    else if (isLatestYanked) {
      latest = undefined
    }

    if (!latest)
      return null

    const files = body.releases?.[latest]
    const uploaded = files?.find(file => file.upload_time_iso_8601)?.upload_time_iso_8601

    return {
      latest,
      ...(uploaded ? { publishedAt: new Date(uploaded) } : {}),
      ...(body.info.project_urls?.Changelog ? { releaseNotesUrl: body.info.project_urls.Changelog } : {}),
      ...(body.info.home_page ? { homepage: body.info.home_page } : {}),
    }
  },

  applyUpdate(content: string, update: EcosystemUpdate): string {
    // When a constraint has multiple comma-separated clauses (e.g. `>=2.28.0,<3.0.0`),
    // only replace the first comparator so upper bounds are preserved intact.
    const commaIdx = update.currentVersion.indexOf(',')
    const firstClause = commaIdx === -1 ? update.currentVersion : update.currentVersion.slice(0, commaIdx)
    const restClauses = commaIdx === -1 ? '' : update.currentVersion.slice(commaIdx)

    const { operator } = splitConstraint(firstClause)
    const name = escapeRegex(update.name)
    const current = escapeRegex(update.currentVersion)

    // The operator is preserved: `~=1.4` staying `~=` rather than becoming
    // `==` is the difference between a compatible-release pin and an exact one.
    // Any operator on the incoming version is stripped first, so a caller that
    // passes `^2.0` rather than `2.0` cannot produce `^^2.0`.
    const bare = splitConstraint(update.newVersion).version
    const replacement = `${operator ? `${operator}${bare}` : bare}${restClauses}`

    return content
      // requirements.txt and PEP 621 arrays: name followed by the constraint,
      // anchored on a trailing delimiter so `==1.0` cannot corrupt `==1.0.1`.
      .replace(
        new RegExp(`(^|[\\u0022\\u0027\\s])(${name})(\\[[^\\]]*\\])?(\\s*)${current}(?=$|[\\s,\\u0022\\u0027;#])`, 'gim'),
        (_, prefix, matchedName, extras, space) => `${prefix}${matchedName}${extras ?? ''}${space}${replacement}`,
      )
      // Poetry tables: name = "constraint".
      .replace(
        new RegExp(`^(\\s*${name}\\s*=\\s*[\\u0022\\u0027])${current}([\\u0022\\u0027])`, 'gim'),
        `$1${replacement}$2`,
      )
      // Poetry inline tables: name = { version = "constraint", … }.
      .replace(
        new RegExp(`^(\\s*${name}\\s*=\\s*\\{[^}]*version\\s*=\\s*[\\u0022\\u0027])${current}([\\u0022\\u0027])`, 'gim'),
        `$1${replacement}$2`,
      )
  },

  async postWrite(dir: string): Promise<{ regenerated: string[], note?: string }> {
    return regenerateWith(dir, [
      { lockfile: 'uv.lock', command: ['uv', 'lock'] },
      { lockfile: 'poetry.lock', command: ['poetry', 'lock', '--no-update'] },
    ])
  },

  osvEcosystem: 'PyPI',
  compareVersions: comparePep440,
  updateType: pep440UpdateType,
}

/** Whether a version string is a Python pre-release. */
export { isPep440Prerelease }
