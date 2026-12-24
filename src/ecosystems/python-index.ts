import type { LatestOptions, PublishedVersion, VersionInfo } from './types'
import { comparePep440, isPep440Prerelease, parsePep440 } from './pep440'
import { fetchRegistryJson, isQueryableUrl } from './shared'

/** Stands for a dependency that no package index has, such as a git checkout. */
export const NOT_INDEXED: unique symbol = Symbol('not indexed')

/**
 * Where a package comes from: an index's URL or name, {@link NOT_INDEXED}, or
 * nothing for PyPI.
 */
export type PackageSource = string | typeof NOT_INDEXED | undefined

const PYPI_HOSTS = new Set(['pypi.org', 'pypi.python.org'])

/** Leave out PyPI itself, which needs no mention. */
function otherThanPypi(index: string | undefined): string | undefined {
  return index && URL.canParse(index) && PYPI_HOSTS.has(new URL(index).hostname) ? undefined : index
}

/** PEP 503: `My.Pkg_name` and `my-pkg-name` are the same package. */
export function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-')
}

/** The index a requirements file installs from, when it replaces PyPI. */
export function requirementsIndex(content: string): string | undefined {
  const [, url] = /^[ \t]*(?:--index-url|-i)(?:[ \t]+|=)["']?([^\s"'#]+)/m.exec(content) ?? []
  return otherThanPypi(url)
}

type Settings = Record<string, unknown>

const asSettings = (value: unknown): Settings => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Settings : {}
const asList = (value: unknown): Settings[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]).map(asSettings)
const asText = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined

/**
 * Work out where each package of a `pyproject.toml` comes from.
 *
 * Reads what uv, Poetry and PDM have to say about it. A package that is only
 * on somebody's own index must never be looked up on PyPI: anyone may have
 * published something else there under the same name.
 *
 * @param content - The file
 * @returns The source of a package, by name
 * @throws When the file is not TOML
 */
export function pyprojectSources(content: string): (name: string) => PackageSource {
  const tool = asSettings(asSettings(Bun.TOML.parse(content)).tool)
  const uv = asSettings(tool.uv)
  const poetry = asSettings(tool.poetry)

  const indexes = new Map<string, string>()
  const poetrySources = asList(poetry.source)
  for (const entry of [...asList(uv.index), ...poetrySources]) {
    const name = asText(entry.name)
    if (name)
      indexes.set(name.toLowerCase(), asText(entry.url) ?? (name.toLowerCase() === 'pypi' ? 'https://pypi.org/simple' : name))
  }

  // Poetry asks PyPI too unless a source of its own is a primary one.
  const poetryPrimary = poetrySources.some(entry => asText(entry.name)?.toLowerCase() === 'pypi')
    ? undefined
    : poetrySources.find(entry => ['primary', 'default'].includes(asText(entry.priority) ?? 'primary') || entry.default === true)
  const fallback = otherThanPypi(
    asText(asList(uv.index).find(entry => entry.default === true)?.url)
    ?? asText(uv['index-url'])
    ?? asText(poetryPrimary?.url)
    ?? asText(asList(asSettings(tool.pdm).source).find(entry => entry.name === 'pypi')?.url),
  )

  const sources = new Map<string, PackageSource>()
  const note = (name: string, entries: Settings[]): void => {
    for (const entry of entries) {
      const index = asText(entry.index) ?? asText(entry.source)
      if (['git', 'path', 'file', 'url', 'workspace'].some(key => entry[key]))
        sources.set(normalizeName(name), NOT_INDEXED)
      else if (index)
        sources.set(normalizeName(name), otherThanPypi(indexes.get(index.toLowerCase()) ?? index))
    }
  }

  for (const [name, value] of Object.entries(asSettings(uv.sources)))
    note(name, asList(value))
  const poetryTables = [poetry, ...Object.values(asSettings(poetry.group)).map(asSettings)]
    .flatMap(table => [asSettings(table.dependencies), asSettings(table['dev-dependencies'])])
  for (const table of poetryTables) {
    for (const [name, value] of Object.entries(table))
      note(name, asList(value))
  }

  return name => sources.has(normalizeName(name)) ? sources.get(normalizeName(name)) : fallback
}

/** A project page of the simple repository API, PEP 691 with PEP 700's additions. */
interface SimplePage {
  versions?: string[]
  files?: Array<{ 'filename'?: string, 'yanked'?: boolean | string, 'upload-time'?: string, 'hashes'?: { sha256?: string } }>
}

/** The version in `name-1.0.tar.gz` or `name-1.0-py3-none-any.whl`. */
function versionInFilename(filename: string, name: string): string | null {
  const stem = filename.replace(/\.(?:whl|tar\.gz|tar\.bz2|zip)$/, '')
  // A wheel's name has no dashes; a source archive's may.
  const version = filename.endsWith('.whl')
    ? stem.split('-')[1]
    : normalizeName(stem.slice(0, name.length)) === normalizeName(name) ? stem.slice(name.length + 1) : undefined
  return version && parsePep440(version) ? version : null
}

/**
 * Look a package up on an index other than PyPI.
 *
 * @param index - The index's base URL
 * @param name - The package
 * @param options - Whether pre-releases count
 * @returns What it has, or null when it has no such package
 * @throws When the index could not answer, or only answers in HTML
 */
export async function latestOnIndex(index: string, name: string, options: LatestOptions): Promise<VersionInfo | null> {
  if (!isQueryableUrl(index))
    throw new Error('its index needs a login')

  const page = await fetchRegistryJson<SimplePage>(
    `${index.replace(/\/+$/, '')}/${normalizeName(name)}/`,
    'application/vnd.pypi.simple.v1+json',
  )
  if (!page)
    return null

  const byVersion = new Map<string, PublishedVersion>()
  for (const file of page.files ?? []) {
    const version = file.filename && !file.yanked ? versionInFilename(file.filename, name) : null
    if (!version || (!options.includePrerelease && isPep440Prerelease(version)))
      continue
    const known = byVersion.get(version)
    const uploaded = known?.publishedAt ?? (file['upload-time'] ? new Date(file['upload-time']) : undefined)
    byVersion.set(version, {
      version,
      ...(uploaded ? { publishedAt: uploaded } : {}),
      hashes: [...known?.hashes ?? [], ...(file.hashes?.sha256 ? [`sha256:${file.hashes.sha256}`] : [])].sort(),
    })
  }

  const versions = [...byVersion.values()].sort((a, b) => comparePep440(a.version, b.version))
  const newest = versions.at(-1)
  return newest
    ? { latest: newest.version, versions, ...(newest.publishedAt ? { publishedAt: newest.publishedAt } : {}) }
    : null
}
