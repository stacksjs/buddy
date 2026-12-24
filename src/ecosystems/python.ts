import type {
  EcosystemAdapter,
  EcosystemDependency,
  EcosystemUpdate,
  LatestOptions,
  PublishedVersion,
  VersionInfo,
} from './types'
import type { TomlTable } from './toml'
import { floorOf, rewriteConstraint } from './constraints'
import { comparePep440, isPep440Prerelease, pep440UpdateType, splitConstraint } from './pep440'
import { latestOnIndex, NOT_INDEXED, normalizeName, pyprojectSources, requirementsIndex } from './python-index'
import { detectFiles, escapeRegex, fetchRegistryJson, regenerateWith } from './shared'
import { replaceTableVersion, tomlString, tomlTables } from './toml'

/**
 * `name >= 1.2` / `name[extra]~=1.4` / `name==1.0 ; python_version<"3.9"`, and
 * the `name (>=1.2,<2.0)` that Poetry 2 writes.
 */
const REQUIREMENT = /^\s*([A-Z0-9][\w.-]*)\s*(\[[^\]]*\])?\s*(?:\(\s*)?([<>=!~^][^;()]*?)?\s*\)?\s*(?:;.*)?$/i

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
  const registry = requirementsIndex(content)

  // A backslash continues a requirement onto the next line, which is how
  // `pip-compile --generate-hashes` lays out the hashes that belong to it.
  for (const line of content.replace(/\\\r?\n/g, ' ').split('\n')) {
    const withoutComment = line.split(/(?:^|\s)#/)[0]!
    if (DIRECTIVE.test(withoutComment))
      continue

    const [requirement, ...options] = withoutComment.split(/\s--/)
    const match = REQUIREMENT.exec(requirement!)
    if (!match?.[1])
      continue

    const metadata = {
      ...(match[2] ? { extras: match[2] } : {}),
      ...(options.some(option => option.startsWith('hash=')) ? { hashed: 'true' } : {}),
    }
    dependencies.push({
      name: match[1],
      currentVersion: match[3]?.trim() || '*',
      section: 'dependencies',
      file,
      ...(registry ? { registry } : {}),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    })
  }

  return dependencies
}

/** `key = [`, the start of a list in a `pyproject.toml`. */
const ARRAY = /^[ \t]*(?:"([^"\n]+)"|'([^'\n]+)'|([\w.-]+))[ \t]*=[ \t]*\[/gm

/** Tables in which every list holds dependencies, whatever its key. */
const GROUP_TABLES: Record<string, string> = {
  'project.optional-dependencies': 'optionalDependencies',
  'dependency-groups': 'devDependencies',
  'tool.pdm.dev-dependencies': 'devDependencies',
}

/** Which kind of dependencies a list holds, or `null` for any other list. */
function sectionOf(table: string, key: string): string | null {
  if (Object.hasOwn(GROUP_TABLES, table))
    return GROUP_TABLES[table]!
  if (table === 'project' && key.startsWith('optional-dependencies.'))
    return 'optionalDependencies'
  if (key === 'dependencies')
    return 'dependencies'
  return key === 'dev-dependencies' ? 'devDependencies' : null
}

/** What a Poetry table holds: dependencies, or the settings of a single one. */
function poetryTable({ path }: TomlTable): { section: string, name?: string } | null {
  if (path[0] !== 'tool' || path[1] !== 'poetry')
    return null
  const isGroup = path[2] === 'group'
  const [key, name, ...rest] = path.slice(isGroup ? 4 : 2)
  if (rest.length > 0 || (key !== 'dependencies' && key !== 'dev-dependencies'))
    return null
  return { section: key === 'dependencies' ? 'dependencies' : 'devDependencies', ...(name ? { name } : {}) }
}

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
  const sourceOf = pyprojectSources(content)
  const project = tomlTables(content).find(({ path }) => path.join('.') === 'project')
  const self = project && tomlString(content.slice(project.start, project.end), 'name')

  const add = (name: string, version: string, section: string): void => {
    const key = `${section}:${name}:${version.trim()}`
    const registry = sourceOf(name)
    // `all = ["app[test]"]` is how a project refers to its own extras.
    const isSelf = self !== undefined && normalizeName(name) === normalizeName(self)
    if (!version.trim() || isSelf || seen.has(key) || registry === NOT_INDEXED)
      return
    seen.add(key)
    dependencies.push({ name, currentVersion: version.trim(), section, file, ...(registry ? { registry } : {}) })
  }

  // PEP 621, PEP 735 and uv: string arrays of requirement specifiers.
  for (const table of tomlTables(content)) {
    for (const match of content.slice(table.start, table.end).matchAll(ARRAY)) {
      const section = sectionOf(table.path.join('.'), match[1] ?? match[2] ?? match[3]!)
      if (!section)
        continue
      const start = table.start + match.index + match[0].length
      const end = findClosingBracket(content, start)
      if (end === -1)
        continue

      const slice = content.slice(start, end)
      // Match paired double- or single-quoted strings while skipping `#` comments outside quotes,
      // so PEP 508 markers with nested quotes (`"tomli>=2.0.1; python_version < '3.11'"`) parse intact.
      // An inline table such as `{ include-group = "test" }` names no package.
      const entryRegex = /#[^\n]*|\{[^{}]*\}|\u0022([^\u0022\\]*(?:\\.[^\u0022\\]*)*)\u0022|\u0027([^\u0027]*)\u0027/g
      for (const entry of slice.matchAll(entryRegex)) {
        const raw = entry[1] ?? entry[2]
        if (!raw)
          continue
        const requirement = REQUIREMENT.exec(raw)
        if (requirement?.[1])
          add(requirement[1], requirement[3]?.trim() || '*', section)
      }
    }
  }

  // Poetry: a table of name = "constraint" or name = { version = "..." }.
  for (const table of tomlTables(content)) {
    const held = poetryTable(table)
    if (!held)
      continue
    const { section, name: only } = held
    const body = content.slice(table.start, table.end)
    if (only) {
      add(only, tomlString(body, 'version') ?? '', section)
      continue
    }

    for (const entry of body.matchAll(/^\s*([A-Z0-9][\w.-]*)\s*=\s*(.+)$/gim)) {
      const name = entry[1]
      // Poetry's own marker for the interpreter, not a package.
      if (name.toLowerCase() === 'python')
        continue

      const value = entry[2].trim()
      if (value.startsWith('[')) {
        const start = table.start + entry.index + entry[0].indexOf('[') + 1
        const version = newestOf(content.slice(start, findClosingBracket(content, start)))
        if (version)
          add(name, version, section)
        continue
      }

      const inline = /version\s*=\s*["']([^"']+)["']/.exec(value)
      const plain = /^["']([^"']+)["']/.exec(value)

      const version = inline?.[1] ?? plain?.[1]
      if (version)
        add(name, version, section)
    }
  }

  return dependencies
}

/**
 * The constraint to move in `name = [{ version = "^1.0", python = "<3.9" }, …]`.
 *
 * Only the newest one follows the releases: the others are there for what the
 * newest no longer supports.
 */
function newestOf(entries: string): string | undefined {
  return [...entries.matchAll(/\bversion\s*=\s*["']([^"']+)["']/g)]
    .map(match => match[1]!)
    .filter(version => floorOf(version) !== null)
    .sort((a, b) => comparePep440(floorOf(b)!, floorOf(a)!))[0]
}

/** Replace the constraint of entries in Poetry's `name = [{ version = … }]`. */
function writePoetryArrays(content: string, name: string, current: string, replacement: string): string {
  const arrays = [...content.matchAll(new RegExp(`^[ \\t]*${name}[ \\t]*=[ \\t]*\\[`, 'gim'))]
    .filter(({ index }) => tomlTables(content).some(table => index >= table.start && index < table.end && poetryTable(table)))
  // From the end, so that earlier positions stay valid.
  return arrays.toReversed().reduce((text, match) => {
    const start = match.index + match[0].length
    const end = findClosingBracket(text, start)
    if (end === -1)
      return text
    const edited = text.slice(start, end)
      .replace(new RegExp(`(\\bversion\\s*=\\s*["'])${current}(["'])`, 'g'), (_, before, after) => `${before}${replacement}${after}`)
    return `${text.slice(0, start)}${edited}${text.slice(end)}`
  }, content)
}

/** The build a version names after its `+`, such as `cu118`. */
function buildOf(version: string): string | undefined {
  return /\+([\w.-]+)/.exec(version)?.[1]?.toLowerCase()
}

interface PypiResponse {
  info?: {
    version?: string
    yanked?: boolean
    home_page?: string
    project_urls?: Record<string, string>
  }
  releases?: Record<string, Array<{
    upload_time_iso_8601?: string
    yanked?: boolean
    digests?: { sha256?: string }
  }>>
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
    if (options.registryUrl)
      return latestOnIndex(options.registryUrl, dependency.name, options)

    // `2.1.0+cu118` was built by somebody else, and PyPI takes no such uploads.
    const build = buildOf(dependency.currentVersion)
    if (build)
      throw new Error(`PyPI has no +${build} builds`)

    const body = await fetchRegistryJson<PypiResponse>(`https://pypi.org/pypi/${encodeURIComponent(dependency.name)}/json`)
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

    // A yanked release is one the maintainer withdrew; proposing it would move
    // a repository onto a version its author asked people not to use.
    const versions = Object.entries(body.releases ?? {})
      .filter(([version, files]) => files.some(file => !file.yanked)
        && (options.includePrerelease || !isPep440Prerelease(version)))
      .map(([version, files]): PublishedVersion => {
        const uploaded = files.find(file => file.upload_time_iso_8601)?.upload_time_iso_8601
        return {
          version,
          ...(uploaded ? { publishedAt: new Date(uploaded) } : {}),
          hashes: files.flatMap(file => file.digests?.sha256 ? [`sha256:${file.digests.sha256}`] : []).sort(),
        }
      })
      .sort((a, b) => comparePep440(a.version, b.version))

    if (isLatestYanked || (options.includePrerelease && versions.length > 0))
      latest = versions.at(-1)?.version

    if (!latest)
      return null

    const publishedAt = versions.find(({ version }) => version === latest)?.publishedAt

    return {
      latest,
      versions,
      ...(publishedAt ? { publishedAt } : {}),
      ...(body.info.project_urls?.Changelog ? { releaseNotesUrl: body.info.project_urls.Changelog } : {}),
      ...(body.info.home_page ? { homepage: body.info.home_page } : {}),
    }
  },

  // Another build of a newer version is a different package in all but name.
  rewriteConstraint: (constraint, version) => buildOf(constraint) === buildOf(version)
    ? rewriteConstraint(constraint, version, comparePep440)
    : null,

  applyUpdate(content: string, update: EcosystemUpdate): string {
    const name = escapeRegex(update.name)
    const current = escapeRegex(update.currentVersion)

    // A caller may pass `^2.0` rather than `2.0`; the declared operator wins.
    const replacement = update.constraint ?? rewriteConstraint(update.currentVersion, splitConstraint(update.newVersion).version, comparePep440)
    if (!replacement)
      return content

    // Hashes name the artifacts of one version, so they move with it or the
    // install fails verification.
    const hashed = new RegExp(`^([ \\t]*${name}(?:\\[[^\\]]*\\])?\\s*)${current}((?:[ \\t]*;[^\\n\\\\]*?)?)((?:[ \\t]*\\\\?\\r?\\n?[ \\t]*)--hash=)\\S+(?:[ \\t]*\\\\?\\r?\\n?[ \\t]*--hash=\\S+)*`, 'gim')
    if (hashed.test(content)) {
      const { hashes = [] } = update
      return hashes.length === 0
        ? content
        : content.replace(hashed, (_, prefix, marker, separator) =>
            `${prefix}${replacement}${marker}${hashes.map(hash => `${separator}${hash}`).join('')}`)
    }

    // [tool.poetry.dependencies.name]
    return replaceTableVersion(writePoetryArrays(content, name, current, replacement), table => poetryTable(table)?.name === update.name, update.currentVersion, replacement)
      // requirements.txt and PEP 621 arrays: name followed by the constraint,
      // anchored on a trailing delimiter so `==1.0` cannot corrupt `==1.0.1`.
      .replace(
        new RegExp(`(^|[\\u0022\\u0027\\s])(${name})(\\[[^\\]]*\\])?(\\s*(?:\\(\\s*)?)${current}(?=$|[\\s\\u0022\\u0027;#)])`, 'gim'),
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
      { lockfile: 'poetry.lock', command: ['poetry', 'lock', '--no-update'], fallback: ['poetry', 'lock'] },
    ])
  },

  osvEcosystem: 'PyPI',
  compareVersions: comparePep440,
  updateType: pep440UpdateType,
}

/** Whether a version string is a Python pre-release. */
export { isPep440Prerelease }
